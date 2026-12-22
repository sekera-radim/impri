import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, config, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import GettingStarted from '../src/components/GettingStarted.vue'
import { ApiClient, ApiClientError } from '../src/api/client'
import { useAuthStore } from '../src/stores/auth'

const SIGNED_IN = 'im_signed_in_admin_key'

// Vuetify is not loaded: its tags render as plain elements, so clicks and text work.
function open() {
  const auth = useAuthStore()
  auth.apiKey = SIGNED_IN
  const wrapper = mount(GettingStarted)
  ;(wrapper.vm as unknown as { showQuickstart: boolean }).showQuickstart = true
  return wrapper
}

const createButton = (wrapper: ReturnType<typeof open>) =>
  wrapper.findAll('v-btn').find(b => b.text().includes('Create a key for your agent'))!

beforeEach(() => {
  config.global.config.warnHandler = () => {}
  setActivePinia(createPinia())
})
afterEach(() => vi.restoreAllMocks())

describe('GettingStarted agent snippets', () => {
  it('never show the signed-in key, which could approve what the agent asks for', async () => {
    const wrapper = open()
    await flushPromises()
    expect(wrapper.html()).toContain('IMPRI_API_KEY=im_YOUR_KEY')
    expect(wrapper.html()).not.toContain(SIGNED_IN)
  })

  it('get a propose key when the user asks for one', async () => {
    const createKey = vi.spyOn(ApiClient.prototype, 'createKey').mockResolvedValue({ id: 'key_1', key: 'im_agent_key' })
    const wrapper = open()
    await flushPromises()
    await createButton(wrapper).trigger('click')
    await flushPromises()
    expect(createKey).toHaveBeenCalledWith('agent', ['propose'])
    expect(wrapper.html()).toContain('IMPRI_API_KEY=im_agent_key')
    expect(wrapper.html()).not.toContain(SIGNED_IN)
  })

  it('make one key however often the button is pressed, and warn before losing it', async () => {
    const createKey = vi.spyOn(ApiClient.prototype, 'createKey').mockResolvedValue({ id: 'key_1', key: 'im_agent_key' })
    const wrapper = open()
    await flushPromises()
    const button = createButton(wrapper)
    void button.trigger('click')
    void button.trigger('click')
    await flushPromises()
    expect(createKey).toHaveBeenCalledTimes(1)
    const close = wrapper.find('[aria-label="Dismiss"]')
    await close.trigger('click')
    expect(wrapper.emitted('dismiss')).toBeUndefined()
    expect(wrapper.text()).toContain("haven't copied your agent's key")
    await close.trigger('click')
    expect(wrapper.emitted('dismiss')).toHaveLength(1)
  })

  it('say who can create a key when this one cannot', async () => {
    vi.spyOn(ApiClient.prototype, 'createKey').mockRejectedValue(new ApiClientError(403, { error: 'Forbidden' }))
    const wrapper = open()
    await flushPromises()
    await createButton(wrapper).trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Only an "admin" key can create keys')
  })
})
