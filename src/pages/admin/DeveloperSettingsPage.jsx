import { useEffect, useState } from 'react'
import { adminApiRequest, clearMustChangePassword } from '../../lib/auth'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { AdminPageHeader } from '../../components/admin/AdminPageHeader'

/**
 * Developer settings — API keys and runtime options, editable without a
 * terminal.
 *
 * Secret values are write-only: the API reports whether a key is set and
 * where it came from, never the value itself. Clearing a field removes the
 * override and falls back to the Worker binding.
 */
export function DeveloperSettingsPage() {
  const [fields, setFields] = useState(null)
  const [webhooks, setWebhooks] = useState(null)
  const [drafts, setDrafts] = useState({})
  const [status, setStatus] = useState(null)
  const [saving, setSaving] = useState(false)
  const [modelOptions, setModelOptions] = useState(null)
  const [registering, setRegistering] = useState(false)
  const [registration, setRegistration] = useState(null)

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [pwStatus, setPwStatus] = useState(null)
  const [pwSaving, setPwSaving] = useState(false)

  async function load() {
    const data = await adminApiRequest('/api/admin/developer-settings')
    const body = await data.json()
    setFields(body.fields)
    setWebhooks(body.webhooks || null)
  }

  useEffect(() => {
    load().catch((err) => setStatus({ error: err.message }))
    adminApiRequest('/api/admin/developer-settings/models')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`Request failed (${res.status})`))))
      .then(setModelOptions)
      .catch(() => {
        // Listing unavailable — the two model fields fall back to text inputs.
        setModelOptions({ imageModels: [], textModels: [] })
      })
  }, [])

  async function save() {
    setSaving(true)
    setStatus(null)
    try {
      const res = await adminApiRequest('/api/admin/developer-settings', {
        method: 'PUT',
        body: JSON.stringify(drafts),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !Array.isArray(body.fields)) {
        throw new Error(body.error || `Save failed (${res.status})`)
      }
      setFields(body.fields)
      setWebhooks(body.webhooks || null)
      setDrafts({})
      setStatus({ ok: 'Saved. Changes take effect on the next request.' })
    } catch (err) {
      setStatus({ error: err.message })
    } finally {
      setSaving(false)
    }
  }

  // Create (or repair) the Stripe webhook endpoint with the store's own
  // Stripe key. The server stores the signing secret; it never reaches here.
  async function registerStripeWebhook({ rotate = false } = {}) {
    if (rotate && !window.confirm('Create a new Stripe webhook endpoint and signing secret? The old OpenShop endpoint at this URL will be deleted.')) return
    setRegistering(true)
    setRegistration(null)
    try {
      const res = await adminApiRequest('/api/admin/developer-settings/stripe-webhook', {
        method: 'POST',
        body: JSON.stringify({ rotate }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body.registration) {
        throw new Error(body.error || `Registration failed (${res.status})`)
      }
      if (Array.isArray(body.fields)) setFields(body.fields)
      if (body.webhooks) setWebhooks(body.webhooks)
      setRegistration({ ok: body.registration })
    } catch (err) {
      setRegistration({ error: err.message })
    } finally {
      setRegistering(false)
    }
  }

  async function changePassword(e) {
    e.preventDefault()
    setPwSaving(true)
    setPwStatus(null)
    try {
      const res = await adminApiRequest('/api/admin/developer-settings/password', {
        method: 'PUT',
        body: JSON.stringify({ currentPassword, newPassword }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || 'Could not change password')
      }
      setCurrentPassword('')
      setNewPassword('')
      clearMustChangePassword()
      setPwStatus({ ok: 'Password changed. Sign in again with the new password.' })
      await load()
    } catch (err) {
      setPwStatus({ error: err.message })
    } finally {
      setPwSaving(false)
    }
  }

  if (!fields) {
    return (
      <section className="admin-section">
        <AdminPageHeader title="Developer settings" />
        <p className="mt-2 text-sm text-[var(--os-color-text-secondary)]" aria-busy="true">Loading…</p>
      </section>
    )
  }

  const editable = fields.filter((f) => !f.isPassword && f.group !== 'fraud')
  const fraudFields = fields.filter((f) => !f.isPassword && f.group === 'fraud')

  const MODEL_LISTS = {
    OPENROUTER_IMAGE_MODEL: { list: 'imageModels', current: 'currentImageModel' },
    OPENROUTER_MODEL: { list: 'textModels', current: 'currentTextModel' },
  }

  const renderModelSelect = (field, keys) => {
    const models = modelOptions?.[keys.list] || []
    const value = drafts[field.key] ?? field.value ?? ''
    const listed = models.some((m) => m.id === value)

    return (
      <select
        id={`ds-${field.key}`}
        value={value}
        onChange={(e) => setDrafts({ ...drafts, [field.key]: e.target.value })}
        className="admin-select mt-1 w-full"
      >
        <option value="">Not set (use environment default)</option>
        {!listed && value && (
          <option value={value}>{value} (saved override)</option>
        )}
        {models.map((m) => (
          <option key={m.id} value={m.id}>{m.name}</option>
        ))}
      </select>
    )
  }


  const renderField = (field) => {
    const modelKeys = modelOptions ? MODEL_LISTS[field.key] : undefined
    const useSelect = Boolean(modelKeys) && (
      (modelOptions?.[modelKeys.list] || []).length > 0 ||
      Boolean(modelOptions?.[modelKeys.current])
    )
    const draftValue = drafts[field.key] ?? (field.secret ? '' : field.value ?? '')
    const onChange = (e) => setDrafts({ ...drafts, [field.key]: e.target.value })

    let control
    if (useSelect) {
      control = renderModelSelect(field, modelKeys)
    } else if (field.options) {
      control = (
        <select id={`ds-${field.key}`} value={draftValue} onChange={onChange} className="admin-select mt-1 w-full">
          <option value="">{`Not set (use environment${field.default ? `, default ${field.default}` : ''})`}</option>
          {field.options.map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      )
    } else if (field.multiline) {
      control = (
        <textarea
          id={`ds-${field.key}`}
          value={draftValue}
          onChange={onChange}
          rows={4}
          spellCheck={false}
          placeholder="Not set"
          className="admin-input mt-1 w-full font-mono text-xs"
        />
      )
    } else {
      control = (
        <Input
          id={`ds-${field.key}`}
          type={field.secret ? 'password' : 'text'}
          autoComplete="off"
          value={draftValue}
          placeholder={
            field.secret
              ? (field.configured ? '•••••••• (set — type to replace)' : 'Not set')
              : 'Not set'
          }
          onChange={onChange}
          className="mt-1"
        />
      )
    }

    return (
      <div key={field.key}>
        <label
          htmlFor={`ds-${field.key}`}
          className="block text-sm font-medium text-[var(--os-color-text)]"
        >
          {field.label}
        </label>
        {control}
        <p className="mt-1 text-xs text-[var(--admin-text-muted)]">
          {field.source === 'settings' && 'Set here.'}
          {field.source === 'environment' && 'Currently from the Worker environment.'}
          {field.source === 'unset' && (field.default ? `Not configured — default ${field.default}.` : 'Not configured.')}
        </p>
        {field.envError && (
          <p role="alert" className="mt-1 text-xs text-[var(--admin-error)]">Environment value is invalid: {field.envError}</p>
        )}
      </div>
    )
  }

  return (
    <section className="admin-section max-w-2xl space-y-5">
      <AdminPageHeader
        title="Developer settings"
        description="API keys and runtime options. Values saved here take effect immediately and override the Worker environment. Clear a field to go back to the environment value."
      />

      <div className="mt-5 space-y-4">
        {editable.map(renderField)}
      </div>

      <h3 className="pt-4 text-lg font-semibold text-[var(--admin-text-primary)]">Fraud screening (Kount)</h3>
      <p className="mt-1.5 text-sm text-[var(--admin-text-secondary)]">
        Every paid order is screened before it can be fulfilled. Orders stay on hold while screening is
        pending, under review, or declined. Register the Kount URL with Kount; the Stripe webhook can be
        registered from here. The URLs are shown for reference and cannot be edited.
      </p>
      {webhooks && (
        <div className="mt-3 space-y-3">
          {[
            { id: 'kount', label: 'Kount webhook URL', value: webhooks.kount },
            { id: 'stripe', label: 'Stripe webhook URL', value: webhooks.stripe },
          ].map((w) => (
            <div key={w.id}>
              <label htmlFor={`ds-webhook-${w.id}`} className="block text-sm font-medium text-[var(--os-color-text)]">
                {w.label}
              </label>
              <Input
                id={`ds-webhook-${w.id}`}
                data-testid={`webhook-url-${w.id}`}
                readOnly
                value={w.value || 'Set SITE_URL to show this URL'}
                onFocus={(e) => e.target.select()}
                className="mt-1 font-mono text-xs"
              />
            </div>
          ))}
        </div>
      )}
      {webhooks && (() => {
        const stripeKeySet = fields.some((f) => f.key === 'STRIPE_SECRET_KEY' && f.configured)
        const secretSet = fields.some((f) => f.key === 'STRIPE_WEBHOOK_SECRET' && f.configured)
        const r = registration?.ok
        return (
          <div className="mt-4 rounded-md border border-[var(--admin-border-primary)] p-3" data-testid="stripe-webhook-registration">
            <p className="text-sm text-[var(--admin-text-secondary)]">
              {secretSet
                ? 'A Stripe webhook signing secret is saved. Register again to repair the endpoint\'s events.'
                : 'Stripe is not sending events to this store yet. Register the webhook so paid orders are screened.'}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                type="button"
                data-testid="register-stripe-webhook"
                onClick={() => registerStripeWebhook()}
                disabled={registering || !stripeKeySet || !webhooks.stripe}
              >
                {registering ? 'Registering…' : 'Register Stripe webhook'}
              </Button>
              {secretSet && (
                <Button type="button" variant="outline" onClick={() => registerStripeWebhook({ rotate: true })} disabled={registering || !stripeKeySet}>
                  Replace endpoint and secret
                </Button>
              )}
            </div>
            {!stripeKeySet && (
              <p className="mt-2 text-xs text-[var(--admin-text-secondary)]">Save a Stripe secret key first.</p>
            )}
            {r && (
              <p role="status" className="mt-2 text-sm text-[var(--admin-text-secondary)]">
                {r.status === 'created' ? 'Webhook endpoint created' : 'Webhook endpoint updated'} ({r.livemode ? 'live' : 'test'} mode, {r.endpointId}) with {r.events.length} events. The signing secret is saved.
                {r.removedEndpointIds.length > 0 && ` Removed ${r.removedEndpointIds.length} older OpenShop endpoint(s).`}
                {r.otherEndpointIds.length > 0 && ` ${r.otherEndpointIds.length} other endpoint(s) at this URL were not created by OpenShop; delete them in the Stripe Dashboard if their deliveries fail.`}
              </p>
            )}
            {registration?.error && (
              <p role="alert" className="mt-2 text-sm text-[var(--admin-error)]">{registration.error}</p>
            )}
          </div>
        )
      })()}
      <div className="mt-4 space-y-4">
        {fraudFields.map(renderField)}
      </div>

      {status?.error && (
        <p role="alert" className="mt-4 text-sm text-[var(--admin-error)]">{status.error}</p>
      )}
      {status?.ok && (
        <p role="status" className="mt-4 text-sm text-[var(--admin-text-secondary)]">{status.ok}</p>
      )}

      <div className="mt-5">
        <Button onClick={save} disabled={saving || Object.keys(drafts).length === 0}>
          {saving ? 'Saving…' : 'Save settings'}
        </Button>
      </div>

      <hr className="my-8 border-[var(--admin-border-primary)]" />

      <h3 className="text-lg font-semibold text-[var(--admin-text-primary)]">Admin password</h3>
      <p className="mt-1.5 text-sm text-[var(--admin-text-secondary)]">
        Changing this signs out every admin session immediately. The current
        password is required, so an unattended session cannot be used to take
        the store over.
      </p>

      <form className="mt-4 space-y-4" onSubmit={changePassword}>
        <div>
          <label htmlFor="ds-current-pw" className="block text-sm font-medium text-[var(--admin-text-primary)]">
            Current password
          </label>
          <Input
            id="ds-current-pw"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="mt-1"
          />
        </div>
        <div>
          <label htmlFor="ds-new-pw" className="block text-sm font-medium text-[var(--admin-text-primary)]">
            New password
          </label>
          <Input
            id="ds-new-pw"
            type="password"
            autoComplete="new-password"
            minLength={8}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="mt-1"
          />
          <p className="mt-1 text-xs text-[var(--admin-text-muted)]">At least 8 characters.</p>
        </div>

        {pwStatus?.error && (
          <p role="alert" className="text-sm text-[var(--admin-error)]">{pwStatus.error}</p>
        )}
        {pwStatus?.ok && (
          <p role="status" className="text-sm text-[var(--admin-text-secondary)]">{pwStatus.ok}</p>
        )}

        <Button type="submit" disabled={pwSaving || !currentPassword || !newPassword}>
          {pwSaving ? 'Changing…' : 'Change password'}
        </Button>
      </form>
    </section>
  )
}
