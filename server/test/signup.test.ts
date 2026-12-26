import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDb } from '../src/db.js';
import { createApp } from '../src/index.js';
import type { Db } from '../src/db.js';
import { resetSignupShares } from '../src/routes/signup.js';

// Isolate env so ALLOW_SIGNUP doesn't leak between tests.
// Each test that needs it sets it explicitly.
beforeEach(() => {
  resetSignupShares();
  process.env.FLY_APP_NAME = 'test';
  delete process.env.ALLOW_SIGNUP;
});
afterEach(() => {
  delete process.env.FLY_APP_NAME;
  delete process.env.ALLOW_SIGNUP;
  vi.useRealTimers();
});

// Each setup() creates a fresh in-memory DB so rate-limit counters never bleed
// between tests (the SQLite rate_limits table is test-local).
async function setup() {
  const db = createDb(':memory:');
  const app = await createApp(db);
  await app.ready();
  return { db, app };
}

describe('POST /v1/signup — gate', () => {
  it('returns 404 when ALLOW_SIGNUP is not set', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/v1/signup', payload: {} });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 when ALLOW_SIGNUP is set to something other than "1"', async () => {
    process.env.ALLOW_SIGNUP = '0';
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/v1/signup', payload: {} });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /v1/signup — happy path', () => {
  it('creates a project and returns key + project_id with ALLOW_SIGNUP=1', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.0.1',
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.key).toMatch(/^im_/);
    expect(body.project_id).toMatch(/^proj_/);
    expect(typeof body.note).toBe('string');
  });

  it('accepts optional {name} and uses it as the project name', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.0.2',
      payload: { name: 'Acme Corp' },
    });
    expect(res.statusCode).toBe(201);
    const { key } = res.json();

    // Verify the name was persisted by calling GET /v1/project with the new key.
    const proj = await app.inject({
      method: 'GET',
      url: '/v1/project',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(proj.statusCode).toBe(200);
    expect(proj.json().name).toBe('Acme Corp');
  });

  it('defaults to "My Project" when name is omitted', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.0.3',
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    const { key } = res.json();

    const proj = await app.inject({
      method: 'GET',
      url: '/v1/project',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(proj.statusCode).toBe(200);
    expect(proj.json().name).toBe('My Project');
  });
});

describe('POST /v1/signup — key authentication', () => {
  it('returned key authenticates follow-up requests to GET /v1/project', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const signup = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.0.4',
      payload: {},
    });
    expect(signup.statusCode).toBe(201);
    const { key } = signup.json();

    const proj = await app.inject({
      method: 'GET',
      url: '/v1/project',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(proj.statusCode).toBe(200);
    // project_id in the signup response should match the project returned
    expect(proj.json().id).toBe(signup.json().project_id);
  });

  it('returned key authenticates follow-up requests to GET /v1/billing', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const signup = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.0.5',
      payload: {},
    });
    expect(signup.statusCode).toBe(201);
    const { key } = signup.json();

    const billing = await app.inject({
      method: 'GET',
      url: '/v1/billing',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(billing.statusCode).toBe(200);
  });
});

describe('POST /v1/signup — rate limiting', () => {
  // The rate limiter uses checkRateLimit(db, `ip:${ip}`, 'signup', 3) — limit 3
  // per minute per IP. Fastify inject accepts `remoteAddress` to set request.ip.
  // Each test below uses a unique IP subnet so windows don't bleed across tests.
  it('allows 3 signups from the same IP and blocks the 4th with 429', async () => {
    // The limit counts per clock minute, so the clock must not move between the sign-ups:
    // a run that crossed a minute got 201 for the 4th. Only Date is faked, fastify needs its timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const ip = '10.1.0.1'; // unique to this test

    for (let i = 1; i <= 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/signup',
        remoteAddress: ip,
        payload: {},
      });
      expect(res.statusCode).toBe(201);
    }

    const fourth = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: ip,
      payload: {},
    });
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().error).toBe('Too Many Requests');
  });

  it('does not rate-limit a different IP independently', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const ipA = '10.2.0.1';
    const ipB = '10.2.0.2';

    // Exhaust the limit for ipA
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'POST', url: '/v1/signup', remoteAddress: ipA, payload: {} });
    }

    // ipB should still succeed
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: ipB,
      payload: {},
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('POST /v1/signup — validation', () => {
  it('returns 400 when name exceeds 80 characters', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.0.9',
      payload: { name: 'a'.repeat(81) },
    });
    expect(res.statusCode).toBe(400);
  });
});

