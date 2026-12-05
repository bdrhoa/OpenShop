// Where the Kount Web Client SDK lands in the frontend build, and how it is
// kept out of git and GitHub releases.
//
// The SDK's license (node_modules/@kount/kount-web-client-sdk/LICENSE) grants
// use for calls to Kount's Risk Inquiry Service but forbids distributing it
// in products or in object code form. OpenShop commits dist/ and publishes
// built assets as release files, so the SDK is built into its own chunk under
// dist/assets/kount/ and that directory is excluded from:
//   - git (.gitignore and the CI `git add -f dist/` step)
//   - assets-manifest.json / dist/asset-manifest.json (which drive releases)
// A shop deployed with `npm run build` + wrangler serves the chunk normally.
// See docs/KOUNT.md "Device data collection".

export const KOUNT_DDC_PACKAGE = '@kount/kount-web-client-sdk'
export const KOUNT_DDC_CHUNK_NAME = 'kount-ddc'
/** Path under dist/ (POSIX separators). */
export const KOUNT_DDC_ASSET_DIR = 'assets/kount'

/** Rollup manualChunks hook: put the SDK (and only it) in its own chunk. */
export function kountManualChunk(id) {
  return id.replace(/\\/g, '/').includes(`/node_modules/${KOUNT_DDC_PACKAGE}/`) ? KOUNT_DDC_CHUNK_NAME : undefined
}

/** Rollup chunkFileNames: the Kount chunk goes under assets/kount/. */
export function chunkFileName(chunkInfo) {
  return chunkInfo.name === KOUNT_DDC_CHUNK_NAME
    ? `${KOUNT_DDC_ASSET_DIR}/[name]-[hash].js`
    : 'assets/[name]-[hash].js'
}

/** True for a dist-relative path that must never be committed or released. */
export function isKountDdcAsset(relativePath) {
  const p = relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  return p === KOUNT_DDC_ASSET_DIR || p.startsWith(`${KOUNT_DDC_ASSET_DIR}/`)
}
