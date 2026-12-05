// Ensures a site's wrangler TOML carries what Kount fraud screening needs:
//   - the KOUNT_ORDERS Durable Object binding (KountOrderCoordinator),
//   - its SQLite-backed class migration (Workers Free plan compatible),
//   - the */5 cron trigger that runs Kount recovery (scheduled()).
//
// Deploy copies toml/<site>.toml over the root wrangler.toml, so the stored
// per-site file is the effective source; deploy.js patches and saves it.
// Idempotent: an already-complete config is returned unchanged.

export const KOUNT_DO_TOML = `
# Kount fraud screening: one Durable Object per checkout (single writer)
[[durable_objects.bindings]]
name = "KOUNT_ORDERS"
class_name = "KountOrderCoordinator"

[[migrations]]
tag = "kount-v1"
new_sqlite_classes = ["KountOrderCoordinator"]
`

export const KOUNT_CRON_TOML = `
# Scheduled recovery for Kount fraud screening (pending Kount status
# reports, deferred reviewer webhooks, unfinished captures and refunds).
[triggers]
crons = ["*/5 * * * *"]
`

export function ensureKountWorkerConfig(toml) {
  let out = toml
  const changes = []
  if (!/class_name\s*=\s*"KountOrderCoordinator"/.test(out)) {
    out = `${out.trimEnd()}\n${KOUNT_DO_TOML}`
    changes.push('durable_object_binding')
  } else if (!/new_sqlite_classes\s*=\s*\[[^\]]*"KountOrderCoordinator"/.test(out) && !/new_classes\s*=\s*\[[^\]]*"KountOrderCoordinator"/.test(out)) {
    out = `${out.trimEnd()}\n\n[[migrations]]\ntag = "kount-v1"\nnew_sqlite_classes = ["KountOrderCoordinator"]\n`
    changes.push('durable_object_migration')
  }
  if (!/^\s*\[triggers\]/m.test(out)) {
    out = `${out.trimEnd()}\n${KOUNT_CRON_TOML}`
    changes.push('cron_trigger')
  } else if (!/crons\s*=\s*\[[^\]]*"\*\/5 \* \* \* \*"/.test(out)) {
    changes.push('cron_trigger_differs')
  }
  return { toml: out, changes }
}
