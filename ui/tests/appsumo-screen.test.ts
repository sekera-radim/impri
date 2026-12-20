import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { shallowMount, config } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import AppSumoScreen from '../src/components/AppSumoScreen.vue'
import { useAppSumoStore } from '../src/stores/appsumo'
import { useAuthStore } from '../src/stores/auth'
import type { AppSumoLicense } from '../src/types'

// Vuetify components are stubbed but keep their default slot, so the test
// sees which branch of the screen's v-if chain is rendered without loading
// Vuetify (and its CSS) into jsdom.
const LICENSE: AppSumoLicense = {
  tier: 1,
  plan: 'ltd_tier1',
  limits: { approvals_per_month: 1000, watchers: 10, min_watcher_interval_sec: 300 },
}

function mountScreen(): string {
  return shallowMount(AppSumoScreen).text()
}

beforeEach(() => {
  config.global.renderStubDefaultSlot = true
  sessionStorage.clear()
  window.history.pushState({}, '', '/appsumo')
  setActivePinia(createPinia())
})

afterEach(() => {
  config.global.renderStubDefaultSlot = false
})

describe('AppSumoScreen states', () => {
  it('without a code or a claim: help text and the way back', () => {
    const text = mountScreen()
    expect(text).toContain('Open your AppSumo account')
    expect(text).toContain('Back to Impri')
    expect(text).not.toContain('Create a new project')
  })

  it('with a pending claim: the plan, both project choices and the way back', () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'c', license: LICENSE, bound: true }))
    const text = mountScreen()
    expect(text).toContain('Lifetime Tier 1 (AppSumo)')
    expect(text).toContain('1000 approvals / month')
    expect(text).toContain('Create a new project')
    expect(text).toContain('Use an existing project')
    expect(text).toContain('already active on another Impri project')
    expect(text).toContain('Back to Impri')
  })

  it('after a new project, also after a reload: the key and recovery code, without the way back', () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'c', license: LICENSE, bound: false }))
    sessionStorage.setItem(
      'impri_appsumo_result',
      JSON.stringify({ plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false, key: 'im_shown_once', recovery_code: 'imr_shown_once' }),
    )
    const text = mountScreen()
    expect(text).toContain('im_shown_once')
    expect(text).toContain('imr_shown_once')
    expect(text).toContain('Neither of these will be shown again')
    expect(text).not.toContain('Create a new project')
    expect(text).not.toContain('Back to Impri')
    expect(text).toContain('Continue to Impri')
  })

  it('confirming the saved key of a new project signs in and reports a new project', async () => {
    sessionStorage.setItem(
      'impri_appsumo_result',
      JSON.stringify({ plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false, key: 'im_shown_once', recovery_code: 'imr_shown_once' }),
    )
    const login = vi.spyOn(useAuthStore(), 'login').mockResolvedValue(true)
    const wrapper = shallowMount(AppSumoScreen)
    await (wrapper.vm as unknown as { finishNewProject: () => Promise<void> }).finishNewProject()
    expect(login).toHaveBeenCalledWith('im_shown_once')
    expect(wrapper.emitted('done')).toEqual([['new-project']])
  })

  it('a pasted key: reports whether the browser got signed in to the project with the plan', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'c', license: LICENSE, bound: false }))
    const store = useAppSumoStore()
    const claimResponse = { plan: 'ltd_tier1', tier: 1, project_id: 'proj_b', moved: false }
    vi.spyOn(store, 'claim').mockResolvedValue(claimResponse as never)
    const login = vi.spyOn(useAuthStore(), 'login')
    const vm = (wrapper: ReturnType<typeof shallowMount>) =>
      wrapper.vm as unknown as { adminKeyInput: string; claimWithPastedKey: () => Promise<void> }

    login.mockResolvedValueOnce(false)
    const failed = shallowMount(AppSumoScreen)
    vm(failed).adminKeyInput = 'im_project_b'
    await vm(failed).claimWithPastedKey()
    expect(login).toHaveBeenLastCalledWith('im_project_b')
    expect(failed.emitted('done')).toEqual([['signed-in-elsewhere-or-out']])
    expect(store.active).toBe(false)

    login.mockResolvedValueOnce(true)
    const ok = shallowMount(AppSumoScreen)
    vm(ok).adminKeyInput = 'im_project_b'
    await vm(ok).claimWithPastedKey()
    expect(ok.emitted('done')).toEqual([['existing-project']])
  })

  it('a failed sign-in after a new project keeps the key on screen and shows why', async () => {
    sessionStorage.setItem(
      'impri_appsumo_result',
      JSON.stringify({ plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false, key: 'im_shown_once', recovery_code: 'imr_shown_once' }),
    )
    const auth = useAuthStore()
    vi.spyOn(auth, 'login').mockImplementation(async () => {
      auth.loginError = 'Could not reach the Impri server.'
      return false
    })
    const wrapper = shallowMount(AppSumoScreen)
    await (wrapper.vm as unknown as { finishNewProject: () => Promise<void> }).finishNewProject()
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('done')).toBeUndefined()
    expect(wrapper.text()).toContain('im_shown_once')
    expect(wrapper.text()).toContain('Could not reach the Impri server.')
  })

  it('a failed second code while the key is shown: the key stays and the error is visible', () => {
    sessionStorage.setItem(
      'impri_appsumo_result',
      JSON.stringify({ plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false, key: 'im_shown_once', recovery_code: 'imr_shown_once' }),
    )
    const wrapper = shallowMount(AppSumoScreen)
    useAppSumoStore().redeemError = 'This activation link is no longer valid.'
    return wrapper.vm.$nextTick().then(() => {
      expect(wrapper.text()).toContain('im_shown_once')
      expect(wrapper.text()).toContain('This activation link is no longer valid.')
    })
  })
})
