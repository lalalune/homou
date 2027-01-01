import { and, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import type { FileRow } from '../../shared/types.ts'
import { db, emailSends, messages, withDeleted } from '../db/index.ts'
import { currentActor, runAs } from '../lib/bus.ts'
import { inMailbox, mailboxRow, TRACK_HEADER } from '../providers/email-compose.ts'
import { MAIN, toPerson } from '../providers/google-auth.ts'
import { BOUNCE_REASONS, BOUNCE_SUBJECT, DAEMON, decodeText, findPerson, FROM_US, idsIn, isFile, isMine, isOurDomain, MAX_ATTACHMENT, MAX_INLINE_IMAGE, writerOf } from '../providers/google-mail.ts'
import { inbox } from '../providers/google.ts'
import { decodeWords, header, isAutomatic, isBulk, isMachine, notAPerson, people, personName, pieces, warmupCodes, withoutQuote, type Mail } from '../providers/mail-kind.ts'
import { mailboxState } from '../providers/mailbox-keys.ts'
import type { MimePart } from '../providers/mime.ts'
import { notify } from './activity.ts'
import { findContact } from './contacts.ts'
import { noteEvent } from './email-log.ts'
import { deleteFile, saveFile } from './files.ts'
import { mailRules } from './mailboxes.ts'
import { BOUNCED, failMessage, hasBounced, htmlToText, receiveMessage, tellAlso, toWriter } from './messages.ts'
import { saidPerson, staysOut } from './strangers.ts'

const DAY = 86_400_000, WHOLE_SECOND = 1_000

export type Inbound = { id: string; at: number; payload: MimePart; rough?: boolean }
export type Taken = 'stored' | 'partly' | 'duplicate' | 'bounced' | 'unsubscribed' | 'ignored'

const textOf = (p: MimePart) => decodeText(p.bytes, /charset="?([^";]+)/i.exec(header(p, 'Content-Type') ?? '')?.[1])
const everyPart = (p: MimePart): MimePart[] => [p, ...(p.parts ?? []).flatMap(everyPart)]
const partsOf = (payload: MimePart) => pieces(payload) as MimePart[]
const idsUnder = (p: MimePart, ...names: string[]) => names.flatMap(n => idsIn(header(p, n)))

const senders = (payload: MimePart, name: string) => { const found = people(payload, name); return found.length ? found : (header(payload, name)?.slice(0, 1_000).match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []).map(address => ({ name: '', address: address.toLowerCase() })) }
export function noteUnread(mailboxId: string, n = 1) {
  const box = mailboxRow(mailboxId)
  if (box) notify(`${n === 1 ? 'An email' : `${n} emails`} to ${box.email} could not be read`, { body: 'Look through the newest ones in your mail app. The CRM goes on with the others.', link: `/workflows?tab=mailboxes&box=${mailboxId}`, ...toPerson(mailboxId) })
}

function readContent(payload: MimePart, rough = false) {
  const all = partsOf(payload), said = (type: string) => { const found = all.find(p => p.mimeType === type && !isFile(p)); return found && textOf(found) }, files: Parameters<typeof saveFile>[0][] = [], left: string[] = []
  let html = said('text/html')
  const text = said('text/plain') ?? htmlToText(html ?? '')
  if (rough) left.push('[The CRM could not read all of this email, so something may be missing here. The whole one is in your mailbox.]')
  for (const { mimeType, filename, bytes, headers } of rough ? [] : all.filter(p => isFile(p) && p.bytes.length)) {
    const cid = headers.find(h => h.name.toLowerCase() === 'content-id')?.value.replace(/^<|>$/g, ''), inside = !!cid && mimeType.startsWith('image/') && !!html?.includes(`cid:${cid}`)
    if (inside && bytes.length <= MAX_INLINE_IMAGE) html = html!.replaceAll(`cid:${cid}`, `data:${mimeType};base64,${bytes.toString('base64')}`)
    else if (bytes.length > MAX_ATTACHMENT) left.push(`[${filename || 'Attachment'} (${Math.round(bytes.length / 1048576)} MB) is too big to copy here.]`)
    else if (filename || inside) files.push({ name: filename ? decodeWords(filename) : `Picture.${mimeType.split('/')[1]}`, mime: mimeType, data: bytes })
  }
  const body = withoutQuote(text)
  return { text, files, body: [body, ...left].filter(Boolean).join('\n\n'), html: html ?? (body !== text.trim() ? `<pre style="white-space:pre-wrap;font:inherit">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>` : undefined) }
}

