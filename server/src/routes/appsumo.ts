// ---------------------------------------------------------------------------
// AppSumo lifetime-deal licensing — webhook, buyer OAuth redeem and claim.
//
// Pure logic and the outbound calls live in src/appsumo.ts; this file owns
// the routes and the SQLite transactions. A license belongs to a PROJECT
// (Impri has no user accounts): the buyer either creates a new project on the
// activation page or proves an existing one with its admin key.
//
// Who may change projects.tier, so neither side overwrites the other:
//   - Stripe (routes/billing.ts) moves a project only among free/indie/team
//     and never touches a lifetime tier;
//   - AppSumo (here) moves a project only between free and ltd_tier*, and
//     never while a Stripe subscription is still alive.
// ---------------------------------------------------------------------------
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { nowSec, sqlPlaceholders } from '../db.js';
import { checkRateLimit, createProjectWithAdminKey, hasScope } from '../auth.js';
import { LIFETIME_TIERS, LIVE_SUBSCRIPTION_STATUSES, hasLiveSubscription, type Tier } from '../billing.js';
import {
  APPSUMO_EVENTS,
  AppSumoApiError,
  CLAIM_TTL_SEC,
  appsumoConfig,
  applySingleLicenseEvent,
  exchangeAppSumoCode,
  fetchLicenseFromRestApi,
  fetchLicenseKeyForToken,
  hashClaimToken,
  isOrderedForApplication,
  isWithinReplayWindow,
  licenseKeySchema,
  lifetimeLimitsPayload,
  mapAppSumoTier,
  mintClaimToken,
  projectTierForLicense,
  rankForEvent,
  verifyWebhookSignature,
  type AppSumoLicenseStatus,
  type LicenseEventOrder,
} from '../appsumo.js';

// Per IP, per minute. AppSumo retries a delivery 5 times over ~25 minutes and
// its security check sends about ten events in a burst; this leaves room for
// both while bounding anyone who found the unauthenticated URL.
const WEBHOOK_RATE_LIMIT_PER_MIN = 120;
// redeem calls AppSumo (which allows us 20 REST lookups a minute in total);
// claim may create a project (two argon2 hashes on a shared Fly CPU).
const REDEEM_RATE_LIMIT_PER_MIN = 10;
const CLAIM_RATE_LIMIT_PER_MIN = 10;

const WebhookBody = z.object({
  license_key: licenseKeySchema,
  prev_license_key: licenseKeySchema.nullish(),
  event: z.enum(APPSUMO_EVENTS),
  // Ordering keys on created_at, which stays the same across retries
  // (event_timestamp changes on every retry and is not used).
  created_at: z.number().int().nonnegative(),
  tier: z.number().int().nullish(),
  test: z.boolean().nullish(),
  extra: z.object({ reason: z.string().nullish() }).passthrough().nullish(),
});
type WebhookBody = z.infer<typeof WebhookBody>;

const RedeemBody = z.object({ code: z.string().min(1).max(512) });

const ClaimBody = z.object({
  claim_token: z.string().min(20).max(128),
  new_project: z.object({ name: z.string().trim().min(1).max(80).optional() }).optional(),
});

interface LicenseRow {
  license_key: string;
  project_id: string | null;
  tier: number | null;
  status: AppSumoLicenseStatus;
  prev_license_key: string | null;
  last_event_created_at: number | null;
  last_event_rank: number | null;
  is_test: number;
  claim_token_hash: string | null;
  claim_expires_at: number | null;
}

const HTTP_ERROR_NAMES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

/** An expected refusal with a machine-readable reason for the activation page. */
class AppSumoRefusal extends Error {
  constructor(readonly status: number, readonly reason: string, message: string) {
    super(message);
  }
}

function sendRefusal(reply: FastifyReply, refusal: AppSumoRefusal) {
  return reply
    .status(refusal.status)
    .send({ error: HTTP_ERROR_NAMES[refusal.status] ?? 'Error', message: refusal.message, reason: refusal.reason });
}

function notConfigured(reply: FastifyReply) {
  // A deployment without the AppSumo secrets has no such routes; a 404 says
  // that more honestly than an error a project could do something about.
  return reply.status(404).send({ error: 'Not Found', message: 'AppSumo licensing is not configured on this instance.' });
}

