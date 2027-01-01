import { createHmac } from 'node:crypto'
import dnsModule from 'node:dns'
import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionCard } from '../shared/connections.ts'
import { app } from '../server/app.ts'
import { db, emailSends, mailboxes, messages, notifications, settings } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled, onEvent, runAs } from '../server/lib/bus.ts'
import { removeSetting, setAccount, setSetting } from '../server/lib/settings.ts'
import { stopAll } from '../server/lib/ticker.ts'
import { header, people, pieces } from '../server/providers/mail-kind.ts'
import { mailboxState, noteTrouble, patchMailbox, saveKeys } from '../server/providers/mailbox-keys.ts'
import { parseMime, type MimePart } from '../server/providers/mime.ts'
import { resendUrls } from '../server/providers/resend.ts'
import { readMailbox } from '../server/providers/smtp-imap.ts'
import { createContact, findByAddress, findContact } from '../server/services/contacts.ts'
import { listMessages } from '../server/services/conversations.ts'
import { dns, listMailboxes } from '../server/services/mailboxes.ts'
import { retryMessage, sendMessage } from '../server/services/messages.ts'
import { needsForAi } from '../server/services/needs.ts'
import { neverEmail } from '../server/services/never-email.ts'
import { onAnswer } from '../server/workflows/answers.ts'
import { emailWorker } from '../web/src/features/mailboxes/email-worker.ts'
import { bounceText, emailText, FakeMailServer } from './mail-fake.ts'

const KEY = 're_example_key_1234567890', NEW_KEY = 're_example_key_0987654321', SIGNING = `whsec_${Buffer.from('example-signing-secret-32-bytes!').toString('base64')}`, AT = 'https://crm.example.com'
const server = new FakeMailServer()
let n = 0
const person = (email = `lead${++n}@client.test`) => createContact({ name: `Lead ${n}`, email, type: 'cold' })
const mailOf = (contactId: string) => listMessages({ contactId, limit: 200 })
const row = (id: string) => db.select().from(messages).where(eq(messages.id, id)).get()!
const sendOf = (id: string) => db.select().from(emailSends).where(eq(emailSends.messageId, id)).get()!
const box = (id: string) => listMailboxes().find(m => m.id === id)!
const write = (contactId: string, mailboxId: string, extra: object = {}) => sendMessage({ contactId, channel: 'email', mailboxId, subject: 'Hello', body: 'Hello there', ...extra })
const campaign = (contactId: string, mailboxId: string, extra: object = {}) => runAs({ actor: 'campaign', depth: 0 }, () => write(contactId, mailboxId, { origin: { workflowId: 'wf-test', stepId: 'step-1', variantId: 'var-1', paced: true }, ...extra }))
const req = async (method: string, path: string, body?: unknown) => { const res = await app.request(`http://localhost:4747/api${path}`, { method, headers: { host: 'localhost:4747', 'x-crm': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, { door: 'home' }), text = await res.text(); return { status: res.status, text, body: JSON.parse(text) } }
const card = async (key: 'resend' | 'smtp') => ((await req('GET', '/connections/cards')).body as ConnectionCard[]).find(c => c.key === key)!

const online = async <T>(job: () => T | Promise<T>) => { setSetting('team_address', AT); try { return await job() } finally { removeSetting('team_address') } }

type Answer = [status: number, body: unknown]
let resend: (path: string, body: any, headers: Headers) => Answer = () => [404, {}]
const DOMAINS = { data: [{ id: 'd1', name: 'sales.example.com', status: 'verified' }] }
const said: string[] = []

beforeAll(async () => {
  seed()
  setAccount({ timezone: 'America/Los_Angeles', ownerName: 'Robin Test', ownerEmail: 'robin@example.com' })
  onEvent(onAnswer)
  stopAll()
  dns.txt = async name => ({ 'send.sales.example.com': ['v=spf1 include:amazonses.com ~all'], 'resend._domainkey.sales.example.com': ['p=MIGf'], '_dmarc.sales.example.com': ['v=DMARC1; p=none'], 'mail.example.com': ['v=spf1 mx ~all'] })[name] ?? []
  dns.mx = async () => [{ exchange: 'mx.example.com', priority: 10 }]
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (!url.startsWith(resendUrls.api)) throw new Error(`No test may reach ${url}`)
    const [status, body] = resend(url.slice(resendUrls.api.length), init?.body && JSON.parse(String(init.body)), new Headers(init?.headers))
    return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status, headers: { 'retry-after': '0' } })
  })
  for (const way of ['log', 'warn', 'error'] as const) vi.spyOn(console, way).mockImplementation((...all) => { said.push(all.map(a => (a instanceof Error ? a.stack : JSON.stringify(a))).join(' ')) })
  await server.start()
})
afterAll(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await server.stop() })
beforeEach(async () => { await eventsSettled(); Object.assign(server, { smtpSays: null, imapSays: null, between: null, echo: false, startTls: true }) })

