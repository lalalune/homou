import { createHash } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import { Readable } from 'node:stream'
import tls from 'node:tls'
import nodemailer from 'nodemailer'
import type { ImapConfig, SmtpConfig } from '../../shared/campaigns.ts'

export const SMTP_SUPPORTED = true

export type ImapCursor = { lastUid?: number; byDate?: boolean; readAt?: number; again: number[] }
export type ImapFetched = { uid: number; id: string; date: number; flags: string[]; raw: Buffer }
export type SmtpSendInput = { from: string; to: string[]; raw: Buffer }

const CONNECT_TIMEOUT = 15_000
const IDLE_TIMEOUT = 30_000
const SEND_TIMEOUT = 120_000
const START = 500_000
const MOST_BYTES = 100 * 1024 * 1024
const WEEK = 7 * 86_400_000

const isThisComputer = (host: string) => /^(localhost|127(\.\d{1,3}){3}|::1)$/i.test(host)
const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

const smtpTransport = (cfg: SmtpConfig, pass: string, socketTimeout = IDLE_TIMEOUT) => nodemailer.createTransport({
  host: cfg.host, port: cfg.port, secure: cfg.secure, requireTLS: !cfg.secure && !isThisComputer(cfg.host),
  auth: { user: cfg.user, pass },
  tls: { rejectUnauthorized: !isThisComputer(cfg.host) },
  connectionTimeout: CONNECT_TIMEOUT, greetingTimeout: CONNECT_TIMEOUT, socketTimeout,
})
export async function verifySmtp(cfg: SmtpConfig, pass: string): Promise<void> {
  const transport = smtpTransport(cfg, pass)
  try { await transport.verify() } finally { transport.close() }
}
export const leaving: { before: () => Promise<void> } = { before: async () => {} }
export async function sendSmtp(cfg: SmtpConfig, pass: string, { from, to, raw }: SmtpSendInput): Promise<void> {
  await leaving.before()
  const transport = smtpTransport(cfg, pass, SEND_TIMEOUT)
  let begun = false
  const content = Readable.from((function* () { begun = true; yield raw })())
  try {
    const { envelope, rejected } = await transport.sendMail({ envelope: { from, to }, raw: content })
    if (rejected.includes(envelope.to[0])) throw failed('EADDRESS', 'Only the copies were accepted')
  } catch (err) { throw Object.assign(err as Error, { begun }) } finally { transport.close() }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const imapDate = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}` }
function quoted(value: string): string {
  if (/[\r\n\0]/.test(value)) throw failed('EAUTH', 'Line breaks cannot be in a name or a password')
  return `"${value.replace(/[\\"]/g, '\\$&')}"`
}

export const folderName = (name: string) => name.replace(/&|[^\x20-\x7e]+/g, part => (part === '&' ? '&-' : `&${Buffer.from(part, 'utf16le').swap16().toString('base64').replace(/=+$/, '').replaceAll('/', ',')}-`))

type Answer = { lines: string[]; literals: Buffer[] }
type Waiting = Answer & { tag: string | null; literal: number; resolve: (answer: Answer) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }

class ImapClient {
  private socket!: net.Socket
  private chunks: Buffer[] = []
  private size = 0
  private seq = 0
  private waiting: Waiting | null = null

  async open(cfg: ImapConfig, pass: string): Promise<{ uidValidity: number; uidNext: number }> {
    const { host, port } = cfg, here = isThisComputer(host)
    const secured = { servername: net.isIP(host) ? undefined : host, rejectUnauthorized: !here }
    this.listenTo(cfg.secure ? tls.connect({ host, port, ...secured }) : net.connect({ host, port }))
    await this.answer(null, CONNECT_TIMEOUT)
    if (!cfg.secure) {
      if (/\bSTARTTLS\b/i.test((await this.command('CAPABILITY')).lines.join(' '))) {
        await this.command('STARTTLS')
        const plain = this.socket.removeAllListeners()
        this.chunks = []
        this.size = 0
        this.listenTo(tls.connect({ socket: plain, ...secured }))
        await once(this.socket, 'secureConnect', { signal: AbortSignal.timeout(CONNECT_TIMEOUT) })
      } else if (!here) throw failed('ETLS', 'The server does not offer STARTTLS')
    }
    await this.command(`LOGIN ${quoted(cfg.user)} ${quoted(pass)}`, 'EAUTH')
    const said = (await this.command(`EXAMINE ${quoted(folderName(cfg.mailbox || 'INBOX'))}`, 'EFOLDER')).lines.join('\n')
    const number = (name: string) => Number(new RegExp(`\\[${name}\\s+(\\d+)\\]`, 'i').exec(said)?.[1] ?? 0)
    return { uidValidity: number('UIDVALIDITY'), uidNext: number('UIDNEXT') }
  }

