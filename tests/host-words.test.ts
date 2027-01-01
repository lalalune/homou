import { afterEach, expect, it, vi } from 'vitest'
import { saveAiSettings } from '../server/ai/client.ts'
import { db, mailboxes } from '../server/db/index.ts'
import { notes } from '../server/host/move.ts'
import { vercel } from '../server/host/vercel.ts'
import { cloudflare } from '../server/providers/cloud-setup.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
const answers = (status: number, body: unknown) => { vi.stubGlobal('fetch', async () => Response.json(body, { status })); return vi.spyOn(console, 'error').mockImplementation(() => {}) }

it('says in plain words what to do when Cloudflare refuses, and keeps its own words for the log', async () => {
  const log = answers(400, { success: false, errors: [{ code: 10061, message: 'Cannot create binding for class "Crm" because it is not currently configured to implement Durable Objects.' }] })
  const said = await cloudflare('a-token', 'PUT', '/accounts/1/workers/scripts/robin-crm', {}).catch((err: Error) => err.message)
  expect(said).toBe('Cloudflare did not take this. Try again in a few minutes. If it says so once more, the details are in the server log.')
  expect(log.mock.calls.flat().join(' ')).toMatch(/PUT .*robin-crm.* 10061 Cannot create binding/)
  answers(400, { success: false, errors: [{ code: 10037, message: 'You have exceeded the limit of 100 Workers on your free plan.' }] })
  await expect(cloudflare('a-token', 'PUT', '/accounts/1/workers/scripts/robin-crm', {})).rejects.toThrow('Your Cloudflare account has reached a limit of its plan. Delete what you do not need under "Workers & Pages" there, or choose a bigger plan, then try again.')
})
it('does the same for Vercel', async () => {
  const log = answers(400, { error: { code: 'bad_request', message: 'Invalid request: `files[3]` should be object.' } }), told = () => vercel.status({ token: 'a-token', account: 'team_1', address: '', more: {}, parts: { project: 'prj_1' } }).then(s => s.note, (err: Error) => err.message)
  expect(await told()).toBe('Vercel did not take this. Try again in a few minutes. If it says so once more, the details are in the server log.')
  expect(log.mock.calls.flat().join(' ')).toMatch(/GET \/v9\/projects\/prj_1 400 bad_request Invalid request/)
  answers(402, { error: { code: 'payment_required', message: 'ERR_BILLING_7: hobby.quota' } })
  expect(await told()).toBe('Vercel wants something paid first. Open Billing in your Vercel account, then try again.')
})
it('says before the move that AI needs a key online, only while Claude is connected by its sign-in', () => {
  const ai = () => notes(null).find(n => n.key === 'ai')
  expect(ai()).toBeUndefined()
  saveAiSettings({ mode: 'signin' })
  expect(ai()).toEqual({ key: 'ai', text: 'Online, AI needs an API key. Signing in with Claude only works on this computer, so agents and automations that use it wait there until you add a key, which is paid by use.', link: '/settings/connections#claude' })
  saveAiSettings({ mode: 'key', keyHint: 'abcd' })
  expect(ai()).toBeUndefined()
})
it('says before the move to Cloudflare which mailboxes stop there', () => {
  const mail = (to: 'cloudflare' | 'vercel') => notes(to).find(n => n.key === 'mail')?.text
  db.insert(mailboxes).values([{ id: 'a', email: 'sam@example.com', provider: 'smtp' }, { id: 'b', email: 'kim@example.com' }]).run()
  expect(mail('cloudflare')).toMatch(/^Cloudflare opens no connection to a mail server, so nothing goes out from sam@example\.com there/)
  expect(mail('vercel')).toBeUndefined()
})