// Same order as signup/recovery: Fly sets fly-client-ip, clients cannot override it.
function clientIp(request: FastifyRequest): string {
  return (
    (request.headers['fly-client-ip'] as string | undefined) ??
    (request.headers['cf-connecting-ip'] as string | undefined) ??
    request.ip ??
    'unknown'
  );
}

function getLicense(db: Db, licenseKey: string): LicenseRow | undefined {
  return db.prepare('SELECT * FROM appsumo_licenses WHERE license_key = ?').get(licenseKey) as LicenseRow | undefined;
}

function lastOrderOf(row: LicenseRow | undefined): LicenseEventOrder | null {
  return row?.last_event_created_at != null && row.last_event_rank != null
    ? { createdAt: row.last_event_created_at, rank: row.last_event_rank }
    : null;
}

function markOutcome(db: Db, webhookEventId: number, outcome: 'stale' | 'ignored'): void {
  db.prepare('UPDATE appsumo_webhook_events SET outcome = ? WHERE id = ?').run(outcome, webhookEventId);
}

function audit(db: Db, projectId: string, event: string, data: Record<string, unknown>): void {
  db.prepare('INSERT INTO audit_log (project_id, event, actor, data, created_at) VALUES (?, ?, ?, ?, ?)').run(
    projectId,
    event,
    'appsumo',
    JSON.stringify(data),
    nowSec(),
  );
}

/**
 * Write a project's tier from its license — the one place that turns "a
 * license changed" into "a project's plan changed". `license` null means the
 * project no longer holds one (moved away). See the header for which tiers
 * each side may touch; a project outside them is left alone and logged.
 */
function syncProjectFromLicense(
  db: Db,
  projectId: string,
  license: { status: AppSumoLicenseStatus; tier: number | null } | null,
  log: FastifyBaseLogger,
): void {
  const project = db.prepare('SELECT tier FROM projects WHERE id = ?').get(projectId) as { tier: Tier } | undefined;
  if (!project) return;

  const target = projectTierForLicense(license);
  if (project.tier === target) return;

  const written =
    target === 'free'
      ? db
          .prepare(`UPDATE projects SET tier = 'free' WHERE id = ? AND tier IN (${sqlPlaceholders(LIFETIME_TIERS)})`)
          .run(projectId, ...LIFETIME_TIERS)
      : db
          .prepare(
            `UPDATE projects SET tier = ?
              WHERE id = ?
                AND (tier = 'free' OR tier IN (${sqlPlaceholders(LIFETIME_TIERS)}))
                AND (subscription_status IS NULL OR subscription_status NOT IN (${sqlPlaceholders(LIVE_SUBSCRIPTION_STATUSES)}))`,
          )
          .run(target, projectId, ...LIFETIME_TIERS, ...LIVE_SUBSCRIPTION_STATUSES);

  if (written.changes === 0) {
    log.error(
      { projectId, tier: project.tier, wanted: target },
      '[appsumo] license changed for a project whose tier Stripe or an operator owns — tier left alone',
    );
    return;
  }
  audit(db, projectId, 'appsumo.tier_changed', { from: project.tier, to: target });
}

function upsertLicenseState(
  db: Db,
  licenseKey: string,
  isTest: boolean,
  state: { status: AppSumoLicenseStatus; tier: number | null; order: LicenseEventOrder; prevLicenseKey?: string | null },
): void {
  const now = nowSec();
  // is_test is fixed by the first event applied to a row: a later event never
  // turns a test license into one a buyer could claim, or the other way round.
  // A row redeem created from the REST API (which carries no test flag) has
  // no event yet, and claim refuses it until one arrives, so that first event
  // decides it. The project_id guard covers rows bound before that rule.
  db.prepare(
    `INSERT INTO appsumo_licenses
       (license_key, tier, status, prev_license_key, last_event_created_at, last_event_rank, is_test, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(license_key) DO UPDATE SET
       tier = excluded.tier,
       status = excluded.status,
       prev_license_key = COALESCE(excluded.prev_license_key, appsumo_licenses.prev_license_key),
       last_event_created_at = excluded.last_event_created_at,
       last_event_rank = excluded.last_event_rank,
       is_test = CASE
         WHEN appsumo_licenses.last_event_created_at IS NULL AND appsumo_licenses.project_id IS NULL THEN excluded.is_test
         ELSE appsumo_licenses.is_test
       END,
       updated_at = excluded.updated_at`,
  ).run(
    licenseKey,
    state.tier,
    state.status,
    state.prevLicenseKey ?? null,
    state.order.createdAt,
    state.order.rank,
    isTest ? 1 : 0,
    now,
    now,
  );
}

