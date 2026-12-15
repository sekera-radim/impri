/**
 * appsumo-routes.test.ts — POST /v1/appsumo/{webhook,redeem,claim} and how a
 * lifetime plan interacts with billing (GET /v1/billing, checkout, portal,
 * Stripe webhook). AppSumo's own HTTP endpoints are stubbed via global fetch.
 *
 * Keys, secrets and license keys are generated per run (pre-push secret scan).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { createDb, type Db } from '../src/db.js';
import { bootstrapAdminKey } from '../src/auth.js';
import { createApp } from '../src/index.js';

const partnerKey = randomBytes(24).toString('hex');
const stripeWebhookSecret = `whsec_${randomBytes(12).toString('hex')}`;
const GOOD_CODE = 'activation-code-from-appsumo';

type App = Awaited<ReturnType<typeof createApp>>;

async function setup() {
  process.env.STRIPE_SECRET_KEY = 'sk_test_x';
  process.env.STRIPE_WEBHOOK_SECRET = stripeWebhookSecret;
  process.env.STRIPE_PRICE_INDIE = 'price_indie_m';
  process.env.APPSUMO_API_KEY = partnerKey;
  process.env.APPSUMO_CLIENT_ID = 'impri-test-client';
  process.env.APPSUMO_CLIENT_SECRET = randomBytes(16).toString('hex');
  process.env.APP_URL = 'https://app.example.test';
  const db = createDb(':memory:');
  const bootstrap = await bootstrapAdminKey(db);
  const app = await createApp(db);
  await app.ready();
  return { db, app, adminKey: bootstrap!.key, projectId: bootstrap!.projectId };
}

afterEach(() => {
  for (const k of [
    'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_INDIE',
    'APPSUMO_API_KEY', 'APPSUMO_CLIENT_ID', 'APPSUMO_CLIENT_SECRET', 'APP_URL',
  ]) delete process.env[k];
  vi.unstubAllGlobals();
});

let createdAt = 1_000;
const nextCreatedAt = () => ++createdAt;

function webhook(app: App, payload: object, opts: { ts?: number; sig?: string } = {}) {
  const body = JSON.stringify(payload);
  const ts = String(opts.ts ?? Date.now());
  const sig = opts.sig ?? createHmac('sha256', partnerKey).update(ts + body).digest('hex');
  return app.inject({
    method: 'POST',
    url: '/v1/appsumo/webhook',
    headers: { 'content-type': 'application/json', 'x-appsumo-timestamp': ts, 'x-appsumo-signature': sig },
    payload: body,
  });
}

async function purchaseAndActivate(app: App, licenseKey: string, tier = 1) {
  expect((await webhook(app, { license_key: licenseKey, event: 'purchase', created_at: nextCreatedAt() })).statusCode).toBe(200);
  expect((await webhook(app, { license_key: licenseKey, event: 'activate', tier, created_at: nextCreatedAt() })).statusCode).toBe(200);
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Stubs AppSumo's OAuth + REST endpoints for one license key. */
function stubAppSumo(licenseKey: string, rest: { status: string; tier: number | null } | null = null) {
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://appsumo.com/openid/token/')) {
      const sent = JSON.parse(String(init?.body));
      return sent.code === GOOD_CODE ? json({ access_token: 'access-token' }) : json({ error: 'invalid_grant' }, 400);
    }
    if (url.startsWith('https://appsumo.com/openid/license_key/')) return json({ license_key: licenseKey });
    if (url.startsWith('https://api.licensing.appsumo.com/v2/licenses/')) {
      return rest ? json({ license_key: licenseKey, ...rest }) : json({}, 404);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function redeem(app: App, code = GOOD_CODE) {
  return app.inject({ method: 'POST', url: '/v1/appsumo/redeem', payload: { code } });
}

async function claim(app: App, claimToken: string, opts: { key?: string; newProject?: { name?: string } } = {}) {
  return app.inject({
    method: 'POST',
    url: '/v1/appsumo/claim',
    headers: opts.key ? { authorization: `Bearer ${opts.key}` } : {},
    payload: { claim_token: claimToken, ...(opts.newProject ? { new_project: opts.newProject } : {}) },
  });
}

const tierOf = (db: Db, projectId: string) =>
  (db.prepare('SELECT tier FROM projects WHERE id = ?').get(projectId) as { tier: string }).tier;

describe('AppSumo routes when not configured', () => {
  it('answer 404 when any one of the three secrets is missing', async () => {
    for (const missing of ['APPSUMO_API_KEY', 'APPSUMO_CLIENT_ID', 'APPSUMO_CLIENT_SECRET']) {
      const { app } = await setup();
      delete process.env[missing];
      const res = await app.inject({ method: 'POST', url: '/v1/appsumo/redeem', payload: { code: GOOD_CODE } });
      expect(res.statusCode, missing).toBe(404);
    }
  });

  it('answer 404', async () => {
    const { app } = await setup();
    delete process.env.APPSUMO_API_KEY;
    for (const url of ['/v1/appsumo/webhook', '/v1/appsumo/redeem', '/v1/appsumo/claim']) {
      const res = await app.inject({ method: 'POST', url, payload: {} });
      expect(res.statusCode).toBe(404);
    }
  });
});

describe('POST /v1/appsumo/webhook', () => {
  it('rejects missing headers, a bad signature and a stale timestamp with 401', async () => {
    const { app, db } = await setup();
    const payload = { license_key: randomUUID(), event: 'purchase', created_at: nextCreatedAt() };

    const noHeaders = await app.inject({ method: 'POST', url: '/v1/appsumo/webhook', payload });
    expect(noHeaders.statusCode).toBe(401);
    expect((await webhook(app, payload, { sig: 'f'.repeat(64) })).statusCode).toBe(401);
    expect((await webhook(app, payload, { ts: Date.now() - 10 * 60 * 1000 })).statusCode).toBe(401);

    expect((db.prepare('SELECT COUNT(*) AS c FROM appsumo_licenses').get() as { c: number }).c).toBe(0);
  });

  it('records purchase then activate, and applies a repeated delivery once', async () => {
    const { app, db } = await setup();
    const key = randomUUID();
    const purchase = { license_key: key, event: 'purchase', created_at: nextCreatedAt() };
    const first = await webhook(app, purchase);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ success: true, event: 'purchase' });
    expect((await webhook(app, purchase)).statusCode).toBe(200);
    expect((db.prepare('SELECT COUNT(*) AS c FROM appsumo_webhook_events').get() as { c: number }).c).toBe(1);

    await webhook(app, { license_key: key, event: 'activate', tier: 2, created_at: nextCreatedAt() });
    expect(db.prepare('SELECT status, tier FROM appsumo_licenses WHERE license_key = ?').get(key)).toEqual({ status: 'active', tier: 2 });
  });

  it('ignores an event older than the last one applied', async () => {
    const { app, db } = await setup();
    const key = randomUUID();
    const t = nextCreatedAt();
    await webhook(app, { license_key: key, event: 'deactivate', created_at: t + 5 });
    await webhook(app, { license_key: key, event: 'activate', tier: 1, created_at: t });
    expect((db.prepare('SELECT status FROM appsumo_licenses WHERE license_key = ?').get(key) as { status: string }).status).toBe('deactivated');
    expect(
      (db.prepare("SELECT outcome FROM appsumo_webhook_events WHERE event = 'activate'").get() as { outcome: string }).outcome,
    ).toBe('stale');
  });

  it('never lets a test event touch a real license', async () => {
    const { app, db } = await setup();
    const key = randomUUID();
    await purchaseAndActivate(app, key);
    const res = await webhook(app, { license_key: key, event: 'deactivate', test: true, created_at: nextCreatedAt() });
    expect(res.statusCode).toBe(200);
    expect((db.prepare('SELECT status FROM appsumo_licenses WHERE license_key = ?').get(key) as { status: string }).status).toBe('active');
  });

  it('accepts the test webhooks AppSumo sends when the URL is saved', async () => {
    const { app, db } = await setup();
    const res = await webhook(app, { license_key: randomUUID(), event: 'activate', tier: 1, test: true, created_at: nextCreatedAt() });
    expect(res.statusCode).toBe(200);
    expect((db.prepare('SELECT is_test FROM appsumo_licenses').get() as { is_test: number }).is_test).toBe(1);
  });
});

