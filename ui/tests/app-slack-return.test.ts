import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { shallowMount, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import App from '../src/App.vue'

// App reads the theme; the real Vuetify is not loaded into jsdom.
vi.mock('vuetify', () => ({ useTheme: () => ({ global: { name: { value: 'light' }, current: { value: { dark: false } } } }) }))

// Add to Slack sends the browser back to the app root with ?slack=…; the result is shown on the
// Notifications tab, so the app must open it instead of the inbox.
beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.pushState({}, '', '/')
})

async function tabAfterLoading(search: string): Promise<string> {
  window.history.pushState({}, '', `/${search}`)
  const wrapper = shallowMount(App)
  await flushPromises()
  return (wrapper.vm as unknown as { activeTab: string }).activeTab
}

describe('App after Add to Slack', () => {
  it.each(['?slack=connected', '?slack=error&reason=invalid_state'])('%s opens Notifications', async (search) => {
    expect(await tabAfterLoading(search)).toBe('notifications')
  })

  it('without the parameter the app opens the inbox', async () => {
    expect(await tabAfterLoading('')).toBe('inbox')
  })
})
