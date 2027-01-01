import addressParser from 'nodemailer/lib/addressparser'
import type { LeftOut } from '../../shared/views.ts'

/** What can be told from an email alone: who wrote it, whether that is a person, and whether a warm-up tool sent it. Nothing here reads or changes any data. */

export type Part = { mimeType: string; filename?: string; headers?: { name: string; value: string }[]; body?: { data?: string; attachmentId?: string; size?: number }; parts?: Part[] }
export type Mail = { id: string; threadId: string; labelIds?: string[]; internalDate: string; payload: Part }
export type Person = { name: string; address: string }

export function decodeWords(s: string) {
  return s.replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, '$1').replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi, (all, charset, how, text) => {
    const bytes = how.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_: string, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1')
    try { return new TextDecoder(charset).decode(bytes) } catch { return all }
  })
}
const raw = (part: Part, name: string) => part.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value
export const header = (part: Part, name: string) => { const value = raw(part, name); return value === undefined ? undefined : decodeWords(value) }
/** Split up before the names are decoded, because a name may have a comma in it. */
export function people(part: Part, name: string): Person[] {
  const found = addressParser(raw(part, name) ?? '', { flatten: true }).map(p => ({ name: decodeWords(p.name), address: p.address.toLowerCase() }))
  // Chen, Maya <maya@example.com> without quotes comes out as two.
  return found.flatMap((p, i) => (!p.address.includes('@') ? [] : [{ ...p, name: i && !found[i - 1].address.includes('@') && found[i - 1].name && p.name ? `${found[i - 1].name}, ${p.name}` : p.name }]))
}
/** Every readable piece, without going into forwarded or returned emails. */
export function pieces(part: Part): Part[] {
  if (part.parts?.length && part.mimeType !== 'message/rfc822') return part.parts.flatMap(pieces)
  return [part]
}

/** Where anybody can have an address. */
export const FREE_MAIL = /^((google|g|hot|ya|proton|fast|rocket|y|tuta|zoho|live|rediff|)mail|yahoo|outlook|live|msn|icloud|me|mac|aol|proton|pm|gmx|web|t-online|email|yandex|zoho|comcast|verizon|att|sbcglobal|cox|bellsouth|charter|earthlink|btinternet|sky|orange|wanadoo|free|laposte|libero|qq|163|126|naver|hey|duck|juno|shaw|rogers|telus|bigpond|optonline|frontier|windstream)\.[a-z.]{2,7}$/
export const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase()
/** Such an address says nothing about a company. */
export const isFreeMail = (address: string) => FREE_MAIL.test(domainOf(address))

// ---- Names ----

const TITLE = /^(mr|mrs|ms|miss|mx|dr|prof|professor|sir|rev|ing|herr|frau|mag)\.?\s+(?=\S)/i
const LETTERS = /^(ph\.?d|m\.?d|mba|cpa|cfa|esq|jr|sr|ii|iii|iv|pe|rn|dds|dvm|jd|pmp|cissp|m\.?sc|b\.?sc|m\.?a|b\.?a|sphr|shrm-?\w*|realtor)\.?$/i
const FIRM = /^(inc|llc|llp|ltd|limited|gmbh|corp|corporation|company|co|plc|ag|sarl|bv|ab|oy|pty|srl|spa)\.?$/i
/** Nobody is called this, so whatever has it in its name is a company, a team or a machine. */
const NOBODY = new Set(('about academy accounting accounts admin administrator agency alert alerts and app association automated bakery bank billing blog board bookings bot cafe capital care careers center centre clinic club community concierge conference consulting contact council '
  + 'crm customer customers daemon daily deals dental department desk digest digital do documents donotreply editor email enterprises events finance foundation from global group guest hello help helpdesk holdings hotel hr info information institute insurance international invoice invoices it jobs '
  + 'labs learning legal logistics magazine mail mailer mailing management marketing me media member membership monitoring network news newsletter no-reply noreply notification notifications office official offers online onboarding operations order orders our partners payments payroll press pro products '
  + 'properties realty receipts recruiting recruitment rentals reply research reservations restaurant rewards root sales school security service services shipping shop society software solutions staff statements store studio studios success support survey system systems talent team teams tech technologies '
  + 'technology test the ticket tickets training unknown university update updates user via ventures verify webinar webinars website weekly welcome your').split(' '))
