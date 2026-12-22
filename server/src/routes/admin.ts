import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { nowSec } from '../db.js';
import { hasScope, checkRateLimit } from '../auth.js';
import { LIFETIME_TIERS, type Tier } from '../billing.js';

// The onboarding "Send a test approval" button (ui/src/components/GettingStarted.vue)
// and `impri init --demo` (cli/src/commands/init.ts) create actions with kind 'demo' or
// 'demo.*' — those are not real usage and would inflate "first_action" for every signup
// that just clicked the onboarding button once. Excluded by pattern since the kind is
// reliably distinguishable (unlike, say, a watcher-generated action, which has no such tell).
const DEMO_KIND_FILTER = "kind != 'demo' AND kind NOT LIKE 'demo.%'";
const DEMO_KIND_MATCH = "(kind = 'demo' OR kind LIKE 'demo.%')"; // negation of DEMO_KIND_FILTER

// Activation funnel for the operator dashboard, computed with parameterized SQL over
// the schema in db.ts. Every step EXCLUDES the operator's own project (OPERATOR_PROJECT_ID)
// so Radim's own dogfood project never counts as a "signup" or an "activation".
//
// "Human decision" (first_decision / activated_*) means a decisions row whose channel is
// not 'auto' — auto_approve/auto_reject rule outcomes are written with channel='auto'
// (see actions.ts) and are not a person doing anything. These steps also apply the same
// DEMO_KIND_FILTER as first_action: a project that only ever decided its own onboarding
// "Send a test approval" action was not, by the same logic as first_action, activated —
// keeping the demo-kind filter off first_decision/activated_* let a demo-only project
// show up as MORE activated than one that took a real action, which isn't monotonic and
// isn't the point of the funnel. That onboarding signal is real and worth tracking, so
// it's kept separately as `demo_decided`.
function computeFunnel(db: Db, operator: string, now: number): Record<string, number> {
  const one = (sql: string, ...params: unknown[]): number =>
    (db.prepare(sql).get(...params) as { c: number }).c;

  const humanDecisionsSince = (since: number): number =>
    one(
      `SELECT COUNT(DISTINCT a.project_id) AS c
         FROM decisions d
         JOIN actions a ON a.id = d.action_id
        WHERE d.channel != 'auto' AND a.project_id != ? AND ${DEMO_KIND_FILTER} AND d.decided_at > ?`,
      operator,
      since,
    );

  return {
    signed_up: one('SELECT COUNT(*) AS c FROM projects WHERE id != ?', operator),
    created_api_key: one(
      'SELECT COUNT(DISTINCT project_id) AS c FROM api_keys WHERE project_id != ?',
      operator,
    ),
    first_action: one(
      `SELECT COUNT(DISTINCT project_id) AS c FROM actions WHERE project_id != ? AND ${DEMO_KIND_FILTER}`,
      operator,
    ),
    first_decision: one(
      `SELECT COUNT(DISTINCT a.project_id) AS c
         FROM decisions d
         JOIN actions a ON a.id = d.action_id
        WHERE d.channel != 'auto' AND a.project_id != ? AND ${DEMO_KIND_FILTER}`,
      operator,
    ),
    // Onboarding "aha" signal, tracked separately (see comment above) — a project that
    // decided its own "Send a test approval" / `impri init --demo` action, human or not
    // (deciding a demo action at all, even auto, still means someone ran through onboarding).
    demo_decided: one(
      `SELECT COUNT(DISTINCT a.project_id) AS c
         FROM decisions d
         JOIN actions a ON a.id = d.action_id
        WHERE a.project_id != ? AND ${DEMO_KIND_MATCH}`,
      operator,
    ),
    integration_connected: one(
      'SELECT COUNT(DISTINCT project_id) AS c FROM notification_channels WHERE project_id != ?',
      operator,
    ),
    paid: one("SELECT COUNT(*) AS c FROM projects WHERE tier != 'free' AND id != ?", operator),
    activated_last_7d: humanDecisionsSince(now - 604_800),
    activated_last_30d: humanDecisionsSince(now - 2_592_000),
  };
}

// Operator-only platform stats. Restricted to the operator's own project
// (OPERATOR_PROJECT_ID) so no signed-up user can read cross-tenant totals.
// Returns 404 for anyone else, so the endpoint isn't even discoverable.
// Which page of impri.dev brought each sign-up, aggregated over a date
// window — counts only, never project id, key or e-mail (there is no
// e-mail in this flow at all; see signup.ts). `days` matches the clamp used
// by /v1/admin/stats/daily below. Same operator exclusion as computeFunnel
// so dogfood signups from the operator's own project never count.
function computeBySrc(db: Db, operator: string, since: number): { src: string | null; count: number }[] {
  return (
    db
      .prepare(
        `SELECT signup_src AS src, COUNT(*) AS count
           FROM projects
          WHERE created_at > ? AND id != ?
          GROUP BY signup_src
          ORDER BY count DESC`,
      )
      .all(since, operator) as { src: string | null; count: number }[]
  );
}

