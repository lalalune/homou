import { AppError } from './errors.ts'

/** Whose key something is, going by its shape, so that whoever pastes the wrong one hears which one it is. */
const SHAPES: [RegExp, string][] = [
  [/^sk-ant-/, 'a Claude API key'], [/^sk-or-v1-/, 'an OpenRouter key'], [/^xai-/, 'a Grok key'], [/^gsk_/, 'a Groq key'], [/^pplx-/, 'a Perplexity key'], [/^sk-(proj-|svcacct-)?[\w-]{20,}$/, 'an OpenAI key'],
  [/^sbp_/, 'a Supabase access token'], [/^sb_(secret|publishable)_/, 'a key of one Supabase project'], [/^eyJ[\w-]+\.eyJ/, 'a key of one Supabase project'],
  [/^cf(ut|at)_/, 'a Cloudflare token'], [/^cfk_/, 'a Cloudflare Global API Key'],
  [/^(github_pat_|gh[pousr]_)/, 'a GitHub token'],
  [/^GOCSPX-/, 'the secret of a Google app'], [/\.apps\.googleusercontent\.com$/, 'the client ID of a Google app'], [/^AIza[\w-]{30,}$/, 'a Google API key'],
  [/^AC[0-9a-f]{32}$/i, 'a Twilio Account SID'], [/^SK[0-9a-f]{32}$/i, 'a Twilio API key'],
  [/^re_[A-Za-z0-9_]{20,}$/, 'a Resend API key'],
]
/** "That is a GitHub token." for a key that belongs to something else. Null when it could be the right one (`own`), or nobody knows. */
export function otherKey(text: string, ...own: string[]): string | null {
  const kind = SHAPES.find(([shape]) => shape.test(text.trim()))?.[1]
  return kind && !own.includes(kind) ? `That is ${kind}.` : null
}

/** The two values from Twilio, also when they were pasted the wrong way round. Throws what is wrong with them. */
export function twilioPair(first: string, second: string): { accountSid: string; authToken: string } {
  const SID = /^AC[0-9a-f]{32}$/i, [a, b] = [first.replace(/\s/g, ''), second.replace(/\s/g, '')], [accountSid, authToken] = !SID.test(a) && SID.test(b) ? [b, a] : [a, b]
  if (/^SK/i.test(accountSid)) throw new AppError('That is an API key. Copy the Account SID instead, it starts with AC.')
  if (/^AC[0-9a-f]*$/i.test(accountSid) && accountSid.length < 34) throw new AppError(`That is only ${accountSid.length} of the 34 characters of the Account SID. Copy all of it.`)
  if (!SID.test(accountSid)) throw new AppError(`${otherKey(accountSid) ?? 'That is not the Account SID.'} The Account SID starts with AC and has 34 characters.`)
  if (!authToken) throw new AppError('Paste the Auth Token too')
  if (SID.test(authToken)) throw new AppError('That is the Account SID a second time. The Auth Token is the hidden value below it.')
  if (/^[0-9a-f]+$/i.test(authToken) && authToken.length < 32) throw new AppError(`That is only ${authToken.length} of the 32 characters of the Auth Token. Click Show at Twilio, then copy all of it.`)
  const other = otherKey(authToken)
  if (other) throw new AppError(`${other} Copy the Auth Token instead, right below the Account SID.`)
  return { accountSid, authToken }
}
