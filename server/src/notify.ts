import nodemailer from 'nodemailer';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { webcrypto } from 'node:crypto';
import { isIP } from 'node:net';
import type { Db } from './db.js';
import { nowSec } from './db.js';
import { fetchGuarded, isPrivateIp } from './net-guard.js';
import { signWebhookBody } from './webhooks.js';
import { incCounter, noopLogger, type Logger } from './metrics.js';
import { deleteEmailSend, emailDailyCap, pruneEmailSends, reserveNotifyEmail } from './email-sends.js';

export interface NotifyPayload {
  actionId: string;
  title: string;
  kind: string;
  inboxUrl: string;
  verdict?: string;
  /** Optional override for the ntfy topic (used by escalate rules). */
  escalateChannel?: string;
}

// Strip CR/LF before values reach HTTP headers (header-injection guard).
// Applied to title in ntfy headers and email subject lines.
export const headerSafe = (s: string) => s.replace(/[\r\n]+/g, ' ');

// An HTTP header carries bytes, so fetch throws on anything past Latin-1 ("č", an emoji) and garbles the
// rest. ntfy reads RFC 2047 encoded words in its headers.
export const ntfyHeader = (s: string): string => {
  const safe = headerSafe(s);
  return /^[\x20-\x7e]*$/.test(safe) ? safe : `=?UTF-8?B?${Buffer.from(safe, 'utf8').toString('base64')}?=`;
};

// HTML-escape for Telegram — prevents markup injection when values are
// interpolated into the HTML parse_mode body.
export function htmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Telegram approval HMAC helpers — exported so telegram-webhook.ts can reuse.
// ---------------------------------------------------------------------------

/**
 * A channel's signing secret, or null when it has none worth the name. A missing one must never be
 * turned into a string: "undefined" and "" are secrets everybody knows.
 */
export function channelSecret(value: unknown): string | null {
  return typeof value === 'string' && value.length >= 16 ? value : null;
}

/** The same for our own side of the channel: without a secret nothing is signed, and last_error says why. */
export function requireChannelSecret(value: unknown): string {
  const secret = channelSecret(value);
  if (!secret) throw new Error('The channel has no signing secret. Save it again with approval mode on to get one.');
  return secret;
}

/**
 * Derive the Telegram webhook secret_token from the per-channel hmac_secret.
 * Output is 64 lowercase hex chars (only [0-9a-f]) — satisfies Telegram's
 * secret_token character constraint.
 */
export function deriveWebhookSecret(hmacSecret: string): string {
  return createHmac('sha256', hmacSecret)
    .update('tg-webhook-secret')
    .digest()
    .subarray(0, 32)
    .toString('hex');
}

/**
 * Build the 8-char base64url signature for a Telegram approval button.
 *   sig = HMAC-SHA256(hmacSecret, "tg:" + v + ":" + actionId).slice(0,6).base64url
 */
export function buildTelegramApprovalSig(hmacSecret: string, v: string, actionId: string): string {
  const mac = createHmac('sha256', hmacSecret)
    .update(`tg:${v}:${actionId}`)
    .digest();
  return mac.subarray(0, 6).toString('base64url');
}

/**
 * Build the 8-char base64url signature for a Slack approval button.
 *   sig = HMAC-SHA256(signingSecret, "sl:" + v + ":" + actionId).slice(0,6).base64url
 */
export function buildSlackApprovalSig(signingSecret: string, v: string, actionId: string): string {
  return createHmac('sha256', signingSecret)
    .update(`sl:${v}:${actionId}`)
    .digest()
    .subarray(0, 6)
    .toString('base64url');
}

/**
 * Build the 8-char base64url signature for a Discord approval button custom_id.
 *   sig = HMAC-SHA256(hmacSecret, "dc:" + v + ":" + actionId).slice(0,6).base64url
 */
export function buildDiscordApprovalSig(hmacSecret: string, v: string, actionId: string): string {
  return createHmac('sha256', hmacSecret)
    .update(`dc:${v}:${actionId}`)
    .digest()
    .subarray(0, 6)
    .toString('base64url');
}

/**
 * Verify a Slack v0 HMAC-SHA256 request signature.
 * Returns true only when the signature is valid and the timestamp is within 5 minutes.
 */
