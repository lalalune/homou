import { and, eq, gt, lt, notInArray, sql } from 'drizzle-orm'
import type { DeletedItem, DeletedKind, DeletedList } from '../../shared/views.ts'
import { DELETED_DAYS } from '../../shared/views.ts'
import { activities, agents, aiRuns, appointments, companies, contacts, db, messages, notifications, opportunities, trash, withDeleted, workflowRuns, workflows } from '../db/index.ts'
import { GOES_ALONG, LEADS_TO } from '../db/eyes.ts'
import { ai } from '../lib/ai-hooks.ts'
import { asSeen, changed, currentActor, emit, runAs } from '../lib/bus.ts'
import { inParts } from '../lib/parts.ts'
import { formatPhone } from '../lib/phone.ts'
import { getSetting, setSetting } from '../lib/settings.ts'
import { undoWindow } from '../lib/undo.ts'
import { engine } from '../workflows/runs.ts'
import { logActivity, notify } from './activity.ts'
import { letFollowersGo } from './assign.ts'
import { note } from './audit.ts'
import { tellResults } from './call-results.ts'
import { appointmentRecord, DEAD, listAppointments, offWithPerson } from './calendars.ts'
import { eraseCompany } from './companies.ts'
import { eraseContacts, findByAddress, getContact } from './contacts.ts'
import { isGoingOut } from './many.ts'
import { nameOf } from './members.ts'
import { failMessage, recoverStuck, saysNoTexts } from './messages.ts'
import { eraseOpportunity, getOpportunity } from './opportunities.ts'
import { foundIn } from './search.ts'

/**
 * Deleting a contact, company or opportunity puts it aside for 30 days. Nothing about it is moved or changed: it gets a row in `trash`, and db/eyes.ts
 * leaves it and everything that belongs to it out of every question from then on. Bringing it back takes that row away, so all of it is there exactly
 * as it was. Deleting for good is what the erase functions of contacts, companies and opportunities do.
 */

const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000
/** Automations stay quiet at this depth. Nothing starts because somebody was deleted or came back. */
const quietly = <T>(fn: () => T) => runAs({ ...currentActor(), depth: 99 }, fn)
const oneOf = (ids: string[]) => sql`(select value from json_each(${JSON.stringify(ids)}))`
const KINDS = { contact: { table: contacts, column: 'contact_id' }, company: { table: companies, column: 'company_id' }, opportunity: { table: opportunities, column: 'opportunity_id' } }
/** Everything that shows people, companies or deals by name. */
const SHOWN_IN = ['trash', 'contacts', 'companies', 'opportunities', 'conversations', 'messages', 'calls', 'notes', 'files', 'tasks', 'appointments', 'activities', 'tags', 'workflows', 'workflow-runs', 'agents', 'approvals', 'ai-runs', 'notifications']

/** Who is deleting right now. An automation or an agent by the name it has today. */
function whoDeletes() {
  const { actor, runId } = currentActor()
  const { name = null } = (runId && withDeleted(() => (actor === 'agent' ? db.select({ name: agents.name }).from(aiRuns).innerJoin(agents, eq(agents.id, aiRuns.agentId)).where(eq(aiRuns.id, runId)).get()
    : db.select({ name: workflows.name }).from(workflowRuns).innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId)).where(eq(workflowRuns.id, runId)).get()))) || {}
  return { actor, name }
}
/** What is still planned with these people. */
const plannedWith = (ids: string[]) => { const theirs = new Set(ids); return listAppointments({ upcoming: true }).filter(a => a.contactId && theirs.has(a.contactId)) }

