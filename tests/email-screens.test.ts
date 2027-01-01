// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db, mailboxes } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { noteTrouble, saveKeys } from '../server/providers/mailbox-keys.ts'
import { bookingDoc } from '../server/services/booking.ts'
import { outlook } from '../server/workflows/outlook.ts'
import type { MailboxView } from '../shared/campaigns'
import { CONNECTIONS, MY_ACCOUNT, type ConnectionCard } from '../shared/connections'
import type { Me } from '../shared/team'
import { box, step, store } from './campaign-world.ts'

const { patched, server } = vi.hoisted(() => ({ patched: [] as { path: string; body: any }[], server: { answer: (_path: string): any => new Promise(() => {}) } }))
vi.mock('@/lib/api', async original => ({ ...await original<object>(), api: { get: () => new Promise(() => {}), post: () => new Promise(() => {}), put: async () => ({}), del: () => new Promise(() => {}), patch: async (path: string, body: unknown) => { patched.push({ path, body }); return server.answer(path) } } }))
const { queryClient, CONNECTION_CARDS } = await import('../web/src/lib/queries'), { MailLogin, ResendReplies } = await import('../web/src/features/mailboxes/mail-login'), { MailSettings } = await import('../web/src/features/mailboxes/mail-settings'), { MailboxSheet } = await import('../web/src/features/mailboxes/mailbox-sheet')
const { GoogleCalendars } = await import('../web/src/features/settings/google-calendars'), { ProfileSettings } = await import('../web/src/features/settings/profile'), { ConnectionBanner } = await import('../web/src/features/settings/connection-banner'), { MessageItem } = await import('../web/src/features/conversations/message-item'), { LeftOutDialog } = await import('../web/src/features/conversations/left-out'), { LeaveWindow } = await import('../web/src/features/team/leave')

const SMTP = { host: 'smtp.example.com', port: 465, secure: true, user: 'sam@example.com' }, IMAP = { host: 'imap.example.com', port: 993, secure: true, user: 'sam@example.com', mailbox: 'INBOX' }, DAY = 86_400_000
const mailbox = (id: string, more: Partial<MailboxView> = {}) => ({
  id, email: `${id}@example.com`, provider: 'smtp', config: { smtp: SMTP, imap: IMAP }, readsMail: true, webhookUrl: null, memberId: null, othersSend: false, connected: true, main: true, shared: false, problem: null, fix: null, endsAt: null, syncMail: true, newContactsFromMail: false, asksWhose: false, syncCalendar: false, calendarAllowed: false, importing: false,
  paused: false, pausedReason: null, tags: [], automations: 0, addresses: [], lastSyncAt: Date.now() - 21 * DAY, name: '', signature: null, replyTo: null, answersLost: false, dailyLimit: 30, limitToday: 30, sentToday: 0, otherToday: 0, rampUp: false, rampStart: 5, rampStep: 2, gapMin: 8, gapExtra: 5, skipWords: [], importDays: 0, restUntil: null, dns: null, inboxCheck: null, health: 'good', healthNote: null, stats30d: { sent: 0, replied: 0, bounced: 0 }, ...more,
}) as unknown as MailboxView
const person = (more: object = {}) => ({ id: 'owner', name: 'Robin Reed', email: 'robin@example.com', phone: null, title: null, signature: '', role: 'owner', alone: true, online: false, lookingAs: null, team: [], todo: [], rights: {}, daysOff: [], notices: {}, hasPassword: false, awayUntil: null, mailboxId: null, ...more }) as unknown as Me
const lite = (id: string, name: string) => ({ id, name, color: '#7C3AED', photoId: null, status: 'active', away: false, awayUntil: null }), TEAM = [lite('owner', 'Robin Reed'), lite('kim', 'Kim Lee')]

