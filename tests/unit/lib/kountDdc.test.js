// Browser device data collection (DDC) and the checkout handoff.
// The Kount SDK and network are doubles; no browser-to-Sandbox traffic.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  getOrCreateKountSessionId, startKountDeviceCollection, getCheckoutDeviceFields,
  resetKountDeviceCollection, KOUNT_SESSION_STORAGE_KEY,
} from '../../../src/lib/kountDdc.js'
import { redirectToCheckout, startCartCheckout } from '../../../src/lib/stripe.js'

function memoryStorage() {
  const m = new Map()
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }
}

const ENABLED = { enabled: true, clientId: '900900', environment: 'TEST' }
const configFetch = (body, ok = true) => vi.fn(async () => ({ ok, json: async () => body }))

/** SDK double: calls collect-end after `delay` ms (or never when null). */
function sdkDouble({ delay = 0, returns = {} } = {}) {
  const calls = []
  const kountSDK = vi.fn((config, sessionId) => {
    calls.push({ config, sessionId })
    if (delay !== null) setTimeout(() => config.callbacks['collect-end']({}), delay)
    return returns
  })
  return { loadSdk: async () => kountSDK, kountSDK, calls }
}

describe('Kount DDC session IDs', () => {
  it('creates a fresh 32-hex ID per browser session and reuses it within the session', () => {
    const tabA = memoryStorage()
    const tabB = memoryStorage()
    const a1 = getOrCreateKountSessionId(tabA)
    const a2 = getOrCreateKountSessionId(tabA)
    const b1 = getOrCreateKountSessionId(tabB)
    expect(a1).toMatch(/^[a-f0-9]{32}$/)
    expect(a2).toBe(a1)
    expect(b1).not.toBe(a1)
  })

  it('replaces a malformed stored value instead of sending it', () => {
    const s = memoryStorage()
    s.setItem(KOUNT_SESSION_STORAGE_KEY, 'constant-id')
    expect(getOrCreateKountSessionId(s)).toMatch(/^[a-f0-9]{32}$/)
  })

  it('still generates a unique ID when storage is blocked', () => {
    const blocked = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    expect(getOrCreateKountSessionId(blocked)).not.toBe(getOrCreateKountSessionId(blocked))
  })
})

describe('Kount DDC collection outcomes', () => {
  beforeEach(() => resetKountDeviceCollection())

  it('collects with the configured client ID, TEST mode and the session ID', async () => {
    const storage = memoryStorage()
    const sdk = sdkDouble()
    const fields = await getCheckoutDeviceFields({ deps: { fetchImpl: configFetch(ENABLED), loadSdk: sdk.loadSdk, storage } })
    expect(fields).toEqual({ kountSessionId: storage.getItem(KOUNT_SESSION_STORAGE_KEY), kountDdcStatus: 'collected' })
    expect(sdk.calls[0].config).toMatchObject({ clientID: '900900', environment: 'TEST', isSinglePageApp: true })
    expect(sdk.calls[0].sessionId).toBe(fields.kountSessionId)
  })

  it('starts collection once per page load', async () => {
    const sdk = sdkDouble()
    const deps = { fetchImpl: configFetch(ENABLED), loadSdk: sdk.loadSdk, storage: memoryStorage() }
    await Promise.all([startKountDeviceCollection(deps), startKountDeviceCollection(deps), getCheckoutDeviceFields({ deps })])
    expect(sdk.kountSDK).toHaveBeenCalledTimes(1)
  })

  it('reports disabled when Kount is not configured, without an ID', async () => {
    const fields = await getCheckoutDeviceFields({ deps: { fetchImpl: configFetch({ enabled: false }), loadSdk: sdkDouble().loadSdk } })
    expect(fields).toEqual({ kountDdcStatus: 'disabled' })
  })

  it('reports unavailable when the config endpoint fails', async () => {
    const fields = await getCheckoutDeviceFields({ deps: { fetchImpl: vi.fn(async () => { throw new Error('offline') }) } })
    expect(fields).toEqual({ kountDdcStatus: 'unavailable' })
  })

  it('reports failed, without an ID, when the SDK cannot load', async () => {
    const fields = await getCheckoutDeviceFields({
      deps: { fetchImpl: configFetch(ENABLED), loadSdk: async () => { throw new Error('blocked by CSP') }, storage: memoryStorage() },
    })
    expect(fields).toEqual({ kountDdcStatus: 'failed' })
  })

  it('reports failed when the SDK refuses to start', async () => {
    const sdk = sdkDouble({ delay: null, returns: null })
    const fields = await getCheckoutDeviceFields({ deps: { fetchImpl: configFetch(ENABLED), loadSdk: sdk.loadSdk, storage: memoryStorage() } })
    expect(fields).toEqual({ kountDdcStatus: 'failed' })
  })

  it('does not block checkout: after the wait it sends the started ID marked timeout', async () => {
    const storage = memoryStorage()
    const sdk = sdkDouble({ delay: null })
    const fields = await getCheckoutDeviceFields({ maxWaitMs: 20, deps: { fetchImpl: configFetch(ENABLED), loadSdk: sdk.loadSdk, storage } })
    expect(fields).toEqual({ kountSessionId: storage.getItem(KOUNT_SESSION_STORAGE_KEY), kountDdcStatus: 'timeout' })
  })
})

