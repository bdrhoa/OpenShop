// Route registration - imports and registers all routes
import { Hono } from 'hono'

// Public routes
import productsRouter from './public/products.js'
import collectionsRouter from './public/collections.js'
import storefrontRouter from './public/storefront.js'
import checkoutRouter from './public/checkout.js'
import imageProxyRouter from './public/imageProxy.js'
import storeSettingsRouter, { contactEmailRouter } from './public/storeSettings.js'
import imagesRouter from './public/images.js'
import pagesRouter from './public/pages.js'

// Admin routes
import authRouter from './admin/auth.js'
import adminProductsRouter from './admin/products.js'
import adminCollectionsRouter from './admin/collections.js'
import analyticsRouter from './admin/analytics.js'
import mediaRouter from './admin/media.js'
import storageRouter from './admin/storage.js'
import settingsRouter from './admin/settings.js'
import aiRouter from './admin/ai.js'
import agentRouter, { setAgentApp } from './admin/agent.js'
import { isStripeConfigured } from '../services/StripeService.js'
import { resolveSetting } from '../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../utils/kv.js'
import developerSettingsRouter from './admin/developer-settings.js'
import fraudRouter from './admin/fraud.js'

// Provider webhook processors (one module per provider)
import stripeWebhookRouter from './webhooks/stripe.js'
import kountWebhookRouter from './webhooks/kount.js'
import { FraudScreeningService } from '../services/FraudScreeningService.js'
import { STRIPE_WEBHOOK_PATH, KOUNT_WEBHOOK_PATH } from '../config/kount.js'

/**
 * Register all routes on the app
 * @param {Hono} app - Hono app instance
 */
export function registerRoutes(app) {
  // Give the agent route access to the full app so its tools can invoke
  // existing admin endpoints in-process (auth, Stripe sync, limits all apply).
  setAgentApp(app)

  // Health check
  app.get('/api/health', (c) => {
    return c.json({ status: 'healthy', timestamp: new Date().toISOString() })
  })

  // Whether the store can take money yet.
  //
  // Public because the storefront needs it to decide whether to render a Buy
  // button, and it reveals nothing sensitive: only that a key is or is not
  // present, never the key itself. Resolved through Developer Settings so a
  // key set in the admin panel enables checkout without a redeploy.
  app.get('/api/payments-status', async (c) => {
    const stripeKey = await resolveSetting(
      getKVNamespace(c.env),
      c.env,
      'STRIPE_SECRET_KEY',
    )
    return c.json({ paymentsEnabled: isStripeConfigured(stripeKey) })
  })

  // Browser device data collection (DDC) configuration for the Kount Web
  // Client SDK. The client ID is not a secret; API keys never leave the Worker.
  app.get('/api/kount/ddc-config', async (c) => {
    const { config, error } = await FraudScreeningService.loadKountConfig(getKVNamespace(c.env), c.env)
    if (error || !config) return c.json({ enabled: false, reason: 'config_invalid' })
    if (!config.ddcConfigured) return c.json({ enabled: false, reason: 'not_configured' })
    return c.json({ enabled: true, clientId: config.clientId, environment: config.ddcEnvironment })
  })

  // Provider webhooks (signature-verified, unauthenticated by design)
  app.route(STRIPE_WEBHOOK_PATH, stripeWebhookRouter)
  app.route(KOUNT_WEBHOOK_PATH, kountWebhookRouter)

  // Public API routes
  app.route('/api/products', productsRouter)
  app.route('/api/collections', collectionsRouter)
  app.route('/api/storefront', storefrontRouter)
  app.route('/api', checkoutRouter) // /api/create-checkout-session, etc.
  app.route('/api/image-proxy', imageProxyRouter)
  app.route('/api/store-settings', storeSettingsRouter)
  app.route('/api/contact-email', contactEmailRouter)
  app.route('/api/images', imagesRouter)
  app.route('/api/storefront/pages', pagesRouter)

  // Admin API routes
  app.route('/api/admin', authRouter) // /api/admin/login
  app.route('/api/admin/products', adminProductsRouter)
  app.route('/api/admin/collections', adminCollectionsRouter)
  app.route('/api/admin/analytics', analyticsRouter)
  app.route('/api/admin/media', mediaRouter)
  app.route('/api/admin/storage', storageRouter)
  app.route('/api/admin', settingsRouter) // /api/admin/storefront/theme, etc.
  app.route('/api/admin/ai', aiRouter)
  app.route('/api/admin/agent', agentRouter) // /api/admin/agent/chat, /models
  app.route('/api/admin/developer-settings', developerSettingsRouter)
  app.route('/api/admin/fraud', fraudRouter)
}