let root: Root | undefined
beforeAll(() => {
  seed()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  Object.assign(Element.prototype, { scrollIntoView() {}, animate() {}, hasPointerCapture: () => false, releasePointerCapture() {} })
})
const close = async () => { await act(async () => root?.unmount()); root = undefined; document.body.innerHTML = ''; queryClient.clear() }
afterEach(async () => { await close(); patched.length = 0; server.answer = () => new Promise(() => {}); db.delete(mailboxes).run() })
async function show(what: ReactElement, { me = person(), boxes = [] as MailboxView[], data = [] as [string[], unknown][] } = {}) {
  await close()
  const app = { ready: true, clientId: '1-a.apps.googleusercontent.com', personal: false, redirectUri: 'http://localhost:4747/api/google/callback', done: { app: true, address: true, apis: null, published: null } }
  for (const [key, value] of [
    [['me'], me], [['prefs'], {}], [['mailboxes', 'list'], boxes], [['needs'], { google: 'on', online: 'off' }], [['settings', 'setup'], { pending: false }], [['settings', 'account'], { businessName: 'Acme', ownerName: 'Robin Reed', timezone: 'UTC' }],
    [['google', 'status'], { connected: false, email: null, signatureFromCrm: true, inviteGuests: false, syncCalendar: false, teamUri: null, app }], [['calendars', 'google'], []], ...data,
  ] as [string[], unknown][]) queryClient.setQueryData(key, value)
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => root!.render(createElement(QueryClientProvider, { client: queryClient }, createElement(MemoryRouter, null, what))))
}
const text = () => document.body.textContent!, link = (name: string) => [...document.querySelectorAll('a')].find(a => a.textContent === name)?.getAttribute('href')
const button = (name: string) => [...document.querySelectorAll<HTMLElement>('button')].find(b => b.textContent === name)
const press = (name: string) => act(async () => { button(name)!.click(); await new Promise(r => setTimeout(r, 20)) })
const labels = () => [...document.querySelectorAll('label')].map(l => l.textContent)
const field = (label: string, nth = 0) => document.getElementById([...document.querySelectorAll('label')].filter(l => l.textContent === label)[nth].htmlFor) as HTMLInputElement
const write = (input: HTMLInputElement, value: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })

describe('the login of a mailbox', () => {
  it('has the names people know from other mail programs, and says how it is encrypted', async () => {
    await show(createElement(MailLogin, { provider: 'smtp' })); await press('More options')
    for (const name of ['SMTP server', 'IMAP server', 'Port', 'Username', 'Password', 'IMAP password', 'Folder', 'SSL/TLS for sending', 'SSL/TLS for reading']) expect(labels()).toContain(name)
    await write(field('Port'), '465')
    expect(text()).toContain('Sends your email, with SSL/TLS.'); expect(field('SSL/TLS for sending').getAttribute('aria-checked')).toBe('true')
    await write(field('Port'), '587')
    expect(text()).toContain('Sends your email, with STARTTLS.'); expect(field('SSL/TLS for sending').getAttribute('aria-checked')).toBe('false')
  })
  it('keeps the username that was typed, also when it is the address', async () => {
    await show(createElement(MailLogin, { provider: 'smtp' })); await press('More options')
    await write(field('Email address'), SMTP.user)
    for (const user of [SMTP.user, `${SMTP.user}/web`]) { await write(field('Username'), user); expect(field('Username').value).toBe(user) }
  })
  it('reads with the username on the screen when the IMAP server is added later', async () => {
    await show(createElement(MailLogin, { provider: 'smtp', mailbox: mailbox('sam', { readsMail: false, config: { smtp: { ...SMTP, user: 'web123' } } }) })); await press('More options')
    expect(field('Username').value).toBe('web123')
    await write(field('IMAP server'), 'imap.example.com'); await write(field('Port', 1), '993'); await write(field('Password'), 'example-password'); await press('Try and save')
    expect(patched).toEqual([{ path: '/mailboxes/sam/credentials', body: { smtp: { ...SMTP, user: 'web123' }, imap: { ...IMAP, user: 'web123' }, smtpPass: 'example-password' } }])
  })
  it('can be changed while the mailbox works, on its card and in its sheet', async () => {
    const boxes = [mailbox('sam', { provider: 'resend', config: {}, readsMail: false })], key = 're_example_key_1234567890'
    server.answer = () => boxes[0]
    await show(createElement(MailSettings, { provider: 'resend' }), { boxes }); await press('sam@example.com'); await press('Change the login')
    await write(field('API key'), key); await press('Try and save')
    expect(patched).toEqual([{ path: '/mailboxes/sam/credentials', body: { apiKey: key } }])
    await vi.waitFor(async () => { await act(async () => {}); expect(document.querySelector('[role=dialog]')).toBeNull() })
    await show(createElement(MailboxSheet, { mailbox: boxes[0], open: true, onClose() {} }), { boxes }); expect(button('Change the login')).toBeDefined()
    await show(createElement(MailboxSheet, { mailbox: mailbox('sam', { provider: 'google', config: null }), open: true, onClose() {} })); expect(button('Change the login')).toBeUndefined()
  })
  it('says when new email was looked for only where the CRM looks for it', async () => {
    const said = async (more: Partial<MailboxView>) => {
      const one = mailbox('sam', more), out: boolean[] = []
      await show(createElement(MailSettings, { provider: one.provider as 'smtp' | 'resend' }), { boxes: [one] }); await press('sam@example.com'); out.push(/Last checked/.test(text()))
      await show(createElement(MailboxSheet, { mailbox: one, open: true, onClose() {} }), { boxes: [one] }); out.push(/New mail checked/.test(text()))
      return out
    }
    expect([await said({}), await said({ readsMail: false, config: { smtp: SMTP } }), await said({ provider: 'resend', config: {} })]).toEqual([[true, true], [false, false], [false, false]])
  })
  it('is only out of reach where the CRM runs at Cloudflare', async () => {
    const at = async (key?: 'cloudflare' | 'vercel') => { await show(createElement(MailSettings, { provider: 'smtp' }), { data: [[['host'], { phase: key ? 'away' : 'here', online: !!key, host: key ? { key, name: key } : null }], [['needs'], { online: key ? 'on' : 'off' }]] }); return [/Cloudflare opens no connection to a mail server/.test(text()), labels().includes('Where is your mailbox?')] }
    expect([await at(), await at('vercel'), await at('cloudflare')]).toEqual([[false, true], [false, true], [true, false]])
  })
})

