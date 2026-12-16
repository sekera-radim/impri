/**
 * GET /v1/admin/stats — `by_src` (sign-ups by the impri.dev page that brought them).
 *
 * Covers:
 * - counts are grouped by signup_src, descending by count
 * - a null src groups together (no src / invalid src at signup)
 * - the operator's own project is excluded, same as `funnel`
 * - the `?days` window clamps like /v1/admin/stats/daily (default 30, 1–90)
 * - no per-project data leaks (ids, keys, e-mails) — aggregated counts only
 */

import { describe, it, expect } from 'vitest';
import { createDb, nowSec } from '../src/db.js';
import { bootstrapAdminKey } from '../src/auth.js';
import { createApp } from '../src/index.js';
import type { Db } from '../src/db.js';

async function setup() {
  const db = createDb(':memory:');
  const bootstrap = await bootstrapAdminKey(db);
  process.env.OPERATOR_PROJECT_ID = bootstrap!.projectId;
  const app = await createApp(db);
  await app.ready();
  return { db, app, adminKey: bootstrap!.key, operatorId: bootstrap!.projectId };
}

function addProject(db: Db, id: string, src: string | null, createdAt = nowSec()): void {
  db.prepare('INSERT INTO projects (id, name, timezone, tier, signup_src, created_at) VALUES (?,?,?,?,?,?)').run(
    id,
    id,
    'UTC',
    'free',
    src,
    createdAt,
  );
}

async function getStats(app: Awaited<ReturnType<typeof setup>>['app'], adminKey: string, days?: number) {
  const res = await app.inject({
    method: 'GET',
    url: days !== undefined ? `/v1/admin/stats?days=${days}` : '/v1/admin/stats',
    headers: { Authorization: `Bearer ${adminKey}` },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { by_src: { window_days: number; counts: { src: string | null; count: number }[] } };
}

describe('GET /v1/admin/stats — by_src', () => {
  it('groups sign-ups by src, descending by count', async () => {
    const { app, adminKey, db } = await setup();
    addProject(db, 'p1', '/docs/quickstart');
    addProject(db, 'p2', '/docs/quickstart');
    addProject(db, 'p3', '/pricing');

    const { by_src } = await getStats(app, adminKey);
    expect(by_src.counts).toEqual([
      { src: '/docs/quickstart', count: 2 },
      { src: '/pricing', count: 1 },
    ]);
  });

  it('groups sign-ups with no src under a single null bucket', async () => {
    const { app, adminKey, db } = await setup();
    addProject(db, 'p1', null);
    addProject(db, 'p2', null);
    addProject(db, 'p3', '/agents');

    const { by_src } = await getStats(app, adminKey);
    expect(by_src.counts).toContainEqual({ src: null, count: 2 });
    expect(by_src.counts).toContainEqual({ src: '/agents', count: 1 });
  });

  it('excludes the operator project, same as the funnel', async () => {
    const { app, adminKey, db, operatorId } = await setup();
    // bootstrapAdminKey creates the operator project with signup_src = null;
    // it must not show up in the null bucket.
    addProject(db, 'p1', '/docs/quickstart');

    const { by_src } = await getStats(app, adminKey);
    expect(by_src.counts).toEqual([{ src: '/docs/quickstart', count: 1 }]);
    expect(by_src.counts.reduce((sum, r) => sum + r.count, 0)).toBe(1);
    void operatorId;
  });

  it('only counts sign-ups inside the requested window', async () => {
    const { app, adminKey, db } = await setup();
    const now = nowSec();
    addProject(db, 'recent', '/docs/quickstart', now - 86_400); // 1 day ago
    addProject(db, 'old', '/docs/quickstart', now - 60 * 86_400); // 60 days ago

    const sevenDays = await getStats(app, adminKey, 7);
    expect(sevenDays.by_src.window_days).toBe(7);
    expect(sevenDays.by_src.counts).toEqual([{ src: '/docs/quickstart', count: 1 }]);

    const ninetyDays = await getStats(app, adminKey, 90);
    expect(ninetyDays.by_src.counts).toEqual([{ src: '/docs/quickstart', count: 2 }]);
  });

  it('clamps an out-of-range ?days to 1–90', async () => {
    const { app, adminKey } = await setup();
    const tooMany = await getStats(app, adminKey, 1000);
    expect(tooMany.by_src.window_days).toBe(90);
    // A negative value clamps to the 1-day floor (Math.max), unlike 0/NaN
    // which fall back to the 30-day default — same `|| default` convention
    // already used by /v1/admin/stats/daily's own `days` parsing.
    const negative = await getStats(app, adminKey, -10);
    expect(negative.by_src.window_days).toBe(1);
  });

  it('falls back to the 30-day default for a non-numeric or zero ?days', async () => {
    const { app, adminKey } = await setup();
    const zero = await getStats(app, adminKey, 0);
    expect(zero.by_src.window_days).toBe(30);
  });

  it('defaults to a 30-day window when ?days is omitted', async () => {
    const { app, adminKey } = await setup();
    const { by_src } = await getStats(app, adminKey);
    expect(by_src.window_days).toBe(30);
  });

  it('returns only aggregated counts — no project id, key, or e-mail fields', async () => {
    const { app, adminKey, db } = await setup();
    addProject(db, 'p1', '/docs/quickstart');

    const res = await app.inject({
      method: 'GET',
      url: '/v1/admin/stats',
      headers: { Authorization: `Bearer ${adminKey}` },
    });
    const bySrcJson = JSON.stringify(res.json().by_src);
    expect(bySrcJson).not.toContain('p1');
    expect(bySrcJson).not.toContain('@');
  });
});
