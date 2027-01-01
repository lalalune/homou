import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { leaving } from '../../server/providers/smtp-imap-transport.ts'

/** Whatever leaves this program waits for `before`. Only looking something up does not. Has to run before the CRM is loaded. */
export function gate(before: () => Promise<void>) {
  leaving.before = before
  const looks = (method: string | undefined) => ['GET', 'HEAD', undefined].includes(method?.toUpperCase()), real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (!looks(init?.method ?? (input instanceof Request ? input.method : undefined))) await before()
    return real(input, init)
  }
  // Webhooks go out another way (server/workflows/webhook.ts). There the name of the other side is only looked up once it may leave.
  for (const way of [http, https]) {
    const request = way.request as (url: URL, options: http.RequestOptions, done?: (res: http.IncomingMessage) => void) => http.ClientRequest
    way.request = ((url: URL, options: http.RequestOptions, done?: (res: http.IncomingMessage) => void) => {
      const lookup = (options?.lookup ?? dns.lookup) as typeof dns.lookup
      return request(url, looks(options?.method) ? options : { ...options, lookup: ((name: string, how: dns.LookupOptions, then: (err: Error) => void) => void before().then(() => lookup(name, how, then as never), then)) as never }, done)
    }) as typeof http.request
  }
}
