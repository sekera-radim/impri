import { z } from 'zod';
import { isIP } from 'node:net';
import { isPrivateIp } from './net-guard.js';
import safeRegex from 'safe-regex';

// Only http/https — z.string().url() also accepts javascript:/data:/file:,
// which would become an XSS sink when rendered as an "Open" link in the UI.
const httpUrl = (msg = 'Only http/https URLs are allowed') =>
  z.string().url().refine(u => /^https?:\/\//i.test(u), msg);

export const PreviewSchema = z.object({
  format: z.enum(['markdown', 'plain', 'diff']).default('plain'),
  body: z.string().max(256 * 1024),
});
export type Preview = z.infer<typeof PreviewSchema>;

/** An editable path addresses the payload's own fields; `__proto__` would address every object in the process. */
export const isSafeFieldPath = (path: string): boolean => !path.split('.').includes('__proto__');

// http/https URL that also rejects private-IP literals at validation time.
// DNS-based SSRF (hostname resolving to a private IP) is caught at fetch time
// by fetchGuarded() in net-guard.ts.
const httpUrlPublic = (label = 'URL') =>
  z.string().url().refine(v => {
    try {
      const u = new URL(v);
      if (!['http:', 'https:'].includes(u.protocol)) return false;
      const host = u.hostname.replace(/^\[|\]$/g, '');
      return !(isIP(host) && isPrivateIp(host));
    } catch {
      return false;
    }
  }, `Only http/https URLs to non-private addresses are allowed for ${label}`);

export const CreateActionBody = z.object({
  kind: z.string().min(1).max(100),
  // No CR/LF — title flows into notification headers (ntfy Title:, email
  // subject); a newline there is HTTP header / email header injection.
  title: z.string().min(1).max(500).regex(/^[^\r\n]+$/, 'Title must not contain newlines'),
  preview: PreviewSchema,
  payload: z.unknown().optional(),
  target_url: httpUrl().optional(),
  callback_url: httpUrl().optional(),
  expires_in: z.number().int().min(300).max(30 * 24 * 3600).default(72 * 3600),
  idempotency_key: z.string().min(1).max(255).optional(),
  editable: z.array(z.string().refine(isSafeFieldPath, 'Path must not contain "__proto__"')).default([]),
  // Optional hint: is re-executing this action safe (idempotent)?
  // true = yes, false = no (UI shows a warning badge), absent = unknown.
  idempotent: z.boolean().optional(),
  // Optional plain-English description of how to undo this action.
  undo: z.string().max(2000).optional(),
});
export type CreateActionBody = z.infer<typeof CreateActionBody>;

export const ActionStatus = z.enum([
  'pending', 'approved', 'rejected', 'expired', 'executed', 'execute_failed',
]);
export type ActionStatus = z.infer<typeof ActionStatus>;

export const DecisionBody = z.object({
  decision: z.enum(['approve', 'reject']),
  // dot-path keys matching the action's `editable` whitelist (e.g. "preview.body")
  edited: z.record(z.unknown()).optional(),
  // Channel is stored verbatim in the audit_log.channel column and exported to
  // CSV; restrict to alphanumeric/underscore/hyphen to prevent formula injection
  // in downstream spreadsheet tools (defense-in-depth alongside csvField()).
  channel: z.string().regex(/^[A-Za-z0-9_-]{0,64}$/).optional(),
});
export type DecisionBody = z.infer<typeof DecisionBody>;

export const ResultBody = z.object({
  status: z.enum(['executed', 'execute_failed']),
  detail: z.string().optional(),
  // Optional free-form execution receipt (e.g. { ids: [...], urls: [...] }).
  // Capped at ~16 KB serialized; stored as result_payload on the action.
  payload: z.record(z.unknown()).optional(),
});
export type ResultBody = z.infer<typeof ResultBody>;

export const PushSubscribeBody = z.object({
  endpoint: httpUrlPublic('endpoint').refine(u => /^https:\/\//i.test(u), 'endpoint must be https'),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512),
  }),
});
export type PushSubscribeBody = z.infer<typeof PushSubscribeBody>;