describe('checkout entry paths carry the DDC handoff', () => {
  let posts, assigned

  beforeEach(async () => {
    resetKountDeviceCollection()
    posts = []
    assigned = []
    const storage = memoryStorage()
    vi.stubGlobal('window', { location: { assign: (url) => assigned.push(url) } })
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) })
      return { ok: true, json: async () => ({ url: 'https://checkout.stripe.com/c/pay/test' }) }
    }))
    // Collection already finished on an earlier storefront page.
    await startKountDeviceCollection({ fetchImpl: configFetch(ENABLED), loadSdk: sdkDouble().loadSdk, storage })
    posts.length = 0
  })

  afterEach(() => vi.unstubAllGlobals())

  it('ProductCard Buy Now (redirectToCheckout) posts the session ID to the single-item endpoint', async () => {
    await redirectToCheckout('price_mug')
    expect(posts[0].url).toBe('/api/create-checkout-session')
    expect(posts[0].body).toMatchObject({ priceId: 'price_mug', kountDdcStatus: 'collected' })
    expect(posts[0].body.kountSessionId).toMatch(/^[a-f0-9]{32}$/)
    expect(assigned).toEqual(['https://checkout.stripe.com/c/pay/test'])
  })

  it('Product page Buy Now and Cart (startCartCheckout) post the same session ID to the cart endpoint', async () => {
    await startCartCheckout([{ priceId: 'price_mug', quantity: 1 }])
    await startCartCheckout([{ priceId: 'price_mug', quantity: 2 }, { priceId: 'price_tee', quantity: 1 }])
    expect(posts.map((p) => p.url)).toEqual(['/api/create-cart-checkout-session', '/api/create-cart-checkout-session'])
    expect(posts[0].body.kountSessionId).toMatch(/^[a-f0-9]{32}$/)
    expect(posts[1].body.kountSessionId).toBe(posts[0].body.kountSessionId)
  })

  it('every storefront checkout button uses a DDC-aware helper', () => {
    const src = (p) => readFileSync(new URL(`../../../src/${p}`, import.meta.url), 'utf8')
    expect(src('components/storefront/ProductCard.jsx')).toMatch(/redirectToCheckout\(/)
    expect(src('pages/storefront/ProductPage.jsx')).toMatch(/startCartCheckout\(/)
    expect(src('components/storefront/Cart.jsx')).toMatch(/startCartCheckout\(/)
    expect(src('App.jsx')).toMatch(/startKountDeviceCollection/)
  })
})
