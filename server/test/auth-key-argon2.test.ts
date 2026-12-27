/**
 * auth-key-argon2.test.ts
 *
 * A key stored as an argon2 hash (made before keys were stored as digests) pays for argon2 once,
 * turns into a digest, and wrong guesses at one that has not been used yet are limited.
 *
 * Run: cd server && npm test -- auth-key-argon2
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import argon2 from 'argon2';
import { createDb, nowSec } from '../src/db.js';
import { createApp } from '../src/index.js';
import { bootstrapAdminKey, hashApiKey, TooManyWrongKeysError, verifyApiKey } from '../src/auth.js';

async function setup() {
  const db = createDb(':memory:');
  const { key } = (await bootstrapAdminKey(db))!;
  db.prepare('UPDATE api_keys SET key_hash = ?').run(await argon2.hash(key));
  return { db, key, verifySpy: vi.spyOn(argon2, 'verify') };
}

const storedHash = (db: ReturnType<typeof createDb>) =>
  (db.prepare('SELECT key_hash FROM api_keys').get() as { key_hash: string }).key_hash;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('verifyApiKey — key stored as an argon2 hash', () => {
  it('turns into a digest on its first use and never pays for argon2 again', async () => {
    const { db, key, verifySpy } = await setup();
    const first = await verifyApiKey(db, key);
    expect(first?.scopes).toEqual(['admin']);
    expect(storedHash(db)).toBe(hashApiKey(key));
    expect((await verifyApiKey(db, key))?.id).toBe(first!.id);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('shares one argon2 verification between concurrent requests', async () => {
    const { db, key, verifySpy } = await setup();
    const records = await Promise.all(Array.from({ length: 4 }, () => verifyApiKey(db, key)));
    expect(records.every(r => r !== null)).toBe(true);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('leaves the stored hash alone after a wrong key', async () => {
    const { db, key } = await setup();
    const before = storedHash(db);
    expect(await verifyApiKey(db, key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(storedHash(db)).toBe(before);
  });

  it('refuses a key revoked while argon2 was running', async () => {
    const { db, key } = await setup();
    const pending = verifyApiKey(db, key);
    db.prepare('UPDATE api_keys SET revoked_at = ?').run(nowSec());
    expect(await pending).toBeNull();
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

  it('a used key is not refused, however many wrong keys its network sends', async () => {
    const { db, key } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const network = '203.0.113.78';
    await verifyApiKey(db, key, network);
    for (let i = 0; i < 40; i++) expect(await verifyApiKey(db, guess(key, i), network)).toBeNull();
    expect(await verifyApiKey(db, key, network)).not.toBeNull();
  });

  it('guesses at other keys do not refuse a neighbour\'s key; past the network\'s total each prefix gets one guess', async () => {
    const { db, key } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const network = '203.0.113.80';
    const others: string[] = [];
    for (let i = 0; i < 4; i++) {
      const other = `im_other${i}`.padEnd(46, 'k');
      others.push(other);
      db.prepare('INSERT INTO api_keys (id, project_id, key_hash, key_prefix, name, scopes, created_at) SELECT ?, project_id, ?, ?, ?, ?, ? FROM api_keys LIMIT 1')
        .run(`key_other${i}`, await argon2.hash(other), other.slice(0, 16), 'other', '["read"]', nowSec());
    }
    const outcomes: unknown[] = [];
    for (const other of others) {
      for (let i = 0; i < 10; i++) outcomes.push(await verifyApiKey(db, guess(other, i), network).catch((err: unknown) => err));
    }
    // 3 prefixes x 10, then one guess at the fourth.
    expect(outcomes.filter(o => o === null)).toHaveLength(31);
    expect(outcomes.filter(o => o instanceof TooManyWrongKeysError)).toHaveLength(9);
    expect(await verifyApiKey(db, key, network)).not.toBeNull();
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
});
