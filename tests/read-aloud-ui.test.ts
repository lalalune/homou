// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

class Said { static all: Said[] = []; lang = ''; onend?: () => void; onerror?: (e: { error: string }) => void; text: string; constructor(text: string) { this.text = text } }
const cancel = vi.fn(() => { const cut = Said.all; Said.all = []; for (const u of cut) u.onerror?.({ error: 'interrupted' }) })
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
vi.stubGlobal('SpeechSynthesisUtterance', Said)
window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
Object.assign(window, { speechSynthesis: { speak: (u: Said) => { Said.all.push(u) }, cancel } })
const { spoken } = await import('../web/src/features/ai/markdown')
const { Answer } = await import('../web/src/features/chat/turn')

let root: Root
const answer = (text: string) => createElement(Answer, { key: text, steps: [], text, working: false, live: false, last: true, onNavigate() {}, onRetry() {}, onSwitch() {} } as ComponentProps<typeof Answer>)
const buttons = () => [...document.querySelectorAll<HTMLElement>('button[aria-label="Read aloud"], button[aria-label="Stop reading"]')]
const click = (el: HTMLElement) => act(async () => el.click())
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Said.all = []; cancel.mockClear()
  document.body.innerHTML = '<div></div>'
  root = createRoot(document.body.firstElementChild!)
  await act(async () => root.render(createElement(MemoryRouter, null, answer('**Maya** wrote. Call her.'), answer('Nothing else.'))))
})
afterEach(() => act(async () => root.unmount()))

it('reads the words and none of the marks', () => {
  expect(spoken('# Today\n\nCall **Maya** at 3.30, see [her page](/contacts/1). Then:\n\n- One\n- `Two`\n\n```js\nlet x\n```\n\n| Name | Value |\n|---|---|\n| Acme | $1.5 |')).toEqual(['Today', 'Call Maya at 3.30, see her page.', 'Then:', 'One', 'Two', 'Name, Value', 'Acme, $1.5'])
})
it('reads one answer at a time, stops with a click, and is ready again at the end', async () => {
  const [first, second] = buttons()
  await click(first)
  expect(Said.all.map(u => u.text)).toEqual(['Maya wrote.', 'Call her.'])
  expect(first.getAttribute('aria-label')).toBe('Stop reading')
  await click(second)
  expect(Said.all.map(u => u.text)).toEqual(['Nothing else.'])
  expect(buttons().map(b => b.getAttribute('aria-label'))).toEqual(['Read aloud', 'Stop reading'])
  await act(async () => { Said.all[0].onend!() })
  expect(second.getAttribute('aria-label')).toBe('Read aloud')
  await click(first); await click(first)
  expect([Said.all, first.getAttribute('aria-label')]).toEqual([[], 'Read aloud'])
})
it('is not there for an answer that is only code', async () => {
  await act(async () => root.render(createElement(MemoryRouter, null, answer('```js\nlet x = 1\n```'), answer('Here it is:\n\n```js\nlet x = 1\n```'))))
  expect(buttons()).toHaveLength(1)
  await click(buttons()[0])
  expect(Said.all.map(u => u.text)).toEqual(['Here it is:'])
})
it('is quiet once the chat is closed', async () => {
  await click(buttons()[0]); cancel.mockClear()
  await act(async () => root.render(createElement('div')))
  expect(cancel).toHaveBeenCalled()
})
