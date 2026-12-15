import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ApiClient, ApiClientError } from '../api/client'
import type { AppSumoLicense, AppSumoClaimNewProject, AppSumoClaimResponse } from '../types'
import { redeemReasonMessage, claimReasonMessage, isRetryableClaimReason } from '../utils/appsumo'

// Survives a reload or a key login in between redeem and claim — the buyer
// may land here, redeem, then paste an admin key (which the auth store's own
// login() flow could otherwise feel like "starting over").
const SESSION_KEY = 'impri_appsumo_claim'

interface StoredClaim {
  claim_token: string
  license: AppSumoLicense
  bound: boolean
}

function loadStoredClaim(): StoredClaim | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY)
    if (!raw) return null
    return JSON.parse(raw) as StoredClaim
  } catch {
    return null
  }
}

function saveStoredClaim(claim: StoredClaim): void {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(claim))
}

function clearStoredClaim(): void {
  sessionStorage.removeItem(SESSION_KEY)
}

type ClaimOpts = { adminKey?: string; newProject?: AppSumoClaimNewProject }

export const useAppSumoStore = defineStore('appsumo', () => {
  const stored = loadStoredClaim()
  const claimToken = ref<string | null>(stored?.claim_token ?? null)
  const license = ref<AppSumoLicense | null>(stored?.license ?? null)
  const bound = ref<boolean>(stored?.bound ?? false)

  // Whether we are currently sitting on /appsumo with nothing redeemed yet —
  // drives the "open AppSumo -> Activate" help text. Set from the URL once at
  // mount (see redeemFromUrl) and cleared once the flow finishes.
  const onAppSumoPath = ref(window.location.pathname === '/appsumo')

  const redeeming = ref(false)
  const redeemError = ref<string | null>(null)
  // Guards against a double onMounted (HMR, a stray re-render) re-sending the
  // same code: redeemFromUrl strips it from the URL synchronously before any
  // await, so in practice this is a second line of defense, not the only one.
  let redeemInFlight = false

  const claiming = ref(false)
  const claimError = ref<string | null>(null)
  const claimRetryable = ref(false)
  const claimResult = ref<AppSumoClaimResponse | null>(null)
  let lastClaimOpts: ClaimOpts | null = null

  // True whenever the activation screen should be shown instead of the
  // login screen or the main app — either we're on /appsumo, or a redeem is
  // in flight / pending claim, regardless of which URL the buyer is now on
  // (a reload after redeeming should not lose the pending claim).
  const active = computed(() => claimToken.value !== null || onAppSumoPath.value)

  /** Reads `?code=` once, strips it (and any `state=`) from the URL/history
   *  immediately, then redeems it. Call once from App.vue's onMounted. */
  async function redeemFromUrl(): Promise<void> {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    if (!code) return

    onAppSumoPath.value = true
    // Never let the activation code linger in the URL, history, or a reload —
    // it is effectively a one-time password.
    window.history.replaceState({}, '', '/appsumo')

    if (redeemInFlight || claimToken.value !== null) return
    redeemInFlight = true
    redeeming.value = true
    redeemError.value = null
    try {
      const client = new ApiClient('unused')
      const res = await client.appsumoRedeem(code)
      claimToken.value = res.claim_token
      license.value = res.license
      bound.value = res.bound
      saveStoredClaim({ claim_token: res.claim_token, license: res.license, bound: res.bound })
    } catch (err) {
      if (err instanceof ApiClientError) {
        redeemError.value = redeemReasonMessage(err.status, err.body.reason)
      } else {
        redeemError.value = 'Could not reach the Impri server.'
      }
    } finally {
      redeeming.value = false
    }
  }

  async function claim(opts: ClaimOpts): Promise<AppSumoClaimResponse | null> {
    if (!claimToken.value) return null
    lastClaimOpts = opts
    claiming.value = true
    claimError.value = null
    claimRetryable.value = false
    try {
      const client = new ApiClient('unused')
      const res = await client.appsumoClaim(claimToken.value, opts)
      claimResult.value = res
      return res
    } catch (err) {
      if (err instanceof ApiClientError) {
        claimError.value = claimReasonMessage(err.status, err.body.reason)
        claimRetryable.value = isRetryableClaimReason(err.status, err.body.reason)
      } else {
        claimError.value = 'Could not reach the Impri server.'
      }
      return null
    } finally {
      claiming.value = false
    }
  }

  async function retryClaim(): Promise<AppSumoClaimResponse | null> {
    if (!lastClaimOpts) return null
    return claim(lastClaimOpts)
  }

  /** Called once the buyer has finished (logged into the claimed/created
   *  project) — drops the pending claim and leaves /appsumo behind. */
  function finish(): void {
    clearStoredClaim()
    claimToken.value = null
    license.value = null
    bound.value = false
    claimResult.value = null
    claimError.value = null
    claimRetryable.value = false
    redeemError.value = null
    onAppSumoPath.value = false
    lastClaimOpts = null
    window.history.replaceState({}, '', '/')
  }

  return {
    claimToken,
    license,
    bound,
    active,
    redeeming,
    redeemError,
    claiming,
    claimError,
    claimRetryable,
    claimResult,
    redeemFromUrl,
    claim,
    retryClaim,
    finish,
  }
})