export const ListActionsQuery = z.object({
  status: ActionStatus.optional(),
  since: z.coerce.number().int().optional(),
  kind: z.string().optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});
export type ListActionsQuery = z.infer<typeof ListActionsQuery>;

// Bulk-decision request body. No "edited" field — per-item edits require the
// single-decision endpoint where the editable whitelist is enforced (PLAYBOOK A3).
export const BulkDecisionBody = z.object({
  ids:     z.array(z.string().min(1)).min(1).max(50),
  verdict: z.enum(['approve', 'reject']),
  comment: z.string().max(500).optional(),
});
export type BulkDecisionBody = z.infer<typeof BulkDecisionBody>;

export const CreateKeyBody = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(z.enum(['propose', 'actions', 'watch', 'admin'])).min(1),
  // No project_id: a key always belongs to the caller's project. Accepting a
  // client-supplied project_id let an admin key mint keys into another project.
});
export type CreateKeyBody = z.infer<typeof CreateKeyBody>;

// --- Watcher schemas ---

// Reject ReDoS-prone regex patterns at the boundary. Patterns that don't parse
// as a regex are matched literally at runtime (scheduler matchesPattern), so
// they're safe to allow.
function isSafePattern(p: string): boolean {
  try {
    return safeRegex(p);
  } catch {
    return true;
  }
}
const keywordPattern = z.string().min(1).max(500).refine(isSafePattern, 'Pattern is too complex (possible ReDoS)');

export const ScoringRule = z.object({
  pattern: keywordPattern,
  points: z.number().int().min(1).max(100),
});
export type ScoringRule = z.infer<typeof ScoringRule>;

const DURATION_UNIT_SEC: Record<string, number> = { m: 60, h: 3600, d: 86_400 };
export function durationToSec(s: string): number {
  const unit = s.slice(-1);
  return parseInt(s.slice(0, -1), 10) * (DURATION_UNIT_SEC[unit] ?? 0);
}

export const WatcherSchedule = z.object({
  // Min 60s: "0m" would otherwise fire every scheduler tick and hammer the
  // source (rate-ban risk); anything below the tick is meaningless anyway.
  every: z.string().regex(/^\d+[mhd]$/, 'Invalid duration (e.g. "8h", "30m", "1d")')
    .refine(v => durationToSec(v) >= 60, 'Minimum interval is 60 seconds'),
  jitter: z.string().regex(/^\d+[mhd]$/).optional(),
  window: z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/, 'Invalid window (e.g. "06:00-22:00")').optional(),
});
export type WatcherSchedule = z.infer<typeof WatcherSchedule>;

const WatcherConfig = z.object({
  url: z.string().url().refine(v => {
    try {
      const u = new URL(v);
      if (!['http:', 'https:'].includes(u.protocol)) return false;
      const host = u.hostname.replace(/^\[|\]$/g, '');
      return !(isIP(host) && isPrivateIp(host));
    } catch {
      return false;
    }
  }, 'Only http/https URLs to non-private addresses are allowed').optional(),
  query: z.string().min(1).max(500).optional(),
  subreddit: z.string().min(1).max(100).optional(),
});

export const WatcherKind = z.enum(['rss', 'reddit_search', 'url_diff']);
export type WatcherKind = z.infer<typeof WatcherKind>;

