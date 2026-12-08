// Storefront API client
import apiClient from './client.js'
import { API_ENDPOINTS } from './endpoints.js'
import { getCheckoutDeviceFields } from '../lib/kountDdc.js'

export const storefrontAPI = {
  /**
   * Get storefront theme
   */
  getTheme: () => apiClient.get(API_ENDPOINTS.storefront.theme),
  getPage: (slug) => apiClient.get(API_ENDPOINTS.storefront.page(slug)),

  /**
   * Get store settings
   */
  getStoreSettings: () => apiClient.get(API_ENDPOINTS.storeSettings.get),

  /**
   * Get contact email
   */
  getContactEmail: () => apiClient.get(API_ENDPOINTS.storeSettings.contactEmail),

  /**
   * Create checkout session
   */
  createCheckoutSession: async (priceId) =>
    apiClient.post(API_ENDPOINTS.checkout.createSession, { priceId, ...(await getCheckoutDeviceFields()) }),

  /**
   * Create cart checkout session
   */
  createCartCheckoutSession: async (items) =>
    apiClient.post(API_ENDPOINTS.checkout.createCartSession, { items, ...(await getCheckoutDeviceFields()) }),

  /**
   * Get checkout session
   */
  getCheckoutSession: (sessionId) => 
    apiClient.get(API_ENDPOINTS.checkout.getSession(sessionId)),

  /**
   * Get image proxy URL
   */
  getImageProxyUrl: (src) => API_ENDPOINTS.imageProxy(src)
}

