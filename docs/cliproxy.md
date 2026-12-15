# CLIProxyAPI: one home for every Claude, Codex, Grok, OpenCode and Antigravity login

`apps/cliproxy.yaml` runs [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
at `https://cliproxy.erikfrankling.duckdns.org` (lan-only: LAN and Tailscale).
Every account is signed in here, once. The PC, the laptop and any T3 Code server
point Claude Code and Codex at it instead of logging in themselves, so:

- logins are refreshed in one place (no more random sign-outs, no grant fights
  between machines),
- all upstream traffic leaves from the home IP,
- usage across accounts is pooled: round-robin with session affinity, so a
  thread stays on one account (prompt cache) and rebinds on any credential
  failure (`session-affinity-rebind-on: any`). `quota` would only move a
  session on an upstream 429 and left sessions stuck on a disabled/cooldown
  account (`session_auth_unavailable → refusing failover`, 2026-12-08/10).

Rules (Theo's, and ours): never serve anyone else's traffic with the subs, and
only use the Claude subs from Claude Code / the Claude Agent SDK.

## Keys

- Client access key: `config.yaml` `access.api-keys` in `secrets/cliproxy.enc.yaml`;
  the same value is the dotfiles sops secret `cliproxy-client-key`.
- Management key: `management.secret-key` (dotfiles sops `cliproxy-management-key`).
  The panel is at `https://cliproxy.erikfrankling.duckdns.org/management.html`.

Never print management usage responses unfiltered: they contain upstream tokens.

## Sign an account in

Use the built-in panel: https://cliproxy.erikfrankling.duckdns.org/management.html
(opens directly on the private network; the server-side gateway holds its key).
OAuth login, pick Claude or Codex, open the link in a browser signed in to that
account, authorize, then paste the localhost callback URL the browser lands on
back into the panel. Logins are stored on the `cliproxy-data` PVC
(`/data/auths`). To bench an account, disable it in the panel.

Priority: the highest tier is used first; the default is 0. `patriktang.1@gmail.com`
(Claude) has priority -1 (2026-11-18), so it only gets traffic when every
other Claude account is unavailable. A thread that has moved to it stays on it
until that account runs out too, because an existing binding outranks priority.
The value is stored in the auth file on the PVC. Set it in the panel's edit dialog or with
`PATCH /v0/management/auth-files/fields` `{"name": "<file>", "priority": -1}`.


## Grok and OpenCode Go (added 2026-11-14)

- **Grok** (SuperGrok, `ef.pro454@gmail.com`): a native xAI OAuth login, its own
  grant (the local `grok` CLI keeps its own). Added with
  `GET /v0/management/xai-auth-url`, a device code: open the returned
  `accounts.x.ai/oauth2/device?user_code=...` URL in the agent Chromium (signed
  in through the cookie sync), Continue, Allow. Requests go to
  `cli-chat-proxy.grok.com`, the plan's included usage. Models are the plain
  `grok-*` names (`grok-4.7-build-fast`, ...).
- **OpenCode Go**: a static API key as `api-keys.openai-compatibility`
  `opencode-go` in `secrets/cliproxy.enc.yaml`, with `prefix: opencode`, so
  clients call `opencode/<model>` (`opencode/kimi-k3`, `opencode/glm-5.3`).
  `routing.force-model-prefix: true` keeps Go's own `claude-haiku-5-5` and
  `grok-4.7` out of the Claude and xAI pools. Go refuses a request without a
  per-conversation session id (`MissingSessionID`). The provider forwards
  Claude Code's `X-Claude-Code-Session-Id`, Codex's `session_id` and
  `x-opencode-session`, so those clients work and a bare curl does not. Left
  out: the `*-contributor` and `*-free` models (they train on request data).
  The model list is fixed in the secret: add new Go models there
  (`GET https://opencode.ai/inference/go/openai/v1/models`).
- The config watcher does not reload `/data/config.yaml` written from
  `kubectl exec`. To apply a secret change without a restart (which drops
  every in-flight stream), also PUT it through the management API
  (`/v0/management/openai-compatibility`, `/v0/management/force-model-prefix`).

## Antigravity (Google, added 2026-11-24)

- **Login**: `erik.frankling@gmail.com`, through CLIProxyAPI's built-in Antigravity
  OAuth (`GET /v0/management/antigravity-auth-url`, the same Google client as
  Google's own agent; paste the `http://localhost:51121/oauth-callback?...`
  address back with `POST /v0/management/oauth-callback`
  `{provider: "antigravity", redirect_url}`), or the panel. Google first required
  the account's phone verification: until then the sign-in ends with `Failed to
  fetch project ID` and requests get `403 VALIDATION_REQUIRED`.
- **Models** are the account's Cloud Code ids (`gemini-4-neon-xhigh`,
  `gemini-4-hydrogen-xhigh`, `gemini-4-argon-high`, `gemini-4-carbon-high`,
  `gemini-3.8-flash-high`, `gemini-3-flash`, ...).
- **Aliases for Google's agent**: `agy` strips the effort suffix and sends the
  bare name (`gemini-4-neon` plus a thinking level). Provider-wide
  `oauth.model-alias.antigravity` in `secrets/cliproxy.enc.yaml` defines those
  bare aliases with `fork: true` (both names work): `gemini-4-neon`,
  `gemini-4-hydrogen` (-xhigh), `gemini-4-argon`, `gemini-4-carbon`,
  `gemini-3.8-flash` (-high). Every Antigravity login added to the hub inherits
  them automatically (no per-account auth-file edits needed). To update live
  without a pod restart, `PUT /v8/management/config/oauth/model-alias`.
- **Claude models (account-specific, last resort)**: `erik.frankling@gmail.com`'s
  Cloud Code tier also serves `claude-opus-5-5` and `claude-sonnet-5-5`
  (low/medium/high) over the Anthropic wire. Its auth file carries
  **per-account** `model_aliases` `claude-opus-5-5 → claude-opus-5-5-high` and
  `claude-sonnet-5-5 → claude-sonnet-5-5-high` (`fork: true`) and **priority
  -2** (Erik, 2026-12-15: "I do like using that usage but I have to be able to
  use my normal Claude Code accounts"). So Claude Code gets the real Claude
  accounts first (0, then patriktang at -1) and this login only when all of them
  are rate-limited. Never raise its priority. Side effect: for Gemini it is
  also behind `ef.pro454@gmail.com`. A re-sign-in rewrites the auth file:
  re-add the aliases and priority via `GET /v0/management/auth-files/download`
  + `POST /v0/management/auth-files?name=<file>`. Do **not** run Claude
  through `agy` — agy drops `tool_use.id` on Claude tool calls (2026-12-11);
  the Anthropic wire is the only path where Claude tool use survives.
- **Clients**: dotfiles `modules/home-manager/cliproxy` installs an `agy` wrapper
  that runs Google's agent in its LLM gateway mode against this hub
  (`AGY_LLM_GATEWAY_URL`, the client key, wire protocol `genai`, a Gemini-only
  `AGY_LLM_GATEWAY_MODELS` allowlist). T3 Code's Antigravity provider on the pc
  and samsung-ablo runs that `agy`, so neither signs in to Google itself.

### Antigravity troubleshooting (2026-12-08/10)

Two distinct failures bit Gemini Neon here; do not confuse them:

- **`unknown provider for model gemini-4-neon` / `model_not_found`** — a
  newly-added login has no `model_aliases` for the bare names `agy` sends.
  Fixed permanently by the global `oauth.model-alias.antigravity` block above,
  which every new login inherits. Never add `model_aliases` to an individual
  auth file again.
- **`429 model_cooldown` / `session_auth_unavailable … refusing failover`** —
  a session is pinned to an account that is now disabled or cooling down, and
  cliproxy refuses to move it. Fix: release that credential's bindings so the
  next request reselects from the enabled pool, then re-enable the drained
  account when its quota resets (disabling an account mid-flight strands its
  sessions):

  ```sh
  KEY="$(cat /run/secrets/cliproxy-management-key)"
  curl -s -X DELETE -H "Authorization: Bearer $KEY" \
    "https://cliproxy.erikfrankling.duckdns.org/v8/management/routing/session-affinity?auth_index=<auth_index>"
  ```

  `auth_index` is in `GET /v0/management/auth-files`. Avoid the recurrence by
  keeping accounts **enabled** and letting `session-affinity-rebind-on: any`
  move sessions off a cooling account automatically; only disable an account
  as a last resort and release its sessions at the same time.
## Clients

Dotfiles `modules/home-manager/cliproxy.nix` sets `ANTHROPIC_BASE_URL` and an
`apiKeyHelper` in `~/.claude/settings.json`, and the `cliproxy` model provider
in `~/.codex/config.toml`, on every host.

## Usage and quota dashboard

CPA Usage Keeper (`apps/cpa-usage-keeper.yaml`) at
https://cliproxy-usage.erikfrankling.duckdns.org (lan-only): cost and tokens
over time per account and model, and each account's 5-hour and weekly limits
with reset times. It drains the proxy's usage queue (needs
`observability.usage.usage-statistics-enabled: true`) into SQLite on its PVC,
so it is the only consumer of that queue. Authentication is disabled on the
private-network dashboard; no separate login.

## Usage, allowance and forecast

https://cliproxy-usage.erikfrankling.duckdns.org/runway/ is our own usage view,
linked as **Quota runway** on Homepage. One visible time window drives every
panel. It is set by two presets, Past (24h, 7d, 30d, all) and Ahead (none, 1, 3,
7, 14, 30 days; both kept in the URL hash, e.g. `#past=30d&ahead=14d`, and
localStorage), or freely: a timeline strip under the presets shows all token
history per day plus the look-ahead; drag the window, its edges or a new span,
and with a mouse drag either chart, pinch or Ctrl+scroll to zoom, double-click
to return to the preset. Token data is loaded once (all days, and the last 24
hours per hour, used when the window is inside the last day); by-account and
by-model totals are fetched for the visible days after the window settles:

- headline numbers: tokens, requests, average and busiest day or hour, and the
  weekly allowance left per provider in accounts' worth;
- tokens per hour or day stacked by model, or as a running total, with the
  range split by account and by model (`/usage/analysis`; "all time" asks for
  Keeper's longest custom range, 365 days, and trims empty leading days);
- what you can still spend, per provider: every enabled account's remaining
  allowance stacked (in tokens, from what 1% of each account bought in its latest
  cycle with at least 20 one-point drops, counting only those drops, or in % of one allowance), and from now a dashed
  expected line: the pooled pace (allowance used per hour across all of the
  provider's accounts while any had some left; widened to 3, 7 or 30 days when
  nothing could be used) drains the account that resets first, and each reset
  refills that account and repeats every window;
- weekly cycles per account: points used, tokens, and tokens per 1%.

Keeper keeps 30 days of quota history, so the allowance chart and cycles stop
there; token history goes back to the first recorded day. Keeper itself remains
at the original root.

The view is static HTML/CSS/ES modules under `config/quota-runway/`, served by
upstream nginx as a small sidecar in the Keeper pod. It reads Keeper's existing
same-origin `/api/v1/usage/identities`, `/usage/analysis`, `/quota/cache` and `/quota/history/:id`
APIs with `x-cpa-usage-keeper-request: fetch`. It never reads proxy credentials,
creates another queue consumer, or fabricates missing historical observations.
All routes remain LAN/Tailscale-only. No image build or additional database.

Limits are matched by window length (5 hours, 7 days), not by Keeper's
primary/secondary slot: Codex Pro reports its weekly limit as "primary". Claude
uses the exact `five_hour`/`seven_day` keys so Fable and oauth-app rows never
count. A line breaks only at a new quota cycle; inside a cycle the reading only
falls. An account without history never hides the others (the old pooled average
did, and showed less than a day). The Show selector filters chart lines only;
account cards list every account, including disabled ones, with every quota row.

When a cache is empty, failed, older than five minutes, or past reset, the page
POSTs `/quota/refresh` and polls `/quota/refresh/:auth_index` to completion
(up to 45 seconds). Provider attempts have a one-minute cooldown. Cache reads repeat every minute; histories (seconds each for busy accounts)
load two at a time with a 90-second timeout and refresh every five minutes, with bounded retry after network errors and immediate
recovery on reconnect/focus. Last good readings retain their original timestamps.
Account cards appear before a slow provider refresh completes. Refresh buttons
force provider reads rather than merely rereading the cache.

Reset usage reads current `/quota/claude-reset-grants/:id` or
`/quota/reset-credits/:id`. Claude presents every usable grant and its cleared
limits, then posts `auth_index`, `grant_id` and `organization_id` to `/quota/reset`.
Codex confirms consuming one credit. No reset request is retried: an ambiguous
response can still have consumed a credit. Result codes and routing recovery
failure remain visible while quota is refreshed. No-credit and unavailable-grant
states are explicit.

Rate calculation uses observed percentage-point drops inside cycles, excluding
resets, intervals blocked at zero, and gaps longer than two hours. At least five
minutes of usable observations are required. Only the next provider reset is
projected. Missing rates show the current dot and a flat dashed line to the next reset,
without invented burn. Old readings (>15 minutes), missing data and elapsed resets are marked stale.

### Claude scoped limits compatibility

Upstream Keeper 2.1.0 discards Anthropic's `limits[]`. The provider currently puts
Fable in `weekly_scoped` with `scope.model.display_name`, `percent`, `resets_at`
and `is_active`; it may report 0% used while inactive. Legacy `five_hour` can be
null. Never invent a 5-hour allowance from that or conflate Fable with `seven_day`.
`config/keeper-limits/scoped-limits.patch` preserves those scoped rows and inactive
flags while retaining legacy keys and history. Its Dockerfile pins upstream
41b34f12dbef209292765415b860583aad5afc09 and runs a parser/normalizer regression
test. Build on k8s and import before pushing the deployment (the local image uses
`imagePullPolicy: Never`):

```sh
rsync -a kubernetes/homelab/config/keeper-limits/ k8s:quota-keeper-build/
ssh k8s 'cd quota-keeper-build && sudo docker build --memory=3g --cpuset-cpus=0,1 -t docker.io/library/cpa-usage-keeper:2.1.0-scoped1 . && sudo docker save docker.io/library/cpa-usage-keeper:2.1.0-scoped1 | sudo k3s ctr -n k8s.io images import -'
```

Rebuild/import after node replacement. Bump the tag when changing the patch.
The upstream image remains the rollback. No database schema changes.

Keeper's own background refresh was enabled at five-minute intervals. This is
stored on its existing PVC, so it survives restarts. After replacing that DB,
restore it using its supported setting API:

```sh
curl -fsS -X PUT \
  -H 'x-cpa-usage-keeper-request: fetch' -H 'Content-Type: application/json' \
  -d '{"enabled":true,"schedule":{"unit":"minute","value":5}}' \
  https://cliproxy-usage.erikfrankling.duckdns.org/api/v1/quota/auto-refresh/settings
```

The normalized quota cache is in memory: after a Keeper restart some plans and
readings can be missing until its refresh or a new provider response. The view
uses persisted history where possible and does not merge unknown-plan accounts.

Validate changes with `node --test config/quota-runway/model.test.mjs` (from
`kubernetes/homelab`). Tests cover reset boundaries, staggered pooled resets,
rate-limited time, stale readings, missing quota windows, data gaps, and the
pace multiplier. Kustomize hashes assets to roll the sidecar on changes.
