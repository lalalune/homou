import { setTimeout as sleep } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import { db, messages } from '../db/index.ts'
import type { Outgoing } from '../services/email-dress.ts'
import { composeMime, prepareOutgoing, senderOf, threadOf, TRACK_HEADER } from './email-compose.ts'
import { call, currentAccount, GoogleError, inAccount, isConnected, MAIN, state, timing, urls } from './google-auth.ts'
import type { MessageProvider, SendResult } from './index.ts'

export { senderOf, TRACK_HEADER }

export const WAITING = {
  sign_in: 'Google needs you to sign in again. This email goes out by itself once you do.',
  offline: 'No connection to Google. This email goes out by itself once you are back online.',
  mailbox: 'This email goes out by itself once the mailbox works again.',
}
export const goesLater = (said: string | null | undefined) => Object.values(WAITING).some(why => said?.includes(why))
/** Put together, an email needs several times its size in memory, and an object at Cloudflare has 128 MB for everything. */
const MAX_BYTES = (process.env.CRM_HOST === 'cloudflare' ? 25 : 35) * 1024 * 1024

export function inbox(address: string) {
  const [name, domain] = address.toLowerCase().split('@')
  return /^(gmail|googlemail)\.com$/.test(domain) ? `${name.split('+')[0].replaceAll('.', '')}@gmail.com` : `${name}@${domain}`
}
/** Emails of the current mailbox. Messages leave it blank for the main one. */
export const inThisMailbox = () => sql`coalesce(${messages.mailboxId}, ${MAIN}) = ${currentAccount()}`
/** An ID from Gmail as messages keep it. Google only promises that it is unique within one mailbox. */
export const refOf = (gmailId: string) => (currentAccount() === MAIN ? gmailId : `${currentAccount()}/${gmailId}`)

async function compose(m: Outgoing, messageId: string, references: string[]) {
  return composeMime(prepareOutgoing(m, currentAccount(), state().email!, messageId, references), { showBcc: true })
}

type GmailMessage = { id: string; threadId: string; payload?: { headers?: { name: string; value: string }[] } }
const header = (m: GmailMessage, name: string) => m.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value
const headersOf = (id: string) => call<GmailMessage>(`${urls.gmail}/messages/${id}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=${TRACK_HEADER}`)

/** Looks in Sent for an email that may or may not have gone out. By who got it, because hundreds may have left since. */
async function findSent(messageId: string, to: string, since: number): Promise<GmailMessage | null> {
  const search = (q: string) => call<{ messages?: { id: string }[] }>(`${urls.gmail}/messages?${new URLSearchParams({ q, maxResults: '100' })}`)
  const exact = (await search(`rfc822msgid:${messageId.slice(1, -1)} in:sent`)).messages?.[0]
  if (exact) return headersOf(exact.id)
  for (const { id } of (await search(`in:sent to:${to} after:${Math.floor(since / 1000) - 300}`)).messages ?? []) {
    const found = await headersOf(id)
    if (header(found, TRACK_HEADER) === messageId) return found
  }
  return null
}
const sentResult = (m: GmailMessage, fallback: string): SendResult => ({ providerId: refOf(m.id), threadId: m.threadId, rfcMessageId: header(m, 'Message-ID') ?? fallback })

function upload(to: 'messages' | 'messages/send', mime: Buffer, threadId?: string) {
  const edge = `crm-${crypto.randomUUID()}`
  // Handed over in pieces. Put together it would be in memory once more, and a large one is too much for some hosts.
  const parts = [Buffer.from(`--${edge}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ threadId })}\r\n--${edge}\r\nContent-Type: message/rfc822\r\n\r\n`), mime, Buffer.from(`\r\n--${edge}--\r\n`)]
  return call<GmailMessage>(`${urls.gmailUpload}/${to}?uploadType=multipart`, { method: 'POST', raw: { type: `multipart/related; boundary="${edge}"`, parts }, timeoutMs: timing.sendMs, once: true })
}

