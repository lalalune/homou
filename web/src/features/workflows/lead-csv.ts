import { importTargets, isDayFirst, toRow, type Sheet, type Target } from '@shared/csv'
import type { PersonRow } from '@shared/campaigns'
import { emailStatusOf, saysEmailStatus } from '@shared/leads'
import { VAR, varKey } from './email-text'

/** Headings that lead platforms use on top of the ones every import knows: Apollo, A-Leads, Instantly, Sales Navigator tools. */
const MORE: Record<string, string> = {
  name: 'personname leadname prospectname', firstName: 'contactfirstname personfirstname', lastName: 'contactlastname personlastname',
  email: 'businessemail verifiedemail professionalemail companyemailaddress leademail emailaddress1', additionalEmails: 'secondaryemail tertiaryemail personalemails',
  phone: 'workdirectphone directphone directdial mobilephone1 phonenumber1 personphone', additionalPhones: 'homephone corporatephone companyphone companyphonenumber hqphone',
  companyName: 'companynameforemails cleanedcompanyname currentcompany employer accountcompany', jobTitle: 'jobtitle1 currenttitle headline designation', website: 'companydomain domain companyurl organizationwebsite companywebsiteurl websiteurl',
  source: '', city: 'personcity contactcity', state: 'personstate contactstate', country: 'personcountry contactcountry', address1: 'companyaddress companystreet',
}
/** Which of these headings wins when a file has several, such as "Company" next to "Company Name for Emails". */
const BEST = ['companynameforemails', 'cleanedcompanyname', 'verifiedemail']
const LINKED = ['type', 'dnd', 'tags', 'source']
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
/** The contact fields a lead file can fill. Tags and the like stay columns: "Type" or "Lists" in a lead file is not what the CRM means by it. */
export const leadTargets = (fields: Parameters<typeof importTargets>[0]): Target[] => importTargets(fields).filter(t => !LINKED.includes(t.id)).map(t => ({ ...t, names: [...t.names, ...(MORE[t.id]?.split(' ').filter(Boolean) ?? [])] }))

export type Goes = string | null
/** Where each column goes: a contact field, a tag of its own ("lead.company_size"), or nowhere when it is empty. */
export function planColumns({ headers, rows }: Sheet, targets: Target[]): Goes[] {
  const seen = headers.map((_, i) => rows.slice(0, 200).some(r => r[i])), used = new Map<string, number>()
  const find = (h: string) => targets.find(t => t.names.includes(squash(h)))
  headers.forEach((h, i) => {
    const t = seen[i] && find(h)
    if (t && (!used.has(t.id) || (BEST.includes(squash(h)) && !BEST.includes(squash(headers[used.get(t.id)!]))))) used.set(t.id, i)
  })
  // A file without a heading that says so still shows which column holds the addresses.
  if (!used.has('email')) { const i = headers.findIndex((_, i) => { const values = rows.slice(0, 50).map(r => r[i]).filter(Boolean); return values.length > 0 && values.filter(v => /^\S+@\S+\.\S+$/.test(v)).length > values.length / 2 }); if (i >= 0) { for (const [id, at] of used) if (at === i) used.delete(id); used.set('email', i) } }
  const by = new Map([...used].map(([id, i]) => [i, id])), keys = new Set<string>()
  return headers.map((h, i) => {
    if (!seen[i]) return null
    const target = by.get(i)
    if (target) return target
    let key = varKey(h), n = 2
    while (keys.has(key)) key = `${varKey(h)}_${n++}`
    keys.add(key)
    return `${VAR}${key}`
  })
}
/** The file as people to add. Two columns never write to the same place. */
export function toLeads(sheet: Sheet, plan: Goes[], targets: Target[]): PersonRow[] {
  const checked = sheet.headers.some(saysEmailStatus), dayFirst = plan.map((_, i) => isDayFirst(sheet.rows, i)), map = plan.map(p => (p?.startsWith(VAR) ? null : p))
  return sheet.rows.map(cells => {
    const row: PersonRow = toRow(cells, map, targets, dayFirst), vars = Object.fromEntries(plan.flatMap((p, i) => (p?.startsWith(VAR) && cells[i] ? [[p.slice(VAR.length), cells[i].slice(0, 2000)]] : [])))
    const emailStatus = checked ? emailStatusOf(Object.fromEntries(sheet.headers.map((h, i) => [h, cells[i]]))) : null
    return { ...row, ...(Object.keys(vars).length && { vars }), ...(emailStatus && { emailStatus }) }
  })
}
/** What merge tags read for someone who is only in the file so far. */
export function asRecord(row: PersonRow): Record<string, any> {
  const first = String(row.firstName ?? String(row.name ?? '').split(' ')[0] ?? ''), last = String(row.lastName ?? String(row.name ?? '').split(' ').slice(1).join(' '))
  return {
    contact: { first_name: first, last_name: last, name: row.name || [first, last].filter(Boolean).join(' '), email: row.email, phone: row.phone, company_name: row.companyName, job_title: row.jobTitle, website: row.website, city: row.city, state: row.state, country: row.country, postal_code: row.postalCode, address1: row.address1, ...(row.custom as object | undefined) },
    company: { name: row.companyName, website: row.website }, lead: row.vars ?? {},
  }
}