describe('replies at Resend', () => {
  const online = (more: Partial<MailboxView> = {}) => mailbox('sam', { provider: 'resend', config: {}, webhookUrl: 'https://crm.example.com/api/in/email/sam', ...more })
  it('names every event the CRM listens to', async () => {
    const heard = new Set(fs.readFileSync(path.join(import.meta.dirname, '../server/providers/resend.ts'), 'utf8').match(/(?<=')email\.\w+(?=')/g))
    await show(createElement(ResendReplies, { mailbox: online({ readsMail: false }) }))
    expect(heard.size).toBeGreaterThan(5); expect([...document.querySelectorAll('li')][1].textContent!.match(/email\.\w+/g)!.sort()).toEqual([...heard].sort())
  })
  it('go on coming in while the steps are looked at again, until there is another secret', async () => {
    const secret = 'whsec_ZXhhbXBsZS1zaWduaW5nLXNlY3JldA=='
    server.answer = () => online()
    await show(createElement(ResendReplies, { mailbox: online() })); await press('Set it up again')
    expect(text()).toContain('Webhooks at Resend'); expect(patched).toEqual([])
    await press('Cancel'); expect(text()).toContain('They come in through the webhook at Resend.')
    await press('Set it up again'); await write(document.querySelector<HTMLInputElement>('[aria-label="Signing secret"]')!, secret); await press('Save')
    expect(patched).toEqual([{ path: '/mailboxes/sam/credentials', body: { webhookSecret: secret } }])
    await vi.waitFor(async () => { await act(async () => {}); expect(text()).toContain('They come in through the webhook at Resend.') })
  })
})