describe('reading a raw email', () => {
  const texts = (p: MimePart) => (pieces(p) as MimePart[]).map(x => [x.mimeType, x.filename, x.bytes.toString()])
  it('takes names, parts, files and other alphabets the way they were meant', () => {
    const email = parseMime(Buffer.from([
      'From: =?UTF-8?B?TWF5YSBDaGVu?= <maya@client.test>', 'To: "Kim, Sam" <sam@mail.example.com>', 'Subject: =?iso-8859-1?Q?Caf=E9?=', '\tand more', 'Content-Type: multipart/mixed; boundary="a.b+c"', '', 'Not shown', '--a.b+c',
      'Content-Type: multipart/alternative; boundary=inner', '', '--inner', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', 'Caf=C3=A9 is =', 'open', '--inner', 'Content-Type: text/html', 'Content-Transfer-Encoding: base64', '', Buffer.from('<p>Hi</p>').toString('base64'), '--inner--', '--a.b+c',
      "Content-Type: application/pdf; name*=UTF-8''Pr%C3%A4sentation.pdf", 'Content-Disposition: attachment', 'Content-Transfer-Encoding: base64', '', Buffer.from('PDF').toString('base64'), '--a.b+c--', 'After the end'].join('\r\n')))
    expect(people(email, 'From')).toEqual([{ name: 'Maya Chen', address: 'maya@client.test' }])
    expect(people(email, 'To')).toEqual([{ name: 'Kim, Sam', address: 'sam@mail.example.com' }])
    expect(header(email, 'Subject')).toBe('Café and more')
    expect(texts(email)).toEqual([['text/plain', undefined, 'Café is open'], ['text/html', undefined, '<p>Hi</p>'], ['application/pdf', 'Präsentation.pdf', 'PDF']])
  })
  it('reads what an email says when a list wrote below it, and one that is not encoded although it says so', () => {
    const base64 = (body: string) => texts(parseMime(`Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`))[0][2]!, below = '\r\n______________\r\nTeam mailing list\r\nhttps://lists.example.com/team\r\n'
    for (const said of ['Please stop', 'Please stop.', 'Caf\u00e9 is open']) expect(base64(Buffer.from(said).toString('base64') + below).split('\r\n')).toEqual([said, ...below.trim().split('\r\n'), ''])
    expect(base64('Please stop\r\n').trim()).toBe('Please stop')
    const long = 'One line after the other. '.repeat(20), folded = Buffer.from(long).toString('base64').replace(/.{76}/g, '$&\r\n')
    for (const body of [folded, `${folded}\r\n`, folded.replace(/\r\n/g, ' \r\n'), folded.replace(/\r\n/g, '\n'), `\r\n${folded}\r\n\r\n`]) expect(base64(body)).toBe(long)
  })
  it('finds the parts when the line that parts them is not the one it names', () => {
    const body = ['--right', 'Content-Type: text/plain', '', 'Please stop', '--right', 'Content-Type: text/html', '', '<p>Please stop</p>', '--right--', ''].join('\r\n')
    for (const type of ['multipart/alternative', 'multipart/alternative; boundary="wrong"', 'multipart/alternative; boundary=right']) expect(texts(parseMime(`Content-Type: ${type}\r\n\r\n${body}`))).toEqual([['text/plain', undefined, 'Please stop'], ['text/html', undefined, '<p>Please stop</p>']])
    expect(texts(parseMime('Content-Type: multipart/mixed; boundary=x\r\n\r\nSee you\r\n--Maya\r\nPhone'))).toEqual([['text/plain', undefined, 'See you\r\n--Maya\r\nPhone']])
  })
  it('survives what is cut off or not an email at all', () => {
    expect(texts(parseMime(Buffer.from('')))).toEqual([['text/plain', undefined, '']])
    expect(texts(parseMime('Content-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n\r\nOnly half'))).toEqual([['text/plain', undefined, 'Only half']])
    expect(texts(parseMime('Content-Type: multipart/mixed; boundary=x\r\n\r\nno parts'))).toEqual([['text/plain', undefined, 'no parts']])
  })
})

