import { Check, Copy } from 'lucide-react'
import { lexer, type Token, type Tokens } from 'marked'
import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** Hears which link inside the CRM was clicked. Answering true means it has been dealt with. */
type Go = (href: string) => boolean | void

/**
 * What AI wrote, drawn as React elements and never as HTML. Tags show up as plain text and pictures are left out,
 * so words from outside that AI repeats cannot run anything, load anything or hide where a link goes.
 * `writing`: more is on its way, so marks that are only half there stay hidden.
 */
export const Markdown = memo(function Markdown({ text, onNavigate, writing, className }: { text: string; onNavigate?: Go; writing?: boolean; className?: string }) {
  const tokens = useMemo(() => lexer(writing ? tidy(text) : text, { gfm: true, breaks: true }), [text, writing])
  return <div className={cn('space-y-3 leading-relaxed [overflow-wrap:anywhere]', className)}>{blocks(tokens, onNavigate)}</div>
})

export function spoken(text: string): string[] {
  const words = (tokens: Token[] = []): string => tokens.map(t => t.type === 'code' || t.type === 'hr' || t.type === 'space' ? ''
    : t.type === 'list' ? (t as Tokens.List).items.map(item => `${words(item.tokens)}\n`).join('')
    : t.type === 'table' ? [(t as Tokens.Table).header, ...(t as Tokens.Table).rows].map(row => `${row.map(c => words(c.tokens)).join(', ')}\n`).join('')
    : `${'tokens' in t && t.tokens ? words(t.tokens) : 'text' in t ? t.text : ''}${/^(heading|paragraph|blockquote)$/.test(t.type) ? '\n' : ''}`).join('')
  return words(lexer(text, { gfm: true, breaks: true })).split(/\n+|(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean)
}

/** The end of a text that is still being written, without the raw marks that would flash by. */
function tidy(text: string) {
  // Inside code everything is meant as it is.
  if ((text.match(/^ {0,3}```/gm)?.length ?? 0) % 2) return text.replace(/\n`{1,2}$/, '')
  // A table only becomes one with its second line. A link with its closing bracket.
  let t = text.replace(/(^|\n)\|[^\n]*(\n[|\s:-]*)?$/, '$1').replace(/\[([^[\]]*)(\]\([^)\s]*)?$/, '$1').replace(/(^|\n)(#{1,6}|[-*+]|\d+\.) ?$/, '$1').replace(/[*_~`]+$/, '')
  const last = t.slice(t.lastIndexOf('\n') + 1)
  if ((last.match(/`/g)?.length ?? 0) % 2) t += '`'
  else if ((last.match(/\*\*/g)?.length ?? 0) % 2) t = `${t.trimEnd()}**`
  return t
}

const blocks = (tokens: Token[], go?: Go): ReactNode => tokens.map((t, i) => <Block key={i} token={t} go={go} />)
/** Drawn again only when its own words change, so a long answer stays smooth while its last line grows. */
const Block = memo(function Block({ token: t, go }: { token: Token; go?: Go }): ReactNode {
  switch (t.type) {
    case 'space': return null
    case 'heading': return <p className={cn('font-semibold', t.depth <= 2 && 'pt-1 text-[15px]')}>{inline(t.tokens, go)}</p>
    case 'hr': return <hr />
    case 'code': return <Code text={t.text} lang={t.lang} />
    case 'blockquote': return <blockquote className="space-y-2 border-l-2 pl-3 text-muted-foreground">{blocks(t.tokens ?? [], go)}</blockquote>
    case 'list': {
      const List = t.ordered ? 'ol' : 'ul'
      return <List start={t.ordered && t.start !== 1 ? Number(t.start) : undefined} className={cn('space-y-1 pl-5 marker:text-muted-foreground', t.ordered ? 'list-decimal' : 'list-disc')}>{(t as Tokens.List).items.map((item, n) => <li key={n} className="space-y-1">{blocks(item.tokens, go)}</li>)}</List>
    }
    case 'table': return (
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-[13px] [overflow-wrap:normal]">
          <thead><tr className="border-b bg-muted/50">{(t as Tokens.Table).header.map((c, n) => <th key={n} className="px-2.5 py-1.5 text-left font-medium whitespace-nowrap">{inline(c.tokens, go)}</th>)}</tr></thead>
          <tbody className="divide-y">{(t as Tokens.Table).rows.map((row, r) => <tr key={r}>{row.map((c, n) => <td key={n} className="px-2.5 py-1.5 align-top tabular-nums">{inline(c.tokens, go)}</td>)}</tr>)}</tbody>
        </table>
      </div>
    )
    // Inside a list item, a line of text is its own block.
    case 'text': return inline(t.tokens ?? [t], go)
    case 'paragraph': return <p>{inline(t.tokens, go)}</p>
    case 'checkbox': return <span className="mr-1.5 text-muted-foreground">{t.checked ? '[x]' : '[ ]'}</span>
    default: return <p>{t.raw}</p>
  }
}, (a, b) => a.token.raw === b.token.raw && a.token.type === b.token.type && a.go === b.go)

function Code({ text, lang }: { text: string; lang?: string }) {
  return (
    <div className="overflow-hidden rounded-lg border bg-muted/50 [overflow-wrap:normal]">
      <div className="flex h-8 items-center justify-between border-b pr-1 pl-3 text-xs text-muted-foreground"><span className="truncate">{lang?.split(/\s/)[0] || 'Text'}</span><CopyButton text={text} size="icon-xs" label="Copy code" /></div>
      <pre className="overflow-x-auto p-3 text-xs leading-relaxed"><code>{text}</code></pre>
    </div>
  )
}
/** Puts something on the clipboard and says so on the button itself. */
export function CopyButton({ text, label = 'Copy', size = 'icon-sm', className }: { text: string; label?: string; size?: 'icon-xs' | 'icon-sm'; className?: string }) {
  const [done, setDone] = useState(false), timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  return <Button type="button" variant="ghost" size={size} aria-label={done ? 'Copied' : label} title={done ? 'Copied' : label} className={cn('text-muted-foreground', className)} onClick={() => { void navigator.clipboard.writeText(text).then(() => { setDone(true); clearTimeout(timer.current); timer.current = window.setTimeout(setDone, 1500, false) }) }}>{done ? <Check className="text-success" /> : <Copy />}</Button>
}

function inline(tokens: Token[] = [], go?: Go): ReactNode {
  return tokens.map((t, i) => {
    switch (t.type) {
      case 'strong': return <strong key={i} className="font-semibold">{inline(t.tokens, go)}</strong>
      case 'em': return <em key={i}>{inline(t.tokens, go)}</em>
      case 'del': return <del key={i}>{inline(t.tokens, go)}</del>
      case 'codespan': return <code key={i} className="rounded bg-muted px-1 py-0.5 text-[0.9em]">{t.text}</code>
      case 'br': return <br key={i} />
      case 'image': return <Fragment key={i}>{t.text}</Fragment>
      case 'link': return <Anchor key={i} href={t.href} text={t.text} go={go}>{inline(t.tokens, go)}</Anchor>
      default: return <Fragment key={i}>{lines('text' in t ? String(t.text) : t.raw)}</Fragment>
    }
  })
}
const lines = (text: string) => text.split('\n').map((line, i) => <Fragment key={i}>{i > 0 && <br />}{line}</Fragment>)

const LINK = 'font-medium text-brand underline-offset-4 hover:underline'
function Anchor({ href, text, go, children }: { href: string; text: string; go?: Go; children: ReactNode }) {
  if (/^\/(?![/\\])/.test(href)) return <Link to={href} onClick={e => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && go?.(href) === true) e.preventDefault() }} className={LINK}>{children}</Link>
  if (!/^https?:\/\//i.test(href)) return <>{children}</>
  const host = URL.parse(href)?.host
  return <><a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{children}</a>{host && !text.includes(host) && <span className="text-muted-foreground"> ({host})</span>}</>
}