describe('redeem + claim', () => {
  it('activates a license on a new project and makes it a lifetime plan', async () => {
    const { app, db } = await setup();
    const licenseKey = randomUUID();
    await purchaseAndActivate(app, licenseKey, 1);
    const fetchMock = stubAppSumo(licenseKey);

    const r = await redeem(app);
    expect(r.statusCode).toBe(200);
    const redeemed = r.json();
    expect(redeemed.license).toEqual({
      tier: 1,
      plan: 'ltd_tier1',
      limits: { approvals_per_month: 1000, watchers: 10, min_watcher_interval_sec: 300 },
    });
    expect(redeemed.bound).toBe(false);
    // The token exchange happens server-side, with the registered redirect URL.
    const tokenCall = fetchMock.mock.calls.find(([u]) => String(u).startsWith('https://appsumo.com/openid/token/'));
    const sent = JSON.parse(String(tokenCall![1]!.body));
    expect(sent.redirect_uri).toBe('https://app.example.test/appsumo');
    expect(sent.client_secret).toBe(process.env.APPSUMO_CLIENT_SECRET);
    // Only the hash of the claim token is stored.
    expect(JSON.stringify(db.prepare('SELECT * FROM appsumo_licenses').all())).not.toContain(redeemed.claim_token);

    const c = await claim(app, redeemed.claim_token, { newProject: { name: 'Bought on AppSumo' } });
    expect(c.statusCode).toBe(200);
    const claimed = c.json();
    expect(claimed).toMatchObject({ plan: 'ltd_tier1', tier: 1, moved: false });
    expect(claimed.key).toMatch(/^im_/);
    expect(claimed.recovery_code).toMatch(/^imr_/);
    expect(tierOf(db, claimed.project_id)).toBe('ltd_tier1');

    const billing = await app.inject({ method: 'GET', url: '/v1/billing', headers: { authorization: `Bearer ${claimed.key}` } });
    expect(billing.json()).toMatchObject({
      tier: 'ltd_tier1',
      lifetime: true,
      usage: { watchers: { limit: 10 }, approvals: { limit: 1000 } },
    });

    for (const url of ['/v1/billing/checkout', '/v1/billing/portal']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${claimed.key}` },
        payload: { plan: 'indie' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().reason).toBe('lifetime_plan');
    }

    // Single use.
    const again = await claim(app, redeemed.claim_token, { newProject: {} });
    expect(again.statusCode).toBe(404);
    expect(again.json().reason).toBe('no_pending_license');
  });

  it('activates on an existing project with its admin key, and refuses a non-admin key', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const licenseKey = randomUUID();
    await purchaseAndActivate(app, licenseKey, 3);
    stubAppSumo(licenseKey);
    const { claim_token } = (await redeem(app)).json();

    const created = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${adminKey}` },
      payload: { name: 'agent', scopes: ['actions'] },
    });
    const actionsKey = created.json().key as string;
    const refused = await claim(app, claim_token, { key: actionsKey });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().reason).toBe('admin_required');

    const ok = await claim(app, claim_token, { key: adminKey });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ plan: 'ltd_tier3', tier: 3, moved: false, project_id: projectId });
    expect(tierOf(db, projectId)).toBe('ltd_tier3');
    expect(
      db.prepare("SELECT event FROM audit_log WHERE project_id = ? AND event LIKE 'appsumo.%' ORDER BY id").all(projectId),
    ).toEqual([{ event: 'appsumo.tier_changed' }, { event: 'appsumo.license_claimed' }]);
  });

  it('keeps the claim pending until AppSumo confirms the activation', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const licenseKey = randomUUID();
    await webhook(app, { license_key: licenseKey, event: 'purchase', created_at: nextCreatedAt() });
    stubAppSumo(licenseKey, { status: 'inactive', tier: 2 });

    const r = await redeem(app);
    expect(r.statusCode).toBe(200);
    const early = await claim(app, r.json().claim_token, { key: adminKey });
    expect(early.statusCode).toBe(409);
    expect(early.json().reason).toBe('license_not_active');
    expect(tierOf(db, projectId)).toBe('free');

    await webhook(app, { license_key: licenseKey, event: 'activate', tier: 2, created_at: nextCreatedAt() });
    const later = await claim(app, r.json().claim_token, { key: adminKey });
    expect(later.statusCode).toBe(200);
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
  });

  it('refuses a project with a live subscription or another plan, and creates no project for a dead claim', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const licenseKey = randomUUID();
    await purchaseAndActivate(app, licenseKey);
    stubAppSumo(licenseKey);
    const { claim_token } = (await redeem(app)).json();

    db.prepare("UPDATE projects SET tier = 'indie', subscription_status = 'active' WHERE id = ?").run(projectId);
    const sub = await claim(app, claim_token, { key: adminKey });
    expect(sub.json().reason).toBe('project_has_subscription');

    db.prepare("UPDATE projects SET tier = 'team', subscription_status = 'comped' WHERE id = ?").run(projectId);
    const comped = await claim(app, claim_token, { key: adminKey });
    expect(comped.statusCode).toBe(409);
    expect(comped.json().reason).toBe('project_has_plan');

    const projectsBefore = (db.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c;
    const bogus = await claim(app, 'x'.repeat(43), { newProject: {} });
    expect(bogus.statusCode).toBe(404);
    expect((db.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c).toBe(projectsBefore);
  });

  it('rejects an invalid activation code and a test license', async () => {
    const { app } = await setup();
    stubAppSumo(randomUUID(), { status: 'active', tier: 1 });
    const bad = await redeem(app, 'stale-code');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().reason).toBe('invalid_code');

    const testKey = randomUUID();
    await webhook(app, { license_key: testKey, event: 'activate', tier: 1, test: true, created_at: nextCreatedAt() });
    stubAppSumo(testKey);
    const test = await redeem(app);
    expect(test.statusCode).toBe(400);
    expect(test.json().reason).toBe('test_license');
  });

  it('moves a license to a new project when the buyer activates it again', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const licenseKey = randomUUID();
    await purchaseAndActivate(app, licenseKey);
    stubAppSumo(licenseKey);
    await claim(app, (await redeem(app)).json().claim_token, { key: adminKey });
    expect(tierOf(db, projectId)).toBe('ltd_tier1');

    const second = (await redeem(app)).json();
    expect(second.bound).toBe(true);
    const moved = await claim(app, second.claim_token, { newProject: {} });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().moved).toBe(true);
    expect(tierOf(db, moved.json().project_id)).toBe('ltd_tier1');
    expect(tierOf(db, projectId)).toBe('free');
  });
});