export function verifySlackSignature(
  rawBody: string,
  signingSecret: string,
  receivedSig: string,
  receivedTs: string,
): boolean {
  if (!receivedSig || !receivedTs) return false;
  const ts = Number(receivedTs);
  if (!ts || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return false;
  const base = `v0:${receivedTs}:${rawBody}`;
  const expected = 'v0=' + createHmac('sha256', signingSecret).update(base).digest('hex');
  return safeEqual(receivedSig, expected);
}

/**
 * Verify a Discord Ed25519 interaction signature.
 * Returns true only when the signature is cryptographically valid AND the
 * timestamp is within a 5-minute replay window (mirrors the Slack check).
 * Async because webcrypto.subtle.verify is Promise-based.
 */
export async function verifyDiscordSignature(
  pubKeyHex: string,
  sigHex: string,
  sigTs: string,
  rawBody: string,
): Promise<boolean> {
  try {
    // Reject stale interactions — 5-min replay window prevents replayed requests.
    const ts = Number(sigTs);
    if (!ts || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return false;

    const pubKeyBytes = Buffer.from(pubKeyHex, 'hex');
    const sigBytes = Buffer.from(sigHex, 'hex');
    const msg = Buffer.concat([Buffer.from(sigTs, 'utf-8'), Buffer.from(rawBody, 'utf-8')]);
    const key = await webcrypto.subtle.importKey(
      'raw', pubKeyBytes, { name: 'Ed25519' }, false, ['verify'],
    );
    return await webcrypto.subtle.verify('Ed25519', key, sigBytes, msg);
  } catch {
    return false;
  }
}

// Slack-escape for mrkdwn — prevents markup injection when values are
// interpolated into the mrkdwn message body.
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Timing-safe comparison of two strings as UTF-8 buffers.
 * Returns true if they match.
 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Returns true when BASE_URL is configured to a publicly reachable address
 * (non-localhost, non-RFC1918). Used to decide whether to register Telegram
 * webhooks and whether to include a "View in inbox" URL button.
 */
export function isPublicBaseUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    if (isIP(host)) return !isPrivateIp(host);
    return true;
  } catch {
    return false;
  }
}

// ntfy adapter: POST to topic URL (global / escalate path)
export async function notifyNtfy(payload: NotifyPayload): Promise<void> {
  const ntfyUrl = process.env.NTFY_URL;
  // escalateChannel overrides the default topic when an escalate rule fired.
  const ntfyTopic = payload.escalateChannel ?? process.env.NTFY_TOPIC;
  if (!ntfyUrl || !ntfyTopic) return;

  const url = `${ntfyUrl.replace(/\/$/, '')}/${ntfyTopic}`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: {
        'Title': ntfyHeader(payload.title),
        'Priority': 'default',
        'Tags': ntfyHeader(`impri,${payload.kind}`),
        'Click': payload.inboxUrl,
        'Content-Type': 'text/plain',
      },
      body: payload.verdict
        ? `Decision needed: ${payload.title}`
        : `New action pending: ${payload.title}`,
    });
  } catch (err) {
    console.error('[notify] ntfy delivery failed', err instanceof Error ? err.message : String(err));
  }
}

// Email delivery needs an SMTP server configured by the operator. Without
// one, email channels cannot be created and per-channel sends fail loudly.
export function emailDeliveryConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST);
}

export function createSmtpTransport() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === 'true',
    // nodemailer waits up to 2 min to connect and 10 min on an idle socket by
    // default; a stalled SMTP server would hold API requests and ticks that long.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? '' }
      : undefined,
  });
}

export function smtpFrom(): string {
  return process.env.SMTP_FROM ?? 'impri@localhost';
}

// Email adapter: nodemailer SMTP (global path)
export async function notifyEmail(payload: NotifyPayload): Promise<void> {
  if (!emailDeliveryConfigured()) {
    console.log(`[notify] email (no SMTP): "${payload.title}" → ${payload.inboxUrl}`);
    return;
  }

  const transporter = createSmtpTransport();

  const to = process.env.NOTIFY_EMAIL;
  if (!to) return;

  try {
    await transporter.sendMail({
      from: smtpFrom(),
      to,
      subject: `[Impri] ${payload.title}`,
      text: `A new action requires your decision.\n\nTitle: ${payload.title}\nKind: ${payload.kind}\n\nReview: ${payload.inboxUrl}`,
    });
  } catch (err) {
    console.error('[notify] email delivery failed', err instanceof Error ? err.message : String(err));
  }
}