const MANY = { contact: 'contacts', company: 'companies', opportunity: 'opportunities' }
/** What a teammate deleted by hand or had Ask AI delete stands in the log of the team. */
function tellLog(what: 'deleted' | 'erased', kind: DeletedKind, n: number) {
  const { actor, by } = currentActor()
  if (n && by && (actor === 'me' || actor === 'agent')) note(what, { detail: { text: `${n.toLocaleString('en-US')} ${n === 1 ? kind : MANY[kind]}` } })
}
function putAside(kind: DeletedKind, ids: string[]) {
  const { table, column } = KINDS[kind], { actor, name } = whoDeletes(), off = kind === 'contact' ? plannedWith(ids) : []
  db.transaction(() => {
    if (kind === 'contact') {
      ai.closeQuestionsAbout(ids, true)
      // An agent in the middle of its work on one of them would go on writing to you about somebody you deleted.
      for (const run of db.select({ id: aiRuns.id }).from(aiRuns).where(and(eq(aiRuns.status, 'running'), sql`${aiRuns.contactId} in ${oneOf(ids)}`)).all()) ai.stopRun(run.id)
    }
    // A pipeline takes everybody's deals with it. One that whoever deletes it does not see stays its person's to bring back, and says who did it.
    const { by } = currentActor(), seen = oneOf(asSeen(() => db.all<{ id: string }>(sql`select id from ${table} where id in ${oneOf(ids)}`)).map(r => r.id))
    db.run(sql`insert or ignore into ${trash} (id, ${sql.raw(column)}, actor, by_name, member_id, deleted_at) select id, id, ${actor}, iif(id in ${seen}, ${name}, ${name ?? nameOf(by)}), iif(id in ${seen}, ${by}, assigned_id), ${Date.now()} from ${table} where id in ${oneOf(ids)}`)
  })
  // The time is free again, in Google Calendar and on the booking page too. Nobody is written to because of it.
  offWithPerson(off.map(a => a.id), actor === 'me' ? undoWindow.ms : 0)
  quietly(() => { for (const a of off) emit('appointment.status_changed', { contactId: a.contactId, appointmentId: a.id, data: { from: a.status, to: 'cancelled', calendarId: a.calendarId, googleEventId: a.googleEventId, googleCalendarId: a.googleCalendarId, source: a.source, deleted: true, record: appointmentRecord(a), calendarName: a.calendarName, dnd: { all: true } } }) })
  tellLog('deleted', kind, ids.length)
  changed(...SHOWN_IN)
  return { appointments: off.length }
}
export const deleteContacts = (ids: string[]) => putAside('contact', ids)
export const deleteCompany = (id: string) => putAside('company', [id])
export function deleteOpportunity(id: string) {
  const { name, contactId, companyId } = getOpportunity(id)
  deleteOpportunities([id])
  logActivity({ type: 'opportunity_deleted', title: `Opportunity deleted: ${name}`, contactId, companyId, meta: { opportunityId: id } })
}
/** Deals that go because their pipeline does. */
export function deleteOpportunities(ids: string[]) { if (ids.length) { putAside('opportunity', ids); goneWithDeals(ids) } }
const goneWithDeals = (ids: string[]) => letFollowersGo(db.all<{ id: string }>(sql`select distinct contact_id id from all_opportunities where contact_id is not null and id in ${oneOf(ids)}`).map(c => c.id))

// ---- Coming back ----

const takeOut = (ids: string[]) => { db.run(sql`delete from ${trash} where id in ${oneOf(ids)}`) }
/** Everything is as it was. Returns how many came back. `why`: they did it themselves by getting in touch, in one sentence for the owner, without a full stop. */
export function bringBack(ids: string[], why?: string): number {
  const found = db.select().from(trash).where(sql`${trash.id} in ${oneOf(ids)}`).all(), deals = found.flatMap(t => t.opportunityId ?? [])
  if (!found.length) return 0
  // A deal is nowhere to be seen without its contact, so that one comes along.
  const along = deals.length ? db.all<{ id: string }>(sql`select distinct t.id from ${trash} t join all_opportunities o on o.contact_id = t.id where o.id in ${oneOf(deals)}`).map(t => t.id) : []
  const people = [...new Set([...found.flatMap(t => t.contactId ?? []), ...along])], recent = new Set(found.filter(t => t.deletedAt > Date.now() - A_WHILE).map(t => t.id))
  db.transaction(() => { takeOut([...ids, ...along]); catchUp(people, deals, why, people.filter(id => !recent.has(id))) })
  if (deals.length) goneWithDeals(deals)
  return found.length
}
/** For an import, which goes through thousands of people one by one: they are there again at once, and `catchUp` follows for all of them together. */
export const backForNow = (id: string) => takeOut([id])