describe('license lifecycle after the claim', () => {
  async function claimedProject(tier = 1) {
    const ctx = await setup();
    const licenseKey = randomUUID();
    await purchaseAndActivate(ctx.app, licenseKey, tier);
    stubAppSumo(licenseKey);
    await claim(ctx.app, (await redeem(ctx.app)).json().claim_token, { key: ctx.adminKey });
    expect(tierOf(ctx.db, ctx.projectId)).toBe(`ltd_tier${tier}`);
    return { ...ctx, licenseKey };
  }

  it('upgrade moves the project to the new key and tier; deactivating the old key changes nothing', async () => {
    const { app, db, projectId, licenseKey } = await claimedProject(1);
    const newKey = randomUUID();
    await webhook(app, { license_key: newKey, prev_license_key: licenseKey, event: 'upgrade', tier: 2, created_at: nextCreatedAt() });
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
    expect((db.prepare('SELECT project_id FROM appsumo_licenses WHERE license_key = ?').get(newKey) as { project_id: string }).project_id).toBe(projectId);

    await webhook(app, { license_key: licenseKey, event: 'deactivate', created_at: nextCreatedAt() });
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
  });

  it('a refund returns the project to Free and keeps its keys and data', async () => {
    const { app, db, adminKey, projectId, licenseKey } = await claimedProject(2);
    await webhook(app, { license_key: licenseKey, event: 'deactivate', created_at: nextCreatedAt() });
    expect(tierOf(db, projectId)).toBe('free');
    const billing = await app.inject({ method: 'GET', url: '/v1/billing', headers: { authorization: `Bearer ${adminKey}` } });
    expect(billing.statusCode).toBe(200);
    expect(billing.json()).toMatchObject({ tier: 'free', lifetime: false });
  });

  it('a late Stripe event for an old subscription does not drop the lifetime plan', async () => {
    const { app, db, projectId } = await claimedProject(1);
    db.prepare("UPDATE projects SET stripe_customer_id = 'cus_old' WHERE id = ?").run(projectId);
    const event = {
      id: 'evt_test',
      object: 'event',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_old',
          object: 'subscription',
          customer: 'cus_old',
          status: 'canceled',
          items: { data: [{ price: { id: 'price_indie_m' }, current_period_end: 0 }] },
        },
      },
    };
    const payload = JSON.stringify(event);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/billing/webhook',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': Stripe.webhooks.generateTestHeaderString({ payload, secret: stripeWebhookSecret }),
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(tierOf(db, projectId)).toBe('ltd_tier1');
    expect((db.prepare('SELECT subscription_status FROM projects WHERE id = ?').get(projectId) as { subscription_status: string }).subscription_status).toBe('canceled');
  });
});

