import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import MailComposer from 'nodemailer/lib/mail-composer'
import type { Mailbox } from '../../shared/campaigns.ts'
import type { Message } from '../../shared/types.ts'
import { db, mailboxes, messages } from '../db/index.ts'
import { getAccount } from '../lib/settings.ts'
import type { Outgoing } from '../services/email-dress.ts'
import { filePath } from '../services/files.ts'
import { memberOf } from '../services/members.ts'
import { inAccount, MAIN, state } from './google-auth.ts'
import { domainOf } from './mail-kind.ts'

export const TRACK_HEADER = 'X-CRM-ID'

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const asHtml = (s: string) => escapeHtml(s).replace(/\r?\n/g, '<br>')
const asText = (s: string) => s.replace(/<br\s*\/?>|<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
const plainSubject = (s: string | null) => (s ?? '').replace(/^(\s*(re|fwd?|aw)\s*:)+/i, '').trim().toLowerCase()

export const mailboxRow = (id: string) => db.select().from(mailboxes).where(eq(mailboxes.id, id)).get()
export const REAL_EMAIL = inArray(messages.provider, ['gmail', 'resend', 'smtp', 'imap', 'webhook'])
export const inMailbox = (mailboxId: string) => sql`coalesce(${messages.mailboxId}, ${MAIN}) = ${mailboxId}`

export function threadOf(m: Message, mailboxId: string) {
  const mail = and(eq(messages.contactId, m.contactId), REAL_EMAIL, ne(messages.id, m.id), ne(messages.status, 'failed'))
  const subject = plainSubject(m.subject)
  const threadId = m.threadId ?? (subject === '(no subject)' ? null : db.select().from(messages).where(and(mail, inMailbox(mailboxId))).orderBy(desc(messages.createdAt)).limit(200).all().find(o => o.threadId && plainSubject(o.subject) === subject)?.threadId)
  if (!threadId) return null
  const earlier = db.select().from(messages).where(and(mail, eq(messages.threadId, threadId))).orderBy(asc(messages.createdAt)).all()
  const here = earlier.some(e => (e.mailboxId ?? MAIN) === mailboxId)
  return earlier.length ? { threadId: here && !/[</]/.test(threadId) ? threadId : undefined, allThreadId: threadId, references: earlier.map(e => e.rfcMessageId).filter(r => r != null) } : null
}

export function senderOf(mailboxId: string | null, memberId?: string | null) {
  const box = mailboxId ? mailboxRow(mailboxId) : undefined, account = getAccount(), person = memberOf(memberId ?? box?.memberId)
  if (person?.status === 'left' || person?.status === 'leaving') return { name: account.businessName || account.ownerName, replyTo: box?.replyTo ?? undefined, signature: '' }
  const own = !box?.memberId || box.memberId === person?.id ? box : undefined
  const signature = inAccount(MAIN, state).signatureFromCrm ? (person ? person.signature ?? '' : account.emailSignature) : ''
  return { name: own?.name.trim() || (person ? person.name || account.businessName : account.ownerName), replyTo: box?.replyTo ?? undefined, signature: (own?.signature ?? signature).trim() }
}

type InlinePicture = { cid: string; contentType: string; content: Buffer }
export type PreparedEmail = {
  from: { name: string; address: string }
  replyTo?: string
  to: string
  cc?: string
  bcc?: string
  subject: string
  text: string
  html?: string
  messageId: string
  inReplyTo?: string
  references: string[]
  headers: Record<string, string>
  files: { filename: string; contentType: string; path: string }[]
  pictures: InlinePicture[]
}

export function prepareOutgoing(m: Outgoing, mailboxId: string, fromAddress: string, messageId: string, references: string[]): PreparedEmail {
  const { name, signature, replyTo } = m.headers?.['Auto-Submitted'] ? { name: getAccount().businessName || 'Homou', signature: '', replyTo: undefined } : senderOf(mailboxId, m.memberId)
  const pictures: InlinePicture[] = []
  const htmlSignature = !/<[a-z][^>]*>/i.test(signature) ? asHtml(signature) : signature.replace(/ src="data:(image\/[\w.+-]+);base64,([^"]+)"/g, (_, contentType: string, data: string) => ` src="cid:${pictures[pictures.push({ cid: `picture-${pictures.length}.${messageId.slice(1, -1)}`, contentType, content: Buffer.from(data, 'base64') }) - 1].cid}"`)
  const refs = references.slice(-20)
  return {
    from: { name, address: fromAddress },
    replyTo,
    to: m.toAddress!,
    cc: m.cc ?? undefined,
    bcc: m.bcc ?? undefined,
    subject: m.subject ?? '',
    text: [m.body, signature && asText(signature), m.footer?.text].filter(Boolean).join('\n\n'),
    html: m.textOnly ? undefined : `${m.html ?? `<div>${asHtml(m.body)}</div>`}${signature && `<br><div>${htmlSignature}</div>`}${m.footer?.html ?? ''}`,
    messageId,
    inReplyTo: refs.at(-1),
    references: refs,
    headers: { ...m.headers, [TRACK_HEADER]: messageId },
    files: m.files.map(f => ({ filename: f.name, contentType: f.mime, path: filePath(f) })),
    pictures,
  }
}

export async function composeMime(p: PreparedEmail, { showBcc = false } = {}): Promise<Buffer> {
  const mail = new MailComposer({
    from: p.from,
    replyTo: p.replyTo,
    to: p.to,
    cc: p.cc,
    bcc: p.bcc,
    subject: p.subject,
    text: p.text,
    html: p.html,
    messageId: p.messageId,
    inReplyTo: p.inReplyTo,
    references: p.references,
    headers: p.headers,
    attachments: [...p.files, ...p.pictures],
  }).compile()
  mail.keepBcc = showBcc
  return mail.build()
}

export const splitAddresses = (value: string | undefined) => value?.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(a => a.trim()).filter(Boolean) ?? []

export function readyToSend(m: Outgoing, box: Mailbox) {
  if (m.fromAddress && m.fromAddress !== box.email) {
    db.update(messages).set({ fromAddress: box.email }).where(eq(messages.id, m.id)).run()
    throw new Error(`This was written to go out from ${m.fromAddress}, which is not the address here any more. Retry to send it from ${box.email}.`)
  }
  const messageId = m.rfcMessageId ?? `<${box.provider === 'resend' ? `${Date.now()}.` : ''}${crypto.randomUUID()}@${domainOf(box.email)}>`, thread = threadOf(m, box.id)
  const { changes } = db.update(messages).set({ rfcMessageId: messageId }).where(eq(messages.id, m.id)).run()
  return {
    prepared: prepareOutgoing(m, box.id, box.email, messageId, thread?.references ?? []), messageId, threadId: thread?.allThreadId ?? messageId, isStored: changes > 0,
    neverLeft: () => { if (!m.rfcMessageId) db.update(messages).set({ rfcMessageId: null }).where(eq(messages.id, m.id)).run() },
  }
}
