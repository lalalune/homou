import { createCipheriv, createHmac, randomBytes } from 'node:crypto'
import { TZDate } from '@date-fns/tz'
import { format } from 'date-fns'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { bookingHtml, peopleToChoose } from '../../cloud/booking-page.ts'
import { bookingFields, guestText, phoneQuestion, waitsForMeet, type AppointmentNews, type BookingDoc, type BookingEvent, type LiveGoogle, type PublicCalendar, type PublicHost } from '../../shared/booking.ts'
import { eventIdFor, joinBusy, openSlots, openWith, type Turn } from '../../shared/slots.ts'
import { FIRST_ID } from '../../shared/team.ts'
import { ANY_VALUE } from '../../shared/workflows.ts'
import type { Appointment, AppointmentView, Calendar, ContactView, WorkflowRun } from '../../shared/types.ts'
import { db, googleEvents, workflows, workflowVersions, withDeleted } from '../db/index.ts'
import { currentActor, onEvent, onTopics, runAs } from '../lib/bus.ts'
import { duty } from '../lib/duty.ts'
import { AppError, needs, notConnected } from '../lib/errors.ts'
import { render } from '../lib/merge.ts'
import { formatPhone, normalizePhone } from '../lib/phone.ts'
import { getAccount, getSetting, setSecret, setSetting } from '../lib/settings.ts'
import { liveCalendar, onPulled, onPush } from '../providers/cloud-hooks.ts'
import { cloudReady, cloudUrl, customerAddress, hasWorkerSecret, queuePush, setWorkerSecret } from '../providers/cloud.ts'
import { providerOf, SMTP_SUPPORTED } from '../providers/email-adapter.ts'
import { accountIds, call, GoogleError, inAccount, isConnected, MAIN, mainAccount, signInLink, state, urls } from '../providers/google-auth.ts'
import { homeCalendar, homeFor } from '../providers/google-calendar.ts'
import { goesLater } from '../providers/google.ts'
import { emailProvider, everyday, mailSender, smsProvider } from '../providers/index.ts'
import { mailboxState } from '../providers/mailbox-keys.ts'
import { testProvider } from '../providers/test.ts'
import { setFields } from '../workflows/fields.ts'
import { notify } from './activity.ts'
import { appointmentRecord, bookAppointment, bookedTimes, bookingOf, busyEvents, conflictsFor, conflictsOf, findAppointment, freeSlots, getAppointment, getBookingRules, hostsOf, listAppointments, listCalendars, listGoogleCalendars, MAIN_CALENDAR, manageTokenOf, pickHosts, placeOf, seatsOf, slotRules, standings, teamOf, updateAppointment, workHours, zoneName } from './calendars.ts'
import { noteAsked } from './consent.ts'
import { createContact, findByAddress, findContact, updateContact } from './contacts.ts'
import { buildContext, inWords, personRecord } from './context.ts'
import { alone, memberOf, nameOf, personForNew, team } from './members.ts'
import { sendMessage } from './messages.ts'
import { createOpportunity, listOpportunities } from './opportunities.ts'
import { addTag, listTags } from './tags.ts'
import { bookingConsent, consentLinks } from './widget.ts'
import { anybody, comeBack, isDeleted } from './trash.ts'

const DAY = 86_400_000
const DEAD: Appointment['status'][] = ['cancelled', 'invalid']

// ---- Links ----

