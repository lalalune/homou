import { TZDate } from '@date-fns/tz'
import { format } from 'date-fns'
import { and, eq } from 'drizzle-orm'
import type { Channel } from '../../shared/types.ts'
import { bookAppointment, listCalendars } from '../services/calendars.ts'
import { createCompany } from '../services/companies.ts'
import { createContact, eraseContacts } from '../services/contacts.ts'
import { ensureConversation } from '../services/conversations.ts'
import { createOpportunity, listPipelines, updateOpportunity } from '../services/opportunities.ts'
import { createNote, createTask } from '../services/tasks.ts'
import { forgetNews } from '../services/trash.ts'
import { changed, runAs } from '../lib/bus.ts'
import { getAccount, getSetting, removeSetting, setSetting } from '../lib/settings.ts'
import { addSampleAutomations, removeSampleAutomations, stageAt } from './sample-automations.ts'
import { activities, appointments, calls, companies, contacts, conversations, db, messages, opportunities, withDeleted } from './index.ts'

const HOUR = 3_600_000, DAY = 24 * HOUR
type Line = [hoursAgo: number, direction: 'in' | 'out', channel: Channel, body: string, subject?: string]
/** `at`: how far along the deal is, from 0 to 1, because everyone's pipeline is different. */
type Person = { first: string; last: string; company: string; title: string; industry: string; type: 'lead' | 'customer'; tag: string; source: string; ageDays: number; deal?: { at: number; value: number; status?: 'won' | 'lost'; reason?: string }; chat: Line[]; unread?: number; task?: [title: string, dueInHours: number]; note?: string; call?: { hoursAgo: number; seconds: number; status: 'completed' | 'missed' | 'voicemail'; direction: 'in' | 'out'; transcript?: string }; meeting?: [inDays: number, hour: number, status?: 'showed' | 'no_show'] }

const PEOPLE: Person[] = [
  { first: 'Maya', last: 'Chen', company: 'Northwind Studio', title: 'Founder', industry: 'Agencies and marketing', type: 'lead', tag: 'warm lead', source: 'Website', ageDays: 6, deal: { at: 0.6, value: 4800 }, unread: 2, meeting: [1, 10],
    chat: [[70, 'in', 'email', 'Hi, we are a 12 person agency and we keep losing track of client requests. Could we see a demo this week?', 'Demo for our agency'], [68, 'out', 'email', 'Hi Maya, happy to show you around. Does {day} morning work?', 'Re: Demo for our agency'], [5, 'in', 'sms', '{day} at 10 works great, thank you!'], [1, 'in', 'sms', 'Quick question before then. Does it connect to Slack?']], task: ['Confirm Slack question before the demo', 4], note: 'Team of 12. Uses Asana today and says it is too heavy. Budget is about $400 a month.' },
  { first: 'Daniel', last: 'Okafor', company: 'Okafor Bookkeeping', title: 'Owner', industry: 'Accounting', type: 'lead', tag: 'warm lead', source: 'Referral', ageDays: 14, deal: { at: 0.9, value: 2400 }, unread: 1, meeting: [-2, 14, 'showed'],
    chat: [[120, 'out', 'sms', 'Hi Daniel, good talking today. I sent over the pricing we discussed.'], [96, 'in', 'sms', 'Got it. Need to check with my partner first.'], [3, 'in', 'email', 'We are ready to move forward. Can you send the agreement and let me know how onboarding works?', 'Moving forward']], task: ['Send agreement to Daniel', 2], call: { hoursAgo: 122, seconds: 1260, status: 'completed', direction: 'out', transcript: 'You: Hi Daniel, thanks for making time.\nDaniel: Of course. We have four bookkeepers and month end is chaos.\nYou: What breaks first?\nDaniel: Chasing clients for documents. I want reminders to go out on their own.\nYou: That is built in. I will send pricing after this.\nDaniel: Great. My partner has to sign off, so give me a few days.' } },
  { first: 'Priya', last: 'Raman', company: 'Brightline Law', title: 'Operations Manager', industry: 'Law', type: 'customer', tag: 'customer', source: 'Google', ageDays: 92, deal: { at: 1, value: 9600, status: 'won' },
    chat: [[400, 'in', 'email', 'Signed! Excited to get started.', 'Agreement'], [30, 'in', 'email', 'One of our paralegals cannot log in since this morning. Can you take a look?', 'Login problem'], [29, 'out', 'email', 'Sorry about that, Priya. I reset the account and it should work now.', 'Re: Login problem']], note: 'Renewal is in March. Wants a second workspace for the Oakland office.' },
  { first: 'Marcus', last: 'Webb', company: 'Webb Property Group', title: 'Managing Partner', industry: 'Property management', type: 'lead', tag: 'cold lead', source: 'Cold email', ageDays: 31, deal: { at: 0.3, value: 6000 }, chat: [[700, 'out', 'email', 'Hi Marcus, most property teams I talk to lose hours to maintenance messages. Worth a quick look?', 'Maintenance messages'], [560, 'in', 'email', 'Interesting timing. Send me something short to read.', 'Re: Maintenance messages'], [552, 'out', 'email', 'Here is a one page summary. Happy to talk whenever suits you.', 'Re: Maintenance messages']] },
  { first: 'Elena', last: 'Vasquez', company: 'Casa Verde Realty', title: 'Broker', industry: 'Real estate', type: 'lead', tag: 'warm lead', source: 'Website', ageDays: 2, deal: { at: 0, value: 3600 }, unread: 1, chat: [[26, 'in', 'sms', 'Hi, found you through a friend. How much is it for a team of 8?']], call: { hoursAgo: 25, seconds: 34, status: 'voicemail', direction: 'in', transcript: 'Hi, this is Elena from Casa Verde. I texted earlier about pricing for eight people. Call me back when you can, afternoons are best. Thanks!' } },
  { first: 'Tom', last: 'Lindqvist', company: 'Lindqvist Engineering', title: 'Director', industry: 'Engineering', type: 'lead', tag: 'cold lead', source: 'LinkedIn', ageDays: 45, deal: { at: 1, value: 7200, status: 'lost', reason: 'Went with a competitor' }, chat: [[620, 'in', 'email', 'Thanks for the demo. We decided to go another way this year, but check back next fall.', 'Our decision']] },
  { first: 'Sofia', last: 'Marino', company: 'Marino Interiors', title: 'Principal', industry: 'Architecture and design', type: 'customer', tag: 'needs help', source: 'Referral', ageDays: 120, deal: { at: 0.8, value: 1500 }, unread: 1, chat: [[9, 'in', 'email', 'The client portal shows last week\'s files. Is something stuck?', 'Portal not updating']], task: ['Check portal sync for Sofia', -3] },
  { first: 'James', last: 'Park', company: 'Parkside IT', title: 'CEO', industry: 'IT services', type: 'lead', tag: 'referral', source: 'Website', ageDays: 9, deal: { at: 0.4, value: 1800 }, meeting: [3, 11], chat: [[50, 'out', 'sms', 'Hi James, saw you started the free plan. Want a 15 minute tour?'], [48, 'in', 'sms', 'Sure, early next week is good']] },
]

