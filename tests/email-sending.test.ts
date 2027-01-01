import http from 'node:http'
import https from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { gate } from '../host/vercel/gate.ts'
import type { WorkflowStep } from '../shared/types.ts'
import '../server/app.ts'
import { db, files, formAnswers, forms, mailboxes, messages, notifications, workflowRuns } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled, onEvent, runAs } from '../server/lib/bus.ts'
import { getSetting, removeSetting, setAccount, setSetting } from '../server/lib/settings.ts'
import { stopAll } from '../server/lib/ticker.ts'
import { sendWaitingElsewhere } from '../server/providers/email-adapter.ts'
import { endTrouble, saveKeys } from '../server/providers/mailbox-keys.ts'
import { resendUrls } from '../server/providers/resend.ts'
import { leaving } from '../server/providers/smtp-imap-transport.ts'
import { readMailbox } from '../server/providers/smtp-imap.ts'
import { confirmByEmail } from '../server/services/booking.ts'
import { bookAppointment, createCalendar, updateAppointment } from '../server/services/calendars.ts'
import { createContact } from '../server/services/contacts.ts'
import { listMessages } from '../server/services/conversations.ts'
import { saveFile } from '../server/services/files.ts'
import { bounce } from '../server/services/mail-inbound.ts'
import { checkMailbox, dns, listMailboxes } from '../server/services/mailboxes.ts'
import { receiveMessage, retryMessage, sendMessage, setDeliveryStatus } from '../server/services/messages.ts'
import { sendNotices } from '../server/services/notices.ts'
import { addTag, resolveTag } from '../server/services/tags.ts'
import { onAnswer } from '../server/workflows/answers.ts'
import { onCrmEvent } from '../server/workflows/events.ts'
import { addPeople } from '../server/workflows/people.ts'
import { logsOf } from '../server/workflows/runs.ts'
import { createWorkflow, publish } from '../server/workflows/store.ts'
import { at, DAY, flow, HOUR, MIN, restart, tick, ZONE } from './campaign-world.ts'
import { emailText, FakeMailServer } from './mail-fake.ts'

const host = vi.hoisted(() => ({ isCloudflare: false }))
vi.mock('../server/providers/smtp-imap-transport.ts', async original => ({ ...await original<object>(), get SMTP_SUPPORTED() { return !host.isCloudflare } }))
vi.mock('../server/services/mail-domains.ts', () => ({ lookUp: async () => true }))

const SMTP = 'by-smtp', RESEND = 'by-resend', LATER = 'This email goes out by itself once the mailbox works again.', ANSWERS = 'answers_to_mail'
const server = new FakeMailServer(), { password } = server
let n = 0
const person = (email = `lead${++n}@client.test`) => createContact({ name: `Lead ${n}`, email, type: 'cold' })
const mailOf = (contactId: string) => listMessages({ contactId, limit: 200 })
const row = (id: string) => db.select().from(messages).where(eq(messages.id, id)).get()!
const box = (id: string) => listMailboxes().find(m => m.id === id)!
const write = (contactId: string, mailboxId: string, extra: object = {}) => sendMessage({ contactId, channel: 'email', mailboxId, subject: 'Hello', body: 'Hello there', ...extra })
const byItself = <T>(job: () => T) => runAs({ actor: 'campaign', depth: 0 }, job)
const campaign = (contactId: string, mailboxId: string) => byItself(() => write(contactId, mailboxId, { origin: { workflowId: 'wf-test', stepId: 'step-1', variantId: 'var-1', paced: true } }))
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms)
const askedToMail = () => { setSetting(ANSWERS, ['answer-1']); return sendNotices() }

