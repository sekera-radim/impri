import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ApiClient, ApiClientError } from '../api/client'
import type { AppSumoLicense, AppSumoClaimNewProject, AppSumoClaimResponse } from '../types'
import {
  redeemReasonMessage,
  claimReasonMessage,
  isRetryableClaimReason,
  isTerminalClaimReason,
} from '../utils/appsumo'

// Survives a reload or a key login between redeem and claim.
const SESSION_KEY = 'impri_appsumo_claim'
// A new project's key and recovery code are shown once; kept for the tab's
// session until the buyer confirms saving them, so a reload does not lose
// them (the same tab already keeps the signed-in key in localStorage).
const RESULT_KEY = 'impri_appsumo_result'

interface PendingClaim {
  claim_token: string
  license: AppSumoLicense
  bound: boolean
}

function loadSession<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function saveSession(key: string, value: unknown): void {
  if (value === null) sessionStorage.removeItem(key)
  else sessionStorage.setItem(key, JSON.stringify(value))
}

type ClaimOpts = { adminKey?: string; newProject?: AppSumoClaimNewProject }

// redeem and claim are public endpoints: the client sends no key of its own.
const publicClient = () => new ApiClient('')

export const useAppSumoStore = defineStore('appsumo', () => {
  const pendingClaim = ref<PendingClaim | null>(loadSession<PendingClaim>(SESSION_KEY))

  function setPendingClaim(claim: PendingClaim | null): void {
    pendingClaim.value = claim
    saveSession(SESSION_KEY, claim)
  }

  const claimToken = computed(() => pendingClaim.value?.claim_token ?? null)
  const license = computed(() => pendingClaim.value?.license ?? null)
  const bound = computed(() => pendingClaim.value?.bound ?? false)

  // On /appsumo with nothing redeemed yet — drives the help text.
  const onAppSumoPath = ref(window.location.pathname === '/appsumo')

  const redeeming = ref(false)
  const redeemError = ref<string | null>(null)
  // A second onMounted (HMR, a re-render) must not send the same code again.
  let redeemInFlight = false

  const claiming = ref(false)
  const claimError = ref<string | null>(null)
  const claimRetryable = ref(false)
  const claimResult = ref<AppSumoClaimResponse | null>(loadSession<AppSumoClaimResponse>(RESULT_KEY))

  function setClaimResult(result: AppSumoClaimResponse | null): void {
    claimResult.value = result
    // Only a new project's result carries secrets worth surviving a reload.
    saveSession(RESULT_KEY, result?.key ? result : null)
  }
  let lastClaimOpts: ClaimOpts | null = null

  // Show the activation screen instead of login/main app while on /appsumo
  // or while a redeemed license waits for its project (also after a reload).
  const active = computed(() => pendingClaim.value !== null || claimResult.value !== null || onAppSumoPath.value)

  /** Reads `?code=` once, strips it (and `state=`) from the URL/history
   *  before any await, then redeems it. A fresh code from AppSumo replaces
   *  whatever claim is stored: it is newer, and the stored one may have
   *  expired or been used meanwhile. Call once from App.vue's onMounted. */
  async function redeemFromUrl(): Promise<void> {
    const code = new URLSearchParams(window.location.search).get('code')
    if (!code) return

    onAppSumoPath.value = true
    // The activation code is effectively a one-time password.
    window.history.replaceState({}, '', '/appsumo')

    if (redeemInFlight) return
    redeemInFlight = true
    redeeming.value = true
    redeemError.value = null
    claimError.value = null
    setPendingClaim(null)
    try {
      const res = await publicClient().appsumoRedeem(code)
      setPendingClaim({ claim_token: res.claim_token, license: res.license, bound: res.bound })
    } catch (err) {
      redeemError.value =
        err instanceof ApiClientError
          ? redeemReasonMessage(err.status, err.body.reason)
          : 'Could not reach the Impri server.'
    } finally {
      redeeming.value = false
      redeemInFlight = false
    }
  }

  async function claim(opts: ClaimOpts): Promise<AppSumoClaimResponse | null> {
    if (!pendingClaim.value) return null
    lastClaimOpts = opts
    claiming.value = true
    claimError.value = null
    claimRetryable.value = false
    try {
      const res = await publicClient().appsumoClaim(pendingClaim.value.claim_token, opts)
      // A new project's token is spent and what is left to show is its key;
      // a code redeemed later in this tab then waits as its own pending claim.
      // An existing project's claim ends with finish() right after login.
      if (res.key) setPendingClaim(null)
      setClaimResult(res)
      return res
    } catch (err) {
      if (!(err instanceof ApiClientError)) {
        claimError.value = 'Could not reach the Impri server.'
      } else if (isTerminalClaimReason(err.status, err.body.reason)) {
        // The stored claim can never succeed now; drop it so the screen does
        // not keep coming back, and show the reason with the way out.
        setPendingClaim(null)
        redeemError.value = claimReasonMessage(err.status, err.body.reason)
      } else {
        claimError.value = claimReasonMessage(err.status, err.body.reason)
        claimRetryable.value = isRetryableClaimReason(err.status, err.body.reason)
      }
      return null
    } finally {
      claiming.value = false
    }
  }

  async function retryClaim(): Promise<AppSumoClaimResponse | null> {
    return lastClaimOpts ? claim(lastClaimOpts) : null
  }

  /** The admin key the last claim was sent with, which is also what a retry sends. */
  function lastClaimAdminKey(): string | null {
    return lastClaimOpts?.adminKey ?? null
  }

  /** The buyer saved the new project's key and recovery code. Returns true
   *  when the flow is over; false when a license redeemed meanwhile still
   *  waits for its project, and the screen goes on with that one. */
  function acknowledgeResult(): boolean {
    setClaimResult(null)
    if (pendingClaim.value) return false
    finish()
    return true
  }

  /** Leaves the activation flow (done or abandoned): drops the pending claim
   *  and leaves /appsumo behind. */
  function finish(): void {
    setPendingClaim(null)
    setClaimResult(null)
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
    lastClaimAdminKey,
    acknowledgeResult,
    finish,
  }
})