const KEY = 'booking_key'
function linkKey() {
  const saved = getSetting<string>(KEY)
  if (saved) return Buffer.from(saved, 'base64')
  const key = randomBytes(32)
  setSecret(KEY, key.toString('base64'))
  return key
}
/** Who a link is for, so the form is filled in already. Nobody can read or change it, and the same person always gets the same one. `host`: the code of the teammate who has them. */
export function personalPart(c: Pick<ContactView, 'id' | 'firstName' | 'lastName' | 'email'>, host?: string) {
  const name = `${c.firstName} ${c.lastName}`.trim().slice(0, 80)
  // The email is enough to find them again. Leaving out the id keeps the link short enough for a text.
  const plain = Buffer.from([name, c.email ?? '', ...(c.email ? (host ? [''] : []) : [c.id]), ...(host ? [host] : [])].join('\n')), key = linkKey()
  const start = createHmac('sha256', key).update(plain).digest().subarray(0, 8)
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.concat([start, Buffer.alloc(4)]), { authTagLength: 8 })
  return Buffer.concat([start, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}
type Person = Parameters<typeof personalPart>[0] & { assignedId?: string | null }
export function bookingLink(cal: Calendar, contact?: Person | null): { url: string | null; reason?: 'off' | 'not_connected' } {
  if (!cal.active || !bookingOf(cal).on) return { url: null, reason: 'off' }
  if (!cloudUrl()) return { url: null, reason: 'not_connected' }
  // The page cannot look up whose they are, and offers that person first.
  const t = cal.team, host = contact?.assignedId && t?.mode === 'shared' && t.assignedFirst && !alone() ? memberOf(contact.assignedId)?.short : undefined
  return { url: `${customerAddress()}/b/${cal.slug}${contact && duty.mine() ? `?c=${personalPart(contact, host)}` : ''}` }
}
/** For {{booking.<slug>}}. Blank while nobody can open it. */
export const bookingLinks = (contact?: Person | null): Record<string, string> =>
  cloudUrl() ? Object.fromEntries(listCalendars().flatMap(c => { const { url } = bookingLink(c, contact); return url ? [[c.slug, url]] : [] })) : {}
/** The booking page of one teammate: a type that is with nobody else. Null: there is none that people can open. */
export function bookingLinkOf(memberId: string): string | null {
  for (const c of listCalendars()) if ((c.team ? c.team.people !== 'everyone' && c.team.people.length === 1 && c.team.people[0].id === memberId : memberId === FIRST_ID)) { const { url } = bookingLink(c); if (url) return url }
  return null
}
const can = (a: Pick<Appointment, 'calendarId'>) => bookingOf(listCalendars().find(c => c.id === a.calendarId) ?? { booking: {} })
/** Where the person moves or cancels their appointment themselves. Null when that is not possible. */
export function manageUrl(a: Pick<Appointment, 'id' | 'calendarId' | 'contactId' | 'manageToken'>) {
  const { allowReschedule, allowCancel } = can(a)
  return cloudUrl() && a.contactId && (allowReschedule || allowCancel) ? `${customerAddress()}/m/${manageTokenOf(a)}` : null
}
/** What the invitation says, for the person who is invited. */
export function guestNote(a: Parameters<typeof manageUrl>[0]) { const url = manageUrl(a); return url ? guestText(url, can(a)) : '' }
/** Someone may book with another address than the one we have for them. The invitation goes to the one they typed. */
export const guestEmail = (a: Pick<Appointment, 'source' | 'answers'>) => (a.source === 'booking' ? a.answers?.find(x => x.label === 'Email')?.value : undefined)

// ---- What the public page knows ----

const SEEN = 'booking_seen'
type Seen = Record<string, { rev: number; until: number }>
const seen = () => getSetting<Seen>(SEEN) ?? {}
const markSeen = (id: string, rev: number, until: number) => setSetting(SEEN, { ...Object.fromEntries(Object.entries(seen()).filter(([, s]) => s.until > Date.now() - 7 * DAY)), [id]: { rev, until } })

/** Whether Google knows about the appointments of somebody, and so sends the invitations. */
const googleTells = (memberId: string | null = FIRST_ID) => !!homeCalendar(memberId)
/** Where it is, as guests read it. No link comes without Google Calendar, so then nobody is told to wait for one. */
const placeFor = (a: Pick<Appointment, 'location' | 'assignedId'>) => (waitsForMeet(a.location) && !googleTells(a.assignedId) ? '' : a.location ?? '')
/** Nothing is promised while Google waits for the owner to sign in again. */
const signedIn = (id: string) => !inAccount(id, state).problem
function sendsEmail() {
  const id = everyday(), at = providerOf(id), { trouble } = mailboxState(id)
  if (at === 'google') return accountIds().length > 0 && signedIn(mainAccount())
  return (at !== 'smtp' || SMTP_SUPPORTED) && mailSender(id).connected() && !(trouble?.way === 'out' && trouble.fix)
}
const confirms = (ids: string[] = [FIRST_ID]): BookingDoc['confirms'] => {
  const homes = ids.map(id => homeCalendar(id)?.accountId)
  return homes.every(id => id !== undefined) ? (homes.every(id => (liveCalendar.on() && id === liveAccount()) || signedIn(id)) ? 'google' : null) : sendsEmail() ? 'email' : null
}

const CONTACT_TAG = /(\{\{\s*contact\.(?:name|first_name|last_name|email|phone)\s*(?:\|[^}]*)?\}\})/
/** Written with the name of a teammate in it, who is only known once somebody booked. */
const HOST_TAG = /\{\{\s*host\./
/** Who a type is with, as the page knows them: a short code, when they work and what blocks their time. Never an id, and a name only when guests may choose. */
function publicTeam(cal: Calendar): PublicCalendar['team'] {
  const { mode, shareBy, assignedFirst, keepPerson, guestPicks } = teamOf(cal), pick = guestPicks && mode === 'shared'
  const known = ({ id, ...turn }: Turn): PublicHost => {
    const p = memberOf(id)!, place = placeOf(cal, id)
    return { id: p.short, ...turn, ...workHours(p), conflicts: conflictsFor(cal, id), home: homeFor({ calendarId: cal.id, assignedId: id })?.id ?? null, ...(pick && { name: p.name }), ...(place && { place }) }
  }
  const people = standings(cal), given = new Set(listAppointments({ calendarId: cal.id, upcoming: true }).map(a => a.assignedId ?? FIRST_ID)), others = [...given].filter(id => memberOf(id) && !people.some(p => p.id === id))
  return { mode, shareBy, assignedFirst, keepPerson, guestPicks: pick, people: people.map(known), ...(others.length && { others: others.map(id => known({ id, share: 0, priority: 2, given: 0, at: 0 })) }) }
}
export function publicCalendar(cal: Calendar): PublicCalendar {
  const hosts = alone() ? [FIRST_ID] : hostsOf(cal).map(h => h.id), tells = hosts.every(id => googleTells(id)), told = confirms(hosts)
  const b = bookingOf(cal), ctx = { ...inWords(buildContext()), calendar: { name: cal.name }, ...(!alone() && { host: personRecord(memberOf(hosts.length === 1 ? hosts[0] : null)) }) }
  const followed = listGoogleCalendars().filter(g => g.on).map(g => g.id), team = alone() ? undefined : publicTeam(cal)
  return {
    slug: cal.slug, on: b.on && cal.active, name: b.headline?.trim() || cal.name, description: cal.description ?? '', rules: slotRules(cal),
    // Without Google Calendar there is no Meet link, so the page does not promise one.
    place: cal.locationType === 'google_meet' && !tells ? 'custom' : cal.locationType, placeText: cal.locationType === 'custom' ? cal.locationValue ?? '' : '', fields: bookingFields(b.fields, cal.locationType),
    thanks: b.thanks ?? '', redirectUrl: b.redirectUrl ?? '',
    // A type that was turned off offers no times, but what is booked stays and can be cancelled.
    allowReschedule: b.allowReschedule && cal.active, allowCancel: b.allowCancel, autoConfirm: cal.autoConfirm,
    title: cal.titleTemplate.split(CONTACT_TAG).map((part, i) => (i % 2 ? part : render(part, ctx))).join('').trim() || cal.name,
    conflicts: team ? team.people[0]?.conflicts ?? [] : conflictsOf(cal) ?? followed, home: team ? team.people[0]?.home ?? null : tells ? cal.googleCalendarId ?? homeCalendar()!.id : null,
    ...(team && { team }), ...(told !== confirms() && { confirms: told }),
  }
}
/** The page as visitors see it, with today's open times, for looking at in settings. */
export function bookingPreview(cal: Calendar, show: string | undefined, nonce: string) {
  const p = publicCalendar(cal), { businessName, ownerName, timezone } = getAccount(), now = Date.now(), consent = bookingConsent(), asked = phoneQuestion(p.fields)
  return bookingHtml({
    mode: 'preview', api: '', show: show === 'form' || show === 'done' ? show : 'pick', business: businessName || ownerName, timezone, confirms: p.confirms === undefined ? confirms() : p.confirms, minutes: cal.durationMin, people: peopleToChoose(p),
    name: p.name, description: p.description, place: p.place, placeText: p.placeText, fields: p.fields, thanks: p.thanks, redirectUrl: '', autoConfirm: p.autoConfirm,
    times: { slots: freeSlots(cal.id, now, now + cal.maxDaysAhead * DAY), from: now, until: Number.MAX_SAFE_INTEGER }, ...(consent && asked && { consent: { phone: asked.id, legal: consent.legal, texts: consent.texts, links: consentLinks(), seal: '' } }),
  }, nonce)
}
/**
 * "Test it" in the settings books through the real page, on a calendar that is only there while the test runs. It is open around the
 * clock, a year from now, goes into no other calendar, and what is booked on it is never an appointment here.
 */
export const TRY = { id: 'connection-test', on: false, seen: new Set<BookingEvent['action']>() }
const tryCalendar = (timezone: string): PublicCalendar => ({
  slug: TRY.id, on: true, name: 'Connection test', description: '', place: 'custom', placeText: '', fields: [], thanks: '', redirectUrl: '', allowReschedule: false, allowCancel: true, autoConfirm: true, title: 'Connection test', conflicts: [], home: null,
  rules: { id: TRY.id, timezone, durationMin: 5, intervalMin: 5, bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, maxDaysAhead: 366, perSlot: 1, dailyLimit: null, daysOff: [], availability: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map(d => [d, [{ start: '00:00', end: '23:59' }]])) },
})
export function bookingDoc(): BookingDoc {
  const { businessName, ownerName, timezone } = getAccount(), all = listCalendars()
  const from = Date.now() - 2 * DAY, to = Date.now() + (Math.max(...all.map(c => c.maxDaysAhead)) + 3) * DAY
  const taken: Record<string, { startAt: number; endAt: number }[]> = {}, codes = alone() ? null : new Map(team().map(p => [p.id, p.short]))
  for (const e of busyEvents(from, to)) (taken[e.calendarId ?? MAIN_CALENDAR] ??= []).push(e)
  return {
    business: businessName || ownerName, timezone, key: linkKey().toString('base64'), calendars: [...all.map(publicCalendar), ...(TRY.on ? [tryCalendar(timezone)] : [])],
    appointments: bookedTimes(from, to).sort((a, b) => a.startAt - b.startAt).map(({ appt: a, who, ...times }) => ({
      ...times, ...(codes && { who: who.flatMap(id => codes.get(id) ?? []) }), id: a.contactId ? a.id : '', token: a.contactId ? manageTokenOf(a) : '', status: a.status === 'unconfirmed' ? 'unconfirmed' : 'confirmed', place: a.contactId ? placeFor(a) : '',
    })),
    seen: Object.fromEntries(Object.entries(seen()).map(([id, s]) => [id, s.rev])),
    busy: Object.fromEntries(Object.entries(taken).map(([id, times]) => [id, joinBusy(times).map((b): [number, number] => [b.startAt, b.endAt])])),
    google: liveCalendar.on() ? Object.fromEntries(listGoogleCalendars().filter(g => g.accountId === liveAccount()).map(g => [g.id, g.calendarId])) : {},
    confirms: confirms(), ...(getBookingRules().listPage && { list: true as const }), consent: bookingConsent(),
  }
}

// ---- What happened there ----

const when = (ms: number, timezone: string) => format(new TZDate(ms, timezone), 'EEEE, MMMM d, h:mm a')
const here = (ms: number) => when(ms, getAccount().timezone)
const knownZone = (timezone: string) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone } catch { return getAccount().timezone } }

