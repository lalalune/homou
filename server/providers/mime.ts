import { decodeText } from './google-mail.ts'
import type { Part } from './mail-kind.ts'

export type MimePart = Part & { headers: { name: string; value: string }[]; bytes: Buffer; parts?: MimePart[] }

const fromLatin = (text: string) => Buffer.from(text, 'latin1')
const unquoted = (text: string) => text.replace(/=[ \t]*\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))

function param(value: string, name: string): string | undefined {
  const found = [...value.matchAll(/;\s*([\w-]+)(?:\*\d+)?(\*)?\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))/g)].filter(m => m[1].toLowerCase() === name), whole = found.map(m => m[3]?.replace(/\\(.)/g, '$1') ?? m[4]).join('')
  if (!found[0]?.[2]) return whole || undefined
  const [, charset, text] = /^([^']*)'[^']*'(.*)$/s.exec(whole) ?? ['', 'utf-8', whole]
  return decodeText(fromLatin(text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))), charset || 'utf-8')
}
function encodedText(body: string): Buffer {
  const end = body.search(/^(?![ \t]*(?:[A-Za-z0-9+/]+={0,2}[ \t]*)?\r?$)./m)
  return end < 0 ? Buffer.from(body, 'base64') : Buffer.concat([Buffer.from(body.slice(0, end), 'base64'), fromLatin(`\r\n${body.slice(end)}`)])
}
function split(body: string, boundary: string): string[] {
  const [, ...all] = `\n${body}`.split(new RegExp(`\\r?\\n--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=--|[ \\t]*\\r?\\n)`)), end = all.findIndex(p => p.startsWith('--'))
  return (end < 0 ? all : all.slice(0, end)).map(p => p.replace(/^[ \t]*\r?\n/, ''))
}

export function parseMime(raw: Buffer | string, depth = 0): MimePart {
  const text = typeof raw === 'string' ? raw : raw.toString('latin1'), gap = /^\r?\n|\r?\n\r?\n/.exec(text), body = gap ? text.slice(gap.index + gap[0].length) : ''
  const headers = text.slice(0, gap?.index).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).flatMap(line => { const at = line.indexOf(':'); return at > 0 ? [{ name: line.slice(0, at).trim(), value: decodeText(fromLatin(line.slice(at + 1).trim()), 'latin1') }] : [] })
  const of = (name: string) => headers.find(h => h.name.toLowerCase() === name)?.value ?? '', type = of('content-type') || 'text/plain'
  const named = type.split(';')[0].trim().toLowerCase(), many = named.startsWith('multipart/'), borders = many && depth < 10 ? [param(type, 'boundary'), /^--(\S.*)\r?\n(?=content-)/im.exec(body)?.[1].trimEnd()] : [], parts = borders.reduce<string[]>((found, border) => (found.length || !border ? found : split(body, border)), []), encoding = of('content-transfer-encoding').trim().toLowerCase()
  if (parts.length) return { mimeType: named, headers, bytes: Buffer.alloc(0), parts: parts.map(p => parseMime(p, depth + 1)) }
  const mimeType = many ? 'text/plain' : named
  const filename = param(of('content-disposition'), 'filename') ?? param(type, 'name')
  return { mimeType, headers, ...(filename && { filename }), bytes: encoding === 'base64' ? (mimeType.startsWith('text/') && !filename ? encodedText(body) : Buffer.from(body, 'base64')) : fromLatin(encoding === 'quoted-printable' ? unquoted(body) : body) }
}
