import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db.js';
import { bootstrapAdminKey } from '../src/auth.js';
import { createApp } from '../src/index.js';
import { buildSlackApprovalSig, buildTelegramApprovalSig, deriveWebhookSecret } from '../src/notify.js';
import { fetchGuarded, isPrivateIp } from '../src/net-guard.js';

// An approval is worth something only when it came from a person and covers what that person saw.

process.env.DISABLE_WATCHER_SCHEDULER = '1';

let db: ReturnType<typeof createDb>;
let app: Awaited<ReturnType<typeof createApp>>;
let headers: Record<string, string>;
let projectId: string;

beforeEach(async () => {
  db = createDb(':memory:');
  const boot = await bootstrapAdminKey(db);
  projectId = boot!.projectId;
  headers = { Authorization: `Bearer ${boot!.key}` };
  app = await createApp(db);
  await app.ready();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

const base = { kind: 'refund', title: 'Refund order 7', preview: { format: 'plain', body: 'Refund order 7' } };
const post = (payload: object) => app.inject({ method: 'POST', url: '/v1/actions', headers, payload });
const status = (id: string) => (db.prepare('SELECT status FROM actions WHERE id = ?').get(id) as { status: string }).status;

function channel(type: 'slack' | 'telegram', config: object): string {
  const id = `ch_${type}_1`;
  db.prepare(`INSERT INTO notification_channels (id, project_id, name, type, enabled, config, digest_window_sec, created_at, updated_at)
    VALUES (?, ?, 'x', ?, 1, ?, 60, 0, 0)`).run(id, projectId, type, JSON.stringify(config));
  return id;
}

describe('a channel without a secret', () => {
  it.each([
    ['shared app', { shared_app: true, button_secret: 'b'.repeat(32) }],
    ['no secret', {}],
    ['empty secret', { signing_secret: '' }],
  ])('decides nothing on the Slack endpoint: %s', async (_name, extra) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}')));
    const { id: actionId } = (await post(base)).json() as { id: string };
    const id = channel('slack', { approval_mode: true, allowed_approver_slack_user_ids: ['U1'], ...extra });
    for (const guess of ['undefined', 'null']) {
      const body = `payload=${encodeURIComponent(JSON.stringify({ type: 'block_actions', user: { id: 'U1' }, actions: [{ value: `a:${actionId}:${buildSlackApprovalSig(guess, 'a', actionId)}` }] }))}`;
      const ts = String(Math.floor(Date.now() / 1000));
      const res = await app.inject({
        method: 'POST', url: `/v1/integrations/slack/interactions/${id}`, payload: body,
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': `v0=${createHmac('sha256', guess).update(`v0:${ts}:${body}`).digest('hex')}` },
      });
      expect(res.statusCode).toBe(404);
    }
    expect(status(actionId)).toBe('pending');
  });

  it.each([[undefined, ''], ['', ''], [undefined, 'undefined']])('decides nothing on the Telegram endpoint: %s / %s', async (stored, guess) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}')));
    const { id: actionId } = (await post(base)).json() as { id: string };
    const id = channel('telegram', { bot_token: '1:x', approval_mode: true, allowed_approver_user_ids: [1], ...(stored === undefined ? {} : { hmac_secret: stored }) });
    const res = await app.inject({
      method: 'POST', url: `/v1/integrations/telegram/webhook/${id}`, headers: { 'x-telegram-bot-api-secret-token': deriveWebhookSecret(guess) },
      payload: { callback_query: { id: 'q', from: { id: 1 }, data: `a:${actionId}:${buildTelegramApprovalSig(guess, 'a', actionId)}` } },
    });
    expect(res.statusCode).toBe(403);
    expect(status(actionId)).toBe('pending');
  });

  it('gets one when approval mode is switched on later, and keeps it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}')));
    const created = await app.inject({ method: 'POST', url: '/v1/notification-channels', headers, payload: { name: 't', type: 'telegram', config: { bot_token: '1:x', chat_id: '1' } } });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    const secret = () => (JSON.parse((db.prepare('SELECT config FROM notification_channels WHERE id = ?').get(id) as { config: string }).config) as { hmac_secret?: string }).hmac_secret;
    const patch = (config: object) => app.inject({ method: 'PATCH', url: `/v1/notification-channels/${id}`, headers, payload: { config } });
    expect((await patch({ approval_mode: true, allowed_approver_user_ids: [1] })).statusCode).toBe(200);
    const first = secret();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await patch({ chat_id: '2' })).statusCode).toBe(200);
    expect(secret()).toBe(first);
  });
});