function handleUnsubscribe(ref: string, { at, payload }: Inbound): boolean {
  const token = /^\s*unsubscribe[\s:]+([\w-]{10,64})\s*$/i.exec(header(payload, 'Subject') ?? '')?.[1]
  const send = token && db.select().from(emailSends).where(eq(emailSends.token, token)).get()
  if (send) noteEvent(send.messageId, { type: 'unsubscribe', at, ref: `unsubscribe:${ref}` })
  return !!send
}
export const whyBounced = (text: string) => BOUNCE_REASONS.find(([pattern]) => pattern.test(text))
function handleBounce(mailboxId: string, ref: string, { at, payload }: Inbound): boolean {
  const told = people(payload, 'X-Failed-Recipients'), report = /report-type="?delivery-status/i.test(header(payload, 'Content-Type') ?? '')
  if (!report && !(DAEMON.test(people(payload, 'From')[0]?.address ?? '') && (told.length || BOUNCE_SUBJECT.test(header(payload, 'Subject') ?? '')))) return false
  const parts = everyPart(payload), read = (types: RegExp) => parts.filter(p => types.test(p.mimeType)).map(textOf).join('\n')
  const text = `${header(payload, 'Subject') ?? ''}\n${read(/^(text\/(plain|html)|message\/(global-)?delivery-status)$/)}`, copied = read(/^(text\/rfc822-headers|message\/(global|rfc822)(-headers)?)$/)
  if (!/^Action:\s*failed/im.test(text) && (/^Action:\s*(delayed|delivered|relayed)/im.test(text) || /\(Delay\)|not yet been delivered/i.test(text))) return true
  const failed = [...new Set([...told.map(p => p.address), ...[...text.matchAll(/^(?:Final|Original)-Recipient:\s*[\w-]+;\s*<?([^\s<>;@]+@[^\s<>;@]+)>?\s*$/gim), ...text.matchAll(/^<([^\s<>@]+@[^\s<>@]+)>:\s*$/gm)].map(m => m[1].toLowerCase())])]
  const refs = [...new Set([...parts.flatMap(p => idsUnder(p, 'In-Reply-To', 'References', 'Message-ID', TRACK_HEADER)), ...[...`${text}\n${copied}`.matchAll(/^(?:Message-ID|X-CRM-ID):\s*(<[^<>\s]+>)/gim)].map(m => m[1])])].slice(0, 100)
  const original = withDeleted(() => (refs.length ? db.select().from(messages).where(and(FROM_US, inArray(messages.rfcMessageId, refs))).orderBy(desc(messages.createdAt)).limit(1).get() : undefined)
    ?? (failed.length ? db.select().from(messages).where(and(FROM_US, inArray(messages.status, ['sent', 'delivered']), lt(messages.createdAt, at + 60_000), gt(messages.createdAt, at - 7 * DAY), inMailbox(mailboxId), inArray(messages.toAddress, failed))).orderBy(desc(messages.createdAt)).limit(1).get() : undefined))
  if (!original) return true
  const [, reason, hard] = whyBounced(text) ?? [null, 'It could not be delivered.', true], other = failed.length && !failed.some(a => inbox(a) === inbox(original.toAddress ?? '')) ? failed.join(', ') : undefined
  if (other) tellBounced(original, reason, other)
  else bounce(original, { at, reason, hard, ref: `bounce:${ref}` })
  return true
}
export function tellBounced(original: typeof messages.$inferSelect, reason: string, whom?: string) {
  const to = findContact(original.contactId)
  if (original.source !== 'campaign' && to) notify(`Your email to ${whom ?? to.name} bounced`, { body: reason, link: `/conversations/${original.conversationId}`, ...toWriter(original) })
}
export function bounce(original: typeof messages.$inferSelect, { at, reason, hard, ref }: { at: number; reason: string; hard: boolean; ref: string }) {
  noteEvent(original.id, { type: 'bounce', at, detail: reason, hard, ref })
  if (hasBounced(original.error)) return
  failMessage(original.id, `${BOUNCED} ${reason}`, false)
  tellBounced(original, reason)
}

