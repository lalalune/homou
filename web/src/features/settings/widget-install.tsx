import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, CircleAlert, CircleCheck, CircleHelp, Copy, ExternalLink } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import type { SiteCheck, SiteItem, WidgetView } from '@shared/widget'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { CopyLink, shortUrl } from '@/features/calendar/booking-links'
import { api } from '@/lib/api'
import { ago, plural } from '@/lib/format'

export function CopyText({ text, label = 'Copy', variant = 'outline', size = 'sm' }: { text: string | (() => Promise<string>); label?: string; variant?: 'default' | 'outline' | 'ghost'; size?: 'default' | 'sm' | 'xs' }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(typeof text === 'string' ? text : await text()); setDone(true); setTimeout(() => setDone(false), 1500) }
    catch { toast.error('Your browser did not let the CRM copy it. Select the text and copy it yourself.') }
  }
  return <Button type="button" variant={variant} size={size} onClick={() => void copy()}>{done ? <Check /> : <Copy />}{done ? 'Copied' : label}</Button>
}

const WAYS = [['code', 'Any website'], ['tag', <span key="tag"><span className="max-sm:hidden">Google </span>Tag Manager</span>], ['none', 'No website']] as const
/** The code for a website, or the page of its own for people who have none. */
export function Install({ view, quiet }: { view: WidgetView; /** The screen has a main button of its own. */ quiet?: boolean }) {
  const [way, setWay] = useState<string>('code'), code = way === 'tag' ? view.tagManager : view.code
  return (
    <div className="flex flex-col gap-3">
      <ToggleGroup type="single" variant="outline" size="sm" value={way} onValueChange={v => { if (v) setWay(v) }} aria-label="How you add it">{WAYS.map(([k, text]) => <ToggleGroupItem key={k} value={k} className="font-normal data-[state=on]:font-medium">{text}</ToggleGroupItem>)}</ToggleGroup>
      {way === 'none' ? (
        <>
          <p className="text-pretty text-muted-foreground">You have a page of your own with the same form. Send people the link, print it, or put it in your profile on social media. It can stand in for a website when you register for business texting, but reviewers like a real one better.</p>
          {view.links && <div className="flex items-center gap-1 rounded-lg border py-1.5 pr-1.5 pl-3.5"><a href={view.links.join} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-brand hover:underline">{shortUrl(view.links.join)}</a><Button variant="ghost" size="icon-sm" aria-label="Open the page" title="Open" asChild><a href={view.links.join} target="_blank" rel="noreferrer"><ExternalLink /></a></Button><CopyLink url={view.links.join} /></div>}
        </>
      ) : code && (
        <>
          <p className="text-pretty text-muted-foreground">{way === 'tag' ? 'Make a new tag of the type "Custom HTML", paste this, and let it start on "All pages".' : 'Paste this on every page, just before </body>. Website builders have a place for it, often called "Custom code" or "Footer code".'}</p>
          <pre className="rounded-lg border bg-muted/50 px-3.5 py-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{code}</pre>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2"><CopyText text={code} label="Copy code" variant={quiet ? 'outline' : 'default'} /><p className="min-w-48 flex-1 text-[13px] text-pretty text-muted-foreground">Changes you make here show up on your website within minutes, without new code.</p></div>
        </>
      )}
    </div>
  )
}

const ICONS = { ok: <CircleCheck className="text-success" />, fix: <CircleAlert className="text-warning" />, unknown: <CircleHelp className="text-muted-foreground" /> }
function Item({ item: i }: { item: SiteItem }) {
  return (
    <li className="flex gap-3 px-3.5 py-3 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
      {ICONS[i.state]}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        <p className="wrap-anywhere"><span className="sr-only">{{ ok: 'Fine: ', fix: 'To fix: ', unknown: 'Look yourself: ' }[i.state]}</span>{i.title}{i.url && <a href={i.url} target="_blank" rel="noreferrer" className="ml-1.5 inline-flex translate-y-0.5 text-muted-foreground hover:text-foreground" aria-label="Open it" title={i.url}><ExternalLink className="size-3.5" /></a>}</p>
        {i.fix && <p className="text-[13px] text-pretty text-muted-foreground">{i.fix}</p>}
        {i.copy && <div className="flex w-full items-start gap-2 rounded-md bg-muted/60 py-1.5 pr-1.5 pl-2.5"><code className="min-w-0 flex-1 py-0.5 text-[13px] whitespace-pre-wrap wrap-anywhere">{i.copy}</code><CopyText text={i.copy} variant="ghost" size="xs" /></div>}
      </div>
    </li>
  )
}
/** Looks at the owner's website for what carriers want to find there. */
export function CheckSite({ view }: { view: WidgetView }) {
  const qc = useQueryClient(), known = view.check?.url ?? view.website, [draft, setDraft] = useState<string | null>(null)
  const check = useMutation({ mutationFn: (url: string) => api.post<SiteCheck>('/widget/check', { url }), onSuccess: result => { setDraft(null); qc.setQueryData<WidgetView>(['settings', 'widget'], old => old && { ...old, check: result }) } })
  const url = (draft ?? shortUrl(known)).trim(), c = view.check, left = c?.items.filter(i => i.state === 'fix').length ?? 0
  return (
    <div className="flex flex-col gap-3">
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); if (url && !check.isPending) check.mutate(url) }}>
        <InputGroup className="flex-1"><InputGroupAddon>https://</InputGroupAddon><InputGroupInput aria-label="Address of your website" placeholder="example.com" inputMode="url" spellCheck={false} autoComplete="off" className="pl-0.5!" value={draft ?? shortUrl(known)} onChange={e => setDraft(e.target.value.replace(/^\s*https?:\/\//i, ''))} /></InputGroup>
        <Button variant="outline" disabled={!url || check.isPending}>{check.isPending && <Spinner />}{check.isPending ? 'Looking' : c ? 'Check again' : 'Check my website'}</Button>
      </form>
      {c && (
        <div className={check.isPending ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={check.isPending}>
          <p role="status" className="mb-2 text-[13px] text-muted-foreground">{c.problem ? <span className="text-destructive">{shortUrl(c.url)} could not be looked at. {c.problem}.</span> : <>{left ? `${plural(left, 'thing')} to fix` : c.items.some(i => i.state === 'unknown') ? 'Nothing wrong was found' : 'Everything is there'} on {shortUrl(c.url)}. {c.pages === 1 ? 'Looked at one page' : `Looked at ${c.pages} pages`} {ago(c.at)}.</>}</p>
          {c.items.length > 0 && <ul className="divide-y rounded-lg border">{c.items.map(i => <Item key={i.key} item={i} />)}</ul>}
        </div>
      )}
    </div>
  )
}
