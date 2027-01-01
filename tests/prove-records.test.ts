import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../server/app.ts'
import { activities, companies, db, notes, withDeleted } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled, onChanged, onEvent, type CrmEvent } from '../server/lib/bus.ts'
import { inParts } from '../server/lib/parts.ts'
import { createCompany, updateCompany } from '../server/services/companies.ts'
import { checkMany, dismissDuplicates, findDuplicates, importContacts, importMany } from '../server/services/contact-bulk.ts'
import { allContacts, createContact, eraseContacts, getContact, mergeContacts, updateContact } from '../server/services/contacts.ts'
import { noteConsent } from '../server/services/consent.ts'
import { listFiles, saveFile } from '../server/services/files.ts'
import { createOpportunity } from '../server/services/opportunities.ts'
import { listTags, tagMany } from '../server/services/tags.ts'
import { createNote, createTask, listNotes, listTasks } from '../server/services/tasks.ts'
import { deleteContacts, deleteCompany, deleteOpportunity } from '../server/services/trash.ts'
import { guessTargets, importTargets, readCsv, toCsv, toRow } from '../shared/csv.ts'
import type { CustomField } from '../shared/types.ts'

vi.hoisted(() => { vi.stubGlobal('window', { addEventListener() {} }) })

const events: CrmEvent[] = []
const req = async (method: string, path: string, body?: unknown) => { const r = await app.request(`http://localhost:4747/api${path}`, { method, headers: { host: 'localhost:4747', 'x-crm': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, { door: 'home' }); return { status: r.status, json: await r.json() as any } }
const timeline = (contactId: string) => db.select().from(activities).where(eq(activities.contactId, contactId)).all().map(a => a.title).sort()
/** A file the way the import dialog reads it. */
const rowsOf = (csv: string) => { const sheet = readCsv(csv), targets = importTargets([]), map = guessTargets(sheet, targets), lost: string[] = []; return { rows: sheet.rows.map(r => toRow(r, map, targets, [], (t, v) => lost.push(`${t.label}: ${v.slice(0, 20)}`))) as any[], lost } }
beforeAll(() => { seed(); onEvent(e => { events.push(e) }) })
beforeEach(async () => { eraseContacts(withDeleted(allContacts).map(c => c.id)); db.delete(companies).run(); await eventsSettled(); events.length = 0 })

describe('several emails and phones', () => {
  it('moves the next one up when the main one is taken off, so the person can still be written to', () => {
    const c = createContact({ name: 'Maya Chen', email: 'maya@example.com', additionalEmails: ['second@example.com', 'third@example.com'], phone: '(415) 555-0123' })
    expect(updateContact(c.id, { email: null })).toMatchObject({ email: 'second@example.com', additionalEmails: ['third@example.com'], phone: '+14155550123' })
  })
  it('never keeps one twice', () => {
    const c = createContact({ name: 'Dan', email: 'a@example.com', additionalEmails: ['a@example.com', 'b@example.com'] })
    expect(c.additionalEmails).toEqual(['b@example.com'])
    expect(updateContact(c.id, { email: 'b@example.com' })).toMatchObject({ email: 'b@example.com', additionalEmails: [] })
    expect(updateContact(c.id, { additionalEmails: ['b@example.com', 'c@example.com'] })).toMatchObject({ email: 'b@example.com', additionalEmails: ['c@example.com'] })
  })
})

describe('do not contact in a file', () => {
  const back = (dnd: object) => { const c = createContact({ name: 'Ana Lima', email: `${crypto.randomUUID()}@example.com`, dnd }); return rowsOf(toCsv([c], [])).rows[0].dnd }
  it('comes back the way it went out', () => {
    expect([back({}), back({ all: true }), back({ all: false, sms: true, email: true, call: true }), back({ sms: true }), back({ email: true, call: true })]).toEqual([undefined, { all: true }, { all: true }, { sms: true }, { email: true, call: true }])
  })
  it('is added to what somebody asked for before', () => {
    const c = createContact({ name: 'Bo Hale', email: 'bo@example.com', dnd: { call: true } })
    importContacts({ rows: rowsOf('Name,Email,Do not contact\nBo Hale,bo@example.com,text\n').rows, updateExisting: true })
    expect(getContact(c.id).dnd).toMatchObject({ sms: true, call: true })
  })
})

it('takes over the whole name that was picked when two people are merged, also one without a last name', () => {
  const names = (keep: string, other: string, take?: string[]) => { const [a, b] = [keep, other].map(name => createContact({ name })); return mergeContacts(a.id, b.id, take).name }
  expect([names('John Doe', 'Madonna', ['firstName', 'lastName']), names('John Doe', 'Madonna'), names('Bob', 'Bob Hale')]).toEqual(['Madonna', 'John Doe', 'Bob Hale'])
})

describe('messy files', () => {
  it('says the row the spreadsheet shows, also below empty ones', () => {
    expect(readCsv('Name,Email\nAna,ana@example.com\n,\n\nBo,bo@example.com\n').lines).toEqual([2, 5])
    expect(readCsv('Ana,ana@example.com\n\nBo,bo@example.com').lines).toEqual([1, 3])
  })
  it('finds the people below a quotation mark that is never closed', () => {
    expect(readCsv('Name,Email,Company\nAna Lima,ana@example.com,"Unclosed Ltd\nBo Hale,bo@example.com,"Good, Co"\nCy Orr,cy@example.com,"Fine" Co\n').rows).toEqual([['Ana Lima', 'ana@example.com', 'Unclosed Ltd'], ['Bo Hale', 'bo@example.com', 'Good, Co'], ['Cy Orr', 'cy@example.com', 'Fine" Co']])
  })
  it('leaves out what does not fit and keeps everybody', async () => {
    const { rows, lost } = rowsOf(`Name,Email,Tags,Timezone,Type\n"Okafor, Ngozi",ngozi@example.com,"vip; ${'word '.repeat(150)}",America/New_York,Cold lead\n"Ann Lee, MD",ann@example.com,${'word '.repeat(150)},Mars/Phobos,Prospect\n`)
    expect(rows).toMatchObject([{ name: 'Ngozi Okafor', tags: ['vip'], timezone: 'America/New_York', type: 'cold' }, { name: 'Ann Lee, MD' }])
    expect(lost).toEqual(['Tags: word word word word ', 'Timezone: Mars/Phobos', 'Type (lead or customer): Prospect'])
    expect(await req('POST', '/contacts/import', { rows })).toMatchObject({ status: 200, json: { problems: [], added: { length: 2 } } })
  })
  it('says in plain words that a file is too long', async () => {
    const { status, json } = await req('POST', '/contacts/import', { rows: Array.from({ length: 50_001 }, () => ({ name: 'A' })) })
    expect([status, json.error]).toEqual([400, 'That file has more than 50,000 people. Split it into smaller ones and import them one after the other.'])
  })
})

describe('importing', () => {
  it('writes the same as adding people one by one, and starts nothing', async () => {
    const { added, updated, problems } = importContacts({ source: 'Import', tags: ['spring'], rows: [
      { name: 'Dan Okafor', email: 'dan@example.com', phone: '(415) 555-0123', companyName: 'Harbor Studio', tags: ['Old Friend', 'old friend', ' '] },
      { name: 'Ana Lima', phone: '(415) 555-0123', companyName: 'harbor studio' },
      { name: 'Daniel', email: 'dan@example.com', phone: '(415) 555-0124', jobTitle: 'Owner' }, { jobTitle: 'Nobody' },
    ], updateExisting: true })
    const [dan, ana] = added.map(getContact)
    expect(dan).toMatchObject({ firstName: 'Daniel', lastName: 'Okafor', phone: '+14155550123', additionalPhones: ['+14155550124'], jobTitle: 'Owner', source: 'Import', companyName: 'Harbor Studio' })
    expect(dan.tags.map(t => t.name)).toEqual(['Old Friend', 'spring'])
    // One office number, two people.
    expect(ana).toMatchObject({ name: 'Ana Lima', phone: null, companyId: dan.companyId })
    expect([updated, problems.map(p => p.row)]).toEqual([[dan.id], [2, 4]])
    expect(timeline(ana.id)).toEqual(['Contact added', 'Tag added: spring'])
    await eventsSettled()
    expect(events.filter(e => e.depth < 99)).toEqual([])
  })
  it('goes through a long file in parts and keeps its row numbers', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => (i === 1100 ? { jobTitle: 'Nobody' } : { name: `Person ${i}`, email: `p${i % 1199}@example.com` }))
    const r = await importMany({ rows, updateExisting: true })
    expect([r.added.length, r.updated.length, r.problems.map(p => p.row), allContacts().length]).toEqual([1198, 1, [1101], 1198])
  })
})

