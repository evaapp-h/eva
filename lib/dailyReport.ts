/**
 * lib/dailyReport.ts
 *
 * Emails yesterday's sending result to the addresses in ReportSettings.
 * Called on every cron/worker tick; sends at most one report per day.
 *
 *   Sent       → count only
 *   Not opened → inbox + recipient
 *   Failed     → inbox + recipient + reason
 */
import type { PrismaClient } from '@prisma/client'
import { buildRawGmailMessage, escapeHtml } from '../worker/providers/emailBuilder'
import { localToUtc } from './scheduleEngine'
import { createGmailClient } from './gmailClient'

const RETRY_AFTER_MS = 15 * 60_000 // wait between attempts when a report fails to send
const MAX_ROWS_IN_BODY = 75        // Gmail clips messages over ~102 KB; the CSV always has every row

export interface ReportRow {
  status: string
  openCount: number
  errorMessage: string | null
  inbox: { email: string }
  recipient: { email: string }
}

export interface DailyReport {
  total: number
  subject: string
  html: string
  text: string
  csv: string
}

/** Calendar date (YYYY-MM-DD) and clock time (HH:MM) in the given timezone. */
export function localDateTime(at: Date, timezone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(at).map(p => [p.type, p.value]),
  )
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Quote a CSV cell, and stop spreadsheets from running text such as "=1+1" as a formula. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return `"${safe.replace(/"/g, '""')}"`
}

// Email clients support little CSS, so the layout is nested tables with inline styles.
const LAYOUT = 'role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"'

// On phones each table row becomes a stacked block with labels, so long addresses get the
// full width. Clients that ignore media queries keep the normal table.
const MOBILE_CSS = `<style>
@media only screen and (max-width:520px) {
  .pad { padding-left:16px !important; padding-right:16px !important; }
  .list, .list tbody, .list tr, .list td { display:block !important; width:auto !important; }
  .list .head { display:none !important; }
  .list tr { padding:12px 14px !important; border-bottom:1px solid #d1d5db !important; }
  .list td { padding:2px 0 !important; border:0 !important; font-size:15px !important; line-height:22px !important; }
  .list .label { display:block !important; font-size:12px !important; line-height:16px !important; color:#4b5563 !important; padding-top:4px !important; }
}
</style>`

function statCard(label: string, count: number, color: string, background: string): string {
  return `<td width="25%" style="padding:4px"><table ${LAYOUT}><tr>
<td align="center" bgcolor="${background}" style="background:${background};border-radius:8px;padding:14px 2px">
<div style="font-size:26px;line-height:32px;font-weight:bold;color:${color}">${count}</div>
<div style="font-size:12px;line-height:18px;color:#374151;white-space:nowrap">${label}</div>
</td></tr></table></td>`
}

