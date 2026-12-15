// ---------------------------------------------------------------------------
// AppSumo Licensing API v2 — pure logic plus the outbound calls to AppSumo.
// The webhook/redeem/claim routes in routes/appsumo.ts own the database and
// call into this module for the parts that have to be exactly right:
// signature verification, the replay window, the tier number mapping, the
// event ordering rule, and the state a single-license event produces.
//
// Source: docs.licensing.appsumo.com (read 13 Dec 2026). The same integration
// runs in production for BriefGate; this is a port to Impri's SQLite schema,
// where a license belongs to a project (Impri has no user accounts).
// ---------------------------------------------------------------------------
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { LIFETIME_TIERS, TIER_LIMITS, isLifetimeTier, type LifetimeTier, type Tier } from './billing.js';

export const APPSUMO_EVENTS = ['purchase', 'activate', 'upgrade', 'downgrade', 'deactivate', 'migrate'] as const;
export type AppSumoEvent = (typeof APPSUMO_EVENTS)[number];

export const APPSUMO_LICENSE_STATUSES = ['inactive', 'active', 'deactivated'] as const;
export type AppSumoLicenseStatus = (typeof APPSUMO_LICENSE_STATUSES)[number];

// Read env on each call (same as billing.ts) so tests can toggle the feature
// and a deployment can add the secrets without import-order surprises.
export interface AppSumoConfig {
  apiKey: string;
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
}

/** Null when any of the three secrets is missing — the routes then answer 404. */
export function appsumoConfig(): AppSumoConfig | null {
  const apiKey = process.env.APPSUMO_API_KEY ?? '';
  const clientId = process.env.APPSUMO_CLIENT_ID ?? '';
  const clientSecret = process.env.APPSUMO_CLIENT_SECRET ?? '';
  if (!apiKey || !clientId || !clientSecret) return null;
  const appUrl = process.env.APP_URL ?? process.env.BASE_URL ?? 'http://localhost:8484';
  return { apiKey, clientId, clientSecret, redirectUrl: process.env.APPSUMO_REDIRECT_URL ?? `${appUrl}/appsumo` };
}

/** AppSumo retries up to 5 times over ~25 minutes; 5 minutes either side of
 *  "now" covers clock skew and latency without accepting a signature
 *  replayed long after the fact. AppSumo's security check sends one 10
 *  minutes old and expects a 401. */
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;

/**
 * Verify `X-Appsumo-Signature` against the raw request body.
 *
 * Signed message = the exact bytes of `X-Appsumo-Timestamp` immediately
 * followed by the raw body, no separator; HMAC-SHA256 keyed with the partner
 * API key, lowercase hex. The header has to be 64 hex characters before it is
 * compared, so timingSafeEqual (which throws on a length mismatch) always
 * gets two buffers of the same size.
 */
export function verifyWebhookSignature(
  apiKey: string,
  timestampHeader: string,
  rawBody: Buffer,
  signatureHeader: string,
): boolean {
  if (!/^[0-9]+$/.test(timestampHeader)) return false;
  if (!/^[0-9a-f]{64}$/.test(signatureHeader)) return false;

  const message = Buffer.concat([Buffer.from(timestampHeader, 'utf8'), rawBody]);
  const expectedHex = createHmac('sha256', apiKey).update(message).digest('hex');

  return timingSafeEqual(Buffer.from(expectedHex, 'utf8'), Buffer.from(signatureHeader, 'utf8'));
}

/** Replay protection. `nowMs` is a parameter so tests can pin the clock. */
export function isWithinReplayWindow(timestampHeader: string, nowMs: number = Date.now()): boolean {
  if (!/^[0-9]+$/.test(timestampHeader)) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(nowMs - ts) <= REPLAY_WINDOW_MS;
}

/** AppSumo's tier number → the lifetime plan it entitles: tier N is ltd_tierN. */
export function mapAppSumoTier(tier: number): LifetimeTier | null {
  const plan = `ltd_tier${tier}`;
  return isLifetimeTier(plan) ? plan : null;
}

export function appSumoTierOf(plan: LifetimeTier): number {
  return LIFETIME_TIERS.indexOf(plan) + 1;
}

/** The limits of a plan in the API's snake_case shape, for the activation page. */
export function lifetimeLimitsPayload(plan: LifetimeTier) {
  const limits = TIER_LIMITS[plan];
  return {
    approvals_per_month: limits.approvalsPerMonth,
    watchers: limits.watchers,
    min_watcher_interval_sec: limits.minWatcherIntervalSec,
  };
}

/**
 * AppSumo's ordering rule: purchase=0; activate/upgrade/downgrade/migrate=1;
 * deactivate=2. Breaks ties when two events share one `created_at`.
 */
export function rankForEvent(event: AppSumoEvent): number {
  if (event === 'purchase') return 0;
  if (event === 'deactivate') return 2;
  return 1;
}

export interface LicenseEventOrder {
  createdAt: number;
  rank: number;
}

/**
 * Apply an event only if its (created_at, rank) is the same as or later than
 * the last one applied for that license_key — AppSumo does not guarantee
 * delivery order. On an exact tie the candidate wins.
 */
