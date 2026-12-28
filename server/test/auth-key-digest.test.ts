/**
 * auth-key-digest.test.ts
 *
 * An API key stored as a SHA-256 digest authenticates without argon2.
 *
 * Run: cd server && npm test -- auth-key-digest
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import argon2 from 'argon2';
import { createDb, nowSec } from '../src/db.js';
import { bootstrapAdminKey, hashApiKey, verifyApiKey } from '../src/auth.js';

async function setup() {
  const db = createDb(':memory:');
  const { key } = (await bootstrapAdminKey(db))!;
  db.prepare('UPDATE api_keys SET key_hash = ?').run(hashApiKey(key));
  return { db, key, verifySpy: vi.spyOn(argon2, 'verify') };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('verifyApiKey — key stored as a digest', () => {
  it('accepts the right key and refuses a wrong one with the same prefix, without argon2', async () => {
    const { db, key, verifySpy } = await setup();
    const wrong = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A');

    expect((await verifyApiKey(db, key))?.scopes).toEqual(['admin']);
    expect(await verifyApiKey(db, wrong)).toBeNull();
    expect(await verifyApiKey(db, key.slice(0, 16))).toBeNull();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('refuses the stored digest itself as a key', async () => {
    const { db, key } = await setup();
    expect(await verifyApiKey(db, hashApiKey(key))).toBeNull();
    expect(await verifyApiKey(db, key.slice(0, 16) + hashApiKey(key))).toBeNull();
  });

  it('refuses a revoked key', async () => {
    const { db, key } = await setup();
    await verifyApiKey(db, key);
    db.prepare('UPDATE api_keys SET revoked_at = ?').run(nowSec());
    expect(await verifyApiKey(db, key)).toBeNull();
  });
});
