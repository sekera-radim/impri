import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { nowSec } from '../db.js';
import { createProjectWithAdminKey, checkRateLimit, sanitizeSignupRef, sanitizeSignupSrc } from '../auth.js';
import { clientIp, networkOf } from '../client-network.js';

const SignupBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  // Deliberately permissive: an invalid or oversized src must become null,
  // never a 400 that blocks the sign-up (see sanitizeSignupSrc() below,
  // which does the real validation — site-relative path, safe charset, max
  // 200 chars). The 10k cap here is only a basic payload-size guard against
  // an absurd body, not the spec'd limit.
  src: z.string().max(10_000).optional(),
  ref: z.string().max(10_000).optional(), // the same: see sanitizeSignupRef()
});

const SIGNUPS_PER_NETWORK_PER_HOUR = 5;
const recentSignups = new Map<string, { hour: number; count: number }>();

/** Counted in memory: one instance serves the API, and a restart only gives a network its share again. */
function hourlyShare(ip: string): boolean {
  const hour = Math.floor(nowSec() / 3600);
  for (const [network, seen] of recentSignups) if (seen.hour !== hour) recentSignups.delete(network);
  const network = networkOf(ip);
  const count = (recentSignups.get(network)?.count ?? 0) + 1;
  recentSignups.set(network, { hour, count });
  return count <= SIGNUPS_PER_NETWORK_PER_HOUR;
}

/** For tests: they all sign up from one address. */
export function resetSignupShares(): void {
  recentSignups.clear();
}

// Public self-serve signup: creates a project + admin key and returns it once.
// Off by default so self-hosted single-tenant instances aren't open to the
// public; the hosted cloud sets ALLOW_SIGNUP=1.
export function registerSignupRoutes(app: FastifyInstance, db: Db): void {
  app.post('/v1/signup', async (request, reply) => {
    if (process.env.ALLOW_SIGNUP !== '1') {
      return reply.status(404).send({ error: 'Not Found', message: 'Signup is not enabled on this instance.' });
    }

    // Unauthenticated + creates resources — rate-limit by REAL client IP.
    const ip = clientIp(request);
    const allowed = await checkRateLimit(db, `ip:${ip}`, 'signup', 3);
    if (!allowed) {
      return reply.status(429).send({ error: 'Too Many Requests', message: 'Please wait a minute and try again.' });
    }

    // Global cap: per-IP alone can't stop a botnet / proxy pool. Cap total
    // signups/hour so abuse can't exhaust CPU (argon2) or bloat the DB.
    const recent = (db.prepare(
      'SELECT COUNT(*) AS c FROM projects WHERE created_at > ?',
    ).get(nowSec() - 3600) as { c: number }).c;
    if (recent >= 50) {
      return reply.status(503).send({ error: 'Service Unavailable', message: 'Signups are temporarily rate-limited. Please try again shortly.' });
    }

    const parsed = SignupBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Bad Request', issues: parsed.error.issues });
    }

    // Last, so a refused or invalid attempt takes nothing from the share. Without it one client fills
    // the global cap above and closes sign-up for everybody.
    if (!hourlyShare(ip)) {
      return reply.status(429).send({ error: 'Too Many Requests', message: 'Too many sign-ups from your network. Please try again in an hour.' });
    }

    const projectName = parsed.data.name?.trim() || 'My Project';
    const signupSrc = sanitizeSignupSrc(parsed.data.src);
    const signupRef = sanitizeSignupRef(parsed.data.ref);
    const result = await createProjectWithAdminKey(db, projectName, signupSrc, signupRef);
    // No e-mail anywhere in this flow (self-serve signup is key-only) — safe
    // to log signupSrc here; never add an e-mail/identity field to this line.
    request.log.info({ projectId: result.projectId, signupSrc, signupRef }, 'signup: created project');

    reply.status(201);
    return {
      key: result.key,
      project_id: result.projectId,
      recovery_code: result.recoveryCode,
      note: 'Store this key and recovery code securely — they will not be shown again.',
    };
  });
}