export async function notifyAll(payload: NotifyPayload): Promise<void> {
  await Promise.allSettled([notifyNtfy(payload), notifyEmail(payload)]);
}

// ---------------------------------------------------------------------------
// Per-channel (project-scoped) notification infrastructure
// ---------------------------------------------------------------------------

export interface ChannelPayload {
  actionId: string;
  title: string;
  kind: string;
  inboxUrl: string;
  escalate?: boolean;
}

// Channel row shape returned by better-sqlite3
interface ChannelRow {
  id: string;
  project_id: string;
  name: string;
  type: string;
  enabled: number;
  config: string;    // JSON
  digest_window_sec: number;
  last_fired_at: number | null;
  digest_queue: string;  // JSON [{actionId, title, kind}]
  fail_count: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  verified_at: number | null;
  verify_token_hash: string | null;
  verify_sent_at: number | null;
}

// Unconfirmed email channels receive nothing but the confirmation email, so
// every delivery query filters them out (see email-verification.ts).
const DELIVERABLE_CHANNEL_SQL = "(type != 'email' OR verified_at IS NOT NULL)";

interface QueueItem {
  actionId: string;
  title: string;
  kind: string;
}

interface DigestMessage {
  title: string;
  kind: string;
  inboxUrl: string;
  primaryActionId: string;
}

// After how many consecutive failures a channel is auto-disabled.
// Read from env on each call so tests can override IMPRI_CHANNEL_MAX_FAILS.
function channelMaxFails(): number {
  return Number(process.env.IMPRI_CHANNEL_MAX_FAILS ?? 5);
}

// Inbox links must point at the web UI (APP_URL, e.g. app.impri.dev), NOT the
// API host (BASE_URL, api.impri.dev) which has no /inbox route → 404.
export function inboxBaseUrl(): string {
  return process.env.APP_URL ?? process.env.BASE_URL ?? 'http://localhost:5173';
}

// ---------------------------------------------------------------------------
// maskConfig() — applied to every channel response leaving the API layer.
// Fields that carry secrets are replaced with '****{last4}'.
// Any raw value shorter than 5 chars is fully masked to '****'.
// ---------------------------------------------------------------------------

export function maskConfig(type: string, rawConfig: Record<string, unknown>): Record<string, unknown> {
  const mask = (val: unknown): string => {
    const s = String(val ?? '');
    return s.length < 5 ? '****' : `****${s.slice(-4)}`;
  };

  switch (type) {
    case 'slack':
      if (rawConfig.shared_app === true) return {
        shared_app: true,
        approval_mode: true,
        bot_token: mask(rawConfig.bot_token),
        team_id: rawConfig.team_id,
        team_name: rawConfig.team_name,
        slack_channel_id: rawConfig.slack_channel_id,
        slack_channel_name: rawConfig.slack_channel_name,
        allowed_approver_slack_user_ids: rawConfig.allowed_approver_slack_user_ids ?? [],
        button_secret: mask(rawConfig.button_secret),
      };
      if (rawConfig.approval_mode === true) return {
        bot_token: mask(rawConfig.bot_token),
        channel_id: rawConfig.channel_id,
        signing_secret: mask(rawConfig.signing_secret),
        approval_mode: true,
        allowed_approver_slack_user_ids: rawConfig.allowed_approver_slack_user_ids ?? [],
      };
      return { url: mask(rawConfig.url) };
    case 'discord':
      if (rawConfig.approval_mode === true) return {
        bot_token: mask(rawConfig.bot_token),
        application_id: rawConfig.application_id,
        public_key: mask(rawConfig.public_key),
        channel_id: rawConfig.channel_id,
        hmac_secret: rawConfig.hmac_secret !== undefined ? mask(rawConfig.hmac_secret) : undefined,
        approval_mode: true,
        allowed_approver_discord_user_ids: rawConfig.allowed_approver_discord_user_ids ?? [],
      };
      return { url: mask(rawConfig.url) };
    case 'telegram': {
      const tgMasked: Record<string, unknown> = {
        bot_token: mask(rawConfig.bot_token),
        chat_id: rawConfig.chat_id,
        approval_mode: rawConfig.approval_mode ?? false,
        allowed_approver_user_ids: rawConfig.allowed_approver_user_ids ?? [],
      };
      if (rawConfig.hmac_secret !== undefined) {
        tgMasked.hmac_secret = mask(rawConfig.hmac_secret);
      }
      return tgMasked;
    }
    case 'ntfy':
      return { url: mask(rawConfig.url), topic: rawConfig.topic };
    case 'email':
      return { address: rawConfig.address };
    case 'webhook': {
      const masked: Record<string, unknown> = { url: mask(rawConfig.url) };
      if (rawConfig.hmac_secret !== undefined) {
        masked.hmac_secret = mask(rawConfig.hmac_secret);
      }
      return masked;
    }
    default:
      return rawConfig;
  }
}

