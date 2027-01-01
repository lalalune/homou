import Papa from 'papaparse'
import { blocks, companyTargets, contactTargets, ASSIGNED, guessTargets, isDayFirst, ownCells, readCsv, squash, toLines, toRow, type Sheet, type Target } from '../../shared/csv.ts'
import { emailStatusOf, saysEmailStatus } from '../../shared/leads.ts'
import type { Dnd } from '../../shared/types.ts'
import { db, seesAll } from '../db/index.ts'
import { AppError } from '../lib/errors.ts'
import { inParts } from '../lib/parts.ts'
import * as companies from './companies.ts'
import * as bulk from './contact-bulk.ts'
import { listContacts, type ContactQuery } from './contacts.ts'
import { listFields } from './fields.ts'
import { acting, can, team } from './members.ts'

const MOST = 50_000
function sheetOf(csv: string, what: string): Sheet {
  const sheet = readCsv(csv)
  if (!sheet.rows.length) throw new AppError(`There are no ${what} in that file`)
  if (sheet.rows.length > MOST) throw new AppError(`That file has more than 50,000 ${what}. Split it into smaller ones and import them one after the other.`)
  return sheet
}
function readerOf(sheet: Sheet, targets: Target[]) {
  const map = guessTargets(sheet, targets), dayFirst = map.map((_, i) => isDayFirst(sheet.rows, i)), lost = new Map<string, { field: string; count: number; examples: string[] }>()
  const lose = (field: string, value: string) => { const l = lost.get(field) ?? { field, count: 0, examples: [] }; lost.set(field, l); l.count++; if (l.examples.length < 3) l.examples.push(value.slice(0, 40)) }
  return {
    map, lose, read: (cells: string[]) => toRow(cells, map, targets, dayFirst, (t, value) => lose(t.label, value)),
    said: (also: (string | null | undefined)[] = []) => ({ columns: sheet.headers.map((column, i) => ({ column, field: targets.find(t => t.id === map[i])?.label ?? also[i] ?? null })), lost: [...lost.values()] }),
  }
}

const OPTED_OUT = /^dnd|^donot(contact|disturb|e?mail|text|sms|call|phone|market(ing)?)(list)?$|unsubscribed|opt(ed)?out/, NOT_OUT = /^(0|false|no|n|off|none|never|subscribed|opted ?in|active|n\/a|-|https?:.*)$/i, SAYS_NO = /^(unsubscribed|opted[ _-]?out|do[ _]not[ _](contact|disturb|e?mail|text|call))$/i
const WAYS: [keyof Dnd, RegExp][] = [['email', /mail/], ['sms', /text|sms/], ['call', /call|phone/]]
function optOutsOf({ headers }: Sheet) {
  const columns = headers.map(squash).map(name => ({ asks: OPTED_OUT.test(name), way: WAYS.find(([, called]) => called.test(name))?.[0] }))
  return {
    columns, read: (cells: string[]): Dnd => Object.assign({}, ...columns.flatMap(({ asks, way }, i) => { const v = cells[i]; return v && (asks ? !NOT_OUT.test(v) : SAYS_NO.test(v)) ? [way ? { [way]: true } : blocks(v) ?? { all: true }] : [] })),
  }
}
export async function importContactsCsv(csv: string, opts: { tags?: string[]; updateExisting?: boolean; source?: string } = {}) {
  const sheet = sheetOf(csv, 'people'), me = acting(), give = !me || can(me, 'give'), file = readerOf(sheet, contactTargets(listFields('contact'), give)), optOuts = optOutsOf(sheet), checked = sheet.headers.map(saysEmailStatus)
  const whose = new Map(team().filter(p => p.status !== 'left' && p.status !== 'leaving').flatMap(p => [p.name, p.email].flatMap(word => (word ? [[word.trim().toLowerCase(), p.id] as const] : []))))
  const rows = (await inParts(sheet.rows, 500, part => part.map(cells => {
    const { [ASSIGNED]: name, ...row } = file.read(cells), assignedId = name ? whose.get(String(name).trim().toLowerCase()) : undefined, dnd = optOuts.read(cells)
    if (name && !assignedId) file.lose('Assigned to', String(name))
    const emailStatus = checked.includes(true) ? emailStatusOf(Object.fromEntries(sheet.headers.map((h, i) => [h, cells[i]]))) : null
    return { ...row, ...(Object.keys(dnd).length && { dnd }), ...(assignedId && { assignedId }), ...(emailStatus && { emailStatus }) } as Parameters<typeof bulk.importMany>[0]['rows'][number]
  }))).flat()
  const result = await bulk.importMany({ rows, ...opts })
  const also = sheet.headers.map((_, i) => (optOuts.columns[i].asks ? 'Do not contact' : checked[i] ? 'Email status' : null))
  return { ...result, problems: result.problems.map(p => ({ ...p, row: sheet.lines[p.row - 1] })), ...file.said(also) }
}