const LATE = 'This was due while they were deleted, so it was not sent. Send it now if it still makes sense.'
/** Whoever is back sooner, such as by Undo, missed nothing. */
const A_WHILE = 10 * MINUTE
/** What stood still while they were away. `long`: who of them was away long enough to have missed something. */
export function catchUp(people: string[], deals: string[] = [], why?: string, long = people) {
  const theirs = oneOf(people), before = Date.now() - A_WHILE
  quietly(() => db.transaction(() => {
    if (deals.length) db.delete(activities).where(and(eq(activities.type, 'opportunity_deleted'), sql`json_extract(${activities.meta}, '$.opportunityId') in ${oneOf(deals)}`)).run()
    if (people.length) letIn(people)
    // Their place in an automation. A step that was going on when they were deleted is picked up like after a restart.
    engine.recover(sql`(${workflowRuns.contactId} in ${theirs} or ${workflowRuns.opportunityId} in ${oneOf(deals)})`)
    // An automation that everybody else is through with goes on for them.
    if (people.length) db.run(sql`update workflows set finished_at = null where finished_at is not null and id in (select p.workflow_id from workflow_people p left join workflow_runs r on r.id = p.run_id where p.contact_id in ${theirs} and p.left_out is null and (p.run_id is null or r.status in ('active', 'waiting')))`)
    // The same for messages. What should have gone out meanwhile does not go out late.
    recoverStuck(and(sql`${messages.contactId} in ${theirs}`, lt(messages.createdAt, before)))
    // A text or email to many people that is still going out reaches them in turn, also after a pause.
    for (const m of db.select({ id: messages.id, runId: messages.runId }).from(messages).where(and(sql`${messages.contactId} in ${oneOf(long)}`, eq(messages.status, 'scheduled'), lt(messages.scheduledAt, before))).all()) if (!isGoingOut(m.runId)) failMessage(m.id, LATE, false)
    // What was said about a call while they were deleted.
    tellResults()
    const planned = people.length ? plannedWith(people) : []
    offWithPerson(planned.map(a => a.id), 0)
    for (const a of planned) emit('appointment.updated', { contactId: a.contactId, appointmentId: a.id, data: { moved: false, calendarId: a.calendarId, quiet: true } })
    if (why) for (const id of people) {
      logActivity({ type: 'contact_back', title: `Back, after you had deleted them. ${why}`, contactId: id })
      notify(`${getContact(id).name} is back`, { to: { kind: 'assigned' }, kind: 'message', about: id, body: `You had deleted them. ${why}, so everything about them is here again.`, link: `/contacts/${id}` })
    }
  }))
  changed(...SHOWN_IN)
}
/** Somebody the owner said is not a contact. By being brought back they are one again. */
function letIn(ids: string[]) {
  const out = getSetting<string[]>('stays_out')
  if (!out?.length) return
  const theirs = new Set(db.select({ email: contacts.email, phone: contacts.phone, emails: contacts.additionalEmails, phones: contacts.additionalPhones }).from(contacts).where(sql`${contacts.id} in ${oneOf(ids)}`).all().flatMap(c => [c.email, c.phone, ...c.emails, ...c.phones]))
  if (out.some(a => theirs.has(a))) setSetting('stays_out', out.filter(a => !theirs.has(a)))
}

/** Whether one of these is deleted, or belongs to something that is. `ids` can be any words. */
export const goesWithDeleted = (ids: string[]) => !!db.select({ id: trash.id }).from(trash).limit(1).get()
  && GOES_ALONG.some(t => !!db.get(sql`select 1 from ${sql.raw(`all_${t}`)} x where x.id in ${oneOf(ids)} and not exists (select 1 from ${sql.raw(t)} y where y.id = x.id) limit 1`))
export const isDeleted = (id: string) => !!db.select({ id: trash.id }).from(trash).where(eq(trash.id, id)).get()
/** Whoever has this address, also when they were deleted. For everything that must not make a second one of them. */
export const anybody = (address: Parameters<typeof findByAddress>[0]) => findByAddress(address) ?? withDeleted(() => findByAddress(address))
/** They got in touch. Somebody who was deleted comes back for that, with everything there was. `why`: one sentence about it, without a full stop. */
export function comeBack(id: string, why: string) {
  if (isDeleted(id)) bringBack([id], why)
  return getContact(id)
}
/** Deleted on another computer, which had not heard yet that they wrote or booked since. Called when that arrives here. */
export function deletedElsewhere(ids: string[]) {
  for (const { id, contactId, deletedAt } of db.select().from(trash).where(sql`${trash.id} in ${oneOf(ids)}`).all()) if (contactId) {
    const since = withDeleted(() => db.select({ channel: messages.channel, body: messages.body }).from(messages).where(and(eq(messages.contactId, id), eq(messages.direction, 'in'), gt(messages.createdAt, deletedAt))).all().filter(m => !(m.channel === 'sms' && saysNoTexts(m.body))).length > 0
      || !!db.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.contactId, id), eq(appointments.source, 'booking'), gt(appointments.createdAt, deletedAt), notInArray(appointments.status, DEAD))).get())
    if (since) bringBack([id], 'They got in touch meanwhile')
  }
  // That computer may have been away for weeks. The 30 days count from when this one hears of it, or what is still in use here would be gone for good within the hour.
  db.update(trash).set({ deletedAt: Date.now() }).where(and(sql`${trash.id} in ${oneOf(ids)}`, lt(trash.deletedAt, Date.now() - DAY))).run()
}

