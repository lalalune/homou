import { generateKeyPairSync, sign } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'

const der = (tag: number, ...parts: Buffer[]) => { const body = Buffer.concat(parts), n = body.length; return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]) }
function selfSigned(name: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), seq = (...parts: Buffer[]) => der(0x30, ...parts), hex = (tag: number, value: string) => der(tag, Buffer.from(value, 'hex')), date = (text: string) => der(0x17, Buffer.from(text))
  const how = seq(hex(6, '2a8648ce3d040302')), who = seq(der(0x31, seq(hex(6, '550403'), der(0x0c, Buffer.from(name)))))
  const body = seq(der(0xa0, hex(2, '02')), hex(2, '01'), how, who, seq(date('250101000000Z'), date('491231235959Z')), who, publicKey.export({ type: 'spki', format: 'der' }))
  const cert = seq(body, how, der(3, Buffer.from([0]), sign('sha256', body, privateKey)))
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n` }
}

type Talk = { say: (text: string | Buffer) => void; end: () => void; toTls: () => void }
function serve(hello: string, hear: () => (line: string, talk: Talk) => void) {
  const secured = selfSigned('127.0.0.1'), open = new Set<net.Socket>(), server = net.createServer(first => {
    let socket = first, rest = ''
    const answer = hear(), talk: Talk = { say: text => { socket.write(text) }, end: () => { socket.end() }, toTls: () => { first.removeAllListeners('data'); rest = ''; socket = new tls.TLSSocket(first, { isServer: true, ...secured }); listen() } }
    const listen = () => { socket.on('error', () => {}); socket.on('data', chunk => { rest += chunk.toString('latin1'); for (let at = rest.indexOf('\r\n'); at >= 0; at = rest.indexOf('\r\n')) { const line = rest.slice(0, at); rest = rest.slice(at + 2); answer(line, talk) } }) }
    open.add(first).add(socket)
    first.on('close', () => open.delete(first))
    listen()
    socket.write(hello)
  })
  return { listen: (port = 0) => new Promise<number>(done => { server.listen(port, '127.0.0.1', () => done((server.address() as net.AddressInfo).port)) }), close: () => new Promise<void>(done => { for (const s of open) s.destroy(); server.close(() => done()) }) }
}

export type FakeEmail = { from: string; to: string[]; raw: string }
export class FakeMailServer {
  user = 'sam@mail.example.com'
  password = 'example-app-password'
  startTls = true
  echo = false
  smtpSays: ((command: string) => string | undefined) | null = null
  imapSays: ((command: string) => string | undefined) | null = null
  sent: FakeEmail[] = []
  inbox: { uid: number; raw: string; flags: string; at: Date; claims?: number }[] = []
  between: (() => Promise<void>) | null = null
  folder = 'INBOX'
  uidValidity = 700
  nextUid = 41
  heard: string[] = []
  ports = { smtp: 0, imap: 0 }
  private smtp = serve('220 mail.example.com ready\r\n', () => this.hearSmtp())
  private imap = serve('* OK mail.example.com ready\r\n', () => this.hearImap())

  async start(ports = { smtp: 0, imap: 0 }) { this.ports = { smtp: await this.smtp.listen(ports.smtp), imap: await this.imap.listen(ports.imap) }; return this }
  async stop() { await Promise.all([this.smtp.close(), this.imap.close()]) }
  arrive(raw: string, flags = '') { this.inbox.push({ uid: this.nextUid++, raw: raw.replace(/\r?\n/g, '\r\n'), flags, at: new Date() }) }

  private hearSmtp() {
    let safe = false, step: 'commands' | 'login' | 'data' = 'commands', email: FakeEmail = { from: '', to: [], raw: '' }
    const login = (given: string, talk: Talk) => {
      const [, user, password] = Buffer.from(given, 'base64').toString().split('\0')
      talk.say(user === this.user && password === this.password ? '235 Welcome\r\n' : `535 5.7.8 No${this.echo ? ` for ${given} which is ${password}` : ''}\r\n`)
    }
    return (line: string, talk: Talk) => {
      if (step === 'data') { if (line === '.') { step = 'commands'; const no = this.smtpSays?.('END'); if (!no || no === 'HANG UP') this.sent.push(email); return no === 'HANG UP' ? talk.end() : talk.say(no ?? '250 Taken\r\n') } email.raw += `${line.replace(/^\./, '')}\r\n`; return }
      this.heard.push(line)
      if (step === 'login') { step = 'commands'; return login(line, talk) }
      const no = this.smtpSays?.(line)
      if (no) return no === 'HANG UP' ? talk.end() : talk.say(no)
      if (/^EHLO/i.test(line)) return talk.say(`250-mail.example.com\r\n${this.startTls && !safe ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN\r\n`)
      if (/^STARTTLS/i.test(line) && !this.startTls) return talk.say('502 Not here\r\n')
      if (/^STARTTLS/i.test(line)) { safe = true; talk.say('220 Go on\r\n'); return talk.toTls() }
      if (/^AUTH PLAIN$/i.test(line)) { step = 'login'; return talk.say('334 \r\n') }
      if (/^AUTH PLAIN /i.test(line)) return login(line.slice(11), talk)
      if (/^MAIL FROM/i.test(line)) email = { from: /<([^>]*)>/.exec(line)![1], to: [], raw: '' }
      if (/^RCPT TO/i.test(line)) email.to.push(/<([^>]*)>/.exec(line)![1])
      if (/^DATA/i.test(line)) { step = 'data'; return talk.say('354 Go on\r\n') }
      talk.say(/^QUIT/i.test(line) ? '221 Bye\r\n' : '250 Fine\r\n')
      if (/^QUIT/i.test(line)) talk.end()
    }
  }
  private hearImap() {
    let safe = false, inside = false
    return (line: string, talk: Talk) => {
      const [tag] = line.split(' '), said = line.slice(tag.length + 1), done = (text = 'Done') => talk.say(`${tag} OK ${text}\r\n`)
      this.heard.push(said)
      const no = this.imapSays?.(said)
      if (no) return no === 'HANG UP' ? talk.end() : talk.say(`${tag} ${no}\r\n`)
      if (/^CAPABILITY/i.test(said)) { talk.say(`* CAPABILITY IMAP4rev1${this.startTls && !safe ? ' STARTTLS LOGINDISABLED' : ''}\r\n`); return done() }
      if (/^STARTTLS/i.test(said)) { safe = true; done(); return talk.toTls() }
      if (/^LOGIN/i.test(said)) { inside = said === `LOGIN "${this.user}" "${this.password.replace(/[\\"]/g, '\\$&')}"`; return inside ? done() : talk.say(`${tag} NO [AUTHENTICATIONFAILED] ${this.echo ? said : 'Invalid credentials'}\r\n`) }
      if (/^LOGOUT/i.test(said)) { talk.say('* BYE\r\n'); done(); return talk.end() }
      if (!inside) return talk.say(`${tag} BAD Log in first\r\n`)
      if (said === `EXAMINE "${this.folder}"`) { talk.say(`* ${this.inbox.length} EXISTS\r\n* OK [UIDVALIDITY ${this.uidValidity}] Valid\r\n* OK [UIDNEXT ${this.nextUid}] Next\r\n`); return done('[READ-ONLY]') }
      if (/^EXAMINE/i.test(said)) return talk.say(`${tag} NO [NONEXISTENT] No such folder\r\n`)
      if (/^UID SEARCH/i.test(said)) {
        const from = Number(/UID (\d+):\*/i.exec(said)?.[1] ?? 0), day = (name: string) => Date.parse(new RegExp(`\\b${name} (\\S+)`).exec(said)?.[1] ?? '') || 0
        const found = this.inbox.filter((m, i) => (m.uid >= from || i === this.inbox.length - 1) && m.at.getTime() >= day('SINCE') && (Date.parse(/^Date: (.*)$/m.exec(m.raw)?.[1] ?? '') || m.at.getTime()) >= day('SENTSINCE'))
        talk.say(`* SEARCH${found.map(m => ` ${m.uid}`).join('')}\r\n`)
        return done()
      }
      if (/^UID FETCH/i.test(said)) {
        const m = this.inbox.find(x => x.uid === Number(said.split(' ')[2])), start = /BODY\.PEEK\[\]<0\.(\d+)>/i.exec(said)?.[1]
        if (!m) return done()
        const at = m.at.toUTCString().replace(/^\w+, (\d+) (\w+) (\d+) (\S+) GMT$/, '$1-$2-$3 $4 +0000'), raw = Buffer.from(m.raw).subarray(0, start ? Number(start) : undefined), pieces = this.between ? [0, 1, 2, 3].map(i => raw.subarray(i * raw.length / 4, (i + 1) * raw.length / 4)) : [raw]
        talk.say(`* 1 FETCH (FLAGS (${m.flags}) INTERNALDATE "${at}" BODY[]${start ? '<0>' : ''} {${start ? raw.length : m.claims ?? raw.length}}\r\n`)
        return void (async () => { for (const [i, piece] of pieces.entries()) { if (i) await this.between?.(); talk.say(piece) } talk.say(` UID ${m.uid})\r\n`); done() })()
      }
      talk.say(`${tag} BAD Unknown\r\n`)
    }
  }
}