type Line = 'fine' | 'no internet' | 'breaks after it took one' | 'broken'
const resend = { line: 'fine' as Line, tries: 0, taken: [] as any[], known: new Map<string, { id: string; body: string }>() }
async function answerAsResend(input: string | URL | Request, init?: RequestInit) {
  const url = String(input)
  if (!url.startsWith(resendUrls.api)) throw new Error(`No test may reach ${url}`)
  if (resend.line === 'no internet') throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) })
  if (url.endsWith('/domains')) return Response.json({ data: [{ name: 'sales.example.com', status: 'verified' }] })
  resend.tries++
  if (resend.line === 'broken') return Response.json({ name: 'internal_server_error', message: 'Something went wrong' }, { status: 500 })
  const key = new Headers(init?.headers).get('idempotency-key')!, body = String(init?.body), before = resend.known.get(key)
  if (before) return before.body === body ? Response.json({ id: before.id }) : Response.json({ name: 'invalid_idempotent_request', message: 'Same idempotency key used with a different request payload' }, { status: 409 })
  const id = `re_${++n}`
  resend.known.set(key, { id, body })
  resend.taken.push(JSON.parse(body))
  if (resend.line === 'breaks after it took one') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  return Response.json({ id })
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at(2027, 6, 8, 8))
  seed()
  setAccount({ timezone: ZONE, ownerName: 'Robin Test', ownerEmail: 'robin@example.com' })
  onEvent(onCrmEvent)
  onEvent(onAnswer)
  stopAll()
  dns.txt = async () => []
  dns.mx = async () => []
  vi.stubGlobal('fetch', answerAsResend)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await server.start()
  const login = { host: '127.0.0.1', port: server.ports.smtp, secure: false, user: server.user }
  db.insert(mailboxes).values({ id: SMTP, email: server.user, provider: 'smtp', config: { smtp: login, imap: { ...login, port: server.ports.imap, mailbox: 'INBOX' } }, rampUp: false, gapMin: 1, gapExtra: 0 }).run()
  saveKeys(SMTP, { smtpPass: password, imapPass: password })
  db.insert(forms).values({ id: 'form-1', name: 'Quote', kind: 'form', content: { steps: [], ends: [] } as never, settings: {} as never }).run()
  db.insert(formAnswers).values({ id: 'answer-1', formId: 'form-1', answers: [{ field: 'name', label: 'Name', type: 'name', value: 'Anna' }] }).run()
})
afterAll(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); await server.stop() })
beforeEach(async () => {
  await eventsSettled()
  pass(15 * MIN)
  Object.assign(server, { smtpSays: null, imapSays: null, sent: [], heard: [] })
  Object.assign(resend, { line: 'fine', tries: 0, taken: [] })
  resend.known.clear()
  db.update(messages).set({ error: 'Over' }).where(eq(messages.status, 'failed')).run()
})

