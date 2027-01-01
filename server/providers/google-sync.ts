import { and, eq, gt, inArray, isNotNull, like, sql } from 'drizzle-orm'
import type { GoogleStatus } from '../../shared/views.ts'
import { activities, conversations, db, emailSends, files, mailboxes, messages, notifications, withDeleted } from '../db/index.ts'
import { changed, onEvent, tabsOpen } from '../lib/bus.ts'
import { duty } from '../lib/duty.ts'
import { AppError } from '../lib/errors.ts'
import { getSetting, removeSetting } from '../lib/settings.ts'
import { every } from '../lib/ticker.ts'
import { deleteFile } from '../services/files.ts'
import { mailRules } from '../services/mailboxes.ts'
import { forgetLeftOut, isAPerson } from '../services/strangers.ts'
import { accountIds, appView, calendarAccounts, calendarAllowed, call, currentAccount, describeProblem, GoogleError, inAccount, isConnected, MAIN, mainAccount, patchState, signOut, state, teamUri, urls, usesCalendar, type Began, type ProblemCode } from './google-auth.ts'
import { calendarIdle, calendarShared, forgetCalendar, syncCalendar, watchAppointments } from './google-calendar.ts'
import { bringInHistory, bringInPerson, historyPending, sendWaiting, syncMail } from './google-mail.ts'
import { inThisMailbox } from './google.ts'

/** Emails that came from the current account. The ones you sent from the CRM are its own record. */
const fromGmail = () => and(eq(messages.provider, 'gmail'), inArray(messages.source, ['contact', 'sync']), inThisMailbox())
/** How checking goes, per account, so a slow or broken one never holds up the others. `mailAt`: when the last check that read all new mail began. */
type Live = { lastSyncAt: number | null; mailAt: number; triedAt: number; failures: number; trouble: ProblemCode | null; checking: Promise<void> | null; importing: Promise<void> | null }
const lives = new Map<string, Live>()
const live = (): Live => lives.get(currentAccount()) ?? lives.set(currentAccount(), { lastSyncAt: null, mailAt: 0, triedAt: 0, failures: 0, trouble: null, checking: null, importing: null }).get(currentAccount())!
/** Problems only the owner can fix. The rest clear up by themselves. */
const STUCK: ProblemCode[] = ['sign_in', 'wrong_secret', 'unticked']
const canSync = () => isConnected() && !STUCK.includes(state().problem!)

/** What is wrong with the current account. A single missed check, like right after the Mac wakes up, is not worth a warning. */
const troubleNow = () => state().problem ?? (live().failures === 1 ? null : live().trouble)
/** What the screens show about one account. */
export const accountHealth = (id: string) => inAccount(id, () => {
  const s = state(), { everyone } = mailRules(id), uses = { syncMail: s.syncMail, newContactsFromMail: everyone, knownOnly: !everyone, asksWhose: s.asksWhose, shared: s.shared, syncCalendar: usesCalendar(), calendarAllowed: calendarAllowed(), addresses: s.ownAddresses }
  // Another computer reads and sends its mail, so that one knows.
  const reach = duty.mine() ? null : duty.reach()
  if (reach) return { ...uses, connected: reach.mail[id] != null, lastSyncAt: null, problem: null, endsAt: null, importing: false }
  const problem = troubleNow(), connected = isConnected()
  return { ...uses, connected, lastSyncAt: live().lastSyncAt ?? (s.mailCheckedAt || null), problem: problem && describeProblem(problem), endsAt: connected ? s.endsAt : null, importing: connected && historyPending() }
})
/** How many emails here came from an account, which disconnecting it can delete. */
export const mailCount = (id: string) => inAccount(id, () => withDeleted(() => db.select({ n: sql<number>`count(*)` }).from(messages).where(fromGmail()).get()!.n))

/** `door`: where whoever asks came in, because Google sends them back there. */
export function googleStatus(door?: Began['door']): GoogleStatus {
  const { signatureFromCrm, inviteGuests } = inAccount(MAIN, state), connected = accountIds().length > 0
  return { connected, email: connected ? inAccount(mainAccount(), state).email : null, app: appView(door), teamUri: teamUri(), syncCalendar: calendarAccounts().length > 0, signatureFromCrm, inviteGuests }
}

/** Answers count for a mailbox that automations wrote from or that gets the answers of another one, even when its owner does not want the rest of its email here. */
const watched = () => state().syncMail || db.select({ to: mailboxes.replyTo }).from(mailboxes).all().some(m => m.to && state().ownAddresses.includes(m.to.replace(/\+[^@]*(?=@)/, ''))) || !!db.select({ id: emailSends.messageId }).from(emailSends).where(and(eq(emailSends.mailboxId, currentAccount()), isNotNull(emailSends.workflowId), eq(emailSends.practice, false), gt(emailSends.sentAt, Date.now() - 90 * 86_400_000))).limit(1).get()

