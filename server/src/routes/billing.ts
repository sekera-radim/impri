import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type Stripe from 'stripe';
import type { Db } from '../db.js';
import { nowSec } from '../db.js';
import { hasScope } from '../auth.js';
import {
  billingActive, getStripe, webhookSecret,
  priceIdFor, priceToTier, getProjectBilling, getUsage,
  isLifetimeTier, LIFETIME_TIERS,
  type Tier,
} from '../billing.js';

const CheckoutBody = z.object({
  plan: z.enum(['indie', 'team']),
  period: z.enum(['monthly', 'yearly']).default('monthly'),
});

// True when a Stripe error means "this customer id doesn't exist in the current
// mode" — the classic case being a stripe_customer_id created in TEST mode that
// got stored, then the account switched to LIVE keys (or vice versa on a staging
// reset). Stripe reports this as an InvalidRequestError with code 'resource_missing'
// and param 'customer'; retrying with a freshly created customer recovers cleanly.
function isMissingCustomer(err: unknown): boolean {
  const e = err as { code?: string; param?: string } | undefined;
  return e?.code === 'resource_missing' && e?.param === 'customer';
}

// Any Stripe failure that isn't the recoverable "stale customer" case: log the
// full error (with project context) server-side for debugging, but never leak
// Stripe's message, error codes or ids to the client.
function sendBillingUnavailable(
  request: { log: { error: (obj: unknown, msg: string) => void } },
  reply: { status: (code: number) => { send: (body: unknown) => unknown } },
  projectId: string,
  err: unknown,
): unknown {
  request.log.error({ err, projectId }, 'stripe billing operation failed');
  return reply.status(502).send({ error: 'billing_unavailable' });
}

// Mirror a Stripe subscription onto the local project row (tier is derived from
// the price; Stripe stays the source of truth for status/period).
function applySubscription(db: Db, customerId: string, sub: Stripe.Subscription): void {
  const item = sub.items.data[0];
  const priceId = item?.price?.id ?? '';
  const tier: Tier = priceToTier(priceId) ?? 'free';
  const active = sub.status === 'active' || sub.status === 'trialing';
  // Newer Stripe API versions (2025+) moved current_period_end onto the
  // subscription item; older ones keep it on the subscription. Read both.
  const periodEnd =
    (item as { current_period_end?: number } | undefined)?.current_period_end ??
    (sub as { current_period_end?: number }).current_period_end ??
    null;
  // A lifetime (AppSumo) tier is never Stripe's to change: checkout refuses
  // lifetime projects, but a late event for a subscription the project had
  // before (e.g. customer.subscription.deleted) must not drop it to Free.
  const lifetimeIn = LIFETIME_TIERS.map(() => '?').join(', ');
  db.prepare(
    `UPDATE projects
        SET tier = CASE WHEN tier IN (${lifetimeIn}) THEN tier ELSE ? END,
            stripe_subscription_id = ?, subscription_status = ?, current_period_end = ?
      WHERE stripe_customer_id = ?`,
  ).run(...LIFETIME_TIERS, active ? tier : 'free', sub.id, sub.status, periodEnd, customerId);
}

function sendLifetimePlan(reply: { status: (code: number) => { send: (body: unknown) => unknown } }): unknown {
  return reply.status(409).send({
    error: 'Conflict',
    message: 'This project has a lifetime plan from AppSumo; there is nothing to buy or manage here.',
    reason: 'lifetime_plan',
  });
}

