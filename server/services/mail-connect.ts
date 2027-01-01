import { eq } from 'drizzle-orm'
import type { z } from 'zod'
import type { Mailbox, MailboxProviderConfig, MailboxView, SmtpConfig } from '../../shared/campaigns.ts'
import type { connectMailboxInput, mailboxLoginInput } from '../../shared/inputs.ts'
import { db, mailboxes } from '../db/index.ts'
import { changed } from '../lib/bus.ts'
import { duty } from '../lib/duty.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { setSetting } from '../lib/settings.ts'
import { mailboxRow } from '../providers/email-compose.ts'
import { domainOf } from '../providers/mail-kind.ts'
import { endTrouble, keysOf, mailboxState, noteTrouble, patchMailbox, saveKeys, type MailboxKeys } from '../providers/mailbox-keys.ts'
import { tryResend, VERIFY_DOMAIN } from '../providers/resend.ts'
import { readMailbox, tryServers } from '../providers/smtp-imap.ts'
import { note } from './audit.ts'
import { getMailbox, lookUp, removed, setWanted, wanted } from './mailboxes.ts'

type Login = z.infer<typeof mailboxLoginInput>
type Box = Pick<Mailbox, 'email' | 'provider'>
type Tried = { keys: MailboxKeys; config: MailboxProviderConfig; save: (id: string) => void }

const moved = (a: SmtpConfig | undefined, b: SmtpConfig | undefined) => !!a && !!b && (a.host !== b.host || a.port !== b.port || a.user !== b.user)
async function tryLogin({ email, provider }: Box, given: Login, old: MailboxProviderConfig = {}, saved: MailboxKeys = {}): Promise<Tried> {
  if (provider === 'resend') {
    const apiKey = given.apiKey || saved.apiKey, webhookSecret = given.webhookSecret ?? saved.webhookSecret
    if (!apiKey) throw new AppError('Paste your API key from Resend')
    const { verified } = await tryResend(email, apiKey, !!webhookSecret)
    return { keys: { apiKey, ...(webhookSecret && { webhookSecret }) }, config: {}, save: id => { if (verified === false) noteTrouble(id, 'out', VERIFY_DOMAIN(domainOf(email))) } }
  }
  const smtp = given.smtp ?? old.smtp, imap = given.imap === undefined ? old.imap : given.imap ?? undefined
  if (moved(old.smtp, smtp) && !given.smtpPass) throw new AppError('Type the password again. A saved one only goes to the server it was saved for.')
  if ((moved(old.imap, imap) || (saved.smtpPass && imap && !saved.imapPass)) && !given.imapPass && !given.smtpPass) throw new AppError('Type the password again. A saved one only goes to the server it was saved for.')
  const smtpPass = given.smtpPass || saved.smtpPass, another = saved.imapPass !== saved.smtpPass && !moved(old.imap, imap) && saved.imapPass, imapPass = given.imapPass || another || given.smtpPass || saved.imapPass || smtpPass
  if (!smtp || !smtpPass || !imapPass) throw new AppError('Type the server and the password')
  const inbox = await tryServers({ smtp, smtpPass, imap, imapPass }), sameInbox = !!old.imap && old.imap.mailbox === imap?.mailbox && !moved(old.imap, imap)
  return { keys: { smtpPass, ...(imap && { imapPass }) }, config: { smtp, imap }, save: id => {
    if (!inbox || sameInbox) return
    const { readAt, asksFrom } = mailboxState(id), lastUid = Math.max(0, inbox.uidNext - 1)
    patchMailbox(id, readAt && old.imap?.mailbox === imap?.mailbox ? { uidValidity: undefined } : { uidValidity: inbox.uidValidity, lastUid, aside: {}, ...(asksFrom != null && { asksFrom: lastUid }) })
  } }
}
function saveLogin(id: string, { keys, save }: Tried): MailboxView {
  saveKeys(id, keys)
  patchMailbox(id, { lastSyncAt: Date.now() })
  endTrouble(id)
  save(id)
  changed('mailboxes', 'connections', 'google', 'me')
  void readMailbox(id).catch(() => {})
  return getMailbox(id)
}
const assertHere = () => { if (!duty.mine()) throw new AppError('Your other computer does the sending. Connect this mailbox there.', { status: 409 }) }

const CALLED = { google: 'Google', resend: 'Resend', smtp: 'its mail server' }
export async function connectMailbox({ provider, email, name, ...login }: z.infer<typeof connectMailboxInput>): Promise<MailboxView> {
  assertHere()
  const here = db.select().from(mailboxes).where(eq(mailboxes.email, email)).get(), { [email]: before, ...others } = removed()
  if (here) throw new AppError(`${email} is connected through ${CALLED[here.provider]} already.${here.provider === provider ? '' : ' Disconnect it first.'}`, { status: 409 })
  const tried = await tryLogin({ email, provider }, login), id = before && !mailboxRow(before.id) ? before.id : crypto.randomUUID()
  db.insert(mailboxes).values({ ...before, id, email, provider, config: tried.config, name: name || before?.name || '', knownOnly: true, memberId: null, othersSend: false }).run()
  if (before) setSetting('old_mailboxes', others)
  if (wanted().includes(email)) setWanted(wanted())
  note('connected', { detail: { name: email } })
  void lookUp(id)
  const mailbox = saveLogin(id, tried)
  patchMailbox(id, { asksFrom: mailboxState(id).lastUid ?? 0 })
  return { ...mailbox, asksWhose: mailbox.readsMail }
}
export async function updateLogin(id: string, given: Login): Promise<MailboxView> {
  assertHere()
  const row = mailboxRow(id)
  if (!row) throw notFound('Mailbox')
  if (row.provider === 'google') throw new AppError('Sign in to this mailbox again at Google')
  const tried = await tryLogin(row, given, row.config ?? {}, keysOf(id)), now = mailboxRow(id)
  if (!now) throw notFound('Mailbox')
  db.update(mailboxes).set({ config: { ...now.config, ...tried.config } }).where(eq(mailboxes.id, id)).run()
  return saveLogin(id, tried)
}