  private listenTo(socket: net.Socket) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => { this.chunks.push(chunk); this.size += chunk.length; this.waiting?.timer.refresh(); this.read() })
    socket.on('error', err => this.end(err))
    socket.on('close', () => this.end(failed('ECONNRESET', 'The connection was closed')))
  }
  private end(err: Error) {
    const w = this.waiting
    this.waiting = null
    clearTimeout(w?.timer)
    w?.reject(err)
  }
  private answer(tag: string | null, timeout = IDLE_TIMEOUT): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.end(failed('ETIMEDOUT', 'The server did not answer in time')); this.socket.destroy() }, timeout)
      this.waiting = { tag, lines: [], literals: [], literal: 0, resolve, reject, timer }
    })
  }
  async command(line: string, refusedAs = 'EPROTOCOL'): Promise<Answer> {
    if (this.socket.destroyed) throw failed('ECONNRESET', 'The connection was closed')
    const tag = `A${++this.seq}`, answer = this.answer(tag)
    this.socket.write(`${tag} ${line}\r\n`)
    return answer.catch(err => { throw err.refused ? failed(/\b(UNAVAILABLE|INUSE|LIMIT|too many|temporar|try again)/i.test(err.message) || (refusedAs !== 'EPROTOCOL' && /SERVERBUG|internal (server )?error/i.test(err.message)) ? 'EBUSY' : refusedAs, err.message) : err })
  }

  private read() {
    while (this.waiting) {
      const w = this.waiting
      if (this.size < w.literal) return
      const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks), end = w.literal || all.indexOf('\r\n')
      this.chunks = [all]
      if (end < 0) return
      const piece = all.subarray(0, end), rest = all.subarray(w.literal ? end : end + 2)
      this.chunks = [rest]
      this.size = rest.length
      if (w.literal) { w.literals.push(Buffer.from(piece)); w.literal = 0; continue }
      const line = piece.toString('latin1'), done = w.tag === null ? /^\* (\S+)/.exec(line) : line.startsWith(`${w.tag} `) ? /^\S+ (\S+)/.exec(line) : null
      w.lines.push(line)
      w.literal = done ? 0 : Number(/\{(\d+)\}$/.exec(line)?.[1] ?? 0)
      if (!done && /\{0\}$/.test(line)) w.literals.push(Buffer.alloc(0))
      if (w.literal > MOST_BYTES) { this.end(failed('ETOOBIG', 'The email is too big')); this.socket.destroy(); return }
      if (!done) continue
      this.waiting = null
      clearTimeout(w.timer)
      if (/^(OK|PREAUTH)$/i.test(done[1])) w.resolve(w); else w.reject(Object.assign(new Error(line.replace(/^\S+ \S+ ?/, '')), { refused: true }))
    }
  }

  async close() {
    await this.command('LOGOUT').catch(() => {})
    this.socket?.destroy()
  }
}

function emailsIn({ lines, literals }: Answer): ImapFetched[] {
  let next = 0
  return lines.flatMap((line, i) => {
    const given = /\{\d+\}$/.test(line)
    if (!given && !/\bBODY\[\]\S* (NIL|"")/i.test(line)) return []
    const raw = given ? literals[next++] : Buffer.alloc(0), about = `${line} ${lines[i + 1]?.startsWith('* ') ? '' : lines[i + 1] ?? ''}`, uid = Number(/\bUID (\d+)/i.exec(about)?.[1] ?? 0)
    if (!uid || !/^\* \d+ FETCH\b/i.test(line)) return []
    return [{ uid, raw, id: createHash('sha256').update(raw.subarray(0, START)).digest('hex'), date: Date.parse(/\bINTERNALDATE "([^"]+)"/i.exec(about)?.[1] ?? '') || Date.now(), flags: /\bFLAGS \(([^)]*)\)/i.exec(about)?.[1].split(' ').filter(Boolean) ?? [] }]
  })
}

async function withImap<T>(cfg: ImapConfig, pass: string, job: (client: ImapClient, box: { uidValidity: number; uidNext: number }) => Promise<T>): Promise<T> {
  const client = new ImapClient()
  try { return await job(client, await client.open(cfg, pass)) } finally { await client.close() }
}
export const verifyImap = (cfg: ImapConfig, pass: string) => withImap(cfg, pass, async (_, box) => box)

export type ImapFetch = (only?: 'start') => Promise<ImapFetched | undefined>
export const pollImap = (cfg: ImapConfig, pass: string, cursorIn: (uidValidity: number) => ImapCursor, each: (uid: number, fetch: ImapFetch) => Promise<void>): Promise<number | undefined> => withImap(cfg, pass, async (client, { uidValidity, uidNext }) => {
  const { lastUid: since, readAt = Date.now(), again, ...cursor } = cursorIn(uidValidity), byDate = cursor.byDate || !since
  const { lines } = await client.command(['UID SEARCH', since && `UID ${since + 1}:*`, byDate && `SINCE ${imapDate(readAt - WEEK)} SENTSINCE ${imapDate(readAt - 2 * WEEK)}`].filter(Boolean).join(' '))
  const found = lines.flatMap(l => /^\* SEARCH\b(.*)/i.exec(l)?.[1].trim().split(/\s+/).map(Number) ?? []).filter(uid => uid > (since ?? 0)).sort((a, b) => a - b)
  for (const uid of new Set([...found, ...again])) {
    await each(uid, async only => emailsIn(await client.command(`UID FETCH ${uid} (UID INTERNALDATE FLAGS BODY.PEEK[]${only ? `<0.${START}>` : ''})`))[0])
  }
  return byDate ? Math.max(uidNext - 1, found.at(-1) ?? 0) : undefined
})
