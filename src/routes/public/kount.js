// Public Kount device-data-collection settings for the storefront.
//
//   GET /api/kount/device-config
//     → { enabled: false }                                   screening off
//     → { enabled: true, clientId, environment: TEST|PROD }  collector on
//
// Only non-secret values: the Kount client (merchant) id is embedded in every
// browser collector call anyway. The environment is derived from the single
// KOUNT_ENVIRONMENT selector (SANDBOX → TEST, PRODUCTION → PROD).
import { Hono } from 'hono'
import { getDeviceCollectionConfig } from '../../services/KountService.js'

const router = new Hono()

router.get('/device-config', async (c) => {
  const config = await getDeviceCollectionConfig(c.env)
  c.header('Cache-Control', 'no-store')
  return c.json(config)
})

export default router
