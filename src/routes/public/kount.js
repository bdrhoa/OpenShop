import { Hono } from 'hono'
import { getFraudSettings } from '../../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../../utils/kv.js'

const router = new Hono()

router.get('/ddc-config', async (c) => {
  c.header('Cache-Control', 'no-store')
  const config = await getFraudSettings(getKVNamespace(c.env), c.env)
  return c.json({ enabled: config.enabled, clientId: config.enabled ? config.clientId : '', environment: config.ddcEnvironment })
})

export default router
