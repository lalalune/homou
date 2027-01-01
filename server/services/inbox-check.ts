import { setTimeout as sleep } from 'node:timers/promises'
import { eq } from 'drizzle-orm'
import type { InboxCheck, Landed } from '../../shared/campaigns.ts'
import { db, mailboxes } from '../db/index.ts'
import { changed } from '../lib/bus.ts'
import { duty } from '../lib/duty.ts'
import { AppError } from '../lib/errors.ts'
import { getAccount } from '../lib/settings.ts'
import { call, inAccount, urls } from '../providers/google-auth.ts'
import { testEmail } from '../workflows/email.ts'
import { getMailbox, listMailboxes } from './mailboxes.ts'
import { domainOf } from './never-email.ts'
import { dayOf } from '../workflows/plan.ts'

/**
 * Where an email lands, seen from the owner's own mailboxes: one real email goes from this one to each of the others, and Gmail says which
 * tab it is in. It belongs to nobody, so it shows up in no conversation and is counted nowhere.
 */

const A_DAY = 3, MOST = 10
/** Most arrive within seconds. After this long it is called missing. */
export const pace = { firstMs: 3_000, mostMs: 30_000, giveUpMs: 5 * 60_000 }

const checkOf = (id: string) => db.select({ check: mailboxes.inboxCheck }).from(mailboxes).where(eq(mailboxes.id, id)).get()?.check
const save = (id: string, check: InboxCheck) => { db.update(mailboxes).set({ inboxCheck: check }).where(eq(mailboxes.id, id)).run(); changed('mailboxes') }

export async function startInboxCheck(id: string, email: { workflowId: string; stepId: string; wordingId: string }) {
  const m = getMailbox(id), now = Date.now(), { timezone } = getAccount()
  if (!duty.mine()) throw new AppError('Your other computer does the sending. Do this check there.')
  if (!m.connected || m.fix === 'sign_in' || m.fix === 'credentials') throw new AppError(`Sign in to ${m.email} again first`)
  if (m.provider === 'resend') throw new AppError('Resend gives every email another number on its way out, so this check cannot find it.')
  // The ones at other companies say more, because mail inside the same one is hardly ever filtered.
  const others = listMailboxes().filter(x => x.id !== id && x.provider === 'google' && x.connected && !x.problem).sort((a, b) => Number(domainOf(a.email) === domainOf(m.email)) - Number(domainOf(b.email) === domainOf(m.email))).slice(0, MOST)
  if (!others.length) throw new AppError('Connect another mailbox at Google first. The check sends an email from this one to your others there, because only Gmail says where it landed.')
  const today = m.inboxCheck && dayOf(m.inboxCheck.at, timezone) === dayOf(now, timezone) ? m.inboxCheck.today : 0
  if (today >= A_DAY) throw new AppError(`${A_DAY} checks a day are enough for one mailbox. Try again tomorrow.`, { status: 429, code: 'enough' })

  const results: InboxCheck['results'] = []
  let subject = ''
  for (const to of others) {
    const { provider, message } = testEmail(email.workflowId, { stepId: email.stepId, wordingId: email.wordingId, mailboxId: id, to: to.email })
    subject = message.subject
    try { results.push({ mailboxId: to.id, email: to.email, where: 'waiting', ref: (await provider.send(message)).rfcMessageId ?? null }) } catch (err) { results.push({ mailboxId: to.id, email: to.email, where: 'failed', ref: null, note: (err as Error).message.replace(/ This email goes out by itself.*$/, '') }) }
  }
  if (results.every(r => r.where === 'failed')) throw new AppError(results[0].note!, { status: 502, code: 'not_sent' })
  save(id, { at: now, today: today + 1, subject, results })
  void follow(id)
  return getMailbox(id)
}

/** Which tab of its inbox an email is in, or null when it is not there yet. Spam counts too, so it has to be asked for. */
const look = (mailboxId: string, ref: string) => inAccount(mailboxId, async (): Promise<Landed | null> => {
  const [found] = (await call<{ messages?: { id: string }[] }>(`${urls.gmail}/messages?${new URLSearchParams({ q: `rfc822msgid:${ref.replace(/[<>]/g, '')}`, includeSpamTrash: 'true', maxResults: '1' })}`)).messages ?? []
  if (!found) return null
  const { labelIds = [] } = await call<{ labelIds?: string[] }>(`${urls.gmail}/messages/${found.id}?format=minimal`)
  if (labelIds.includes('SPAM')) return 'spam'
  if (labelIds.includes('CATEGORY_PROMOTIONS')) return 'promotions'
  return labelIds.includes('INBOX') && !labelIds.some(l => /^CATEGORY_(SOCIAL|UPDATES|FORUMS)$/.test(l)) ? 'inbox' : 'other'
})
const following = new Set<string>()
async function follow(id: string) {
  if (following.has(id)) return
  following.add(id)
  try {
    for (let wait = pace.firstMs; ; wait = Math.min(wait * 1.5, pace.mostMs)) {
      await sleep(wait, undefined, { ref: false })
      const check = checkOf(id), late = !!check && Date.now() - check.at > pace.giveUpMs
      if (!check?.results.some(r => r.where === 'waiting')) return
      const results = await Promise.all(check.results.map(async r => {
        if (r.where !== 'waiting') return r
        const where = r.ref ? await look(r.mailboxId, r.ref).catch(() => null) : null
        return where || late ? { ...r, where: where ?? 'missing' as const } : r
      }))
      // Another check may have begun meanwhile.
      if (checkOf(id)?.at === check.at && results.some((r, i) => r.where !== check.results[i].where)) save(id, { ...check, results })
    }
  } catch (err) { console.error('[inbox check]', err) } finally { following.delete(id) }
}
/** The CRM closed while some were on their way. */
export const resumeInboxChecks = () => { for (const m of db.select().from(mailboxes).all()) if (m.inboxCheck?.results.some(r => r.where === 'waiting')) void follow(m.id) }
