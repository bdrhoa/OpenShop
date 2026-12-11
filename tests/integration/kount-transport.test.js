import { afterEach, describe, expect, it, vi } from 'vitest'
import { kountRequest } from '../../src/services/KountClient.js'

const settings = {
  tokenUrl: 'https://login.example.test/as/token',
  ordersUrl: 'https://commerce.example.test/commerce/v2/orders',
  clientId: 'synthetic',
  retries: 3,
}

function transport(responses) {
  const fetch = vi.fn(async () => {
    if (!responses.length) throw new Error('Unexpected provider request')
    const response = responses.shift()
    if (response instanceof Error) throw response
    return response
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const token = id => Response.json({ access_token: id, expires_in: 3600 })

afterEach(() => vi.unstubAllGlobals())

describe('Kount provider transport', () => {
  it('shares the retry budget across token failure, token refresh and evaluation', async () => {
    const fetch = transport([
      Response.json({}, { status: 503 }),
      token('bearer_before_refresh'),
      Response.json({}, { status: 401 }),
      token('bearer_after_refresh'),
      Response.json({ order: { orderId: 'synthetic' } }),
    ])
    const config = { ...settings, apiKey: 'synthetic_refresh_key' }
    expect(await kountRequest(config, 'POST', '?riskInquiry=true', {})).toMatchObject({
      attempts: 3, data: { order: { orderId: 'synthetic' } },
    })
    expect(fetch.mock.calls[2][1].headers.Authorization).toBe('Bearer bearer_before_refresh')
    expect(fetch.mock.calls[4][1].headers.Authorization).toBe('Bearer bearer_after_refresh')
    fetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
    expect(await kountRequest(config, 'PATCH', '/synthetic', {})).toMatchObject({ attempts: 1, data: null })
    expect(fetch.mock.lastCall[1].headers.Authorization).toBe('Bearer bearer_after_refresh')
  })

  it.each(['90', new Date(Date.now() + 90000).toUTCString()])(
    'defers a Retry-After value beyond the deadline (%s)',
    async value => {
      const fetch = transport([
        token('bearer_rate_limited'),
        Response.json({}, { status: 429, headers: { 'Retry-After': value } }),
      ])
      const result = await kountRequest({ ...settings, apiKey: `synthetic_${value}` }, 'POST', '?riskInquiry=true', {})
      expect(result).toMatchObject({ attempts: 1, reason: 'http_429', ambiguous: false })
      expect(result.retryAt).toBeGreaterThan(Date.now() + 75000)
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )

  it('stops an ambiguous create without replaying it', async () => {
    const fetch = transport([token('bearer_ambiguous'), new TypeError('Evaluation response lost')])
    const result = await kountRequest({ ...settings, apiKey: 'synthetic_ambiguous_key' }, 'POST', '?riskInquiry=true', {})
    expect(result).toMatchObject({ attempts: 1, reason: 'transport', ambiguous: true })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('uses all configured evaluation attempts for returned 5xx responses', async () => {
    const fetch = transport([
      token('bearer_gateway'),
      ...[500, 502, 503, 504].map(status => Response.json({}, { status })),
    ])
    const result = await kountRequest({ ...settings, apiKey: 'synthetic_gateway_key' }, 'POST', '?riskInquiry=true', {})
    expect(result).toMatchObject({ attempts: 4, reason: 'http_504', ambiguous: false })
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('caps repeated definite failures at the configured additional attempts', async () => {
    const fetch = transport(Array.from({ length: 4 }, () => Response.json({}, { status: 503 })))
    const result = await kountRequest({ ...settings, apiKey: 'synthetic_exhaustion_key' }, 'GET', '/synthetic')
    expect(result).toMatchObject({ attempts: 4, reason: 'http_503', ambiguous: false })
    expect(fetch).toHaveBeenCalledTimes(4)
  })
})