function applySingleLicenseWebhookEvent(
  db: Db,
  body: WebhookBody,
  isTest: boolean,
  webhookEventId: number,
  log: FastifyBaseLogger,
): void {
  const existing = getLicense(db, body.license_key);
  const order = { createdAt: body.created_at, rank: rankForEvent(body.event) };
  if (!isOrderedForApplication(order, lastOrderOf(existing))) {
    markOutcome(db, webhookEventId, 'stale');
    log.info({ licenseKey: body.license_key, event: body.event }, '[appsumo/webhook] out-of-order event ignored');
    return;
  }

  const result = applySingleLicenseEvent(existing ? { tier: existing.tier } : null, {
    event: body.event as 'purchase' | 'activate' | 'deactivate',
    tier: body.tier ?? undefined,
  });
  if (result.unsupportedTier) {
    log.error(
      { licenseKey: body.license_key, event: body.event, tier: body.tier },
      '[appsumo/webhook] unsupported AppSumo tier number — license row kept, no project changed',
    );
  }

  upsertLicenseState(db, body.license_key, isTest, { status: result.status, tier: result.tier, order });
  if (existing?.project_id) {
    syncProjectFromLicense(db, existing.project_id, { status: result.status, tier: result.tier }, log);
  }
}

/**
 * upgrade/downgrade: a NEW license_key, with prev_license_key pointing at the
 * one it replaces. The project (or a pending claim) moves from the old row to
 * the new one here, so the `deactivate` AppSumo sends for the old key
 * afterwards finds it unbound and changes no project.
 */
function applyUpgradeOrDowngrade(
  db: Db,
  body: WebhookBody,
  isTest: boolean,
  webhookEventId: number,
  log: FastifyBaseLogger,
): void {
  const prevKey = body.prev_license_key;
  if (!prevKey || prevKey === body.license_key) {
    log.error({ licenseKey: body.license_key, event: body.event }, '[appsumo/webhook] upgrade/downgrade with no usable prev_license_key');
    markOutcome(db, webhookEventId, 'ignored');
    return;
  }

  const existingNew = getLicense(db, body.license_key);
  const order = { createdAt: body.created_at, rank: rankForEvent(body.event) };
  if (!isOrderedForApplication(order, lastOrderOf(existingNew))) {
    markOutcome(db, webhookEventId, 'stale');
    return;
  }

  const old = getLicense(db, prevKey);
  if (!old) {
    log.warn(
      { licenseKey: body.license_key, prevLicenseKey: prevKey },
      '[appsumo/webhook] upgrade/downgrade referenced an unknown prev_license_key — recording the new key unclaimed',
    );
  }

  if (body.tier != null && !mapAppSumoTier(body.tier)) {
    // A tier we cannot map must not move a customer off the plan they have:
    // the new key is recorded, the old one keeps its project.
    log.error(
      { licenseKey: body.license_key, prevLicenseKey: prevKey, tier: body.tier },
      '[appsumo/webhook] unsupported AppSumo tier on upgrade/downgrade — old license kept bound, nothing moved',
    );
    upsertLicenseState(db, body.license_key, isTest, { status: 'inactive', tier: null, order, prevLicenseKey: prevKey });
    return;
  }

  const projectId = old?.project_id ?? null;
  // A buyer who redeemed the old key but has not claimed it yet keeps that
  // pending claim on the key that is live now.
  const movedClaim = old && !old.project_id && old.claim_token_hash ? old : null;
  if (old && (projectId || old.claim_token_hash)) {
    // Released FIRST: the unique indexes allow one live row per project and
    // one row per claim token. `status` stays — AppSumo's own `deactivate`
    // for this key is what ends it.
    db.prepare(
      'UPDATE appsumo_licenses SET project_id = NULL, claim_token_hash = NULL, claim_expires_at = NULL, updated_at = ? WHERE license_key = ?',
    ).run(nowSec(), prevKey);
  }

  const state = { status: 'active' as const, tier: body.tier ?? old?.tier ?? null };
  upsertLicenseState(db, body.license_key, isTest, { ...state, order, prevLicenseKey: prevKey });
  db.prepare(
    'UPDATE appsumo_licenses SET project_id = ?, claim_token_hash = ?, claim_expires_at = ?, updated_at = ? WHERE license_key = ?',
  ).run(projectId, movedClaim?.claim_token_hash ?? null, movedClaim?.claim_expires_at ?? null, nowSec(), body.license_key);

  if (projectId) syncProjectFromLicense(db, projectId, state, log);
}