describe('an email that did not go out', () => {
  const failed = async (error: string, one: MailboxView, me = person()) => show(createElement(MessageItem, { message: { id: 'm1', contactId: 'c1', channel: 'email', direction: 'out', status: 'failed', source: 'me', provider: one.provider === 'google' ? 'gmail' : one.provider, subject: 'Hello', body: 'Hi', files: [], createdAt: 1, mailboxId: one.id, error }, contact: { id: 'c1', name: 'Maya Chen', dnd: {}, additionalEmails: [], tags: [] }, first: true, last: true, onToggle: () => {} } as never), { me, boxes: [one] })
  const REFUSED = 'Your mail server did not accept the username or password. Many providers want an app password, which you make in their settings.'
  it('offers what helps at the mailbox it was written from, and never Google', async () => {
    await failed(REFUSED, mailbox('sam', { problem: REFUSED, fix: 'credentials' }))
    expect(button('Open Google')).toBeUndefined(); await press('Update the login'); expect(document.querySelector('[role=dialog] h2')!.textContent).toBe('sam@example.com')
    await failed('Your domain is not verified at Resend yet.', mailbox('sam', { provider: 'resend', fix: { label: 'Open Resend', url: 'https://resend.com/domains' } })); expect(link('Open Resend')).toBe('https://resend.com/domains')
    await failed(REFUSED, mailbox('sam')); expect([button('Open Google'), button('Update the login')]).toEqual([undefined, undefined])
  })
  it('offers nothing to somebody who may not change that mailbox', async () => {
    await failed(REFUSED, mailbox('sam', { fix: 'credentials' }), person({ id: 'kim', role: 'member', alone: false, team: TEAM })); expect([button('Open Google'), button('Update the login')]).toEqual([undefined, undefined])
  })
})

describe('what is only about Google', () => {
  it('asks for the calendar of a Google account, and of no other mailbox', async () => {
    const at = async (boxes: MailboxView[], inProfile: boolean) => { await show(createElement(GoogleCalendars, { inProfile }), { boxes }); return text() }
    expect(await at([mailbox('sam')], true)).toBe('')
    expect(await at([mailbox('sam')], false)).toContain('Connect Google, and booked times stay clear')
    expect(await at([mailbox('sam', { provider: 'google', config: null })], true)).toContain('Use its calendar')
  })
  it('leads to the mailboxes from the signature when none of them is at Google', async () => {
    await show(createElement(ProfileSettings), { boxes: [mailbox('sam')] }); expect([link('Mailboxes'), link('Google')]).toEqual(['/workflows?tab=mailboxes', undefined])
    await show(createElement(ProfileSettings), { boxes: [mailbox('sam', { provider: 'google', config: null })] }); expect([link('Mailboxes'), link('Google')]).toEqual([undefined, '/settings/connections#google'])
  })
  it('names Google for the password of somebody who leaves only when their mailbox is there', async () => {
    const says = async (provider: MailboxView['provider']) => {
      await show(createElement(LeaveWindow, { id: 'kim', onClose() {}, onLink() {} }), { me: person({ alone: false, team: TEAM }), boxes: [mailbox('kim', { provider, memberId: 'kim' })], data: [[['team', 'people'], [{ ...TEAM[1], role: 'member', numbers: [], mailboxes: ['kim'] }]], [['team', 'has', 'kim'], { contacts: 0, companies: 0, opportunities: 0, tasks: 0, appointments: 2, waiting: 0, messages: 0, numbers: 0, mailboxes: 1, automations: 0, agents: 0, calendars: 0 }]] })
      return [/until you change the password (at Google|there)\./.exec(text())?.[1], /new invitation from Google/.test(text())]
    }
    expect([await says('google'), await says('smtp')]).toEqual([['at Google', true], ['there', false]])
  })
  it('says honestly what is not on the list of left-out emails', async () => {
    const at = async (...boxes: MailboxView[]) => { await show(createElement(LeftOutDialog, { open: true, onOpenChange() {}, onOpen() {} }), { boxes, data: [[['left-out'], { today: 0, list: [] }]] }); return text() }
    const sam = await at(mailbox('sam', { newContactsFromMail: true }))
    expect(sam).toContain('What sam@example.com leaves out is not listed here.'); expect(sam).toContain('still in your mailbox.'); expect(sam).not.toMatch(/Nothing was left out|Every email of the last week/)
    const google = await at(mailbox('sam', { provider: 'google', config: null, newContactsFromMail: true }))
    for (const said of ['Nothing was left out', 'Every email of the last week is in your conversations.', 'still in Gmail.']) expect(google).toContain(said)
  })
})