export const CreateWatcherBody = z.object({
  name: z.string().min(1).max(200),
  kind: WatcherKind,
  config: WatcherConfig,
  keywords: z.array(ScoringRule).default([]),
  keywords_none: z.array(keywordPattern).default([]),
  min_score: z.number().int().min(0).default(1),
  schedule: WatcherSchedule,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.kind === 'rss' || data.kind === 'url_diff') {
    if (!data.config.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'url'],
        message: `"url" is required for kind "${data.kind}"`,
      });
    } else {
      try {
        const u = new URL(data.config.url);
        if (!['http:', 'https:'].includes(u.protocol)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'url'],
            message: 'Only http/https URLs are allowed',
          });
        } else {
          // Reject obvious private-IP literals at create time (defense in
          // depth; DNS-resolving hostnames are caught by the SSRF guard at
          // fetch time). PLAYBOOK B1.
          const host = u.hostname.replace(/^\[|\]$/g, '');
          if (isIP(host) && isPrivateIp(host)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['config', 'url'],
              message: `Blocked private address: ${host}`,
            });
          }
        }
      } catch {
        // URL format already validated by z.string().url()
      }
    }
  }
  if (data.kind === 'reddit_search') {
    if (!data.config.subreddit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'subreddit'],
        message: '"subreddit" is required for kind "reddit_search"',
      });
    }
    if (!data.config.query) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'query'],
        message: '"query" is required for kind "reddit_search"',
      });
    }
  }
});
export type CreateWatcherBody = z.infer<typeof CreateWatcherBody>;

export const UpdateWatcherBody = z.object({
  name: z.string().min(1).max(200).optional(),
  config: WatcherConfig.optional(),
  keywords: z.array(ScoringRule).optional(),
  keywords_none: z.array(keywordPattern).optional(),
  min_score: z.number().int().min(0).optional(),
  schedule: WatcherSchedule.optional(),
  // Only active/paused allowed via API; degraded is set by the scheduler
  status: z.enum(['active', 'paused']).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
});
export type UpdateWatcherBody = z.infer<typeof UpdateWatcherBody>;

export const ListWatchersQuery = z.object({
  status: z.enum(['active', 'paused', 'degraded']).optional(),
  kind: WatcherKind.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});
export type ListWatchersQuery = z.infer<typeof ListWatchersQuery>;

// --- Rules engine schemas ---

export const PayloadCondition = z.object({
  path:  z.string().min(1).max(200),
  op:    z.enum(['eq', 'lt', 'lte', 'gt', 'gte', 'contains', 'in', 'not_in']),
  value: z.unknown(),
});
export type PayloadCondition = z.infer<typeof PayloadCondition>;

export const RuleAction = z.enum([
  'auto_approve', 'auto_reject', 'require_n_approvers', 'set_expiry', 'escalate',
]);
export type RuleAction = z.infer<typeof RuleAction>;

// Shared validation for rule outcome_params and kind_pattern — applied to both
// CreateRuleBody and UpdateRuleBody so a malformed PATCH cannot bypass the
// guards that CREATE enforces. Parameters are typed loosely to accept both the
// required-field shape (Create) and the optional-field shape (Update).
function applyRuleOutcomeValidation(
  data: {
    rule_action?: string;
    outcome_params?: Record<string, unknown>;
    kind_pattern?: string;
  },
  ctx: z.RefinementCtx,
): void {
  // Validate outcome_params shape per action type
  if (data.rule_action === 'require_n_approvers') {
    const n = data.outcome_params?.n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 2 || n > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['outcome_params', 'n'],
        message: '"n" must be an integer 2–100 for require_n_approvers',
      });
    }
  }
  if (data.rule_action === 'set_expiry') {
    const ei = data.outcome_params?.expires_in;
    if (typeof ei !== 'number' || !Number.isInteger(ei) || ei < 300 || ei > 30 * 24 * 3600) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['outcome_params', 'expires_in'],
        message: '"expires_in" must be an integer 300–2592000 for set_expiry',
      });
    }
  }
  if (data.rule_action === 'escalate') {
    const channel = data.outcome_params?.channel;
    // Channel is interpolated directly into the ntfy topic URL path; restrict to
    // safe characters to prevent path traversal / URL injection.
    if (typeof channel !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(channel)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['outcome_params', 'channel'],
        message: '"channel" must be 1–64 alphanumeric, underscore, or hyphen characters',
      });
    }
  }
  // kind_pattern glob safety: reject characters that become dangerous regex metacharacters
  // (. is allowed — it's literal in globs and becomes \. after escaping, which is safe).
  if (data.kind_pattern !== undefined && /[+^${}()|[\]\\]/.test(data.kind_pattern.replace(/[*?]/g, ''))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['kind_pattern'],
      message: 'kind_pattern supports only * and ? wildcards; unsafe characters rejected',
    });
  }
}