/** Addresses that belong to a job rather than to one person. */
const ROLE = /^(info|information|support|help|helpdesk|service|services|customer-?(service|care|success|support)|care|sales|billing|accounts?|accounting|payments?|invoices?|orders?|shipping|admin|administrator|office|contact|contacts?-?us|team|hello|hi|mail|enquiries|inquiries|enquiry|inquiry|marketing|news|press|media|events?|community|members?|membership|jobs|careers|hr|recruiting|talent|welcome|onboarding|security|account|system|webmaster|feedback|reservations|bookings?|reception|legal|privacy|partners?|partnerships|store|shop|updates?|offers?|deals|promo(tions?)?)([._+-].*|\d*)$/
const local = (address: string) => address.slice(0, address.lastIndexOf('@')).toLowerCase()
const plain = (s: string) => s.normalize('NFD').replace(/[^\p{L}]/gu, '').toLowerCase()
/** "MAYA CHEN" and "maya chen" are how some apps write it, not how she does. */
const cased = (name: string) => (name !== name.toUpperCase() && name !== name.toLowerCase() ? name : name.toLowerCase().replace(/(?<![\p{L}\p{M}])\p{L}/gu, l => l.toUpperCase()))

function asPerson(text: string, address: string): string {
  const box = local(address), letters = plain(box)
  let parts = text.split(/\s*,\s*/).filter(Boolean)
  if (parts.length > 1 && FIRM.test(parts.at(-1)!)) return ''
  while (parts.length > 1 && LETTERS.test(parts.at(-1)!)) parts = parts.slice(0, -1)
  // "Chen, Maya" is turned round. "Maya Chen, Northwind" is not.
  let name = parts.length === 2 && (!/\s/.test(parts[0]) || letters.includes(plain(parts[1].split(' ')[0]))) ? `${parts[1]} ${parts[0]}` : parts[0] ?? ''
  if (/^\p{L}+[._]\p{L}+$/u.test(name) && name.toLowerCase() === box) name = name.replace(/[._]/, ' ')
  while (TITLE.test(name)) name = name.replace(TITLE, '')
  const words = name.split(/\s+/).filter(Boolean)
  while (words.length > 1 && LETTERS.test(words.at(-1)!)) words.pop()
  if (!words.length || words.filter(w => w !== w.toLowerCase()).length > 4 || words.length > 6) return ''
  if (words.some(w => !/^[\p{L}\p{M}.'’-]+$/u.test(w) || /\p{L}\.\p{L}{2}/u.test(w) || NOBODY.has(w.toLowerCase()) || FIRM.test(w))) return ''
  // The name of the company, or the first words of it. Someone with a domain of their own is told by the address.
  if (!isFreeMail(address)) {
    const known = domainOf(address).split('.').slice(0, -1).map(plain).filter(l => l.length > 2), all = plain(name), first = plain(words[0])
    const mine = words.length > 1 && !known.includes(first) && words.some(w => plain(w).length > 1 && !known.includes(plain(w)) && letters.includes(plain(w)))
    if (!mine && known.some(l => l === all || l === first || (all.length > 3 && l.startsWith(all)) || (l.length > 4 && all.startsWith(l)))) return ''
  }
  return cased(words.join(' '))
}
/** The name of the person in a From or To line, or nothing. A company's mailing name never becomes a person. */
export function personName(given: string | undefined, address: string): string {
  // Whoever writes from info@ may be anyone, and the name next to it is mostly the company's.
  return given && !ROLE.test(local(address)) && !isMachine(address) ? nameIn(tidy(given), address) : ''
}
/** The same once the owner said that a person wrote it, from whatever address: what was given is their name, unless it clearly is a company's. */
export function saidName(given: string, address: string): string {
  const text = tidy(given), words = text.split(/[\s,]+/).filter(Boolean), found = nameIn(text, address)
  const company = /[@\d]/.test(text) || words.some(w => NOBODY.has(w.toLowerCase()) || FIRM.test(w)) || (words.length === 1 && domainOf(address).split('.').some(l => plain(l) === plain(text)))
  return found || (company ? '' : cased(text))
}
function tidy(given: string): string {
  let text = given.slice(0, 200).normalize('NFC').replace(/[\p{Extended_Pictographic}\p{Cf}\ufe0f]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '')
  return text.replace(/["'”’]?\s+via\s+.*$/i, '').replace(/\([^)]*\)?|\[[^\]]*\]?|\{[^}]*\}?/g, ' ').replace(/\s+/g, ' ').trim()
}
function nameIn(text: string, address: string): string {
  if (text.includes('@') || /\d/.test(text)) return ''
  // "Maya from Northwind", "Maya Chen | Northwind", "Northwind - Maya Chen".
  for (const part of text.split(/\s*[|•·/:]\s*|\s+[–—-]+\s+/)) { const name = asPerson(part.split(/\s(?:from|at|bei|chez)\s/i)[0].trim(), address); if (name) return name }
  return ''
}

// ---- Machines ----

/** Addresses no person writes from. */
const MACHINE = /^(mailer-daemon|postmaster|mail-daemon|bounces?|notifications?|notify|alerts?|newsletters?|digests?|automated|automailer|auto-confirm|autoreply|receipts?|calendar-(notification|server)|daemon|robot|bot|mailer|nobody|unsubscribe|leave|listserv|majordomo|system-?messages?)([._+-].*|\d*)$|(^|[._+-])(no|not|never|do-?not|dont)[._-]?reply|(^|[._+-])(unsubscribe|bounces?|notifications?|noreply)($|[._+-])/
export const isMachine = (address: string) => MACHINE.test(local(address))
/** Mail to many. A list of your own company is how people reach you, so that one does not count. */
export function isBulk(payload: Part, isOurs: (domain: string) => boolean) {
  const id = /<?([\w.-]+)>?\s*$/.exec((header(payload, 'List-Id') ?? '').slice(-200))?.[1]?.toLowerCase() ?? ''
  if (id && isOurs(id.split('.').slice(1).join('.'))) return false
  return header(payload, 'List-Unsubscribe') != null || header(payload, 'List-Id') != null || /bulk|list|junk/i.test(header(payload, 'Precedence') ?? '')
}
/** Out-of-office notes and other machine answers. Most say so in a header, the rest only in the subject. */
const AUTO_SUBJECT = /^\s*[[(]?(auto(matic|mated)?[\s-]*(reply|response|answer)|out of (the )?office|out of town|ooo\b|away from (the |my )?(office|desk)|(on )?(annual|parental|maternity|paternity|sick) leave|(on )?vacation (reply|response|notice)|we('ve| have) received your|abwesenheit|automatische (antwort|abwesenheit)|ich bin (derzeit |aktuell )?nicht im b|réponse automatique|(message d'|notification d')?absence du bureau|absent du bureau|respuesta autom|fuera de (la )?oficina|risposta automatica|fuori (ufficio|sede)|resposta autom|fora do escrit|ausência|automatisch antwoord|afwezig|niet aanwezig|autosvar|automatiskt svar|automatisk sv|fråvarande|frånvaro|fravær|ikke til stede|poissa|automaattinen vastaus|automatyczna odpowied|poza biurem|nieobecno|automatická odpov|automatikus válasz|răspuns automat|otomatik (yanıt|cevap)|αυτόματη απάντηση|автоответ|автоматический ответ|автоматична відповідь|自动(回复|答复)|自動(返信|回覆|応答)|不在(通知|のお知らせ)|자동\s?(응답|회신)|부재중)/i
/** `original` is the subject of the email it answers. */
export function isAutomatic({ payload }: Mail, original?: string | null) {
  const of = (name: string) => header(payload, name) ?? '', subject = of('Subject')
  return ['Auto-Submitted', 'X-Autoreply', 'X-Autorespond', 'X-Autoresponder'].some(n => !/^no\b/i.test((header(payload, n) ?? 'no').trim()))
    || /auto_?reply/i.test(of('Precedence')) || /report-type="?disposition-notification/i.test(of('Content-Type'))
    // Someone answering an email that was itself called "Out of office hours" is still a person.
    || (AUTO_SUBJECT.test(subject) && subject.trim().toLowerCase() !== original?.trim().toLowerCase())
}
/** An invitation, or the yes or no to one. */
const isCalendar = (payload: Part) => pieces(payload).some(p => /^(text\/calendar|application\/ics)$/.test(p.mimeType) && /method="?(request|reply|cancel|counter|declinecounter|refresh)/i.test(header(p, 'Content-Type') ?? ''))
  || /^calendar-(notification|server)@/.test(people(payload, 'Sender')[0]?.address ?? '')

/** Left behind by services that send email for others. People use them too, so one alone says little. */
const SERVICE = /^(feedback-id|x-sg-(eid|id)|x-mailgun-\w+|x-mc-\w+|x-mandrill-\w+|x-ses-\w+|x-pm-message-id|x-campaign\w*(-id)?|x-csa-complaints|x-report-abuse(-to)?|x-entity-ref-id|x-auto-response-suppress|x-mailjet-\w+|x-sib-\w+|x-hs-\w+|x-postmark-\w+|x-klaviyo-\w+|x-braze-\w+)$/i
const ABOUT_SOMETHING = /\b(receipt|invoice|order (confirm|#|no|number|\d)|your (order|payment|purchase|account|subscription|plan|trial|booking|reservation|statement|bill|invoice|password|parcel|package|delivery|refund|membership|application|request|ticket|code)|payment (received|confirm|failed|due|successful)|payout|statement (is )?(ready|available)|(has |have )?(shipped|been delivered)|out for delivery|tracking number|verif(y|ication)|confirm your|(security|login|sign[- ]?in) (alert|code|notice)|new (sign[- ]?in|login|device)|one[- ]time|reset your|renew(al|s|ed)|expir(es|ing|ed)|privacy policy|terms of service|welcome to|get started|webinar|unsubscribe|thanks? (you )?for (your (order|purchase|payment)|signing up|subscribing|registering))/i
const TABS: Record<string, string> = { CATEGORY_PROMOTIONS: 'Promotions', CATEGORY_SOCIAL: 'Social', CATEGORY_FORUMS: 'Forums' }
type Why = Pick<LeftOut, 'why' | 'detail'>
/** Why no person wrote this, or null when one may have. `who` is the other side: the sender, or who we wrote to. Only asked about people who are not in the CRM. */
export function notAPerson(mail: Mail, who: Person, isOurs: (domain: string) => boolean): Why | null {
  const { payload } = mail, labels = mail.labelIds ?? [], tab = labels.find(l => TABS[l])
  if (isCalendar(payload)) return { why: 'calendar' }
  if (isMachine(who.address) || isAutomatic(mail)) return { why: 'automatic' }
  if (isBulk(payload, isOurs)) return { why: 'newsletter' }
  if (tab) return { why: 'tab', detail: TABS[tab] }
  if (labels.includes('SENT')) return null
  // No single one of these is enough: a bookkeeper sends invoices, and a small shop writes from info@.
  const subject = (header(payload, 'Subject') ?? '').slice(0, 300), service = !!payload.headers?.some(h => SERVICE.test(h.name)), updates = labels.includes('CATEGORY_UPDATES')
  const about = ABOUT_SOMETHING.test(subject) && !(/^\s*re\s*:/i.test(subject) && header(payload, 'In-Reply-To'))
  const role = ROLE.test(local(who.address)), firm = !!who.name && !who.name.includes('@') && !personName(who.name, who.address)
  return (service && (role || about || firm || updates)) || (about && (role || firm || updates)) || (updates && role) ? { why: 'automatic' } : null
}

// ---- Warm-up tools ----

/**
 * Tools that warm up mailboxes let them write to each other, and mark those emails for filters. Instantly puts a code of seven letters and
 * digits in the subject and at the end of the text, Smartlead two words with a hyphen in the text, lemwarm its name in the subject.
 */
const CODE = /^(?=.*[A-Z])(?=.*\d|[^AEIOU]+$)[A-Z0-9]{6,10}$/
const PAIR = /^[a-z]{3,12}-[a-z]{3,12}$/
/** Ordinary words with a hyphen. */
const COMMON = /(^|-)(follow|check|sign|log|set|start|kick|hand|pick|drop|back|well|long|short|full|part|high|low|real|end|day|week|month|year|time|term|level|party|site|line|based|free|non|pre|post|self|semi|anti|multi|inter|mid|per|one|two|three|four|five|six|first|second|third|last|next|half|all|ups?|ins?|ons?|offs?|out|outs|over|down|through|the|and|for|to|of|by|mail|date|best|kind|thank|warm|many|good|new|old|right|left|friendly|wide|only|house|person|hand|made|owned|driven|ready|related|known|class|quality|scale|size|range|founder|general|director|vice|president|manager|chief|head|lead|account|sales)(-|$)/
const LEMWARM = 'lemwarmup'
const EDGE = /[|•·,;:()[\]{}<>*_~#"'“”.–—]+/g
/** Two codes next to each other. By chance one of them may be all letters and look like a word. */
const isRow = (all: string[]) => all.length > 0 && all.length <= 3 && (all.every(isTag) || (all.some(w => CODE.test(w)) && all.every(w => /^[A-Z0-9]{6,10}$/.test(w))))
const isTag = (word: string) => CODE.test(word) || (PAIR.test(word) && !COMMON.test(word))
export type Codes = { /** On a line of its own at the end, or two in a row, which nobody does by hand. */ sure: string[]; /** Could be an order number: at the end of the subject, or there and in the text. */ maybe: string[] }
export function warmupCodes(subject: string, text: string, { name, address }: Person): Codes {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-4).map(l => l.slice(-200)), sure = new Set<string>()
  const words = (line: string) => line.replace(EDGE, ' ').replace(/(^|\s)-+(?=\s|$)/g, ' ').split(/\s+/).filter(Boolean)
  for (const line of lines) {
    const all = words(line)
    if (isRow(all)) for (const w of all) sure.add(w)
    // "Best, Tom | apple-juice"
    const tail = /(?:\s[|•·~–—-]+\s*|\[|\()([\w-]+)[\])]?$/.exec(line)?.[1]
    if (tail && isTag(tail)) sure.add(tail)
    if (isRow(all.slice(-2)) && all.length > 1) for (const w of all.slice(-2)) sure.add(w)
  }
  subject = subject.slice(-300)
  // Behind a separator, or in brackets at either end.
  const at = [/(?:\s[|•·~–—:-]+\s*|\s?\[|\s?\()([A-Z0-9]{6,10})(?:[\s|•·~–—-]+([A-Z0-9]{6,10}))?[\])]?\s*$/, /^\s*(?:(?:re|fwd?)\s*:\s*)*[[(]([A-Z0-9]{6,10})[\])]/i].flatMap(p => p.exec(subject)?.slice(1) ?? []).filter(w => w && CODE.test(w))
  const last = new Set(words(lines.join(' ')))
  for (const w of words(subject)) if (CODE.test(w) && last.has(w)) at.push(w)
  if (new Set(at).size > 1) for (const w of at) sure.add(w)
  if (new RegExp(LEMWARM, 'i').test(subject)) sure.add(LEMWARM)
  // "anna-lena" under an email from Anna-Lena is her name.
  for (const w of sure) if (PAIR.test(w) && `${name} ${address}`.toLowerCase().replace(/[ ._]/g, '-').includes(w)) sure.delete(w)
  return { sure: [...sure], maybe: [...new Set(at)].filter(w => !sure.has(w)) }
}

const DATED_QUOTE = ['Am {} schrieb\\b[^\\n]{0,200}', 'Le {} a écrit\\s?', 'El {} escribió', 'Il {} ha scritto', 'Op {} schreef\\b[^\\n]{0,200}', 'Em {} escreveu'].map(q => q.replace('{}', '(?=[^\\n]{0,60}\\d).{5,200}?')).join('|')
const QUOTE = new RegExp(String.raw`^(On .{5,200}?\s?wrote:|(?:${DATED_QUOTE}):|-{2,}\s?(?:Original Message|Ursprüngliche Nachricht|Message d'origine|Mensaje original|Messaggio originale|Oorspronkelijk bericht|Mensagem original)\s?-{2,}|_{20,}\r?\n(?:From|Von|De|Da|Van)\s?:|(?:From|Von|De|Da|Van)\s?: [^\n]+\n(?:Sent|Gesendet|Envoyé|Enviado|Inviato|Verzonden)\s?: [^\n]+)\s*$`, 'ms')
export function withoutQuote(text: string) {
  const at = text.search(QUOTE)
  const kept = at > 0 ? text.slice(0, at).trim() : ''
  return kept || text.trim()
}
