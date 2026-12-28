import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { shallowMount, config, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import NotificationsScreen from '../src/components/NotificationsScreen.vue'
import { useAuthStore } from '../src/stores/auth'
import { ApiClient } from '../src/api/client'
import type { NotificationChannel } from '../src/types'

// A channel as Add to Slack makes it (secrets come back masked from the API).
const SHARED: NotificationChannel = {
  id: 'ch_shared',
  name: 'Slack (Acme)',
  type: 'slack',
  enabled: true,
  digest_window_sec: 60,
  config: {
    shared_app: true,
    approval_mode: true,
    bot_token: '••••',
    team_id: 'TACME0001',
    team_name: 'Acme',
    slack_channel_id: 'C0APPROVAL',
    slack_channel_name: '#approvals',
    allowed_approver_slack_user_ids: ['U0INSTALL1'],
    button_secret: '••••',
  },
} as unknown as NotificationChannel

type ScreenVm = {
  openEdit: (ch: NotificationChannel) => void
  submitDialog: () => Promise<void>
  form: { configSlackAllowedApproverIds: string }
  formError: string | null
}

async function mountScreen() {
  const wrapper = shallowMount(NotificationsScreen)
  await flushPromises()
  return { wrapper, vm: wrapper.vm as unknown as ScreenVm }
}

beforeEach(() => {
  config.global.renderStubDefaultSlot = true
  setActivePinia(createPinia())
  useAuthStore().apiKey = 'im_test_key'
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ available: true }) }))
  vi.spyOn(ApiClient.prototype, 'listChannels').mockResolvedValue({ items: [SHARED] } as never)
})

afterEach(() => {
  config.global.renderStubDefaultSlot = false
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Editing a Slack channel made by Add to Slack', () => {
  it('shows the workspace, channel and approver list, not the fields of a self-made Slack app', async () => {
    const { wrapper, vm } = await mountScreen()
    vm.openEdit(SHARED)
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('Connected with Add to Slack')
    expect(text).toContain('Acme · #approvals')
    expect(wrapper.html()).toContain('Who can approve from Slack')
    expect(wrapper.html()).not.toContain('Signing secret')
    expect(wrapper.html()).not.toContain('Channel ID *')
    expect(wrapper.html()).not.toContain('Interactivity Request URL')
    expect(vm.form.configSlackAllowedApproverIds).toBe('U0INSTALL1')
  })

  it('saves only the approver list', async () => {
    const update = vi.spyOn(ApiClient.prototype, 'updateChannel').mockResolvedValue(SHARED)
    const { vm } = await mountScreen()
    vm.openEdit(SHARED)
    vm.form.configSlackAllowedApproverIds = 'U0INSTALL1\nU0TEAMMATE\nW0GRIDUSER'
    await vm.submitDialog()
    expect(vm.formError).toBeNull()
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0][1].config).toEqual({
      allowed_approver_slack_user_ids: ['U0INSTALL1', 'U0TEAMMATE', 'W0GRIDUSER'],
    })
  })

  it('does not save an empty approver list', async () => {
    const update = vi.spyOn(ApiClient.prototype, 'updateChannel').mockResolvedValue(SHARED)
    const { vm } = await mountScreen()
    vm.openEdit(SHARED)
    vm.form.configSlackAllowedApproverIds = ''
    await vm.submitDialog()
    expect(vm.formError).toContain('nobody can approve')
    expect(update).not.toHaveBeenCalled()
  })
})