/** A test event must never reach a license a real buyer holds — a test
 *  `deactivate` would otherwise take a paid plan away. A row only redeem has
 *  seen (no event applied, no project) is not established as real yet. */
function touchesRealLicense(db: Db, body: WebhookBody): boolean {
  const keys = body.prev_license_key ? [body.license_key, body.prev_license_key] : [body.license_key];
  return (
    db
      .prepare(
        `SELECT 1 FROM appsumo_licenses
          WHERE license_key IN (${sqlPlaceholders(keys)}) AND is_test = 0
            AND (last_event_created_at IS NOT NULL OR project_id IS NOT NULL)
          LIMIT 1`,
      )
      .get(...keys) !== undefined
  );
}

function applyWebhookEvent(db: Db, body: WebhookBody, isTest: boolean, webhookEventId: number, log: FastifyBaseLogger): void {
  if (isTest && touchesRealLicense(db, body)) {
    markOutcome(db, webhookEventId, 'ignored');
    log.error({ licenseKey: body.license_key, event: body.event }, '[appsumo/webhook] test event referenced a real license — ignored');
    return;
  }
  if (body.event === 'migrate') {
    // Add-on licenses only; none are sold. Recorded so it can be found later.
    markOutcome(db, webhookEventId, 'ignored');
    log.warn({ licenseKey: body.license_key }, '[appsumo/webhook] migrate event received — no add-ons are sold, ignoring');
    return;
  }
  if (body.event === 'upgrade' || body.event === 'downgrade') {
    applyUpgradeOrDowngrade(db, body, isTest, webhookEventId, log);
    return;
  }
  applySingleLicenseWebhookEvent(db, body, isTest, webhookEventId, log);
}

/** Checks on the license alone — run before a new project is created for it
 *  (so a claim that cannot succeed leaves no project behind) and again inside
 *  the binding transaction. */
function assertLicenseClaimable(license: LicenseRow | undefined, now: number): asserts license is LicenseRow {
  if (!license || license.status === 'deactivated' || license.claim_expires_at == null || license.claim_expires_at <= now) {
    throw new AppSumoRefusal(
      404,
      'no_pending_license',
      'No pending AppSumo license to activate. Start the activation again from your AppSumo account.',
    );
  }
  if (license.is_test) throw testLicense();
  // AppSumo activates a license once this server has answered its `activate`
  // webhook, and only then sends the buyer here — so an inactive license, or
  // one only redeem has seen (no webhook applied), means that webhook has not
  // got through yet and AppSumo is retrying it. Waiting for it also settles
  // is_test: the REST API redeem falls back to carries no test flag.
  if (license.status !== 'active' || license.last_event_created_at == null) {
    throw new AppSumoRefusal(
      409,
      'license_not_active',
      'AppSumo has not confirmed the activation of this license yet. Try again in a few minutes; ' +
        'if it keeps happening, start the activation again from your AppSumo account.',
    );
  }
  if (license.tier == null || !mapAppSumoTier(license.tier)) throw tierUnknown();
}

function testLicense(): AppSumoRefusal {
  return new AppSumoRefusal(400, 'test_license', 'Test licenses cannot be activated on a real project.');
}

