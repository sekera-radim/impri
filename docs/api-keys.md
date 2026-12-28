# API Keys

Every request to the Impri API is authenticated with a Bearer token that looks like `im_<base64url>`. Keys are project-scoped, have one or more scopes, and are stored as argon2 hashes — the raw value is shown **exactly once** at creation and never stored in plain text.

---

## Scopes

| Scope | What it unlocks |
|-------|----------------|
| `propose` | Submit actions, read them and report the result (`POST /v1/actions`, `GET /v1/actions`, `GET /v1/actions/:id`, `POST /v1/actions/:id/result`). **Cannot approve or reject**: the decision endpoints answer `403`. It sees every action in the project and can report a result on any approved one, not only its own, and an admin's [`auto_approve` rule](rules.md) applies to its actions as to any other. |
| `actions` | Everything in `propose`, plus deciding (`POST /v1/actions/:id/decision`, `POST /v1/actions/bulk-decision`) and web push subscribe/unsubscribe. |
| `watch` | Manage watchers and presets (`POST/GET/PATCH/DELETE /v1/watchers`, `GET /v1/watcher-presets`, `POST /v1/watchers/from-preset`). |
| `admin` | Key management, project settings, rules, notification channels, audit log, billing, GDPR export/erase. **Implies `propose`, `actions` and `watch`.** |

Use the narrowest scope for each purpose:

- Agents that submit actions and wait for the decision → `propose`
- A client that decides on a person's behalf, or a test harness that plays the reviewer → `actions`
- Watcher management scripts → `watch`
- Admin tooling, dashboards, or CLI sessions → `admin`

Give an agent a `propose` key. A key with `actions` can approve the cards it created, so an agent that can read its own key (a shell, a generic HTTP tool) could approve its own request. Keys created before `propose` existed keep working unchanged; to tighten one, create a `propose` key, switch the agent to it and revoke the old key.

---

## Bootstrap key

On the very first server start, Impri prints a bootstrap admin key and project ID to stdout:

```
[impri] Bootstrap complete.
  project: prj_...
  admin key: im_...   ← copy this now; it is printed once
```

The raw key value is shown once and never again. Store it immediately. If you lose it, create a new key via the web inbox settings or the CLI.

---

## API reference

All key endpoints require the **`admin`** scope.

### `POST /v1/keys` — create a key

```http
POST /v1/keys HTTP/1.1
Authorization: Bearer im_...
Content-Type: application/json

{
  "name": "CI deploy key",
  "scopes": ["propose"]
}
```

`name`: human-readable label (required). `scopes`: one or more of `"propose"`, `"actions"`, `"watch"`, `"admin"` (required).

Response `201`:

```json
{
  "id":         "key_abc123",
  "name":       "CI deploy key",
  "key":        "im_...",
  "prefix":     "im_A1B2C3D4",
  "scopes":     ["propose"],
  "project_id": "prj_...",
  "created_at": 1720000000,
  "note":       "Store this key securely — it will not be shown again."
}
```

The `key` field contains the raw `im_...` value. **This is the only time it is returned.** Save it to a secrets manager or environment variable immediately. Only `prefix` (first 16 characters) is stored after this point.

A project can create at most 10 keys a minute; more answer `429` with `Retry-After: 60`.

A `key.created` audit event is recorded (stores key ID, name, scopes — never the raw value).

---

### `GET /v1/keys` — list keys

```http
GET /v1/keys HTTP/1.1
Authorization: Bearer im_...
```

Response:

```json
{
  "items": [
    {
      "id":          "key_abc123",
      "project_id":  "prj_...",
      "prefix":      "im_A1B2C3D4",
      "name":        "CI deploy key",
      "scopes":      ["actions"],
      "created_at":  1720000000,
      "last_used_at": 1720100000,
      "revoked":     false
    }
  ]
}
```

Revoked keys are included in the list with `"revoked": true`. Raw key values are never returned.

---

### `DELETE /v1/keys/:id` — revoke a key

```http
DELETE /v1/keys/key_abc123 HTTP/1.1
Authorization: Bearer im_...
```

Returns `204 No Content`. The key is permanently invalidated — subsequent requests using it receive `401`. A `key.revoked` audit event is recorded.

Returns `404` if the key does not exist, already has been revoked, or belongs to a different project.

---

## Key lifecycle

```
Created (raw key shown once)
  → In use (last_used_at updated on each request)
  → Revoked (DELETE /v1/keys/:id)
```

There is no "suspend" state — keys are either active or permanently revoked. To rotate, create a new key, update your deployments, then revoke the old one.

---

## Security notes

- Keys are 256-bit random values stored only as **SHA-256** hashes (keys created before 28 December 2026: argon2 until their next use). Even with full database access, the raw key cannot be recovered.
- The prefix (`im_A1B2C3D4`) is stored in plain text for display purposes only — it is not enough to authenticate.
- Every key creation and revocation is recorded in the audit log with the acting key's ID.
- Key material never appears in audit log rows, notification channel config, or error responses.
- The `admin` scope gives full control of the project — including the ability to create new admin keys. Treat admin keys with the same care as database credentials.

---

## CLI

```bash
impri keys list                            # list all keys
impri keys create --name "bot" --scopes propose
impri keys revoke key_abc123 [--yes]      # skip confirmation prompt with --yes
```

See [CLI reference](cli.md) for full options.