export const CreateRuleBody = z.object({
  name:               z.string().min(1).max(200),
  priority:           z.number().int().min(1).max(9999).default(100),
  enabled:            z.boolean().default(true),
  // kind_pattern: glob with * and ? wildcards only. Dots are allowed (common in
  // kind names like "email.send") but characters that would become dangerous regex
  // metacharacters (+, ^, $, {, }, (, ), |, [, ], \) are rejected to prevent ReDoS.
  kind_pattern:       z.string().min(1).max(100).default('*'),
  payload_conditions: z.array(PayloadCondition).max(20).default([]),
  target_url_hosts:   z.array(z.string().min(1).max(253)).max(50).default([]),
  rule_action:        RuleAction,
  outcome_params:     z.record(z.unknown()).default({}),
}).superRefine(applyRuleOutcomeValidation);
export type CreateRuleBody = z.infer<typeof CreateRuleBody>;

export const UpdateRuleBody = z.object({
  name:               z.string().min(1).max(200).optional(),
  priority:           z.number().int().min(1).max(9999).optional(),
  enabled:            z.boolean().optional(),
  kind_pattern:       z.string().min(1).max(100).optional(),
  payload_conditions: z.array(PayloadCondition).max(20).optional(),
  target_url_hosts:   z.array(z.string().min(1).max(253)).max(50).optional(),
  rule_action:        RuleAction.optional(),
  outcome_params:     z.record(z.unknown()).optional(),
}).superRefine(applyRuleOutcomeValidation);
export type UpdateRuleBody = z.infer<typeof UpdateRuleBody>;

// ---------------------------------------------------------------------------
// Notification channel schemas
// ---------------------------------------------------------------------------

/** A Slack member ID: U… in most workspaces, W… for Enterprise Grid users. */
export const SLACK_USER_ID = /^[UW][A-Z0-9]{6,}$/;

export const SlackConfig = z.object({
  // Incoming-webhook URL — required when approval_mode is false (plain delivery).
  url: httpUrlPublic('Slack webhook URL').optional(),
  // Bot User OAuth Token (xoxb-...) — required when approval_mode is true.
  bot_token: z.string().regex(/^xoxb-/, 'Invalid Slack bot token format (must start with xoxb-)').optional(),
  // Slack channel or group ID — required when approval_mode is true.
  channel_id: z.string().regex(/^[CG][A-Z0-9]{6,}$/, 'Invalid Slack channel ID (must start with C or G)').optional(),
  // Slack app Signing Secret — required when approval_mode is true.
  signing_secret: z.string().min(16).max(256).optional(),
  // When true, sends interactive Approve/Reject buttons instead of plain link.
  approval_mode: z.boolean().default(false),
  // Shared official app install (OAuth "Add to Slack"): team/channel identity +
  // per-channel button_secret replace the BYO-app channel_id/signing_secret pair.
  shared_app: z.boolean().optional(),
  team_id: z.string().regex(/^T[A-Z0-9]{6,}$/, 'Invalid Slack team ID (must start with T)').optional(),
  team_name: z.string().max(200).optional(),
  slack_channel_id: z.string().regex(/^[CG][A-Z0-9]{6,}$/, 'Invalid Slack channel ID (must start with C or G)').optional(),
  slack_channel_name: z.string().max(200).optional(),
  button_secret: z.string().min(16).max(256).optional(),
  // Slack user IDs allowed to click the approval buttons. Required when
  // approval_mode is true. Max 50.
  allowed_approver_slack_user_ids: z.array(
    z.string().regex(SLACK_USER_ID, 'Invalid Slack user ID (must start with U or W)'),
  ).max(50).default([]),
}).superRefine((d, ctx) => {
  if (d.shared_app) {
    // Shared-app channels are created by the OAuth callback with the person who
    // connected Slack as the only approver; others are added via PATCH. An empty
    // list is still valid: then every click is refused (fail-closed).
    if (!d.bot_token) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bot_token'], message: 'bot_token is required for shared_app channels' });
    }
    if (!d.team_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['team_id'], message: 'team_id is required for shared_app channels' });
    }
    if (!d.slack_channel_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['slack_channel_id'], message: 'slack_channel_id is required for shared_app channels' });
    }
    if (!d.button_secret) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['button_secret'], message: 'button_secret is required for shared_app channels' });
    }
    return;
  }
  if (d.approval_mode) {
    if (!d.bot_token) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bot_token'], message: 'bot_token is required when approval_mode is true' });
    }
    if (!d.channel_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['channel_id'], message: 'channel_id is required when approval_mode is true' });
    }
    if (!d.signing_secret) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signing_secret'], message: 'signing_secret is required when approval_mode is true' });
    }
    if (d.allowed_approver_slack_user_ids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowed_approver_slack_user_ids'],
        message: 'approval_mode is enabled but allowed_approver_slack_user_ids is empty — no one can approve',
      });
    }
  } else {
    if (!d.url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'url is required when approval_mode is false' });
    }
  }
});
export type SlackConfig = z.infer<typeof SlackConfig>;