function tierUnknown(): AppSumoRefusal {
  return new AppSumoRefusal(
    409,
    'license_tier_unknown',
    'This license is for a tier Impri does not recognise. Write to support@impri.dev.',
  );
}

interface ClaimResult {
  plan: Tier;
  tier: number;
  moved: boolean;
}

/** Bind the pending license to `projectId`. Synchronous, so better-sqlite3
 *  runs it as one transaction with no other write in between. */
function bindLicense(db: Db, tokenHash: string, projectId: string, log: FastifyBaseLogger): ClaimResult {
  const now = nowSec();
  const license = db.prepare('SELECT * FROM appsumo_licenses WHERE claim_token_hash = ?').get(tokenHash) as
    | LicenseRow
    | undefined;
  assertLicenseClaimable(license, now);
  const tier = license.tier as number;

  const project = db.prepare('SELECT id, tier, subscription_status FROM projects WHERE id = ?').get(projectId) as
    | { id: string; tier: Tier; subscription_status: string | null }
    | undefined;
  if (!project) throw new AppSumoRefusal(404, 'project_not_found', 'Project not found.');

  const clearClaim = () =>
    db
      .prepare(
        'UPDATE appsumo_licenses SET claim_token_hash = NULL, claim_expires_at = NULL, claimed_at = ?, updated_at = ? WHERE license_key = ?',
      )
      .run(now, now, license.license_key);

  if (license.project_id === project.id) {
    clearClaim();
    syncProjectFromLicense(db, project.id, license, log);
    return { plan: projectTierForLicense(license), tier, moved: false };
  }

  // Same rule syncProjectFromLicense enforces in SQL; checked here first for a specific answer.
  if (hasLiveSubscription(project.subscription_status)) {
    throw new AppSumoRefusal(
      409,
      'project_has_subscription',
      'This project has a subscription. Cancel it first (Billing → Manage subscription), or write to support@impri.dev.',
    );
  }
  const otherLicense = db
    .prepare("SELECT 1 FROM appsumo_licenses WHERE project_id = ? AND status != 'deactivated' LIMIT 1")
    .get(project.id);
  if (otherLicense) {
    throw new AppSumoRefusal(
      409,
      'project_has_license',
      'This project already has a lifetime license — change tier from your AppSumo account instead.',
    );
  }
  // A plan granted some other way (an operator comp) would be replaced now
  // and dropped to Free after a refund — not something to do on one click.
  if (project.tier !== 'free') {
    throw new AppSumoRefusal(
      409,
      'project_has_plan',
      `This project is on the ${project.tier} plan. Write to support@impri.dev to move it to a lifetime plan.`,
    );
  }

  const fromProject = license.project_id;
  db.prepare(
    'UPDATE appsumo_licenses SET project_id = ?, claim_token_hash = NULL, claim_expires_at = NULL, claimed_at = ?, updated_at = ? WHERE license_key = ?',
  ).run(project.id, now, now, license.license_key);

  if (fromProject) {
    // The buyer proved ownership with a fresh AppSumo sign-in (typically the
    // old project's keys are lost); the old project returns to Free.
    syncProjectFromLicense(db, fromProject, null, log);
    audit(db, fromProject, 'appsumo.license_moved_out', { to_project_id: project.id });
  }
  syncProjectFromLicense(db, project.id, license, log);
  audit(db, project.id, 'appsumo.license_claimed', { tier, moved_from_other_project: fromProject != null });

  return { plan: projectTierForLicense(license), tier, moved: fromProject != null };
}

