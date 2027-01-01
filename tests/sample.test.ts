import { eq } from 'drizzle-orm'
import { beforeAll, expect, it } from 'vitest'
import { app } from '../server/app.ts'
import { addSampleData } from '../server/db/sample.ts'
import { companies, contacts, db, notifications, sqlite, tags, workflows } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled } from '../server/lib/bus.ts'
import { notify } from '../server/services/activity.ts'
import { bookAppointment, listCalendars } from '../server/services/calendars.ts'
import { createCompany } from '../server/services/companies.ts'
import { createContact } from '../server/services/contacts.ts'
import { ensureConversation } from '../server/services/conversations.ts'
import { createOpportunity, listPipelines } from '../server/services/opportunities.ts'
import { createNote, createTask } from '../server/services/tasks.ts'

const clear = () => app.request('http://localhost:4747/api/account/sample', { method: 'DELETE', headers: { host: 'localhost:4747', 'x-crm': '1' } }, { door: 'home' })
const KINDS = ['contacts', 'companies', 'opportunities', 'conversations', 'messages', 'calls', 'tasks', 'notes', 'appointments', 'contact_tags', 'tags', 'workflows', 'workflow_people', 'workflow_runs', 'email_sends', 'email_events', 'blocklist', 'notifications']
const ids = () => Object.fromEntries(KINDS.map(t => [t, sqlite.prepare(`select rowid from all_${t}`).pluck().all().length]))

beforeAll(() => { seed() })

it('takes everything that was made up with it in one go, and nothing of your own', async () => {
  const before = ids()
  addSampleData()
  await eventsSettled()
  const [theirs] = db.select().from(companies).all(), [made] = db.select().from(contacts).where(eq(contacts.sample, true)).all()
  for (const link of [`/contacts/${made.id}`, `/conversations/${ensureConversation(made.id).id}`]) notify('Something about somebody made up', { link })

  const firm = createCompany({ name: 'Own Firm' }), pipeline = listPipelines()[0], start = Date.now() + 3 * 86_400_000
  const atTheirs = createContact({ name: 'Real Person', email: 'real@client.test', companyId: theirs.id, tags: ['My own tag'] }), own = createContact({ name: 'Other Person', email: 'other@client.test', companyId: firm.id })
  for (const c of [atTheirs, own]) {
    createOpportunity({ name: `Deal with ${c.name}`, contactId: c.id, companyId: c.companyId, pipelineId: pipeline.id, stageId: pipeline.stages[0].id })
    createTask({ title: 'Call them', contactId: c.id }); createNote({ contactId: c.id, body: 'Met at the fair' }); ensureConversation(c.id)
    bookAppointment({ calendarId: listCalendars()[0].id, contactId: c.id, startAt: start })
    notify('Something about a real person', { link: `/contacts/${c.id}` })
  }
  createTask({ title: 'Just for me' })
  createTask({ title: 'Call somebody made up', contactId: made.id })
  await eventsSettled()

  expect((await clear()).status).toBe(200)
  await eventsSettled()
  expect(db.select().from(contacts).all().map(c => c.id).sort()).toEqual([atTheirs.id, own.id].sort())
  expect(db.select().from(companies).all().map(c => c.id).sort()).toEqual([theirs.id, firm.id].sort())
  expect(ids()).toMatchObject({ opportunities: 2, tasks: 3, notes: 2, appointments: 2, conversations: 2, messages: before.messages, workflows: before.workflows, tags: before.tags + 1, workflow_people: 0, email_sends: 0, blocklist: 0 })
  expect(db.select().from(tags).all().map(t => t.name)).toContain('My own tag')
  expect(db.select().from(workflows).all()).toHaveLength(before.workflows)
  expect(db.select().from(notifications).all().filter(n => n.title.includes('made up'))).toEqual([])
  expect(db.select().from(notifications).all().filter(n => n.title.includes('real person'))).toHaveLength(2)
})