export const DiscordConfig = z.object({
  // Webhook URL — required when approval_mode is false (plain delivery).
  url: httpUrlPublic('Discord webhook URL').optional(),
  // Discord bot token (MT... format) — required when approval_mode is true.
  bot_token: z.string().min(1).optional(),
  // Discord snowflake application ID — for documentation/setup only.
  application_id: z.string().regex(/^\d+$/, 'Invalid Discord application ID (must be numeric snowflake)').optional(),
  // 64-char hex Ed25519 public key from Discord Developer Portal.
  // Required when approval_mode is true.
  public_key: z.string().regex(/^[0-9a-f]{64}$/, 'Invalid Discord public key (must be 64 lowercase hex chars)').optional(),
  // Discord channel snowflake ID — required when approval_mode is true.
  channel_id: z.string().regex(/^\d+$/, 'Invalid Discord channel ID (must be numeric snowflake)').optional(),
  // Per-channel HMAC secret for signing button custom_id values. Auto-generated
  // (32 random bytes hex) at channel-create time when approval_mode is true
  // and this field is omitted.
  hmac_secret: z.string().min(16).max(256).optional(),
  // When true, sends interactive Approve/Reject buttons instead of plain link.
  approval_mode: z.boolean().default(false),
  // Discord user IDs (numeric snowflakes) allowed to click the approval buttons.
  // Required when approval_mode is true. Max 50.
  allowed_approver_discord_user_ids: z.array(
    z.string().regex(/^\d+$/, 'Invalid Discord user ID (must be numeric snowflake)'),
  ).max(50).default([]),
}).superRefine((d, ctx) => {
  if (d.approval_mode) {
    if (!d.bot_token) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bot_token'], message: 'bot_token is required when approval_mode is true' });
    }
    if (!d.public_key) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['public_key'], message: 'public_key is required when approval_mode is true' });
    }
    if (!d.channel_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['channel_id'], message: 'channel_id is required when approval_mode is true' });
    }
    if (d.allowed_approver_discord_user_ids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowed_approver_discord_user_ids'],
        message: 'approval_mode is enabled but allowed_approver_discord_user_ids is empty — no one can approve',
      });
    }
  } else {
    if (!d.url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'url is required when approval_mode is false' });
    }
  }
});
export type DiscordConfig = z.infer<typeof DiscordConfig>;

