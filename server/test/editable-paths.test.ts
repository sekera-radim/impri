/**
 * An `editable` path is chosen by whoever creates the action, and an approve walks it into the
 * payload. It must only ever reach the payload's own fields.
 *
 * Run: cd server && npm test -- editable-paths
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/db.js';
import { bootstrapAdminKey, createProjectWithAdminKey } from '../src/auth.js';
import { createApp } from '../src/index.js';

process.env.DISABLE_WATCHER_SCHEDULER = '1';

const auth = (k: string) => ({ Authorization: `Bearer ${k}` });

async function setup() {
  const db = createDb(':memory:');
  const bootstrap = await bootstrapAdminKey(db);
  const other = await createProjectWithAdminKey(db, 'Other project');
  const app = await createApp(db);
  await app.ready();
  let cards = 0; // the same title twice would return the first card
  const create = (editable: string[], payload: unknown = { a: 1 }) => app.inject({
    method: 'POST', url: '/v1/actions', headers: auth(other.key),
    payload: { kind: 'test', title: `card ${++cards}`, preview: { format: 'plain', body: 'b' }, payload, editable },
  });
  const approve = (id: string, edited: Record<string, unknown>) => app.inject({
    method: 'POST', url: `/v1/actions/${id}/decision`, headers: auth(other.key), payload: { decision: 'approve', edited },
  });
  return { db, app, create, approve, ownerProject: bootstrap!.projectId, otherKey: other.key };
}

const leaked = () => Object.keys(Object.prototype);

describe('editable payload paths', () => {
  afterEach(() => {
    for (const k of leaked()) delete (Object.prototype as Record<string, unknown>)[k];
  });

  it('refuses a path through __proto__ when the action is created', async () => {
    const { create } = await setup();
    for (const path of ['payload.__proto__.x', 'payload.a.__proto__.x', 'payload.__proto__']) {
      expect([path, (await create([path])).statusCode]).toEqual([path, 400]);
    }
  });

  it('never leaves the payload for a card stored before the check, and grants no access', async () => {
    const { db, app, create, approve, ownerProject } = await setup();
    const fields = ['payload.__proto__.apiKey', 'payload.constructor.prototype.apiKey'];
    for (const field of fields) {
      const { id } = (await create([])).json();
      db.prepare('UPDATE actions SET editable = ? WHERE id = ?').run(JSON.stringify([field]), id);
      const res = await approve(id, { [field]: { keyId: 'k', projectId: ownerProject, scopes: ['admin'] } });
      const anonymous = await app.inject({ method: 'GET', url: '/v1/project' });
      expect([field, leaked(), anonymous.statusCode]).toEqual([field, [], 403]);
      expect([field, res.statusCode]).toEqual([field, field.includes('__proto__') ? 422 : 200]);
    }
  });

  it('a request without a key has no identity even if a prototype is polluted elsewhere', async () => {
    const { app, ownerProject } = await setup();
    (Object.prototype as Record<string, unknown>).apiKey = { keyId: 'k', projectId: ownerProject, scopes: ['admin'] };
    const res = await app.inject({ method: 'GET', url: '/v1/project' });
    delete (Object.prototype as Record<string, unknown>).apiKey;
    expect(res.statusCode).toBe(403);
  });

  it('still edits nested fields, list items and fields that do not exist yet', async () => {
    const { app, create, approve, otherKey } = await setup();
    const fields = ['payload.amount', 'payload.to.name', 'payload.items.0.qty', 'payload.new.deep'];
    const { id } = (await create(fields, { amount: 1, to: { name: 'A' }, items: [{ qty: 1 }] })).json();
    const res = await approve(id, { 'payload.amount': 2, 'payload.to.name': 'B', 'payload.items.0.qty': 3, 'payload.new.deep': true });
    expect(res.statusCode).toBe(200);
    const read = await app.inject({ method: 'GET', url: `/v1/actions/${id}`, headers: auth(otherKey) });
    expect(read.json().payload).toEqual({ amount: 2, to: { name: 'B' }, items: [{ qty: 3 }], new: { deep: true } });
  });

  it('refuses a path that does not fit the payload, and leaves the card pending', async () => {
    const { app, create, approve, otherKey } = await setup();
    const list = { items: [1, 2] };
    for (const [payload, field, value] of [
      [list, 'payload.items.length', 100_000_000], [list, 'payload.items.99999999', 1], [list, 'payload.items.name', 'x'],
      ['text', 'payload.a', 1], [5, 'payload.a', 1],
    ] as const) {
      const { id } = (await create([field], payload)).json();
      const res = await approve(id, { [field]: value });
      expect([field, res.statusCode, res.json().message]).toEqual([field, 422, `"${field}" does not address a field of this payload`]);
      const read = await app.inject({ method: 'GET', url: `/v1/actions/${id}`, headers: auth(otherKey) });
      expect([field, read.json().status, read.json().payload]).toEqual([field, 'pending', payload]);
    }
    const { id } = (await create(['payload.items.2'], list)).json();
    expect((await approve(id, { 'payload.items.2': 3 })).statusCode).toBe(200);
  });
});