/** The person who booked: found by email, or by the personal link they came through or their phone number, or new. `whose`: whose somebody new is. */
function guestOf(e: BookingEvent & { action: 'booked' }, phone: string | null, whose: () => Partial<Pick<ContactView, 'assignedId'>>): ContactView {
  const why = 'They booked a time with you', found = anybody({ email: e.email })
  if (found) return comeBack(found.id, why)
  const { known } = e, sent = known && (known.id ? withDeleted(() => findContact(known.id)) : anybody({ email: known.email }))
  // Someone else may use a link that was passed on, or share a phone. The same name with another address is the same person.
  const same = [sent, phone ? anybody({ phone }) : null].find(c => c && `${c.firstName} ${c.lastName}`.trim().toLowerCase() === e.name.trim().toLowerCase())
  if (same) return updateContact(comeBack(same.id, why).id, same.email ? { additionalEmails: [...same.additionalEmails, e.email] } : { email: e.email })
  return createContact({ name: e.name, email: e.email, type: 'lead', source: 'Booking page', timezone: knownZone(e.timezone), ...whose() })
}
/** Answers that belong to a field go there too. One that does not fit stays with the appointment and holds up nothing. */
function saveAnswers(contact: ContactView, cal: Calendar, answers: { id: string; value: string }[]) {
  const fields = new Map(bookingFields(bookingOf(cal).fields, cal.locationType).map(f => [f.id, f]))
  const values: Record<string, string> = {}, save = (v: typeof values) => { setFields({ contactId: contact.id } as WorkflowRun, v) }
  const quietly = (job: () => void) => { try { job(); return true } catch (err) { if (!(err instanceof AppError)) throw err; return false } }
  for (const { id, value } of answers) {
    const path = fields.get(id)?.saveTo
    if (!path?.startsWith('contact.') || !value) continue
    // The number we have stays the first one. The same number written another way is not a second one.
    if (path !== 'contact.phone' || !contact.phone) values[path] = value
    else if (![contact.phone, ...contact.additionalPhones].includes(normalizePhone(value) ?? '')) quietly(() => updateContact(contact.id, { additionalPhones: [...contact.additionalPhones, value] }))
  }
  // Together it is one line in their history. When one of them does not fit, the others still go in.
  if (Object.keys(values).length && !quietly(() => save(values))) for (const [path, value] of Object.entries(values)) quietly(() => save({ [path]: value }))
}
/** What a booking runs into on this computer, in words. The page only knew what it was last told. `who`: whom of the team it is with. */
function clashOf(cal: Calendar, a: { id: string; startAt: number; endAt: number }, who: string[] | null): string | null {
  const { startAt, endAt } = a, own = eventIdFor(a.id), only = who ? who.flatMap(id => conflictsFor(cal, id)) : conflictsOf(cal)
  const booked = bookedTimes(startAt - 2 * DAY, endAt + 2 * DAY, a.id).filter(b => !who || b.who.some(id => who.includes(id))), busy = busyEvents(startAt - 2 * DAY, endAt + 2 * DAY).filter(e => !e.id.endsWith(own) && (!only || only.includes(e.calendarId ?? MAIN_CALENDAR)))
  const rules = { ...slotRules(cal), minNoticeMin: 0, maxDaysAhead: 9_999, durationMin: Math.round((endAt - startAt) / 60_000) }
  if (who ? openWith(rules, seatsOf(cal, who, startAt - 2 * DAY, endAt + 2 * DAY, own), true, booked, startAt, startAt, startAt).size : openSlots(rules, { booked, busy }, startAt, startAt, startAt).includes(startAt)) return null
  const overlaps = (t: { startAt: number; endAt: number }) => t.startAt < endAt && t.endAt > startAt
  // What is in somebody's own calendar is only for them to read.
  const event = busy.find(overlaps), other = booked.find(overlaps)?.appt.title ?? (event && who && who.length > 1 ? 'something in the calendar of one of you' : event?.title)
  return other ? `At the same time as ${other}` : 'Outside your open hours now, or too close to something else'
}
const tell = (title: string, a: Pick<AppointmentView, 'id' | 'contactName' | 'contactId' | 'assignedId' | 'withIds'>, ...lines: (string | null | false)[]) => notify(title, { to: withOf(a), kind: 'meeting', about: a.contactId, body: lines.filter(Boolean).join('. '), link: `/calendar?appointment=${a.id}`, who: a.contactName ?? '', ...(!ACT.test(title) && { group: 'bookings' }) })
/** These want something from the owner, so they never disappear into a sum. */
const ACT = /taken$| asks for | tried to move | did not get | gave the number of /

