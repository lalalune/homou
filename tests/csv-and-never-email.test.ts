import { beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../server/app.ts'
import { blocklist, companies, contacts, db, sqlite, workflowPeople, workflowRuns } from '../server/db/index.ts'
import { setSetting } from '../server/lib/settings.ts'
import { createCompany, findExistingCompanies, getCompany } from '../server/services/companies.ts'
import { consentOf } from '../server/services/consent.ts'
import { createContact, getContact, mergeContacts } from '../server/services/contacts.ts'
import { exportContactsCsv, importCompaniesCsv } from '../server/services/csv.ts'
import { createField, listFields } from '../server/services/fields.ts'
import { keepExport, listExports } from '../server/services/leads.ts'
import { block, blockedAs, digestOf, isStickyBlocked, listBlocked, unblock } from '../server/services/never-email.ts'
import { createProject } from '../server/services/projects.ts'
import { createSegment } from '../server/services/segments.ts'
import { createWorkflow, publish } from '../server/workflows/store.ts'
import { blockAgain, blockedName } from '../shared/campaigns.ts'
import { readCsv } from '../shared/csv.ts'
import { ADA, ask, KIM, makeTeam, SAM, SETS } from './team-world.ts'

vi.mock('../server/services/mail-domains.ts', () => ({ lookUp: async () => true }))

const call = (method: string, path: string, body?: unknown) => {
  const raw = typeof body === 'string' || body instanceof Uint8Array
  return app.request(`http://localhost:4747/api${path}`, { method, headers: { host: 'localhost:4747', ...(method !== 'GET' && { 'x-crm': '1', 'content-type': raw ? 'text/csv' : 'application/json' }) }, body: body === undefined ? undefined : raw ? body as BodyInit : JSON.stringify(body) }, { door: 'home' })
}
const bring = async (what: 'contacts' | 'companies', file: string | Uint8Array, query = '') => { const res = await call('POST', `/${what}/import-csv${query}`, file); expect(res.status).toBe(200); return await res.json() as any }
const tableOf = (text: string) => { const { headers, rows } = readCsv(text); return rows.map(r => Object.fromEntries(headers.map((h, i) => [h, r[i]]))) }

beforeEach(() => {
  setSetting('practice_mode', true)
  for (const table of [blocklist, contacts, companies]) db.delete(table).run()
  if (!listFields('contact').some(f => f.key === 'lead_score')) createField({ object: 'contact', name: 'Lead score', type: 'number' })
  if (!listFields('company').some(f => f.key === 'fleet_size')) createField({ object: 'company', name: 'Fleet size', type: 'number' })
})

describe('contacts from a CSV file, through the server', () => {
  it('come in the way the screen brings them in, and the answer says what went where', async () => {
    const r = await bring('contacts', [
      'Name,Email,Mobile Phone,Other emails,Birthday,Lead score,Do not contact,Agreed to texts,Favorite color',
      'Ana Lima,ana@csv.example,(415) 555-0141,ana2@csv.example; ana3@csv.example,3/14/1980,42,yes,,Blue',
      'Bo Hale,bo@csv.example,(415) 555-0142,,,"1,200",text,,Red',
      'Cy Orr,cy@csv.example,(415) 555-0143,,,soon,no,Texted STOP,',
    ].join('\n'))
    expect(r).toMatchObject({ skipped: 0, taken: 0, problems: [], lost: [{ field: 'Lead score', count: 1, examples: ['soon'] }] })
    expect(r.columns.filter((c: { field: string | null }) => !c.field)).toEqual([{ column: 'Favorite color', field: null }])
    const [ana, bo, cy] = r.added.map(getContact)
    expect(ana).toMatchObject({ firstName: 'Ana', lastName: 'Lima', phone: '+14155550141', additionalEmails: ['ana2@csv.example', 'ana3@csv.example'], dateOfBirth: '1980-03-14', custom: { lead_score: 42 }, dnd: { all: true } })
    expect([bo.custom.lead_score, bo.dnd, cy.dnd.sms, consentOf(cy.id)?.state]).toEqual([1200, { sms: true }, true, 'stopped'])
  })
  it('never come in as reachable when the file says they opted out, however it says so', async () => {
    const r = await bring('contacts', 'Email,Unsubscribed,Email Opt Out,Do Not Call,Marketing\na1@out.example,2026-05-01 10:00,,,\na2@out.example,,TRUE,0,\na3@out.example,false,No,yes,\na4@out.example,,,,\na4@out.example,yes,,,\na5@out.example,no,,,Unsubscribed\na6@out.example,no,0,false,Subscribed\n')
    expect(r.added.map((id: string) => getContact(id).dnd)).toEqual([{ all: true }, { email: true }, { call: true }, { all: true }, { all: true }, {}])
    expect([r.skipped, r.columns.map((c: { field: string | null }) => c.field)]).toEqual([1, ['Email', 'Do not contact', 'Do not contact', 'Do not contact', null]])
  })
  it('keep every no they gave before', async () => {
    const shy = createContact({ firstName: 'Shy', email: 'shy@out.example', dnd: { email: true } })
    await bring('contacts', 'Email,Do not contact,City\nshy@out.example,no,Oakland\n', '?updateExisting=true')
    await call('POST', '/contacts/import', { rows: [{ email: 'shy@out.example', dnd: { email: false, sms: true } }], updateExisting: true })
    expect(getContact(shy.id)).toMatchObject({ city: 'Oakland', dnd: { email: true, sms: true } })
  })
  it('keep their accents from a file Excel saved the old way, and a problem names the line of the spreadsheet', async () => {
    const r = await bring('contacts', new Uint8Array(Buffer.from('Name,Email\nJosé Díaz,jose@out.example\n\nEve,not an address\n', 'latin1')))
    expect(getContact(r.added[0]).name).toBe('José Díaz')
    expect(r.problems).toMatchObject([{ row: 4, name: 'Eve' }])
  })
})

describe('contacts as a CSV file, from the server', () => {
  it('have everybody in them, with who opted out, and nothing a spreadsheet would run', async () => {
    const cold = createContact({ firstName: '=HYPERLINK("https://evil.example")', email: 'formula@export.example', type: 'cold', dnd: { all: true }, additionalEmails: ['second@export.example'], custom: { lead_score: 7 } })
    createContact({ firstName: 'Warm', email: 'warm@export.example' })
    const bytes = new Uint8Array(await (await call('GET', '/contacts/export.csv')).arrayBuffer()), text = new TextDecoder().decode(bytes)
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(text).toContain('\'=HYPERLINK')
    expect(tableOf(text)).toMatchObject([{ 'First name': 'Warm', 'Do not contact': '' }, { Email: 'formula@export.example', Type: 'cold', 'Do not contact': 'yes', 'Other emails': 'second@export.example', 'Lead score': '7', 'Contact ID': cold.id }])
  })
  it('can be more than SQLite takes values at once, and others get their turn meanwhile', async () => {
    sqlite.exec(`with recursive n(i) as (select 1 union all select i + 1 from n where i < 33000) insert into contacts (id, first_name, email, created_at, updated_at) select 'many-' || i, 'Many', 'many' || i || '@export.example', i, i from n`)
    let turns = 0, going = true
    const beat = () => { turns++; if (going) setImmediate(beat) }
    setImmediate(beat)
    const text = await exportContactsCsv()
    going = false
    expect(text.split('\r\n')).toHaveLength(33_001)
    expect(turns).toBeGreaterThan(30)
  })
})

describe('companies in a CSV file', () => {
  it('are only the same one with the same name, or a website of their own and a name that fits', async () => {
    const acme = createCompany({ name: 'Acme Plumbing', website: 'https://www.facebook.com/acme' }), harbor = createCompany({ name: 'Harbor Bio', website: 'https://harbor-bio.example' })
    const r = await bring('companies', 'Name,Website,Phone\nBeta Roofing,https://facebook.com/beta,(415) 555-0151\nGamma Tools,N/A,\nDelta Tools,N/A,\nHarbor Bio Inc,harbor-bio.example/about,\nOther Firm,https://harbor-bio.example,\nACME plumbing,,\n,https://nobody.example,\n')
    expect(r.added.map((id: string) => getCompany(id).name)).toEqual(['Beta Roofing', 'Gamma Tools', 'Delta Tools', 'Other Firm'])
    expect(r).toMatchObject({ updated: [], skipped: 2, taken: 0, left: [{ row: 5, name: 'Harbor Bio Inc' }, { row: 7, name: 'ACME plumbing' }], problems: [{ row: 8, reason: 'Company needs a name' }] })
    expect([getCompany(acme.id).name, getCompany(harbor.id).name, getCompany(r.added[1]).domain]).toEqual(['Acme Plumbing', 'Harbor Bio', null])
  })
  it('change what the file says and empty nothing', async () => {
    const acme = createCompany({ name: 'Acme Plumbing', phone: '(415) 555-0150' }), harbor = createCompany({ name: 'Harbor Bio', website: 'https://harbor-bio.example', industry: 'Biotech' })
    const r = await bring('companies', 'Name,Website,Industry,Fleet size\nHarbor Bio,https://linktr.ee/harbor,N/A,\nacme plumbing,,Plumbing,12\n', '?updateExisting=true')
    expect(r).toMatchObject({ added: [], updated: [harbor.id, acme.id], problems: [] })
    expect(getCompany(harbor.id)).toMatchObject({ website: 'https://linktr.ee/harbor', domain: 'harbor-bio.example', industry: 'Biotech' })
    expect(getCompany(acme.id)).toMatchObject({ phone: '+14155550150', industry: 'Plumbing', custom: { fleet_size: 12 } })
  })
  it('go out and come back to where they belong, also two with one name', async () => {
    const two = ['Oakland', 'Albany'].map((city, i) => createCompany({ name: 'Smile Dental', website: `https://smile-${i}.example`, city, custom: { fleet_size: i + 1 } }))
    const text = await (await call('GET', '/companies/export.csv?search=Smile')).text()
    expect(tableOf(text).map(r => [r.name, r.city, r['Fleet size']])).toEqual(expect.arrayContaining([['Smile Dental', 'Oakland', '1'], ['Smile Dental', 'Albany', '2']]))
    expect(await bring('companies', text, '?updateExisting=true')).toMatchObject({ added: [], problems: [] })
    expect(two.map(c => getCompany(c.id).city)).toEqual(['Oakland', 'Albany'])
  })
  it('leave the CRM free for others while a long one runs, and too long a one is refused', async () => {
    let turns = 0, going = true
    const beat = () => { turns++; if (going) setImmediate(beat) }
    setImmediate(beat)
    const r = await importCompaniesCsv(`Name\n${Array.from({ length: 900 }, (_, i) => `Long ${i}`).join('\n')}`)
    going = false
    expect([r.added.length, turns > 2]).toEqual([900, true])
    await expect(importCompaniesCsv(`Name\n${'Too many\n'.repeat(50_001)}`)).rejects.toThrow(/more than 50,000 companies/)
  })
  it('are found by their website among many that only look like it', () => {
    const add = sqlite.prepare('insert into companies (id, name, website, created_at, updated_at) values (?, ?, ?, 1, 1)')
    for (let i = 0; i < 30; i++) add.run(`near-${i}`, `Near ${i}`, `https://near${i}on.example`)
    add.run('exact', 'Exact', 'https://www.on.example/home')
    expect(findExistingCompanies({ website: 'on.example' }).map(c => c.id)).toEqual(['exact'])
  })
})

describe('the never-email list', () => {
  it('shows a hidden entry in words, and Undo puts exactly that one back', async () => {
    await call('POST', '/blocklist', { digest: digestOf('hidden@park.example'), reason: 'unsubscribed' })
    const [row] = listBlocked()
    expect(blockedName(row)).toBe('Hidden address or domain')
    unblock(row.id)
    expect(blockedAs('hidden@park.example')).toBeNull()
    expect((await call('POST', '/blocklist', blockAgain(row))).status).toBe(200)
    expect(blockedAs('Hidden@Park.example')).toBe('unsubscribed')
    block(['dana@park.example'], 'unsubscribed')
    const dana = listBlocked().find(b => b.value === 'dana@park.example')!
    unblock(dana.id)
    await call('POST', '/blocklist', blockAgain(dana))
    expect([blockedName(dana), blockedAs('dana@park.example')]).toEqual(['dana@park.example', 'unsubscribed'])
  })
  it('knows an address in every spelling, by its own name, its domain and as a hidden one', () => {
    db.insert(blocklist).values({ value: 'Raw@Old.example' }).run()
    block(['dana@mixed.example', 'firm.example'], 'manual', { digests: [digestOf('hashed.example')] })
    expect(['Raw@Old.example', ' DANA@Mixed.Example ', 'x@mail.firm.example', 'x@eu.Hashed.example', 'x@other.example'].map(blockedAs)).toEqual(['manual', 'manual', 'manual', 'manual', null])
  })
  it('is asked for one address at a send, and not read from end to end', () => {
    isStickyBlocked('first@send.example')
    const asked = vi.spyOn(sqlite, 'prepare')
    expect(isStickyBlocked('second@send.example')).toBeNull()
    expect(asked).not.toHaveBeenCalled()
    asked.mockRestore()
  })
  it('keeps who is blocked for good when an automation goes from practice to real', () => {
    const [dana, ben] = ['dana', 'ben'].map(name => createContact({ firstName: name, email: `${name}@real.example`, dnd: { email: true } }))
    const w = publish(createWorkflow({ name: 'Notes', graph: { triggers: [{ id: 't', type: 'contact_created', config: {} }], steps: [{ id: 'note', type: 'add_note', config: { body: 'Hi' } }] } }).id, { practice: true })
    for (const c of [dana, ben]) {
      block([c.email!], 'unsubscribed')
      const run = db.insert(workflowRuns).values({ workflowId: w.id, versionId: w.versionId!, contactId: c.id, status: 'removed', outcome: 'unsubscribed' }).returning().get()
      db.insert(workflowPeople).values({ workflowId: w.id, contactId: c.id, runId: run.id }).run()
    }
    block([dana.email!], 'competitor_conflict', { sticky: true })
    publish(w.id, { practice: false })
    expect([isStickyBlocked(dana.email!), blockedAs(ben.email!)]).toEqual(['competitor_conflict', null])
  })
  it('counts hidden entries in a file under "Find leads"', () => {
    block([], 'manual', { digests: [digestOf('ana@lead.example')] })
    const file = keepExport({ name: 'leads.csv', data: Buffer.from('First Name,Last Name,Email\nAna,Ruiz,Ana@lead.example\nBo,Hale,bo@lead.example\n') })
    expect(listExports().find(f => f.id === file.id)).toMatchObject({ rows: 2, blocked: 1 })
  })
})

describe('two contacts that become one', () => {
  it('keep the project and the segment', () => {
    const [mine, theirs] = ['Clinic software', 'Roofing'].map(name => createProject({ name })), segment = createSegment({ name: 'Dentists', projectId: theirs.id })
    const pair = (more: object) => [createContact({ firstName: 'Old', ...more }), createContact({ firstName: 'New', projectId: theirs.id, segmentId: segment.id })]
    const [blank, one] = pair({}), [has, other] = pair({ projectId: mine.id })
    expect(mergeContacts(blank.id, one.id)).toMatchObject({ projectId: theirs.id, segmentId: segment.id })
    expect(mergeContacts(has.id, other.id)).toMatchObject({ projectId: mine.id, segmentId: segment.id })
  })
})

describe('a CSV file in a team', () => {
  it('changes nothing that belongs to somebody else, and gives people to whom it names', async () => {
    makeTeam()
    const file = (text: string) => new TextEncoder().encode(text), json = async (res: Promise<Response>) => await (await res).json() as any
    const r = await json(ask(KIM, 'POST', '/companies/import-csv?updateExisting=true', file('Name,Website,Phone\nSammarker Works,https://sammarker.example.com,(415) 555-0199\nKimmarker Works,,(415) 555-0198\n')))
    expect(r).toMatchObject({ added: [], updated: [SETS.kim.company], taken: 1, left: [{ row: 2, name: 'Sammarker Works' }] })
    expect([getCompany(SETS.sam.company).phone, getCompany(SETS.kim.company).phone]).toEqual([null, '+14155550198'])
    const people = await json(ask(ADA, 'POST', '/contacts/import-csv', file('Name,Email,Owner\nAva Stone,ava@team.example,Sam Rivera\nIda Falk,ida@team.example,Somebody Else\n')))
    expect([getContact(people.added[0]).assignedId, people.lost]).toEqual([SAM, [{ field: 'Assigned to', count: 1, examples: ['Somebody Else'] }]])
    const seen = await (await ask(KIM, 'GET', '/contacts/export.csv')).text()
    expect(seen).toContain('Kimmarker')
    expect(seen).not.toContain('Sammarker')
  })
})