async function check() {
  const l = live(), startedAt = l.triedAt = Date.now(), before = troubleNow()
  let trouble: ProblemCode | null = null
  const step = async (job: () => Promise<unknown>) => {
    try { await job() } catch (err) {
      if (!isConnected()) return
      if (!(err instanceof GoogleError)) throw err
      trouble ??= err.code === 'gone' || err.code === 'rejected' ? 'failed' : err.code === 'dropped' ? 'offline' : err.code
    }
  }
  // The profile call is the cheapest way to learn whether Google answers and whether any mail has changed.
  await step(async () => {
    const { historyId } = await call<{ historyId: string }>(`${urls.gmail}/profile`)
    // Reading comes first: whoever answered in the meantime does not get the follow-up that was still waiting.
    if (watched()) await syncMail(historyId)
    l.mailAt = startedAt
    await sendWaiting()
  })
  if (usesCalendar() && !STUCK.includes(trouble!) && trouble !== 'offline') await step(() => syncCalendar(currentAccount()))
  if (!isConnected()) return
  l.failures = trouble === 'offline' || trouble === 'busy' ? l.failures + 1 : 0
  if (!trouble) {
    l.lastSyncAt = Date.now()
    if (state().problem) patchState({ problem: null })
  }
  l.trouble = trouble
  if (troubleNow() !== before) changed('google', 'mailboxes')
}
/** Sends and fetches everything that is new for the current account, and returns what went wrong, if anything. A second call joins the one already running. */
export async function checkGoogle(): Promise<ProblemCode | null> {
  const l = live()
  // Only one computer reads new mail, or every answer would count twice.
  if (canSync() && duty.mine()) await (l.checking ??= check().finally(() => { l.checking = null }))
  return state().problem ?? l.trouble
}
/**
 * Resolves once this mailbox was read within `maxAgeMs`, and throws when that is not possible right now. Called before every
 * follow-up, so nobody who just answered gets another email.
 */
export const refreshMailbox = (id: string, maxAgeMs: number): Promise<void> => inAccount(id, async () => {
  // A check that was already running may have started too long ago, so there can be a second one.
  for (let i = 0; i < 2; i++) {
    if (!isConnected() || Date.now() - live().mailAt <= maxAgeMs) return
    const before = live().mailAt, problem = await checkGoogle()
    if (live().mailAt === before) throw new AppError(describeProblem(problem ?? 'failed').message, { status: 502, code: 'google' })
  }
})

/** Whether every mailbox that can be read at all was read since then. */
export const mailReadSince = (at: number) => accountIds().every(id => inAccount(id, () => !canSync() || live().mailAt >= at))

const stopped = () => !canSync() || !state().syncMail
/** Older mail with people who are here, a few people at a time and from a few accounts at once. */
function importHistory() {
  for (const id of accountIds()) inAccount(id, () => {
    const l = live()
    if (l.importing || [...lives.values()].filter(x => x.importing).length >= 3 || stopped() || l.trouble || !historyPending()) return
    l.importing = bringInHistory(stopped).catch(err => { if (!(err instanceof GoogleError)) return console.error('[google history]', err); l.trouble ??= err.code === 'busy' ? 'busy' : null }).finally(() => { l.importing = null; changed('mailboxes') })
  })
}

/** The accounts whose turn it is, longest wait first. The more often one fails, the longer it waits. */
const due = () => accountIds().map(id => inAccount(id, () => {
  const l = live(), wait = Math.min((tabsOpen() ? 20_000 : 120_000) * 2 ** l.failures, 600_000)
  return { id, over: canSync() && !l.checking ? Date.now() - l.triedAt - wait : -1 }
})).filter(a => a.over >= 0).sort((a, b) => b.over - a.over).map(a => a.id)
export function startGoogle() {
  onEvent(watchAppointments)
  // Checked often but run rarely, so waking the Mac up catches up within seconds. A few at a time, and none waits for another.
  void every(5_000, 'google', () => { for (const id of due().slice(0, Math.max(4, Math.ceil(accountIds().length / 3)))) inAccount(id, checkGoogle).catch(err => console.error('[google]', err)) }, { quiet: true })()
  every(5_000, 'google history', importHistory, { quiet: true })
}

/** The owner says that a person wrote an email that was left out. It comes in, with everything else from them that was left out. */
export async function bringBack(id: string): Promise<{ conversationId: string }> {
  if (!duty.mine()) throw new AppError('Another computer reads your email. Bring it in from there.')
  const { name, mails } = isAPerson(id)
  let conversationId: string | undefined
  for (const { mailbox, gmailId } of mails) {
    const here = await inAccount(mailbox, () => bringInPerson(gmailId, name)).catch(err => { if (err instanceof GoogleError) throw new AppError(describeProblem(err.code === 'gone' || err.code === 'rejected' ? 'failed' : err.code === 'dropped' ? 'offline' : err.code).message, { status: 502, code: 'google' }); throw err })
    if (here) conversationId = here
    else forgetLeftOut(mailbox, gmailId)
  }
  if (!conversationId) throw new AppError('That email is not in Gmail any more, so there is nothing to bring in. The next one from them comes in by itself.')
  return { conversationId }
}

