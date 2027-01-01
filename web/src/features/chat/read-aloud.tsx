import { Square, Volume2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { spoken } from '@/features/ai/markdown'

export function ReadAloud({ text }: { text: string }) {
  const [on, setOn] = useState(false), turn = useRef<object | null>(null), parts = useMemo(() => spoken(text), [text])
  const stop = () => { if (!turn.current) return; turn.current = null; speechSynthesis.cancel(); setOn(false) }
  useEffect(() => () => { if (turn.current) speechSynthesis.cancel() }, [])
  if (!('speechSynthesis' in window) || !parts.length) return null
  const start = () => {
    const mine = turn.current = {}, over = () => { if (turn.current === mine) { turn.current = null; setOn(false) } }
    speechSynthesis.cancel()
    parts.forEach((part, i) => {
      const u = new SpeechSynthesisUtterance(part)
      u.lang = navigator.language
      u.onerror = ({ error }) => { if (turn.current === mine && error !== 'interrupted' && error !== 'canceled') toast.error('Your computer could not read this aloud.'); over() }
      if (i === parts.length - 1) u.onend = over
      speechSynthesis.speak(u)
    })
    setOn(true)
  }
  return <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={on ? 'Stop reading' : 'Read aloud'} title={on ? 'Stop reading' : 'Read aloud'} onClick={on ? stop : start}>{on ? <Square className="size-2.5 fill-current" /> : <Volume2 />}</Button>
}
