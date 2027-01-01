import { MY_ACCOUNT } from '../../shared/connections.ts'
import type { MailboxView, SmtpConfig } from '../../shared/campaigns.ts'
import { changed } from '../lib/bus.ts'
import { getSetting, removeSetting, setQuietly, setSecret } from '../lib/settings.ts'
import { notify } from '../services/activity.ts'
import { mailboxRow } from './email-compose.ts'
import { toPerson } from './google-auth.ts'

export type MailboxKeys = { apiKey?: string; webhookSecret?: string; smtpPass?: string; imapPass?: string }
const keysName = (id: string) => `mailbox_secret_${id}`, stateName = (id: string) => `mailbox_state_${id}`
const placeOf = (s: SmtpConfig | undefined) => s && JSON.stringify([s.host, s.port, s.user])
const placesOf = (id: string) => { const { smtp, imap } = mailboxRow(id)?.config ?? {}; return { smtpAt: placeOf(smtp), imapAt: placeOf(imap) } }
export function keysOf(id: string): MailboxKeys {
  const { smtpAt, imapAt, smtpPass, imapPass, ...keys } = getSetting<MailboxKeys & ReturnType<typeof placesOf>>(keysName(id)) ?? {}, now = placesOf(id)
  return { ...keys, ...(smtpAt === now.smtpAt && { smtpPass }), ...(imapAt === now.imapAt && { imapPass }) }
}
export const saveKeys = (id: string, keys: MailboxKeys) => setSecret(keysName(id), { ...keys, ...placesOf(id) })

type Said = { message: string; fix: MailboxView['fix']; passes?: boolean }
export type Trouble = Said & { way: 'in' | 'out'; since: number }
type MailboxState = { uidValidity?: number; lastUid?: number; byDate?: boolean; aside?: Record<string, { tries: number; next: number }>; lastSyncAt?: number; readAt?: number; refused?: boolean; asksFrom?: number | null; answeredAt?: number; trouble?: Trouble | null }
export const mailboxState = (id: string): MailboxState => getSetting<MailboxState>(stateName(id)) ?? {}
export const patchMailbox = (id: string, patch: MailboxState) => setQuietly(stateName(id), { ...mailboxState(id), ...patch })
export function forgetMailbox(id: string) {
  removeSetting(keysName(id))
  removeSetting(stateName(id))
}

const HOUR = 3_600_000
export const passesSoon = ({ passes, since }: Trouble) => !!passes && Date.now() - since < HOUR
export function noteTrouble(id: string, way: Trouble['way'], said: Said) {
  const row = mailboxRow(id), before = mailboxState(id).trouble
  if (!row) return
  if (before?.message === said.message) {
    if (way === 'out' && before.way === 'in') patchMailbox(id, { trouble: { ...before, way } })
    return
  }
  patchMailbox(id, { trouble: { ...said, way, since: before?.passes && said.passes ? before.since : Date.now() } })
  changed('mailboxes', 'connections', 'me')
  if (said.fix === 'credentials') notify(`${row.email} needs its login again`, { group: 'sign_in', who: row.email, body: said.message, ...toPerson(id), link: row.memberId ? MY_ACCOUNT : `/workflows?tab=mailboxes&box=${id}` })
}
export function endTrouble(id: string, way?: Trouble['way']) {
  const { trouble } = mailboxState(id)
  if (!trouble || (way && trouble.way !== way && !trouble.passes)) return
  patchMailbox(id, { trouble: null })
  changed('mailboxes', 'connections', 'me')
}
