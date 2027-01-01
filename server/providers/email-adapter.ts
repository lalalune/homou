import { and, count, eq, inArray, ne } from 'drizzle-orm'
import type { EmailProvider, Mailbox, MailboxView } from '../../shared/campaigns.ts'
import { db, mailboxes, messages, withDeleted } from '../db/index.ts'
import { teamAddress } from '../lib/address.ts'
import { duty } from '../lib/duty.ts'
import { AppError } from '../lib/errors.ts'
import { getSetting, removeSetting } from '../lib/settings.ts'
import { every } from '../lib/ticker.ts'
import { mailboxRow } from './email-compose.ts'
import { accountIds, inAccount, isConnected, MAIN, mainAccount, state, teammates } from './google-auth.ts'
import { boxesThatWait, sendWaiting } from './google-mail.ts'
import { accountHealth, checkGoogle, deleteMailOf, disconnectAccount, mailCount, mailReadSince as gmailReadSince, refreshMailbox } from './google-sync.ts'
import { google, mailbox as googleMailbox } from './google.ts'
import type { MessageProvider } from './index.ts'
import { domainOf } from './mail-kind.ts'
import { endTrouble, forgetMailbox, keysOf, noteTrouble, mailboxState } from './mailbox-keys.ts'
import { sendResend, tryResend, VERIFY_DOMAIN } from './resend.ts'
import { imapReadSince, ONLY_AT_HOME, readMailbox, refreshImapMailbox, sendViaSmtp, SMTP_SUPPORTED, tryServers } from './smtp-imap.ts'

export { mailboxRow, SMTP_SUPPORTED }

export const providerOf = (id: string): EmailProvider => mailboxRow(id)?.provider ?? 'google'
export function isProviderConnected(m: Pick<Mailbox, 'id' | 'provider' | 'config'>): boolean {
  if (m.provider === 'google') return inAccount(m.id, isConnected)
  const { apiKey, smtpPass } = keysOf(m.id)
  return m.provider === 'resend' ? !!apiKey : SMTP_SUPPORTED && !!smtpPass && !!m.config?.smtp
}
const notAtGoogle = () => db.select().from(mailboxes).where(ne(mailboxes.provider, 'google')).orderBy(mailboxes.createdAt).all().filter(isProviderConnected).map(m => m.id)
export const connectedMailboxIds = (): string[] => [...accountIds(), ...notAtGoogle()]
export function mainEmailAccount(): string {
  const others = teammates(), [atGoogle, elsewhere] = [accountIds(), notAtGoogle()].map(ids => ids.filter(id => !others.has(id)))
  return [getSetting<string>('main_account'), MAIN].find(id => id != null && [...atGoogle, ...elsewhere].includes(id)) ?? (atGoogle.length ? mainAccount() : elsewhere[0] ?? MAIN)
}
export function providerMailbox(id: string): MessageProvider {
  const row = mailboxRow(id)
  if (!row || row.provider === 'google') return id === MAIN ? google : googleMailbox(id)
  return { name: row.provider, connected: () => isProviderConnected(row), from: () => row.email, send: m => (row.provider === 'resend' ? sendResend(id, m) : sendViaSmtp(id, m)) }
}