export function registerAppsumoRoutes(app: FastifyInstance, db: Db): void {
  // POST /v1/appsumo/webhook — public, authenticated by AppSumo's HMAC.
  app.post('/v1/appsumo/webhook', async (request, reply) => {
    const cfg = appsumoConfig();
    if (!cfg) return notConfigured(reply);

    if (!(await checkRateLimit(db, `ip:${clientIp(request)}`, 'appsumo_webhook', WEBHOOK_RATE_LIMIT_PER_MIN))) {
      return reply.status(429).send({ error: 'Too Many Requests', message: 'Too many webhook deliveries; retry shortly.' });
    }

    const timestampHeader = String(request.headers['x-appsumo-timestamp'] ?? '');
    const signatureHeader = String(request.headers['x-appsumo-signature'] ?? '');
    const rawBody = (request as { rawBody?: Buffer }).rawBody;
    if (!timestampHeader || !signatureHeader || !rawBody) {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Missing AppSumo signature headers.' });
    }
    if (!isWithinReplayWindow(timestampHeader)) {
      request.log.warn('[appsumo/webhook] timestamp outside the allowed replay window');
      return reply.status(401).send({ error: 'Unauthorized', message: 'Timestamp outside the allowed window.' });
    }
    if (!verifyWebhookSignature(cfg.apiKey, timestampHeader, rawBody, signatureHeader)) {
      request.log.warn('[appsumo/webhook] signature verification failed');
      return reply.status(401).send({ error: 'Unauthorized', message: 'Signature verification failed.' });
    }

    const parsed = WebhookBody.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Bad Request', issues: parsed.error.issues });
    const body = parsed.data;
    const isTest = body.test === true;

    // The dedupe row and the state change commit together: were the row
    // written first and the apply to fail, AppSumo's retry would find the
    // event recorded and it would never be applied.
    try {
      db.transaction(() => {
        const claimed = db
          .prepare(
            `INSERT INTO appsumo_webhook_events (license_key, event, event_created_at, is_test, outcome, reason, received_at)
             VALUES (?, ?, ?, ?, 'applied', ?, ?)
             ON CONFLICT(license_key, event, event_created_at) DO NOTHING`,
          )
          .run(body.license_key, body.event, body.created_at, isTest ? 1 : 0, body.extra?.reason?.slice(0, 200) ?? null, nowSec());
        // Already applied — AppSumo's docs ask for a success answer here too.
        if (claimed.changes === 0) return;
        applyWebhookEvent(db, body, isTest, Number(claimed.lastInsertRowid), request.log);
      })();
    } catch (err) {
      request.log.error({ err }, '[appsumo/webhook] failed to apply event');
      // 5xx so AppSumo retries; nothing of this delivery was committed.
      return reply.status(500).send({ error: 'internal_error', message: 'Webhook handler error — AppSumo will retry.' });
    }

    return { success: true, event: body.event };
  });

  // POST /v1/appsumo/redeem — public. Exchanges the buyer's activation code
  // and answers with a one-time claim token the activation page holds until
  // the buyer picks a project.
  app.post('/v1/appsumo/redeem', async (request, reply) => {
    const cfg = appsumoConfig();
    if (!cfg) return notConfigured(reply);

    if (!(await checkRateLimit(db, `ip:${clientIp(request)}`, 'appsumo_redeem', REDEEM_RATE_LIMIT_PER_MIN))) {
      return sendRefusal(reply, new AppSumoRefusal(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.'));
    }
    const parsed = RedeemBody.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Bad Request', issues: parsed.error.issues });

    let licenseKey: string;
    try {
      licenseKey = await fetchLicenseKeyForToken(await exchangeAppSumoCode(cfg, parsed.data.code));
    } catch (err) {
      // Never log the code or the token — only that the exchange failed.
      request.log.warn({ err: err instanceof AppSumoApiError ? err.message : 'unexpected error' }, '[appsumo/redeem] code exchange failed');
      return sendRefusal(
        reply,
        new AppSumoRefusal(400, 'invalid_code', 'That activation link is no longer valid — go back to AppSumo and click Activate again.'),
      );
    }

    const existing = getLicense(db, licenseKey);
    // What our own events recorded wins. The REST API only fills what is
    // missing: the whole row (delivery lag) or the tier (a `purchase` event
    // carries none), so the buyer sees which plan is waiting.
    let status: AppSumoLicenseStatus;
    let tier: number | null;
    if (existing && existing.tier != null) {
      ({ status, tier } = existing);
    } else {
      try {
        const rest = await fetchLicenseFromRestApi(cfg, licenseKey);
        // An existing row keeps its status: that follows the events applied,
        // and the pending `activate` is what moves it.
        status = existing?.status ?? rest.status;
        tier = rest.tier;
      } catch (err) {
        request.log.error(
          { err: err instanceof AppSumoApiError ? err.message : 'unexpected error', licenseKey },
          '[appsumo/redeem] REST API fallback failed',
        );
        return sendRefusal(
          reply,
          new AppSumoRefusal(400, 'invalid_code', 'Could not verify this license right now. Try again shortly.'),
        );
      }
      const now = nowSec();
      db.prepare(
        `INSERT INTO appsumo_licenses (license_key, status, tier, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(license_key) DO UPDATE SET tier = excluded.tier, updated_at = excluded.updated_at
         WHERE appsumo_licenses.tier IS NULL`,
      ).run(licenseKey, status, tier, now, now);
    }

    if (existing?.is_test) return sendRefusal(reply, testLicense());
    if (status === 'deactivated') {
      return sendRefusal(reply, new AppSumoRefusal(409, 'license_deactivated', 'This license has been deactivated.'));
    }
    const plan = tier != null ? mapAppSumoTier(tier) : null;
    if (!plan) return sendRefusal(reply, tierUnknown());

    const claim = mintClaimToken();
    db.prepare('UPDATE appsumo_licenses SET claim_token_hash = ?, claim_expires_at = ?, updated_at = ? WHERE license_key = ?').run(
      claim.hash,
      nowSec() + CLAIM_TTL_SEC,
      nowSec(),
      licenseKey,
    );

    return {
      claim_token: claim.token,
      license: { tier, plan, limits: lifetimeLimitsPayload(plan) },
      // Already active on a project: claiming moves it, that project returns to Free.
      bound: existing?.project_id != null,
    };
  });

  // POST /v1/appsumo/claim — binds the pending license either to the project
  // of the admin key sent with it, or to a new project created here.
  app.post('/v1/appsumo/claim', async (request, reply) => {
    const cfg = appsumoConfig();
    if (!cfg) return notConfigured(reply);

    if (!(await checkRateLimit(db, `ip:${clientIp(request)}`, 'appsumo_claim', CLAIM_RATE_LIMIT_PER_MIN))) {
      return sendRefusal(reply, new AppSumoRefusal(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.'));
    }
    const parsed = ClaimBody.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Bad Request', issues: parsed.error.issues });

    const key = request.apiKey;
    const { claim_token, new_project } = parsed.data;
    if (key && new_project) {
      return reply.status(400).send({ error: 'Bad Request', message: 'Send either an admin key or new_project, not both.' });
    }
    if (!key && !new_project) {
      return reply.status(400).send({ error: 'Bad Request', message: 'Send an admin key, or new_project to create a project.' });
    }
    if (key && !hasScope(key.scopes, 'admin')) {
      return sendRefusal(reply, new AppSumoRefusal(403, 'admin_required', 'Activating a license needs an admin key of the project.'));
    }

    const tokenHash = hashClaimToken(claim_token);
    try {
      if (key) {
        const result = db.transaction(() => bindLicense(db, tokenHash, key.projectId, request.log))();
        return { ...result, project_id: key.projectId };
      }

      const pending = db.prepare('SELECT * FROM appsumo_licenses WHERE claim_token_hash = ?').get(tokenHash) as
        | LicenseRow
        | undefined;
      assertLicenseClaimable(pending, nowSec());

      const created = await createProjectWithAdminKey(db, new_project?.name ?? 'My Project');
      let result: ClaimResult;
      try {
        result = db.transaction(() => bindLicense(db, tokenHash, created.projectId, request.log))();
      } catch (err) {
        // Only reachable if the claim changed between the check above and
        // here (a concurrent claim): drop the project nobody holds a key to.
        db.transaction(() => {
          db.prepare('DELETE FROM api_keys WHERE project_id = ?').run(created.projectId);
          db.prepare('DELETE FROM projects WHERE id = ?').run(created.projectId);
        })();
        throw err;
      }
      request.log.info({ projectId: created.projectId }, '[appsumo/claim] created project for a lifetime license');
      return { ...result, project_id: created.projectId, key: created.key, recovery_code: created.recoveryCode };
    } catch (err) {
      if (err instanceof AppSumoRefusal) return sendRefusal(reply, err);
      throw err;
    }
  });
}