const memberByCode = (code: string | undefined) => (code ? team().find(p => p.short === code)?.id : undefined)
const withOf = (a: Pick<Appointment, 'assignedId' | 'withIds'>) => [a.assignedId ?? FIRST_ID, ...a.withIds]
function booked(e: BookingEvent & { action: 'booked' }, at: number) {
  const all = listCalendars(), cal = all.find(c => c.id === e.calendarId) ?? all.find(c => c.id === getSetting('primary_calendar')) ?? all[0]
  const b = bookingOf(cal), timezone = knownZone(e.timezone)
  const asked = phoneQuestion(bookingFields(b.fields, cal.locationType)), phone = normalizePhone(e.agreed?.phone ?? e.answers.find(x => x.id === asked?.id)?.value)
  const eventId = eventIdFor(e.id), team = alone() ? null : teamOf(cal)
  // The page may have put it in Google already, and that may have come back here first.
  const inGoogle = db.select({ calendarId: googleEvents.calendarId }).from(googleEvents).where(sql`${googleEvents.id} = ${eventId} or substr(${googleEvents.id}, -${sql.raw(String(eventId.length + 1))}) = ${`#${eventId}`}`).get()
  // Whom the page chose stays with it when the guest chose them, or it is in their calendar. Otherwise it could not know whose contact this is.
  let hosts: ReturnType<typeof pickHosts> | null = null
  const pick = (contactId?: string) => (hosts ??= pickHosts(cal, e, { contactId, asked: memberByCode(e.host), firm: e.chosen || !!inGoogle }))
  // Somebody new belongs to whoever they booked, or goes where all new contacts go.
  let contact = guestOf(e, phone, () => (team ? { assignedId: team.assignContact ? pick().assignedId : personForNew() } : {}))
  if (team) hosts = pick(contact.id)
  // Never away from somebody else, and no automation starts because of it.
  if (hosts?.assignedId && team?.assignContact && !contact.assignedId) contact = runAs({ ...currentActor(), depth: 99 }, () => updateContact(contact.id, { assignedId: hosts!.assignedId }))
  // Booking a call is as good as an answer to a cold email.
  if (contact.type === 'cold') contact = updateContact(contact.id, { type: 'lead' })
  if (!contact.timezone) updateContact(contact.id, { timezone })
  const knew = phone ? findByAddress({ phone }) : null
  saveAnswers(contact, cal, e.answers)
  // One that was deleted since would come back as a new tag with its id for a name.
  for (const t of listTags()) if (b.tagIds.includes(t.id)) addTag(contact.id, t.id)
  let opportunityId: string | null = null
  if (b.opportunity) try {
    const open = listOpportunities({ contactId: contact.id, pipelineId: b.opportunity.pipelineId, status: 'open' })[0]
    opportunityId = (open ?? createOpportunity({ contactId: contact.id, ...b.opportunity, source: 'Booking page' })).id
  } catch (err) { if (!(err instanceof AppError)) throw err }
  const clash = clashOf(cal, e, hosts && withOf(hosts))
  const a = bookAppointment({
    ...hosts, id: e.id, calendarId: cal.id, contactId: contact.id, opportunityId, title: hosts && HOST_TAG.test(cal.titleTemplate) ? undefined : e.title, startAt: e.startAt, endAt: e.endAt, source: 'booking', manageToken: e.token, guestTimezone: timezone,
    answers: [{ label: 'Name', value: e.name }, { label: 'Email', value: e.email }, ...e.answers.filter(x => x.value).map(({ label, value }) => ({ label, value }))], ...(inGoogle && { googleEventId: eventId, googleCalendarId: inGoogle.calendarId }),
  })
  if (phone && e.agreed) noteAsked(contact.id, knew?.id, e.agreed, { at, how: 'booking', phone, page: e.agreed.page })
  if (inGoogle) db.delete(googleEvents).where(sql`${googleEvents.id} = ${eventId} or substr(${googleEvents.id}, -${sql.raw(String(eventId.length + 1))}) = ${`#${eventId}`}`).run()
  // The page writes to Google by itself when it may, and knows nothing about do not disturb.
  const silent = googleTells(a.assignedId) && !liveCalendar.on() && !!(contact.dnd.email || contact.dnd.all)
  tell(clash ? `${contact.name} booked a time that is taken` : a.status === 'unconfirmed' ? `${contact.name} asks for ${cal.name}` : `${contact.name} booked ${cal.name}`, a, here(a.startAt), clash, !clash && a.status === 'unconfirmed' && 'Confirm it on the calendar', silent && 'Emails to them are turned off, so they get no invitation')
  if (knew && knew.id !== contact.id) tell(`${contact.name} gave the number of ${knew.name}`, { ...a, contactId: knew.id }, `${formatPhone(phone)} stays with ${knew.name}`, 'If they are the same person, merge them')
  return a
}
function moved(e: BookingEvent & { action: 'moved' }, before: AppointmentView) {
  const who = before.contactName ?? 'Someone'
  if (DEAD.includes(before.status)) { tell(`${who} tried to move an appointment you cancelled`, before, `They asked for ${here(e.startAt)}`); return null }
  const cal = listCalendars().find(c => c.id === before.calendarId)!, host = memberByCode(e.host), other = !!host && host !== before.assignedId, now = other ? { ...before, assignedId: host } : before, clash = clashOf(cal, e, alone() ? null : withOf(now))
  const a = updateAppointment(e.id, { startAt: e.startAt, endAt: e.endAt, guestTimezone: knownZone(e.timezone), ...(other && { assignedId: host }) })
  tell(clash ? `${who} moved to a time that is taken` : `${who} moved ${before.calendarName}`, a, `Now ${here(a.startAt)}`, clash)
  if (other) tell(`${who} moved ${before.calendarName}`, before, `It is with ${nameOf(host)} now, ${here(a.startAt)}`)
  return a
}
function cancelled(e: BookingEvent & { action: 'cancelled' }, before: AppointmentView) {
  if (DEAD.includes(before.status)) return
  const reason = e.reason && `Why they cancelled: ${e.reason}`
  updateAppointment(e.id, { status: 'cancelled', ...(reason && { notes: [before.notes, reason].filter(Boolean).join('\n\n') }) })
  tell(`${before.contactName ?? 'Someone'} cancelled ${before.calendarName}`, before, `It was ${here(before.startAt)}`, e.reason && `"${e.reason}"`)
}

/** Takes in one thing that happened on the page. Safe to repeat. What happened runs as the guest, so workflows and agents see who did it. */
export async function takeBooking(e: BookingEvent, at = Date.now()) {
  if (e.calendarId === TRY.id) return void TRY.seen.add(e.action)
  if ((seen()[e.id]?.rev ?? 0) >= e.rev) return
  // Whoever moves theirs on the page after they were deleted is back. Calling it off is only noted down.
  const known = withDeleted(() => findAppointment(e.id)), gone = !!known?.contactId && isDeleted(known.contactId)
  if (gone && e.action === 'moved') comeBack(known.contactId!, 'They moved the time they had booked')
  else if (gone) {
    if (e.action === 'cancelled') withDeleted(() => runAs({ actor: 'contact', depth: 99 }, () => updateAppointment(e.id, { status: 'cancelled' })))
    return markSeen(e.id, e.rev, Date.now() + 30 * DAY)
  }
  const before = findAppointment(e.id)
  // The booking itself has not been saved yet, so this waits for it.
  if (!before && e.action !== 'booked' && !seen()[e.id]) throw new AppError('The booking this belongs to is not here yet')
  const a = runAs({ actor: 'contact', depth: 0 }, () => db.transaction(() => {
    const now = e.action === 'booked' ? before ?? booked(e, at) : before && (e.action === 'moved' ? moved(e, before) : cancelled(e, before))
    markSeen(e.id, e.rev, Math.max(Date.now(), e.action === 'cancelled' ? 0 : e.endAt) + 30 * DAY)
    return now
  }))
  queuePush()
  if (a && (e.action === 'moved' || !before) && a.status !== 'unconfirmed') await confirmByEmail(a, e.action === 'moved')
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const asLinkedHtml = (text: string) => text.split('\n\n').map(l => `<p>${escape(l).replace(/https?:\/\/[^\s<]+/g, u => `<a href="${u.replace(/"/g, '%22')}">${u}</a>`).replace(/\n/g, '<br>')}</p>`).join('')
/** Only when Google does not send an invitation. */
export async function confirmByEmail(a: AppointmentView, moved = false) {
  if (googleTells(a.assignedId) || !a.contactId) return
  const cal = listCalendars().find(c => c.id === a.calendarId)!, page = publicCalendar(cal), { businessName, ownerName } = getAccount(), timezone = a.guestTimezone ?? getAccount().timezone
  const contact = findContact(a.contactId)!, url = manageUrl(a), start = new TZDate(a.startAt, timezone)
  const lines = [
    `Hi ${contact.firstName || contact.name},`, moved ? 'Your appointment has a new time.' : 'You are booked.',
    [`${page.name}${businessName || ownerName ? ` with ${businessName || ownerName}` : ''}`, `${format(start, 'EEEE, MMMM d, yyyy')}, ${format(start, 'h:mm a')} to ${format(new TZDate(a.endAt, timezone), 'h:mm a')} (${zoneName(timezone)})`, placeFor(a)].filter(Boolean).join('\n'),
    page.thanks, url && guestText(url, page),
  ].filter(l => !!l) as string[]
  try {
    const m = await runAs({ actor: 'workflow', depth: 1 }, () => sendMessage({
      throughLock: true, contactId: a.contactId!, channel: 'email', to: guestEmail(a), subject: `${moved ? 'New time' : 'Booked'}: ${page.name}, ${format(start, 'EEE, MMM d')} at ${format(start, 'h:mm a')}`,
      body: lines.join('\n\n'), html: asLinkedHtml(lines.join('\n\n')), ...(a.assignedId && !alone() && { as: { kind: 'member', id: a.assignedId, otherwise: 'usual' } as const }),
    }))
    if (m.status === 'failed' && !goesLater(m.error)) tell(`${contact.name} did not get a confirmation`, a, m.error)
  } catch (err) {
    // Without a connection the page already said that no email comes.
    if (!(err instanceof AppError)) throw err
    if (err.code !== 'not_connected') tell(`${contact.name} did not get a confirmation`, a, err.message)
  }
}

// ---- When the owner moves or cancels it ----

/** Live workflows that write to people straight away when their appointment is moved or cancelled. */
function alsoTold(a: AppointmentView, cancelled: boolean) {
  const any = (id: unknown) => !id || id === ANY_VALUE || id === a.calendarId
  return db.select().from(workflows).where(eq(workflows.status, 'published')).all().find(w => {
    const graph = db.select({ graph: workflowVersions.graph }).from(workflowVersions).where(eq(workflowVersions.id, w.versionId ?? '')).get()?.graph
    return graph?.triggers.some(t => any(t.config.calendarId) && (cancelled ? t.type === 'appointment_status' && [ANY_VALUE, 'cancelled'].includes(t.config.status) : t.type === 'appointment_moved')) && ['send_sms', 'send_email'].includes(graph.steps.find(s => !s.disabled)?.type ?? '')
  })?.name ?? null
}
/** What to tell someone whose appointment the owner is about to move or cancel. Null when Google tells them, when it is over, or when nobody can write to them. */
export function newsFor(id: string, change: { startAt?: number; cancelled?: boolean }): AppointmentNews | null {
  const a = findAppointment(id), contact = findContact(a?.contactId), cancelled = !!change.cancelled
  if (!a || !contact || DEAD.includes(a.status) || a.startAt <= Date.now() || (!cancelled && (!change.startAt || change.startAt === a.startAt || change.startAt <= Date.now()))) return null
  // Google writes to whoever booked on the page, and to the others when invitations are on.
  if (a.googleEventId && googleTells(a.assignedId) && (a.source === 'booking' || inAccount(MAIN, state).inviteGuests) && !contact.dnd.email && !contact.dnd.all) return null
  const works = (channel: 'email' | 'sms') => { try { if (contact.dnd.all || contact.dnd[channel] || !(channel === 'email' ? guestEmail(a) ?? contact.email : contact.phone)) return false; return !!(channel === 'email' ? emailProvider(contact) : smsProvider(contact)) } catch (err) { if (err instanceof AppError) return false; throw err } }
  const channel = (['email', 'sms'] as const).find(works)
  if (!channel) return null
  const practice = (channel === 'email' ? emailProvider(contact) : smsProvider(contact)).name === 'practice'
  const cal = listCalendars().find(c => c.id === a.calendarId)!, page = publicCalendar(cal), say = (startAt: number) => { const { guest_date, guest_time } = appointmentRecord({ ...a, startAt }); return `${guest_date} at ${guest_time}` }
  const book = cancelled ? bookingLink(cal, contact).url : manageUrl(a), hi = `Hi ${contact.firstName || 'there'},`
  const lines = cancelled
    ? [`${hi}${channel === 'sms' ? ' ' : '\n\n'}our appointment on ${say(a.startAt)} will not take place, sorry about that.`, book && `You can pick another time here: ${book}`]
    : [`${hi}${channel === 'sms' ? ' ' : '\n\n'}our appointment has a new time: ${say(change.startAt!)}. Before, it was ${say(a.startAt)}.`, book && page.allowReschedule ? `If that does not suit you, pick another time here: ${book}` : 'If that does not suit you, just reply.']
  if (channel === 'email') lines[0] = lines[0]!.replace(/\n\no/, '\n\nO')
  return { channel, subject: channel === 'email' ? `${cancelled ? 'Cancelled' : 'New time'}: ${page.name}, ${say(cancelled ? a.startAt : change.startAt!)}` : null, body: lines.filter(Boolean).join(channel === 'sms' ? ' ' : '\n\n'), also: alsoTold(a, cancelled), practice }
}
export const newsInput = z.object({ channel: z.enum(['email', 'sms']), subject: z.string().max(500).nullish(), body: z.string().trim().min(1, 'Write something first').max(10_000) })
/** Sends it, from the owner. */
export async function tellGuest(id: string, { channel, subject, body }: z.infer<typeof newsInput>) {
  const a = getAppointment(id)
  if (!a.contactId) throw new AppError('Nobody is in this appointment')
  const m = await sendMessage({ contactId: a.contactId, channel, body, ...(channel === 'email' ? { to: guestEmail(a), subject: subject || 'Your appointment', html: asLinkedHtml(body) } : {}) })
  if (m.status === 'failed') throw new AppError(`They were not told. ${m.error ?? ''}`.trim())
  return m
}

// ---- The page looking at Google by itself ----

const LIVE = 'GOOGLE_CALENDAR'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy', EVENTS = 'https://www.googleapis.com/auth/calendar.events'
/** The page gets one sign-in, so it looks at the calendars of one account. For the others it goes by what the CRM last told it. */
const LIVE_ACCOUNT = 'live_calendar_account', liveAccount = () => getSetting<string>(LIVE_ACCOUNT) ?? MAIN
liveCalendar.on = () => hasWorkerSecret(LIVE) && inAccount(liveAccount(), isConnected)
liveCalendar.signIn = began => {
  const account = homeCalendar()?.accountId
  if (!account) throw notConnected('google')
  if (!cloudReady()) throw needs('cloud')
  const { email } = inAccount(account, state), back = (result: string) => `/settings/connections?calendar=${result}#cloud`
  return signInLink({
    scopes: [EVENTS, FREEBUSY], hint: email, began, failed: why => back(`error&why=${why}`),
    done: async (t, app) => {
      const granted = (t.scope ?? '').split(' ')
      if (!granted.includes(EVENTS) || !granted.includes(FREEBUSY)) throw new GoogleError('unticked', 'Missing permission')
      if (!t.refresh_token) throw new GoogleError('failed', 'No refresh token')
      // Another account than the one appointments go to is of no use to the page, not even a colleague's that may look into it.
      const wrong = () => new GoogleError('wrong_account', 'Not the account appointments go to')
      const { accessRole } = await call<{ accessRole?: string }>(`${urls.calendars}/${encodeURIComponent(email!)}/events?maxResults=1`, { token: t.access_token }).catch(err => { throw err instanceof GoogleError && err.code === 'gone' ? wrong() : err })
      if (accessRole !== 'owner') throw wrong()
      const secret: LiveGoogle = { tokenUrl: `${urls.oauth}/token`, calendarsUrl: urls.calendars, clientId: app.clientId, clientSecret: app.secret!, refreshToken: t.refresh_token }
      await setWorkerSecret(LIVE, JSON.stringify(secret))
      setSetting(LIVE_ACCOUNT, account)
      queuePush()
      return back('live')
    },
  })
}

onPush('booking', bookingDoc)
onPulled<BookingEvent>('booking', e => takeBooking(e.data, e.at))
/** Google does not let the page in any more. Bookings go on with what the CRM last told it. */
onPulled('calendar_lost', async () => {
  if (!hasWorkerSecret(LIVE)) return
  await setWorkerSecret(LIVE, null)
  queuePush()
  notify('Your booking page cannot look at Google by itself any more', { body: 'Times are right as long as this computer is on. Allow it again in Settings.', link: '/settings/connections#cloud' })
})

export function startBooking() {
  onTopics(topics => { if (['calendars', 'appointments', 'team'].some(t => topics.includes(t))) queuePush() })
  onEvent(async e => {
    // Given to a teammate whose calendar Google does not know, so no new invitation comes from there.
    if (e.type === 'appointment.updated' && e.data.given && googleTells(e.data.from)) {
      const given = findAppointment(e.appointmentId)
      if (given?.source === 'booking' && given.startAt > Date.now() && given.status === 'confirmed') await confirmByEmail(given)
    }
    // Accepting a request is when the person hears that it is on.
    if (e.type !== 'appointment.status_changed' || e.data.from !== 'unconfirmed' || e.data.to !== 'confirmed') return
    const a = findAppointment(e.appointmentId)
    if (a?.source === 'booking' && a.startAt > Date.now()) await confirmByEmail(a)
  })
}