function detailSection(title: string, color: string, headers: string[], rows: string[][]): string {
  const more = rows.length - MAX_ROWS_IN_BODY
  const head = headers.map(h =>
    `<th align="left" width="${Math.floor(100 / headers.length)}%" bgcolor="#f3f4f6" style="padding:9px 10px;background:#f3f4f6;font-size:12px;color:#4b5563">${h}</th>`).join('')
  const body = rows.slice(0, MAX_ROWS_IN_BODY).map(row => `<tr>${row.map((c, i) =>
    `<td valign="top" style="padding:9px 10px;border-top:1px solid #e5e7eb;word-break:break-word"><span class="label" style="display:none">${headers[i]}</span>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')
  return `<tr><td class="pad" style="padding:24px 24px 0">
<div style="font-size:16px;font-weight:bold;color:#111827;border-left:4px solid ${color};padding-left:10px;margin-bottom:12px">${title} (${rows.length})</div>
${rows.length
    ? `<table class="list" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e5e7eb;font-size:13px;line-height:18px;color:#111827"><tr class="head">${head}</tr>${body}</table>`
    : '<div style="font-size:13px;color:#6b7280">None</div>'}
${more > 0 ? `<div style="font-size:13px;color:#4b5563;padding-top:10px">${more} more in the attached CSV file.</div>` : ''}
</td></tr>`
}

function textSection(title: string, rows: string[][]): string {
  const more = rows.length - MAX_ROWS_IN_BODY
  return [
    `${title} (${rows.length})`,
    ...(rows.length ? rows.slice(0, MAX_ROWS_IN_BODY).map(r => r.join(' | ')) : ['None']),
    ...(more > 0 ? [`${more} more in the attached CSV file.`] : []),
  ].join('\n')
}

export function buildDailyReport(rows: ReportRow[], date: string): DailyReport {
  const sorted = [...rows].sort((a, b) =>
    a.inbox.email.localeCompare(b.inbox.email) || a.recipient.email.localeCompare(b.recipient.email))
  const sent = sorted.filter(r => r.status === 'Sent')
  const failed = sorted.filter(r => r.status === 'Failed')
  const notOpened = sent.filter(r => r.openCount === 0)
  const cancelled = sorted.filter(r => r.status === 'Cancelled').length
  const pending = sorted.length - sent.length - failed.length - cancelled
  const opened = sent.length - notOpened.length

  const failedRows = failed.map(r => [r.inbox.email, r.recipient.email, r.errorMessage || 'Unknown'])
  const notOpenedRows = notOpened.map(r => [r.inbox.email, r.recipient.email])
  const [y, m, d] = date.split('-')
  const day = `${d}-${m}-${y}`

  const openRate = sent.length ? Math.round((opened / sent.length) * 100) : 0
  const totals = [
    `Total scheduled: ${sorted.length}`,
    `Pending: ${pending}`,
    ...(cancelled ? [`Cancelled: ${cancelled}`] : []),
  ]
  const note = 'Opens are approximate: some mail apps block or preload images. "Sent" means Gmail accepted the email; later bounces are not counted.'

  // A zero-width bar cell still shows as a sliver in some clients, so leave empty parts out
  const bar = [[openRate, '#4f46e5'], [100 - openRate, '#e5e7eb']]
    .filter(([width]) => width)
    .map(([width, color]) => `<td width="${width}%" height="8" bgcolor="${color}" style="background:${color};font-size:0;line-height:8px">&nbsp;</td>`)
    .join('')

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">${MOBILE_CSS}</head>
<body style="margin:0;padding:0;background:#f3f4f6">
<table ${LAYOUT} bgcolor="#f3f4f6" style="background:#f3f4f6;font-family:Arial,Helvetica,sans-serif"><tr><td align="center" style="padding:24px 8px">
<table ${LAYOUT} bgcolor="#ffffff" style="max-width:680px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td bgcolor="#4f46e5" style="background:#4f46e5;padding:24px">
<div style="font-size:22px;line-height:28px;font-weight:bold;color:#ffffff">Daily Email Report</div>
<div style="font-size:14px;line-height:22px;color:#e0e7ff">${day}</div>
</td></tr>
<tr><td class="pad" style="padding:20px 20px 0"><table ${LAYOUT}><tr>
${statCard('Sent', sent.length, '#15803d', '#f0fdf4')}
${statCard('Failed', failed.length, '#b91c1c', '#fef2f2')}
${statCard('Opened', opened, '#4338ca', '#eef2ff')}
${statCard('Not opened', notOpened.length, '#b45309', '#fffbeb')}
</tr></table></td></tr>
<tr><td class="pad" style="padding:16px 24px 0">
<div style="font-size:13px;line-height:20px;color:#374151;padding-bottom:6px"><b>Open rate: ${openRate}%</b> of sent emails</div>
<table ${LAYOUT}><tr>${bar}</tr></table>
<div style="font-size:13px;line-height:20px;color:#4b5563;padding-top:10px">${totals.join(' &nbsp;|&nbsp; ')}</div>
</td></tr>
${detailSection('Failed', '#dc2626', ['Inbox', 'Recipient', 'Reason'], failedRows)}
${detailSection('Not opened', '#d97706', ['Inbox', 'Recipient'], notOpenedRows)}
<tr><td class="pad" style="padding:24px;font-size:12px;line-height:18px;color:#6b7280">${note}</td></tr>
</table></td></tr></table></body></html>`

  const text = [
    `Daily Email Report: ${day}`,
    [`Sent: ${sent.length}`, `Failed: ${failed.length}`, `Opened: ${opened} (${openRate}%)`, `Not opened: ${notOpened.length}`, ...totals].join('\n'),
    textSection('Failed', failedRows),
    textSection('Not opened', notOpenedRows),
    note,
  ].join('\n\n')

  const csv = '\uFEFF' + [
    ['Result', 'Inbox', 'Recipient', 'Reason'],
    ...failedRows.map(r => ['Failed', ...r]),
    ...notOpenedRows.map(r => ['Not opened', ...r, '']),
  ].map(r => r.map(csvCell).join(',')).join('\r\n')

  return {
    total: sorted.length,
    subject: `Email report ${day}: ${sent.length} sent, ${failed.length} failed, ${opened} opened`,
    html,
    text,
    csv,
  }
}