describe('webhook edge cases', () => {
  async function claimedProject(tier = 1) {
    const ctx = await setup();
    const licenseKey = randomUUID();
    await purchaseAndActivate(ctx.app, licenseKey, tier);
    stubAppSumo(licenseKey);
    await claim(ctx.app, (await redeem(ctx.app)).json().claim_token, { key: ctx.adminKey });
    return { ...ctx, licenseKey };
  }
  const outcomeOf = (db: Db, event: string) =>
    (db.prepare('SELECT outcome FROM appsumo_webhook_events WHERE event = ? ORDER BY id DESC').get(event) as { outcome: string }).outcome;

  it('records a migrate (add-on) event as ignored and changes nothing', async () => {
    const { app, db, projectId, licenseKey } = await claimedProject(2);
    const res = await webhook(app, { license_key: licenseKey, event: 'migrate', created_at: nextCreatedAt() });
    expect(res.statusCode).toBe(200);
    expect(outcomeOf(db, 'migrate')).toBe('ignored');
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
  });

  it('ignores an upgrade without a usable prev_license_key', async () => {
    const { app, db, projectId, licenseKey } = await claimedProject(1);
    await webhook(app, { license_key: randomUUID(), event: 'upgrade', tier: 3, created_at: nextCreatedAt() });
    expect(outcomeOf(db, 'upgrade')).toBe('ignored');
    await webhook(app, { license_key: licenseKey, prev_license_key: licenseKey, event: 'upgrade', tier: 3, created_at: nextCreatedAt() });
    expect(tierOf(db, projectId)).toBe('ltd_tier1');
  });

  it('a tier number we do not sell never changes the project', async () => {
    const { app, db, projectId, licenseKey } = await claimedProject(2);
    await webhook(app, { license_key: licenseKey, event: 'activate', tier: 9, created_at: nextCreatedAt() });
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
    const newKey = randomUUID();
    await webhook(app, { license_key: newKey, prev_license_key: licenseKey, event: 'upgrade', tier: 9, created_at: nextCreatedAt() });
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
    expect((db.prepare('SELECT project_id FROM appsumo_licenses WHERE license_key = ?').get(licenseKey) as { project_id: string }).project_id).toBe(projectId);
  });
});

