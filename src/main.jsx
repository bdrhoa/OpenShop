import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './styles/storefront-theme.css'
import App from './App.jsx'
import { startDeviceCollection } from './lib/kountDevice.js'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Kount device data collection starts on every storefront entry (deep links
// included), because hosted Checkout can be reached without a checkout page.
// It is off unless the server reports fraud screening enabled.
if (!window.location.pathname.startsWith('/admin')) {
  startDeviceCollection()
}

window.addEventListener('vite:preloadError', (event) => {
  // A missing Kount device-data chunk (not shipped in release builds) is
  // handled by the collector itself; reloading would not fix it.
  if (String(event.payload?.message || event.payload || '').includes('/assets/kount/')) return
  event.preventDefault()
  const key = 'openshop-preload-reload'
  const last = Number(sessionStorage.getItem(key) || 0)
  if (Date.now() - last > 10000) {
    sessionStorage.setItem(key, String(Date.now()))
    window.location.reload()
  }
})
