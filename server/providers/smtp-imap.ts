import { eq } from 'drizzle-orm'
import type { ImapConfig, SmtpConfig } from '../../shared/campaigns.ts'
import { db, mailboxes } from '../db/index.ts'
import { currentActor } from '../lib/bus.ts'
import { duty } from '../lib/duty.ts'
import { AppError } from '../lib/errors.ts'
import { every } from '../lib/ticker.ts'
import type { Outgoing } from '../services/email-dress.ts'
import { noteUnread, takeInEmail } from '../services/mail-inbound.ts'
import { composeMime, mailboxRow, readyToSend, splitAddresses } from './email-compose.ts'
import { WAITING } from './google.ts'
import type { SendResult } from './index.ts'
import { endTrouble, keysOf, noteTrouble, patchMailbox, mailboxState } from './mailbox-keys.ts'
import { parseMime } from './mime.ts'
import { pollImap, sendSmtp, SMTP_SUPPORTED, verifyImap, verifySmtp, type ImapFetch } from './smtp-imap-transport.ts'

export { SMTP_SUPPORTED }
export const ONLY_AT_HOME = 'Cloudflare opens no connection to a mail server, so this mailbox stands still while your CRM runs there. Resend works there.'

type Kind = 'login' | 'unsafe' | 'folder' | 'offline' | 'busy' | 'address' | 'email' | 'refused'
type MailError = Partial<{ code: string; originalCode: string; responseCode: number; command: string; response: string; message: string; begun: boolean }>
const OFFLINE = ['ECONNREFUSED', 'ECONNRESET', 'ECONNECTION', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EDNS', 'EHOSTUNREACH', 'ENETUNREACH', 'ESOCKET', 'EPIPE', 'ABORT_ERR']
function kindOf({ code = '', originalCode = '', responseCode = 0, command, message = '', begun }: MailError): Kind {
  if ((code === 'EAUTH' && !(responseCode >= 400 && responseCode < 500)) || [530, 534, 535].includes(responseCode)) return 'login'
  if (code === 'ETLS' || (!responseCode && !begun && /cert|self.signed|altname|unable to verify|ssl routines|wrong version number/i.test(`${code} ${originalCode} ${message}`))) return 'unsafe'
  if (code === 'EFOLDER') return 'folder'
  if (code === 'EEMAIL') return 'email'
  if (code === 'EBUSY' || (begun !== false && (responseCode === 421 || /too many|throttl|rate.?limit|(sending|daily|hourly) (limit|quota)/i.test(message)))) return 'busy'
  if (code === 'EADDRESS') return 'address'
  if (command === 'RCPT TO' && responseCode >= 500 && !/\b5\.7\./.test(message)) return 'address'
  return !responseCode && [code, originalCode].some(c => OFFLINE.includes(c)) ? 'offline' : 'refused'
}
const mayHaveLeft = ({ begun, code, responseCode }: MailError) => !!begun && !responseCode && code !== 'EENVELOPE'
const MAYBE = 'The connection to your mail server broke while this email went out, so it may have arrived. Look there before you send it again.'

const withoutPassword = (text: string, pass: string, user: string) => [pass, Buffer.from(pass).toString('base64'), Buffer.from(`\0${user}\0${pass}`).toString('base64')].filter(s => s).reduce((t, secret) => t.replaceAll(secret, '…'), text)
function say(kind: Kind, err: MailError, server: SmtpConfig | ImapConfig, pass: string): string {
  const { host, port, user } = server, folder = 'mailbox' in server && server.mailbox
  switch (kind) {
    case 'login': return `Your mail server did not accept the username or password. Many providers want an app password, which you make in their settings.`
    case 'unsafe': return `${host} offers no safe connection, so your password was not sent. Check the server and the port.`
    case 'folder': return `There is no folder called "${folder}" at ${host}.`
    case 'offline': return `Could not reach ${host} on port ${port}. ${/^(localhost|127\.|::1)/i.test(host) ? 'Is Proton Mail Bridge open, or whatever runs there?' : 'Check the server, the port and your internet connection.'}`
    case 'busy': return folder ? `Your mail server is busy right now. The CRM tries again by itself.` : `Your mail server says too many emails were sent for now. Try again later.`
    case 'address': return `Your mail server did not accept one of the email addresses. Check them and try again.`
    case 'email': return `An email could not be read yet. The CRM tries it again by itself.`
    case 'refused': return `Your mail server said no: ${withoutPassword(err.response ?? err.message ?? '', pass, user).replace(/\s+/g, ' ').slice(0, 200)}`
  }
}
const fixOf = (kind: Kind) => (['login', 'unsafe', 'folder'].includes(kind) ? 'credentials' as const : null)
const trouble = (kind: Kind, message: string) => ({ message, fix: fixOf(kind), passes: !fixOf(kind) })

export type MailServers = { smtp: SmtpConfig; smtpPass: string; imap?: ImapConfig; imapPass: string }
export async function tryServers({ smtp, smtpPass, imap, imapPass }: MailServers): Promise<{ uidValidity: number; uidNext: number } | null> {
  if (!SMTP_SUPPORTED) throw new AppError(ONLY_AT_HOME)
  const attempt = async <T>(cfg: SmtpConfig | ImapConfig, pass: string, job: Promise<T>, before = '') => {
    try { return await job } catch (err) { const kind = kindOf(err as MailError); throw new AppError(before + say(kind, err as MailError, cfg, pass), { status: fixOf(kind) ? 400 : 502, ...(before && { code: 'imap' }) }) }
  }
  await attempt(smtp, smtpPass, verifySmtp(smtp, smtpPass))
  return imap ? attempt(imap, imapPass, verifyImap(imap, imapPass), 'Sending works, but reading does not. ') : null
}

export async function sendViaSmtp(mailboxId: string, m: Outgoing): Promise<SendResult> {
  if (!SMTP_SUPPORTED) throw new Error(`${ONLY_AT_HOME} ${WAITING.mailbox}`)
  const box = mailboxRow(mailboxId), smtp = box?.config?.smtp, { smtpPass } = keysOf(mailboxId)
  if (!box || !smtp || !smtpPass) throw new Error('This mailbox is not connected any more. Update its login under Mailboxes.')
  if (m.rfcMessageId && currentActor().actor !== 'me') throw new Error(MAYBE)
  const known = mailboxState(mailboxId).trouble, byHand = m.source === 'me' && !m.runId
  if (known?.way === 'out' && known.fix && !byHand) throw new Error(`${known.message} ${WAITING.mailbox}`)
  const { prepared, messageId, threadId, neverLeft } = readyToSend(m, box)
  const to = [...new Set([prepared.to, prepared.cc, prepared.bcc].flatMap(splitAddresses).map(a => /<([^<>]+)>/.exec(a)?.[1] ?? a))]
  try {
    await sendSmtp(smtp, smtpPass, { from: box.email, to, raw: await composeMime({ ...prepared, references: [...prepared.references, messageId] }) })
  } catch (err) {
    const kind = kindOf(err as MailError), message = say(kind, err as MailError, smtp, smtpPass), maybe = mayHaveLeft(err as MailError), waits = (err as MailError).begun === false && !m.rfcMessageId
    if (!maybe) neverLeft()
    if (fixOf(kind) || kind === 'offline') noteTrouble(mailboxId, 'out', trouble(kind, message))
    throw new Error(maybe && kind !== 'address' ? MAYBE : waits ? `${message} ${WAITING.mailbox}` : message)
  }
  endTrouble(mailboxId, 'out')
  return { providerId: `${mailboxId}/${messageId}`, threadId, rfcMessageId: messageId }
}

const reading = new Map<string, Promise<void>>(), readAt = new Map<string, number>()
const readsImap = (id: string) => { const box = mailboxRow(id); return box?.provider === 'smtp' && !!box.config?.imap }

const MOST_TRIES = 7
function countAnew(id: string, uidValidity: number) {
  const { uidValidity: before, asksFrom } = mailboxState(id)
  if (before !== uidValidity) patchMailbox(id, { uidValidity, lastUid: 0, byDate: true, aside: {}, ...(asksFrom && { asksFrom: 0 }) })
}
const dueAgain = (id: string) => Object.entries(mailboxState(id).aside ?? {}).filter(([, { next }]) => Date.now() >= next).map(([uid]) => Number(uid))
async function takeIn(id: string, uid: number, fetch: ImapFetch, sameLogin: () => boolean): Promise<'done' | 'given up'> {
  const { [uid]: before, ...others } = mailboxState(id).aside ?? {}, tries = (before?.tries ?? 0) + 1, done = () => patchMailbox(id, { aside: others })
  if (tries > MOST_TRIES) { done(); return 'given up' }
  patchMailbox(id, { ...(tries === 1 && { lastUid: uid }), aside: { ...others, [uid]: { tries, next: Date.now() + 60_000 * 2 ** (tries - 1) } } })
  const start = before && await fetch('start'), whole = await fetch().catch(err => { if (kindOf(err) === 'offline' && (!start || tries < 3)) throw err; return undefined }), email = whole ?? start ?? await fetch('start')
  if (!sameLogin()) return 'done'
  if (email && !email.flags.some(f => /^\\(Deleted|Draft)$/i.test(f))) takeInEmail(id, 'imap', { id: email.id, at: Math.min(email.date, Date.now()), payload: parseMime(email.raw), rough: !whole })
  done()
  return 'done'
}
async function read(id: string) {
  const { imap } = mailboxRow(id)!.config!, { imapPass = '' } = keysOf(id), startedAt = Date.now(), login = () => JSON.stringify([mailboxRow(id)?.config?.imap, keysOf(id).imapPass]), at = login(), sameLogin = () => login() === at
  let left = 0, givenUp = 0
  try {
    const upTo = await pollImap(imap!, imapPass, uidValidity => { if (sameLogin()) countAnew(id, uidValidity); return { ...mailboxState(id), again: dueAgain(id) } }, async (uid, fetch) => {
      try { if (sameLogin() && await takeIn(id, uid, fetch, sameLogin) === 'given up') givenUp++ } catch (err) {
        if (['offline', 'busy'].includes(kindOf(err as MailError))) throw err
        console.error('[imap] could not read an email yet:', withoutPassword((err as Error).message, imapPass, imap!.user))
        left++
      }
    })
    if (!sameLogin()) return
    patchMailbox(id, { ...(upTo != null && { lastUid: upTo }), byDate: undefined, lastSyncAt: Date.now(), readAt: startedAt, refused: false })
    if (left) throw Object.assign(new Error('An email is left'), { code: 'EEMAIL' })
    readAt.set(id, startedAt)
    endTrouble(id, 'in')
  } catch (err) {
    const kind = kindOf(err as MailError), message = say(kind, err as MailError, imap!, imapPass)
    if (sameLogin()) { patchMailbox(id, { refused: kind === 'login' }); noteTrouble(id, 'in', trouble(kind, message)) }
    throw new AppError(message, { status: 502, code: 'imap' })
  } finally { if (givenUp) noteUnread(id, givenUp) }
}
export async function readMailbox(id: string): Promise<void> {
  if (!SMTP_SUPPORTED || !duty.mine() || !readsImap(id)) return
  if (!reading.has(id)) reading.set(id, read(id).finally(() => reading.delete(id)))
  return reading.get(id)
}
export async function refreshImapMailbox(id: string, maxAgeMs: number): Promise<void> {
  if (loginRefused(id)) throw new AppError(mailboxState(id).trouble!.message, { status: 502, code: 'imap' })
  if (Date.now() - (readAt.get(id) ?? 0) > maxAgeMs) await readMailbox(id)
}
const loginRefused = (id: string) => { const { trouble: t, refused } = mailboxState(id); return !!refused && t?.fix === 'credentials' }
const readable = () => (SMTP_SUPPORTED ? db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.provider, 'smtp')).all().map(m => m.id).filter(id => readsImap(id) && !loginRefused(id)) : [])
export const imapReadSince = (at: number) => readable().every(id => (readAt.get(id) ?? 0) >= at || !!mailboxState(id).trouble)
export const startImap = () => { void every(120_000, 'imap', () => Promise.allSettled(readable().map(readMailbox)), { quiet: true })() }
