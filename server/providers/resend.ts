import fs from 'node:fs'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Mailbox } from '../../shared/campaigns.ts'
import { db, messages, withDeleted } from '../db/index.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { otherKey } from '../lib/keys.ts'
import type { Outgoing } from '../services/email-dress.ts'
import { noteEvent } from '../services/email-log.ts'
import { bounce, takeInEmail, tellBounced, whyBounced, type Taken } from '../services/mail-inbound.ts'
import { setDeliveryStatus } from '../services/messages.ts'
import { mailboxRow, readyToSend, splitAddresses } from './email-compose.ts'
import { neverLeft as neverReached } from './google-auth.ts'
import { WAITING } from './google.ts'
import type { SendResult } from './index.ts'
import { domainOf, header } from './mail-kind.ts'
import { endTrouble, keysOf, noteTrouble } from './mailbox-keys.ts'
import { parseMime, type MimePart } from './mime.ts'

export const resendUrls = { api: 'https://api.resend.com' }
const TIMEOUT = 30_000, SEND_TIMEOUT = 120_000, SVIX_TOLERANCE = 300
const MB = 1024 * 1024, MOST_FILES = (process.env.CRM_HOST === 'cloudflare' ? 18 : 28) * MB
const KEY_HOLDS = 23 * 3_600_000
export const UNSURE = 'The connection to Resend broke while this email went out, so it may have arrived. Look there before you send it again.'

