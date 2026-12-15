import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { shallowMount, config } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import UsageScreen from '../src/components/UsageScreen.vue'
import { useUsageStore } from '../src/stores/usage'
import type { UsageResponse } from '../src/types'

// Vuetify components are stubbed but keep their default slot, so the chips'
// text is visible without loading Vuetify into jsdom.
function usage(tier: string): UsageResponse {
  return {
    project_id: 'proj_1',
    billing_active: true,
    tier,
    subscription_status: null,
    current_period_end: null,
    period: { start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) },
    actions: { created_this_period: 0, pending: 0, approved: 0, rejected: 0, expired: 0, executed: 0, execute_failed: 0 },
    approvals: { used: 0, limit: 3000, remaining: 3000 },
    watchers: { active: 0, degraded: 0, paused: 0, total: 0, limit: 25, remaining: 25 },
    limits: { approvals_per_month: 3000, watchers: 25, min_watcher_interval_sec: 300 },
    webhook_delivery: { dlq_size: 0, pending: 0, in_retry: 0 },
    has_recovery_code: true,
    ts: 0,
  }
}

function mountWith(tier: string): string {
  const store = useUsageStore()
  vi.spyOn(store, 'fetchUsage').mockResolvedValue()
  store.usage = usage(tier)
  return shallowMount(UsageScreen).text()
}

beforeEach(() => {
  config.global.renderStubDefaultSlot = true
  setActivePinia(createPinia())
})

afterEach(() => {
  config.global.renderStubDefaultSlot = false
})

describe('UsageScreen plan chip', () => {
  it('names a lifetime plan instead of showing its internal id', () => {
    const text = mountWith('ltd_tier2')
    expect(text).toContain('Lifetime Tier 2')
    expect(text).not.toContain('ltd_tier2')
  })

  it('keeps the subscription tier name as it was', () => {
    expect(mountWith('indie')).toContain('indie')
  })
})
