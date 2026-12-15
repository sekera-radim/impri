import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useAppSumoStore } from '../src/stores/appsumo'
import { redeemReasonMessage, claimReasonMessage, isRetryableClaimReason, isTerminalClaimReason } from '../src/utils/appsumo'
import type { AppSumoLicense } from '../src/types'

const LICENSE: AppSumoLicense = {
  tier: 2,
  plan: 'ltd_tier2',
  limits: { approvals_per_month: 1000, watchers: 10, min_watcher_interval_sec: 300 },
}

function mockFetch(status: number, body: unknown): void {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }))
}

// Fetch that only resolves once `resolve()` is called — used to pin down
// timing for the double-call guard test.
function deferredFetch(status: number, body: unknown): { resolve: () => void } {
  let resolveFn: () => void = () => {}
  const promise = new Promise<void>((r) => { resolveFn = r })
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => promise.then(() => ({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }))))
  return { resolve: resolveFn }
}

function setLocation(path: string): void {
  window.history.pushState({}, '', path)
}

beforeEach(() => {
  vi.unstubAllGlobals()
  setActivePinia(createPinia())
  sessionStorage.clear()
  setLocation('/')
})

// ─── reason → message mapping ──────────────────────────────────────────────

describe('redeemReasonMessage', () => {
  it('maps invalid_code to a "go back to AppSumo" message', () => {
    expect(redeemReasonMessage(400, 'invalid_code')).toMatch(/AppSumo/)
  })

  it('maps test_license', () => {
    expect(redeemReasonMessage(400, 'test_license')).toMatch(/test license/i)
  })

  it('maps license_deactivated', () => {
    expect(redeemReasonMessage(409, 'license_deactivated')).toMatch(/deactivated/i)
  })

  it('maps license_tier_unknown', () => {
    expect(redeemReasonMessage(409, 'license_tier_unknown')).toMatch(/support@impri\.dev/)
  })

  it('falls back on plain 404 (AppSumo not configured)', () => {
    expect(redeemReasonMessage(404, undefined)).toMatch(/not available/i)
  })

  it('falls back on plain 429 (rate limited)', () => {
    expect(redeemReasonMessage(429, undefined)).toMatch(/too many attempts/i)
  })

  it('has a generic fallback for an unknown reason', () => {
    expect(redeemReasonMessage(400, 'something_new')).toBeTruthy()
  })
})

describe('claimReasonMessage', () => {
  it('maps admin_required', () => {
    expect(claimReasonMessage(403, 'admin_required')).toMatch(/admin/i)
  })

  it('maps no_pending_license', () => {
    expect(claimReasonMessage(404, 'no_pending_license')).toMatch(/expired|used/i)
  })

  it('maps license_not_active to a retry-friendly message', () => {
    expect(claimReasonMessage(409, 'license_not_active')).toMatch(/few minutes/i)
  })

  it('maps project_has_subscription', () => {
    expect(claimReasonMessage(409, 'project_has_subscription')).toMatch(/subscription/i)
  })

  it('maps project_has_plan', () => {
    expect(claimReasonMessage(409, 'project_has_plan')).toMatch(/support@impri\.dev/)
  })

  it('falls back on plain 403 without a reason', () => {
    expect(claimReasonMessage(403, undefined)).toMatch(/admin/i)
  })
})

describe('isRetryableClaimReason', () => {
  it('is retryable for 409 license_not_active', () => {
    expect(isRetryableClaimReason(409, 'license_not_active')).toBe(true)
  })

  it('is not retryable for other 409 reasons', () => {
    expect(isRetryableClaimReason(409, 'project_has_license')).toBe(false)
  })

  it('is not retryable for a different status', () => {
    expect(isRetryableClaimReason(404, 'license_not_active')).toBe(false)
  })
})

// ─── useAppSumoStore.redeemFromUrl: query handling + replaceState ──────────

