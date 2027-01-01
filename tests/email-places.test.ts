import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MailboxProviderConfig, MailboxView } from '../shared/campaigns.ts'
import { app } from '../server/app.ts'
import { db, mailboxes, notifications, settings } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { notes } from '../server/host/move.ts'
import { eventsSettled } from '../server/lib/bus.ts'
import { getSetting, setAccount, setSetting } from '../server/lib/settings.ts'
import { stopAll } from '../server/lib/ticker.ts'
import { accountIds, pointAtFakeGoogle } from '../server/providers/google-auth.ts'
import { calendarIdle } from '../server/providers/google-calendar.ts'
import { startGoogle } from '../server/providers/google-sync.ts'
import { keysOf } from '../server/providers/mailbox-keys.ts'
import { readMailbox } from '../server/providers/smtp-imap.ts'
import { createContact, findByAddress } from '../server/services/contacts.ts'
import { countConversations, listConversations } from '../server/services/conversations.ts'
import { accountFor, dns, senderFor, startMailboxes } from '../server/services/mailboxes.ts'
import { sendMessage } from '../server/services/messages.ts'
import { speakerFor } from '../server/services/speaker.ts'
import { takeWidget } from '../server/services/widget.ts'
import { shareSetting } from '../server/sync/tables.ts'
import { boxFor, switchedOff } from '../server/workflows/boxes.ts'
import { FakeGoogle } from './google-fake.ts'
import { FakeMailServer } from './mail-fake.ts'

const online = vi.hoisted(() => ({ atCloudflare: false }))
vi.mock('../server/providers/smtp-imap-transport.ts', async original => ({ ...await original<object>(), get SMTP_SUPPORTED() { return !online.atCloudflare } }))

