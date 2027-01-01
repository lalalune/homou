// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { ContactLockRow } from '../web/src/features/contacts/contact-lock'
import { queryClient } from '../web/src/lib/queries'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('says who locked a contact and until when, and lets go by itself once that is over', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} } })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const lock = { targetKey: 'contact:c1', ownerId: 'kim', ownerName: 'Kim Lee', canUnlock: false, fencingToken: 1, expiresAt: Date.now() + 600_000, createdAt: 0, updatedAt: 0 }
  vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify(url.includes('/locks') ? [lock] : { rights: { write: true } }), { status: 200 }))
  const box = document.body.appendChild(document.createElement('div')), root = createRoot(box), pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const button = () => { const b = box.querySelector('button')!; return [b.getAttribute('aria-checked'), b.disabled] }
  await act(async () => { root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ContactLockRow, { contactId: 'c1' }))) })
  for (let i = 0; i < 50 && !box.textContent!.includes('Locked by'); i++) await pass(10)
  expect(box.textContent).toMatch(/Locked by Kim Lee until (today|tomorrow), /)
  expect(button()).toEqual(['true', true])
  await pass(600_000)
  expect(box.textContent).not.toContain('Locked by')
  expect(button()).toEqual(['false', false])
  act(() => root.unmount())
})
