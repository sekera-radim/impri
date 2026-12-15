/**
 * appsumo.test.ts — the pure AppSumo licensing logic (src/appsumo.ts):
 * webhook signature, replay window, tier mapping, event ordering and the
 * single-license state transition. Route behaviour is in appsumo-routes.test.ts.
 *
 * No fixed key or signature literals: values are generated per run, so the
 * pre-push secret scan has nothing to flag and nothing here is reusable.
 */
import { describe, it, expect } from 'vitest';
import { createHmac, randomBytes } from 'node:crypto';
import {
  verifyWebhookSignature,
  isWithinReplayWindow,
  REPLAY_WINDOW_MS,
  mapAppSumoTier,
  appSumoTierOf,
  rankForEvent,
  isOrderedForApplication,
  applySingleLicenseEvent,
  projectTierForLicense,
  hashClaimToken,
  mintClaimToken,
} from '../src/appsumo.js';

const partnerKey = randomBytes(24).toString('hex');

// Built as one string (timestamp + body, no separator) — deliberately not the
// Buffer.concat the implementation uses, so the layout is checked independently.
function sign(ts: string, body: string, key = partnerKey): string {
  return createHmac('sha256', key).update(ts + body).digest('hex');
}

describe('verifyWebhookSignature', () => {
  const ts = String(Date.now());
  const body = JSON.stringify({ license_key: 'abc-123-def', event: 'purchase', created_at: 1 });

  it('accepts HMAC-SHA256(timestamp + raw body) keyed with the partner API key', () => {
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body), sign(ts, body))).toBe(true);
  });

  it('rejects a signature made with another key', () => {
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body), sign(ts, body, 'other'))).toBe(false);
  });

  it('rejects a signature over a separator-joined message', () => {
    const withDot = createHmac('sha256', partnerKey).update(`${ts}.${body}`).digest('hex');
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body), withDot)).toBe(false);
  });

  it('rejects a tampered body', () => {
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body + ' '), sign(ts, body))).toBe(false);
  });

  it('rejects malformed headers without throwing', () => {
    const good = sign(ts, body);
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body), good.slice(2))).toBe(false);
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body), good.toUpperCase())).toBe(false);
    expect(verifyWebhookSignature(partnerKey, 'abc', Buffer.from(body), good)).toBe(false);
    expect(verifyWebhookSignature(partnerKey, ts, Buffer.from(body), '')).toBe(false);
  });
});

describe('isWithinReplayWindow', () => {
  const now = 1_800_000_000_000;
  it('accepts timestamps within five minutes either side', () => {
    expect(isWithinReplayWindow(String(now), now)).toBe(true);
    expect(isWithinReplayWindow(String(now - REPLAY_WINDOW_MS), now)).toBe(true);
    expect(isWithinReplayWindow(String(now + REPLAY_WINDOW_MS), now)).toBe(true);
  });
  it('rejects the 10-minute-old timestamp AppSumo uses in its security check', () => {
    expect(isWithinReplayWindow(String(now - 10 * 60 * 1000), now)).toBe(false);
  });
  it('rejects non-numeric input', () => {
    expect(isWithinReplayWindow('', now)).toBe(false);
    expect(isWithinReplayWindow('12e5', now)).toBe(false);
    expect(isWithinReplayWindow('-1', now)).toBe(false);
  });
});

describe('tier mapping', () => {
  it('maps AppSumo tiers 1–3 to the lifetime plans and nothing else', () => {
    expect(mapAppSumoTier(1)).toBe('ltd_tier1');
    expect(mapAppSumoTier(2)).toBe('ltd_tier2');
    expect(mapAppSumoTier(3)).toBe('ltd_tier3');
    expect(mapAppSumoTier(0)).toBeNull();
    expect(mapAppSumoTier(4)).toBeNull();
    expect(mapAppSumoTier(-1)).toBeNull();
  });
  it('round-trips', () => {
    expect(appSumoTierOf('ltd_tier3')).toBe(3);
  });
});

describe('event ordering', () => {
  it('ranks purchase < activate/upgrade/downgrade/migrate < deactivate', () => {
    expect(rankForEvent('purchase')).toBe(0);
    expect(rankForEvent('activate')).toBe(1);
    expect(rankForEvent('upgrade')).toBe(1);
    expect(rankForEvent('deactivate')).toBe(2);
  });
  it('applies later events and same-time higher ranks, refuses older ones', () => {
    const last = { createdAt: 100, rank: 1 };
    expect(isOrderedForApplication({ createdAt: 101, rank: 0 }, last)).toBe(true);
    expect(isOrderedForApplication({ createdAt: 100, rank: 1 }, last)).toBe(true);
    expect(isOrderedForApplication({ createdAt: 100, rank: 2 }, last)).toBe(true);
    expect(isOrderedForApplication({ createdAt: 100, rank: 0 }, last)).toBe(false);
    expect(isOrderedForApplication({ createdAt: 99, rank: 2 }, last)).toBe(false);
    expect(isOrderedForApplication({ createdAt: 1, rank: 0 }, null)).toBe(true);
  });
});

describe('applySingleLicenseEvent', () => {
  it('purchase without a tier records an inactive license', () => {
    expect(applySingleLicenseEvent(null, { event: 'purchase' })).toEqual({ status: 'inactive', tier: null, unsupportedTier: false });
  });
  it('activate sets the tier', () => {
    expect(applySingleLicenseEvent({ tier: null }, { event: 'activate', tier: 2 })).toEqual({
      status: 'active',
      tier: 2,
      unsupportedTier: false,
    });
  });
  it('a tier we do not sell keeps the known tier and is flagged', () => {
    expect(applySingleLicenseEvent({ tier: 1 }, { event: 'activate', tier: 9 })).toEqual({
      status: 'active',
      tier: 1,
      unsupportedTier: true,
    });
  });
  it('deactivate keeps the tier for history', () => {
    expect(applySingleLicenseEvent({ tier: 3 }, { event: 'deactivate' })).toEqual({
      status: 'deactivated',
      tier: 3,
      unsupportedTier: false,
    });
  });
});

describe('projectTierForLicense', () => {
  it('only an active license with a known tier gives a lifetime plan', () => {
    expect(projectTierForLicense({ status: 'active', tier: 1 })).toBe('ltd_tier1');
    expect(projectTierForLicense({ status: 'inactive', tier: 1 })).toBe('free');
    expect(projectTierForLicense({ status: 'deactivated', tier: 1 })).toBe('free');
    expect(projectTierForLicense({ status: 'active', tier: null })).toBe('free');
    expect(projectTierForLicense({ status: 'active', tier: 7 })).toBe('free');
    expect(projectTierForLicense(null)).toBe('free');
  });
});

describe('claim tokens', () => {
  it('stores only a hash that matches the token', () => {
    const { token, hash } = mintClaimToken();
    expect(hash).toBe(hashClaimToken(token));
    expect(hash).not.toContain(token);
    expect(mintClaimToken().token).not.toBe(token);
  });
});