/** Reads and sends what is new for the current account, without anyone waiting for it. */
export const checkSoon = () => { void checkGoogle().catch(err => console.error('[google]', err)) }
/** Called after signing in, for the current account. `newCalendar`: its calendar counts from now on. */
export function googleConnected({ newCalendar }: { newCalendar: boolean }) {
  Object.assign(live(), { failures: 0, trouble: null })
  if (newCalendar) calendarShared()
  checkSoon()
}

/** What the current account is used for. */
export function useAccountFor(patch: { syncMail?: boolean; newContactsFromMail?: boolean; syncCalendar?: boolean }) {
  const before = state(), had = usesCalendar(), id = currentAccount()
  if (patch.syncCalendar && !calendarAllowed()) throw new AppError('Google has to be asked for this calendar first', { status: 409, code: 'sign_in' })
  // Mail from while this was off comes in quietly as older mail, so it does not set off automations days late.
  const back = patch.syncMail && !before.syncMail
  if (patch.newContactsFromMail !== undefined) db.update(mailboxes).set({ knownOnly: !patch.newContactsFromMail }).where(eq(mailboxes.id, id)).run()
  patchState({ ...patch, ...(patch.newContactsFromMail !== undefined && { asksWhose: false }), ...(patch.newContactsFromMail && before.asksWhose && { answeredAt: Date.now() }), ...(back && { connectedAt: Date.now(), historyDoneTo: [0, ''], historyId: null, mailCheckedAt: Date.now() }) })
  if (had && !usesCalendar()) void calendarIdle(id).then(() => inAccount(id, () => { if (!usesCalendar()) forgetCalendar(id) }))
  if (!had && usesCalendar()) calendarShared()
  if (isConnected() && (back || (!had && usesCalendar()))) checkSoon()
}
/** What counts for every account is kept with the main one. */
export const updateGoogleSettings = (patch: { signatureFromCrm?: boolean; inviteGuests?: boolean }) => inAccount(MAIN, () => patchState(patch))

/** Signs an account out. Whatever was running stops at its next request, now that the sign-in is gone. */
export const disconnectAccount = (id: string, deleteMail: boolean) => inAccount(id, async () => {
  const had = usesCalendar()
  const { checking, importing } = live()
  await signOut()
  if (getSetting('main_account') === id) removeSetting('main_account')
  await Promise.allSettled([checking, importing, calendarIdle(id)])
  lives.delete(id)
  if (had) forgetCalendar(id)
  // A check that was still running may have noted something on its way out.
  if (id !== MAIN && !isConnected()) removeSetting(`google:${id}`)
  removeSetting(`google_left:${id}`)
  if (deleteMail) deleteMailOf()
})
/** Takes out the emails that came from the current account, also those of people who were deleted. They stay in Gmail. */
export const deleteMailOf = (from = fromGmail()) => withDeleted(() => {
  const mail = db.select({ id: messages.id, conversationId: messages.conversationId }).from(messages).where(from).all()
  for (const f of db.select({ id: files.id }).from(files).innerJoin(messages, eq(messages.id, files.messageId)).where(from).all()) deleteFile(f.id)
  db.transaction(() => {
    for (const { id } of mail) {
      db.delete(messages).where(eq(messages.id, id)).run()
      db.delete(activities).where(and(eq(activities.type, 'email_received'), sql`json_extract(${activities.meta}, '$.messageId') = ${id}`)).run()
    }
    for (const conversationId of new Set(mail.map(m => m.conversationId))) {
      db.delete(notifications).where(and(like(notifications.title, '% emailed you'), eq(notifications.link, `/conversations/${conversationId}`))).run()
      const last = db.select().from(messages).where(and(eq(messages.conversationId, conversationId), sql`${messages.channel} != 'comment'`)).orderBy(sql`${messages.createdAt} desc`).limit(1).get()
      const total = (direction: 'in' | 'out') => db.select({ at: sql<number | null>`max(${messages.createdAt})`, n: sql<number>`count(*)` }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.direction, direction))).get()!
      db.update(conversations).set({ unread: sql`min(${conversations.unread}, ${total('in').n})`, lastMessageAt: last?.createdAt ?? null, lastPreview: last?.body.slice(0, 160) ?? null, lastChannel: last?.channel ?? null, lastDirection: last?.direction ?? null, lastInboundAt: total('in').at, lastOutboundAt: total('out').at }).where(eq(conversations.id, conversationId)).run()
    }
  })
  changed('messages', 'conversations', 'activities', 'notifications', 'files', 'mailboxes')
})
