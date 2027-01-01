import { eq, inArray } from 'drizzle-orm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getTool } from '../server/ai/all-tools.ts'
import { approve, requestApproval } from '../server/ai/approvals.ts'
import { saveAiSettings, useFakeModel } from '../server/ai/client.ts'
import { decide } from '../server/ai/loop.ts'
import { app } from '../server/app.ts'
import { agents, approvals, contactLocks, db, mailboxes, members, messages, sqlite, workflowRuns } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled, onEvent, runAs } from '../server/lib/bus.ts'
import { setAccount, setSetting } from '../server/lib/settings.ts'
import { sendWaiting } from '../server/providers/google-mail.ts'
import { WAITING } from '../server/providers/google.ts'
import { confirmByEmail } from '../server/services/booking.ts'
import { bookAppointment, createCalendar } from '../server/services/calendars.ts'
import { getContact, mergeContacts } from '../server/services/contacts.ts'
import { getMessage, listMessages } from '../server/services/conversations.ts'
import { acquireLock, CONTACT_LOCK_ERROR, getActiveLock, releaseLock } from '../server/services/locks.ts'
import { eyesOf, memberOf } from '../server/services/members.ts'
import { deliverDue, receiveMessage, retryMessage, sendMessage, updateScheduled, type SendInput } from '../server/services/messages.ts'
import { block } from '../server/services/never-email.ts'
import { createToken } from '../server/services/tokens.ts'
import { takeOne } from '../server/sync/apply.ts'
import { setLink } from '../server/sync/state.ts'
import { stopWatching, TABLES, tableOf, topicsOf, watchChanges } from '../server/sync/tables.ts'
import { onAnswer, parseOooReturnDate } from '../server/workflows/answers.ts'
import { workflowsSettled } from '../server/workflows/engine.ts'
import { onCrmEvent } from '../server/workflows/events.ts'
import { getRun, logsOf } from '../server/workflows/runs.ts'
import { createWorkflow, publish } from '../server/workflows/store.ts'
import { FIRST_ID } from '../shared/team.ts'
import type { WorkflowStep } from '../shared/types.ts'
import { at, box, clean, DAY, fakeProvider, goTo, HOUR, leadOf, make, MIN, person, reply, run, step, world, ZONE } from './campaign-world.ts'
import { enroll } from './enroll.ts'

vi.mock('../server/providers/google-sync.ts', async original => ({
  ...await original<object>(), refreshMailbox: (id: string) => world.refresh(id),
  accountHealth: (id: string) => ({ connected: !world.offline.has(id), lastSyncAt: null, problem: null }),
}))
vi.mock('../server/providers/index.ts', async original => {
  const real = await original<typeof import('../server/providers/index.ts')>()
  return { ...real, emailProvider: (c: { sample: boolean }, id?: string | null) => (c.sample || !db.select().from(mailboxes).all().length ? real.emailProvider(c as { sample: boolean }) : fakeProvider(id ?? 'main')), providerFor: (m: any, c: any) => (c.sample || m.provider === 'practice' || m.channel === 'sms' ? real.providerFor(m, c) : fakeProvider(m.mailboxId ?? 'main')) }
})
vi.mock('../server/services/mail-domains.ts', () => ({ lookUp: async () => true }))

const START = at(2027, 6, 7, 8), KIM = '00000000-0000-4000-8000-000000000001', PHONE = '+14155550123'
beforeAll(() => { seed(); onEvent(onCrmEvent); onEvent(onAnswer) })
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(START)
  setAccount({ timezone: ZONE, ownerName: 'Sam Reed' })
  setSetting('practice_mode', true)
  saveAiSettings({ mode: null, paused: false, problem: null })
  clean()
  for (const table of [contactLocks, members, approvals, agents]) db.delete(table).run()
})
afterEach(async () => { useFakeModel(null); await eventsSettled(); db.delete(members).run(); vi.useRealTimers() })

