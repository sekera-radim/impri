import { ApiClientError } from '../api/client'
import type { Billing, Tier } from '../types'

/**
 * Returns the fill percentage (0–100) for a usage bar.
 * When limit is null (unlimited), returns 0 so no fill is shown.
 */
export function usagePercent(used: number, limit: number | null): number {
  if (limit === null || limit === 0) return 0
  return Math.min(100, Math.round((used / limit) * 100))
}

/**
 * Returns a Vuetify color name based on fill percentage.
 */
export function usageColor(percent: number): string {
  if (percent >= 90) return 'error'
  if (percent >= 70) return 'warning'
  return 'primary'
}

/** "Lifetime Tier 2" from a billing tier like "ltd_tier2". Falls back to the
 *  raw tier string for anything that isn't a lifetime plan. */
export function lifetimeTierLabel(tier: Tier): string {
  const match = /^ltd_tier(\d)$/.exec(tier)
  return match ? `Lifetime Tier ${match[1]}` : tier
}

/**
 * Whether the billing screen should show any purchase path at all (plan
 * cards, upgrade buttons, "Manage billing" / Stripe portal). False for
 * self-hosted (billing disabled) AND for a lifetime project — there is
 * nothing to upgrade to or manage via Stripe once AppSumo owns the plan.
 */
export function showsPurchaseOptions(billing: Pick<Billing, 'billing_enabled' | 'lifetime'>): boolean {
  return billing.billing_enabled && !billing.lifetime
}

/**
 * Friendly message for a failed checkout attempt, including the
 * lifetime-project special case (409 `lifetime_plan`) the server contract
 * calls out explicitly — the purchase buttons are hidden once `lifetime` is
 * true, but this still guards against stale UI state triggering checkout.
 */
export function checkoutErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.status === 409 && (err.body.error === 'lifetime_plan' || err.body.reason === 'lifetime_plan')) {
      return 'This project is on a lifetime plan from AppSumo — there is nothing to upgrade. Contact support@impri.dev with questions.'
    }
    return err.message
  }
  return err instanceof Error ? err.message : 'Failed to start checkout'
}