describe('useAppSumoStore.redeemFromUrl', () => {
  it('does nothing when there is no code param', async () => {
    setLocation('/')
    mockFetch(200, {})
    const store = useAppSumoStore()
    await store.redeemFromUrl()
    expect(fetch).not.toHaveBeenCalled()
    expect(store.license).toBeNull()
  })

  it('shows the help screen on /appsumo with no code', async () => {
    setLocation('/appsumo')
    const store = useAppSumoStore()
    expect(store.active).toBe(true)
    expect(store.license).toBeNull()
  })

  it('strips code and state from the URL immediately, before the request resolves', async () => {
    setLocation('/appsumo?code=abc123&state=')
    const { resolve } = deferredFetch(200, {
      claim_token: 'claim_1',
      license: LICENSE,
      bound: false,
    })
    const store = useAppSumoStore()
    const pending = store.redeemFromUrl()
    // URL is stripped synchronously, before the fetch promise ever settles.
    expect(window.location.pathname).toBe('/appsumo')
    expect(window.location.search).toBe('')
    resolve()
    await pending
    expect(store.license).toEqual(LICENSE)
  })

  it('stores claim_token, license and bound on success', async () => {
    setLocation('/appsumo?code=abc123')
    mockFetch(200, { claim_token: 'claim_1', license: LICENSE, bound: true })
    const store = useAppSumoStore()
    await store.redeemFromUrl()
    expect(store.claimToken).toBe('claim_1')
    expect(store.license).toEqual(LICENSE)
    expect(store.bound).toBe(true)
    expect(store.redeemError).toBeNull()
  })

  it('maps a redeem error via reason', async () => {
    setLocation('/appsumo?code=bad')
    mockFetch(400, { error: 'Bad Request', reason: 'invalid_code' })
    const store = useAppSumoStore()
    await store.redeemFromUrl()
    expect(store.redeemError).toMatch(/AppSumo/)
    expect(store.license).toBeNull()
  })

  it('guards against a second concurrent redeem for the same code', async () => {
    setLocation('/appsumo?code=abc123')
    const { resolve } = deferredFetch(200, { claim_token: 'claim_1', license: LICENSE, bound: false })
    const store = useAppSumoStore()
    const first = store.redeemFromUrl()
    // Simulate a stray re-invocation (e.g. a duplicate onMounted) that still
    // sees the original code before the URL change has propagated anywhere else.
    setLocation('/appsumo?code=abc123')
    const second = store.redeemFromUrl()
    resolve()
    await Promise.all([first, second])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(store.claimToken).toBe('claim_1')
  })
})

// ─── sessionStorage persistence ────────────────────────────────────────────

describe('useAppSumoStore sessionStorage persistence', () => {
  it('persists the claim across a simulated reload (new pinia + new store instance)', async () => {
    setLocation('/appsumo?code=abc123')
    mockFetch(200, { claim_token: 'claim_1', license: LICENSE, bound: false })
    const store = useAppSumoStore()
    await store.redeemFromUrl()

    const raw = sessionStorage.getItem('impri_appsumo_claim')
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw as string)).toMatchObject({ claim_token: 'claim_1', bound: false })

    // Simulate a reload: fresh Pinia, fresh store, and the buyer navigated
    // back to '/' in between (no ?code= any more, no /appsumo path either).
    setLocation('/')
    setActivePinia(createPinia())
    const reloaded = useAppSumoStore()
    expect(reloaded.claimToken).toBe('claim_1')
    expect(reloaded.license).toEqual(LICENSE)
    expect(reloaded.active).toBe(true)
  })

  it('finish() clears sessionStorage and resets state', async () => {
    setLocation('/appsumo?code=abc123')
    mockFetch(200, { claim_token: 'claim_1', license: LICENSE, bound: false })
    const store = useAppSumoStore()
    await store.redeemFromUrl()
    expect(sessionStorage.getItem('impri_appsumo_claim')).not.toBeNull()

    store.finish()

    expect(sessionStorage.getItem('impri_appsumo_claim')).toBeNull()
    expect(store.claimToken).toBeNull()
    expect(store.active).toBe(false)
    expect(window.location.pathname).toBe('/')
  })

  it('starts with no pending claim when sessionStorage is empty', () => {
    setLocation('/')
    const store = useAppSumoStore()
    expect(store.claimToken).toBeNull()
    expect(store.active).toBe(false)
  })

  it('ignores corrupted sessionStorage content instead of throwing', () => {
    sessionStorage.setItem('impri_appsumo_claim', '{not json')
    setLocation('/')
    expect(() => useAppSumoStore()).not.toThrow()
    const store = useAppSumoStore()
    expect(store.claimToken).toBeNull()
  })
})

// ─── useAppSumoStore.claim ──────────────────────────────────────────────────