describe('any mail server', () => {
  let id = ''
  const smtp = () => ({ host: '127.0.0.1', port: server.ports.smtp, secure: false, user: server.user }), imap = () => ({ ...smtp(), port: server.ports.imap, mailbox: 'INBOX' })
  const login = (more: object = {}) => ({ provider: 'smtp', email: server.user, name: 'Sam Kim', smtp: smtp(), smtpPass: server.password, imap: imap(), ...more })
  const read = async () => { await readMailbox(id); await eventsSettled() }

  it('says what is wrong with a login and saves nothing of it', async () => {
    const wrong = await req('POST', '/mailboxes/connect', login({ smtpPass: 'not-the-password' }))
    expect(wrong).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^Your mail server did not accept the username or password/) } })
    server.imapSays = c => (/^LOGIN/.test(c) ? 'NO [AUTHENTICATIONFAILED] No' : undefined)
    expect((await req('POST', '/mailboxes/connect', login())).body.error).toMatch(/^Sending works, but reading does not\. Your mail server did not accept/)
    server.imapSays = null
    expect((await req('POST', '/mailboxes/connect', login({ imap: { ...imap(), mailbox: 'Nowhere' } }))).body.error).toContain('no folder called "Nowhere"')
    expect((await req('POST', '/mailboxes/connect', login({ smtp: { ...smtp(), port: 1 } }))).body.error).toMatch(/Could not reach 127\.0\.0\.1 on port 1\. Is Proton Mail Bridge open/)
    expect((await req('POST', '/mailboxes/connect', login({ smtp: { ...smtp(), host: 'https://smtp.example.com' } }))).body.error).toContain('only the name of the server')
    expect(listMailboxes()).toEqual([])
  })
  it('never sends a password without encryption, except on this computer', async () => {
    const lookup = vi.spyOn(dnsModule, 'lookup').mockImplementation(((_: string, options: any, done: any) => (options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4))) as any)
    server.startTls = false
    server.heard = []
    const { verifyImap, verifySmtp } = await import('../server/providers/smtp-imap-transport.ts')
    await expect(verifyImap({ ...imap(), host: 'mail.example.com' }, server.password)).rejects.toMatchObject({ code: 'ETLS' })
    await expect(verifySmtp({ ...smtp(), host: '::ffff:127.0.0.1' }, server.password)).rejects.toMatchObject({ code: 'ETLS' })
    server.startTls = true
    await expect(verifyImap({ ...imap(), host: 'mail.example.com' }, server.password)).rejects.toThrow(/self.signed|certificate/i)
    await expect(verifySmtp({ ...smtp(), host: '::ffff:127.0.0.1' }, server.password)).rejects.toThrow(/self.signed|certificate/i)
    expect(server.heard.filter(c => /LOGIN|AUTH/i.test(c))).toEqual([])
    lookup.mockRestore()
  })
  it('connects, also with a certificate made on this computer, as Proton Mail Bridge has one', async () => {
    server.arrive(emailText({ from: 'old@client.test', body: 'From before' }))
    const res = await req('POST', '/mailboxes/connect', login())
    expect(res).toMatchObject({ status: 200, body: { provider: 'smtp', connected: true, problem: null, newContactsFromMail: false, asksWhose: true, readsMail: true, main: true } })
    id = res.body.id
    await read()
    expect(findByAddress({ email: 'old@client.test' })).toBeNull()
    expect(server.heard.some(c => c.startsWith('SELECT'))).toBe(false)
    expect(await card('smtp')).toMatchObject({ state: 'on', detail: server.user, problem: null })
    expect((await req('GET', '/setup')).body.connected).toMatchObject({ smtp: true, resend: false, google: false })
    expect((await req('GET', '/connections')).body.google).toMatchObject({ connected: true, email: server.user, calendar: false })
    expect(needsForAi()).toContain('- a mailbox: connected')
    expect(needsForAi()).not.toContain('- Google:')
    expect(needsForAi()).toContain('- Google Calendar: not connected')
  })
  it('sends one, and the reply stands in the same conversation', async () => {
    const maya = person('maya@client.test'), out = await write(maya.id, id, { cc: 'kim@client.test', bcc: 'hidden@client.test' })
    expect(out).toMatchObject({ status: 'sent', provider: 'smtp', fromAddress: server.user })
    const [mail] = server.sent.splice(0)
    expect(mail).toMatchObject({ from: server.user, to: ['maya@client.test', 'kim@client.test', 'hidden@client.test'] })
    expect(mail.raw).toContain('From: Sam Kim <sam@mail.example.com>')
    expect(mail.raw).toContain(`Message-ID: ${out.rfcMessageId}`)
    expect(mail.raw).not.toMatch(/hidden@client\.test|^bcc/im)
    server.arrive(emailText({ from: 'Maya <maya@client.test>', body: 'Tuesday works.\n\nOn Mon, Sam Kim wrote:\n> Hello there', headers: { 'In-Reply-To': out.rfcMessageId! } }))
    await read()
    expect(mailOf(maya.id).map(m => [m.direction, m.body, m.threadId])).toEqual([['out', 'Hello there', out.threadId], ['in', 'Tuesday works.', out.threadId]])
    const again = await write(maya.id, id, { subject: 'Re: Hello', threadId: out.threadId })
    expect(server.sent.pop()!.raw).toMatch(new RegExp(`In-Reply-To: ${mailOf(maya.id)[1].rfcMessageId}`))
    expect(again.threadId).toBe(out.threadId)
  })
  it('only brings in people who are here, until somebody chooses otherwise', async () => {
    server.arrive(emailText({ from: 'Nora Neu <nora@stranger.test>', subject: 'A question' }))
    await read()
    expect(findByAddress({ email: 'nora@stranger.test' })).toBeNull()
    expect((await req('PATCH', `/mailboxes/${id}`, { newContactsFromMail: true })).body).toMatchObject({ newContactsFromMail: true, asksWhose: false })
    await read()
    expect(findByAddress({ email: 'nora@stranger.test' })).toMatchObject({ name: 'Nora Neu' })
    expect(findByAddress({ email: 'old@client.test' })).toBeNull()
    server.arrive(emailText({ from: 'Omar Reyes <omar@stranger.test>', subject: 'A question', body: 'How much is it?' }))
    server.arrive(emailText({ from: 'News <newsletter@shop.test>', subject: 'Sale', headers: { 'List-Unsubscribe': '<https://shop.test>' } }))
    await read()
    expect(findByAddress({ email: 'omar@stranger.test' })).toMatchObject({ name: 'Omar Reyes', type: 'other' })
    expect(findByAddress({ email: 'newsletter@shop.test' })).toBeNull()
    await req('PATCH', `/mailboxes/${id}`, { newContactsFromMail: false })
  })
  it('notes a bounce, and a stop reply ends the emails', async () => {
    const gone = person('gone@client.test'), out = await campaign(gone.id, id)
    server.arrive(bounceText('gone@client.test', out.rfcMessageId!))
    const stops = person('stop@client.test'), wrote = await campaign(stops.id, id)
    expect(server.sent.at(-1)!.raw).toMatch(/^List-Unsubscribe:\s+<mailto:sam@mail\.example\.com\?subject=unsubscribe/m)
    server.arrive(emailText({ from: 'stop@client.test', body: 'Please stop', headers: { 'In-Reply-To': wrote.rfcMessageId! } }))
    await read()
    expect(row(out.id)).toMatchObject({ status: 'failed', error: 'This email bounced. That email address does not exist.' })
    expect(sendOf(out.id).bouncedAt).toBeGreaterThan(0)
    expect(neverEmail(gone.id, 'gone@client.test')).toBe('bounced')
    expect(sendOf(wrote.id).unsubscribedAt).toBeGreaterThan(0)
    expect(findContact(stops.id)!.dnd.email).toBe(true)
    await expect(write(stops.id, id, { origin: { workflowId: 'wf-test', stepId: 'step-2', variantId: 'v', paced: true } })).rejects.toThrow()
    server.sent = []
  })
  it('takes no email twice, and one it cannot read does not hold up the others', async () => {
    const maya = findByAddress({ email: 'maya@client.test' })!, before = mailOf(maya.id).length
    patchMailbox(id, { lastUid: undefined })
    server.uidValidity++
    server.arrive('\0\0\0')
    server.arrive(emailText({ from: 'maya@client.test', body: 'One more thing' }))
    await read()
    expect(mailOf(maya.id)).toHaveLength(before + 1)
    expect(mailOf(maya.id).filter(m => m.body === 'One more thing')).toHaveLength(1)
    expect(mailboxState(id)).toMatchObject({ uidValidity: server.uidValidity, lastUid: server.nextUid - 1, aside: {} })
  })
  describe('an email that makes trouble', () => {
    const FILE = ['--b', 'Content-Type: text/csv; name=plan.csv', 'Content-Disposition: attachment', '', 'a,b', '--b--'], mixed = { 'Content-Type': 'multipart/mixed; boundary=b' }, stop = ['--b', '', 'Please stop', ...FILE].join('\r\n')
    const wrote = async (email: string) => { const who = person(email); return { who, sent: await campaign(who.id, id) } }
    const next = () => server.nextUid, fetched = (uid: number) => server.heard.filter(c => c.startsWith(`UID FETCH ${uid} `)).length
    const refuse = (uid: number, how: string, start = false) => { server.imapSays = c => (c.startsWith(`UID FETCH ${uid} `) && (start || c.includes('BODY.PEEK[])')) ? how : undefined) }
    const later = () => patchMailbox(id, { aside: Object.fromEntries(Object.entries(mailboxState(id).aside!).map(([uid, a]) => [uid, { ...a, next: 0 }])) })
    const good = (body: string) => server.arrive(emailText({ from: 'maya@client.test', body })), got = (body: string) => mailOf(findByAddress({ email: 'maya@client.test' })!.id).find(m => m.body.startsWith(body)), has = (body: string) => got(body)?.body === body
    const notes = () => db.select().from(notifications).all().filter(x => x.title.includes('could not be read')), nothingLeft = () => { expect(mailboxState(id).aside).toEqual({}); expect(box(id).problem).toBeNull() }

    it('counts the stop in one that a list wrote below', async () => {
      const { who, sent } = await wrote('list@client.test')
      server.arrive(emailText({ from: 'list@client.test', body: `${Buffer.from('Please stop.').toString('base64')}\n\n______________\nTeam mailing list\nhttps://lists.example.com/team`, headers: { 'Content-Transfer-Encoding': 'base64', 'In-Reply-To': sent.rfcMessageId! } }))
      await read()
      expect(sendOf(sent.id).unsubscribedAt).toBeGreaterThan(0)
      expect(findContact(who.id)!.dnd.email).toBe(true)
    })
    it('takes the start of one that the server does not hand over whole, and goes on', async () => {
      const { who, sent } = await wrote('refused@client.test')
      refuse(next(), 'NO [SERVERBUG] Internal error')
      server.arrive(emailText({ from: 'refused@client.test', body: stop, headers: { ...mixed, 'In-Reply-To': sent.rfcMessageId! } }))
      good('After the refused one')
      await read()
      expect(mailOf(who.id).at(-1)).toMatchObject({ body: expect.stringMatching(/^Please stop\n\n\[The CRM could not read all of this email/), files: [] })
      expect(sendOf(sent.id).unsubscribedAt).toBeGreaterThan(0)
      expect(has('After the refused one')).toBe(true)
      nothingLeft()
    })
    it('goes on behind one that ends the connection every time, and still counts the stop in it', async () => {
      const { sent } = await wrote('cut@client.test'), bad = next()
      refuse(bad, 'HANG UP')
      server.arrive(emailText({ from: 'cut@client.test', body: stop, headers: { ...mixed, 'In-Reply-To': sent.rfcMessageId! } }))
      good('After the one that hangs up')
      await expect(readMailbox(id)).rejects.toThrow('Could not reach')
      later()
      await expect(readMailbox(id)).rejects.toThrow('Could not reach')
      expect(has('After the one that hangs up')).toBe(true)
      later()
      await read()
      expect(sendOf(sent.id).unsubscribedAt).toBeGreaterThan(0)
      nothingLeft()
    })
    it('says so when one cannot be read at all, and stops asking for it', async () => {
      const bad = next(), before = notes().length
      refuse(bad, 'NO [SERVERBUG] Internal error', true)
      server.arrive(emailText({ from: 'nobody@client.test' }))
      for (let i = 1; i <= 7; i++) {
        good(`Meanwhile ${i}`)
        await expect(readMailbox(id)).rejects.toThrow('An email could not be read yet')
        expect(has(`Meanwhile ${i}`)).toBe(true)
        expect(box(id)).toMatchObject({ fix: null, connected: true })
        const asked = fetched(bad)
        await read()
        expect(fetched(bad)).toBe(asked)
        later()
      }
      expect(notes()).toHaveLength(before)
      await read()
      expect(notes()).toHaveLength(before + 1)
      expect(notes().at(-1)!.title).toBe('An email to sam@mail.example.com could not be read')
      nothingLeft()
      const asked = fetched(bad)
      await read()
      expect(fetched(bad)).toBe(asked)
    })
    it('brings everything in whole once a server that had trouble works again', async () => {
      server.imapSays = c => (c.startsWith('UID FETCH') ? 'NO [SERVERBUG] Internal error' : undefined)
      for (const name of ['one', 'two']) server.arrive(emailText({ from: 'maya@client.test', subject: name, body: stop.replace('Please stop', name), headers: mixed }))
      for (let i = 0; i < 4; i++) { await readMailbox(id).catch(() => {}); later() }
      server.imapSays = null
      await read()
      for (const body of ['one', 'two']) expect(got(body)).toMatchObject({ body, files: [{ name: 'plan.csv' }] })
      nothingLeft()
    })
    it('keeps the words when the files of one cannot be saved', async () => {
      const { sent } = await wrote('full@client.test'), disk = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Object.assign(new Error('No space left on the disk'), { code: 'ENOSPC' }) })
      server.arrive(emailText({ from: 'full@client.test', body: stop, headers: { ...mixed, 'In-Reply-To': sent.rfcMessageId! } }))
      try { await read() } finally { disk.mockRestore() }
      expect(sendOf(sent.id).unsubscribedAt).toBeGreaterThan(0)
      nothingLeft()
    })
    it('takes only the start of one that is far too big', async () => {
      server.arrive(emailText({ from: 'maya@client.test', body: 'A whole film' }))
      server.inbox.at(-1)!.claims = 2_000_000_000
      await expect(readMailbox(id)).rejects.toThrow()
      later()
      await read()
      expect(got('A whole film')!.body).toMatch(/^A whole film\n\n\[The CRM could not read all/)
      nothingLeft()
    })
    it('waits for a slow one as long as something comes', async () => {
      const inTime = vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      server.between = async () => { await new Promise(resolve => setImmediate(resolve)); await sleep(20); inTime.advanceTimersByTime(20_000) }
      good('Slow but whole')
      try { await readMailbox(id) } finally { vi.useRealTimers() }
      await eventsSettled()
      expect(has('Slow but whole')).toBe(true)
    })
    it('finds the sender where a broken one still names them, and says so when nobody is named', async () => {
      const { sent } = await wrote('broken@client.test'), before = notes().length, headers = [`In-Reply-To: ${sent.rfcMessageId}`, 'Subject: Re: Hello', '', 'Please stop'].join('\r\n')
      server.arrive(`Return-Path: <broken@client.test>\r\nFrom: Undisclosed\r\n${headers}`)
      await read()
      expect(sendOf(sent.id).unsubscribedAt).toBeGreaterThan(0)
      expect(notes()).toHaveLength(before)
      const other = await wrote('bracket@client.test')
      server.arrive(`From: "Kim <bracket@client.test>\r\n${headers.replace(sent.rfcMessageId!, other.sent.rfcMessageId!)}`)
      await read()
      expect(sendOf(other.sent.id).unsubscribedAt).toBeGreaterThan(0)
      server.arrive('Subject: Who is this\r\n\r\nHello')
      await read()
      expect(notes()).toHaveLength(before + 1)
    })
    it('forgets where it was when the login changes while it reads', async () => {
      server.inbox = []
      server.between = async () => { server.between = null; server.uidValidity++; expect((await req('PATCH', `/mailboxes/${id}/credentials`, { imap: { ...imap(), host: 'localhost' }, smtpPass: server.password })).status).toBe(200) }
      good('In between')
      await read()
      await read()
      expect(has('In between')).toBe(true)
      expect(mailboxState(id)).toMatchObject({ uidValidity: server.uidValidity, lastUid: server.nextUid - 1, aside: {} })
      expect((await req('PATCH', `/mailboxes/${id}/credentials`, { imap: imap(), smtpPass: server.password })).status).toBe(200)
      await read()
    })
  })
  it('shows a login that stopped working in the bar, with the button that solves it', async () => {
    server.password = 'another-app-password'
    server.echo = true
    await expect(readMailbox(id)).rejects.toThrow('did not accept the username or password')
    expect(box(id)).toMatchObject({ connected: true, fix: 'credentials' })
    expect((await card('smtp')).problem).toMatchObject({ text: expect.stringMatching(/^sam@mail\.example\.com does not work right now\. Your mail server did not accept/), fix: { label: 'Update the login', mailbox: id }, quiet: false })
    const maya = findByAddress({ email: 'maya@client.test' })!, out = await write(maya.id, id)
    expect(out).toMatchObject({ status: 'failed', error: expect.stringContaining('did not accept'), rfcMessageId: null })
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { smtp: { ...smtp(), host: 'localhost' } })).body.error).toContain('Type the password again')
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, {})).status).toBe(400)
    expect(await req('PATCH', `/mailboxes/${id}/credentials`, { smtpPass: server.password })).toMatchObject({ status: 200, body: { problem: null, fix: null } })
    expect((await card('smtp')).problem).toBeNull()
    expect((await retryMessage(out.id)).status).toBe('sent')
  })
  it('says nothing in the bar about what passes by itself, until it lasts', async () => {
    server.imapSays = c => (/^EXAMINE/.test(c) ? 'NO [UNAVAILABLE] Try again later' : undefined)
    await expect(readMailbox(id)).rejects.toThrow('is busy right now')
    expect((await card('smtp')).problem).toMatchObject({ quiet: true })
    patchMailbox(id, { trouble: { ...mailboxState(id).trouble!, since: Date.now() - 2 * 3_600_000 } })
    expect((await card('smtp')).problem).toMatchObject({ quiet: false, fix: { label: 'Check the connection', mailbox: id } })
    server.imapSays = null
    await read()
    expect((await card('smtp')).problem).toBeNull()
  })
  it('does not ask for another password when the check cannot reach the server', async () => {
    const asked = () => db.select().from(notifications).all().filter(x => x.title.includes('needs its login again')).length, before = asked(), { ports } = server
    await server.stop()
    await req('POST', `/mailboxes/${id}/check`)
    expect(box(id)).toMatchObject({ connected: true, fix: null, problem: expect.stringContaining('Could not reach') })
    expect(asked()).toBe(before)
    await server.start(ports)
    await req('POST', `/mailboxes/${id}/check`)
    expect(box(id).problem).toBeNull()
  })
  it('gives a saved password only to the server it was saved for, also when reading is added later', async () => {
    const change = (given: object) => req('PATCH', `/mailboxes/${id}/credentials`, given)
    expect(await change({ imap: null })).toMatchObject({ status: 200, body: { readsMail: false } })
    server.heard = []
    expect(await change({ imap: { ...imap(), host: 'localhost' } })).toMatchObject({ status: 400, body: { error: expect.stringContaining('Type the password again') } })
    expect(server.heard).toEqual([])
    expect(await change({})).toMatchObject({ status: 200, body: { readsMail: false } })
    expect(await change({ imap: imap(), smtpPass: server.password })).toMatchObject({ status: 200, body: { readsMail: true } })
    expect(await change({ imap: imap() })).toMatchObject({ status: 200, body: { readsMail: true } })
  })
  it('keeps what was changed while a login was tried', async () => {
    server.smtpSays = c => { if (/^EHLO/.test(c)) { server.smtpSays = null; void req('PATCH', `/mailboxes/${id}`, { syncMail: false }) } return undefined }
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { smtpPass: server.password })).status).toBe(200)
    expect(box(id)).toMatchObject({ syncMail: false, readsMail: true, config: { smtp: smtp(), imap: imap() } })
    await req('PATCH', `/mailboxes/${id}`, { syncMail: true })
  })
  it('tells apart what is about the address, the mailbox and the moment', async () => {
    const to = async (command: RegExp, answer: string) => { server.smtpSays = c => (command.test(c) ? answer : undefined); return (await write(person().id, id)).error }
    expect(await to(/^RCPT/, '550 5.1.1 No such user\r\n')).toContain('did not accept one of the email addresses')
    expect(await to(/^MAIL/, '421 4.7.0 Slow down\r\n')).toContain('too many emails')
    expect(await to(/^RCPT/, '450 4.2.0 Greylisted\r\n')).toContain('said no')
    expect(await to(/^END/, '554 5.7.1 Looks like spam\r\n')).toContain('Looks like spam')
    expect(box(id).problem).toBeNull()
  })
  it('never sends an email of an automation twice when nobody knows whether it went out', async () => {
    server.sent = []
    server.smtpSays = c => (c === 'END' ? 'HANG UP' : undefined)
    const out = await campaign(person().id, id)
    expect(out).toMatchObject({ status: 'failed', error: expect.stringContaining('may have arrived') })
    server.smtpSays = null
    expect(await runAs({ actor: 'campaign', depth: 0 }, () => retryMessage(out.id))).toMatchObject({ status: 'failed', error: expect.stringContaining('may have arrived') })
    expect(server.sent).toHaveLength(1)
    server.imapSays = c => (/^EXAMINE/.test(c) ? 'NO [UNAVAILABLE] Try again later' : undefined)
    await readMailbox(id).catch(() => {})
    server.imapSays = null
    expect((await write(person().id, id)).status).toBe('sent')
    expect(box(id).problem).toBeNull()
  })
  it('keeps passwords out of answers, the log and what goes to Supabase', async () => {
    const all = JSON.stringify([db.select().from(mailboxes).all(), db.select().from(settings).all(), (await req('GET', '/mailboxes')).text, (await req('GET', '/connections/cards')).text, (await req('GET', '/connections')).text, db.select().from(messages).all(), said])
    for (const password of ['example-app-password', 'another-app-password', 'not-the-password']) for (const form of [password, Buffer.from(password).toString('base64'), Buffer.from(`\0${server.user}\0${password}`).toString('base64')]) expect(all).not.toContain(form)
    expect(JSON.stringify(box(id).config)).not.toMatch(/pass/i)
  })
  it('forgets the login when it is disconnected, and can take its mail along', async () => {
    expect((await req('GET', `/mailboxes/${id}/mail`)).body.count).toBeGreaterThan(2)
    expect((await req('DELETE', `/mailboxes/${id}?deleteMail=true`)).status).toBe(200)
    expect(db.select().from(settings).all().filter(s => s.key.includes(id))).toEqual([])
    expect(db.select().from(messages).where(eq(messages.mailboxId, id)).all().every(m => m.source !== 'contact')).toBe(true)
    expect(await card('smtp')).toMatchObject({ state: 'off' })
  })
})