describe('an email through a mail server', () => {
  const away = async (job: () => Promise<unknown>) => { const { ports } = server; await server.stop(); try { await job() } finally { await server.start(ports) } }

  it('is not sent when only the copy was taken', async () => {
    const p = person()
    server.smtpSays = c => (c.includes(p.email!) ? '450 4.1.2 Domain not found\r\n' : undefined)
    const out = await write(p.id, SMTP, { bcc: 'robin@example.com' })
    expect(server.sent.map(m => m.to)).toEqual([['robin@example.com']])
    expect(out).toMatchObject({ status: 'failed', error: 'Your mail server did not accept one of the email addresses. Check them and try again.' })
  })
  it('does not stop the mailbox for a refused address or a hiccup of the login', async () => {
    server.smtpSays = c => (/^RCPT/.test(c) ? '550 5.1.1 <info@concert.example>: User unknown\r\n' : undefined)
    expect((await write(person().id, SMTP)).error).toContain('did not accept one of the email addresses')
    server.smtpSays = c => (/^AUTH/.test(c) ? '454 4.7.0 Temporary authentication failure\r\n' : undefined)
    expect((await write(person().id, SMTP)).error).toBe(`Your mail server said no: 454 4.7.0 Temporary authentication failure ${LATER}`)
    expect(box(SMTP)).toMatchObject({ connected: true, fix: null })
  })
  it('waits while the server is away, and goes out by itself once it is back', async () => {
    const mine = person(), theirs = person(), all: string[] = []
    await away(async () => {
      for (const out of [await write(mine.id, SMTP), await campaign(theirs.id, SMTP)]) {
        expect(out).toMatchObject({ status: 'failed', rfcMessageId: null, error: expect.stringMatching(/^Could not reach 127\.0\.0\.1 on port/) })
        expect(out.error!.endsWith(LATER)).toBe(true)
        all.push(out.id)
      }
      const before = row(all[0]).createdAt
      pass(MIN)
      await sendWaitingElsewhere()
      expect(row(all[0])).toMatchObject({ status: 'failed', createdAt: before })
    })
    await sendWaitingElsewhere()
    expect(all.map(id => row(id).status)).toEqual(['sent', 'sent'])
    await sendWaitingElsewhere()
    expect(server.sent.flatMap(m => m.to).sort()).toEqual([mine.email, theirs.email].sort())
  })
  it('waits as well when the server hangs up before it was handed anything', async () => {
    server.smtpSays = c => (/^AUTH/.test(c) ? 'HANG UP' : undefined)
    const out = await campaign(person().id, SMTP)
    expect(out).toMatchObject({ status: 'failed', rfcMessageId: null, error: expect.stringContaining(LATER) })
    server.smtpSays = null
    await sendWaitingElsewhere()
    expect(row(out.id).status).toBe('sent')
  })
  it('does not go out after all to somebody who answered meanwhile', async () => {
    const p = person(), first = await campaign(p.id, SMTP)
    let second = first
    await away(async () => { second = await campaign(p.id, SMTP) })
    pass(5 * MIN)
    server.arrive(emailText({ from: p.email!, body: 'No, thank you', headers: { 'In-Reply-To': first.rfcMessageId! } }))
    await sendWaitingElsewhere()
    expect(row(second.id)).toMatchObject({ status: 'failed', error: 'They replied before this could go out, so it was held back.' })
    expect(server.sent).toHaveLength(1)
  })
  it('asks for no login again and again that was refused, and goes out once it is right', async () => {
    const logins = () => server.heard.filter(c => /^AUTH/.test(c)).length
    server.password = 'another-app-password'
    await expect(readMailbox(SMTP)).rejects.toThrow('did not accept the username or password')
    const out = await write(person().id, SMTP), tried = logins()
    expect(out.error).toMatch(/did not accept the username or password.*goes out by itself/)
    const reminder = await campaign(person().id, SMTP)
    expect(reminder).toMatchObject({ status: 'failed', error: out.error, rfcMessageId: null })
    await sendWaitingElsewhere()
    expect(logins()).toBe(tried)
    server.password = password
    endTrouble(SMTP)
    await sendWaitingElsewhere()
    expect([out, reminder].map(m => row(m.id).status)).toEqual(['sent', 'sent'])
  })
  it('goes out although reading does not work', async () => {
    server.imapSays = c => (/^LOGIN/.test(c) ? 'NO [AUTHENTICATIONFAILED] No' : undefined)
    await checkMailbox(SMTP)
    expect(box(SMTP)).toMatchObject({ fix: 'credentials', problem: expect.stringMatching(/^Sending works, but reading does not/) })
    expect((await campaign(person().id, SMTP)).status).toBe('sent')
    await askedToMail()
    expect([getSetting(ANSWERS), server.sent.length]).toEqual([[], 2])
    endTrouble(SMTP)
  })
  it('that may have arrived is sent again by a person, and never by itself', async () => {
    server.smtpSays = c => (c === 'END' ? 'HANG UP' : undefined)
    const out = await campaign(person().id, SMTP)
    expect(out).toMatchObject({ status: 'failed', rfcMessageId: expect.any(String), error: expect.stringContaining('may have arrived') })
    server.smtpSays = null
    await sendWaitingElsewhere()
    expect((await byItself(() => retryMessage(out.id))).error).toContain('may have arrived')
    expect(server.sent).toHaveLength(1)
    expect((await retryMessage(out.id)).status).toBe('sent')
    expect(server.sent).toHaveLength(2)
  })
  it('is known by its answer when the server gave it another Message-ID', async () => {
    const p = person(), out = await write(p.id, SMTP), ours = /^References:\s+(.+)$/m.exec(server.sent[0].raw)?.[1]
    expect(ours).toBe(out.rfcMessageId)
    server.arrive(emailText({ from: 'colleague@elsewhere.test', body: 'I answer for them', headers: { 'In-Reply-To': '<010f@ses.example.com>', References: `${ours} <010f@ses.example.com>` } }))
    await readMailbox(SMTP)
    expect(mailOf(p.id).map(m => [m.direction, m.body])).toEqual([['out', 'Hello there'], ['in', 'I answer for them']])
  })
  it('to an address of your own is no answer to itself', async () => {
    const self = person(server.user), out = await campaign(self.id, SMTP)
    expect(out.status).toBe('sent')
    server.arrive(server.sent[0].raw)
    await readMailbox(SMTP)
    expect(mailOf(self.id).map(m => m.direction)).toEqual(['out'])
  })
  it('asks at Vercel first, as everything else that leaves', async () => {
    const real = globalThis.fetch, plain = [http.request, https.request] as const, may = Promise.withResolvers<void>()
    try {
      gate(() => may.promise)
      const sending = write(person().id, SMTP)
      await sleep(200)
      expect(server.heard).toEqual([])
      may.resolve()
      expect((await sending).status).toBe('sent')
    } finally { globalThis.fetch = real; [http.request, https.request] = plain; leaving.before = async () => {} }
  })
  it('with the answers to a form waits too, and never comes twice', async () => {
    const left = () => getSetting(ANSWERS)
    await away(async () => { await askedToMail(); expect(left()).toEqual(['answer-1']) })
    await sendNotices()
    expect([left(), server.sent.map(m => m.to)]).toEqual([[], [['robin@example.com']]])
    server.smtpSays = c => (c === 'END' ? 'HANG UP' : undefined)
    await askedToMail()
    expect([left(), server.sent.length]).toEqual([[], 2])
    server.smtpSays = null
    server.password = 'another-app-password'
    await askedToMail()
    const heard = server.heard.length
    await sendNotices()
    expect([left(), server.heard.length]).toEqual([['answer-1'], heard])
    server.password = password
    endTrouble(SMTP)
    await sendNotices()
    expect([left(), server.sent.length]).toEqual([[], 3])
  })
  it('that confirms a booking is missed by the owner when it was refused', async () => {
    const calendar = createCalendar({ name: 'Intro call' }), book = () => { const p = person(); return { p, a: bookAppointment({ calendarId: calendar.id, contactId: p.id, startAt: Date.now() + DAY }) } }
    const told = (name: string) => db.select().from(notifications).all().some(x => x.title === `${name} did not get a confirmation`)
    server.smtpSays = c => (/^RCPT/.test(c) ? '550 5.1.1 User unknown\r\n' : undefined)
    const refused = book(), later = book()
    await confirmByEmail(refused.a)
    expect(told(refused.p.name)).toBe(true)
    await away(() => confirmByEmail(later.a))
    expect(told(later.p.name)).toBe(false)
    server.smtpSays = null
    await sendWaitingElsewhere()
    expect(server.sent.map(m => m.to)).toEqual([[later.p.email]])
  })
})