class ResendError extends Error {
  status: number
  only: 'sends' | 'key' | 'domain' | null
  tooFast: boolean
  keyInUse: boolean
  neverLeft: boolean
  constructor(status: number, name: string, message: string, cause?: unknown) {
    super(message || `status ${status}`)
    this.status = status
    this.tooFast = name === 'rate_limit_exceeded'
    this.keyInUse = name === 'invalid_idempotent_request'
    this.neverLeft = status ? status < 500 && status !== 409 : neverReached(cause)
    this.only = /restricted to only send/i.test(message) ? 'sends' : status === 401 || /api_key$/.test(name) || /API key/i.test(message) ? 'key' : /domain is not verified|verify a domain|testing emails/i.test(message) ? 'domain' : null
  }
}
async function ask<T>(key: string, path: string, init: RequestInit = {}, timeout = TIMEOUT, tries = 4): Promise<T> {
  const res = await fetch(`${resendUrls.api}${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...init.headers }, signal: AbortSignal.timeout(timeout) }).catch(err => { throw new ResendError(0, '', 'Could not reach Resend. Check your internet connection and try again.', err) })
  const json = await res.json().catch(() => ({})) as T & { name?: string; message?: string }
  if (res.ok) return json
  const err = new ResendError(res.status, String(json.name ?? ''), String(json.message ?? ''))
  if (!err.tooFast || tries === 1) throw err
  await sleep(Math.min(Number(res.headers.get('retry-after') ?? 1), 5) * 1_000)
  return ask(key, path, init, timeout, tries - 1)
}

export const VERIFY_DOMAIN = (domain: string) => ({ message: `Your domain is not verified at Resend yet, so nothing goes out from ${domain}. Add the records that Resend shows for it.`, fix: { label: 'Open Resend', url: 'https://resend.com/domains' } })
export async function tryResend(email: string, key: string, reads: boolean): Promise<{ verified: boolean | null }> {
  const other = otherKey(key, 'a Resend API key')
  if (other || !/^re_\w/.test(key)) throw new AppError(`${other ?? 'That is not an API key from Resend.'} A key from Resend starts with re_.`)
  try {
    const { data = [] } = await ask<{ data?: { name: string; status: string }[] }>(key, '/domains'), domain = domainOf(email)
    return { verified: data.some(d => (d.name === domain || domain.endsWith(`.${d.name}`)) && d.status === 'verified') }
  } catch (err) {
    if (!(err instanceof ResendError)) throw err
    if (err.only === 'sends' && !reads) return { verified: null }
    throw new AppError(err.only === 'sends' ? ONLY_SENDS : err.only === 'key' ? 'Resend did not accept this API key. Check that you copied all of it.' : err.status === 429 ? 'Resend asked to slow down. Try again in a moment.' : err.message, { status: err.only ? 400 : 502 })
  }
}
const ONLY_SENDS = 'This API key may only send, so the CRM cannot read the replies at Resend. Make one with "Full access" there.'

const named = ({ name, address }: { name: string; address: string }) => { const clean = name.replace(/[\r\n"<>]/g, '').trim(); return clean ? `"${clean}" <${address}>` : address }
export async function sendResend(mailboxId: string, m: Outgoing): Promise<SendResult> {
  const box = mailboxRow(mailboxId), { apiKey } = keysOf(mailboxId)
  if (!box || !apiKey) throw new Error('This mailbox is not connected any more. Paste its API key again under Mailboxes.')
  if (m.files.reduce((sum, f) => sum + f.size, 0) > MOST_FILES) throw new Error(`The attachments are too big. Resend takes up to ${MOST_FILES / MB} MB of files per email.`)
  if (m.rfcMessageId && !(Date.now() - Number.parseInt(m.rfcMessageId.slice(1)) < KEY_HOLDS)) throw new Error(UNSURE)
  const { prepared: p, messageId, threadId, isStored, neverLeft } = readyToSend(m, box), oneLine = (ids: string) => ids.replace(/[\r\n]+/g, ' '), cc = splitAddresses(p.cc), bcc = splitAddresses(p.bcc)
  const attachments = [
    ...p.files.map(f => ({ filename: f.filename, content: fs.readFileSync(f.path).toString('base64'), content_type: f.contentType })),
    ...p.pictures.map(({ cid, contentType, content }) => ({ filename: `${cid}.${contentType.split('/')[1]}`, content: content.toString('base64'), content_type: contentType, content_id: cid })),
  ]
  const email = {
    from: named(p.from), to: splitAddresses(p.to), ...(cc.length && { cc }), ...(bcc.length && { bcc }), ...(p.replyTo && { reply_to: p.replyTo }), subject: p.subject, text: p.text, ...(p.html && { html: p.html }), ...(attachments.length && { attachments }),
    headers: { ...p.headers, ...(p.inReplyTo && { 'In-Reply-To': oneLine(p.inReplyTo) }), References: oneLine([...p.references, messageId].join(' ')) },
  }
  try {
    const { id } = await ask<{ id: string }>(apiKey, '/emails', { method: 'POST', headers: { 'Idempotency-Key': messageId }, body: JSON.stringify(email) }, SEND_TIMEOUT)
    endTrouble(mailboxId, 'out')
    return { providerId: id, threadId, rfcMessageId: messageId }
  } catch (err) {
    if (!(err instanceof ResendError)) throw err
    if (err.neverLeft) neverLeft()
    const lost = err.only === 'key' ? { message: 'Resend did not accept the API key any more. Paste a new one, and email goes out again.', fix: 'credentials' as const } : err.only === 'domain' ? VERIFY_DOMAIN(domainOf(box.email)) : null
    if (lost) noteTrouble(mailboxId, 'out', lost)
    if (err.keyInUse || !(err.neverLeft || isStored)) throw new Error(UNSURE)
    if (lost || !err.neverLeft || !err.status || err.tooFast) throw new Error(`${lost?.message ?? (err.status ? 'Resend cannot take this email right now.' : 'Could not reach Resend.')} ${WAITING.mailbox}`)
    throw new Error(err.status === 429 ? 'Resend says too many emails were sent for now. Try again later.'
      : /\b(to|cc|bcc|recipient)\b.*(invalid|format)|invalid.*\b(to|cc|bcc|recipient|email address)\b/i.test(err.message) ? 'Resend did not accept one of the email addresses. Check them and try again.' : `Resend said no: ${err.message.slice(0, 200)}`)
  }
}

const same = (a: string, b: string) => { const [x, y] = [a, b].map(s => createHash('sha256').update(s).digest()); return timingSafeEqual(x, y) }
function isGenuine(raw: Buffer, headers: Headers, secret: string): boolean {
  const own = headers.get('x-homou-webhook-secret') ?? /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '')?.[1]
  if (own) return same(own, secret)
  const id = headers.get('svix-id'), at = headers.get('svix-timestamp'), signed = headers.get('svix-signature')
  if (!id || !at || !signed || !(Math.abs(Date.now() / 1000 - Number(at)) <= SVIX_TOLERANCE)) return false
  const right = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${at}.`).update(raw).digest('base64')
  return signed.split(' ').some(s => s.startsWith('v1,') && same(s.slice(3), right))
}

const some = z.union([z.string().transform(a => [a]), z.array(z.string())]).nullish().transform(a => a ?? [])
const fields = z.object({ from: z.string(), to: some, cc: some, subject: z.string().nullish(), text: z.string().nullish(), html: z.string().nullish(), message_id: z.string().nullish(), headers: z.record(z.string(), z.unknown()).nullish() })
function fromFields(input: unknown): MimePart {
  const { success, data } = fields.safeParse(input)
  if (!success) throw new AppError('Send the whole email as message/rfc822, or JSON with at least "from", "to" and "text"')
  const given = Object.entries(data.headers ?? {}).flatMap(([name, value]) => [value].flat().map(v => ({ name, value: String(v) }))), body = (mimeType: string, text: string | null | undefined): MimePart[] => (text ? [{ mimeType, headers: [], bytes: Buffer.from(text) }] : [])
  const more = Object.entries({ From: data.from, To: data.to.join(', '), Cc: data.cc.join(', '), Subject: data.subject, 'Message-ID': data.message_id }).flatMap(([name, value]) => (value && !given.some(h => h.name.toLowerCase() === name.toLowerCase()) ? [{ name, value }] : []))
  return { mimeType: 'multipart/alternative', headers: [...given, ...more], bytes: Buffer.alloc(0), parts: [...body('text/plain', data.text), ...body('text/html', data.html)] }
}