type Provider = 'resend' | 'webhook' | 'imap'
export function takeInEmail(mailboxId: string, provider: Provider, mail: Inbound): Taken {
  try { return take(mailboxId, provider, mail) } catch (err) {
    if (mail.rough) throw err
    console.error('[mail] took in an email without its files:', (err as Error).message)
    return take(mailboxId, provider, { ...mail, rough: true })
  }
}
function take(mailboxId: string, provider: Provider, mail: Inbound): Taken {
  const box = mailboxRow(mailboxId), { payload } = mail, providerId = `${mailboxId}/${mail.id}`, from = writerOf(payload) ?? ['From', 'Reply-To', 'Sender', 'Return-Path'].flatMap(name => senders(payload, name))[0]
  if (!box) return 'ignored'
  if (withDeleted(() => db.select({ id: messages.id }).from(messages).where(and(eq(messages.provider, provider), eq(messages.providerId, providerId))).get())) return 'duplicate'
  if (handleUnsubscribe(`${provider}:${providerId}`, mail)) return 'unsubscribed'
  if (handleBounce(mailboxId, `${provider}:${providerId}`, mail)) return 'bounced'
  if (!from) { noteUnread(mailboxId); return 'ignored' }
  if (isMine(from.address) && header(payload, TRACK_HEADER)) return 'ignored'

  const [rfcMessageId] = idsUnder(payload, 'Message-ID'), refs = [...new Set([...idsUnder(payload, 'In-Reply-To'), ...idsUnder(payload, 'References').toReversed()])].slice(0, 100), ids = [rfcMessageId, ...refs].filter(id => id != null)
  const here = ids.length ? withDeleted(() => db.select().from(messages).where(and(sql`+${messages.channel} = 'email'`, ne(messages.provider, 'practice'), inArray(messages.rfcMessageId, ids))).orderBy(desc(messages.createdAt)).all()) : []
  const original = refs.map(r => here.find(m => m.direction === 'out' && m.rfcMessageId === r)).find(m => m)
  if (isMine(from.address) && !(original && inbox(original.toAddress ?? '') === inbox(from.address))) return 'ignored'
  if (box.config?.syncMail === false && !original) return 'ignored'

  const at = Math.max(mail.at, (original?.createdAt ?? 0) + 1), shape: Mail = { id: mail.id, threadId: '', internalDate: String(at), payload }, automatic = isAutomatic(shape, original?.subject)
  const twin = rfcMessageId && here.find(m => m.rfcMessageId === rfcMessageId && m.direction === 'in')
  if (twin) {
    if ((twin.mailboxId ?? MAIN) === mailboxId) return 'duplicate'
    if (original && (original.mailboxId ?? MAIN) === mailboxId) db.update(messages).set({ mailboxId }).where(eq(messages.id, twin.id)).run()
    if (!automatic) tellAlso(twin, mailboxId)
    return 'duplicate'
  }

  const { everyone, skipWords } = mailRules(mailboxId), contact = findPerson(from.address) ?? findContact(original?.contactId)
  const gone = contact ? null : withDeleted(() => findPerson(from.address) ?? findContact(original?.contactId))
  const { answeredAt = 0 } = mailboxState(mailboxId), older = !original && !gone && mail.at + WHOLE_SECOND <= answeredAt && (!contact || contact.createdAt >= answeredAt)
  if (!contact && !gone && !everyone) return 'ignored'
  const subject = header(payload, 'Subject') ?? '', { text, files, ...content } = readContent(payload, mail.rough)
  if ((!original || (gone && staysOut(from.address))) && !saidPerson(from.address)) {
    const said = `${subject}\n${text}\n${content.html ?? ''}`.toLowerCase()
    if (!contact && staysOut(from.address)) return 'ignored'
    if (skipWords.some(w => w.trim() && said.includes(w.trim().toLowerCase()))) return 'ignored'
    if (!contact && (warmupCodes(subject, withoutQuote(text), from).sure.length || notAPerson(shape, from, isOurDomain))) return 'ignored'
  }

  const to = people(payload, 'To'), saved: FileRow[] = []
  let stored: ReturnType<typeof receiveMessage> = null
  try {
    for (const f of files) saved.push(saveFile(f))
    stored = runAs(older ? { actor: 'sync', depth: 99 } : currentActor(), () => receiveMessage({
      channel: 'email', provider, providerId, threadId: original?.threadId ?? refs.at(-1) ?? rfcMessageId ?? providerId, rfcMessageId, createdAt: at, contactId: contact?.id ?? gone?.id, mailboxId,
      from: from.address, name: personName(from.name, from.address), to: to[0]?.address ?? box.email, subject: subject || '(no subject)', cc: [...to.slice(1), ...people(payload, 'Cc')].map(p => p.address).join(', ') || undefined,
      history: older || automatic, automatic, bulk: automatic || isBulk(payload, isOurDomain) || isMachine(from.address), answers: refs, files: saved, ...content,
    }))
  } finally { if (!stored) for (const f of saved) deleteFile(f.id) }
  return stored ? (mail.rough ? 'partly' : 'stored') : 'duplicate'
}
