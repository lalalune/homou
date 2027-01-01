import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MailboxView } from '../shared/campaigns.ts'
import type { HostBefore } from '../shared/host.ts'
import { freePort } from './host-world.ts'
import { emailText, FakeMailServer } from './mail-fake.ts'

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crm-workspace-mail-'))), data = path.join(dir, 'data'), offline = path.join(dir, 'offline.mjs'), AT = 'https://crm.example.com', SESSION = 'example-session'
const secret = (word: string) => `whsec_${Buffer.from(`example-${word}-secret-32-bytes!`).toString('base64')}`
const mail = { '': new FakeMailServer(), second: new FakeMailServer() }, resend = { '': '', second: '' }, signing = { '': secret('first'), second: secret('second') }
type Which = keyof typeof mail
const BOTH: Which[] = ['', 'second']
let port = 0, server: ChildProcess, second = ''

const base = (which: Which) => (which ? `/w/${second}` : '')
const post = async (address: string, body: string, headers: Record<string, string>) => { const res = await fetch(`http://localhost:${port}${address}`, { method: 'POST', headers, body }); return { status: res.status, body: await res.json() as any } }
const ask = async (which: Which, method: string, address: string, body?: unknown) => { const res = await fetch(`http://localhost:${port}${base(which)}/api${address}`, { method, headers: { 'x-crm': '1', cookie: `crm=${SESSION}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.json() as any } }
const inside = <T>(which: Which, job: (db: Database.Database) => T): T => { const db = new Database(path.join(data, which && `workspaces/${second}`, 'crm.db')); try { return job(db) } finally { db.close() } }
const texts = (which: Which) => inside(which, db => db.prepare(`select body from messages where direction = 'in' and provider in ('imap', 'webhook') order by body`).pluck().all())
const logins = (which: Which) => mail[which].heard.filter(line => line.startsWith('LOGIN')).length

async function start() {
  let said = ''
  const mine = server = spawn(process.execPath, ['--import', String(pathToFileURL(offline)), 'server/index.ts'], { cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: dir, USERPROFILE: dir, VITEST: '', CRM_APP: '1', CRM_DB_MEMORY: '', CRM_DATA_DIR: data, CRM_PORT: String(port), CRM_TEAM_PORT: String(port + 2) } })
  await new Promise<void>((done, fail) => { mine.stdout!.on('data', d => { said += d; if (/is running/.test(said)) done() }); mine.stderr!.on('data', d => { said += d }); mine.once('exit', () => fail(new Error(said))) })
}
const stop = () => new Promise(done => { server.once('exit', done); server.kill('SIGTERM') })

beforeAll(async () => {
  fs.writeFileSync(offline, `import { Resolver } from 'node:dns/promises'
Resolver.prototype.resolveTxt = Resolver.prototype.resolveMx = async () => []
const inside = globalThis.fetch
globalThis.fetch = async (to, init) => {
  const { hostname, pathname } = new URL(to.url ?? to)
  if (['localhost', '127.0.0.1'].includes(hostname)) return inside(to, init)
  if (hostname === 'api.resend.com' && pathname === '/domains') return Response.json({ data: [{ name: 'sales.example.com', status: 'verified' }] })
  throw new Error('No test may reach ' + hostname)
}`)
  mail[''].password = 'example-password-first'
  mail.second.password = 'example-password-second'
  await Promise.all(BOTH.map(which => mail[which].start()))
  port = await freePort()
  await start()
  const made = await ask('', 'POST', '/workspaces', { name: 'Harbor Cafe' })
  expect(made).toMatchObject({ status: 200 })
  second = made.body.id
  for (const which of BOTH) {
    inside(which, db => {
      const now = Date.now(), id = createHash('sha256').update(SESSION).digest('hex')
      db.prepare(`insert into sessions (id, member_id, created_at, seen_at, ends_at, proved_at) values (?, 'owner', ?, ?, ?, ?)`).run(id, now, now, now + 86_400_000, now)
      db.prepare(`insert or replace into member_logins (member_id, password, totp) values ('owner', 'made-up', 'SECRET')`).run()
      db.prepare(`insert into settings (key, value, secret, updated_at) values ('team_address', ?, 0, 0)`).run(JSON.stringify(AT + base(which)))
    })
    await ask(which, 'POST', '/contacts', { firstName: 'Maya', email: 'maya@client.test' })
    const { ports, user, password } = mail[which], at = { host: '127.0.0.1', secure: false, user }
    expect(await ask(which, 'POST', '/mailboxes/connect', { provider: 'smtp', email: user, smtp: { ...at, port: ports.smtp }, smtpPass: password, imap: { ...at, port: ports.imap, mailbox: 'INBOX' } })).toMatchObject({ status: 200 })
    const { status, body } = await ask(which, 'POST', '/mailboxes/connect', { provider: 'resend', email: 'sam@sales.example.com', apiKey: 're_example_key_1234567890', webhookSecret: signing[which] })
    expect(status, JSON.stringify(body)).toBe(200)
    resend[which] = body.id
  }
}, 90_000)
afterAll(async () => { if (server.exitCode === null && server.signalCode === null) await stop(); await Promise.all(BOTH.map(which => mail[which].stop())); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) })

describe('mailboxes without Google in two workspaces', () => {
  it('gives each workspace its own address for incoming email, and takes only its own secret there', async () => {
    const send = (address: string, given: string, body: string) => post(address, emailText({ from: 'maya@client.test', to: 'sam@sales.example.com', body }), { 'content-type': 'message/rfc822', 'x-homou-webhook-secret': given })
    for (const which of BOTH) {
      const { webhookUrl } = ((await ask(which, 'GET', '/mailboxes')).body as MailboxView[]).find(m => m.id === resend[which])!
      expect(webhookUrl).toBe(`${AT}${base(which)}/api/in/email/${resend[which]}`)
      const address = new URL(webhookUrl!).pathname, other = which ? '' : 'second'
      expect(await send(address, signing[other], 'Wrong secret')).toMatchObject({ status: 401 })
      expect(await send(`${base(other)}/api/in/email/${resend[which]}`, signing[which], 'Wrong workspace')).toMatchObject({ status: 404 })
      expect(await send(address, signing[which], `For ${which || 'first'}`)).toEqual({ status: 200, body: { ok: true, status: 'stored' } })
    }
    expect(BOTH.map(texts)).toEqual([['For first'], ['For second']])
  })
  it('reads each mailbox once after a start, with the password of its own workspace', async () => {
    await stop()
    for (const which of BOTH) { mail[which].heard = []; mail[which].arrive(emailText({ from: 'maya@client.test', body: `Read by ${which || 'first'}` })) }
    await start()
    await expect.poll(() => BOTH.map(texts), { timeout: 30_000 }).toEqual([['For first', 'Read by first'], ['For second', 'Read by second']])
    expect(BOTH.map(logins)).toEqual([1, 1])
    for (const which of BOTH) expect(mail[which].heard).toContain(`LOGIN "${mail[which].user}" "${mail[which].password}"`)
  })
  it('names the mailboxes of every workspace that would stop at Cloudflare', async () => {
    const { notes } = (await ask('', 'GET', '/host/before?host=cloudflare')).body as HostBefore
    expect(notes.filter(n => n.key.startsWith('mail')).map(n => [n.key, n.link])).toEqual([['mail', '/settings/connections#email'], [`mail-${second}`, `/w/${second}/settings/connections#email`]])
    expect(notes.find(n => n.key === `mail-${second}`)!.text).toMatch(/^Harbor Cafe: .*sam@mail\.example\.com/)
  })
})