describe('delivery order', () => {
  it('a redeem that beats the test webhook does not make a test license real', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const key = randomUUID();
    stubAppSumo(key, { status: 'active', tier: 1 });
    const r = await redeem(app);
    expect(r.statusCode).toBe(200);
    await webhook(app, { license_key: key, event: 'activate', tier: 1, test: true, created_at: nextCreatedAt() });
    expect((db.prepare('SELECT is_test FROM appsumo_licenses WHERE license_key = ?').get(key) as { is_test: number }).is_test).toBe(1);
    const c = await claim(app, r.json().claim_token, { key: adminKey });
    expect(c.statusCode).toBe(400);
    expect(c.json().reason).toBe('test_license');
    expect(tierOf(db, projectId)).toBe('free');
  });

  it('the old key deactivated before its upgrade arrives: Free meanwhile, the new tier once it does', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const oldKey = randomUUID();
    await purchaseAndActivate(app, oldKey, 1);
    stubAppSumo(oldKey);
    await claim(app, (await redeem(app)).json().claim_token, { key: adminKey });
    const t = nextCreatedAt();
    nextCreatedAt();
    await webhook(app, { license_key: oldKey, event: 'deactivate', created_at: t + 1 });
    expect(tierOf(db, projectId)).toBe('free');
    const newKey = randomUUID();
    await webhook(app, { license_key: newKey, prev_license_key: oldKey, event: 'upgrade', tier: 2, created_at: t });
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
  });
});

