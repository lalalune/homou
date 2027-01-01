// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { COMPANIES, EFFORTS, type Model, type ModelsView } from '../shared/models.ts'

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
Element.prototype.scrollIntoView = () => {}
const { queryClient } = await import('../web/src/lib/queries')
const { MODELS_KEY } = await import('../web/src/features/models/data')
const { Composer } = await import('../web/src/features/chat/composer')
const { ask } = await import('../web/src/features/chat/store')

const can = { tools: true, pictures: true, pdf: true }, asked: Record<string, unknown>[] = [], kept: Record<string, unknown> = {}
const SOL: Model = { id: 'openai/gpt-6.2-sol', company: 'openai', name: 'GPT-6.2 Sol', top: true, tier: 'smart', price: { input: 2, output: 10 }, can, context: 1_000_000, efforts: [...EFFORTS], rush: true }
const PLAIN: Model = { ...SOL, id: 'mistral/mistral-5-flash', company: 'mistral', name: 'Mistral 5 Flash', efforts: ['low', 'high'], rush: false }
let root: Root
const button = (label: string) => document.querySelector<HTMLElement>(`button[aria-label^="${label}"]`)!
const level = (name: string) => [...document.querySelectorAll<HTMLElement>('[aria-label="How much it thinks"] button')].find(b => b.textContent === name)
const click = (el: HTMLElement) => act(async () => el.click())

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/prefs/')) { kept[url.split('/').pop()!] = JSON.parse(init!.body as string).value; return Response.json({}) }
    if (url.endsWith('/ai/chat')) { asked.push(JSON.parse(init!.body as string)); return Response.json({ error: 'Not now' }, { status: 503 }) }
    return new Promise(() => {})
  })
  asked.length = 0
  queryClient.setDefaultOptions({ queries: { staleTime: Infinity, retry: false } })
  queryClient.setQueryData(['prefs'], {})
  queryClient.setQueryData(MODELS_KEY, { companies: COMPANIES.map(key => ({ key, connected: key === 'openai' || key === 'mistral', mode: 'key', problem: null })), models: [SOL, PLAIN], uses: { smart: SOL.id, fast: null, best: null }, chosen: { smart: null, fast: null }, listens: null } as unknown as ModelsView)
  document.body.innerHTML = '<div></div>'
  root = createRoot(document.body.firstElementChild!)
  await act(async () => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(MemoryRouter, null, createElement(Composer, { threadId: null, onSend() {}, onStop() {}, placeholder: 'Ask' })))))
})
afterEach(async () => { await act(async () => root.unmount()); queryClient.clear() })

it('asks as before until something is chosen, then goes along with every question and stays', async () => {
  ask(null, { text: 'Hi', model: 'smart' })
  expect(asked[0]).toMatchObject({ rush: false }); expect(asked[0]).not.toHaveProperty('effort')
  await click(button('Model'))
  expect(level('Low')!.dataset.state).toBe('on')
  await click(level('Highest')!)
  await click(document.querySelector<HTMLElement>('[role=switch]')!)
  expect(kept).toEqual({ ai_chat_effort: 'xhigh', ai_chat_rush: true })
  await vi.waitFor(async () => { await act(async () => {}); expect(document.querySelector('[role=img][aria-label="Highest thinking, Faster answers"]')).toBeTruthy() })
  ask(null, { text: 'Hi', model: 'smart' })
  expect(asked[1]).toMatchObject({ effort: 'xhigh', rush: true })
})
it('leaves out what a model does not know, so the screen never promises more than it does', async () => {
  await act(async () => { queryClient.setQueryData(['prefs'], { ai_chat_effort: 'xhigh', ai_chat_rush: true, ai_chat_model: PLAIN.id }) })
  await click(button('Model'))
  expect([level('Low')!.dataset.state, level('High')!.dataset.state, level('Highest')]).toEqual(['on', 'off', undefined])
  expect(document.querySelector('[role=switch]')).toBeNull()
  ask(null, { text: 'Hi', model: PLAIN.id })
  expect(asked[0]).toMatchObject({ rush: false }); expect(asked[0]).not.toHaveProperty('effort')
})