describe('an automation with a mail server', () => {
  const mail: WorkflowStep = { id: 'mail_1', type: 'send_email', config: { subject: 'Welcome', html: '<p>Good to have you</p>', thread: 'new' } }
  const runsOf = (workflowId: string) => db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, workflowId)).all()
  const run = async (until: number) => { while (Date.now() < until) { vi.setSystemTime(Math.min(until, Date.now() + MIN)); await tick() } }

  it('keeps everybody in line at Cloudflare, however long that takes', async () => {
    vi.setSystemTime(at(2027, 6, 9, 9))
    restart()
    const { config } = box(SMTP), p = person(), w = flow([mail])
    db.update(mailboxes).set({ config: { smtp: config!.smtp } }).where(eq(mailboxes.id, SMTP)).run()
    saveKeys(SMTP, { smtpPass: password })
    await addPeople(w.id, { contactIds: [p.id] })
    publish(w.id)
    host.isCloudflare = true
    await run(at(2027, 6, 9, 13))
    expect([runsOf(w.id).map(r => r.status), server.sent]).toEqual([['waiting'], []])
    host.isCloudflare = false
    await run(at(2027, 6, 9, 13, 20))
    expect(server.sent.map(m => m.to)).toEqual([[p.email]])
  })
  it('goes on while an email waits for the server, and the email goes out by itself', async () => {
    const tag = resolveTag('new here').id, p = person(), { ports } = server
    const w = createWorkflow({ name: 'Welcome', graph: { triggers: [{ id: 't1', type: 'tag_added', config: { tagIds: [tag] } }], steps: [mail, { id: 'add_note_1', type: 'add_note', config: { body: 'after' } }] } })
    publish(w.id)
    await server.stop()
    addTag(p.id, tag)
    await tick()
    const [only] = runsOf(w.id)
    expect(only.status).toBe('completed')
    expect(logsOf(only.id)[0].detail).toMatch(/^Waiting for the mailbox, then this email goes out by itself: Welcome/)
    await server.start(ports)
    await sendWaitingElsewhere()
    expect(server.sent.map(m => m.to)).toEqual([[p.email]])
  })
  it('holds a reminder back that waited until its appointment began or was cancelled', async () => {
    const tag = resolveTag('has a visit').id, { ports } = server, calendar = createCalendar({ name: 'Visits' }), w = createWorkflow({ name: 'Reminder', graph: { triggers: [{ id: 't1', type: 'tag_added', config: { tagIds: [tag] } }], steps: [mail] } })
    publish(w.id)
    const visits = [HOUR, 3 * DAY, 4 * DAY].map(ahead => { const p = person(); return { p, a: bookAppointment({ calendarId: calendar.id, contactId: p.id, startAt: Date.now() + DAY + ahead }) } })
    pass(DAY)
    await server.stop()
    for (const { p } of visits) addTag(p.id, tag)
    await tick()
    for (const { p, a } of visits) db.update(workflowRuns).set({ appointmentId: a.id, vars: { appointmentId: a.id } }).where(eq(workflowRuns.contactId, p.id)).run()
    updateAppointment(visits[1].a.id, { status: 'cancelled' })
    pass(2 * HOUR)
    await server.start(ports)
    await sendWaitingElsewhere()
    expect(server.sent.map(m => m.to)).toEqual([[visits[2].p.email]])
    expect(visits.slice(0, 2).map(({ p }) => mailOf(p.id).find(m => m.status === 'failed')?.error)).toEqual([expect.stringContaining('began before'), expect.stringContaining('was cancelled before')])
  })
})