// ---- The list, and the end ----

export function listDeleted({ search, limit = 50, offset = 0 }: { search?: string; limit?: number; offset?: number } = {}): DeletedList {
  const person = (c: string) => sql.raw(`coalesce(nullif(trim(${c}.first_name || ' ' || ${c}.last_name), ''), ${c}.email, phone_text(${c}.phone), 'Unnamed')`)
  const name = sql`case when t.contact_id is not null then ${person('c')} when t.company_id is not null then f.name else o.name end`
  const from = sql`from ${trash} t left join all_contacts c on c.id = t.contact_id left join all_companies f on f.id = t.company_id left join all_opportunities o on o.id = t.opportunity_id left join all_contacts p on p.id = o.contact_id`
  // One they do not see any more has no name for them, so it is not in the list either.
  const where = sql`where coalesce(c.id, f.id, o.id) is not null${search?.trim() ? sql` and ${foundIn(sql`${name} || ' ' || coalesce(c.email, '') || ' ' || coalesce(c.phone, '') || ' ' || coalesce(phone_text(c.phone), '') || ' ' || coalesce(f.website, '') || ' ' || iif(p.id is null, '', ${person('p')})`, search)}` : sql``}`
  const ids = db.all<{ id: string }>(sql`select t.id ${from} ${where} order by t.deleted_at desc, fold(${name}), t.id`).map(r => r.id)
  const rows = db.all<{ id: string; kind: DeletedKind; name: string; email: string | null; phone: string | null; website: string | null; person: string | null; actor: DeletedItem['actor']; byName: string | null; memberId: string | null; assignedId: string | null; deletedAt: number }>(sql`
    select t.id, case when t.contact_id is not null then 'contact' when t.company_id is not null then 'company' else 'opportunity' end kind, ${name} name, c.email, c.phone, f.website, iif(p.id is null, null, ${person('p')}) person, t.actor, t.by_name byName, t.member_id memberId, coalesce(c.assigned_id, f.assigned_id, o.assigned_id) assignedId, t.deleted_at deletedAt
    ${from} where t.id in ${oneOf(ids.slice(offset, offset + limit))} order by t.deleted_at desc, fold(${name}), t.id`)
  return { total: ids.length, ids: offset ? undefined : ids, rows: rows.map(({ email, phone, website, person: whose, ...r }) => ({ ...r, detail: [email ?? (formatPhone(phone) || null), website, whose].find(d => d && d !== r.name) ?? null })) }
}
/** The lines in the bell that lead to them. Without this they would be seen again, because nothing says any more that they are about somebody deleted. */
export const forgetNews = (ids: string[]) => { if (ids.length) db.delete(notifications).where(sql`${sql.raw(LEADS_TO)} in ${oneOf(ids)}`).run() }
/** For good. Only what is in the list, so nothing goes this way that could still be seen a moment ago. With thousands it takes a while, and whoever writes meanwhile is back and stays. */
export async function eraseDeleted(ids: string[]) {
  const listed = db.select().from(trash).where(sql`${trash.id} in ${oneOf(ids)}`).all(), still = (some: (string | null)[]) => some.filter(id => id != null).filter(isDeleted)
  const people = await inParts(listed.flatMap(t => t.contactId ?? []), 100, some => { const gone = still(some); forgetNews(gone); eraseContacts(gone); return gone.length })
  const deals = still(listed.map(t => t.opportunityId)), firms = still(listed.map(t => t.companyId))
  forgetNews(deals)
  withDeleted(() => db.transaction(() => { deals.forEach(eraseOpportunity); firms.forEach(eraseCompany) }))
  const gone = people.reduce((a, b) => a + b, 0)
  tellLog('erased', 'contact', gone); tellLog('erased', 'company', firms.length); tellLog('erased', 'opportunity', deals.length)
  changed(...SHOWN_IN)
  return gone + deals.length + firms.length
}
let looked = 0
/**
 * Called every few minutes on the computer that does the work. Nothing brings back what goes here, so it only goes when the clock has been right since the last look:
 * one that jumped ahead a year gets time to be put right, and so does a computer that has just been started or was asleep.
 */
export async function emptyWhenDue(now = Date.now()) {
  const steady = now >= looked && now - looked < HOUR
  looked = now
  return steady ? emptyTrash(now) : 0
}
/** Everything that was deleted 30 days ago or longer. */
export const emptyTrash = (now = Date.now()) => eraseDeleted(db.select({ id: trash.id }).from(trash).where(lt(trash.deletedAt, now - DELETED_DAYS * DAY)).all().map(t => t.id))