describe('many people at once', () => {
  const crowd = (n: number) => importContacts({ rows: Array.from({ length: n }, (_, i) => ({ firstName: `Crowd${i}`, email: `crowd${i}@example.com`, phone: `+1415555${String(1000 + i)}` })) }).added
  it('tags everybody who is still there when some were deleted meanwhile', async () => {
    const ids = crowd(3)
    deleteContacts([ids[1]])
    expect((await req('POST', '/contacts/tags', { ids: [...ids, ids[0]], add: ['Still here'] })).json.changed).toEqual([ids[0], ids[2]])
    await eventsSettled()
    expect(events.filter(e => e.type === 'contact.tag_added').map(e => e.contactId)).toEqual([ids[0], ids[2]])
    expect(timeline(ids[0])).toContain('Tag added: Still here')
    expect(tagMany(ids, 'Still here', false)).toEqual([ids[0], ids[2]])
    expect(listTags().find(t => t.name === 'Still here')!.contactCount).toBe(0)
    expect(timeline(ids[0])).toContain('Tag removed: Still here')
  })
  it('lets others in between the parts, and tells open tabs about it once', async () => {
    const heard: string[][] = [], stop = onChanged(topics => { heard.push(topics) })
    let between = 0
    const parts = inParts(Array.from({ length: 50 }, (_, i) => i), 10, part => { tagMany([], 'x', true); setImmediate(() => { between++ }); createCompany({ name: `Part ${part[0]}` }); return part.length })
    expect(await parts).toEqual([10, 10, 10, 10, 10])
    expect(between).toBeGreaterThanOrEqual(4)
    await vi.waitFor(() => expect(heard.length).toBe(1))
    expect(heard[0]).toContain('companies')
    stop()
  })
  it('counts who a message reaches the same way for thousands', () => {
    const ids = crowd(6), firm = createCompany({ name: 'Harbor Studio' })
    updateContact(ids[0], { dnd: { sms: true } }); updateContact(ids[1], { phone: null }); updateContact(ids[2], { companyId: firm.id })
    noteConsent(ids[3], { how: 'website', phone: getContact(ids[3]).phone!, info: false, marketing: false })
    expect(checkMany({ ids, channel: 'sms', body: '{{contact.first_name}} {{company.name}} {{contact.job_title | friend}}' })).toMatchObject({ ready: [ids[2], ids[4], ids[5]], optedOut: 1, noAddress: 1, notAgreed: 1, blanks: [{ tag: 'company.name', count: 2 }], example: { body: 'Crowd2 Harbor Studio friend\nReply STOP to opt out.' } })
  })
  it('lists the same name at one company once, not as every pair of them', () => {
    const firm = createCompany({ name: 'Harbor Studio' })
    for (let i = 0; i < 25; i++) createContact({ name: 'Dan Okafor', email: `dan${i}@example.com`, companyId: firm.id })
    expect(findDuplicates()).toEqual([])
    createContact({ name: 'Daniel Okafor', email: 'daniel@example.com', companyId: firm.id })
    expect(findDuplicates().every(g => g.reason === 'Similar name, same company')).toBe(true)
  })
  it('can take back that two people are not the same', () => {
    const ids = ['a', 'b'].map(x => createContact({ name: 'Dan Okafor', email: `${x}@example.com` }).id)
    dismissDuplicates(ids)
    expect(findDuplicates()).toEqual([])
    dismissDuplicates(ids, true)
    expect(findDuplicates()).toHaveLength(1)
  })
})