export function registerBillingRoutes(app: FastifyInstance, db: Db): void {
  // GET /v1/billing — current tier + usage (admin scope)
  app.get('/v1/billing', async (request, reply) => {
    const key = request.apiKey;
    if (!key || !hasScope(key.scopes, 'admin')) {
      return reply.status(403).send({ error: 'Forbidden', message: 'Scope "admin" required' });
    }
    const b = getProjectBilling(db, key.projectId);
    return {
      tier: b.tier,
      status: b.subscription_status ?? (billingActive() ? 'none' : 'self_host'),
      current_period_end: b.current_period_end ?? undefined,
      usage: getUsage(db, key.projectId),
      billing_enabled: billingActive(),
      lifetime: isLifetimeTier(b.tier),
    };
  });

  // POST /v1/billing/checkout — Stripe Checkout session (admin scope)
  app.post('/v1/billing/checkout', async (request, reply) => {
    const key = request.apiKey;
    if (!key || !hasScope(key.scopes, 'admin')) {
      return reply.status(403).send({ error: 'Forbidden', message: 'Scope "admin" required' });
    }
    const stripe = getStripe();
    if (!billingActive() || !stripe) {
      return reply.status(400).send({ error: 'Bad Request', message: 'Billing is not enabled on this instance' });
    }
    const parsed = CheckoutBody.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Bad Request', issues: parsed.error.issues });
    if (isLifetimeTier(getProjectBilling(db, key.projectId).tier)) return sendLifetimePlan(reply);

    const priceId = priceIdFor(parsed.data.plan, parsed.data.period);
    if (!priceId) {
      return reply.status(400).send({ error: 'Bad Request', message: `No price configured for ${parsed.data.plan}/${parsed.data.period}` });
    }

    // Reuse or create the project's Stripe customer.
    let customerId = getProjectBilling(db, key.projectId).stripe_customer_id;
    try {
      if (!customerId) {
        const customer = await stripe.customers.create({ metadata: { project_id: key.projectId } });
        customerId = customer.id;
        db.prepare('UPDATE projects SET stripe_customer_id = ? WHERE id = ?').run(customerId, key.projectId);
      }
    } catch (err) {
      return sendBillingUnavailable(request, reply, key.projectId, err);
    }

    // Redirect back to the web UI, which may live on a different origin than
    // the API (e.g. app.impri.dev vs api.impri.dev). Falls back to BASE_URL
    // for same-origin self-hosting.
    const appUrl = process.env.APP_URL ?? process.env.BASE_URL ?? 'http://localhost:8484';
    const createSession = (customer: string) =>
      stripe.checkout.sessions.create({
        mode: 'subscription',
        customer,
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: key.projectId,
        success_url: `${appUrl}/?checkout=success`,
        cancel_url: `${appUrl}/?checkout=canceled`,
      });

    try {
      let session;
      try {
        session = await createSession(customerId);
      } catch (err) {
        if (!isMissingCustomer(err)) throw err;
        // Stale customer id (e.g. a test-mode id left over after switching to
        // live keys) — mint a fresh customer and retry exactly once.
        request.log.warn(
          { projectId: key.projectId, staleCustomerId: customerId },
          'stripe customer missing, creating a new one and retrying checkout',
        );
        const fresh = await stripe.customers.create({ metadata: { project_id: key.projectId } });
        customerId = fresh.id;
        db.prepare('UPDATE projects SET stripe_customer_id = ? WHERE id = ?').run(customerId, key.projectId);
        session = await createSession(customerId);
      }
      return { url: session.url };
    } catch (err) {
      return sendBillingUnavailable(request, reply, key.projectId, err);
    }
  });

  // POST /v1/billing/portal — Stripe customer portal (admin scope)
  app.post('/v1/billing/portal', async (request, reply) => {
    const key = request.apiKey;
    if (!key || !hasScope(key.scopes, 'admin')) {
      return reply.status(403).send({ error: 'Forbidden', message: 'Scope "admin" required' });
    }
    const stripe = getStripe();
    if (!billingActive() || !stripe) {
      return reply.status(400).send({ error: 'Bad Request', message: 'Billing is not enabled on this instance' });
    }
    const billing = getProjectBilling(db, key.projectId);
    if (isLifetimeTier(billing.tier)) return sendLifetimePlan(reply);
    const customerId = billing.stripe_customer_id;
    if (!customerId) {
      return reply.status(400).send({ error: 'Bad Request', message: 'No billing customer yet — start a subscription first' });
    }
    const appUrl = process.env.APP_URL ?? process.env.BASE_URL ?? 'http://localhost:8484';
    const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: `${appUrl}/?checkout=success` });
    return { url: session.url };
  });

  // POST /v1/billing/webhook — Stripe events (public; verified by signature)
  app.post('/v1/billing/webhook', async (request, reply) => {
    const stripe = getStripe();
    if (!billingActive() || !stripe) return reply.status(400).send({ error: 'Billing not enabled' });

    const sig = request.headers['stripe-signature'];
    const raw = (request as { rawBody?: Buffer }).rawBody;
    if (!sig || typeof sig !== 'string' || !raw) {
      return reply.status(400).send({ error: 'Missing signature or body' });
    }

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(raw, sig, webhookSecret());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      request.log.warn({ err: msg }, 'stripe webhook signature verification failed');
      return reply.status(400).send({ error: 'Webhook signature verification failed' });
    }

    try {
      switch (event.type) {
        case 'checkout.session.completed': {
          const session = event.data.object as Stripe.Checkout.Session;
          const projectId = session.client_reference_id;
          const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
          if (projectId && customerId) {
            db.prepare('UPDATE projects SET stripe_customer_id = ? WHERE id = ?').run(customerId, projectId);
            if (session.subscription) {
              const subId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
              const sub = await stripe.subscriptions.retrieve(subId);
              applySubscription(db, customerId, sub);
            }
          }
          break;
        }
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          const sub = event.data.object as Stripe.Subscription;
          const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
          applySubscription(db, customerId, sub);
          break;
        }
        default:
          break; // ignore other events
      }
    } catch (err) {
      request.log.error({ err }, 'billing webhook handler failed');
      return reply.status(500).send({ error: 'Webhook handler error' });
    }

    return { received: true, ts: nowSec() };
  });
}