type Who = { id: string }
const team = (kim: Partial<typeof members.$inferInsert> = {}) => db.insert(members).values([
  { id: FIRST_ID, role: 'owner', status: 'active', short: '0' },
  { id: KIM, name: 'Kim Lee', email: 'kim@example.com', role: 'member', sees: 'all', status: 'active', short: 'kim111', rights: { write: true }, ...kim },
]).run()
const as = <T>(by: string, fn: () => T) => runAs({ actor: 'me', by, eyes: eyesOf(memberOf(by)!), depth: 0 }, fn)
const withToken = <T>(id: string, fn: () => T) => runAs({ actor: 'me', by: FIRST_ID, depth: 0, token: { id, asks: false } }, fn)
const byItself = <T>(fn: () => T) => runAs({ actor: 'workflow', depth: 1 }, fn)
const lock = (c: Who, ttlSeconds = 86_400) => acquireLock({ targetKey: `contact:${c.id}`, ttlSeconds })
const unlock = (c: Who) => releaseLock({ targetKey: `contact:${c.id}` })
const send = (c: Who, more: Partial<SendInput> = {}) => sendMessage({ contactId: c.id, channel: 'email', subject: 'Hi', body: 'Hello', ...more })
const later = async (ms: number) => { vi.setSystemTime(Date.now() + ms); await deliverDue() }

describe('writing by hand while a contact is locked', () => {
  it('whoever locked them still writes, also an email that waits for Undo, and a teammate hears who did it', async () => {
    team()
    const c = person(), other = person()
    as(FIRST_ID, () => lock(c))
    const mine = await as(FIRST_ID, () => send(c, { scheduledAt: Date.now() + 8_000 }))
    const hers = await as(KIM, () => send(other, { scheduledAt: Date.now() + 8_000 }))
    as(FIRST_ID, () => lock(other))
    await later(9_000)
    expect(getMessage(mine.id)).toMatchObject({ status: 'sent', error: null })
    expect(getMessage(hers.id)).toMatchObject({ status: 'failed', error: 'This contact is locked by Sam Reed until tomorrow, 8:00 AM' })
    await expect(as(KIM, () => send(c))).rejects.toMatchObject({ status: 409, code: 'lease_held', message: 'This contact is locked by Sam Reed until tomorrow, 8:00 AM' })
  })
  it('a planned one fails with the agreed words, and Retry and "Send now" go by who clicks', async () => {
    team()
    const c = person(), plan = () => as(FIRST_ID, () => send(c, { scheduledAt: Date.now() + HOUR }))
    const due = await plan()
    await later(MIN)
    const waiting = await plan()
    as(FIRST_ID, () => lock(c, 7200))
    await later(HOUR - MIN)
    expect(getMessage(due.id)).toMatchObject({ status: 'failed', error: CONTACT_LOCK_ERROR })
    expect(CONTACT_LOCK_ERROR).toBe('Failed due to contact lock')
    await expect(as(KIM, () => retryMessage(due.id))).rejects.toMatchObject({ code: 'lease_held', message: 'This contact is locked by Sam Reed until today, 10:01 AM' })
    expect(getMessage(due.id)).toMatchObject({ status: 'failed', error: CONTACT_LOCK_ERROR })
    expect(await as(FIRST_ID, () => retryMessage(due.id))).toMatchObject({ status: 'sent', error: null })
    await expect(as(KIM, () => updateScheduled(waiting.id, { scheduledAt: Date.now() }))).rejects.toMatchObject({ code: 'lease_held' })
    expect(getMessage(waiting.id).status).toBe('scheduled')
    expect(await as(FIRST_ID, () => updateScheduled(waiting.id, { scheduledAt: Date.now() }))).toMatchObject({ status: 'sent' })
  })
  it('the confirmation of a booking gets through, and STOP and START count', async () => {
    const c = person({ phone: PHONE }), cal = createCalendar({ name: 'Calls', durationMin: 30, intervalMin: 30, minNoticeMin: 0 })
    lock(c)
    await confirmByEmail(bookAppointment({ calendarId: cal.id, contactId: c.id, startAt: Date.now() + DAY }))
    expect(listMessages({ contactId: c.id })).toMatchObject([{ subject: expect.stringContaining('Booked: Calls'), status: 'sent' }])
    const text = (body: string) => receiveMessage({ channel: 'sms', from: PHONE, body, provider: 'practice', providerId: crypto.randomUUID() })
    text('STOP')
    expect(getContact(c.id).dnd.sms).toBe(true)
    text('START')
    expect(getContact(c.id).dnd.sms).toBeFalsy()
  })
  it('an email of an automation that waits for Google waits for the lock too', async () => {
    const c = person(), sent = await byItself(() => send(c))
    box('main')
    db.update(messages).set({ status: 'failed', provider: 'gmail', providerId: null, error: WAITING.offline }).where(eq(messages.id, sent.id)).run()
    lock(c)
    await sendWaiting('main')
    expect(getMessage(sent.id)).toMatchObject({ status: 'failed', error: WAITING.offline })
    unlock(c)
    await sendWaiting('main')
    expect(getMessage(sent.id).status).toBe('sent')
  })
  it('one email of a tool that may not go out any more holds up nobody else', async () => {
    const [no, other] = [person(), person()], its = await withToken('tool', () => send(no)), mine = await send(other)
    box('main')
    db.update(messages).set({ status: 'failed', provider: 'gmail', providerId: null, error: WAITING.offline }).where(inArray(messages.id, [its.id, mine.id])).run()
    block([no.email!])
    await sendWaiting('main')
    expect(getMessage(its.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('nothing automatic writes there') })
    expect(getMessage(mine.id).status).toBe('sent')
  })
})