describe('the bar about a mailbox that is not at Google', () => {
  const bar = () => document.querySelector('[role=status]')?.querySelector('p')?.textContent
  const cards = (smtp?: ConnectionCard['problem']) => CONNECTIONS.map(key => ({ key, state: key === 'smtp' ? 'on' : 'off', detail: '', costs: null, problem: key === 'smtp' ? smtp ?? null : null, tries: '', accounts: [], test: null }))
  const problem = 'Your mail server did not accept the username or password.', broken = mailbox('kim', { memberId: 'kim', problem, fix: 'credentials' })
  it('says it once to the owner, with the real reason', async () => {
    await show(createElement(ConnectionBanner), { me: person({ todo: ['sign_in'] }), data: [[[...CONNECTION_CARDS.queryKey] as string[], cards({ text: `sam@example.com does not work right now. ${problem}`, fix: { label: 'Update the login', mailbox: 'sam' } })]] })
    expect(bar()).toBe(`Other mailboxes: sam@example.com does not work right now. ${problem}`)
  })
  it('gives a teammate the button that helps, and the usual one for an account at Google', async () => {
    const kim = person({ id: 'kim', role: 'member', alone: false, team: TEAM, todo: ['sign_in'] })
    await show(createElement(ConnectionBanner), { me: kim, boxes: [broken] })
    expect(bar()).toBe(`kim@example.com does not work right now. ${problem}`); await press('Update the login'); expect(document.querySelector('[role=dialog] h2')!.textContent).toBe('kim@example.com')
    await show(createElement(ConnectionBanner), { me: kim, boxes: [mailbox('kim', { provider: 'google', config: null, memberId: 'kim', fix: 'sign_in' })] })
    expect([bar(), link('Sign in again')]).toEqual(['Your mailbox is signed out. Its email waits until you sign in again.', MY_ACCOUNT])
  })
})

describe('what the server says about a mailbox that is not at Google', () => {
  it('promises a confirmation on the booking page as long as the mailbox can send it', () => {
    expect(bookingDoc().confirms).toBeNull()
    db.insert(mailboxes).values({ id: 'sam', email: 'sam@example.com', provider: 'smtp', config: { smtp: SMTP } }).run(); saveKeys('sam', { smtpPass: 'example-password' })
    expect(bookingDoc().confirms).toBe('email')
    noteTrouble('sam', 'out', { message: 'Could not reach smtp.example.com on port 465.', fix: null, passes: true }); expect(bookingDoc().confirms).toBe('email')
    noteTrouble('sam', 'in', { message: 'There is no folder called "Sales".', fix: 'credentials' }); expect(bookingDoc().confirms).toBe('email')
    noteTrouble('sam', 'out', { message: 'Your mail server did not accept the username or password.', fix: 'credentials' }); expect(bookingDoc().confirms).toBeNull()
  })
  it('names whoever wants it to rest at the top of the automation', () => {
    const rests = { gapMin: 1, gapExtra: 0, restUntil: Date.now() + 3_600_000 }
    box('sales', { provider: 'resend', ...rests }); saveKeys('sales', { apiKey: 're_example_key_1234567890' })
    box('info', { provider: 'smtp', config: { smtp: SMTP }, ...rests }); saveKeys('info', { smtpPass: 'example-password' })
    const says = (...mailboxIds: string[]) => { const { workflow } = store.createCampaign({ steps: [step('one', 0)], mailboxIds }); return outlook({ ...workflow, status: 'published', practice: false }, { fresh: 5, freshAt: 0, next: 0, nextAt: Infinity, boxes: new Map() }, { paused: 0, total: 5 }).holdUp?.text }
    expect(says('sales')).toMatch(/^Resend says sales@send\.example\.com sent too much\. Tries again /)
    expect(says('info')).toMatch(/^Your mail server says info@send\.example\.com sent too much\. Tries again /)
    expect(says('sales', 'info')).toMatch(/^Its mailboxes sent too much\. Tries again /)
  })
})