describe('an email through Resend', () => {
  beforeAll(() => {
    db.insert(mailboxes).values({ id: RESEND, email: 'alex@sales.example.com', provider: 'resend', config: {}, rampUp: false }).run()
    saveKeys(RESEND, { apiKey: 're_example_key_1234567890' })
  })

  it('really goes out again after Resend dropped it, or after it bounced', async () => {
    const out = await write(person().id, RESEND)
    setDeliveryStatus('resend', out.providerId!, 'failed', 'Resend could not send this email.')
    const again = await retryMessage(out.id)
    expect(again.status).toBe('sent')
    expect(again.providerId).not.toBe(out.providerId)
    bounce(row(out.id), { at: Date.now(), reason: 'Their mailbox is full.', hard: false, ref: 'bounce-1' })
    expect((await retryMessage(out.id)).status).toBe('sent')
    expect(resend.taken).toHaveLength(3)
  })
  it('waits without internet, and is a new one when it goes out', async () => {
    resend.line = 'no internet'
    const out = await write(person().id, RESEND)
    expect(out).toMatchObject({ status: 'failed', rfcMessageId: null, error: `Could not reach Resend. ${LATER}` })
    await sendWaitingElsewhere()
    resend.line = 'fine'
    await sendWaitingElsewhere()
    expect(row(out.id).status).toBe('sent')
  })
  it('that may have left is tried again with the same key, so it leaves once', async () => {
    resend.line = 'breaks after it took one'
    const out = await campaign(person().id, RESEND)
    expect(out).toMatchObject({ status: 'failed', rfcMessageId: expect.any(String), error: expect.stringContaining(LATER) })
    resend.line = 'fine'
    await sendWaitingElsewhere()
    expect(row(out.id)).toMatchObject({ status: 'sent', rfcMessageId: out.rfcMessageId })
    expect([resend.tries, resend.taken.length]).toEqual([2, 1])
  })
  it('that may have left a day ago is only sent again by a person who was told', async () => {
    resend.line = 'breaks after it took one'
    const mine = await write(person().id, RESEND), theirs = await campaign(person().id, RESEND)
    pass(25 * HOUR)
    resend.line = 'fine'
    resend.known.clear()
    for (let i = 0; i < 3; i++) { await sendWaitingElsewhere(); pass(11 * MIN) }
    expect((await byItself(() => retryMessage(theirs.id))).error).toContain('may have arrived')
    for (const { id } of [mine, theirs]) expect(row(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('may have arrived') })
    expect(resend.taken).toHaveLength(2)
    expect((await retryMessage(theirs.id)).status).toBe('sent')
    expect(resend.taken).toHaveLength(3)
  })
  it('is not tried every minute while Resend takes none', async () => {
    resend.line = 'broken'
    const out = await write(person().id, RESEND)
    for (let i = 0; i < 5; i++) { pass(MIN); await sendWaitingElsewhere() }
    expect([out.error, resend.tries]).toEqual([`Resend cannot take this email right now. ${LATER}`, 2])
    resend.line = 'fine'
    pass(10 * MIN)
    await sendWaitingElsewhere()
    expect(row(out.id).status).toBe('sent')
  })
  it('has two minutes to leave, and says so when its files are too big', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout'), file = saveFile({ name: 'film.mp4', data: Buffer.from('x') })
    expect((await write(person().id, RESEND)).status).toBe('sent')
    expect(limits).toHaveBeenCalledWith(120_000)
    limits.mockRestore()
    db.update(files).set({ size: 30 * 1024 * 1024 }).where(eq(files.id, file.id)).run()
    expect(await write(person().id, RESEND, { fileIds: [file.id] })).toMatchObject({ status: 'failed', rfcMessageId: null, error: expect.stringContaining('The attachments are too big') })
    expect(resend.tries).toBe(1)
  })
  it('hands on no line breaks from the Message-ID of a stranger', async () => {
    const p = person()
    receiveMessage({ channel: 'email', from: p.email!, body: 'Hi', subject: 'Hello', provider: 'webhook', providerId: 'odd-1', rfcMessageId: '<odd\r\nBcc: other@client.test>', threadId: 'odd-thread', mailboxId: RESEND, createdAt: Date.now() - MIN })
    expect((await write(p.id, RESEND, { subject: 'Re: Hello', threadId: 'odd-thread' })).status).toBe('sent')
    const { headers } = resend.taken[0]
    expect(headers['In-Reply-To']).toBe('<odd Bcc: other@client.test>')
    expect(headers.References).not.toMatch(/[\r\n]/)
  })
  it('that belongs to nobody cannot be looked up, so it is not tried twice', async () => {
    setSetting('main_account', RESEND)
    resend.line = 'breaks after it took one'
    await askedToMail()
    resend.line = 'fine'
    await sendNotices()
    expect([getSetting(ANSWERS), resend.taken.length]).toEqual([[], 1])
    resend.line = 'no internet'
    await askedToMail()
    resend.line = 'fine'
    await sendNotices()
    expect([getSetting(ANSWERS), resend.taken.length]).toEqual([[], 2])
    removeSetting('main_account')
  })
})
