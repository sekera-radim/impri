import Database from 'better-sqlite3';
import { randomBytes, createHash } from 'node:crypto';

export type Db = Database.Database;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  webhook_secret         TEXT,
  timezone               TEXT NOT NULL DEFAULT 'UTC',
  tier                   TEXT NOT NULL DEFAULT 'free',
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  subscription_status    TEXT,
  current_period_end     INTEGER,
  -- Site-relative path of the impri.dev page the sign-up link was on (e.g.
  -- "/docs/quickstart"), so we can tell which pages bring sign-ups. Set once
  -- at signup from an unauthenticated, attacker-controlled request body —
  -- sanitizeSignupSrc() in auth.ts is the only writer, never raw user input.
  -- Nullable: most rows predate this column, and a sign-up with no/invalid
  -- src is intentionally recorded as NULL, never an error (see signup.ts).
  signup_src             TEXT,
  signup_ref             TEXT,
  created_at             INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  key_hash     TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  name         TEXT NOT NULL,
  scopes       TEXT NOT NULL DEFAULT '[]',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys(key_prefix);

CREATE TABLE IF NOT EXISTS actions (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  kind            TEXT NOT NULL,
  title           TEXT NOT NULL,
  preview         TEXT NOT NULL,
  payload         TEXT,
  target_url      TEXT,
  callback_url    TEXT,
  expires_at      INTEGER,
  idempotency_key TEXT,
  editable        TEXT NOT NULL DEFAULT '[]',
  status          TEXT NOT NULL DEFAULT 'pending',
  preview_hash    TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  idempotent      INTEGER,
  undo            TEXT,
  result_payload  TEXT,
  request_hash    TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_actions_idempotency
  ON actions(project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_actions_project_status ON actions(project_id, status);
CREATE INDEX IF NOT EXISTS idx_actions_expires
  ON actions(expires_at)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS decisions (
  id            TEXT PRIMARY KEY,
  action_id     TEXT NOT NULL REFERENCES actions(id),
  verdict       TEXT NOT NULL,
  decided_by    TEXT,
  decided_at    INTEGER NOT NULL,
  channel       TEXT,
  final_preview TEXT,
  diff          TEXT,
  comment       TEXT,
  UNIQUE(action_id)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id               TEXT PRIMARY KEY,
  action_id        TEXT NOT NULL REFERENCES actions(id),
  callback_url     TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  attempt          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER,
  last_attempt_at  INTEGER,
  last_status_code INTEGER,
  last_error       TEXT,
  created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries(next_attempt_at)
  WHERE status IN ('pending', 'retry');

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  action_id  TEXT,
  event      TEXT NOT NULL,
  actor      TEXT,
  ip         TEXT,
  channel    TEXT,
  data       TEXT,
  created_at INTEGER NOT NULL
);

-- PII (request IP) is kept apart from the immutable audit trail so it can be
-- pruned/erased (GDPR art. 17) without rewriting audit history. PLAYBOOK F.
CREATE TABLE IF NOT EXISTS pii_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  action_id  TEXT,
  event      TEXT NOT NULL,
  ip         TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pii_log_created ON pii_log(created_at);

-- Web-push (VAPID) subscriptions per project. endpoint is the unique browser
-- push endpoint; keys are the client's p256dh/auth for payload encryption.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_subs_project ON push_subscriptions(project_id);

-- Persistent fixed-window rate limiter (survives restart; shared across a
-- single instance). Bucket = floor(now/60). PLAYBOOK F.
CREATE TABLE IF NOT EXISTS rate_limits (
  key_id       TEXT NOT NULL,
  route        TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, route, window_start)
);

CREATE TABLE IF NOT EXISTS watchers (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  config         TEXT NOT NULL,
  keywords       TEXT NOT NULL DEFAULT '[]',
  keywords_none  TEXT NOT NULL DEFAULT '[]',
  min_score      INTEGER NOT NULL DEFAULT 1,
  schedule       TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  fail_count     INTEGER NOT NULL DEFAULT 0,
  degraded_since INTEGER,
  last_error     TEXT,
  first_run_done INTEGER NOT NULL DEFAULT 0,
  last_run_at    INTEGER,
  next_run_at    INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  -- Timestamp since the project's monthly approvals quota has been blocking
  -- this watcher's publishing, independent of whether any particular run
  -- finds a new match to hold back — reflects "is the quota still reached",
  -- not "did this tick find something". Set once when the quota is first
  -- reached and left unchanged on every later run while it stays reached
  -- (it answers "since when", not "last checked"); cleared the moment the
  -- quota is no longer reached. Baseline and fetch-error runs leave it
  -- untouched (they never re-evaluate the quota). Deliberately separate
  -- from fail_count/last_error/degraded_since — a full quota is not a fetch
  -- failure and must never trigger backoff, auto-disable, or alerting
  -- (QA 2026-10-30).
  quota_paused_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_watchers_project ON watchers(project_id);
CREATE INDEX IF NOT EXISTS idx_watchers_due
  ON watchers(next_run_at, status)
  WHERE status IN ('active', 'degraded');

CREATE TABLE IF NOT EXISTS watcher_items (
  id          TEXT PRIMARY KEY,
  watcher_id  TEXT NOT NULL REFERENCES watchers(id),
  item_hash   TEXT NOT NULL,
  url         TEXT,
  title       TEXT,
  size_bytes  INTEGER,
  first_seen  INTEGER NOT NULL,
  UNIQUE(watcher_id, item_hash)
);

CREATE INDEX IF NOT EXISTS idx_watcher_items_watcher ON watcher_items(watcher_id, first_seen);

CREATE TABLE IF NOT EXISTS approval_rules (
  id               TEXT    PRIMARY KEY,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  name             TEXT    NOT NULL,
  priority         INTEGER NOT NULL DEFAULT 100,
  enabled          INTEGER NOT NULL DEFAULT 1,

  -- Conditions (all AND-combined; empty/default = wildcard)
  kind_pattern          TEXT NOT NULL DEFAULT '*',
  payload_conditions    TEXT NOT NULL DEFAULT '[]',   -- JSON array of {path,op,value}
  target_url_hosts      TEXT NOT NULL DEFAULT '[]',   -- JSON array of exact hostnames

  -- Outcome
  rule_action      TEXT    NOT NULL,    -- auto_approve | auto_reject | require_n_approvers | set_expiry | escalate
  outcome_params   TEXT    NOT NULL DEFAULT '{}',     -- JSON, action-specific

  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approval_rules_project_priority
  ON approval_rules(project_id, priority)
  WHERE enabled = 1;

CREATE TABLE IF NOT EXISTS notification_channels (
  id                TEXT    PRIMARY KEY,
  project_id        TEXT    NOT NULL REFERENCES projects(id),
  name              TEXT    NOT NULL,
  type              TEXT    NOT NULL
                            CHECK(type IN ('slack','discord','telegram','ntfy','email','webhook')),
  enabled           INTEGER NOT NULL DEFAULT 1,
  config            TEXT    NOT NULL DEFAULT '{}',
  digest_window_sec INTEGER NOT NULL DEFAULT 60,
  last_fired_at     INTEGER,
  digest_queue      TEXT    NOT NULL DEFAULT '[]',
  fail_count        INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  -- Email channels only: the address must be confirmed via a link before
  -- anything but the confirmation email is sent to it (see email-verification.ts).
  verified_at       INTEGER,
  verify_token_hash TEXT,
  verify_sent_at    INTEGER,
  verify_attempted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_notification_channels_project
  ON notification_channels(project_id)
  WHERE enabled = 1;

CREATE INDEX IF NOT EXISTS idx_notification_channels_digest_due
  ON notification_channels(last_fired_at)
  WHERE enabled = 1 AND digest_queue != '[]';

-- Every email Impri sends to a project-supplied address, kept ~2 days so the
-- per-address / per-project limits can be counted over a rolling 24 h window.
-- Addresses are stored as sha256 only.
CREATE TABLE IF NOT EXISTS email_sends (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   TEXT    NOT NULL,
  channel_id   TEXT,
  kind         TEXT    NOT NULL CHECK(kind IN ('verify','notify')),
  address_hash TEXT    NOT NULL,
  sent_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_sends_address
  ON email_sends(address_hash, kind, sent_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_project
  ON email_sends(project_id, kind, sent_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_sent_at
  ON email_sends(sent_at);

CREATE TABLE IF NOT EXISTS feedback (
  id         TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  message    TEXT NOT NULL,
  rating     INTEGER,
  contact    TEXT,
  context    TEXT,
  created_at INTEGER NOT NULL
);

-- AppSumo lifetime-deal licenses (Licensing API v2, see src/appsumo.ts).
-- The license -> project link lives only here; projects.tier is derived from
-- it (routes/appsumo.ts syncProjectFromLicense), never set independently.
-- tier is AppSumo's raw tier number, so a tier we do not sell is still
-- recorded as received. Event times are AppSumo's created_at, epoch ms.
CREATE TABLE IF NOT EXISTS appsumo_licenses (
  license_key           TEXT PRIMARY KEY,
  project_id            TEXT REFERENCES projects(id),
  tier                  INTEGER,
  status                TEXT NOT NULL CHECK(status IN ('inactive','active','deactivated')),
  prev_license_key      TEXT,
  last_event_created_at INTEGER,
  last_event_rank       INTEGER,
  is_test               INTEGER NOT NULL DEFAULT 0,
  claim_token_hash      TEXT,
  claim_expires_at      INTEGER,
  claimed_at            INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

-- One live license per project; a refunded (deactivated) one stays linked
-- for history and does not block a new one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_appsumo_licenses_project
  ON appsumo_licenses(project_id)
  WHERE project_id IS NOT NULL AND status != 'deactivated';
CREATE UNIQUE INDEX IF NOT EXISTS idx_appsumo_licenses_claim
  ON appsumo_licenses(claim_token_hash)
  WHERE claim_token_hash IS NOT NULL;

-- Dedupe log of AppSumo webhook deliveries: AppSumo retries a delivery up to
-- 5 times, and the same (license_key, event, created_at) must apply once.
CREATE TABLE IF NOT EXISTS appsumo_webhook_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  license_key      TEXT    NOT NULL,
  event            TEXT    NOT NULL,
  event_created_at INTEGER NOT NULL,
  is_test          INTEGER NOT NULL DEFAULT 0,
  outcome          TEXT    NOT NULL CHECK(outcome IN ('applied','stale','ignored')),
  reason           TEXT,
  received_at      INTEGER NOT NULL,
  UNIQUE(license_key, event, event_created_at)
);
`;

// Idempotent column adds for DBs created before these columns existed.
// CREATE TABLE IF NOT EXISTS never alters an existing table, so evolving
// columns need explicit ALTERs guarded by PRAGMA table_info.
function migrate(db: Db): void {
  const columns = (table: string): Set<string> =>
    new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));

  const project = columns('projects');
  if (!project.has('webhook_secret')) db.exec('ALTER TABLE projects ADD COLUMN webhook_secret TEXT');
  if (!project.has('timezone')) db.exec("ALTER TABLE projects ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'");
  if (!project.has('tier')) db.exec("ALTER TABLE projects ADD COLUMN tier TEXT NOT NULL DEFAULT 'free'");
  if (!project.has('stripe_customer_id')) db.exec('ALTER TABLE projects ADD COLUMN stripe_customer_id TEXT');
  if (!project.has('stripe_subscription_id')) db.exec('ALTER TABLE projects ADD COLUMN stripe_subscription_id TEXT');
  if (!project.has('subscription_status')) db.exec('ALTER TABLE projects ADD COLUMN subscription_status TEXT');
  if (!project.has('current_period_end')) db.exec('ALTER TABLE projects ADD COLUMN current_period_end INTEGER');
  if (!project.has('signup_src')) db.exec('ALTER TABLE projects ADD COLUMN signup_src TEXT');
  if (!project.has('signup_ref')) db.exec('ALTER TABLE projects ADD COLUMN signup_ref TEXT');

  if (!columns('watcher_items').has('size_bytes')) {
    db.exec('ALTER TABLE watcher_items ADD COLUMN size_bytes INTEGER');
  }

  if (!columns('decisions').has('comment')) {
    db.exec('ALTER TABLE decisions ADD COLUMN comment TEXT');
  }

  // approval_rules — rules engine (additive; CREATE TABLE IF NOT EXISTS in SCHEMA_SQL
  // handles new DBs; this guard handles existing DBs that predate this table).
  const hasRulesTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='approval_rules'",
  ).get();
  if (!hasRulesTable) {
    db.exec(`
      CREATE TABLE approval_rules (
        id               TEXT    PRIMARY KEY,
        project_id       TEXT    NOT NULL REFERENCES projects(id),
        name             TEXT    NOT NULL,
        priority         INTEGER NOT NULL DEFAULT 100,
        enabled          INTEGER NOT NULL DEFAULT 1,
        kind_pattern          TEXT NOT NULL DEFAULT '*',
        payload_conditions    TEXT NOT NULL DEFAULT '[]',
        target_url_hosts      TEXT NOT NULL DEFAULT '[]',
        rule_action      TEXT    NOT NULL,
        outcome_params   TEXT    NOT NULL DEFAULT '{}',
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );
      CREATE INDEX idx_approval_rules_project_priority
        ON approval_rules(project_id, priority)
        WHERE enabled = 1;
    `);
  }

  // notification_channels — per-project outbound notification channels.
  // CREATE TABLE IF NOT EXISTS in SCHEMA_SQL handles new DBs; this guard
  // handles existing DBs that predate this table.
  const hasChannelsTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='notification_channels'",
  ).get();
  if (!hasChannelsTable) {
    db.exec(`
      CREATE TABLE notification_channels (
        id                TEXT    PRIMARY KEY,
        project_id        TEXT    NOT NULL REFERENCES projects(id),
        name              TEXT    NOT NULL,
        type              TEXT    NOT NULL
                                  CHECK(type IN ('slack','discord','telegram','ntfy','email','webhook')),
        enabled           INTEGER NOT NULL DEFAULT 1,
        config            TEXT    NOT NULL DEFAULT '{}',
        digest_window_sec INTEGER NOT NULL DEFAULT 60,
        last_fired_at     INTEGER,
        digest_queue      TEXT    NOT NULL DEFAULT '[]',
        fail_count        INTEGER NOT NULL DEFAULT 0,
        last_error        TEXT,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX idx_notification_channels_project
        ON notification_channels(project_id)
        WHERE enabled = 1;
      CREATE INDEX idx_notification_channels_digest_due
        ON notification_channels(last_fired_at)
        WHERE enabled = 1 AND digest_queue != '[]';
    `);
  }

  // Email address verification. Existing email channels start unverified on
  // purpose: an address nobody confirmed must not receive notifications.
  const channelCols = columns('notification_channels');
  if (!channelCols.has('verified_at')) {
    db.exec('ALTER TABLE notification_channels ADD COLUMN verified_at INTEGER');
  }
  if (!channelCols.has('verify_token_hash')) {
    db.exec('ALTER TABLE notification_channels ADD COLUMN verify_token_hash TEXT');
  }
  if (!channelCols.has('verify_sent_at')) {
    db.exec('ALTER TABLE notification_channels ADD COLUMN verify_sent_at INTEGER');
  }
  if (!channelCols.has('verify_attempted_at')) {
    db.exec('ALTER TABLE notification_channels ADD COLUMN verify_attempted_at INTEGER');
  }
  // Created here, not in SCHEMA_SQL: on an existing DB SCHEMA_SQL runs before
  // the columns above exist, so the index would fail to build.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_channels_verify_token
      ON notification_channels(verify_token_hash)
      WHERE verify_token_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_notification_channels_verify_pending
      ON notification_channels(created_at)
      WHERE type = 'email' AND enabled = 1 AND verified_at IS NULL AND verify_sent_at IS NULL
        AND verify_attempted_at IS NULL;
  `);

  if (!columns('watchers').has('color')) {
    db.exec('ALTER TABLE watchers ADD COLUMN color TEXT');
  }
  if (!columns('watchers').has('quota_paused_at')) {
    db.exec('ALTER TABLE watchers ADD COLUMN quota_paused_at INTEGER');
  }

  const action = columns('actions');
  if (!action.has('color')) {
    db.exec('ALTER TABLE actions ADD COLUMN color TEXT');
  }
  // Feature additions (backward-compatible; absent = existing behavior unchanged).
  if (!action.has('idempotent')) {
    db.exec('ALTER TABLE actions ADD COLUMN idempotent INTEGER');
  }
  if (!action.has('undo')) {
    db.exec('ALTER TABLE actions ADD COLUMN undo TEXT');
  }
  if (!action.has('result_payload')) {
    db.exec('ALTER TABLE actions ADD COLUMN result_payload TEXT');
  }
  // What was asked for under an idempotency key; null on rows older than the check.
  if (!action.has('request_hash')) {
    db.exec('ALTER TABLE actions ADD COLUMN request_hash TEXT');
  }

  // Approval mode switched on by an edit used to leave the channel without the secret its buttons
  // are signed with. Such a channel never worked safely; now it gets one (a Telegram webhook has to
  // be registered again to learn it).
  const unsigned = db.prepare(
    `SELECT id, config FROM notification_channels
      WHERE type IN ('telegram', 'discord') AND json_extract(config, '$.approval_mode') = 1
        AND length(coalesce(json_extract(config, '$.hmac_secret'), '')) < 16`,
  ).all() as { id: string; config: string }[];
  for (const row of unsigned) {
    const config = { ...(JSON.parse(row.config) as Record<string, unknown>), hmac_secret: randomBytes(32).toString('hex') };
    db.prepare('UPDATE notification_channels SET config = ? WHERE id = ?').run(JSON.stringify(config), row.id);
  }

  // Account recovery code hash — nullable; existing projects get it via
  // POST /v1/recovery-code once the user sets one from the dashboard.
  if (!project.has('recovery_hash')) {
    db.exec('ALTER TABLE projects ADD COLUMN recovery_hash TEXT');
  }
}

export function createDb(path: string): Db {
  const db = new Database(path);
  db.exec(SCHEMA_SQL);
  migrate(db);
  return db;
}

/** "?, ?, ?" for an `IN (...)` list of these values — bound as parameters, never inlined. */
export function sqlPlaceholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function genId(prefix: string): string {
  return prefix + randomBytes(16).toString('base64url');
}

export function hashContent(...parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

/** JSON with sorted keys, so the same request hashes the same however its keys were ordered. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v) ?? 'null';
}

// Opaque keyset pagination cursor: "<created_at>.<id>" base64url-encoded.
// Composite so two rows in the same second are never skipped or duplicated.
export function encodeCursor(createdAt: number, id: string): string {
  return Buffer.from(`${createdAt}.${id}`, 'utf-8').toString('base64url');
}
export function decodeCursor(cursor: string): [number, string] {
  const raw = Buffer.from(cursor, 'base64url').toString('utf-8');
  const dot = raw.indexOf('.');
  if (dot === -1) return [Number(raw) || 0, '￿']; // tolerate legacy ts-only cursor
  return [Number(raw.slice(0, dot)) || 0, raw.slice(dot + 1)];
}
