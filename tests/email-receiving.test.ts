import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../server/app.ts'
import { db, messages, notifications } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled, NO_START, onEvent, runAs, type CrmEvent } from '../server/lib/bus.ts'
import { removeSetting, setAccount, setSetting } from '../server/lib/settings.ts'
import { jobsGoing, stopAll } from '../server/lib/ticker.ts'
import { inAccount, pointAtFakeGoogle } from '../server/providers/google-auth.ts'
import { checkGoogle, startGoogle } from '../server/providers/google-sync.ts'
import { mailboxState, noteTrouble, patchMailbox } from '../server/providers/mailbox-keys.ts'
import { resendUrls } from '../server/providers/resend.ts'
import { folderName } from '../server/providers/smtp-imap-transport.ts'
import { readMailbox, startImap } from '../server/providers/smtp-imap.ts'
import { createContact, findByAddress, findContact } from '../server/services/contacts.ts'
import { ensureConversation, getConversation, listMessages } from '../server/services/conversations.ts'
import { dns, listMailboxes, startMailboxes } from '../server/services/mailboxes.ts'
import { sendMessage } from '../server/services/messages.ts'
import { neverEmail } from '../server/services/never-email.ts'
import { onAnswer } from '../server/workflows/answers.ts'
import { FakeGoogle } from './google-fake.ts'
import { emailText, FakeMailServer } from './mail-fake.ts'

const DAY = 86_400_000, AT = 'https://crm.example.com', SIGNING = `whsec_${Buffer.from('example-signing-secret-32-bytes!').toString('base64')}`
const server = new FakeMailServer(), fake = await new FakeGoogle().start(), realFetch = globalThis.fetch
const events: CrmEvent[] = []
let n = 0
const person = (email = `lead${++n}@client.test`) => createContact({ name: `Lead ${n}`, email, type: 'cold' })
const bodies = (contactId: string) => listMessages({ contactId, limit: 200 }).filter(m => m.direction === 'in').map(m => m.body)
const row = (id: string) => db.select().from(messages).where(eq(messages.id, id)).get()!
const box = (id: string) => listMailboxes().find(m => m.id === id)!
const unread = (contactId: string) => getConversation(ensureConversation(contactId).id).unread
const notes = (title: string) => db.select().from(notifications).all().filter(x => x.title === title).length
const write = (contactId: string, mailboxId: string, extra: object = {}) => sendMessage({ contactId, channel: 'email', mailboxId, subject: 'Hello', body: 'Hello there', ...extra })
const campaign = (contactId: string, mailboxId: string) => runAs({ actor: 'campaign', depth: 0 }, () => write(contactId, mailboxId, { origin: { workflowId: 'wf-test', stepId: 'step-1', variantId: 'var-1', paced: true } }))
const req = async (method: string, path: string, body?: unknown) => { const res = await app.request(`http://localhost:4747/api${path}`, { method, headers: { host: 'localhost:4747', 'x-crm': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, { door: 'home' }); return { status: res.status, body: await res.json() as any } }

let resend: (path: string) => unknown = () => ({}), download: () => Response = () => new Response('', { status: 404 })

beforeAll(async () => {
  seed()
  setAccount({ timezone: 'America/Los_Angeles', ownerName: 'Robin Test', ownerEmail: 'robin@example.com' })
  pointAtFakeGoogle(fake.url, { retryMs: 2, requestMs: 3000, sendMs: 3000, lookupMs: 2, paceMs: 0 })
  onEvent(e => { events.push(e) }); onEvent(onAnswer)
  startGoogle(); stopAll()
  dns.txt = async () => []; dns.mx = async () => []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    return url.startsWith(resendUrls.api) ? Response.json(resend(url.slice(resendUrls.api.length))) : url.startsWith('https://files.example.com/') ? download() : realFetch(input, init)
  })
  await server.start()
})
afterAll(async () => { vi.unstubAllGlobals(); fake.stop(); await server.stop() })
beforeEach(async () => { await eventsSettled(); events.length = 0; server.imapSays = null })