export const readsMail = (m: Pick<Mailbox, 'id' | 'provider' | 'config'>) => m.provider === 'google' || (m.provider === 'smtp' ? !!m.config?.imap : !!keysOf(m.id).webhookSecret)
export type MailboxHealth = Pick<MailboxView, 'connected' | 'lastSyncAt' | 'endsAt' | 'importing' | 'syncMail' | 'newContactsFromMail' | 'asksWhose' | 'shared' | 'syncCalendar' | 'calendarAllowed' | 'addresses' | 'webhookUrl' | 'readsMail'> & { problem: { message: string; fix: MailboxView['fix'] } | null }
export function mailboxHealth(m: Mailbox): MailboxHealth {
  if (m.provider === 'google') return { ...accountHealth(m.id), webhookUrl: null, readsMail: true }
  const reach = duty.mine() ? null : duty.reach(), at = teamAddress(), { lastSyncAt = null, trouble = null, asksFrom = null } = mailboxState(m.id)
  const connected = reach ? reach.mail[m.id] != null : isProviderConnected(m)
  return {
    connected, lastSyncAt, endsAt: null, importing: false, syncMail: m.config?.syncMail !== false, newContactsFromMail: !m.knownOnly, asksWhose: asksFrom !== null && readsMail(m), shared: false, syncCalendar: false, calendarAllowed: false, addresses: [m.email],
    webhookUrl: m.provider === 'resend' && at ? `${at}/api/in/email/${m.id}` : null, readsMail: reach ? connected : readsMail(m),
    problem: reach ? null : m.provider === 'smtp' && !SMTP_SUPPORTED ? { message: ONLY_AT_HOME, fix: null } : connected ? trouble : null,
  }
}

export async function checkMailServer({ id }: Pick<Mailbox, 'id'>): Promise<void> {
  const m = mailboxRow(id)
  if (!m) return
  if (m.provider === 'google') return void await inAccount(m.id, checkGoogle)
  if (!isProviderConnected(m) || !duty.mine()) return
  const keys = keysOf(m.id)
  try {
    if (m.provider === 'resend') {
      if ((await tryResend(m.email, keys.apiKey!, !!keys.webhookSecret)).verified === false) return noteTrouble(m.id, 'out', VERIFY_DOMAIN(domainOf(m.email)))
    } else await tryServers({ smtp: m.config!.smtp!, smtpPass: keys.smtpPass!, imap: m.config!.imap, imapPass: keys.imapPass ?? '' })
  } catch (err) {
    if (!(err instanceof AppError)) throw err
    return noteTrouble(m.id, err.code === 'imap' ? 'in' : 'out', { message: err.message, fix: err.status === 400 ? 'credentials' : null, passes: err.status !== 400 })
  }
  endTrouble(m.id)
  await readMailbox(m.id).catch(() => {})
}
export const refreshAnyMailbox = (id: string, maxAgeMs: number): Promise<void> => (providerOf(id) === 'google' ? refreshMailbox(id, maxAgeMs) : refreshImapMailbox(id, maxAgeMs))
export const mailReadSince = (at: number) => gmailReadSince(at) && imapReadSince(at)

export function cannotSend(id: string): boolean {
  const m = mailboxRow(id), { trouble } = mailboxState(id)
  return !!m && m.provider !== 'google' && (!isProviderConnected(m) || (m.provider === 'smtp' && !SMTP_SUPPORTED) || (trouble?.way === 'out' && !!trouble.fix))
}
const MINUTE = 60_000, notBefore = new Map<string, number>()
export async function sendWaitingElsewhere(): Promise<void> {
  for (const id of boxesThatWait()) {
    const m = mailboxRow(id)
    if (!m || m.provider === 'google' || cannotSend(id) || mailboxState(id).trouble?.fix || Date.now() < (notBefore.get(id) ?? 0)) continue
    await checkMailServer(m)
    if (mailboxState(id).trouble) continue
    await sendWaiting(id)
    if (boxesThatWait().includes(id)) notBefore.set(id, Date.now() + 10 * MINUTE)
  }
}
export const startWaiting = () => { every(MINUTE, 'waiting email', sendWaitingElsewhere) }

const cameFrom = (id: string) => and(eq(messages.channel, 'email'), eq(messages.mailboxId, id), inArray(messages.source, ['contact', 'sync']))
export const mailCountAny = (id: string): number => (providerOf(id) === 'google' ? mailCount(id) : withDeleted(() => db.select({ n: count() }).from(messages).where(cameFrom(id)).get()!.n))
export async function disconnectAnyMailbox(id: string, deleteMail: boolean): Promise<void> {
  if (providerOf(id) === 'google') return disconnectAccount(id, deleteMail)
  forgetMailbox(id)
  if (getSetting('main_account') === id) removeSetting('main_account')
  if (deleteMail) deleteMailOf(cameFrom(id))
}