// ---------------------------------------------------------------------------
// sanitizeError() — strips secret config values from error messages before
// they are returned to callers (e.g. the test endpoint). Best-effort.
// ---------------------------------------------------------------------------

function sanitizeError(msg: string, config: Record<string, unknown>): string {
  let result = msg;
  for (const val of Object.values(config)) {
    if (typeof val === 'string' && val.length >= 8) {
      result = result.split(val).join('[redacted]');
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Per-type adapter functions — each makes one outbound HTTP call and throws
// on non-2xx. Every URL goes through fetchGuarded (SSRF guard). Secrets are
// never logged; only channelId + type reach the error log.
// ---------------------------------------------------------------------------

async function sendSlack(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
): Promise<void> {
  const blocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:bell: *${slackEscape(title)}*\nKind: \`${slackEscape(kind)}\`\n<${inboxUrl}|Review in Impri>`,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Review' },
          url: inboxUrl,
          style: 'primary',
        },
      ],
    },
  ];

  // Shared-app channels have no incoming-webhook URL — they post via
  // chat.postMessage with the bot token (same as approval sends). Only BYO-app
  // webhook channels carry config.url.
  if (config.shared_app === true) {
    const res = await fetchGuarded('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(config.bot_token)}`,
      },
      body: JSON.stringify({ channel: String(config.slack_channel_id), blocks }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Slack HTTP ${res.status}`);
    const data = (await res.json()) as { ok?: boolean; error?: string };
    if (!data.ok) throw new Error(`Slack API error: ${data.error ?? 'unknown'}`);
    return;
  }

  const res = await fetchGuarded(String(config.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ blocks }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Slack HTTP ${res.status}`);
}

async function sendDiscord(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
): Promise<void> {
  // wait=true makes Discord return the created message so non-2xx is surfaced.
  const url = `${String(config.url)}?wait=true`;
  const body = JSON.stringify({
    embeds: [
      {
        title: `Action Pending: ${title}`,
        description: `Kind: \`${kind}\`\n[Review in Impri](${inboxUrl})`,
        color: 15899902,
      },
    ],
  });
  const res = await fetchGuarded(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
}

async function sendTelegram(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
): Promise<void> {
  const botToken = String(config.bot_token);
  const chatId = String(config.chat_id);
  // Base URL is hardcoded — not user-supplied — so SSRF via config injection is
  // impossible. fetchGuarded is still used for defense in depth.
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body = JSON.stringify({
    chat_id: chatId,
    // HTML-escape title/kind/inboxUrl to prevent markup injection.
    text: `🔔 <b>Action Pending</b>: ${htmlEscape(title)}\nKind: <code>${htmlEscape(kind)}</code>\n<a href="${htmlEscape(inboxUrl)}">Review in Impri</a>`,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  const res = await fetchGuarded(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
}

async function sendTelegramApproval(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
  actionId: string,
): Promise<void> {
  const botToken = String(config.bot_token);
  const chatId = String(config.chat_id);
  const hmacSecret = requireChannelSecret(config.hmac_secret);

  const approveData = `a:${actionId}:${buildTelegramApprovalSig(hmacSecret, 'a', actionId)}`;
  const rejectData  = `r:${actionId}:${buildTelegramApprovalSig(hmacSecret, 'r', actionId)}`;

  const inlineKeyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [
    [
      { text: '✅ Approve', callback_data: approveData },
      { text: '❌ Reject',  callback_data: rejectData  },
    ],
  ];

  // Include the "View in inbox" URL row only when BASE_URL is a public URL —
  // a localhost URL would be unreachable from the user's Telegram client.
  if (isPublicBaseUrl(process.env.BASE_URL)) {
    inlineKeyboard.push([{ text: '🔗 View in inbox', url: inboxUrl }]);
  }

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body = JSON.stringify({
    chat_id: chatId,
    text: `🔔 <b>Action Pending</b>: ${htmlEscape(title)}\nKind: <code>${htmlEscape(kind)}</code>`,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: inlineKeyboard },
  });

  const res = await fetchGuarded(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
}

async function sendSlackApproval(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
  actionId: string,
): Promise<void> {
  const botToken = String(config.bot_token);
  // Shared-app channels use button_secret (per-channel) instead of signing_secret.
  // The signing_secret is the Slack app-level secret used only for verifying
  // inbound interactions; button_secret is dedicated for signing button values.
  const isSharedApp = config.shared_app === true;
  const channelId   = isSharedApp ? String(config.slack_channel_id) : String(config.channel_id);
  const buttonSecret = isSharedApp ? String(config.button_secret) : String(config.signing_secret);

  const approveVal = `a:${actionId}:${buildSlackApprovalSig(buttonSecret, 'a', actionId)}`;
  const rejectVal  = `r:${actionId}:${buildSlackApprovalSig(buttonSecret, 'r', actionId)}`;

  const body = JSON.stringify({
    channel: channelId,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          // The buttons carry only the decision: the link is how an approver
          // reads the preview (the draft, the payload) before clicking.
          text: `:bell: *Action Pending*: ${slackEscape(title)}\nKind: \`${slackEscape(kind)}\`\n<${inboxUrl}|Review in Impri>`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: '✅ Approve' },
            action_id: 'approve',
            value: approveVal,
            style: 'primary',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: '❌ Reject' },
            action_id: 'reject',
            value: rejectVal,
            style: 'danger',
          },
        ],
      },
    ],
  });

  const res = await fetchGuarded('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${botToken}`,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Slack HTTP ${res.status}`);
  // chat.postMessage returns HTTP 200 even on failure — the real status is the
  // `ok` field in the JSON body (e.g. not_in_channel, channel_not_found). Without
  // this check a failed post silently "succeeds" and the channel never surfaces it.
  const data = (await res.json()) as { ok?: boolean; error?: string };
  if (!data.ok) throw new Error(`Slack API error: ${data.error ?? 'unknown'}`);
}

