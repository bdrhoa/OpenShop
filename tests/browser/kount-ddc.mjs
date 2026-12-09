// Runs the built storefront in Chrome. Every request is intercepted.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { securityHeadersMiddleware } from '../../src/middleware/securityHeaders.js'

const playwright = process.env.PLAYWRIGHT_MODULE
const executablePath = process.env.CHROME_EXECUTABLE
if (!playwright || !executablePath) throw new Error('Set PLAYWRIGHT_MODULE and CHROME_EXECUTABLE')
const { chromium } = await import(pathToFileURL(playwright))
const browser = await chromium.launch({ executablePath })
const shop = 'https://openshop.test'
const product = { id: 'kount-test', name: 'Synthetic product', price: 10, stripePriceId: 'price_synthetic', currency: 'usd' }
const headers = {}
await securityHeadersMiddleware({
  req: { url: shop },
  header: (name, value) => { headers[name] = value },
}, async () => {})

async function scenario(path, action, expectedRoute, collectorMode = 'complete') {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page = await context.newPage()
  const collectorIds = new Set()
  const submissions = []
  let configReads = 0
  let frameRequests = 0
  const repeat = ['repeat-checkout', 'repeat-changed-client'].includes(collectorMode)
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.hostname === 'tst.kaptcha.com') {
        if (collectorMode === 'disabled') throw new Error('Disabled DDC called the collector')
        if (url.searchParams.get('s')) collectorIds.add(url.searchParams.get('s'))
        const cors = {
          'Access-Control-Allow-Origin': shop,
          'Access-Control-Allow-Headers': 'client-id, content-type',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        }
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
        if (url.pathname === '/cs/generatecookie') {
          return route.fulfill({ headers: cors, json: { value: 'synthetic_cookie' } })
        }
        if (url.pathname === '/cs/config') {
          return route.fulfill({
            headers: cors,
            json: { collection: { collect: collectorMode !== 'skipped' && (!repeat || submissions.length === 0), feature_flags: {
              browser: true, app: true, battery: true, exp: true, page: true, ui: true, passLoc: false,
            } } },
          })
        }
        if (url.pathname === '/logo.htm') {
          frameRequests++
          if (collectorMode !== 'timeout') {
            const accepted = collectorMode !== 'failed' && (collectorMode !== 'recover-failed' || frameRequests > 1)
            return route.fulfill({
              contentType: 'text/html',
              body: `<script>parent.postMessage(JSON.stringify({event:'collect-end',params:{s:${
                accepted ? "new URL(location.href).searchParams.get('s')" : "'unmatched-session'"
              }}}),${JSON.stringify(shop)})</script>`,
            })
          }
        }
        return route.fulfill({ headers: { 'Access-Control-Allow-Origin': shop }, body: '' })
      }
      if (url.hostname === 'checkout.example.test') return route.fulfill({ body: 'Synthetic hosted checkout' })
      if (url.origin !== shop) return route.abort()
      if (url.pathname.startsWith('/api/')) {
        let data = {}
        if (url.pathname === '/api/kount/ddc-config') {
          configReads++
          data = { enabled: collectorMode !== 'disabled' && (collectorMode !== 'recover-disabled' || configReads > 1),
            clientId: collectorMode === 'repeat-changed-client' && submissions.length > 0
              ? 'client_synthetic_changed' : 'client_synthetic', environment: 'TEST' }
        }
        if (url.pathname === '/api/payments-status') data = { paymentsEnabled: true }
        if (url.pathname === '/api/collections') data = []
        if (url.pathname === '/api/products/kount-test') data = product
        if (url.pathname === '/api/collections/kount-test') data = { id: 'kount-test', name: 'Synthetic collection' }
        if (url.pathname === '/api/collections/kount-test/products') data = [product]
        if (url.pathname.startsWith('/api/create-')) {
          submissions.push({ route: url.pathname, data: route.request().postDataJSON() })
          data = { url: 'https://checkout.example.test/test', sessionId: 'cs_synthetic' }
        }
        return route.fulfill({ json: data })
      }
      const asset = url.pathname.startsWith('/assets/') ? url.pathname : '/index.html'
      const contentType = asset.endsWith('.js') ? 'application/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html'
      return route.fulfill({ headers, contentType, body: await readFile(`dist${asset}`) })
    })
    const configReady = page.waitForResponse(response => new URL(response.url()).pathname === '/api/kount/ddc-config')
    const firstFrame = collectorMode === 'recover-failed' ?
      page.waitForResponse(response => new URL(response.url()).pathname === '/logo.htm') : null
    await page.goto(shop + path)
    await configReady
    if (firstFrame) {
      // Let the first collector response finish before using the same tab.
      await firstFrame
      await page.waitForLoadState('networkidle')
    }
    await action(page)
    await page.waitForURL('https://checkout.example.test/test')
    assert.equal(submissions.length, 1)
    const [submission] = submissions
    assert.equal(submission.route, expectedRoute)
    if ((['complete', 'timeout', 'recover-disabled', 'recover-failed'].includes(collectorMode) || repeat)) {
      assert.equal(submission.data.kountDdcStatus, collectorMode === 'timeout' ? 'timeout' : 'collected')
      assert.match(submission.data.kountSessionId, /^[a-f0-9]{32}$/)
      assert.deepEqual([...collectorIds], [submission.data.kountSessionId])
    } else {
      assert.equal(submission.data.kountDdcStatus, collectorMode)
      assert.ok(!('kountSessionId' in submission.data))
    }
    if (collectorMode === 'skipped') assert.equal(frameRequests, 0)
    if (collectorMode.startsWith('recover-')) assert.equal(configReads, 2)
    const { items, priceId } = submission.data
    assert.equal(priceId ?? items[0].stripePriceId ?? items[0].priceId, product.stripePriceId)
    if (repeat) {
      // Return from hosted Checkout in the same tab, then use Cart.
      await page.goto(shop + '/products/kount-test')
      await cartBuy(page)
      await page.waitForURL('https://checkout.example.test/test')
      assert.equal(submissions.length, 2)
      const [, followup] = submissions
      assert.equal(followup.route, '/api/create-cart-checkout-session')
      assert.equal(frameRequests, 1)
      if (collectorMode === 'repeat-changed-client') {
        assert.equal(followup.data.kountDdcStatus, 'skipped')
        assert.ok(!('kountSessionId' in followup.data))
      } else {
        assert.equal(followup.data.kountDdcStatus, 'reused')
        assert.equal(followup.data.kountSessionId, submission.data.kountSessionId)
      }
      console.log(`Buy Now followed by Cart in one tab (${followup.data.kountDdcStatus})`)
    } else {
      console.log(`${path} -> ${submission.route} (${submission.data.kountDdcStatus})`)
    }
    return submission.data.kountSessionId
  } finally {
    await context.close()
  }
}

const buy = page => page.getByRole('button', { name: 'Buy Now', exact: true }).click()
const cartBuy = async page => {
  await page.getByRole('button', { name: 'Add to Cart', exact: true }).click()
  await page.getByRole('button', { name: 'Checkout', exact: true }).click()
}

try {
  const direct = await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session')
  const cart = await scenario('/products/kount-test', cartBuy, '/api/create-cart-checkout-session')
  const card = await scenario('/collections/kount-test', buy, '/api/create-checkout-session')
  assert.equal(new Set([direct, cart, card]).size, 3)
  await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session', 'failed')
  await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session', 'disabled')
  await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session', 'timeout')
  await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session', 'recover-disabled')
  await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session', 'recover-failed')
  await scenario('/products/kount-test', buy, '/api/create-cart-checkout-session', 'skipped')
  await scenario('/collections/kount-test', buy, '/api/create-checkout-session', 'repeat-checkout')
  await scenario('/collections/kount-test', buy, '/api/create-checkout-session', 'repeat-changed-client')
} finally {
  await browser.close()
}
