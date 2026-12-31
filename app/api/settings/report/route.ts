import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { sendReportNow } from '@/lib/dailyReport'

const Body = z.object({
  enabled: z.boolean(),
  recipients: z.array(z.email('Enter valid email addresses')).max(10, 'Use at most 10 addresses'),
  senderInboxId: z.string().nullable(),
  sendTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a valid time'),
}).refine(b => !b.enabled || (b.recipients.length > 0 && b.senderInboxId), {
  message: 'Add at least one email address and choose a sender inbox',
})

export async function GET() {
  try {
    const [settings, inboxes] = await Promise.all([
      prisma.reportSettings.findUnique({ where: { id: 'singleton' } }),
      prisma.inbox.findMany({
        where: { provider: 'gmail', connectionStatus: 'connected' },
        select: { id: true, email: true },
        orderBy: { email: 'asc' },
      }),
    ])
    return NextResponse.json({
      enabled: settings?.enabled ?? false,
      recipients: settings?.recipients ? settings.recipients.split(',') : [],
      senderInboxId: settings?.senderInboxId ?? null,
      sendTime: settings?.sendTime ?? '09:00',
      lastReportDate: settings?.lastReportDate ?? null,
      lastError: settings?.lastError ?? null,
      inboxes,
    })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const parsed = Body.safeParse(await req.json())
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 })
    // Clearing lastAttemptAt lets corrected settings be tried on the next tick
    const data = { ...parsed.data, recipients: parsed.data.recipients.join(','), lastAttemptAt: null, lastError: null }
    await prisma.reportSettings.upsert({
      where: { id: 'singleton' },
      update: data,
      create: { id: 'singleton', ...data },
    })
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}

/** Send yesterday's report immediately with the saved settings. */
export async function POST() {
  try {
    return NextResponse.json(await sendReportNow(prisma))
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