describe('whose lock it is', () => {
  it('a tool is stopped by the lock of its own person, and can neither shorten nor remove it', async () => {
    const c = person()
    lock(c)
    await expect(withToken('a', () => send(c))).rejects.toMatchObject({ code: 'lease_held', message: 'This contact is locked by Sam Reed until tomorrow, 8:00 AM' })
    expect(() => withToken('a', () => lock(c, 60))).toThrow('locked by Sam Reed')
    expect(() => withToken('a', () => unlock(c))).toThrow('locked by Sam Reed')
    expect(getActiveLock(c.id)).toMatchObject({ expiresAt: START + DAY, ownerName: 'you', canUnlock: true })
  })
  it('a tool writes through its own lock, another one does not, and its person can take it over', async () => {
    const c = person()
    withToken('a', () => lock(c, 600))
    expect((await withToken('a', () => send(c))).status).toBe('sent')
    await expect(withToken('b', () => send(c))).rejects.toThrow("locked by an app of Sam Reed's until today, 8:10 AM")
    expect(() => withToken('b', () => unlock(c))).toThrow('locked by')
    await expect(byItself(() => send(c))).rejects.toMatchObject({ code: 'lease_held' })
    expect(getActiveLock(c.id)).toMatchObject({ ownerName: 'an app of yours', canUnlock: true })
    expect((await send(c)).status).toBe('sent')
    withToken('a', () => lock(c, 60))
    expect(getActiveLock(c.id)!.expiresAt).toBe(START + 600_000)
    lock(c)
    expect(() => withToken('a', () => unlock(c))).toThrow('locked by Sam Reed')
  })
  it('nobody passes as somebody else by naming them', async () => {
    team()
    const c = person(), targetKey = `contact:${c.id}`, { token } = createToken(KIM, { name: 'Hers', outboundMode: 'follow_user' })
    as(FIRST_ID, () => lock(c))
    const ask = (path: string, body: object) => app.request(`http://localhost:4747/api${path}`, { method: 'POST', headers: { host: 'localhost:4747', 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ ...body, ownerId: FIRST_ID }) }, { door: 'home' })
    for (const [path, body] of [['/locks/release', { targetKey }], ['/locks/renew', { targetKey }], ['/locks/acquire', { targetKey }], ['/messages', { contactId: c.id, channel: 'email', subject: 'Hi', body: 'Hello' }]] as const) expect([path, (await ask(path, body)).status]).toEqual([path, 409])
    expect(getActiveLock(c.id)?.ownerId).toBe(FIRST_ID)
  })
  it('stays when two contacts become one', () => {
    team()
    const [kept, gone, other] = [person(), person(), person()]
    as(KIM, () => lock(gone))
    mergeContacts(kept.id, gone.id)
    expect(as(FIRST_ID, () => getActiveLock(kept.id))).toMatchObject({ ownerId: KIM, ownerName: 'Kim Lee' })
    as(FIRST_ID, () => lock(other))
    mergeContacts(kept.id, other.id)
    expect(getActiveLock(kept.id)).toMatchObject({ ownerId: KIM })
  })
  it('a teammate locks nobody they do not see, and an admin can unlock', () => {
    team({ sees: 'own' })
    const c = person({ assignedId: FIRST_ID })
    expect(() => as(KIM, () => lock(c))).toThrow('Contact not found')
    as(FIRST_ID, () => lock(c))
    db.update(members).set({ role: 'admin' }).where(eq(members.id, KIM)).run()
    expect(as(KIM, () => getActiveLock(c.id))).toMatchObject({ ownerName: 'Sam Reed', canUnlock: true })
    expect(as(KIM, () => unlock(c)).released).toBe(true)
    expect(getActiveLock(c.id)).toBeNull()
    expect(as(FIRST_ID, () => lock(c)).fencingToken).toBe(2)
  })
})