type Line = { row: number; name: string; reason: string }
export type CompanyCsvImportResult = { added: string[]; updated: string[]; skipped: number; taken: number; left: Line[]; problems: Line[] } & ReturnType<ReturnType<typeof readerOf>['said']>
const BLANK = /^(n\/?a|-+)$/i
export async function importCompaniesCsv(csv: string, opts: { updateExisting?: boolean } = {}): Promise<CompanyCsvImportResult> {
  const sheet = sheetOf(csv, 'companies'), file = readerOf(sheet, companyTargets(listFields('company'))), known = companies.knownCompanies(), at = file.map.indexOf('name')
  const added: string[] = [], updated = new Set<string>(), left: Line[] = [], problems: Line[] = []
  let skipped = 0, taken = 0
  await inParts(sheet.rows, 200, (part, from) => db.transaction(() => part.forEach((raw, i) => {
    const cells = raw.map(v => (BLANK.test(v) ? '' : v)), name = (cells[at] ?? '').slice(0, 500), { domain: written, ...rest } = file.read(cells) as companies.CompanyInput, input = { ...rest, name }
    const line = (reason: string): Line => ({ row: sheet.lines[from + i], name: name || rest.website || written || 'Blank row', reason })
    if (!name) return void problems.push(line('Company needs a name'))
    const site = companies.ownDomain(written) ?? companies.ownDomain(rest.website), same = known.find(name, site), here = same.find(c => seesAll([c.id]))
    if (!here && same.length) { taken++; left.push(line('It is here already, but not with you, so it was left as it is')); return }
    if (here && !opts.updateExisting) { skipped++; left.push(line(`"${here.name}" is here already, so it was left as it is`)); return }
    try {
      const company = here ? companies.changeCompany(here.id, { ...input, domain: site ?? here.site ?? companies.findCompany(here.id)?.domain }) : companies.addCompany({ ...input, domain: site })
      known.learn(company)
      if (!here) added.push(company.id)
      else updated.add(company.id)
    } catch (err) {
      if (!(err instanceof AppError)) throw err
      problems.push(line(err.message))
    }
  })))
  return { added, updated: [...updated], skipped, taken, left, problems, ...file.said() }
}

const write = async <T>(all: T[], lines: (part: T[]) => Record<string, unknown>[]) => `\uFEFF${(await inParts(all, 500, (part, from) => Papa.unparse(lines(part), { escapeFormulae: true, header: !from }))).join('\r\n')}`

export async function exportContactsCsv(q: ContactQuery = {}): Promise<string> {
  const { ids } = listContacts({ cold: 'last', ...q, limit: 1 }), fields = listFields('contact'), people = team()
  return write(ids, part => {
    const some = bulk.withConsent(bulk.pickContacts(part))
    return toLines(some, fields, people).map((line, i) => ({ ...line, 'Email status': some[i].emailStatus, 'Contact ID': some[i].id }))
  })
}

export async function exportCompaniesCsv(q: Pick<companies.CompanyQuery, 'search' | 'projectId' | 'segmentId'> = {}): Promise<string> {
  const fields = listFields('company'), names = new Map(team().map(p => [p.id, p.name]))
  return write(companies.listCompanies(q), part => part.map(c => ({
    id: c.id, name: c.name, website: c.website, domain: c.domain, email: c.email, phone: c.phone, industry: c.industry, description: c.description, address1: c.address1, city: c.city, state: c.state, postal_code: c.postalCode, country: c.country, contacts: c.contactCount, open_value_cents: c.openValueCents,
    ...ownCells(fields, c.custom, names),
  })))
}