// Reads back the `signup_src` column the handler wrote for the project that
// the returned key belongs to (not exposed over the API — checked directly).
function storedSrc(db: Db, projectId: string): string | null {
  return (
    db.prepare('SELECT signup_src FROM projects WHERE id = ?').get(projectId) as { signup_src: string | null }
  ).signup_src;
}

describe('POST /v1/signup — src attribution', () => {
  it('stores a valid site-relative src', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app, db } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.1.1',
      payload: { src: '/docs/quickstart' },
    });
    expect(res.statusCode).toBe(201);
    expect(storedSrc(db, res.json().project_id)).toBe('/docs/quickstart');
  });

  it('stores null and still succeeds when src is missing', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app, db } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.1.2',
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    expect(storedSrc(db, res.json().project_id)).toBeNull();
  });

  it.each([
    ['not a site-relative path', 'docs/quickstart'],
    ['a scheme-qualified URL', 'https://evil.example/'],
    ['path traversal', '/../secrets'],
    ['query/fragment characters', '/docs/quickstart?x=1'],
    ['over 200 chars', `/${'a'.repeat(201)}`],
    ['a wildly oversized payload', `/${'a'.repeat(5000)}`],
  ])('stores null and still succeeds for an invalid src (%s)', async (_label, src) => {
    process.env.ALLOW_SIGNUP = '1';
    const { app, db } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.1.3',
      payload: { src },
    });
    expect(res.statusCode).toBe(201);
    expect(storedSrc(db, res.json().project_id)).toBeNull();
  });

  it('rejects only a payload whose src is absurdly large (basic size guard, not the signup itself)', async () => {
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      remoteAddress: '10.0.1.4',
      payload: { src: 'a'.repeat(10_001) },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /v1/signup — one network cannot use up everybody\'s share', () => {
  const signup = (app: Awaited<ReturnType<typeof setup>>['app'], ip: string) =>
    app.inject({ method: 'POST', url: '/v1/signup', headers: { 'fly-client-ip': ip }, payload: {} });

  it('stops one IPv6 network after five an hour, whatever part of its /48 it uses', async () => {
    // Counted per clock hour: same reason as above.
    vi.useFakeTimers({ toFake: ['Date'] });
    process.env.ALLOW_SIGNUP = '1';
    const { app } = await setup();
    const codes: number[] = [];
    for (let i = 1; i <= 7; i++) codes.push((await signup(app, `2001:db8:1:${i}::1`)).statusCode);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429, 429]);
    // The same network written out in full, and another one.
    expect((await signup(app, '2001:0db8:0001:0002:0:0:0:9')).statusCode).toBe(429);
    expect((await signup(app, '2001:db8:2::1')).statusCode).toBe(201);
    expect((await signup(app, '203.0.113.7')).statusCode).toBe(201);
  });
});

describe('POST /v1/signup — the outside site', () => {
  it.each([
    ['via-chatgpt', 'via-chatgpt'],
    ['https://intranet.acme.example/jane', null],
    ['via-jan-novak', null],
    ['jan-novak-8231', null],
    ['', null],
    [undefined, null],
  ])('stores a plain name only (%s)', async (ref, expected) => {
    process.env.ALLOW_SIGNUP = '1';
    const { db, app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/v1/signup', payload: { ref } });
    expect(res.statusCode).toBe(201);
    const row = db.prepare('SELECT signup_ref FROM projects WHERE id = ?').get(res.json().project_id);
    expect(row).toEqual({ signup_ref: expected });
  });
});

it('the operator reads how many sign-ups each site brought', async () => {
  process.env.ALLOW_SIGNUP = '1';
  const { app } = await setup();
  const operator = (await app.inject({ method: 'POST', url: '/v1/signup' })).json();
  await app.inject({ method: 'POST', url: '/v1/signup', payload: { ref: 'via-google' } });
  process.env.OPERATOR_PROJECT_ID = operator.project_id;
  try {
    const res = await app.inject({ url: '/v1/admin/stats', headers: { authorization: `Bearer ${operator.key}` } });
    expect(res.json().by_ref.counts).toEqual([{ ref: 'via-google', count: 1 }]);
  } finally {
    delete process.env.OPERATOR_PROJECT_ID;
  }
});