async function sendDiscordApproval(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
  actionId: string,
): Promise<void> {
  const botToken = String(config.bot_token);
  const channelId = String(config.channel_id);
  const hmacSecret = requireChannelSecret(config.hmac_secret);

  const approveId = `a:${actionId}:${buildDiscordApprovalSig(hmacSecret, 'a', actionId)}`;
  const rejectId  = `r:${actionId}:${buildDiscordApprovalSig(hmacSecret, 'r', actionId)}`;

  const body = JSON.stringify({
    embeds: [
      {
        title: `Action Pending: ${title}`,
        description: `Kind: \`${kind}\`\n[Review in Impri](${inboxUrl})`,
        color: 15899902,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: '✅ Approve', custom_id: approveId },
          { type: 2, style: 4, label: '❌ Reject',  custom_id: rejectId },
        ],
      },
    ],
  });

  const res = await fetchGuarded(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bot ${botToken}`,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
}

async function sendNtfyChannel(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
): Promise<void> {
  const url = `${String(config.url).replace(/\/$/, '')}/${String(config.topic)}`;
  const res = await fetchGuarded(url, {
    method: 'POST',
    headers: {
      // headerSafe strips CR/LF — header-injection guard (same as global notifyNtfy).
      'Title': ntfyHeader(title),
      'Priority': 'default',
      'Tags': ntfyHeader(`impri,${kind}`),
      'Click': inboxUrl,
      'Content-Type': 'text/plain',
    },
    body: `New action pending: ${title}`,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}

export const EMAIL_NOT_CONFIGURED_MESSAGE = 'Email delivery is not configured on this server';

async function sendEmailChannel(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
): Promise<void> {
  // Throw rather than skip: a silent no-op made the test endpoint report
  // ok:true for email that never left the server.
  if (!emailDeliveryConfigured()) {
    throw new Error(`${EMAIL_NOT_CONFIGURED_MESSAGE} (SMTP_HOST is not set)`);
  }
  await createSmtpTransport().sendMail({
    from: smtpFrom(),
    to: String(config.address),
    // headerSafe strips CR/LF from subject line (email header injection guard).
    subject: `[Impri] ${headerSafe(title)}`,
    text:
      `A new action requires your decision.\n\nTitle: ${title}\nKind: ${kind}\n\nReview: ${inboxUrl}\n\n` +
      '--\n' +
      'You get this email because this address is a confirmed email notification channel of an Impri project.\n' +
      'To stop these emails, disable or delete the channel in Impri under Settings > Notifications.\n',
  });
}

async function sendWebhookChannel(
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
  actionId: string,
  escalate?: boolean,
): Promise<void> {
  const url = String(config.url);
  const hmacSecret = config.hmac_secret != null ? String(config.hmac_secret) : undefined;
  const now = nowSec();
  const nonce = randomBytes(8).toString('hex');

  const body = JSON.stringify({
    event: 'action.pending',
    action_id: actionId,
    title,
    kind,
    inbox_url: inboxUrl,
    triggered_at: now,
    ...(escalate ? { escalate: true } : {}),
  });

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (hmacSecret) {
    // Identical signing pattern to the existing callback webhook — receivers can
    // share the same verification logic (signWebhookBody from webhooks.ts).
    const sig = signWebhookBody(hmacSecret, body, now, nonce);
    headers['X-Impri-Signature'] = `sha256=${sig}`;
    headers['X-Impri-Timestamp'] = String(now);
    headers['X-Impri-Nonce'] = nonce;
  }

  const res = await fetchGuarded(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
}

// ---------------------------------------------------------------------------
// Dispatch — routes to the correct per-type adapter.
// Exported so the test endpoint can call adapters directly (bypassing digest).
// ---------------------------------------------------------------------------

export async function dispatchChannelType(
  type: string,
  config: Record<string, unknown>,
  title: string,
  kind: string,
  inboxUrl: string,
  actionId = '',
  escalate?: boolean,
  // When true, the caller is sending a batched digest (queue.length > 1).
  // Approval-mode telegram falls back to the plain sendTelegram message for
  // digests because inline buttons cannot encode multiple action IDs.
  isDigest = false,
): Promise<void> {
  switch (type) {
    case 'slack':
      if (config.approval_mode === true && actionId && !isDigest) {
        return sendSlackApproval(config, title, kind, inboxUrl, actionId);
      }
      return sendSlack(config, title, kind, inboxUrl);
    case 'discord':
      if (config.approval_mode === true && actionId && !isDigest) {
        return sendDiscordApproval(config, title, kind, inboxUrl, actionId);
      }
      return sendDiscord(config, title, kind, inboxUrl);
    case 'telegram':
      if (config.approval_mode === true && actionId && !isDigest) {
        return sendTelegramApproval(config, title, kind, inboxUrl, actionId);
      }
      return sendTelegram(config, title, kind, inboxUrl);
    case 'ntfy':     return sendNtfyChannel(config, title, kind, inboxUrl);
    case 'email':    return sendEmailChannel(config, title, kind, inboxUrl);
    case 'webhook':  return sendWebhookChannel(config, title, kind, inboxUrl, actionId, escalate);
    default:         throw new Error(`Unknown channel type: ${type}`);
  }
}

// ---------------------------------------------------------------------------
// Digest message builder — single item sends immediately; N items are batched.
// ---------------------------------------------------------------------------

function buildDigestMessage(queue: QueueItem[]): DigestMessage {
  if (queue.length === 1) {
    const item = queue[0];
    return {
      title: item.title,
      kind: item.kind,
      inboxUrl: `${inboxBaseUrl()}/inbox/${item.actionId}`,
      primaryActionId: item.actionId,
    };
  }
  // Truncate title list at 3 with "+ N more" suffix.
  const top = queue.slice(0, 3);
  const extra = queue.length - top.length;
  const titleList = top.map(q => q.title).join(', ');
  const title = extra > 0
    ? `${queue.length} actions pending your approval: ${titleList} +${extra} more`
    : `${queue.length} actions pending your approval: ${titleList}`;
  return {
    title,
    kind: 'action.pending',
    inboxUrl: `${inboxBaseUrl()}/inbox`,
    primaryActionId: queue[0].actionId,
  };
}

// ---------------------------------------------------------------------------
// DB helpers for channel state
// ---------------------------------------------------------------------------

function onChannelSuccess(db: Db, channelId: string, now: number): void {
  db.prepare(
    'UPDATE notification_channels SET last_fired_at = ?, digest_queue = ?, fail_count = 0, last_error = NULL, updated_at = ? WHERE id = ?',
  ).run(now, '[]', now, channelId);
}

function onChannelFailure(db: Db, channel: ChannelRow, msg: string, now: number, log: Logger = noopLogger): void {
  const newFailCount = channel.fail_count + 1;
  if (newFailCount >= channelMaxFails()) {
    db.prepare(
      'UPDATE notification_channels SET fail_count = ?, last_error = ?, enabled = 0, updated_at = ? WHERE id = ?',
    ).run(newFailCount, msg, now, channel.id);
    incCounter('impri_channel_auto_disabled_total', { channel_type: channel.type });
    // Structured warning — no secrets (no config/token/URL) in this log line.
    log.warn({ event: 'channel.auto_disabled', channel_id: channel.id, channel_type: channel.type, project_id: channel.project_id, fail_count: newFailCount });
  } else {
    db.prepare(
      'UPDATE notification_channels SET fail_count = ?, last_error = ?, updated_at = ? WHERE id = ?',
    ).run(newFailCount, msg, now, channel.id);
  }
}

// ---------------------------------------------------------------------------
// fireChannel — applies digest window, queues or sends, updates DB state.
// Called once per channel on every notifyChannels() invocation.
// ---------------------------------------------------------------------------

async function fireChannel(db: Db, channel: ChannelRow, payload: ChannelPayload, log: Logger = noopLogger): Promise<void> {
  const now = nowSec();
  const config = JSON.parse(channel.config) as Record<string, unknown>;
  const queue = JSON.parse(channel.digest_queue) as QueueItem[];

  // Approval-mode channels never batch: every pending action must arrive as its
  // OWN message with per-action Approve/Reject buttons. A digest merges N actions
  // into one plain "N pending" message that can only carry a Review link (a single
  // button pair can't encode multiple action IDs), which defeats in-chat approval.
  if (config.approval_mode === true) {
    try {
      await dispatchChannelType(channel.type, config, payload.title, payload.kind, payload.inboxUrl, payload.actionId, payload.escalate, false);
      onChannelSuccess(db, channel.id, now);
      incCounter('impri_notifications_total', { channel_type: channel.type, result: 'ok' });
    } catch (err) {
      const msg = sanitizeError(err instanceof Error ? err.message : String(err), config);
      onChannelFailure(db, channel, msg, now);
      incCounter('impri_notifications_total', { channel_type: channel.type, result: 'error' });
      throw new Error(msg);
    }
    return;
  }

  // Layer 2 digest window check (Layer 1 = action-level soft-dedup in POST /v1/actions).
  if (channel.last_fired_at !== null && (now - channel.last_fired_at) < channel.digest_window_sec) {
    // Window still open — queue the item without sending.
    if (!queue.some(q => q.actionId === payload.actionId)) {
      queue.push({ actionId: payload.actionId, title: payload.title, kind: payload.kind });
    }
    db.prepare(
      'UPDATE notification_channels SET digest_queue = ?, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(queue), now, channel.id);
    return;
  }

  // Window expired or channel has never fired — flush queue + current item.
  if (!queue.some(q => q.actionId === payload.actionId)) {
    queue.push({ actionId: payload.actionId, title: payload.title, kind: payload.kind });
  }

  // Persist the merged queue BEFORE attempting the send so items are not lost
  // on failure (the queue is kept intact for the next flush attempt).
  db.prepare(
    'UPDATE notification_channels SET digest_queue = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(queue), now, channel.id);

  const { title, kind, inboxUrl, primaryActionId } = buildDigestMessage(queue);
  const isDigest = queue.length > 1;

  let emailSendId: number | null = null;
  if (channel.type === 'email') {
    emailSendId = reserveChannelEmail(db, channel, config, now, log);
    // Cap reached: the queue is already persisted and last_fired_at is left
    // alone, so the digest tick (or the next action) retries once the rolling
    // window frees up. Not a delivery failure — no fail_count, no auto-disable.
    if (emailSendId === null) return;
  }

  try {
    await dispatchChannelType(channel.type, config, title, kind, inboxUrl, primaryActionId, payload.escalate, isDigest);
    onChannelSuccess(db, channel.id, now);
    incCounter('impri_notifications_total', { channel_type: channel.type, result: 'ok' });
  } catch (err) {
    if (emailSendId !== null) deleteEmailSend(db, emailSendId);
    // Sanitize before storing AND before re-throwing so no secret can reach
    // the notifyChannels log site via err.message (tokens appear in URLs for
    // Telegram/Slack/Discord/webhook network errors).
    const raw = err instanceof Error ? err.message : String(err);
    const msg = sanitizeError(raw, config);
    onChannelFailure(db, channel, msg, now);
    incCounter('impri_notifications_total', { channel_type: channel.type, result: 'error' });
    throw new Error(msg);
  }
}

/**
 * Reserve one notification email against the project's rolling daily cap
 * (IMPRI_EMAIL_DAILY_CAP). Returns the reservation id, or null when the cap
 * is reached — logged without the address.
 */
function reserveChannelEmail(
  db: Db,
  channel: ChannelRow,
  config: Record<string, unknown>,
  now: number,
  log: Logger,
): number | null {
  const id = reserveNotifyEmail(db, channel.project_id, channel.id, String(config.address), now);
  if (id === null) {
    log.warn({
      event: 'channel.email_daily_cap',
      channel_id: channel.id,
      project_id: channel.project_id,
      cap: emailDailyCap(),
    });
  }
  return id;
}

// ---------------------------------------------------------------------------
// flushChannelQueue — background tick path: send queued items and clear queue.
// Called when the digest window has expired and items are waiting.
// ---------------------------------------------------------------------------

async function flushChannelQueue(db: Db, channel: ChannelRow, log: Logger = noopLogger): Promise<void> {
  const now = nowSec();
  const config = JSON.parse(channel.config) as Record<string, unknown>;
  const queue = JSON.parse(channel.digest_queue) as QueueItem[];
  if (queue.length === 0) return;

  const { title, kind, inboxUrl, primaryActionId } = buildDigestMessage(queue);
  const isDigest = queue.length > 1;

  let emailSendId: number | null = null;
  if (channel.type === 'email') {
    emailSendId = reserveChannelEmail(db, channel, config, now, log);
    // Cap reached: keep the queue; a later tick retries (see fireChannel).
    if (emailSendId === null) return;
  }

  incCounter('impri_notification_digest_flushes_total', { channel_type: channel.type });

  try {
    await dispatchChannelType(channel.type, config, title, kind, inboxUrl, primaryActionId, undefined, isDigest);
    onChannelSuccess(db, channel.id, now);
    incCounter('impri_notifications_total', { channel_type: channel.type, result: 'ok' });
  } catch (err) {
    if (emailSendId !== null) deleteEmailSend(db, emailSendId);
    const raw = err instanceof Error ? err.message : String(err);
    const msg = sanitizeError(raw, config);
    onChannelFailure(db, channel, msg, now, log);
    incCounter('impri_notifications_total', { channel_type: channel.type, result: 'error' });
    // Log but don't re-throw: one channel failure must not stop the tick.
    log.error({ event: 'channel.notification', channel_id: channel.id, channel_type: channel.type, result: 'error', action_id: primaryActionId });
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fire all enabled notification channels for a project when a new action
 * becomes pending. Fire-and-forget from the caller (.catch(() => {})).
 * One channel failing never blocks the others (Promise.allSettled pattern).
 */
export async function notifyChannels(db: Db, projectId: string, payload: ChannelPayload, log: Logger = noopLogger): Promise<void> {
  const channels = db.prepare(
    `SELECT * FROM notification_channels WHERE project_id = ? AND enabled = 1 AND ${DELIVERABLE_CHANNEL_SQL}`,
  ).all(projectId) as ChannelRow[];

  await Promise.allSettled(
    channels.map(channel =>
      fireChannel(db, channel, payload, log).catch(() => {
        // Error already logged inside fireChannel/onChannelFailure.
        // Log channel_id and channel_type only — no secrets/config.
        log.error({ event: 'channel.notification', channel_id: channel.id, channel_type: channel.type, result: 'error', action_id: payload.actionId });
      }),
    ),
  );
}

/**
 * Background digest flush tick — call every ~30–60 s alongside runWebhookTick.
 * Selects channels whose digest window has expired with queued items and
 * flushes them. Items with last_fired_at IS NULL are handled by fireChannel()
 * on the next action creation (explicit retry path).
 */
export async function runChannelDigestTick(db: Db, log: Logger = noopLogger): Promise<void> {
  const now = nowSec();
  const due = db.prepare(`
    SELECT * FROM notification_channels
    WHERE enabled = 1
      AND digest_queue != '[]'
      AND last_fired_at IS NOT NULL
      AND (last_fired_at + digest_window_sec) <= ?
      AND ${DELIVERABLE_CHANNEL_SQL}
  `).all(now) as ChannelRow[];

  for (const channel of due) {
    await flushChannelQueue(db, channel, log);
  }

  pruneEmailSends(db, now);
}