describe('claim waits for an applied webhook', () => {
  it('a license only the REST API knows cannot be claimed until its webhook lands', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const key = randomUUID();
    stubAppSumo(key, { status: 'active', tier: 2 });
    const r = await redeem(app);
    expect(r.statusCode).toBe(200);
    const early = await claim(app, r.json().claim_token, { key: adminKey });
    expect(early.statusCode).toBe(409);
    expect(early.json().reason).toBe('license_not_active');

    await webhook(app, { license_key: key, event: 'activate', tier: 2, created_at: nextCreatedAt() });
    const later = await claim(app, r.json().claim_token, { key: adminKey });
    expect(later.statusCode).toBe(200);
    expect(tierOf(db, projectId)).toBe('ltd_tier2');
  });

  it('a test license redeemed ahead of its webhook is never bound, whatever the order', async () => {
    const { app, db, adminKey, projectId } = await setup();
    const key = randomUUID();
    stubAppSumo(key, { status: 'active', tier: 1 });
    const r = await redeem(app);
    expect((await claim(app, r.json().claim_token, { key: adminKey })).json().reason).toBe('license_not_active');
    await webhook(app, { license_key: key, event: 'activate', tier: 1, test: true, created_at: nextCreatedAt() });
    expect((await claim(app, r.json().claim_token, { key: adminKey })).json().reason).toBe('test_license');
    expect(tierOf(db, projectId)).toBe('free');
  });

  it('two concurrent new-project claims with one token leave exactly one project', async () => {
    const { app, db } = await setup();
    const key = randomUUID();
    await purchaseAndActivate(app, key);
    stubAppSumo(key);
    const token = (await redeem(app)).json().claim_token;
    const before = (db.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c;
    const results = await Promise.all([claim(app, token, { newProject: {} }), claim(app, token, { newProject: {} })]);
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 404]);
    expect((db.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c).toBe(before + 1);
    expect((db.prepare('SELECT COUNT(*) AS c FROM api_keys').get() as { c: number }).c).toBe(before + 1);
  });
});

describe('claim body', () => {
  it('needs exactly one of an admin key and new_project', async () => {
    const { app, adminKey } = await setup();
    const token = 'x'.repeat(43);
    const both = await claim(app, token, { key: adminKey, newProject: {} });
    expect(both.statusCode).toBe(400);
    const neither = await claim(app, token);
    expect(neither.statusCode).toBe(400);
  });
});

describe('operator stats', () => {
  it('count lifetime projects separately from subscriptions', async () => {
    const { app, adminKey, projectId } = await setup();
    process.env.OPERATOR_PROJECT_ID = projectId;
    try {
      const licenseKey = randomUUID();
      await purchaseAndActivate(app, licenseKey, 3);
      stubAppSumo(licenseKey);
      await claim(app, (await redeem(app)).json().claim_token, { newProject: {} });
      const stats = await app.inject({ method: 'GET', url: '/v1/admin/stats', headers: { authorization: `Bearer ${adminKey}` } });
      expect(stats.statusCode).toBe(200);
      expect(stats.json()).toMatchObject({ lifetime: 1, paid: 0, by_tier: { ltd_tier3: 1 } });
    } finally {
      delete process.env.OPERATOR_PROJECT_ID;
    }
  });
});