describe('useAppSumoStore.claim', () => {
  async function redeemed(): Promise<ReturnType<typeof useAppSumoStore>> {
    setLocation('/appsumo?code=abc123')
    mockFetch(200, { claim_token: 'claim_1', license: LICENSE, bound: false })
    const store = useAppSumoStore()
    await store.redeemFromUrl()
    return store
  }

  it('claims a new project without an Authorization header and with new_project in the body', async () => {
    const store = await redeemed()
    mockFetch(200, { plan: 'ltd_tier2', tier: 2, project_id: 'proj_1', moved: false, key: 'im_new', recovery_code: 'imr_new' })
    const res = await store.claim({ newProject: { name: 'My project' } })
    const [, opts] = (vi.mocked(fetch)).mock.calls[0] as [string, RequestInit]
    expect((opts.headers as Record<string, string>)['Authorization']).toBeUndefined()
    const body = JSON.parse(opts.body as string) as { claim_token: string; new_project?: { name?: string } }
    expect(body.new_project).toEqual({ name: 'My project' })
    expect(res?.key).toBe('im_new')
    expect(store.claimResult?.recovery_code).toBe('imr_new')
  })

  it('claims an existing project with an Authorization header and no new_project', async () => {
    const store = await redeemed()
    mockFetch(200, { plan: 'ltd_tier2', tier: 2, project_id: 'proj_1', moved: true })
    await store.claim({ adminKey: 'im_admin' })
    const [, opts] = (vi.mocked(fetch)).mock.calls[0] as [string, RequestInit]
    expect((opts.headers as Record<string, string>)['Authorization']).toBe('Bearer im_admin')
    const body = JSON.parse(opts.body as string) as { new_project?: unknown }
    expect(body.new_project).toBeUndefined()
  })

  it('sets a retryable error on 409 license_not_active', async () => {
    const store = await redeemed()
    mockFetch(409, { error: 'Conflict', reason: 'license_not_active' })
    const res = await store.claim({ adminKey: 'im_admin' })
    expect(res).toBeNull()
    expect(store.claimError).toMatch(/few minutes/i)
    expect(store.claimRetryable).toBe(true)
  })

  it('sets a non-retryable error on 403 admin_required', async () => {
    const store = await redeemed()
    mockFetch(403, { error: 'Forbidden', reason: 'admin_required' })
    await store.claim({ adminKey: 'im_readonly' })
    expect(store.claimRetryable).toBe(false)
  })

  it('retryClaim() replays the last claim with the same options', async () => {
    const store = await redeemed()
    mockFetch(409, { error: 'Conflict', reason: 'license_not_active' })
    await store.claim({ adminKey: 'im_admin' })

    mockFetch(200, { plan: 'ltd_tier2', tier: 2, project_id: 'proj_1', moved: true })
    const res = await store.retryClaim()
    const [, opts] = (vi.mocked(fetch)).mock.calls[0] as [string, RequestInit]
    expect((opts.headers as Record<string, string>)['Authorization']).toBe('Bearer im_admin')
    expect(res?.project_id).toBe('proj_1')
    expect(store.claimError).toBeNull()
  })
})

// ─── stale claims and the way out ──────────────────────────────────────────

describe('useAppSumoStore stale claims', () => {
  it('a fresh activation code replaces a stored claim', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'old_claim', license: LICENSE, bound: false }))
    setLocation('/appsumo?code=fresh')
    mockFetch(200, { claim_token: 'new_claim', license: LICENSE, bound: true })
    const store = useAppSumoStore()
    await store.redeemFromUrl()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(store.claimToken).toBe('new_claim')
    expect(JSON.parse(sessionStorage.getItem('impri_appsumo_claim') as string).claim_token).toBe('new_claim')
  })

  it('a claim that can never succeed drops the stored claim and shows why', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'used_claim', license: LICENSE, bound: false }))
    setLocation('/')
    const store = useAppSumoStore()
    expect(store.active).toBe(true)
    mockFetch(404, { error: 'Not Found', reason: 'no_pending_license' })
    expect(await store.claim({ newProject: {} })).toBeNull()
    expect(store.claimToken).toBeNull()
    expect(sessionStorage.getItem('impri_appsumo_claim')).toBeNull()
    expect(store.redeemError).toMatch(/expired or was already used/)
    store.finish()
    expect(store.active).toBe(false)
  })

  it('a retryable claim error keeps the stored claim', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'claim_1', license: LICENSE, bound: false }))
    const store = useAppSumoStore()
    mockFetch(409, { error: 'Conflict', reason: 'license_not_active' })
    await store.claim({ newProject: {} })
    expect(store.claimToken).toBe('claim_1')
    expect(store.claimRetryable).toBe(true)
  })
})