describe('a mailbox at a mail server', () => {
  let id = ''
  const smtp = () => ({ host: '127.0.0.1', port: server.ports.smtp, secure: false, user: server.user }), imap = () => ({ ...smtp(), port: server.ports.imap, mailbox: 'INBOX' })
  const connect = async () => {
    if (id) await req('DELETE', `/mailboxes/${id}`)
    server.inbox = []
    const res = await req('POST', '/mailboxes/connect', { provider: 'smtp', email: server.user, name: 'Sam Kim', smtp: smtp(), smtpPass: server.password, imap: imap(), imapPass: server.password })
    expect(res.status).toBe(200)
    id = res.body.id
    await read()
  }
  const read = async () => { await readMailbox(id); await eventsSettled() }
  const arrive = (from: string, body: string, { daysAgo = 0, headers = {} as Record<string, string> } = {}) => { server.arrive(emailText({ from, body, headers })); server.inbox.at(-1)!.at = new Date(Date.now() - daysAgo * DAY) }
  const countAnew = () => { server.uidValidity++; server.nextUid = 1; for (const m of server.inbox) m.uid = server.nextUid++ }
  const ran = async (start: () => void) => { start(); stopAll(); await vi.waitFor(() => expect(jobsGoing()).toBe(0), 10_000); await eventsSettled() }
  const logins = () => server.heard.filter(c => /^(LOGIN|AUTH) /.test(c)).length

  describe('whose server gives every email a new number', () => {
    it('reads on when no email came in that week', async () => {
      server.nextUid = 5001
      await connect()
      countAnew()
      await read()
      expect(mailboxState(id)).toMatchObject({ uidValidity: server.uidValidity, lastUid: 0 })
      const stops = person(), out = await campaign(stops.id, id)
      arrive(stops.email!, 'Please stop', { headers: { 'In-Reply-To': out.rfcMessageId! } })
      await read()
      expect(bodies(stops.id)).toEqual(['Please stop'])
      expect(findContact(stops.id)!.dnd.email).toBe(true)
      expect(mailboxState(id).lastUid).toBe(1)
    })
    it('skips nothing and stores nothing twice, also when the connection breaks in the middle', async () => {
      const maya = person(), all = ['With a Message-ID', 'Without one']
      arrive(maya.email!, all[0])
      arrive(maya.email!, all[1])
      const plain = server.inbox.at(-1)!
      plain.raw = plain.raw.replace(/^Message-ID: .*\r\n/m, '')
      await read()
      expect(bodies(maya.id).sort()).toEqual(all)
      patchMailbox(id, { readAt: Date.now() - 12 * DAY })
      for (let i = 1; i <= 60; i++) { all.push(`Number ${i}`); arrive(maya.email!, `Number ${i}`, { daysAgo: i < 4 ? 10 : 1 }) }
      countAnew()
      let broken = false
      server.imapSays = c => (!broken && c.startsWith('UID FETCH 30 ') ? (broken = true, 'HANG UP') : undefined)
      await expect(readMailbox(id)).rejects.toThrow('Could not reach')
      patchMailbox(id, { aside: Object.fromEntries(Object.entries(mailboxState(id).aside!).map(([uid, a]) => [uid, { ...a, next: 0 }])) })
      await read()
      expect(bodies(maya.id).sort()).toEqual(all.toSorted())
      countAnew()
      await read()
      expect(bodies(maya.id)).toHaveLength(all.length)
      expect(mailboxState(id)).toMatchObject({ uidValidity: server.uidValidity, lastUid: server.nextUid - 1, aside: {} })
    })
    it('leaves out old email that the move dated to today', async () => {
      const old = person(), headers = { Date: new Date(Date.now() - 300 * DAY).toUTCString() }
      arrive(old.email!, 'Just now')
      arrive(old.email!, 'From last year', { headers })
      countAnew()
      await read()
      await read()
      expect(bodies(old.id)).toEqual(['Just now'])
    })
    it('still brings in what strangers wrote, once everybody may come in', async () => {
      server.nextUid = 5001
      await connect()
      arrive('Kai Berg <kai@stranger.test>', 'How much is it?', { daysAgo: 2 })
      await read()
      countAnew()
      await read()
      expect(findByAddress({ email: 'kai@stranger.test' })).toBeNull()
      await req('PATCH', `/mailboxes/${id}`, { newContactsFromMail: true })
      await read()
      const kai = findByAddress({ email: 'kai@stranger.test' })!
      expect([bodies(kai.id), unread(kai.id)]).toEqual([['How much is it?'], 0])
      arrive('Kai Berg <kai@stranger.test>', 'Are you there?')
      await read()
      expect([bodies(kai.id).at(-1), unread(kai.id)]).toEqual(['Are you there?', 1])
    })
  })

  it('reads what came in just before its login changed, and knows its place in another folder', async () => {
    await connect()
    const maya = person()
    arrive(maya.email!, 'Please stop')
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { imap: { ...imap(), host: 'localhost' }, smtpPass: server.password })).status).toBe(200)
    await read()
    await read()
    expect(bodies(maya.id)).toEqual(['Please stop'])
    patchMailbox(id, { asksFrom: 48_213 })
    server.folder = 'Sales'
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { imap: { ...imap(), mailbox: 'Sales' }, smtpPass: server.password })).status).toBe(200)
    expect(mailboxState(id)).toMatchObject({ lastUid: server.nextUid - 1, asksFrom: server.nextUid - 1 })
    await read()
    server.folder = 'INBOX'
  })

  it('brings in quietly what strangers wrote before somebody said "Everybody", and nothing else', async () => {
    await connect()
    const known = person()
    arrive('Nora Neu <nora@stranger.test>', 'The first one', { daysAgo: 20 })
    arrive('Nora Neu <nora@stranger.test>', 'The second one', { daysAgo: 10 })
    await read()
    expect(findByAddress({ email: 'nora@stranger.test' })).toBeNull()
    arrive(known.email!, 'Just before the answer')
    server.inbox.at(-1)!.at = new Date(Date.now() - 60_000)
    expect((await req('PATCH', `/mailboxes/${id}`, { newContactsFromMail: true })).body).toMatchObject({ newContactsFromMail: true, asksWhose: false })
    arrive('Omar Reyes <omar@stranger.test>', 'After the answer')
    await read()
    const nora = findByAddress({ email: 'nora@stranger.test' })!, omar = findByAddress({ email: 'omar@stranger.test' })!
    expect(bodies(nora.id)).toEqual(['The first one', 'The second one'])
    expect([nora, known, omar].map(c => unread(c.id))).toEqual([0, 1, 1])
    const starts = (type: string, contactId: string) => events.filter(e => e.type === type && e.contactId === contactId && e.depth < NO_START).length
    expect([nora, omar].map(c => [starts('contact.created', c.id), starts('message.received', c.id)])).toEqual([[0, 0], [1, 1]])
  })

  it('goes on by itself after a fault of the server or a folder that was away', async () => {
    const maya = person()
    server.imapSays = c => (c.startsWith('EXAMINE') ? 'NO [SERVERBUG] Internal error occurred. Refer to server log for more information.' : undefined)
    await ran(startImap)
    expect(box(id)).toMatchObject({ fix: null, problem: expect.stringContaining('busy right now') })
    server.imapSays = c => (c.startsWith('EXAMINE') ? 'NO [NONEXISTENT] No such folder' : undefined)
    await ran(startImap)
    expect(box(id)).toMatchObject({ fix: 'credentials', problem: expect.stringContaining('no folder called') })
    server.imapSays = null
    arrive(maya.email!, 'Is it back?')
    await ran(startImap)
    expect(bodies(maya.id)).toEqual(['Is it back?'])
    expect(box(id).problem).toBeNull()
  })
  it('sends again once a certificate that ran out was renewed', async () => {
    noteTrouble(id, 'out', { message: '127.0.0.1 offers no safe connection, so your password was not sent. Check the server and the port.', fix: 'credentials', passes: false })
    await ran(startMailboxes)
    expect(box(id)).toMatchObject({ problem: null, fix: null })
  })
  it('does not try a login again that was refused, whether sending or reading heard it first', async () => {
    const { password } = server
    server.password = 'another-app-password'
    expect((await write(person().id, id)).status).toBe('failed')
    const before = logins()
    for (let i = 0; i < 3; i++) await ran(startImap)
    await ran(startMailboxes)
    expect(logins()).toBe(before + 1)
    expect(box(id)).toMatchObject({ fix: 'credentials', problem: expect.stringContaining('did not accept the username or password') })
    server.password = password
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { smtpPass: password })).status).toBe(200)
    await read()
    const after = logins()
    await ran(startImap)
    expect(logins()).toBe(after + 1)
    expect(box(id).problem).toBeNull()
  })

  it('asks for a folder by the name that mail servers know', async () => {
    expect(['INBOX', 'Sales & Support', 'B\u00fcro', '~peter/mail/\u53f0\u5317/\u65e5\u672c\u8a9e', '\ud83d\udcec Post'].map(folderName)).toEqual(['INBOX', 'Sales &- Support', 'B&APw-ro', '~peter/mail/&U,BTFw-/&ZeVnLIqe-', '&2D3c7A- Post'])
    server.folder = 'B&APw-ro &- Sales'
    try { expect(await req('PATCH', `/mailboxes/${id}/credentials`, { imap: { ...imap(), mailbox: 'B\u00fcro & Sales' }, smtpPass: server.password })).toMatchObject({ status: 200, body: { problem: null } }); await read() } finally { server.folder = 'INBOX' }
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { imap: imap(), smtpPass: server.password })).status).toBe(200)
    await read()
  })

  it('understands a bounce in one plain text, as qmail sends it', async () => {
    const qmail = (failed: string, messageId: string) => ['From: MAILER-DAEMON@mail.example.com', `To: ${server.user}`, 'Subject: failure notice', '', 'Hi. This is the qmail-send program at mail.example.com.', "I'm afraid I wasn't able to deliver your message to the following addresses.", "This is a permanent error; I've given up. Sorry it didn't work out.", '',
      `<${failed}>:`, 'mx.client.test does not like recipient.', 'Remote host said: 550 5.1.1 User unknown', 'Giving up on mx.client.test.', '', '--- Below this line is a copy of the message.', '', `Return-Path: <${server.user}>`, `Message-ID: ${messageId}`, 'Subject: Hello', '', 'Hello there'].join('\n')
    const gone = person(), out = await campaign(gone.id, id), maya = person(), copied = await write(maya.id, id, { cc: 'typo@client.test' })
    server.arrive(qmail(gone.email!, out.rfcMessageId!))
    server.arrive(qmail('typo@client.test', copied.rfcMessageId!))
    await read()
    expect(row(out.id)).toMatchObject({ status: 'failed', error: 'This email bounced. That email address does not exist.' })
    expect(neverEmail(gone.id, gone.email!)).toBe('bounced')
    expect(row(copied.id).status).toBe('sent')
    expect(neverEmail(maya.id, maya.email!)).toBeFalsy()
    expect(notes('Your email to typo@client.test bounced')).toBe(1)
  })

  it('knows who wrote when a group address of the business passed it on', async () => {
    const maya = person()
    arrive('"Maya Chen via Info" <info@mail.example.com>', 'To the whole team', { headers: { 'List-Id': 'Info <info.mail.example.com>', 'X-Original-From': `Maya Chen <${maya.email}>` } })
    await read()
    expect(bodies(maya.id)).toEqual(['To the whole team'])
    expect(findByAddress({ email: 'info@mail.example.com' })).toBeNull()
  })

  it('keeps one email that reached a mailbox at Google too, whatever happens to it there', async () => {
    const ann = fake.add('ann@work-one.test'), check = async () => { await inAccount(google, checkGoogle); await eventsSettled() }
    await fake.setUp(app)
    await fake.signIn(app, {}, ann)
    const google = listMailboxes().find(m => m.email === ann.email)!.id
    await check()
    const maya = person(), out = await write(maya.id, google)
    const raw = emailText({ from: maya.email!, to: ann.email, body: 'To both of you', headers: { 'In-Reply-To': out.rfcMessageId!, Cc: server.user } })
    server.arrive(raw)
    await read()
    const mine = () => listMessages({ contactId: maya.id, limit: 200 }).filter(m => m.direction === 'in')
    expect(mine()).toMatchObject([{ provider: 'imap', mailboxId: id }])
    const mail = ann.deliver(raw, { threadId: out.threadId! })
    await check()
    expect(mine()).toMatchObject([{ provider: 'gmail', mailboxId: google }])
    ann.relabel(mail.id, ['TRASH'], ['INBOX'])
    await check()
    ann.relabel(mail.id, ['INBOX'], ['TRASH'])
    await check()
    await read()
    expect(mine()).toHaveLength(1)
    expect(events.filter(e => e.type === 'message.received' && e.contactId === maya.id)).toHaveLength(1)
  })
})