describe('AI and a locked contact', () => {
  it('a yes to a draft keeps it waiting and says why', async () => {
    const c = person(), asked = requestApproval({ tool: 'send_email', args: { contactId: c.id, subject: 'Hi', body: 'Hello' }, title: 'Email', contactId: c.id })
    lock(c)
    await expect(approve(asked.id)).rejects.toMatchObject({ status: 409, code: 'lease_held', message: expect.stringContaining('locked by you until tomorrow, 8:00 AM') })
    expect(db.select().from(approvals).where(eq(approvals.id, asked.id)).get()).toMatchObject({ status: 'pending', result: null })
    unlock(c)
    expect(await approve(asked.id)).toMatchObject({ status: 'approved' })
    expect(listMessages({ contactId: c.id })).toHaveLength(1)
  })
  it('does not write and says until when', () => {
    const c = person(), args = { contactId: c.id, subject: 'Hi', body: 'Hello' }
    const asks = { runId: '', agentId: null, contactId: null, by: null, outside: false, depth: 0, test: false, tools: null, ownerAsked: true } as unknown as Parameters<typeof decide>[0]
    expect(decide(asks, getTool('send_email'), args)).toBe('ask')
    lock(c)
    expect(decide(asks, getTool('send_email'), args)).toEqual({ no: 'This contact is locked by you until tomorrow, 8:00 AM, so no AI writes to them before that' })
  })
})