async function loadReport(prisma: PrismaClient, date: string, timezone: string): Promise<DailyReport> {
  const rows = await prisma.scheduledEmail.findMany({
    where: {
      scheduledAt: { gte: localToUtc(date, '00:00', timezone), lt: localToUtc(addDays(date, 1), '00:00', timezone) },
    },
    select: {
      status: true, openCount: true, errorMessage: true,
      inbox: { select: { email: true } },
      recipient: { select: { email: true } },
    },
  })
  return buildDailyReport(rows, date)
}

async function sendReport(
  prisma: PrismaClient,
  report: DailyReport,
  date: string,
  recipients: string,
  senderInboxId: string | null,
): Promise<void> {
  if (!recipients) throw new Error('No report recipients set')
  const inbox = senderInboxId ? await prisma.inbox.findUnique({ where: { id: senderInboxId } }) : null
  if (!inbox || inbox.provider !== 'gmail') throw new Error('Choose a connected Gmail inbox to send the report from')

  const gmail = await createGmailClient(prisma, inbox)
  const raw = buildRawGmailMessage({
    from: inbox.email,
    to: recipients,
    replyTo: inbox.email,
    subject: report.subject,
    htmlBody: report.html,
    plainText: report.text,
    attachment: { filename: `email-report-${date}.csv`, contentType: 'text/csv', content: report.csv },
  })
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw } }, { timeout: 20_000 })
}

async function reportTimezone(prisma: PrismaClient): Promise<string> {
  const settings = await prisma.appSettings.findUnique({ where: { id: 'singleton' }, select: { timezone: true } })
  return settings?.timezone || 'Asia/Kolkata'
}

/** Send yesterday's report right now, whatever the schedule says. Throws on failure. */
export async function sendReportNow(prisma: PrismaClient): Promise<{ date: string; total: number }> {
  const settings = await prisma.reportSettings.findUnique({ where: { id: 'singleton' } })
  const timezone = await reportTimezone(prisma)
  const date = addDays(localDateTime(new Date(), timezone).date, -1)
  const report = await loadReport(prisma, date, timezone)
  await sendReport(prisma, report, date, settings?.recipients ?? '', settings?.senderInboxId ?? null)
  return { date, total: report.total }
}

/**
 * Send yesterday's report if it is due. Never throws, so it cannot stop the send queue.
 * A day with no scheduled emails is skipped without sending anything.
 */
export async function runDailyReport(prisma: PrismaClient, now = new Date()): Promise<string> {
  try {
    const settings = await prisma.reportSettings.findUnique({ where: { id: 'singleton' } })
    if (!settings?.enabled) return 'disabled'

    const timezone = await reportTimezone(prisma)
    const local = localDateTime(now, timezone)
    const date = addDays(local.date, -1)
    if (local.time < settings.sendTime || settings.lastReportDate === date) return 'not due'

    // Atomic claim: if two runners tick together, only one gets count = 1
    const claimed = await prisma.reportSettings.updateMany({
      where: {
        id: 'singleton',
        AND: [
          { OR: [{ lastReportDate: null }, { lastReportDate: { not: date } }] },
          { OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lte: new Date(now.getTime() - RETRY_AFTER_MS) } }] },
        ],
      },
      data: { lastAttemptAt: now },
    })
    if (claimed.count === 0) return 'waiting'

    try {
      const report = await loadReport(prisma, date, timezone)
      if (report.total > 0) await sendReport(prisma, report, date, settings.recipients, settings.senderInboxId)
      await prisma.reportSettings.update({
        where: { id: 'singleton' },
        data: { lastReportDate: date, lastError: null },
      })
      return report.total > 0 ? 'sent' : 'no emails'
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      await prisma.reportSettings.update({ where: { id: 'singleton' }, data: { lastError: message } })
      await prisma.activityLog.create({
        data: { message: `Daily report for ${date} failed: ${message}`, level: 'error', category: 'system_error' },
      })
      return 'failed'
    }
  } catch (e) {
    console.error('[REPORT]', e)
    return 'error'
  }
}