describe('a mailbox at Resend', () => {
  let id = ''
  const DOMAINS = { data: [{ id: 'd1', name: 'sales.example.com', status: 'verified' }] }
  const hook = async (type: string, data: object) => {
    const body = JSON.stringify({ type, created_at: new Date().toISOString(), data }), at = String(Math.floor(Date.now() / 1000)), signature = createHmac('sha256', Buffer.from(SIGNING.slice(6), 'base64')).update(`msg_1.${at}.${body}`).digest('base64')
    setSetting('team_address', AT)
    try {
      const res = await app.request(`${AT}/api/in/email/${id}`, { method: 'POST', headers: { host: 'crm.example.com', 'content-type': 'application/json', 'svix-id': 'msg_1', 'svix-timestamp': at, 'svix-signature': `v1,${signature}` }, body }, { door: 'team' })
      await eventsSettled()
      return { status: res.status, said: (await res.json() as { status?: string }).status }
    } finally { removeSetting('team_address') }
  }

  it('gets an email again whose files could not be fetched', async () => {
    resend = () => DOMAINS
    const res = await req('POST', '/mailboxes/connect', { provider: 'resend', email: 'alex@sales.example.com', apiKey: 're_example_key_1234567890', webhookSecret: SIGNING })
    expect(res).toMatchObject({ status: 200, body: { readsMail: true } })
    id = res.body.id
    const maya = person(), data = { email_id: 'in-1', from: maya.email, to: ['alex@sales.example.com'], subject: 'The contract' }
    resend = path => (path.startsWith('/emails/receiving/') ? { ...data, text: 'Signed', attachments: [{ id: 'a1', filename: 'contract.csv' }], raw: { download_url: 'https://files.example.com/in-1' } } : DOMAINS)
    for (const broken of [() => new Response('', { status: 503 }), () => { throw new Error('No connection') }]) {
      download = broken
      expect((await hook('email.received', data)).status).toBe(502)
    }
    expect(bodies(maya.id)).toEqual([])
    download = () => new Response(emailText({ from: maya.email!, to: 'alex@sales.example.com', subject: 'The contract', body: ['--b', '', 'Signed', '--b', 'Content-Type: text/csv; name=contract.csv', 'Content-Disposition: attachment', '', 'a,b', '--b--'].join('\r\n'), headers: { 'Content-Type': 'multipart/mixed; boundary=b' } }))
    expect(await hook('email.received', data)).toEqual({ status: 200, said: 'stored' })
    expect(listMessages({ contactId: maya.id, limit: 200 })).toMatchObject([{ body: 'Signed', files: [{ name: 'contract.csv' }] }])
  })
  it('tells a wrong address in copy from the one it was written to', async () => {
    resend = path => (path === '/emails' ? { id: `re_${++n}` } : DOMAINS)
    const maya = person(), out = await write(maya.id, id, { cc: 'typo@client.test' }), bounce = { type: 'Permanent', message: '550 5.1.1 User unknown' }
    expect(await hook('email.bounced', { email_id: out.providerId, to: ['typo@client.test'], bounce })).toEqual({ status: 200, said: 'noted' })
    expect(row(out.id).status).toBe('sent')
    expect(findContact(maya.id)!.emailStatus).not.toBe('invalid')
    expect(neverEmail(maya.id, maya.email!)).toBeFalsy()
    expect(notes('Your email to typo@client.test bounced')).toBeGreaterThan(0)
    await hook('email.bounced', { email_id: out.providerId, to: ['typo@client.test', maya.email], bounce })
    expect(row(out.id)).toMatchObject({ status: 'failed', error: 'This email bounced. That email address does not exist.' })
    expect(neverEmail(maya.id, maya.email!)).toBe('bounced')
  })
})