describe('automations and a locked contact', () => {
  const TEXT: WorkflowStep = { id: 'send_sms_1', type: 'send_sms', config: { body: 'Hello' } }, EMAIL: WorkflowStep = { id: 'send_email_1', type: 'send_email', config: { subject: 'Hi', html: '<p>Hello</p>' } }
  const on = (steps: WorkflowStep[], practice = false) => publish(createWorkflow({ name: 'Follow up', graph: { triggers: [{ id: 't', type: 'manual', config: {} }], steps }, settings: { allowReentry: true, stopOnResponse: false, window: null } }).id, { practice })
  const begin = async (w: Who, c: Who, more = {}) => { const { id } = enroll(w.id, { contactId: c.id, ...more })!; await workflowsSettled(); return () => getRun(id)! }
  const details = (id: string) => logsOf(id).map(l => l.detail)

  it('waits until they are unlocked and goes on, with texts, emails and in practice', async () => {
    for (const [first, practice] of [[TEXT, false], [EMAIL, false], [TEXT, true]] as const) {
      const c = person({ phone: PHONE })
      lock(c, 3600)
      const now = await begin(on([first, { id: 'add_note_1', type: 'add_note', config: { body: 'after' } }], practice), c)
      expect(now()).toMatchObject({ status: 'waiting', stepId: first.id, resumeAt: Date.now() + HOUR })
      expect(details(now().id)).toEqual(['Waiting until the contact is unlocked'])
      expect(listMessages({ contactId: c.id })).toEqual([])
      unlock(c)
      await goTo(Date.now() + MIN + 1_000)
      expect(now()).toMatchObject({ status: 'completed', reason: null })
      expect(listMessages({ contactId: c.id })).toHaveLength(1)
      clean()
    }
  })
  it('goes on by itself when the lock runs out', async () => {
    const c = person({ phone: PHONE })
    lock(c, 900)
    const now = await begin(on([TEXT]), c)
    await goTo(Date.now() + 14 * MIN)
    expect(now().status).toBe('waiting')
    await goTo(Date.now() + MIN + 1_000)
    expect(now().status).toBe('completed')
    expect(listMessages({ contactId: c.id })).toHaveLength(1)
  })
  it('a reminder that waited never comes after its appointment began', async () => {
    const c = person({ phone: PHONE }), cal = createCalendar({ name: 'Visits', durationMin: 30, intervalMin: 30, minNoticeMin: 0 }), visit = bookAppointment({ calendarId: cal.id, contactId: c.id, startAt: Date.now() + HOUR })
    lock(c)
    const now = await begin(on([TEXT]), c, { appointmentId: visit.id })
    expect(now().resumeAt).toBe(visit.startAt)
    unlock(c)
    await goTo(visit.startAt + 1_000)
    expect(details(now().id).at(-1)).toBe('Skipped: the appointment began before it could go out')
    expect(listMessages({ contactId: c.id })).toEqual([])
  })
  it('an agent that writes waits with its step', async () => {
    const c = person({ phone: PHONE }), agent = db.insert(agents).values({ name: 'Helper', instructions: 'Help', tools: [{ name: 'send_sms', mode: 'ask' }] }).returning().get()
    saveAiSettings({ mode: 'signin' })
    useFakeModel(async () => ({ text: 'Done' }))
    lock(c)
    const now = await begin(on([{ id: 'ai_agent_1', type: 'ai_agent', config: { agentId: agent.id } }]), c)
    expect(now().status).toBe('waiting')
    unlock(c)
    await goTo(Date.now() + MIN + 1_000)
    expect(now().status).toBe('completed')
  })
  it('people on a list keep their place, and nobody behind them waits', async () => {
    box('a', { gapMin: 1 })
    const people = [person(), person(), person(), person()], [first, second] = people
    lock(first)
    const c = await make([step('one', 0)], people), until = async (n: number) => { while (world.sent.length < n && Date.now() < at(2027, 6, 7, 16)) await goTo(Date.now() + MIN) }
    vi.setSystemTime(at(2027, 6, 7, 9))
    await until(1)
    const place = () => db.select({ at: workflowRuns.turnAt }).from(workflowRuns).where(eq(workflowRuns.contactId, first.id)).get()!.at, before = place()
    expect(before).not.toBeNull()
    expect(leadOf(c.id, first.id)).toMatchObject({ status: 'waiting', where: 'Waiting until the contact is unlocked' })
    await goTo(Date.now() + 1_000)
    expect(place()).toBe(before)
    const sent = world.sent.length
    unlock(first)
    await until(sent + 1)
    expect(world.sent[0].contactId).toBe(second.id)
    expect(world.sent[sent].contactId).toBe(first.id)
    await until(4)
    expect(new Set(world.sent.map(s => s.contactId))).toEqual(new Set(people.map(p => p.id)))
  })
  it('a list in practice passes them over until they are unlocked', async () => {
    const people = [person(), person()]
    lock(people[0])
    await make([step('one', 0)], people, {}, { practice: true })
    const got = () => people.map(p => listMessages({ contactId: p.id }).length), pass = async () => { for (let i = 0; i < 2; i++) await goTo(Date.now() + 15_000) }
    await pass()
    expect(got()).toEqual([0, 1])
    unlock(people[0])
    await pass()
    expect(got()).toEqual([1, 1])
  })
})