async function send(m: Outgoing): Promise<SendResult> {
  const { email } = state()
  if (m.fromAddress && m.fromAddress !== email) {
    db.update(messages).set({ fromAddress: email }).where(eq(messages.id, m.id)).run()
    throw new Error(`This was written to go out from ${m.fromAddress}, which is not the Google account here any more. Retry to send it from ${email}.`)
  }
  // An ID from an earlier try means that try may have worked, so look before sending again.
  if (m.rfcMessageId) {
    const found = await findSent(m.rfcMessageId, m.toAddress!, m.createdAt - 30 * 86_400_000)
    if (found) return sentResult(found, m.rfcMessageId)
  }
  const messageId = m.rfcMessageId ?? `<${crypto.randomUUID()}@${state().email!.split('@')[1]}>`
  const thread = threadOf(m, currentAccount())
  const mime = await compose(m, messageId, thread?.references ?? [])
  if (mime.length > MAX_BYTES) throw new Error('The attachments are too big. Gmail takes up to 25 MB per email.')

  const post = (threadId?: string) => upload('messages/send', mime, threadId)
  const startedAt = Date.now()
  let sent: GmailMessage
  try {
    db.update(messages).set({ rfcMessageId: messageId }).where(eq(messages.id, m.id)).run()
    sent = await post(thread?.threadId).catch(err => {
      // A thread from another account or one deleted in Gmail. Google refused, so nothing went out yet.
      if (thread?.threadId && err.code === 'gone') return post()
      throw err
    })
  } catch (err) {
    if (!(err instanceof GoogleError) || err.code !== 'dropped') {
      // Google said no or never heard of it. Only an email that may have left keeps its ID, because the ID is what says so.
      if (!m.rfcMessageId) db.update(messages).set({ rfcMessageId: null }).where(eq(messages.id, m.id)).run()
      throw err
    }
    for (let look = 0; look < 3; look++) {
      await sleep(timing.lookupMs * (look + 1))
      const found = await findSent(messageId, m.toAddress!, startedAt)
      if (found) return sentResult(found, messageId)
    }
    throw new Error('Google did not answer, and the email is not in your Sent folder. It is safe to send it again.')
  }
  return sentResult(await headersOf(sent.id).catch(() => sent), messageId)
}

async function untrackSentCopy(m: Outgoing, sent: SendResult): Promise<SendResult> {
  const own = state().ownAddresses.map(inbox)
  const toSelf = [m.toAddress, m.cc, m.bcc].join(' ').match(/[^\s<>,;"]+@[^\s<>,;"]+/g)?.some(address => own.includes(inbox(address)))
  if (toSelf || !m.untracked) return sent
  let kept = sent
  try {
    const copy = await upload('messages', await compose({ ...m, ...m.untracked }, sent.rfcMessageId!, threadOf(m, currentAccount())?.references ?? []), sent.threadId)
    kept = { ...sent, providerId: refOf(copy.id), threadId: copy.threadId }
    await call(`${urls.gmail}/messages/${sent.providerId.split('/').at(-1)}/trash`, { method: 'POST' })
  } catch (err) { console.error('[google mail] the copy in Sent still counts opens:', (err as Error).message) }
  return kept
}

function plainError(err: unknown) {
  if (!(err instanceof GoogleError)) return err
  if (err.code === 'sign_in' || err.code === 'wrong_secret' || err.code === 'unticked') return new Error(WAITING.sign_in)
  if (err.code === 'offline') return new Error(WAITING.offline)
  if (err.code === 'dropped') return new Error('The connection dropped while sending. When you send it again, the CRM first checks whether it already went out.')
  if (err.code === 'busy') return new Error('Gmail says too many emails were sent for now. Try again later.')
  if (err.code === 'gmail_off') return new Error('Gmail is turned off in your Google project. Open Settings, Connections to fix it.')
  return new Error(/recipient|address|to header/i.test(err.message) ? 'Gmail did not accept one of the email addresses. Check them and try again.' : `Gmail refused this email: ${err.message}`)
}

/** One connected mailbox. Stays connected while signed out, so mail waits here and is never sent as practice by mistake. */
export const mailbox = (id: string): MessageProvider => ({
  name: 'gmail',
  connected: () => inAccount(id, isConnected),
  from: () => inAccount(id, state).email,
  send: m => inAccount(id, async () => untrackSentCopy(m, await send(m))).catch(err => { throw plainError(err) }),
})
export const google = mailbox(MAIN)
