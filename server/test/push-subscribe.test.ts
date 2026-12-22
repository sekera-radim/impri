import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db.js';
import { createApp } from '../src/index.js';
import { bootstrapAdminKey, createProjectWithAdminKey } from '../src/auth.js';

beforeEach(() => {
  vi.stubEnv('VAPID_PUBLIC_KEY', 'test-public');
  vi.stubEnv('VAPID_PRIVATE_KEY', 'test-private');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('POST /v1/push/subscribe', () => {
  it('moves a subscription to another project only with the browser\'s own keys', async () => {
    const db = createDb(':memory:');
    const mine = (await bootstrapAdminKey(db))!;
    const theirs = await createProjectWithAdminKey(db, 'Other', null);
    const app = await createApp(db);
    await app.ready();
    const subscribe = (key: string, p256dh: string) => app.inject({
      method: 'POST', url: '/v1/push/subscribe', headers: { authorization: `Bearer ${key}` },
      payload: { endpoint: 'https://push.example.com/abc', keys: { p256dh, auth: 'a' } },
    });
    const owner = () => (db.prepare('SELECT project_id FROM push_subscriptions').get() as { project_id: string }).project_id;

    expect((await subscribe(mine.key, 'browser')).statusCode).toBe(201);
    expect((await subscribe(theirs.key, 'made-up')).statusCode).toBe(409);
    expect(owner()).toBe(mine.projectId);
    // The browser renewed its keys, then its user switched projects.
    expect((await subscribe(mine.key, 'renewed')).statusCode).toBe(201);
    expect((await subscribe(theirs.key, 'renewed')).statusCode).toBe(201);
    expect(owner()).toBe(theirs.projectId);
    await app.close();
  });
});
