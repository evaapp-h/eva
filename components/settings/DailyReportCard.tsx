'use client'
import { useCallback, useEffect, useState } from 'react'
import { useToast } from '@/components/ToastProvider'

interface ReportConfig {
  enabled: boolean
  recipients: string[]
  senderInboxId: string | null
  sendTime: string
  lastReportDate: string | null
  lastError: string | null
  inboxes: { id: string; email: string }[]
}

export default function DailyReportCard() {
  const { toast } = useToast()
  const [config, setConfig] = useState<ReportConfig | null>(null)
  const [emails, setEmails] = useState('')
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/settings/report')
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setConfig(data)
      setEmails(data.recipients.join('\n'))
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => { load() }, [load])

  const save = async (): Promise<boolean> => {
    if (!config) return false
    const res = await fetch('/api/settings/report', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: config.enabled,
        recipients: [...new Set(emails.split(/[\s,;]+/).filter(Boolean))],
        senderInboxId: config.senderInboxId,
        sendTime: config.sendTime,
      }),
    })
    if (!res.ok) toast((await res.json()).error, 'error')
    return res.ok
  }

  const run = async (sendNow: boolean) => {
    setBusy(true)
    try {
      if (!(await save())) return
      if (sendNow) {
        const res = await fetch('/api/settings/report', { method: 'POST' })
        const data = await res.json()
        if (!res.ok) { toast(data.error, 'error'); return }
        toast(`Report for ${data.date} sent (${data.total} emails)`, 'success')
      } else {
        toast('Report settings saved', 'success')
      }
      await load()
    } catch {
      toast('Network error', 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12, padding: '20px 24px', marginBottom: 24 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 14 }}>
        Daily Report Email
      </div>
      {loadError && <div className="warning-box">Could not load report settings: {loadError}</div>}
      {!config && !loadError && <div className="loading">Loading...</div>}
      {config && (
        <>
          <div className="two-col">
            <div className="form-group">
              <label className="form-label" htmlFor="report-emails">Send report to (one email per line)</label>
              <textarea id="report-emails" className="form-textarea" rows={4} value={emails} onChange={e => setEmails(e.target.value)} />
            </div>
            <div>
              <div className="form-group">
                <label className="form-label" htmlFor="report-sender">Send from inbox</label>
                <select id="report-sender" className="form-select" value={config.senderInboxId ?? ''} onChange={e => setConfig({ ...config, senderInboxId: e.target.value || null })}>
                  <option value="">Choose a connected Gmail inbox</option>
                  {config.inboxes.map(i => <option key={i.id} value={i.id}>{i.email}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="report-time">Send every day at (default timezone)</label>
                <input id="report-time" type="time" className="form-input" value={config.sendTime} onChange={e => setConfig({ ...config, sendTime: e.target.value })} />
              </div>
            </div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', marginBottom: 14 }}>
            <input type="checkbox" checked={config.enabled} onChange={e => setConfig({ ...config, enabled: e.target.checked })} />
            Send the previous day&apos;s report automatically
          </label>
          {config.lastError && <div className="warning-box" style={{ marginBottom: 14 }}>Last report failed: {config.lastError}</div>}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" onClick={() => run(false)} disabled={busy}>Save</button>
            <button className="btn btn-secondary" onClick={() => run(true)} disabled={busy}>Save and send yesterday&apos;s report now</button>
            {config.lastReportDate && <span className="text-muted text-sm">Last day reported: {config.lastReportDate}</span>}
          </div>
        </>
      )}
    </div>
  )
}