describe('Resend', () => {
  let id = ''
  const hook = async (body: string | object, headers: Record<string, string> = {}, to = id) => { const res = await online(() => app.request(`${AT}/api/in/email/${to}`, { method: 'POST', headers: { host: 'crm.example.com', 'content-type': typeof body === 'string' ? 'message/rfc822' : 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }, { door: 'team' })); return { status: res.status, text: await res.text() } }
  const signed = (body: object, at = Date.now(), secret = SIGNING) => { const ts = String(Math.floor(at / 1000)), key = Buffer.from(secret.slice(6), 'base64'); return hook(body, { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': `v1,${createHmac('sha256', key).update(`msg_1.${ts}.${JSON.stringify(body)}`).digest('base64')}` }) }
  const event = async (type: string, data: object) => { const res = await signed({ type, created_at: new Date().toISOString(), data }); await eventsSettled(); expect(res.status, res.text).toBe(200); return JSON.parse(res.text).status }
  const taking = () => { const sent: any[] = []; resend = (path, body, headers) => { if (path !== '/emails') return [200, DOMAINS]; sent.push({ ...body, key: headers.get('authorization'), once: headers.get('idempotency-key') }); return [200, { id: `re_${++n}` }] }; return sent }

  it('says what is wrong with a key', async () => {
    const connect = (apiKey = KEY) => req('POST', '/mailboxes/connect', { provider: 'resend', email: 'alex@sales.example.com', apiKey })
    expect((await connect('hello')).body.error).toContain('starts with re_')
    resend = () => [400, { name: 'validation_error', message: 'API key is invalid' }]
    expect(await connect()).toMatchObject({ status: 400, body: { error: expect.stringMatching(/did not accept this API key/) } })
    expect(listMailboxes()).toEqual([])
    resend = () => [401, { name: 'restricted_api_key', message: 'This API key is restricted to only send emails.' }]
    expect(await connect()).toMatchObject({ status: 200, body: { connected: true, readsMail: false, answersLost: true, webhookUrl: null } })
    id = listMailboxes()[0].id
    expect(await online(() => box(id).webhookUrl)).toBe(`${AT}/api/in/email/${id}`)
    expect((await req('PATCH', `/mailboxes/${id}/credentials`, { webhookSecret: SIGNING })).body.error).toContain('Full access')
    resend = () => [200, { data: [{ name: 'sales.example.com', status: 'pending' }] }]
    await req('POST', `/mailboxes/${id}/check`)
    expect((await card('resend')).problem).toMatchObject({ text: expect.stringContaining('not verified'), fix: { label: 'Open Resend', url: 'https://resend.com/domains' }, quiet: false })
    resend = () => [200, DOMAINS]
    expect(await req('PATCH', `/mailboxes/${id}/credentials`, { webhookSecret: SIGNING })).toMatchObject({ status: 200, body: { readsMail: true, problem: null, answersLost: false } })
  })
  it('sends with the thread in it, and once however often it is tried', async () => {
    const sent = taking(), maya = person('maya2@client.test'), first = await write(maya.id, id), next = await write(maya.id, id, { subject: 'Re: Hello', threadId: first.threadId, bcc: 'kim@client.test' })
    expect(sent[0]).toMatchObject({ from: '"Robin Test" <alex@sales.example.com>', to: ['maya2@client.test'], key: `Bearer ${KEY}`, once: first.rfcMessageId, headers: { 'X-CRM-ID': first.rfcMessageId, References: first.rfcMessageId } })
    expect(sent[1]).toMatchObject({ bcc: ['kim@client.test'], headers: { 'In-Reply-To': first.rfcMessageId, References: `${first.rfcMessageId} ${next.rfcMessageId}` } })
    expect(next.threadId).toBe(first.threadId)
  })
  it('waits a moment when it was too fast, and sends the same email then', async () => {
    const keys: (string | null)[] = [], maya = findByAddress({ email: 'maya2@client.test' })!
    resend = (path, _, headers) => { if (path !== '/emails') return [200, DOMAINS]; return keys.push(headers.get('idempotency-key')) < 3 ? [429, { name: 'rate_limit_exceeded', message: 'Too many requests.' }] : [200, { id: `re_${++n}` }] }
    const out = await write(maya.id, id)
    expect(out.status).toBe('sent')
    expect(keys).toEqual([out.rfcMessageId, out.rfcMessageId, out.rfcMessageId])
  })
  it('names no address for unsubscribing where nobody reads', async () => {
    const sent = taking(), header = async () => { await campaign(person().id, id); return sent.at(-1).headers['List-Unsubscribe'] }
    expect(await header()).toContain('<mailto:alex@sales.example.com?subject=unsubscribe')
    expect(await req('PATCH', `/mailboxes/${id}/credentials`, { webhookSecret: '' })).toMatchObject({ status: 200, body: { readsMail: false } })
    expect(await header()).toBeUndefined()
    db.insert(mailboxes).values({ id: 'reads', email: 'robin@mail.example.com', provider: 'smtp', config: { smtp: { host: 'localhost', port: 1, secure: true, user: 'a' }, imap: { host: 'localhost', port: 1, secure: true, user: 'a', mailbox: 'INBOX' } } }).run()
    saveKeys('reads', { smtpPass: 'a', imapPass: 'a' })
    await req('PATCH', `/mailboxes/${id}`, { replyTo: 'robin@mail.example.com' })
    expect(await header()).toContain('<mailto:robin@mail.example.com?subject=unsubscribe')
    await req('PATCH', `/mailboxes/${id}`, { replyTo: 'elsewhere@example.com' })
    expect(await header()).toBeUndefined()
    await req('PATCH', `/mailboxes/${id}`, { replyTo: null })
    expect((await req('DELETE', '/mailboxes/reads')).status).toBe(200)
    expect(await req('PATCH', `/mailboxes/${id}/credentials`, { webhookSecret: SIGNING })).toMatchObject({ status: 200, body: { readsMail: true } })
  })
  it('shows a key that stopped working in the bar, and tells a full day from a wrong address', async () => {
    const failing = async (status: number, name: string, message: string) => { resend = () => [status, { name, message }]; return (await write(person().id, id)).error }
    expect(await failing(429, 'daily_quota_exceeded', 'You have exceeded your daily email sending quota.')).toContain('too many emails')
    expect(await failing(429, 'rate_limit_exceeded', 'Too many requests. You can only make 2 requests per second.')).toBe('Resend cannot take this email right now. This email goes out by itself once the mailbox works again.')
    expect(await failing(422, 'validation_error', 'Invalid `to` field. The email address needs to follow the format')).toContain('did not accept one of the email addresses')
    expect(box(id).problem).toBeNull()
    expect(await failing(403, 'validation_error', 'The sales.example.com domain is not verified. Please, add and verify your domain.')).toContain('domain is not verified')
    expect(await failing(401, 'validation_error', 'API key is invalid')).toContain('did not accept the API key')
    expect((await card('resend')).problem).toMatchObject({ fix: { label: 'Update the login', mailbox: id }, quiet: false })
    resend = () => [200, DOMAINS]
    expect(await req('PATCH', `/mailboxes/${id}/credentials`, { apiKey: NEW_KEY })).toMatchObject({ status: 200, body: { problem: null, readsMail: true } })
  })
  it('lets nobody in without the secret', async () => {
    const mail = emailText({ from: 'maya2@client.test' })
    for (const headers of [{}, { 'x-homou-webhook-secret': 'wrong' }, { authorization: 'Bearer wrong' }, { 'svix-id': 'a', 'svix-timestamp': '1', 'svix-signature': 'v1,x' }] as Record<string, string>[]) expect((await hook(mail, headers)).status).toBe(401)
    expect((await signed({ type: 'email.received', data: {} }, Date.now() - 600_000)).status).toBe(401)
    expect((await signed({ type: 'email.received', data: {} }, Date.now(), `whsec_${Buffer.from('another').toString('base64')}`)).status).toBe(401)
    expect((await hook(mail, { 'x-homou-webhook-secret': SIGNING, origin: 'https://evil.example' })).status).toBe(403)
    expect((await hook(mail, { 'x-homou-webhook-secret': SIGNING }, 'nobody')).status).toBe(404)
    let sent = 0
    const endless = async (to: string) => { sent = 0; const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: { host: 'crm.example.com', 'content-type': 'message/rfc822' }, body: new ReadableStream({ pull(to) { sent++; to.enqueue(new Uint8Array(1024 * 1024)) } }), duplex: 'half' }; return (await online(() => app.request(`${AT}/api/in/email/${to}`, init, { door: 'team' }))).status }
    expect(await endless(id)).toBe(413)
    expect(sent).toBeLessThan(50)
    expect(await endless('nobody')).toBe(404)
    expect(sent).toBeLessThan(3)
  })
  it('fetches what the webhook leaves out, and only for its own address', async () => {
    const maya = findByAddress({ email: 'maya2@client.test' })!, [first] = mailOf(maya.id), asked: string[] = []
    const reply = emailText({ from: 'Maya <maya2@client.test>', to: 'alex@sales.example.com', body: 'Yes, please.', headers: { 'In-Reply-To': '<010f@example.com>', References: `${first.rfcMessageId} <010f@example.com>` } })
    resend = (path, _, headers) => { asked.push(`${path} ${headers.get('authorization')}`); return [200, { from: 'maya2@client.test', to: ['alex@sales.example.com'], subject: 'Re: Hello', text: 'Yes, please.', message_id: '<r1@client.test>', headers: Object.fromEntries(reply.split('\r\n\r\n')[0].split('\r\n').map(l => l.split(': '))), raw: null }] }
    const data = { email_id: 'in-1', from: 'maya2@client.test', to: ['alex@sales.example.com'], subject: 'Re: Hello', message_id: '<r1@client.test>' }
    expect(await event('email.received', data)).toBe('stored')
    expect(await event('email.received', data)).toBe('duplicate')
    expect(asked[0]).toBe(`/emails/receiving/in-1 Bearer ${NEW_KEY}`)
    expect(mailOf(maya.id).at(-1)).toMatchObject({ direction: 'in', body: 'Yes, please.', threadId: first.threadId, mailboxId: id })
    expect(await event('email.received', { ...data, email_id: 'in-2', to: ['boss@sales.example.com'] })).toBe('ignored')
    expect(await event('email.received', { ...data, email_id: 'in-3', from: 'nora@stranger.test' })).toBe('duplicate')
  })
  it('takes the whole email from Cloudflare, with files', async () => {
    const maya = findByAddress({ email: 'maya2@client.test' })!
    const raw = ['From: maya2@client.test', 'To: alex@sales.example.com', 'Subject: The plan', 'Message-ID: <cf-1@client.test>', 'Content-Type: multipart/mixed; boundary=b', '', '--b', '', 'Here it is', '--b', 'Content-Type: text/csv; name=plan.csv', 'Content-Disposition: attachment', '', 'a,b', '--b--'].join('\r\n')
    expect(JSON.parse((await hook(raw, { 'x-homou-webhook-secret': SIGNING })).text)).toEqual({ ok: true, status: 'stored' })
    expect(JSON.parse((await hook(raw, { authorization: `Bearer ${SIGNING}` })).text).status).toBe('duplicate')
    expect(mailOf(maya.id).at(-1)).toMatchObject({ body: 'Here it is', files: [{ name: 'plan.csv' }] })
    expect((await hook({ hello: 1 }, { 'x-homou-webhook-secret': SIGNING })).status).toBe(400)
  })
  describe('the code for an Email Worker at Cloudflare', () => {
    const inbox = 'inbox@example.com'
    const through = async (raw: string, answer?: () => Promise<Response>) => {
      const { default: worker } = await import(`data:text/javascript,${encodeURIComponent(emailWorker(`${AT}/api/in/email/${id}`))}`), forwarded: string[] = [], before = globalThis.fetch
      let status: string | undefined
      vi.stubGlobal('fetch', answer ?? (async (_: string, init: RequestInit) => { const got = await hook(Buffer.from(init.body as ArrayBuffer).toString(), init.headers as Record<string, string>); status = JSON.parse(got.text).status; return new Response(got.text, { status: got.status }) }))
      try { await worker.email({ raw: new Response(raw).body, forward: async (to: string) => { forwarded.push(to) } }, { HOMOU_WEBHOOK_SECRET: SIGNING, YOUR_INBOX: inbox }) } finally { vi.stubGlobal('fetch', before) }
      return { status, forwarded }
    }
    const from = (address: string, body: string, headers = {}) => emailText({ from: address, to: 'alex@sales.example.com', body, headers })

    it('forwards an email from a stranger, who does not come in by themselves', async () => {
      expect(await through(from('Kai <kai@buyer.test>', 'We would like to buy 40 seats.'))).toEqual({ status: 'ignored', forwarded: [inbox] })
      expect(findByAddress({ email: 'kai@buyer.test' })).toBeNull()
    })
    it('forwards nothing that is in the CRM, also from a stranger once everybody may come in', async () => {
      expect(await through(from('maya2@client.test', 'Through the Worker'))).toEqual({ status: 'stored', forwarded: [] })
      expect(mailOf(findByAddress({ email: 'maya2@client.test' })!.id).at(-1)!.body).toBe('Through the Worker')
      await req('PATCH', `/mailboxes/${id}`, { knownOnly: false })
      expect(await through(from('Kai <kai@buyer.test>', 'We would like to buy 40 seats.'))).toEqual({ status: 'stored', forwarded: [] })
      await req('PATCH', `/mailboxes/${id}`, { knownOnly: true })
      expect(mailOf(findByAddress({ email: 'kai@buyer.test' })!.id).map(m => m.body)).toEqual(['We would like to buy 40 seats.'])
    })
    it('forwards what names no sender, and what came back from an email the CRM did not send', async () => {
      expect((await through('Subject: Who is this\r\n\r\nHello')).forwarded).toEqual([inbox])
      expect((await through(bounceText('kai@buyer.test', '<not-ours@example.com>'))).forwarded).toEqual([inbox])
    })
    it('forwards one whose files could not be saved, and keeps its words', async () => {
      const disk = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Object.assign(new Error('No space left on the disk'), { code: 'ENOSPC' }) })
      try { expect((await through(from('maya2@client.test', ['--b', '', 'The signed plan', '--b', 'Content-Type: text/csv; name=plan.csv', '', 'a,b', '--b--'].join('\r\n'), { 'Content-Type': 'multipart/mixed; boundary=b' }))).forwarded).toEqual([inbox]) } finally { disk.mockRestore() }
      expect(mailOf(findByAddress({ email: 'maya2@client.test' })!.id).at(-1)!.body).toMatch(/^The signed plan/)
    })
    it('forwards when the CRM does not answer, or something else answers for it', async () => {
      for (const answer of [async () => new Response('', { status: 503 }), async () => new Response('', { status: 413 }), async () => new Response('<h1>One moment</h1>'), async () => { throw new Error('No connection') }]) expect((await through(from('maya2@client.test', 'Hello'), answer)).forwarded).toEqual([inbox])
    })
  })
  it('hears of delivered, bounced and marked as spam', async () => {
    taking()
    const a = person(), ok = await campaign(a.id, id), back = await campaign(person().id, id), full = await campaign(person().id, id)
    expect(await event('email.delivered', { email_id: ok.providerId })).toBe('noted')
    expect(row(ok.id).status).toBe('delivered')
    expect(await event('email.bounced', { email_id: back.providerId, bounce: { type: 'Permanent', subType: 'General', message: 'Bounced', diagnosticCode: ['smtp; 550 5.1.1 User unknown'] } })).toBe('noted')
    expect(row(back.id)).toMatchObject({ status: 'failed', error: 'This email bounced. That email address does not exist.' })
    await event('email.bounced', { email_id: full.providerId, bounce: { type: 'Temporary', message: '552 5.2.2 Mailbox full' } })
    expect(row(full.id).error).toBe('This email bounced. Their mailbox is full.')
    expect([back, full].map(m => findContact(m.contactId)!.emailStatus)).toEqual(['invalid', expect.not.stringContaining('invalid')])
    await event('email.complained', { email_id: ok.providerId })
    expect(sendOf(ok.id).unsubscribedAt).toBeGreaterThan(0)
    expect(await event('email.bounced', { email_id: 'not-ours' })).toBe('ignored')
  })
  it('allows more a day than Google, and shows no key anywhere', async () => {
    expect((await req('PATCH', `/mailboxes/${id}`, { dailyLimit: 2_000, rampUp: false })).body).toMatchObject({ dailyLimit: 2_000, limitToday: 2_000 })
    expect((await req('PATCH', `/mailboxes/${id}`, { dailyLimit: 10_001 })).status).toBe(400)
    const all = JSON.stringify([db.select().from(mailboxes).all(), db.select().from(settings).all(), (await req('GET', '/mailboxes')).text, (await req('GET', '/connections/cards')).text, db.select().from(messages).all(), said])
    for (const secret of [KEY, NEW_KEY, SIGNING, SIGNING.slice(6)]) expect(all).not.toContain(secret)
  })
  it('stops being the main one when it goes, and Google keeps its own limit', async () => {
    expect((await req('POST', '/mailboxes/connect', { provider: 'smtp', email: 'alex@sales.example.com', smtp: { host: 'smtp.example.com', port: 465, secure: true, user: 'a' }, smtpPass: 'b' })).body.error).toContain('connected through Resend already')
    expect((await req('DELETE', `/mailboxes/${id}`)).status).toBe(200)
    db.insert(mailboxes).values({ id: 'g1', email: 'sam@example.com' }).run()
    expect((await req('PATCH', '/mailboxes/g1', { dailyLimit: 501 })).body.error).toContain('Google blocks')
    noteTrouble('gone', 'out', { message: 'Nobody hears this', fix: 'credentials' })
    expect(mailboxState('gone').trouble).toBeUndefined()
  })
})
