// Every way of creating a site's wrangler config must include the cron that
// drives Kount fraud recovery (src/routes/scheduled.js). Without it, pending
// Kount reports, deferred reviewer webhooks and refund checks only run when an
// admin triggers recovery by hand.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const CRON_BLOCK = /\[triggers\]\s*\ncrons = \["\*\/5 \* \* \* \*"\]/

describe('fraud recovery cron trigger', () => {
  it('is in template.toml.example', () => {
    expect(read('template.toml.example')).toMatch(CRON_BLOCK)
  })

  it('is in the wrangler.toml that scripts/setup.js writes', () => {
    const setup = read('scripts/setup.js')
    const basic = setup.match(/const basicWranglerConfig = `([\s\S]*?)`/)
    expect(basic).not.toBeNull()
    expect(basic[1]).toMatch(CRON_BLOCK)
  })

  it('the worker exports a scheduled handler for it', () => {
    expect(read('src/worker.js')).toMatch(/scheduled\s*[(:]/)
  })
})