const FIRM = 'sam@firm.test', PASSWORD = 'example-app-password'
const fake = await new FakeGoogle(FIRM).start(), home = fake.add('sam@home.test'), other = fake.add('sam@other.test'), work = fake.add('sam@work.test'), mine = { mine: 'true', calendar: true } as { calendar: boolean }
const servers: FakeMailServer[] = [], another = async (password = PASSWORD) => { const s = await Object.assign(new FakeMailServer(), { user: FIRM, password }).start(); servers.push(s); return s }
const server = await another()
let n = 0, id = '', homeId = ''
const person = (email = `lead${++n}@client.test`) => createContact({ name: `Lead ${n}`, email, type: 'cold' })
const req = async (method: string, path: string, body?: unknown) => { const res = await app.request(`http://localhost:4747/api${path}`, { method, headers: { host: 'localhost:4747', 'x-crm': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, { door: 'home' }); return { status: res.status, body: await res.json() as any } }
const list = async (): Promise<MailboxView[]> => (await req('GET', '/mailboxes')).body, box = async (which = id) => (await list()).find(m => m.id === which)!
const write = (contactId: string, extra: object = {}) => sendMessage({ contactId, channel: 'email', subject: 'Hello', body: 'Hello there', ...extra })
const smtp = (s = server) => ({ host: '127.0.0.1', port: s.ports.smtp, secure: false, user: FIRM }), imap = (s = server) => ({ ...smtp(), port: s.ports.imap, mailbox: 'INBOX' })
const connect = async () => { const res = await req('POST', '/mailboxes/connect', { provider: 'smtp', email: FIRM, smtp: smtp(), smtpPass: PASSWORD, imap: imap() }); if (res.status === 200) await readMailbox(res.body.id); return res }
const settle = async () => { await eventsSettled(); await calendarIdle(); await eventsSettled() }

beforeAll(() => {
  seed()
  setAccount({ timezone: 'America/Los_Angeles', ownerName: 'Sam Kim' })
  pointAtFakeGoogle(fake.url, { retryMs: 2, requestMs: 3000, sendMs: 3000, lookupMs: 2, paceMs: 0 })
  dns.txt = async () => []
  dns.mx = async () => []
  startGoogle()
  stopAll()
})
afterAll(async () => { vi.restoreAllMocks(); await settle(); fake.stop(); await Promise.all(servers.map(s => s.stop())) })
beforeEach(settle)

describe('an address that moves from Google to another mail server', () => {
  it('keeps its place and its people when accounts at Google come after it', async () => {
    expect(await fake.connect(app)).toMatchObject({ state: 'connected', account: 'main' })
    const maya = person('maya@client.test')
    expect(await write(maya.id)).toMatchObject({ status: 'sent', provider: 'gmail', mailboxId: null })
    expect(await connect()).toMatchObject({ status: 409 })
    await req('DELETE', '/mailboxes/main')
    expect(await fake.signIn(app, mine, other)).toMatchObject({ state: 'connected', account: 'main' })
    await req('DELETE', '/mailboxes/main')
    expect(await connect()).toMatchObject({ status: 200, body: { id: 'main', provider: 'smtp', main: true } })
    const forCalendar = await fake.signIn(app, mine, home), back = await fake.signIn(app, mine, other)
    expect([forCalendar.state, back.state]).toEqual(['connected', 'connected'])
    homeId = forCalendar.account!
    expect(new Set(['main', homeId, back.account]).size).toBe(3)
    expect(Object.fromEntries((await list()).map(m => [m.email, [m.id, m.provider, m.connected, m.main]]))).toEqual({ [FIRM]: ['main', 'smtp', true, true], [home.email]: [homeId, 'google', true, false], [other.email]: [back.account, 'google', true, false] })
    expect(keysOf('main').smtpPass).toBe(PASSWORD)
    for (const { id } of [maya, person()]) expect(await write(id, { subject: 'Still me' })).toMatchObject({ status: 'sent', provider: 'smtp', fromAddress: FIRM })
  })
  it('turns into a mailbox at Google when it signs in there, with the limit of Google, and older conversations go on', async () => {
    const lena = person(), first = await write(lena.id, { mailboxId: 'main' })
    expect(first).toMatchObject({ status: 'sent', provider: 'smtp', threadId: first.rfcMessageId })
    expect((await req('PATCH', '/mailboxes/main', { dailyLimit: 2_000, rampStart: 1_000 })).body).toMatchObject({ dailyLimit: 2_000, rampStart: 1_000 })
    expect(await fake.signIn(app, {}, fake)).toMatchObject({ state: 'connected', account: 'main' })
    expect(await box('main')).toMatchObject({ email: FIRM, provider: 'google', connected: true, config: null, dailyLimit: 500, rampStart: 500 })
    expect(db.select().from(settings).where(eq(settings.key, 'mailbox_secret_main')).get()).toBeUndefined()
    const reply = await write(lena.id, { subject: 'Re: Hello', threadId: first.threadId })
    expect(reply).toMatchObject({ status: 'sent', provider: 'gmail', error: null })
    expect(reply.threadId).not.toBe(first.threadId)
    expect(fake.sent().at(-1)!.raw).toContain(first.rfcMessageId)
  })
  it('can still be connected when an account at Google took its place first', async () => {
    await req('DELETE', '/mailboxes/main')
    expect(await fake.signIn(app, mine, work)).toMatchObject({ state: 'connected', account: 'main' })
    const res = await connect()
    expect(res).toMatchObject({ status: 200, body: { email: FIRM, provider: 'smtp', connected: true } })
    id = res.body.id
    expect(id).not.toBe('main')
    expect(await box('main')).toMatchObject({ email: work.email, provider: 'google', connected: true })
    await req('DELETE', `/mailboxes/${id}`)
    expect(await connect()).toMatchObject({ status: 200, body: { id } })
  })
})

describe('a saved password', () => {
  const change = (given: object) => req('PATCH', `/mailboxes/${id}/credentials`, given)
  it('never goes to another server, also when Supabase brought the name of that one', async () => {
    const stranger = await another(), { config } = await box(), there = { smtp: smtp(stranger), imap: imap(stranger) }, bring = (config: MailboxProviderConfig | null) => { db.update(mailboxes).set({ config }).where(eq(mailboxes.id, id)).run() }
    bring(there)
    expect(await box()).toMatchObject({ connected: false, fix: 'credentials', problem: expect.stringContaining('Update its login') })
    await req('POST', `/mailboxes/${id}/check`)
    await readMailbox(id).catch(() => {})
    await expect(write(person().id, { mailboxId: id })).rejects.toThrow('not connected any more')
    bring({ ...config, imap: there.imap })
    expect(await box()).toMatchObject({ connected: true })
    await readMailbox(id).catch(() => {})
    expect(await change({})).toMatchObject({ status: 400, body: { error: expect.stringContaining('Type the password again') } })
    for (const form of [PASSWORD, Buffer.from(`\0${FIRM}\0${PASSWORD}`).toString('base64')]) expect(stranger.heard.join('\n')).not.toContain(form)
    bring(config)
    await readMailbox(id)
    expect(await box()).toMatchObject({ connected: true, problem: null })
  })
  it('for reading stays when only the one for sending is a new one', async () => {
    const reads = await another('another-password')
    expect(await change({ imap: imap(reads), smtpPass: PASSWORD, imapPass: 'another-password' })).toMatchObject({ status: 200 })
    await readMailbox(id)
    server.password = 'renewed-password'
    reads.heard = []
    expect(await change({ smtpPass: 'renewed-password' })).toMatchObject({ status: 200, body: { problem: null } })
    await readMailbox(id)
    expect(keysOf(id)).toMatchObject({ smtpPass: 'renewed-password', imapPass: 'another-password' })
    expect(reads.heard.join('\n')).not.toContain('renewed-password')
  })
})

describe('the chat on the website', () => {
  const chat = (email: string) => { takeWidget({ id: crypto.randomUUID(), name: 'Vera Lind', phone: '', email, message: 'What does it cost?', page: 'https://shop.test/', own: false, timezone: '', agreed: null }, Date.now()); return findByAddress({ email })!.id }
  it('is no email to the first mailbox', async () => {
    expect((await req('PATCH', `/mailboxes/${homeId}`, { main: true })).body).toMatchObject({ main: true })
    const vera = chat('vera@client.test')
    expect(countConversations().mail).toBe(false)
    expect(speakerFor({ contactId: vera, channel: 'email' })).toMatchObject({ mailboxId: homeId })
    expect(senderFor(vera)).toEqual({ id: homeId })
    expect(listConversations({ mailbox: 'main', view: 'all' }).map(c => c.contactId)).not.toContain(vera)
    await req('PATCH', '/mailboxes/main', { paused: true })
    expect(switchedOff(vera)).toBeNull()
    await req('PATCH', '/mailboxes/main', { paused: false })
  })
  it('changes nothing about the mailbox somebody knows', async () => {
    const { id: lena, email } = person()
    expect(await write(lena, { mailboxId: id })).toMatchObject({ status: 'sent', mailboxId: id })
    expect(chat(email!)).toBe(lena)
    expect(speakerFor({ contactId: lena, channel: 'email' })).toMatchObject({ mailboxId: id })
    expect(senderFor(lena)).toEqual({ id })
    expect(listConversations({ mailbox: id, view: 'all' }).map(c => c.contactId)).toContain(lena)
  })
})

describe('a mailbox at a mail server, online', () => {
  it('is named before the move to Vercel when it goes through a program on this computer', async () => {
    const { config } = await box(), said = () => notes('vercel').find(n => n.key === 'mail')?.text, at = (smtpHost: string, imapHost: string) => db.update(mailboxes).set({ config: { smtp: { ...config!.smtp!, host: smtpHost }, imap: { ...config!.imap!, host: imapHost } } }).where(eq(mailboxes.id, id)).run()
    expect(said()).toMatch(/^Online, nothing goes out from sam@firm\.test and nothing comes in\. .*Proton Mail Bridge/)
    at('smtp.example.com', 'localhost')
    expect(said()).toContain(FIRM)
    at('smtp.example.com', 'imap.example.com')
    expect(said()).toBeUndefined()
    at(config!.smtp!.host, config!.imap!.host)
  })
  it('counts as not connected at Cloudflare: its people wait, and nothing turns into practice', async () => {
    const lena = person(), w = { settings: { email: { mailboxes: [id] } }, id: 'w', practice: false } as never, asked = () => db.select().from(notifications).all().filter(x => x.title.includes('needs its login again')).length, before = asked()
    await write(lena.id, { mailboxId: id })
    expect(boxFor(w, lena.id, false)).toEqual({ id })
    setSetting('practice_mode', true)
    online.atCloudflare = true
    try {
      startMailboxes()
      stopAll()
      await req('POST', `/mailboxes/${id}/check`)
      expect(await box()).toMatchObject({ connected: false, fix: null, problem: expect.stringMatching(/^Cloudflare opens no connection to a mail server/) })
      expect(asked()).toBe(before)
      expect(accountFor(FIRM)).toBeNull()
      expect(boxFor(w, lena.id, false)).toEqual({ wait: `${FIRM}, which is not connected any more` })
      expect(speakerFor({ contactId: lena.id, channel: 'email' })).toMatchObject({ mailboxId: homeId })
      for (const account of accountIds()) await req('DELETE', `/mailboxes/${account}`)
      expect(getSetting('practice_mode')).toBe(false)
      await expect(write(lena.id)).rejects.toMatchObject({ code: 'not_connected' })
    } finally { online.atCloudflare = false }
    expect(await box()).toMatchObject({ connected: true, problem: null, main: true })
  })
})

it('tells a key of Resend from a field whose name begins the same way', () => {
  const shared = (value: unknown) => shareSetting({ key: 'contact_columns', value, secret: false }), quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(shared(['custom.re_engagement_campaign_date'])).toMatchObject({ value: ['custom.re_engagement_campaign_date'] })
  expect(shared([`re_${'a1B2c3D4'}_${'x7'.repeat(12)}`])).toBeNull()
  quiet.mockRestore()
})