// The same for the outside site (www/source.js): null = opened directly, or before 2026-12-22.
function computeByRef(db: Db, operator: string, since: number): { ref: string | null; count: number }[] {
  return db
    .prepare(
      `SELECT signup_ref AS ref, COUNT(*) AS count
         FROM projects
        WHERE created_at > ? AND id != ?
        GROUP BY signup_ref
        ORDER BY count DESC`,
    )
    .all(since, operator) as { ref: string | null; count: number }[];
}

export function registerAdminRoutes(app: FastifyInstance, db: Db): void {
  app.get('/v1/admin/stats', async (request, reply) => {
    const key = request.apiKey;
    const operator = process.env.OPERATOR_PROJECT_ID;
    if (!key || !hasScope(key.scopes, 'admin') || !operator || key.projectId !== operator) {
      return reply.status(404).send({ error: 'Not Found' });
    }

    const now = nowSec();
    const count = (sql: string, ...params: unknown[]): number =>
      (db.prepare(sql).get(...params) as { c: number }).c;

    const tierRows = db
      .prepare('SELECT tier, COUNT(*) AS c FROM projects GROUP BY tier')
      .all() as { tier: string | null; c: number }[];
    const byTier: Record<string, number> = {};
    for (const row of tierRows) byTier[row.tier ?? 'free'] = row.c;

    // Same days clamp as /v1/admin/stats/daily (1–90, default 30).
    const srcDays = Math.min(Math.max(Number((request.query as { days?: string }).days ?? 30) || 30, 1), 90);

    return {
      signups: {
        total: count('SELECT COUNT(*) AS c FROM projects'),
        last_24h: count('SELECT COUNT(*) AS c FROM projects WHERE created_at > ?', now - 86_400),
        last_7d: count('SELECT COUNT(*) AS c FROM projects WHERE created_at > ?', now - 604_800),
        last_30d: count('SELECT COUNT(*) AS c FROM projects WHERE created_at > ?', now - 2_592_000),
      },
      by_tier: byTier,
      by_src: { window_days: srcDays, counts: computeBySrc(db, operator, now - srcDays * 86_400) },
      by_ref: { window_days: srcDays, counts: computeByRef(db, operator, now - srcDays * 86_400) },
      paid: (byTier.indie ?? 0) + (byTier.team ?? 0),
      lifetime: LIFETIME_TIERS.reduce((sum, t) => sum + (byTier[t] ?? 0), 0),
      activity: {
        actions_total: count('SELECT COUNT(*) AS c FROM actions'),
        actions_7d: count('SELECT COUNT(*) AS c FROM actions WHERE created_at > ?', now - 604_800),
        watchers: count("SELECT COUNT(*) AS c FROM watchers WHERE status != 'paused'"),
      },
      funnel: computeFunnel(db, operator, now),
      ts: now,
    };
  });

  // Operator-only daily series for the last N days (dashboard "Stats").
  //
  // Signups, activity and failures are reconstructed from created_at, so history is
  // available retroactively. Paid counts are NOT: projects.tier holds only the CURRENT
  // tier and tier changes aren't versioned, so a past day's paid count is unknowable —
  // it is reported as null for past days rather than back-filled with today's number,
  // which would silently misrepresent growth. Today's row carries the live count.
  app.get('/v1/admin/stats/daily', async (request, reply) => {
    const key = request.apiKey;
    const operator = process.env.OPERATOR_PROJECT_ID;
    if (!key || !hasScope(key.scopes, 'admin') || !operator || key.projectId !== operator) {
      return reply.status(404).send({ error: 'Not Found' });
    }
    const days = Math.min(Math.max(Number((request.query as { days?: string }).days ?? 7) || 7, 1), 90);

    const now = nowSec();
    const one = (sql: string, ...params: unknown[]): number =>
      (db.prepare(sql).get(...params) as { c: number }).c;

    // Dny řežeme na UTC půlnoci, ať je hranice stabilní bez ohledu na timezone volajícího.
    const midnight = Math.floor(now / 86_400) * 86_400;
    const tierRows = db
      .prepare('SELECT tier, COUNT(*) AS c FROM projects GROUP BY tier')
      .all() as { tier: string | null; c: number }[];
    const byTier: Record<string, number> = {};
    for (const r of tierRows) byTier[r.tier ?? 'free'] = r.c;
    const paidNow = (byTier.indie ?? 0) + (byTier.team ?? 0);

    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const start = midnight - i * 86_400;
      const end = start + 86_400;
      const isToday = i === 0;
      series.push({
        date: new Date(start * 1000).toISOString().slice(0, 10),
        // Kumulativní stav ke KONCI dne (u dneška k teď) — růst uživatelské základny.
        signups_total: one('SELECT COUNT(*) AS c FROM projects WHERE created_at < ?', end),
        signups_new: one(
          'SELECT COUNT(*) AS c FROM projects WHERE created_at >= ? AND created_at < ?',
          start,
          end,
        ),
        // Historii tierů DB nedrží → minulé dny null (viz komentář výše).
        paid_total: isToday ? paidNow : null,
        // „Aktivní" = projekt, který ten den založil aspoň jednu akci.
        active: one(
          'SELECT COUNT(DISTINCT project_id) AS c FROM actions WHERE created_at >= ? AND created_at < ?',
          start,
          end,
        ),
        actions: one(
          'SELECT COUNT(*) AS c FROM actions WHERE created_at >= ? AND created_at < ?',
          start,
          end,
        ),
        // Akce toho dne, které SKONČILY chybou a v tom stavu zůstaly (execute_failed je
        // terminální) — přesně ta třída tichých selhání, kterou jinak nikdo nezachytí.
        failed: one(
          "SELECT COUNT(*) AS c FROM actions WHERE status = 'execute_failed' AND created_at >= ? AND created_at < ?",
          start,
          end,
        ),
        // Schválené, ale nikdy nevykonané akce — druhý typ zaseknutí (vykonavatel neběží).
        stuck_approved: one(
          "SELECT COUNT(*) AS c FROM actions WHERE status = 'approved' AND created_at >= ? AND created_at < ?",
          start,
          end,
        ),
      });
    }

    // Konkrétní nevyřešené případy, ať se nemusí dohledávat ručně.
    const unresolved = db
      .prepare(
        `SELECT id, project_id, kind, title, status, created_at
           FROM actions
          WHERE status IN ('execute_failed', 'approved')
            AND created_at >= ?
          ORDER BY created_at DESC
          LIMIT 50`,
      )
      .all(midnight - (days - 1) * 86_400) as unknown[];

    return { days, series, paid_now: paidNow, by_tier: byTier, unresolved, ts: now };
  });

  // Operator-only tier grant — sets a project's tier directly, bypassing
  // Stripe. For comping accounts (e.g. the operator's own working project)
  // where a real subscription doesn't apply. Same 404-if-not-operator gate
  // as /v1/admin/stats. Safe against Stripe reconciliation: applySubscription
  // in billing.ts only ever updates rows matched by stripe_customer_id, so a
  // project with no Stripe customer (the common case here) is never touched
  // by a webhook after this.
  const CompTierBody = z.object({
    project_id: z.string().min(1),
    tier: z.enum(['free', 'indie', 'team']),
    // Seconds until this grant should be considered expired (cosmetic only —
    // current_period_end is displayed but never enforced). Cap at 10 years.
    expires_in: z.number().int().positive().max(10 * 365 * 86_400).optional(),
  });

  app.post('/v1/admin/comp-tier', async (request, reply) => {
    const key = request.apiKey;
    const operator = process.env.OPERATOR_PROJECT_ID;
    if (!key || !hasScope(key.scopes, 'admin') || !operator || key.projectId !== operator) {
      return reply.status(404).send({ error: 'Not Found' });
    }

    if (!(await checkRateLimit(db, key.keyId, 'admin:comp-tier', 10))) {
      return reply.status(429).send({ error: 'Too Many Requests', message: 'Rate limit: 10 requests/min per key' });
    }

    const parsed = CompTierBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Bad Request', issues: parsed.error.issues });
    }
    const { project_id, expires_in } = parsed.data;
    const tier: Tier = parsed.data.tier;

    const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(project_id);
    if (!exists) return reply.status(404).send({ error: 'Not Found', message: 'No project with that id' });

    const now = nowSec();
    const periodEnd = expires_in ? now + expires_in : null;
    db.prepare(
      "UPDATE projects SET tier = ?, subscription_status = 'comped', current_period_end = ? WHERE id = ?",
    ).run(tier, periodEnd, project_id);

    // Written to the TARGET project's audit log (not the operator's) so its
    // owner can see who granted the tier and when — same transparency
    // principle as every other audit_log event.
    db.prepare(
      "INSERT INTO audit_log (project_id, event, actor, data, created_at) VALUES (?, 'admin.tier_comped', ?, ?, ?)",
    ).run(project_id, key.keyId, JSON.stringify({ tier, expires_at: periodEnd }), now);

    return db.prepare(
      'SELECT id, tier, subscription_status, current_period_end FROM projects WHERE id = ?',
    ).get(project_id);
  });
}