export const sampleLoaded = () => getSetting<string[]>('sample_companies') != null

/** That many days from today at this hour, moved past the weekend in the same direction. */
function workday(now: number, inDays: number, hour: number) {
  const { timezone } = getAccount(), today = new TZDate(now, timezone)
  for (let days = inDays; ; days += Math.sign(inDays)) {
    const at = new TZDate(today.getFullYear(), today.getMonth(), today.getDate() + days, hour, 0, timezone)
    if (at.getDay() % 6) return at.getTime()
  }
}

/** Made-up people so every screen has something to show. Numbers and addresses are reserved ones that reach nobody. */
export function addSampleData() {
  if (sampleLoaded()) return
  const now = Date.now()
  const companyIds: string[] = []
  // Marked as "sync" so automations ignore it.
  runAs({ actor: 'sync', depth: 99 }, () => {
    const pipeline = listPipelines()[0], { timezone } = getAccount()
    const calendar = listCalendars()[0]
    PEOPLE.forEach((p, i) => {
      const meetingAt = p.meeting && workday(now, p.meeting[0], p.meeting[1])
      const domain = p.company.toLowerCase().replace(/[^a-z]/g, '')
      const company = createCompany({ name: p.company, industry: p.industry, website: `https://${domain}.example.com` })
      companyIds.push(company.id)
      const born = now - p.ageDays * DAY
      const contact = createContact({ firstName: p.first, lastName: p.last, email: `${p.first.toLowerCase()}@${domain}.example.com`, phone: `+1415555${String(120 + i).padStart(4, '0')}`, companyId: company.id, jobTitle: p.title, type: p.type, source: p.source, tags: [p.tag], custom: { industry: p.industry }, sample: true })
      if (p.deal) {
        const stage = stageAt(pipeline, p.deal.at, p.deal.status)
        const opp = createOpportunity({ name: p.company, contactId: contact.id, companyId: company.id, pipelineId: pipeline.id, stageId: stage.id, valueCents: p.deal.value * 100, source: p.source })
        if (p.deal.status) updateOpportunity(opp.id, { status: p.deal.status, lostReason: p.deal.reason })
        db.update(opportunities).set({ createdAt: born + HOUR, stageChangedAt: born + (p.ageDays / 2) * DAY, closedAt: p.deal.status ? born + p.ageDays * 0.7 * DAY : null }).where(eq(opportunities.id, opp.id)).run()
      }
      const conversation = ensureConversation(contact.id)
      const insert = (hoursAgo: number, direction: 'in' | 'out', channel: Channel, body: string, subject?: string) => db.insert(messages).values({
        conversationId: conversation.id, contactId: contact.id, channel, direction, body, subject, status: direction === 'in' ? 'received' : 'delivered', source: direction === 'in' ? 'contact' : 'me', provider: 'practice', providerId: crypto.randomUUID(), threadId: channel === 'email' ? `${contact.id}-${subject?.replace(/^re: /i, '')}` : null, simulated: true, createdAt: now - hoursAgo * HOUR,
      }).returning().get()
      const chat = p.chat.map(([h, d, c, b, s]): Line => [h, d, c, meetingAt ? b.replace('{day}', format(new TZDate(meetingAt, timezone), 'EEEE')) : b, s])
      for (const line of chat) insert(...line)
      if (p.call) {
        const label = { completed: 'Outgoing call', missed: 'Missed call', voicemail: 'Voicemail' }[p.call.status]
        const m = insert(p.call.hoursAgo, p.call.direction, 'call', label)
        db.insert(calls).values({ messageId: m.id, contactId: contact.id, direction: p.call.direction, status: p.call.status, startedAt: m.createdAt, durationSec: p.call.seconds, transcript: p.call.transcript }).run()
        db.insert(activities).values({ type: 'call', title: label, contactId: contact.id, meta: { durationSec: p.call.seconds, status: p.call.status }, createdAt: m.createdAt }).run()
      }
      const last = [...chat].sort((a, b) => a[0] - b[0])[0]
      const newestIn = p.chat.filter(l => l[1] === 'in').map(l => l[0]).sort((a, b) => a - b)[0], newestOut = p.chat.filter(l => l[1] === 'out').map(l => l[0]).sort((a, b) => a - b)[0]
      db.update(conversations).set({ unread: p.unread ?? 0, lastMessageAt: now - last[0] * HOUR, lastPreview: (last[4] ? `${last[4]}: ` : '') + last[3], lastChannel: last[2], lastDirection: last[1], lastInboundAt: newestIn == null ? null : now - newestIn * HOUR, lastOutboundAt: newestOut == null ? null : now - newestOut * HOUR }).where(eq(conversations.id, conversation.id)).run()
      if (p.task) createTask({ title: p.task[0], dueAt: now + p.task[1] * HOUR, contactId: contact.id, priority: p.task[1] < 0 ? 'high' : 'medium' })
      if (p.note) createNote({ contactId: contact.id, body: p.note })
      if (p.meeting) {
        const appt = bookAppointment({ calendarId: calendar.id, contactId: contact.id, startAt: meetingAt!, status: p.meeting[2] })
        db.update(appointments).set({ createdAt: Math.min(now, meetingAt!) - 2 * DAY }).where(eq(appointments.id, appt.id)).run()
      }
      for (const m of db.select().from(messages).where(eq(messages.contactId, contact.id)).all()) if (m.channel === 'sms' || m.channel === 'email') db.insert(activities).values({ type: `${m.channel}_${m.direction === 'in' ? 'received' : 'sent'}`, title: `${m.channel === 'sms' ? 'Text' : 'Email'} ${m.direction === 'in' ? 'received' : 'sent'}`, contactId: contact.id, actor: m.direction === 'in' ? 'contact' : 'me', meta: { messageId: m.id, preview: m.body.slice(0, 160) }, createdAt: m.createdAt }).run()
      db.update(activities).set({ createdAt: born }).where(and(eq(activities.contactId, contact.id), eq(activities.type, 'contact_created'))).run()
      db.update(contacts).set({ createdAt: born, lastActivityAt: now - last[0] * HOUR }).where(eq(contacts.id, contact.id)).run()
    })
  })
  runAs({ actor: 'sync', depth: 99 }, () => companyIds.push(...addSampleAutomations(now)))
  setSetting('sample_companies', companyIds)
  changed('workflows', 'emails', 'contacts', 'companies', 'opportunities', 'conversations', 'messages', 'tasks', 'notes', 'appointments', 'activities', 'dashboard', 'reports')
}

/** Removes only the made-up people and companies. Anything you added stays. */
export function removeSampleData() {
  // For good, also the ones you deleted yourself. They were never real.
  const people = withDeleted(() => db.select({ id: contacts.id }).from(contacts).where(eq(contacts.sample, true)).all()).map(c => c.id)
  forgetNews(people)
  eraseContacts(people)
  removeSampleAutomations()
  for (const id of getSetting<string[]>('sample_companies') ?? []) {
    const inUse = withDeleted(() => db.select({ id: contacts.id }).from(contacts).where(eq(contacts.companyId, id)).get())
    if (!inUse) db.delete(companies).where(eq(companies.id, id)).run()
  }
  removeSetting('sample_companies')
  changed('workflows', 'emails', 'companies', 'activities', 'notifications', 'dashboard', 'reports')
}