export function isOrderedForApplication(
  candidate: LicenseEventOrder,
  last: LicenseEventOrder | null | undefined,
): boolean {
  if (!last) return true;
  if (candidate.createdAt > last.createdAt) return true;
  if (candidate.createdAt < last.createdAt) return false;
  return candidate.rank >= last.rank;
}

export interface SingleLicenseEventResult {
  status: AppSumoLicenseStatus;
  tier: number | null;
  /** True when the event carried a tier number we do not sell: the caller
   *  logs it, and `tier` keeps its previous value instead of being erased. */
  unsupportedTier: boolean;
}

/**
 * State transition for purchase/activate/deactivate. upgrade/downgrade move a
 * project between TWO license rows and are handled in routes/appsumo.ts.
 * `current` is null for a license_key we have not seen yet.
 */
export function applySingleLicenseEvent(
  current: { tier: number | null } | null,
  incoming: { event: 'purchase' | 'activate' | 'deactivate'; tier?: number },
): SingleLicenseEventResult {
  let tier = current?.tier ?? null;
  let unsupportedTier = false;
  if (incoming.tier != null) {
    if (mapAppSumoTier(incoming.tier)) tier = incoming.tier;
    else unsupportedTier = true;
  }
  const status: AppSumoLicenseStatus =
    incoming.event === 'deactivate' ? 'deactivated' : incoming.event === 'activate' ? 'active' : 'inactive';
  return { status, tier, unsupportedTier };
}

/**
 * The one rule for the tier a license gives its project. Anything that is
 * not an active license with a tier we sell means no lifetime plan.
 */
export function projectTierForLicense(license: { status: AppSumoLicenseStatus; tier: number | null } | null): Tier {
  if (!license || license.status !== 'active' || license.tier == null) return 'free';
  return mapAppSumoTier(license.tier) ?? 'free';
}

export const CLAIM_TTL_SEC = 7 * 24 * 60 * 60;

/** A one-time claim token for the activation page; only its hash is stored. */
export function mintClaimToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashClaimToken(token) };
}

export function hashClaimToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ---------------------------------------------------------------------------
// Outbound HTTP — the buyer-activation OAuth flow and the REST API fallback.
// Plain fetch against AppSumo's documented URLs; tests stub global fetch.
// ---------------------------------------------------------------------------

const TOKEN_URL = 'https://appsumo.com/openid/token/';
const LICENSE_KEY_URL = 'https://appsumo.com/openid/license_key/';
const LICENSING_API_BASE = 'https://api.licensing.appsumo.com/v2';

export class AppSumoApiError extends Error {}

/** A license key as AppSumo sends it. UUID-shaped, but AppSumo's own QA run
 *  sends keys outside RFC 4122 variant bits, so the check is loose. */
export const licenseKeySchema = z.string().regex(/^[0-9A-Za-z-]{8,64}$/);

// What AppSumo answers is input like any other: an unexpected shape fails here.
const tokenResponseSchema = z.object({ access_token: z.string().min(1) });
const licenseKeyResponseSchema = z.object({ license_key: licenseKeySchema });
const restLicenseSchema = z.object({
  license_key: licenseKeySchema,
  status: z.enum(APPSUMO_LICENSE_STATUSES),
  tier: z.number().int().nullish(),
});

/** Exchange the buyer's single-use activation code for an access token. */
export async function exchangeAppSumoCode(cfg: AppSumoConfig, code: string): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code,
      redirect_uri: cfg.redirectUrl,
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  // The body can echo the code back, so it is never read into an error.
  if (!res.ok) throw new AppSumoApiError(`appsumo token exchange failed with HTTP ${res.status}`);
  const parsed = tokenResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new AppSumoApiError('appsumo token response had no access_token');
  return parsed.data.access_token;
}

/** The license_key behind a freshly minted access token. */
export async function fetchLicenseKeyForToken(accessToken: string): Promise<string> {
  const url = new URL(LICENSE_KEY_URL);
  url.searchParams.set('access_token', accessToken);
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new AppSumoApiError(`appsumo license_key lookup failed with HTTP ${res.status}`);
  const parsed = licenseKeyResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new AppSumoApiError('appsumo license_key response had no usable license_key');
  return parsed.data.license_key;
}

export interface AppSumoRestLicense {
  status: AppSumoLicenseStatus;
  tier: number | null;
}

/**
 * Fallback only: read a license from AppSumo's REST API when our webhook-fed
 * row is missing or has no tier yet (a `purchase` event carries none).
 * AppSumo rate-limits this to 20 requests/minute; redeem is rate-limited
 * per IP well below that.
 */
export async function fetchLicenseFromRestApi(cfg: AppSumoConfig, licenseKey: string): Promise<AppSumoRestLicense> {
  const res = await fetch(`${LICENSING_API_BASE}/licenses/${encodeURIComponent(licenseKey)}`, {
    headers: { 'X-AppSumo-Licensing-Key': cfg.apiKey },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new AppSumoApiError(`appsumo licensing API lookup failed with HTTP ${res.status}`);
  const parsed = restLicenseSchema.safeParse(await res.json());
  if (!parsed.success) throw new AppSumoApiError('appsumo licensing API response was not a license with a known status');
  return { status: parsed.data.status, tier: parsed.data.tier ?? null };
}