describe('several computers', () => {
  it('a lock goes up like every other record, and one from elsewhere holds here', async () => {
    const c = person(), key = `contact:${c.id}`
    expect(TABLES.map(t => t.name)).toContain('contact_locks')
    expect(TABLES.map(t => t.name)).not.toContain('api_tokens')
    expect(topicsOf('contact_locks')).toEqual(['locks'])
    watchChanges()
    try {
      lock(c); unlock(c)
      expect(sqlite.prepare("select pk from sync_log where tbl = 'contact_locks'").pluck().all()).toEqual([key, key])
    } finally { stopWatching() }
    takeOne(tableOf.get('contact_locks')!, { target_key: key, owner_id: FIRST_ID, fencing_token: 4, expires_at: Date.now() + HOUR, created_at: Date.now(), updated_at: Date.now() })
    await expect(byItself(() => send(c))).rejects.toMatchObject({ code: 'lease_held' })
  })
  it('ends at the same moment on a computer whose clock is wrong', () => {
    const c = person(), real = Date.now() + HOUR
    setLink({ ref: 'x', name: 'X', organization: 'x', device: 'd', epoch: 'e', after: 0, pushNo: 0, offset: HOUR, phase: 'live', total: 0, mine: true, alone: true })
    try {
      takeOne(tableOf.get('contact_locks')!, { target_key: `contact:${c.id}`, owner_id: FIRST_ID, fencing_token: 1, expires_at: real + 10 * MIN, created_at: real, updated_at: real })
      expect(getActiveLock(c.id)?.expiresAt).toBe(Date.now() + 10 * MIN)
      vi.setSystemTime(Date.now() + 11 * MIN)
      expect(getActiveLock(c.id)).toBeNull()
      expect(lock(c, 600).expiresAt).toBe(Date.now() + 10 * MIN)
      expect(db.select().from(contactLocks).get()!.expiresAt).toBe(Date.now() + HOUR + 10 * MIN)
    } finally { setLink(null) }
  })
})

describe('out of office without AI', () => {
  const written = Date.UTC(2026, 11, 20, 12), read = (text: string) => parseOooReturnDate(text, written, 'UTC')
  it('takes the day they say they are back', () => {
    expect(['I am back on January 11.', 'Out of office from December 21 through January 2, returning January 11.', 'Away from December 21 until January 11.', 'I am out of the office until\nMonday, January 11, 2027.', 'Back at my desk on 15/01/2027', 'Return date: 2027-01-11'].map(read))
      .toEqual(['2027-01-11', '2027-01-11', '2027-01-11', '2027-01-11', '2027-01-15', '2027-01-11'])
  })
  it('leaves everything else alone', () => {
    for (const text of [
      'I am on leave. My colleague Sam is available until March 1.', 'I will not be available from December 22 to January 9.', 'I am back on 01/04/2027.', 'I will get back to you by January 11.', 'I will return your call on January 11.',
      'Sam is back on January 4, I am back on January 11.', 'I was away and am back on December 1.', 'I will be back on June 1, 2027.', 'Back on February 30.',
    ]) expect([text, read(text)]).toEqual([text, null])
  })
  it('only speaks up when AI gave no answer', async () => {
    box('a', { gapMin: 1 })
    const p = person(), c = await make([step('one', 0), step('two', 1)], [p]), answer = () => reply(world.sent[0], 'I am out of the office and back on June 21.', { automatic: true, history: true, bulk: true })
    await run(at(2027, 6, 7, 10), MIN)
    saveAiSettings({ mode: 'signin' })
    useFakeModel(async () => ({ text: '', data: { back: '' } }))
    await answer()
    expect(leadOf(c.id, p.id).awayUntil).toBeNull()
    saveAiSettings({ mode: null })
    await answer()
    expect(leadOf(c.id, p.id).awayUntil).toBe(at(2027, 6, 22))
  })
})
