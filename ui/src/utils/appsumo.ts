import type { AppSumoLicense } from '../types'
import { lifetimeTierLabel } from './billing'

/**
 * How an AppSumo activation ended, for the app to decide where to land:
 * - `new-project`: the buyer created a project and is signed in to it;
 * - `existing-project`: the license is on a project this browser is signed in to;
 * - `signed-in-elsewhere-or-out`: the license is on the project of a pasted key,
 *   but signing in with that key failed, so the browser is on another project
 *   or on the login screen.
 */
export type AppSumoOutcome = 'new-project' | 'existing-project' | 'signed-in-elsewhere-or-out'

/** "Lifetime Tier 2 (AppSumo)" from a redeemed license. */
export function appsumoLicenseLabel(license: Pick<AppSumoLicense, 'plan'>): string {
  return `${lifetimeTierLabel(license.plan)} (AppSumo)`
}

/**
 * Maps a POST /appsumo/redeem error (reason, or plain HTTP status when the
 * server didn't send one) to a message safe to show the buyer.
 */
export function redeemReasonMessage(status: number, reason?: string): string {
  switch (reason) {
    case 'invalid_code':
      return 'This activation link is no longer valid. Go back to AppSumo and click Activate again.'
    case 'test_license':
      return 'This is a test license and cannot be activated here.'
    case 'license_deactivated':
      return 'This license has been deactivated. Contact AppSumo support.'
    case 'license_tier_unknown':
      return "We don't recognize this license tier. Contact support@impri.dev."
    default:
      if (status === 404) return 'AppSumo activation is not available on this server.'
      if (status === 429) return 'Too many attempts — please wait a minute and try again.'
      return 'Could not activate this license. Please try again.'
  }
}

/** Same idea for POST /appsumo/claim. */
export function claimReasonMessage(status: number, reason?: string): string {
  switch (reason) {
    case 'admin_required':
      return 'This API key does not have admin access. Use an admin key for this project.'
    case 'no_pending_license':
      return 'This activation has expired or was already used. Go back to AppSumo and click Activate again.'
    case 'license_not_active':
      return 'AppSumo has not confirmed this activation yet. Try again in a few minutes.'
    case 'project_has_subscription':
      return 'This project has an active subscription — cancel it first, then try again.'
    case 'project_has_plan':
      return 'This project is already on a paid or comped plan. Contact support@impri.dev.'
    case 'project_has_license':
      return 'This project already has an AppSumo license.'
    case 'license_tier_unknown':
      return "We don't recognize this license tier. Contact support@impri.dev."
    case 'license_deactivated':
      return 'This license has been deactivated. Contact AppSumo support.'
    case 'test_license':
      return 'This is a test license and cannot be activated here.'
    case 'project_not_found':
      return 'That project no longer exists. Create a new project instead.'
    default:
      if (status === 403) return 'This API key does not have admin access. Use an admin key for this project.'
      if (status === 404) return 'This activation has expired or was already used. Go back to AppSumo and click Activate again.'
      if (status === 429) return 'Too many attempts — please wait a minute and try again.'
      return 'Could not complete activation. Please try again.'
  }
}

/** Claim answers after which the stored claim token can never succeed: the
 *  buyer has to start again from AppSumo, so the pending claim is dropped. */
export function isTerminalClaimReason(status: number, reason?: string): boolean {
  if (status === 404) return true
  return reason === 'license_deactivated' || reason === 'license_tier_unknown' || reason === 'test_license'
}

/** 409 license_not_active means AppSumo hasn't confirmed the purchase yet —
 *  the claim token is still good, so offer a retry instead of restarting. */
export function isRetryableClaimReason(status: number, reason?: string): boolean {
  return status === 409 && reason === 'license_not_active'
}