export const TelegramConfig = z.object({
  // Validated against Telegram's format to prevent URL path injection when
  // the token is interpolated into the API URL server-side.
  bot_token: z.string().regex(/^\d+:[A-Za-z0-9_-]+$/, 'Invalid Telegram bot token format'),
  // chat_id is not a secret and returned as-is.
  chat_id: z.string().min(1).max(50),
  // When true, single-action sends include inline Approve/Reject buttons.
  // Digest batches always fall back to plain notifications.
  approval_mode: z.boolean().default(false),
  // Telegram numeric user IDs allowed to tap the buttons. Required when
  // approval_mode is true (validated in superRefine). Max 50.
  allowed_approver_user_ids: z.array(z.number().int().positive()).max(50).default([]),
  // Per-channel secret for HMAC-signing button payloads and deriving the
  // Telegram webhook secret_token. Auto-generated (32 random bytes) at
  // channel-create time when approval_mode is true and this field is omitted.
  // Must be 16–256 chars; treated as a secret in all API responses.
  hmac_secret: z.string().min(16).max(256).optional(),
}).superRefine((d, ctx) => {
  if (d.approval_mode && d.allowed_approver_user_ids.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['allowed_approver_user_ids'],
      message: 'approval_mode is enabled but allowed_approver_user_ids is empty — no one can approve',
    });
  }
});
export type TelegramConfig = z.infer<typeof TelegramConfig>;

export const NtfyConfig = z.object({
  url: httpUrlPublic('ntfy server URL'),
  // Topic validated against /^[A-Za-z0-9_/-]{1,64}$/ — same constraint as the
  // existing notifyNtfy — to prevent path traversal when assembling {url}/{topic}.
  topic: z.string().regex(/^[A-Za-z0-9_/-]{1,64}$/, 'Topic must be 1–64 alphanumeric/underscore/hyphen/slash chars'),
});
export type NtfyConfig = z.infer<typeof NtfyConfig>;

export const EmailConfig = z.object({
  address: z.string().email(),
});
export type EmailConfig = z.infer<typeof EmailConfig>;

export const WebhookConfig = z.object({
  url: httpUrlPublic('webhook URL'),
  // hmac_secret is optional; when provided it must be 16–256 chars.
  hmac_secret: z.string().min(16).max(256).optional(),
});
export type WebhookConfig = z.infer<typeof WebhookConfig>;

export const ChannelType = z.enum(['slack', 'discord', 'telegram', 'ntfy', 'email', 'webhook']);
export type ChannelType = z.infer<typeof ChannelType>;

export const CreateChannelBody = z.object({
  name:             z.string().min(1).max(200),
  type:             ChannelType,
  config:           z.record(z.unknown()),
  enabled:          z.boolean().default(true),
  // Digest window: coalesce notifications within this window. 10–3600 s.
  digest_window_sec: z.number().int().min(10).max(3600).default(60),
});
export type CreateChannelBody = z.infer<typeof CreateChannelBody>;

export const UpdateChannelBody = z.object({
  name:             z.string().min(1).max(200).optional(),
  config:           z.record(z.unknown()).optional(),
  enabled:          z.boolean().optional(),
  digest_window_sec: z.number().int().min(10).max(3600).optional(),
});
export type UpdateChannelBody = z.infer<typeof UpdateChannelBody>;

// ---------------------------------------------------------------------------
// Audit log schemas
// ---------------------------------------------------------------------------

export const AuditListQuery = z.object({
  // Exact event name (e.g. 'action.approved') or dot-prefix (e.g. 'action.')
  // to match all events in that namespace.
  type:      z.string().max(100).optional(),
  actor:     z.string().max(200).optional(),
  // Matches action_id, or json_extract(data, '$.rule_id'), '$.channel_id',
  // '$.watcher_id' — covers all entity types via a single param.
  entity_id: z.string().max(200).optional(),
  since:     z.coerce.number().int().optional(),
  until:     z.coerce.number().int().optional(),
  limit:     z.coerce.number().int().min(1).max(200).default(50),
  cursor:    z.string().optional(),
});
export type AuditListQuery = z.infer<typeof AuditListQuery>;

export const AuditExportQuery = z.object({
  type:      z.string().max(100).optional(),
  actor:     z.string().max(200).optional(),
  entity_id: z.string().max(200).optional(),
  since:     z.coerce.number().int().optional(),
  until:     z.coerce.number().int().optional(),
  format:    z.enum(['json', 'csv']).default('json'),
});
export type AuditExportQuery = z.infer<typeof AuditExportQuery>;
