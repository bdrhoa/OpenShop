import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  __resetDeviceCollectionForTests,
  getDeviceSessionId,
  startDeviceCollection,
  waitForDeviceCollection,
} from '../../../src/lib/kountDevice.js'
import {
  chunkFileName,
  isKountDdcAsset,
  kountManualChunk,
  KOUNT_DDC_CHUNK_NAME,
} from '../../../scripts/kount-ddc-assets.js'

function memoryStorage() {
  const m = new Map()
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }
}

const enabled = { enabled: true, clientId: '900900', environment: 'TEST' }

describe('Kount device data collection (browser)', () => {
  beforeEach(() => {
    __resetDeviceCollectionForTests()
    vi.stubGlobal('window', { sessionStorage: memoryStorage(), crypto: globalThis.crypto })
    vi.spyOn(console, 'info').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('keeps one device session id per browser session', () => {
    const a = getDeviceSessionId()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(getDeviceSessionId()).toBe(a)
  })

  it('does not load the SDK when screening is off', async () => {
    const loadSdk = vi.fn()
    expect(await startDeviceCollection({ fetchConfig: async () => ({ enabled: false }), loadSdk })).toBe('disabled')
    expect(loadSdk).not.toHaveBeenCalled()
  })

  it('starts the SDK with the server config and the checkout session id', async () => {
    let call
    const kountSDK = vi.fn((config, sessionId) => {
      call = { config, sessionId }
      setTimeout(() => config.callbacks['collect-end']({ SessionID: sessionId }), 5)
      return {}
    })
    const outcome = await startDeviceCollection({ fetchConfig: async () => enabled, loadSdk: async () => kountSDK })
    expect(outcome).toBe('collected')
    expect(call.config).toMatchObject({ clientID: '900900', environment: 'TEST', isSinglePageApp: true })
    expect(call.sessionId).toBe(getDeviceSessionId())
    // Repeated starts share the first run.
    await startDeviceCollection({ fetchConfig: async () => enabled, loadSdk: async () => kountSDK })
    expect(kountSDK).toHaveBeenCalledTimes(1)
  })

  it('reports distinct failures and never rejects', async () => {
    expect(await startDeviceCollection({ fetchConfig: async () => { throw new Error('HTTP 500') } })).toBe('config_unavailable')
    __resetDeviceCollectionForTests()
    expect(await startDeviceCollection({ fetchConfig: async () => enabled, loadSdk: async () => { throw new Error('chunk 404') } })).toBe('sdk_load_failed')
    __resetDeviceCollectionForTests()
    expect(await startDeviceCollection({ fetchConfig: async () => enabled, loadSdk: async () => () => false })).toBe('start_failed')
    __resetDeviceCollectionForTests()
    expect(await startDeviceCollection({ fetchConfig: async () => enabled, loadSdk: async () => () => { throw new Error('boom') } })).toBe('start_failed')
  })

  it('bounds the wait before redirecting to checkout', async () => {
    startDeviceCollection({ fetchConfig: async () => enabled, loadSdk: async () => () => ({}) }) // never ends
    const started = Date.now()
    expect(await waitForDeviceCollection(50)).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('returns as soon as collection ends', async () => {
    startDeviceCollection({
      fetchConfig: async () => enabled,
      loadSdk: async () => (config) => {
        setTimeout(() => config.callbacks['collect-end']({}), 5)
        return {}
      },
    })
    expect(await waitForDeviceCollection(5000)).toBe('collected')
  })
})

describe('Kount SDK build isolation', () => {
  it('puts only the Kount SDK in the kount-ddc chunk under assets/kount/', () => {
    expect(kountManualChunk('/repo/node_modules/@kount/kount-web-client-sdk/kount-web-client-sdk.js')).toBe(KOUNT_DDC_CHUNK_NAME)
    expect(kountManualChunk('C:\\repo\\node_modules\\@kount\\kount-web-client-sdk\\kount-web-client-sdk.js')).toBe(KOUNT_DDC_CHUNK_NAME)
    expect(kountManualChunk('/repo/node_modules/react/index.js')).toBeUndefined()
    expect(kountManualChunk('/repo/src/lib/kountDevice.js')).toBeUndefined()
    expect(chunkFileName({ name: KOUNT_DDC_CHUNK_NAME })).toBe('assets/kount/[name]-[hash].js')
    expect(chunkFileName({ name: 'Editor' })).toBe('assets/[name]-[hash].js')
  })

  it('identifies files that must never be committed or released', () => {
    expect(isKountDdcAsset('assets/kount/kount-ddc-abc.js')).toBe(true)
    expect(isKountDdcAsset('/assets/kount/kount-ddc-abc.js')).toBe(true)
    expect(isKountDdcAsset('assets/kountry.js')).toBe(false)
    expect(isKountDdcAsset('assets/index-abc.js')).toBe(false)
  })
})
