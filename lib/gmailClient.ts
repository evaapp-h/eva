import type { Inbox, PrismaClient } from '@prisma/client'
import { google, type gmail_v1 } from 'googleapis'

/** Gmail client for one connected inbox, with a freshly refreshed access token. */
export async function createGmailClient(prisma: PrismaClient, inbox: Inbox): Promise<gmail_v1.Gmail> {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error('Gmail OAuth not configured: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET missing')
  }
  const stored = inbox.oauthTokenJson ? JSON.parse(inbox.oauthTokenJson) : null
  if (!stored?.refresh_token) {
    throw new Error(`${inbox.email} is not connected. Reconnect it via Inboxes.`)
  }

  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI,
  )
  auth.setCredentials(stored)
  const { credentials } = await auth.refreshAccessToken()
  const merged = { ...stored, ...credentials, refresh_token: credentials.refresh_token || stored.refresh_token }
  auth.setCredentials(merged)
  await prisma.inbox.update({
    where: { id: inbox.id },
    data: { oauthTokenJson: JSON.stringify(merged), lastChecked: new Date() },
  }).catch(() => {}) // the token still works for this send

  return google.gmail({ version: 'v1', auth })
}