type ResendEvent = { type: string; created_at?: string; data: { email_id?: string; to?: string[]; cc?: string[]; bcc?: string[]; received_for?: string[]; bounce?: { type?: string; message?: string; diagnosticCode?: string[] } } }
async function received(box: Mailbox, id: string): Promise<MimePart> {
  try {
    const mail = await ask<{ raw?: { download_url?: string } | null }>(keysOf(box.id).apiKey ?? '', `/emails/receiving/${encodeURIComponent(id)}`), whole = mail.raw?.download_url
    const file = whole?.startsWith('https://') ? await fetch(whole, { signal: AbortSignal.timeout(TIMEOUT) }).catch(() => null) : null
    if (whole && !file?.ok) throw new AppError('The email could not be read at Resend', { status: 502, code: 'resend' })
    endTrouble(box.id, 'in')
    return file ? parseMime(Buffer.from(await file.arrayBuffer())) : fromFields(mail)
  } catch (err) {
    if (err instanceof ResendError && err.only) noteTrouble(box.id, 'in', { message: err.only === 'sends' ? ONLY_SENDS : 'Resend did not accept the API key any more, so replies cannot be read. Paste a new one.', fix: 'credentials' })
    if (err instanceof ResendError) throw new AppError('The email could not be read at Resend', { status: 502, code: 'resend' })
    throw err
  }
}
const plain = (address: string) => (/<([^<>]+)>/.exec(address)?.[1] ?? address).trim().toLowerCase().replace(/\+[^@]*(?=@)/, '')
async function takeEvent(box: Mailbox, { type, created_at, data }: ResendEvent): Promise<Taken | 'noted'> {
  const id = data?.email_id, at = Math.min(Date.parse(created_at ?? '') || Date.now(), Date.now())
  if (!id) return 'ignored'
  if (type === 'email.received') {
    const to = data.received_for?.length ? data.received_for : [data.to, data.cc, data.bcc].flatMap(a => a ?? [])
    return to.some(a => plain(a) === plain(box.email)) ? takeInEmail(box.id, 'resend', { id, at, payload: await received(box, id) }) : 'ignored'
  }
  const sent = withDeleted(() => db.select().from(messages).where(and(eq(messages.provider, 'resend'), eq(messages.providerId, id))).get())
  if (!sent) return 'ignored'
  if (type === 'email.delivered') setDeliveryStatus('resend', id, 'delivered')
  else if (type === 'email.failed') setDeliveryStatus('resend', id, 'failed', 'Resend could not send this email. Look at it there, then send it again.')
  else if (type === 'email.complained') noteEvent(sent.id, { type: 'unsubscribe', at, detail: 'Marked it as spam', ref: `complaint:resend:${id}` })
  else if (type === 'email.bounced' || type === 'email.suppressed') {
    const said = [data.bounce?.message, ...data.bounce?.diagnosticCode ?? []].join(' '), [, reason] = whyBounced(said) ?? [null, 'It could not be delivered.']
    if (data.to?.length && !data.to.some(a => plain(a) === plain(sent.toAddress ?? ''))) tellBounced(sent, reason, data.to.join(', '))
    else bounce(sent, { at, reason, hard: !/temporary|transient|undetermined/i.test(data.bounce?.type ?? ''), ref: `bounce:resend:${id}` })
  } else return 'ignored'
  return 'noted'
}

export function webhookOf(mailboxId: string): { box: Mailbox; webhookSecret: string } {
  const box = mailboxRow(mailboxId), { webhookSecret } = keysOf(mailboxId)
  if (box?.provider !== 'resend' || !webhookSecret) throw notFound('Mailbox')
  return { box, webhookSecret }
}
export async function takeWebhook(mailboxId: string, raw: Buffer, contentType: string, headers: Headers): Promise<{ ok: true; status: Taken | 'noted' }> {
  const { box, webhookSecret } = webhookOf(mailboxId)
  if (!isGenuine(raw, headers, webhookSecret)) throw new AppError('The secret or the signature is not right', { status: 401, code: 'unauthorized' })
  let json: Record<string, unknown> | undefined
  if (!/^message\/rfc822/i.test(contentType)) try { json = JSON.parse(raw.toString()) } catch { throw new AppError('Send the email as message/rfc822 or as JSON') }
  if (typeof json?.type === 'string') return { ok: true, status: await takeEvent(box, json as ResendEvent) }
  const payload = json ? fromFields(json) : parseMime(raw), id = header(payload, 'Message-ID') ?? createHash('sha256').update(raw).digest('hex')
  return { ok: true, status: takeInEmail(box.id, 'webhook', { id, at: Date.now(), payload }) }
}
