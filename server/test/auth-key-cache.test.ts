/**
 * auth-key-cache.test.ts
 *
 * verifyApiKey() must not pay argon2.verify on every request (it starved the
 * production vCPU), and skipping it must never keep a revoked or replaced key
 * alive.
 *
 * Run: cd server && npm test -- auth-key-cache
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import argon2 from 'argon2';
import { createDb, nowSec } from '../src/db.js';
import { createApp } from '../src/index.js';
import { bootstrapAdminKey, TooManyWrongKeysError, verifyApiKey } from '../src/auth.js';

// Every test bootstraps its own random key, so the module-level cache never
// carries an entry from one test into another.
async function setup() {
  const db = createDb(':memory:');
  const bootstrap = await bootstrapAdminKey(db);
  const verifySpy = vi.spyOn(argon2, 'verify');
  return { db, key: bootstrap!.key, verifySpy };
}

// These tests run the real argon2, up to twenty times each: on a busy machine that takes
// longer than the default 10 s without anything being wrong.
vi.setConfig({ testTimeout: 60_000 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('verifyApiKey — verified-key cache', () => {
  it('runs argon2 once for repeated requests with the same key', async () => {
    const { db, key, verifySpy } = await setup();

    const first = await verifyApiKey(db, key);
    const second = await verifyApiKey(db, key);
    const third = await verifyApiKey(db, key);

    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('shares one argon2 verification between concurrent cold requests', async () => {
    const { db, key, verifySpy } = await setup();

    const records = await Promise.all([
      verifyApiKey(db, key),
      verifyApiKey(db, key),
      verifyApiKey(db, key),
      verifyApiKey(db, key),
    ]);

    expect(records.every(r => r !== null && r.id === records[0]!.id)).toBe(true);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a cached key on the first request after it is revoked', async () => {
    const { db, key, verifySpy } = await setup();
    const record = await verifyApiKey(db, key);

    db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(nowSec(), record!.id);

    expect(await verifyApiKey(db, key)).toBeNull();
    // Revoked rows are filtered out before argon2, so no second verification.
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('does not let a wrong key ride on a cached key with the same prefix', async () => {
    const { db, key, verifySpy } = await setup();
    await verifyApiKey(db, key);

    const lastChar = key.at(-1) === 'A' ? 'B' : 'A';
    const wrongKey = key.slice(0, -1) + lastChar;

    expect(await verifyApiKey(db, wrongKey)).toBeNull();
    expect(verifySpy).toHaveBeenCalledTimes(2);
    // A failed attempt must not be cached as a success either.
    expect(await verifyApiKey(db, wrongKey)).toBeNull();
    expect(verifySpy).toHaveBeenCalledTimes(3);
  });

  it('drops the cached entry when the stored hash is replaced', async () => {
    const { db, key, verifySpy } = await setup();
    const record = await verifyApiKey(db, key);

    const otherHash = await argon2.hash('im_some-other-key-material-entirely');
    db.prepare('UPDATE api_keys SET key_hash = ? WHERE id = ?').run(otherHash, record!.id);

    expect(await verifyApiKey(db, key)).toBeNull();
    // The old entry was discarded, so the key went through argon2 again.
    expect(verifySpy).toHaveBeenCalledTimes(2);
  });

  it('re-verifies with argon2 once the cache entry expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { db, key, verifySpy } = await setup();

    await verifyApiKey(db, key);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    await verifyApiKey(db, key);
    expect(verifySpy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await verifyApiKey(db, key)).not.toBeNull();
    expect(verifySpy).toHaveBeenCalledTimes(2);
  });
});

describe('verifyApiKey — guessing at a known prefix', () => {
  const guess = (key: string, i: number) => key.slice(0, 16) + `guess${i}`.padEnd(key.length - 16, 'x');

  it('stops paying for argon2 after ten wrong keys, even when they arrive at once', async () => {
    const { db, key, verifySpy } = await setup();
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => verifyApiKey(db, guess(key, i), '203.0.113.9').catch((err: unknown) => err)));
    expect(results.filter(r => r === null)).toHaveLength(10);
    expect(results.filter(r => r instanceof TooManyWrongKeysError)).toHaveLength(15);
    expect(verifySpy).toHaveBeenCalledTimes(10);
  });

  it('never locks the owner out, even right after a restart', async () => {
    // The limit counts per clock minute, so the clock must not move between the guesses.
    vi.useFakeTimers({ toFake: ['Date'] });
    const { db, key } = await setup();
    for (let i = 0; i < 15; i++) await verifyApiKey(db, guess(key, i), '203.0.113.9').catch(() => null);
    // From the guesser's own network it is told to wait, not that the key is invalid.
    await expect(verifyApiKey(db, key, '203.0.113.9')).rejects.toBeInstanceOf(TooManyWrongKeysError);
    expect(await verifyApiKey(db, key, '198.51.100.4')).not.toBeNull();
  });

  it('answers 429 over HTTP on the hosted service, and does not limit behind a proxy of one\'s own', async () => {
    vi.stubEnv('FLY_APP_NAME', 'test');
    vi.useFakeTimers({ toFake: ['Date'] });
    const { db, key } = await setup();
    const app = await createApp(db);
    await app.ready();
    const call = (raw: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url: '/v1/actions', headers: { authorization: `Bearer ${raw}`, ...headers } });
    const fly = { 'fly-client-ip': '203.0.113.9' };
    const guesses = async (n: number) =>
      (await Promise.all(Array.from({ length: n }, (_, i) => call(guess(key, i), fly)))).map(res => res.statusCode);
    expect(await guesses(10)).toEqual(Array(10).fill(401));
    const limited = await call(key, fly);
    expect([limited.statusCode, limited.headers['retry-after']]).toEqual([429, '60']);
    // Elsewhere anybody can send that header, so it counts for nothing.
    vi.unstubAllEnvs();
    expect(await guesses(11)).toEqual(Array(11).fill(401));
    expect((await call(key)).statusCode).toBe(200);
    await app.close();
  });

  it('gives a replaced key no way past the limit', async () => {
    const { db, key } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const network = '203.0.113.78';
    const record = await verifyApiKey(db, key, network);
    vi.setSystemTime(Date.now() + 6 * 60_000);
    db.prepare('UPDATE api_keys SET key_hash = ? WHERE id = ?').run(await argon2.hash('im_something-else'), record!.id);
    for (let i = 0; i < 10; i++) await verifyApiKey(db, guess(key, i), network);
    await expect(verifyApiKey(db, key, network)).rejects.toBeInstanceOf(TooManyWrongKeysError);
  });

  it('limits new keys per project, whichever admin key asks', async () => {
    const { db, key } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const app = await createApp(db);
    await app.ready();
    const create = (raw: string) => app.inject({
      method: 'POST', url: '/v1/keys', headers: { authorization: `Bearer ${raw}` }, payload: { name: 'k', scopes: ['admin'] },
    });
    const second = (await create(key)).json().key as string;
    for (let i = 0; i < 9; i++) expect((await create(i % 2 ? key : second)).statusCode).toBe(201);
    const limited = await create(second);
    expect([limited.statusCode, limited.headers['retry-after']]).toEqual([429, '60']);
    await app.close();
  });

  it('does not count right keys', async () => {
    const { db, key } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 12; i++) {
      expect(await verifyApiKey(db, key)).not.toBeNull();
      vi.setSystemTime(Date.now() + 6 * 60_000);
    }
  });
});
