// Admin Kount routes (behind admin auth).
//
//   GET  /api/admin/kount/status                    effective settings, webhook URLs, health
//   POST /api/admin/kount/recover                   run the recovery sweep now
//   POST /api/admin/kount/auth-check                token request against KOUNT_ENVIRONMENT
//   GET  /api/admin/kount/orders/:sessionId         screening state for one checkout
//   GET  /api/admin/kount/orders/:sessionId/provider  Kount Get Order summary
import { Hono } from 'hono'
import { asyncHandler } from '../../middleware/errorHandler.js'
import { ValidationError } from '../../utils/errors.js'
import {
  checkKountAuthentication,
  getKountProviderOrder,
  getKountSnapshot,
  getKountStatus,
  runKountRecovery,
} from '../../services/KountService.js'

const router = new Hono()

function sessionParam(c) {
  const id = c.req.param('sessionId')
  if (!id || !id.startsWith('cs_') || id.length > 255) throw new ValidationError('Invalid session ID format')
  return id
}

router.get('/status', asyncHandler(async (c) => c.json(await getKountStatus(c.env))))

router.post('/recover', asyncHandler(async (c) => c.json(await runKountRecovery(c.env))))

router.post('/auth-check', asyncHandler(async (c) => c.json(await checkKountAuthentication(c.env))))

router.get('/orders/:sessionId', asyncHandler(async (c) => {
  const snapshot = await getKountSnapshot(c.env, sessionParam(c))
  return c.json({ kount: snapshot })
}))

router.get('/orders/:sessionId/provider', asyncHandler(async (c) => {
  return c.json(await getKountProviderOrder(c.env, sessionParam(c)))
}))

export default router