describe('a channel left without a secret by an older version', () => {
  it('gets one when the server starts, and a good one is left alone', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const dir = mkdtempSync('/tmp/impri-test-');
    try {
      const first = createDb(`${dir}/x.db`);
      const add = (id: string, type: string, config: object) => first.prepare(`INSERT INTO notification_channels (id, project_id, name, type, enabled, config, digest_window_sec, created_at, updated_at) VALUES (?, 'p', 'x', ?, 1, ?, 60, 0, 0)`).run(id, type, JSON.stringify(config));
      first.pragma('foreign_keys = OFF');
      add('a', 'telegram', { approval_mode: true, chat_id: '1' });
      add('b', 'discord', { approval_mode: true, hmac_secret: 'g'.repeat(32) });
      add('c', 'telegram', { approval_mode: false });
      first.close();
      const again = createDb(`${dir}/x.db`);
      const config = (id: string) => JSON.parse((again.prepare('SELECT config FROM notification_channels WHERE id = ?').get(id) as { config: string }).config) as Record<string, unknown>;
      expect(config('a')).toMatchObject({ approval_mode: true, chat_id: '1', hmac_secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(config('b').hmac_secret).toBe('g'.repeat(32));
      expect(config('c')).toEqual({ approval_mode: false });
      again.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('an approval covers one request', () => {
  it('the same key with the same request gets its decision back, whatever the order of the keys', async () => {
    const first = (await post({ ...base, idempotency_key: 'k', payload: { a: 1, b: { c: 2, d: 3 } } })).json() as { id: string };
    const again = await post({ ...base, idempotency_key: 'k', payload: { b: { d: 3, c: 2 }, a: 1 }, expires_in: 7200 });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.id);
    expect(again.json()).not.toHaveProperty('request_changed');
  });

  it.each([
    ['payload', { payload: { amount: 9999 } }], ['no payload', { payload: undefined }], ['target', { target_url: 'https://example.com/other' }],
    ['title', { title: 'Refund order 8' }], ['preview', { preview: { format: 'plain', body: 'other' } }],
  ])('the same key with another %s gets the stored request back and is told it changed', async (_name, change) => {
    const request = { ...base, idempotency_key: 'k', payload: { amount: 10 } };
    const { id } = (await post(request)).json() as { id: string };
    expect((await app.inject({ method: 'POST', url: `/v1/actions/${id}/decision`, headers, payload: { decision: 'approve' } })).statusCode).toBe(200);
    const res = await post({ ...request, ...change });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, request_changed: true, title: request.title, payload: request.payload });
  });

  it('an action made before requests were remembered still answers its key', async () => {
    const { id } = (await post({ ...base, idempotency_key: 'k', payload: { amount: 10 } })).json() as { id: string };
    db.prepare('UPDATE actions SET request_hash = NULL WHERE id = ?').run(id);
    expect((await post({ ...base, idempotency_key: 'k', payload: { amount: 11 } })).json().id).toBe(id);
  });

  it('an empty key is refused, and text moved between title and preview is another request', async () => {
    expect((await post({ ...base, idempotency_key: '' })).statusCode).toBe(400);
    const a = (await post({ ...base, title: 'A', preview: { format: 'plain', body: 'B|C' } })).json() as { id: string };
    expect((await post({ ...base, title: 'A|B', preview: { format: 'plain', body: 'C' } })).json().id).not.toBe(a.id);
  });

  it('without a key, a card that only looks the same is a card of its own', async () => {
    const first = (await post({ ...base, payload: { amount: 10 } })).json() as { id: string };
    expect((await post({ ...base, payload: { amount: 10 } })).json().id).toBe(first.id);
    expect((await post({ ...base, payload: { amount: 9999 } })).json().id).not.toBe(first.id);
    expect((await post({ ...base, payload: { amount: 10 }, target_url: 'https://example.com/x' })).json().id).not.toBe(first.id);
  });
});

describe('outbound requests', () => {
  it('know a private IPv4 address in every IPv6 spelling', () => {
    for (const ip of ['::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', 'febf::1', 'ff02::1', '198.18.0.1', '192.0.0.8', '224.0.0.1', '255.255.255.255']) {
      expect([ip, isPrivateIp(ip)]).toEqual([ip, true]);
    }
    for (const ip of ['::ffff:808:808', '64:ff9b::808:808', '198.20.0.1', '192.0.2.1', '223.255.255.1']) expect([ip, isPrivateIp(ip)]).toEqual([ip, false]);
  });

  const redirectTo = (location: string, status = 302) => vi.fn(async (url: string) => (url === 'https://example.com/a' ? new Response(null, { status, headers: { location } }) : new Response('inside')));

  it.each(['http://127.0.0.1/x', 'http://[::ffff:169.254.169.254]/latest', 'file:///etc/passwd'])('never follow a redirect to %s', async location => {
    const fetchMock = redirectTo(location);
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchGuarded('https://example.com/a')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('follow a public redirect for a read, give up on a loop, and never re-send a signed POST', async () => {
    const ok = redirectTo('/b');
    vi.stubGlobal('fetch', ok);
    expect(await (await fetchGuarded('https://example.com/a')).text()).toBe('inside');
    expect(ok.mock.calls.map(c => c[0])).toEqual(['https://example.com/a', 'https://example.com/b']);
    ok.mockClear();
    expect((await fetchGuarded('https://example.com/a', { method: 'POST', body: 'x' })).status).toBe(302);
    expect(ok).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', redirectTo('https://example.com/a'));
    await expect(fetchGuarded('https://example.com/a')).rejects.toThrow('Too many redirects');
  });

  it('are not followed for a POST where private targets are allowed either', async () => {
    vi.stubEnv('IMPRI_ALLOW_PRIVATE_TARGETS', '1');
    const fetchMock = redirectTo('https://example.com/b', 307);
    vi.stubGlobal('fetch', fetchMock);
    expect((await fetchGuarded('https://example.com/a', { method: 'POST', body: 'x' })).status).toBe(307);
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/a', expect.objectContaining({ redirect: 'manual' }));
    vi.unstubAllEnvs();
  });

  it('for push go to public addresses only', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/push/subscribe', headers, payload: { endpoint: 'https://[::ffff:127.0.0.1]/x', keys: { p256dh: 'a', auth: 'b' } } });
    expect(res.statusCode).toBe(400);
  });

  it('do not follow on their own: the real fetch hands the redirect back', async () => {
    let hits = 0;
    const server: Server = createServer((req, res) => { hits++; if (req.url === '/a') { res.writeHead(302, { location: '/b' }); res.end(); } else res.end('b'); });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    expect((await fetch(`http://127.0.0.1:${port}/a`, { redirect: 'manual' })).headers.get('location')).toBe('/b');
    expect(hits).toBe(1);
    server.close();
  });
});
