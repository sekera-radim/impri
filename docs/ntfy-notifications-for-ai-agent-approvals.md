# ntfy Notifications for AI Agent Approvals

Get an ntfy push for every AI agent action waiting in Impri: channel setup, a write-only self-hosted topic, digests, and why approve buttons leak a key.

Everything below was run against a local Impri server built from the repository and ntfy in Docker: 2.38.1 on 2026-11-24, the button test with 2.41.0 on 2027-01-02. The messages quoted are the ones ntfy stored.

---

## What reaches the phone

Your agent doesn't change: it creates actions with `POST /v1/actions`, and every enabled channel of the project fires when a new action is `pending`. An ntfy channel sends:

| Event | ntfy title | Tags | Tapping it opens |
|---|---|---|---|
| One pending action | the action's `title` | `impri`, the action's `kind` | the action in the inbox (`/inbox/<id>`) |
| Several inside the digest window | `3 actions pending your approval: A, B, C` (`+N more` after three) | `impri`, `action.pending` | the inbox list |
| Action approved or rejected by a [rule](rules.md) | nothing | | |
| Decision or expiry | nothing (that's what [webhooks](webhooks.md) are for) | | |

The body repeats the title after `New action pending:`, priority is ntfy's default (3), and the tap target comes from ntfy's `Click` header. There are no approve or reject buttons: you decide in the inbox.

---

## Why there are no approve buttons

ntfy can put buttons on a notification: an `http` action makes the phone send a request when you tap it. An Approve button has to carry a key that can decide, so we built the obvious version, a relay that posts each pending action with buttons calling `POST /v1/actions/<id>/decision` with an `actions`-scope key in `Authorization`, and read the topic as a stranger who knows only its name.

| What we tried | Result |
|---|---|
| Poll the topic knowing only its name (`/<topic>/json?poll=1`) | the message came back with each button's `url`, `headers` and `body`: the whole key |
| List pending actions with that key | every pending action in the project, with titles |
| Approve a different action, a production deploy | `200` |
| Create a new action with the key, then approve it | `201`, then `200` |
| Create another key with it | `403` (needs `admin`) |
| Publish with `Cache: no` | a later poll got nothing; a subscriber already connected still got the key |

The key isn't tied to the button's action: it decides every action in the project, and an `actions` key may also propose, so whoever reads it can approve their own requests. ntfy keeps messages 12 hours by default (`cache-duration`), and on `ntfy.sh` the topic name is the only lock. A `propose` key can't stand in: the decision endpoint answers it with `403`. And if the relay is your agent, the agent now holds a key that approves its own actions.

So the tap opens the action in the inbox, where you decide signed in. To decide from the notification, use [Telegram approval](telegram-approval.md), or Slack or Discord in approval mode: the press comes back through the platform, Impri checks its signature and your list of allowed approvers, and no key travels in the message.

---

## Create the channel

In the inbox, open the **Notifications** tab and choose **Add channel** → ntfy, or use the API with an `admin`-scope key:

```bash
TOPIC="impri-approvals-$(openssl rand -hex 8)"

curl -s -X POST https://api.impri.dev/v1/notification-channels \
  -H "Authorization: Bearer $IMPRI_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"Phone\", \"type\": \"ntfy\",
       \"config\": {\"url\": \"https://ntfy.sh\", \"topic\": \"$TOPIC\"},
       \"digest_window_sec\": 60}"

# then: POST /v1/notification-channels/<id>/test  ->  {"ok":true}
```

Subscribe to the same topic in the ntfy app. ntfy topic names are up to 64 letters, digits, `_` and `-`; Impri also accepts `/`, but ntfy doesn't, so leave it out. On `ntfy.sh` anyone who knows a topic name can read it and post to it, so the random suffix is what keeps strangers out.

---

## A private ntfy server: write-only for Impri

Impri's ntfy channel sends no credentials, and the URL can't carry them: `http://user:pass@host` fails with "Request cannot be constructed from a URL that includes credentials", and `https://host/?auth=…` gets `ntfy HTTP 500`, because Impri appends the topic to the URL and it ends up inside the query string. So the topic has to accept anonymous writes. On your own server, deny everything by default and open that one topic for writing:

```yaml
# server.yml
auth-file: /var/lib/ntfy/user.db
auth-default-access: deny-all
```

```bash
ntfy user add phone                                       # the account your phone logs in with
ntfy access everyone impri-approvals-9f3c1d2e write-only
ntfy access phone impri-approvals-9f3c1d2e read-only
```

Before the `everyone … write-only` line every send failed with `ntfy HTTP 403`; after it Impri's messages got through. Anonymous reads of the topic and anonymous posts to other topics got 403, and the `phone` user saw the messages. Anyone who learns the topic name can still post a fake notification, so keep the random name here too.

---

## ntfy on the same host or LAN

Impri checks channel URLs against private addresses:

- A literal private IP (`http://192.168.1.20`) is refused when you create the channel: "Only http/https URLs to non-private addresses are allowed for ntfy server URL".
- A hostname that resolves to a private address (`http://ntfy` on a Docker network, `localhost`) is accepted, but every send fails with `fetch failed` until the Impri server runs with `IMPRI_ALLOW_PRIVATE_TARGETS=1`. That also opens webhook and watcher URLs to the private network: use it only on a [self-hosted](self-hosting.md) server you don't share.

On Impri Cloud the ntfy server must be publicly reachable: `ntfy.sh` or your own public instance.

A self-hosted server also has an instance-wide push (`NTFY_URL`, `NTFY_TOPIC` in its environment). It skips that check (it reached ntfy on `localhost` without the opt-out), fires for every project, sends one push per action with no digest, and follows `escalate` rules: in our run `deploy.prod` actions went to the ntfy topic named in the rule's `channel` (a topic name, not one of your project's channels), `impri-oncall`, instead of `NTFY_TOPIC`.

---

## Digests and failures

`digest_window_sec` (10–3600, default 60) controls batching: after a quiet period the first pending action goes out at once, and later ones inside the window are sent as one digest by the server's 60-second check. With a 10-second window, two posts made two seconds after the first arrived as one message 45 seconds later.

A non-2xx answer or a network error is a failed send, and five in a row disable the channel. With the topic closed to anonymous writes, five actions each got `ntfy HTTP 403` and the fifth set `enabled: false`. Nothing was lost: after we reopened it and enabled the channel, the next pending action sent one digest, "6 actions pending your approval: Deploy build 1, Deploy build 2, Deploy build 3 +3 more". Two details:

- Actions created while a channel is disabled are not queued for it.
- Enabling the channel resets the failure count only if the same update changes its config; a test send doesn't either. Otherwise only the next successful notification does, so one more failure right after you enable it disables the channel again.

`GET /v1/notification-channels/<id>` shows `enabled`, `fail_count` and `last_error`. Check them after an outage instead of reading silence as "no approvals waiting".

---

## Next step

[Self-host Impri](quickstart.md) with `docker compose` next to your ntfy server, or [start free on the cloud](https://app.impri.dev/?signup=1) and point a channel at `ntfy.sh`. Add the channel, send a test, then create one action from your agent and watch it reach your phone. The full channel reference is in [notifications](notifications.md).