describe('opportunities', () => {
  it('leaves what is also about the person or the company with them when the deal is deleted', () => {
    const person = createContact({ name: 'Dan Okafor' }), firm = createCompany({ name: 'Harbor Studio' }), deal = createOpportunity({ name: 'Rollout', contactId: person.id })
    const links = { contactId: person.id, opportunityId: deal.id }
    createNote({ ...links, body: 'Wants it by May' }); createNote({ opportunityId: deal.id, body: 'Only about the deal' }); createNote({ opportunityId: deal.id, companyId: firm.id, body: 'About the firm' }); createTask({ ...links, title: 'Call Dan' }); saveFile({ ...links, name: 'offer.txt', data: Buffer.from('hi') })
    deleteOpportunity(deal.id)
    expect([listNotes({ contactId: person.id }), listNotes({ companyId: firm.id }), listTasks({ contactId: person.id }), listFiles({ contactId: person.id })].map(l => l.map(x => x.id).length)).toEqual([1, 1, 1, 1])
    expect(listTasks({ contactId: person.id })[0].opportunityId).toBeNull()
    expect(db.select().from(notes).all().map(n => n.body)).not.toContain('Only about the deal')
    expect(listFiles({ contactId: person.id })[0].contactName).toBe('Dan Okafor')
  })
  it('adds no company when the person typed next to it is here already', () => {
    createContact({ name: 'Dan', email: 'dan@example.com' })
    expect(() => createOpportunity({ name: 'Rollout', contactName: 'dan@example.com', companyName: 'Harbor Studio' })).toThrow('Dan already has that email')
    expect(db.select().from(companies).all()).toEqual([])
  })
})
it('leaves notes about a person with them when their company is deleted', () => {
  const firm = createCompany({ name: 'Harbor Studio' }), person = createContact({ name: 'Dan Okafor', companyId: firm.id })
  createNote({ contactId: person.id, companyId: firm.id, body: 'Both' }); createNote({ companyId: firm.id, body: 'Only the firm' })
  deleteCompany(firm.id)
  expect([listNotes({ contactId: person.id }).map(n => n.body), getContact(person.id).companyId, timeline(person.id)]).toEqual([['Both'], null, ['Contact added', 'Note added']])
  expect(db.select().from(notes).all().map(n => n.body)).not.toContain('Only the firm')
})
it('refuses an email address of a company that is none', () => {
  const c = createCompany({ name: 'Harbor Studio' })
  expect(() => updateCompany(c.id, { email: 'soon' })).toThrow('"soon" is not a valid email address')
  expect(updateCompany(c.id, { email: ' Hi@Example.com ' }).email).toBe('hi@example.com')
})
it('shows whatever a date field holds on a card, instead of failing', async () => {
  const { customText } = await import('../web/src/features/opportunities/deal-card.tsx'), field = { type: 'date' } as CustomField
  expect([customText(field, 'next spring'), customText(field, '2031-03-04'), customText(field, null), customText({ ...field, type: 'checkbox' }, false)]).toEqual(['next spring', 'Mar 4, 2031', '', ''])
})