let n = 0
export const emailText = ({ from, to = 'sam@mail.example.com', subject = 'Re: Hello', body = 'Hello', headers = {} }: { from: string; to?: string; subject?: string; body?: string; headers?: Record<string, string> }) =>
  [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, ...Object.entries({ 'Message-ID': `<mail-${Date.now()}-${++n}@client.test>`, 'Content-Type': 'text/plain; charset=utf-8', ...headers }).map(([k, v]) => `${k}: ${v}`), '', body].join('\r\n')
export const bounceText = (failed: string, messageId: string, status = '5.1.1', said = 'User unknown') => [
  'From: Mail Delivery System <mailer-daemon@mail.example.com>', 'To: sam@mail.example.com', 'Subject: Undelivered Mail Returned to Sender', `Message-ID: <bounce-${++n}@mail.example.com>`, 'Auto-Submitted: auto-replied', 'Content-Type: multipart/report; report-type=delivery-status;', '\tboundary="edge"', '',
  '--edge', 'Content-Type: text/plain', '', 'Your message could not be delivered.', '--edge', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mail.example.com', '', `Final-Recipient: rfc822; ${failed}`, 'Action: failed', `Status: ${status}`, `Diagnostic-Code: smtp; 550 ${status} ${said}`, '--edge',
  'Content-Type: message/rfc822', '', `Message-ID: ${messageId}`, `To: ${failed}`, 'Subject: Hello', '', 'Hello', '--edge--', ''].join('\r\n')