describe('isTerminalClaimReason', () => {
  it('is true only when the claim token can never succeed', () => {
    expect(isTerminalClaimReason(404, 'no_pending_license')).toBe(true)
    expect(isTerminalClaimReason(404)).toBe(true)
    expect(isTerminalClaimReason(409, 'license_deactivated')).toBe(true)
    expect(isTerminalClaimReason(409, 'license_tier_unknown')).toBe(true)
    expect(isTerminalClaimReason(400, 'test_license')).toBe(true)
    expect(isTerminalClaimReason(409, 'license_not_active')).toBe(false)
    expect(isTerminalClaimReason(409, 'project_has_plan')).toBe(false)
    expect(isTerminalClaimReason(403, 'admin_required')).toBe(false)
    expect(isTerminalClaimReason(429, 'rate_limited')).toBe(false)
  })
})

describe('useAppSumoStore new-project result', () => {
  it('keeps the one-time key and recovery code across a reload until finish', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'claim_1', license: LICENSE, bound: false }))
    const result = { plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false, key: 'im_new', recovery_code: 'imr_new' }
    mockFetch(200, result)
    await useAppSumoStore().claim({ newProject: {} })

    setActivePinia(createPinia())
    const reloaded = useAppSumoStore()
    expect(reloaded.claimResult).toEqual(result)
    expect(reloaded.active).toBe(true)
    reloaded.finish()
    expect(sessionStorage.getItem('impri_appsumo_result')).toBeNull()
    expect(reloaded.active).toBe(false)
  })

  it('does not keep an existing-project result (it carries no secret)', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'claim_1', license: LICENSE, bound: false }))
    mockFetch(200, { plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false })
    await useAppSumoStore().claim({ adminKey: 'im_admin' })
    expect(sessionStorage.getItem('impri_appsumo_result')).toBeNull()
  })
})

describe('useAppSumoStore second code before the first key is saved', () => {
  it('shows the saved-key step first, then continues with the newer license', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'claim_1', license: LICENSE, bound: false }))
    const first = { plan: 'ltd_tier2', tier: 2, project_id: 'proj_1', moved: false, key: 'im_first', recovery_code: 'imr_first' }
    mockFetch(200, first)
    const store = useAppSumoStore()
    await store.claim({ newProject: {} })
    expect(store.claimToken).toBeNull()

    setLocation('/appsumo?code=second')
    mockFetch(200, { claim_token: 'claim_2', license: LICENSE, bound: false })
    await store.redeemFromUrl()
    expect(store.claimResult).toEqual(first)
    expect(store.claimToken).toBe('claim_2')

    expect(store.acknowledgeResult()).toBe(false)
    expect(store.claimResult).toBeNull()
    expect(store.claimToken).toBe('claim_2')
    expect(store.active).toBe(true)
  })

  it('acknowledging the only result ends the flow', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'claim_1', license: LICENSE, bound: false }))
    mockFetch(200, { plan: 'ltd_tier2', tier: 2, project_id: 'proj_1', moved: false, key: 'im_k', recovery_code: 'imr_k' })
    const store = useAppSumoStore()
    await store.claim({ newProject: {} })
    expect(store.acknowledgeResult()).toBe(true)
    expect(store.active).toBe(false)
  })
})

describe('useAppSumoStore existing-project claim', () => {
  it('keeps the pending claim until finish, so the screen does not fall back to the help text', async () => {
    sessionStorage.setItem('impri_appsumo_claim', JSON.stringify({ claim_token: 'claim_1', license: LICENSE, bound: false }))
    mockFetch(200, { plan: 'ltd_tier1', tier: 1, project_id: 'proj_1', moved: false })
    const store = useAppSumoStore()
    await store.claim({ adminKey: 'im_admin' })
    expect(store.license).toEqual(LICENSE)
    store.finish()
    expect(store.active).toBe(false)
  })
})
