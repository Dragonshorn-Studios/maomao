# Maomao

Self-hosted multi-agent pull request review service.

Maomao receives GitHub `pull_request` webhooks, checks out the **exact PR head SHA**, runs several constrained [OpenCode](https://opencode.ai) specialist reviewers, aggregates their evidence, and posts **one conservative GitHub `COMMENT` review**. It reviews code; it does not modify it, push branches, approve, or merge.

```text
GitHub pull_request webhook
        ↓
      Maomao (signature check → idempotent job)
        ↓
checkout exact PR head SHA into an isolated workspace
        ↓
reconcile prior Maomao findings (verify / bury) on this SHA
        ↓
risk route (poison-alert insertion point; currently the configured reviewer set)
        ↓
spawn N OpenCode reviewer runs (bounded concurrency)
        ↓
validate structured JSON + persist raw output
        ↓
one OpenCode aggregator over reviewer evidence
        ↓
post one GitHub COMMENT review for that SHA
```

## Architecture

The service is a single Node.js process:

- **HTTP** (Hono) for `/webhooks/github`, a small monitoring UI, JSON under `/api/jobs`, and SSE at `/events`
- **SQLite** for durable job / reviewer / log state (survives restarts)
- **in-process queue** with bounded job and reviewer concurrency (no Redis)
- **git fetch** of `refs/pull/<n>/head` plus the job SHA into a per-job workspace
- **OpenCode CLI** spawned as a worker (`opencode run`), not forked or vendored. Both OpenCode 1.x and 2.x CLIs are supported — the major version is detected per binary (`opencode --version`) and the invocation adapts: v2 runs with `--standalone` (no shared background service) and receives the reviewer deny-list as a workspace-level `opencode.json` (v2 dropped the `OPENCODE_PERMISSION`/`OPENCODE_CONFIG_CONTENT` env channel).

Job states: `queued` → `preparing` → `reconciling` → `reviewing` → `aggregating` → `publishing` → `completed`, plus `failed`, `stale`, `cancelled`.

Every job is unique on `(repository, PR number, head SHA)`. A new `synchronize` SHA creates a new job and marks the previous one stale. Stale jobs never publish a review for the new commit.

Only the orchestrator talks to GitHub. Reviewers cannot post reviews or write into the repository.

## Requirements

- Docker with Compose v2 (self-host path below), **or** Node.js 22+ for local `npm` development
- git
- [OpenCode](https://opencode.ai/docs/cli/) — seeded onto a Docker volume by `scripts/install.sh` in the self-host path; on `PATH` (or `OPENCODE_BIN`) for local `npm`
- A GitHub App (see below)
- Provider credentials for whatever models you point OpenCode at

## Install (self-host)

On a host with Docker and git:

```bash
curl -fsSL https://raw.githubusercontent.com/Dragonshorn-Studios/maomao/main/scripts/install.sh | bash
```

From a local checkout of this repo, the same script:

```bash
./scripts/install.sh
```

The installer uses this checkout, or clones into `~/.maomao` (`MAOMAO_HOME` overrides). It prompts for GitHub App id / webhook secret / private key file, a UI password + session secret (either can be generated), and OpenCode provider keys / model ids. It writes `.env` (mode `600`) plus `github-app.pem`, bind-mounts the key, downloads the OpenCode CLI from GitHub releases onto the `maomao-opencode` volume, and runs `docker compose up -d`.

Create the GitHub App first (least-privilege table below). The installer does not create it in the browser.

Non-interactive (CI or already-exported env):

```bash
export GITHUB_APP_ID=123
export GITHUB_WEBHOOK_SECRET=...
export GITHUB_APP_PRIVATE_KEY_PATH=/path/to/app.pem
export UI_PASSWORD=...                 # generated if unset
export OPENCODE_REVIEWER_MODEL=anthropic/claude-sonnet-4-5
export ANTHROPIC_API_KEY=...           # or OPENAI_API_KEY / OPENROUTER_API_KEY / …
./scripts/install.sh --non-interactive
```

Then:

- UI: http://127.0.0.1:3000
- Health: `GET /health`
- Webhook: `POST /webhooks/github` — set this URL on the GitHub App

`--skip-start` writes `.env` and mounts only. `--upgrade-opencode` reinstalls the CLI into the OpenCode volume without rebuilding a derived Maomao image. `./scripts/install.sh --help` lists flags.

### Volumes and secrets

| Mount | Path in container | Purpose |
| --- | --- | --- |
| named volume `maomao-data` | `/data` | SQLite (`maomao.sqlite`) and PR workspaces |
| named volume `maomao-opencode` | `/opt/opencode` (`HOME`) | OpenCode CLI (`~/.opencode/bin`) plus its config/cache |
| bind `./github-app.pem` | `/run/secrets/github-app.pem` | GitHub App private key |

Provider API keys live in `.env` only (`env_file`). They are never copied into the image. `GITHUB_APP_PRIVATE_KEY_PATH` inside the container is `/run/secrets/github-app.pem`.

The container runs as `node` (uid **1000** in `node:22-bookworm-slim`). A `:ro` bind mount keeps the host file’s owner and mode, so `github-app.pem` must be readable by that uid (`chown 1000:1000 github-app.pem && chmod 400 github-app.pem`). Do not `chmod 644`. `EACCES: permission denied, open '/run/secrets/github-app.pem'` is host file mode/owner, not a wrong mount path — recreate Compose after fixing (`docker compose up -d --force-recreate`).

`docker compose down` and rebuilding the Maomao image leave both named volumes in place, so OpenCode and job data survive. `docker compose down -v` deletes them.

To bind-mount on the host instead of named volumes, put this in a `docker-compose.override.yml` (the installer already uses that file for the key):

```yaml
services:
  maomao:
    volumes:
      - ./data:/data
      - ./opencode:/opt/opencode
      - ./github-app.pem:/run/secrets/github-app.pem:ro
```

### Upgrades

Maomao app (keep OpenCode + SQLite):

```bash
cd ~/.maomao   # or your checkout
git pull
docker compose up -d --build
```

OpenCode CLI only (keep the Maomao image):

```bash
./scripts/install.sh --upgrade-opencode
# pin a release, then re-seed (recreating the container does not download a CLI):
# OPENCODE_VERSION=1.2.3 ./scripts/install.sh --upgrade-opencode
```

Pin `OPENCODE_VERSION` if you need a known-good CLI, then re-seed with `--upgrade-opencode`. See **OpenCode must honor the permission denies** before pointing Maomao at untrusted repositories.

### Manual Compose (no installer)

```bash
cp .env.example .env
# fill GitHub App + UI + OpenCode model / provider keys
cp /path/to/app.pem github-app.pem
chown 1000:1000 github-app.pem && chmod 400 github-app.pem
# uncomment the github-app.pem volume in docker-compose.yml, or copy the override the installer writes
./scripts/install.sh --upgrade-opencode
```

`--upgrade-opencode` downloads OpenCode on the **host** (GitHub releases) into `maomao-opencode` and starts Compose. Host seed is required for the first OpenCode install. The container entrypoint never downloads or executes a remote installer. Empty volume + bare `docker compose up` fails closed with instructions to run `./scripts/install.sh` / `--upgrade-opencode` (or mount a binary at `OPENCODE_BIN`). After a successful seed the binary lives on the volume; you do not rebuild a derived image just to keep OpenCode.

## Configure a GitHub App

Create a GitHub App for your user or org. Maomao needs **least privilege**:

| Permission | Access | Why |
| --- | --- | --- |
| Metadata | Read | Identify the installation / repository |
| Contents | **Read**, or **Read & write** to collapse resolved review threads | Fetch the PR head. GitHub's `resolveReviewThread` mutation is gated on Contents write (repo write / merge-level), **not** on Pull requests write. Maomao never pushes, edits files, or merges — grant write only if you want conversations auto-resolved. |
| Pull requests | Read & write | Read the diff; post a `COMMENT` review |
| Checks | Write (optional) | Publish the native `maomao/review` Check Run lifecycle without workflow YAML. Without this permission reviews still post as comments and check publication is logged as unavailable. |
| Issues | Write (optional) | Poison-alert mention/command comments on the PR conversation, and creating issues from health scans (`GITHUB_ISSUE_CREATION_ENABLED=true`) |

Do **not** grant Actions write, Administration, Secrets, merge, or branch push. After you change App permissions, open each installation and **accept the new permissions** — tokens keep the old scopes until you do, and resolve still fails with `Resource not accessible by integration`.

Subscribe the app to **Pull request**, **Pull request review comment**, **Merge group**, and **Issue comment** (the last is for the configured `@<mention> escalate` command in `manual` poison-alert policy). GitHub Apps with **Checks: write** are automatically subscribed to `check_run` and `check_suite` events; Maomao uses their `rerequested` actions to support GitHub's individual-check and re-run-all controls. Set the webhook URL to:

```text
https://<your-host>/webhooks/github
```

Use a webhook secret and put it in `GITHUB_WEBHOOK_SECRET`. Download the app private key and set either `GITHUB_APP_PRIVATE_KEY` (PEM, `\n` newlines are fine) or `GITHUB_APP_PRIVATE_KEY_PATH`. Set `GITHUB_APP_ID` to the numeric app id.

Install the app on the repositories you want reviewed. Then set **numeric** GitHub allowlists on the Maomao host so a webhook from some other installation cannot enqueue work:

```bash
# User or organization REST numeric ids (installation.account.id). Comma-separated.
ALLOWED_GITHUB_ACCOUNT_IDS=123456
# Repository REST numeric ids (repository.id). Comma-separated.
ALLOWED_GITHUB_REPOSITORY_IDS=987654321
```

Use **REST numeric IDs** (`123456`), not `owner/repo` names and not GraphQL node IDs (`U_kwDO…`, `R_kgDO…`). Find them from a signed webhook payload (`installation.account.id`, `repository.id`), from `GET /orgs/{org}` / `GET /users/{login}` / `GET /repos/{owner}/{repo}`, or from the GitHub UI. Prefer IDs over names: a rename or transfer must not change who Maomao will review.

Empty allowlists mean “unrestricted on that axis” (local/dev); Maomao warns at startup if both are empty. A non-empty allowlist env var that contains junk (names, node IDs, zeros) **fails startup** instead of silently becoming unrestricted. The paste-URL path always requires a numeric `installation.account.id` from `GET /repos/{owner}/{repo}/installation`, even when both allowlists are empty.

If you turn on an allowlist while jobs are already queued from before this schema existed, those rows have `NULL` GitHub IDs and the pipeline **fails them closed** (`unauthorized: missing account id`) rather than reviewing them.

Valid signatures for an unauthorized installation or repository receive **`202`** with `{ "ok": true, "ignored": true, "reason": "..." }`. Maomao logs only `installation_id`, `repository_id`, and the reason — never the repository name, URL, or author. The operator paste-URL form (`POST /reviews`) uses the same policy and cannot bypass it.

Events handled by default: `opened`, `reopened`, `synchronize`, `ready_for_review`. Draft PRs are ignored unless `REVIEW_DRAFTS=true`. Also subscribe the app to **Pull request review comment** so thread replies can bury or reopen findings.

### Native review checks

When the App has **Checks: write**, Maomao publishes one stable `maomao/review` Check Run per pull-request head SHA. It moves from `queued` to `in_progress` while the existing review pipeline runs, then completes with a conclusion derived from the actual review outcome: clean reviews are `success`, request-changes verdicts are `failure`, comment-only reviews are `neutral`, and cancelled or superseded work is `cancelled`. Retries for the same SHA update the same logical check instead of intentionally creating another active one.

A second stable check, `maomao/review-cap`, is the required-able gate for the review-round cap (issue #261). Before the cap is reached it completes as `success` so a required-check setup is not blocked on early rounds. After the cap, it stays `success` when only low/info findings remain, and completes as `failure` when medium/high/blocker findings remain — agents must treat that failure as a hard stop. The check is omitted when `GITHUB_REVIEW_ROUND_CAP=0`. Do not overload `maomao/review` as the cap signal.

The check is a visibility layer over the existing review job. It does not replace the human-facing review comment, does not merge or approve by itself, and never publishes diff text or secret values. If `MAOMAO_PUBLIC_URL` is set, the check links back to the Maomao job page. A missing Checks permission or GitHub API failure is recorded on the job and in Maomao's durable `check_publications` audit row without failing the review itself.

GitHub's individual rerun control for `maomao/review`, `maomao/review-cap`, `maomao/secrets`, `maomao/security`, or `maomao/merge-readiness` sends `check_run.rerequested`; re-running the whole Maomao suite sends `check_suite.rerequested`. Because those checks are outputs of one exact-head review job, either control requeues that whole job rather than pretending a scanner is independently executable. Maomao authorizes the requesting user, resolves the live pull request, and refuses stale-SHA, merged, draft, ambiguous, or merge-group check reruns instead of overwriting current-head results. Automatic `check_suite.requested` deliveries remain ignored because pull-request webhooks already enqueue the initial review.

### GitHub merge-group checks

When the App has **Merge queues: read** and is subscribed to **Merge group** events, a `checks_requested` delivery enqueues a dedicated `merge_group_check` job for the event's exact synthetic `head_sha`. Maomao fetches that merge-queue ref/commit directly, computes the diff of the synthetic commit, runs the enabled pinned trusted deterministic checks against the combined tree, and publishes the corresponding `maomao/secrets` / `maomao/security` results plus `maomao/merge-readiness` to the synthetic SHA. Results from the participant PR head are never copied onto the merge-group commit. The merge-group readiness check evaluates deterministic scan evidence for the synthetic tree. If trusted policy requires a passing review and the webhook does not enumerate exact participant heads with passing `maomao/review` publications, readiness fails closed instead of treating queue admission as review evidence. A changed or rebuilt merge group has a new synthetic SHA and therefore requires a fresh scan.


## Configure GitLab (GitLab.com and self-managed)

Maomao reviews merge requests on GitLab.com and self-managed instances through **forge connections**. Each connection carries its own base URL, token, webhook secret, and policy; jobs, findings, dedup keys, and rate limits are isolated per connection, so the same deployment can review `gitlab.com/acme/a`, `gitlab.corp.internal/team/b`, and GitHub repositories at the same time.

### Create a connection

Open `/connections` in the Maomao UI (requires `MAOMAO_FORGE_KEY`, see below) and add:

- **Instance URL** — `https://gitlab.com` or your self-managed origin. Embedded credentials, paths, and query strings are rejected; plain HTTP needs an explicit opt-in (discouraged).
- **Access token** — project access token (one project) or group access token (a group) preferred; a service-account PAT works where those are unavailable. Minimum scopes: **`api`** (read discussions, post notes, resolve threads, read MR diffs) plus **`read_repository`** (clone the reviewed head). Maomao never pushes; do not grant `write_repository`.
- **Webhook secret** — a long random string. Newer GitLab instances (17.x+) should use a **signing token** (`whsec_...`, shown by GitLab when you create the webhook); older instances use the plain secret token.
- **Custom CA bundle** (optional, self-managed) — PEM text for private PKI. TLS verification is always on; the bundle only adds a trust anchor. There is no "disable TLS" switch.
- **Private network access** (self-managed only) — allow Maomao to reach private addresses. Credentials for the connection are encrypted at rest (`MAOMAO_FORGE_KEY`) and never rendered — the UI shows only the last four characters.

Production **must** set `MAOMAO_FORGE_KEY` to 64 hex characters (`openssl rand -hex 32`) or point `MAOMAO_FORGE_KEY_FILE` at a file containing that hex. A passphrase is accepted as a fallback and stretched with scrypt, but the salt is fixed (`maomao-forge-key`), so the derived key is a function of the passphrase alone. Rotating a passphrase-derived key cannot be done independently of resealing every stored token; hex keys avoid that. Do not reuse a passphrase across deployments if you expect to rotate one of them.

`GITLAB_BASE_URL` + `GITLAB_TOKEN` + `GITLAB_WEBHOOK_SECRET` (all three, set together) seed one `env` connection at boot and rotate it in place when the values change.

### Subscribe webhooks

In GitLab (project or group → Settings → Webhooks), point the webhook at:

```text
https://<your-host>/webhooks/gitlab/<connection-id>
```

The connection id is shown on the connections page. Subscribe **Merge request events** and **Note events**. Maomao handles `open`, `reopen`, source-branch `update` (title-only edits never enqueue), and `merge` (cancels in-flight reviews and permanently gates the MR). Notes inside Maomao finding discussions accept `@<mention> ignore`, `@<mention> bury`, `@<mention> reopen`, and `🌱` (`<mention>` is the configured command mention, `maomao` by default); commands are authorized by project/group membership (Developer or above). Notes authored by the connection's bot are ignored.

### Minimum roles

| Capability | Minimum role |
| --- | --- |
| Review summary + inline discussions | Developer (project token with `api` + `read_repository`) |
| Resolve/reopen finding discussions | Developer |
| Approve clean reviews (opt-in per connection) | Maintainer, and the bot must be allowed to approve |
| `@<mention>` commands | Developer or above (project/group membership) |

### Rotation and troubleshooting

- Rotate a token by updating the connection (or re-booting with a new `GITLAB_TOKEN` for the `env` connection); the sealed value is replaced, the connection id stays.
- "Probe now" validates the token against `GET /api/v4/user` and records the bot identity, token scopes (where the instance exposes them), and instance version. Approval capability and any version-dependent behavior degrade to plain review comments when unsupported — the review never fails because of a missing verdict.
- Clone failures on self-managed instances: check the private-network opt-in and the CA bundle first; credentials never appear in clone URLs or logs.
- If every review stops arriving, check that the webhook shows recent deliveries in GitLab (a row of failures usually means the token was rotated without updating the connection) and that the connection is still enabled.
- Discussion listing is capped at **2000** threads (100 per page). Webhook `@<mention>` commands on a truncated listing are **not applied** (a redelivery can retry). Review reconciliation logs when the cap is hit; threads past it are invisible, so late buries and forge-resolved priors on very large MRs can be missed.

## Configure Forgejo

Forgejo uses the same forge-connection model as GitLab. Open `/connections`, choose **Forgejo**, and provide the instance origin, access token, webhook secret, and scope. Forgejo instances are self-hosted, so private-network access and plain HTTP remain explicit opt-ins.

Minimum token scopes depend on the instance's token-scope version; use the narrowest available form of:

- `read:user` — probe the service-account identity;
- `write:repository` — read pull requests/diffs, clone the exact head, and publish commit statuses;
- `write:issue` — post the human-facing review summary comment (pull requests use Forgejo's issue-comment API).

Repository/organization access should be restricted to the repositories Maomao reviews. Maomao never pushes or merges; do not grant unrelated package, organization, or admin scopes.

Create a **Forgejo** webhook (not a workflow) in each repository, organization, or instance scope:

```text
https://<your-host>/webhooks/forgejo/<connection-id>
```

Use `POST` with `application/json`, set the same secret as the connection, and subscribe at least to **pull request** events. Maomao verifies `X-Forgejo-Signature` (with GitHub/Gitea-compatible signature headers also accepted), deduplicates delivery ids, handles `opened`, `reopened`, and `synchronized`/`synchronize`, and cancels active review jobs when a close event reports `merged: true`. Form-encoded or GET webhooks are not supported because their signed bytes differ from the raw JSON body.

Forgejo does not expose GitHub Check Runs or portable line annotations. Maomao instead publishes named commit statuses such as `maomao/review` with `POST /api/v1/repos/{owner}/{repo}/statuses/{sha}`:

| Maomao lifecycle/conclusion | Forgejo status |
| --- | --- |
| `queued` / `in_progress` | `pending` |
| `success` | `success` |
| `failure` | `failure` |
| `neutral` | `warning` |
| `skipped` | `skipped` |
| `error` / `cancelled` / `timed_out` / `action_required` | `error` |

The complete human-facing review is posted as a pull-request comment; inline findings are retained in that comment body rather than pretending Forgejo supports GitHub-style line anchors. Review-thread resolution and approval/request-changes verdicts are not currently available through this adapter; those degrade to comments while the native status still records Maomao's deterministic lifecycle outcome.

## Trusted deterministic checks

Maomao can publish deterministic `maomao/secrets` and `maomao/security` native checks alongside `maomao/review`. These checks are intentionally separate from LLM reviewers: a model can inform the human review, but deterministic check conclusions come only from the pinned scanner result contract.

### Trusted source and pinning

Checks are disabled unless exactly one source and one full immutable commit SHA are configured:

```bash
MAOMAO_TRUSTED_CHECKS_REPO_URL=https://git.example.com/security/maomao-trusted-checks.git
MAOMAO_TRUSTED_CHECKS_REVISION=0123456789abcdef0123456789abcdef01234567
```

For operator-managed local deployments use `MAOMAO_TRUSTED_CHECKS_PATH` instead of the repository URL. The local path must be a clean git checkout exactly at the pinned revision; dirty or wrong-revision checkouts fail closed. A repository URL is cloned into Maomao's workspace cache and verified with `git rev-parse HEAD` before use. Do not point this at the pull-request repository: scripts, hooks, package commands, test configuration, Dockerfiles, Makefiles, or any other executable content supplied by a PR are never used for these checks.

When the environment does not pin trusted checks, an authenticated operator can configure the repository URL or local path, the full pinned commit SHA, and whether `maomao/secrets` and `maomao/security` are enabled at `/config/trusted-checks`. Stored UI settings apply to subsequent scans and are ignored when the environment supplies a complete trusted-check configuration.

The pinned checkout contains `maomao-trusted-checks.json`:

```json
{
  "version": 1,
  "checks": {
    "secrets": { "path": "checks/secrets/gitleaks.py", "interpreter": "python3", "timeoutMs": 120000 },
    "security": { "path": "checks/security/semgrep.py", "interpreter": "python3", "timeoutMs": 300000 }
  }
}
```

Paths are validated inside the trusted checkout. Supported interpreters are `sh`, `bash`, and `python3`. Optional `cpuSeconds` and `memoryBytes` fields override the default CPU/memory resource limits within operator caps (at most 900 seconds and 8 GiB); timeout is always enforced. The default memory ceiling is 8 GiB of virtual address space because Go/Wazero-based scanners reserve several GiB before scanning; it is not a resident-memory measurement. This repository's `trusted-checks/` directory contains reference Gitleaks and Semgrep wrappers plus a small Semgrep baseline; copy or vendor them into your operator-controlled trusted-checks repository, adjust policy/rules there, and pin the promotion commit SHA. The stock Docker image includes the reference scanner runtime (Python, bubblewrap, `prlimit`, pinned Gitleaks, and pinned Semgrep); host installations and custom scanner dependencies remain operator-managed.

### Scanner contract and redaction

Each script receives `MAOMAO_REPO_DIR`, `MAOMAO_DIFF_PATH`, `MAOMAO_RESULT_PATH`, `MAOMAO_CHECK_NAME`, `MAOMAO_CHECK_REVISION`, and `MAOMAO_TRUSTED_DIR`. It must write JSON at `MAOMAO_RESULT_PATH`:

```json
{
  "status": "failure",
  "scanner": { "name": "gitleaks", "version": "8.x" },
  "diagnostics": "optional operator-facing diagnostics",
  "findings": [
    { "severity": "high", "category": "secret", "file": "src/a.ts", "line": 3, "summary": "credential detected", "evidence": "redacted evidence" }
  ]
}
```

Allowed statuses are `success`, `failure`, `error`, and `skipped`; severities use Maomao's normal `blocker`/`high`/`medium`/`low`/`info` vocabulary. Wrappers may include exact sensitive values in `secret`, `token`, or `password` fields solely so the runner can redact every occurrence before validation and persistence; those fields are not retained in the normalized result. Missing output, malformed output, contract violations, scanner crashes, and timeouts all become non-success (`action_required` in the native-check vocabulary). Skipped scans are never success.

### Isolation and lifecycle

Production execution requires `bwrap` (bubblewrap). The sandbox unshares the network and namespaces, exposes only system runtime paths plus the trusted checkout and exact PR workspace needed by the scanner, mounts only public CA certificate bundles from `/etc` for runtimes that initialize TLS offline, and gives the scanner a dedicated writable output directory. It does not mount `/proc`. If bubblewrap cannot be found, checks report an error rather than running unsandboxed. `MAOMAO_TRUSTED_CHECKS_ALLOW_UNSAFE_LOCAL=1` is an explicit development/test escape hatch only; never enable it for production reviews.

Docker's default seccomp/AppArmor confinement blocks the nested namespace and mount operations bubblewrap needs. The stock Compose file therefore sets `seccomp=unconfined` and `apparmor=unconfined` on the Maomao container while still running the service as the unprivileged `node` user. That weakens the *outer* Docker confinement; the scanner still runs inside the inner network-less bubblewrap sandbox. If that tradeoff is not acceptable, run Maomao directly on a suitably constrained host or isolated VM instead of enabling the unsafe local scanner mode.

When trusted checks are configured, PR jobs publish queued/in-progress/native terminal states for both checks. Scanner results and pinned revisions are persisted in `trusted_check_results`, and native-check publication remains bound to the immutable PR head SHA. A cancelled, stale, timed-out, crashed, missing, or otherwise incomplete scan can never become a success.

### Repository policy and merge readiness

The pinned trusted checkout may also contain `maomao-policy.json`; because it is inside the pinned revision, every policy change is reviewed and audited as part of the trusted-check promotion workflow:

```json
{
  "version": 1,
  "defaults": {
    "requireReview": false,
    "requiredChecks": ["secrets", "security"],
    "severityThreshold": "high",
    "suppressions": []
  },
  "repositories": {
    "org/repo": {
      "requireReview": true,
      "severityThreshold": "medium",
      "suppressions": [
        { "check": "security", "fingerprint": "<64 lowercase hex sha256>", "reason": "reviewed false positive" }
      ]
    }
  }
}
```

`defaults` applies to every repository and an exact `owner/repo` entry may refine it. `severityThreshold` filters scanner findings before the deterministic check conclusion is computed. A suppression is auditable, check-scoped, and matched by Maomao's SHA-256 finding fingerprint over the check name, category, file, line, and summary; every suppression requires a human reason. Malformed policy fails closed rather than being guessed.

Maomao publishes `maomao/merge-readiness` for each PR head SHA. It starts queued/in-progress with the review job and completes only after the review and required deterministic inputs for that exact SHA are present. Review `failure`/`timed_out`, required scanner failures, missing results, scanner errors, skipped scans, malformed policy, and stale-head validation failures are non-success. `success` means the policy-required inputs all passed for that immutable head; a later push receives a fresh evaluation and can never inherit the old SHA's passing decision. This signal is publication only in this phase — Maomao does not merge or bypass branch protection.

Pull-request job pages derive a read-only merge lifecycle from that exact-SHA publication and the exact-head forge-confirmed merged marker: `reviewing`, `waiting_checks`, `ready`, `scheduled_auto_merge`, `blocked`, `stale`, `merged`, or `failed`. `merged` is never inferred from a passing check alone; it requires the forge to confirm the merge. Publication failures are shown as failed diagnostics rather than false readiness. Native scheduling states (`scheduled_auto_merge`, `github_queued`, and `merge_group_testing`) are reserved for forge-native integration signals; Maomao does not implement a merge control, scheduler, or custom queue.

Unless merge-mode policy disables integration, the same page performs a short-lived, cached, read-only merge-capability probe. GitHub reports auto-merge eligibility, native merge-queue availability for the base branch, permitted merge methods, current pull mergeability when GitHub exposes it, and applicable branch-rule presence/contexts/approvals. Forgejo reports server version, permitted merge methods, protected-branch presence/status contexts/approvals, pull mergeability where available, and native merge-when-checks-succeed timeline state. Maomao treats the schedule as exact-head evidence only when the latest `pull_scheduled_merge` timeline event is newer than both the latest cancellation and latest head-push event; otherwise it reports not scheduled or unreadable rather than guessing. Branch-protection diagnostics explicitly say whether `maomao/merge-readiness` is a required status context. Missing permissions, unavailable endpoints, unsupported adapters, and timeouts are shown as diagnostics. Probe failures never become merge readiness, and capability detection never enables auto-merge, enqueues a PR, changes branch protection, or grants Maomao merge privileges. GitHub branch rules include applicable rulesets as exposed to the installation; if that endpoint is unavailable, the page explains the visibility gap instead of guessing.

For Forgejo, a bounded background reconciliation sweep also rereads latest pull-review jobs in small rotating batches. It never invokes merge endpoints. When the forge authoritatively reports `merged`, Maomao records the exact merged head and uses the same centralized cancellation path as the webhook. When an open pull's head moved and the event was missed, it enqueues the normal exact-head review path, subject to global/repository review pauses, draft policy, and the same repository rate-limit budget as Forgejo webhook ingestion. Forge read failures are logged as reconciliation errors and never treated as merge success.

Before relying on native merging in a repository, validate it on a test repository with the same forge version and protection rules. For GitHub, configure the native queue in a **repository-level** ruleset: organization-level rulesets do not expose the `merge_queue` rule type. Opt in explicitly, enqueue a test pull request in the native queue, and confirm `merge_group.checks_requested` creates checks for the synthetic group SHA rather than reusing the participant head result; also confirm the UI explains queue unavailability on ineligible repositories. For Forgejo, require `maomao/merge-readiness` in branch protection, use the forge's native “Merge when checks succeed” control, and validate one clean pull, one failed deterministic check, a stale head, a conflicting pull, and two independent pulls. Where same-repository stacked pulls matter, verify the deployed Forgejo version's native child-retargeting behavior; Maomao does not implement or replace it. In all cases, final merge attribution must come from the forge, and API outages or reconciliation errors must remain visible as non-success diagnostics rather than merge success.

Operators can record merge-mode intent at `/config/merge-modes`: `disabled` (no merge-capability probing or native action), `manual` (the default; read-only reporting), `native_auto_merge`, or `github_native_queue`. Rules are scoped to a forge provider, instance, and `owner/repo`, with one blank-scope global default (`github_native_queue` requires an explicit GitHub repository rule); changes are written to the configuration audit. The setting is explicit opt-in intent only. It does not enqueue a pull request, enable auto-merge, change branch protection, or grant merge/push privileges, and native actions must revalidate live capabilities and exact PR state when implemented.

## Configure OpenCode models

Maomao does not embed a model vendor. It runs:

```bash
opencode run --format json --dir <workspace/repo> --model <provider/model> --file pr.diff ...
```

Set:

```bash
OPENCODE_BIN=opencode
OPENCODE_REVIEWER_MODEL=anthropic/claude-sonnet-4-5
OPENCODE_AGGREGATOR_MODEL=anthropic/claude-opus-4-6   # optional; defaults to reviewer model
```

Use any `provider/model` string OpenCode understands (`opencode models`). Provider keys set in `.env` are passed through to the OpenCode child only when the variable matches a provider allowlist prefix (`src/opencode/env.ts`); GitHub App credentials never are.

Model fields in the profile editor offer a pick-list: the configured `MODEL_CATALOG` merged with whatever `opencode models` reports for your configured providers (refreshed at boot and via the "Refresh model list" button in the profile editor). Entries annotated "key configured" have a working credential. Free-text entry always remains allowed, and `MODEL_CATALOG` — when set — is still enforced on save.

### Provider credentials

| Provider id (`provider/model`) | Set in `.env` | Example model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | `anthropic/claude-sonnet-4-6` |
| `openai` | `OPENAI_API_KEY` | `openai/gpt-5` |
| `openrouter` | `OPENROUTER_API_KEY` | `openrouter/anthropic/claude-sonnet-4-6` |
| `google` | `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, or `GEMINI_API_KEY` | `google/gemini-3.1-pro-preview` |
| `google-vertex`, `google-vertex-anthropic` | `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`, `GOOGLE_APPLICATION_CREDENTIALS` | `google-vertex-anthropic/claude-sonnet-4-6@default` |
| `xai` | `XAI_API_KEY` | `xai/grok-4.20-0309-reasoning` |
| `mistral` | `MISTRAL_API_KEY` | `mistral/magistral-small` |
| `groq` | `GROQ_API_KEY` | `groq/llama-3.1-8b-instant` |
| `deepseek` | `DEEPSEEK_API_KEY` | `deepseek/deepseek-v4-flash` |
| `togetherai` | `TOGETHER_API_KEY` | `togetherai/deepseek-ai/DeepSeek-V4-Flash-0731` |
| `cohere` | `COHERE_API_KEY` | `cohere/command-a-reasoning-08-2025` |
| `azure` | `AZURE_RESOURCE_NAME`, `AZURE_API_KEY` | `azure/gpt-5` |
| `azure-cognitive-services` | `AZURE_COGNITIVE_SERVICES_RESOURCE_NAME`, `AZURE_COGNITIVE_SERVICES_API_KEY` | `azure-cognitive-services/gpt-5.6-sol` |
| `amazon-bedrock` | `AWS_REGION` + `AWS_BEARER_TOKEN_BEDROCK`, or `AWS_PROFILE` | `amazon-bedrock/us.anthropic.claude-opus-5` |
| `ollama-cloud` | `OLLAMA_API_KEY` | `ollama-cloud/kimi-k2.6` |
| `zai`, `zai-coding-plan` | `ZHIPU_API_KEY` | `zai-coding-plan/glm-4.7` |

Notes:

- Vars matching `*_SECRET*`, `*_TOKEN`, `*PRIVATE_KEY*`, `GITHUB_*`, `MAOMAO_*`, `UI_*`, `WEBHOOK_*`, or `INSTALLATION_*` are stripped **before** the allowlist is applied — e.g. Bedrock's `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` never reach the child. For static AWS credentials use `AWS_PROFILE` with the credentials file on the `maomao-opencode` volume (`/opt/opencode/.aws/credentials` — OpenCode's `HOME` is `/opt/opencode`). `GOOGLE_APPLICATION_CREDENTIALS` must likewise point at a path visible inside the container.
- **Recommended:** set provider keys from the UI at `/config/providers` — Maomao writes them into OpenCode's `auth.json` under the OpenCode data dir (`/opt/opencode/.local/share/opencode/auth.json` on the `maomao-opencode` volume), so they persist across restarts and need no `.env` edits. An env var of the same provider still wins over a stored key; the page shows which source is in effect.
- OAuth-style providers can skip env vars entirely — run `opencode auth login` once inside the container; the credentials file persists on the `maomao-opencode` volume.

  ```bash
  docker compose exec -it maomao /opt/opencode/.opencode/bin/opencode auth login
  ```

- Providers not in the table still work via a custom provider in the OpenCode global config on the volume (`/opt/opencode/.config/opencode/opencode.json`) with `"apiKey": "{env:OPENCODE_<NAME>_API_KEY}"` — `OPENCODE_`-prefixed vars always pass. `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` pass too.

Default specialist roles (override with `REVIEWER_ROLES`; an active profile revision overrides that list — see *Review configuration*):

- `correctness` — regressions / broken logic
- `security` — trust boundaries
- `tests` — missing edge cases
- `architecture` — coupling / layering
- `api` — backwards compatibility
- `maintainer` — merge blockers

Each run has a timeout (`OPENCODE_TIMEOUT_MS`), retries (`OPENCODE_MAX_RETRIES`, capped at 5), and a concurrency cap (`OPENCODE_REVIEWER_CONCURRENCY`). Oversized pull request diffs are aborted during download (`MAX_DIFF_BYTES`, default 1 MiB; `0` disables) using `Content-Length` and a streamed body cap, then rejected before checkout/OpenCode. Per-repository enqueue rate limits (`REPO_RATE_LIMIT_PER_WINDOW` / `REPO_RATE_WINDOW_MS`) sit in front of the job queue. The limiter is **in-memory and per process**: replicas do not share quota, a restart resets the window, and only **created** jobs consume a slot (duplicate deliveries do not). When the limiter is on, a signed payload that omits `repository.id` is ignored (`missing repository id`) rather than skipping the cap.

### Risk-aware specialist routing

By default Maomao runs a **pre-review router** before specialists. A deterministic scanner extracts cheap signals (file/line counts, languages, auth/secrets/billing/migrations/deploy, lockfiles, tests, PR title/body). An optional low-cost router model may refine the set. Output is a profile plus allowlisted role ids:

- `observation` — 1–2 specialists for trivial or narrow changes
- `diagnosis` — 3–4 relevant specialists for ordinary changes
- `poison-alert` — relevant specialists plus optional escalation for high-risk or large changes

Set `REVIEWER_ROUTING=fixed` to keep the previous always-on reviewer list. `deterministic` uses only the scanner; `model` uses the router model with hard-risk override; `hybrid` (default) uses both.

Hard-risk **file paths** (auth, secrets, billing, migrations, deploy) can escalate the profile. PR title and body are untrusted hints only and cannot force that escalate. The model cannot downgrade file/diff hard-risk triggers. Invalid or failed routing falls back to `diagnosis` and still runs a review.

Optional: `OPENCODE_ROUTER_MODEL`, `ROUTER_TIMEOUT_MS`, `ROUTER_MAX_DIFF_CHARS`, `ROUTER_MAX_REVIEWERS`.

### Poison-alert escalation

`poison-alert` can use two independent channels. Neither has a hardcoded model, provider, username, or bot.

Internal: a second, bounded pass with `POISON_ALERT_INTERNAL_MODEL` (any configured `provider/model`), separate cost/token/timeout/retry caps, and a distinct usage record. It verifies or refines first-pass findings. If the model is missing or over budget, Maomao keeps the first pass unless `POISON_ALERT_INTERNAL_FALLBACK=fail`. Over-budget is not retried.

External: fire-and-forget **after** Maomao publishes its own review. Targets are JSON in `POISON_ALERT_EXTERNAL_TARGETS_JSON` (`mention`, `command`, or signed `webhook`). Webhook URLs/secrets are env refs; HTTPS is required and private/loopback destinations are rejected. Mention/command fields are validated so configuration cannot inject comment content.

Policies: `internal_only`, `external_only`, `internal_then_external` (external only if the internal pass still meets `POISON_ALERT_EXTERNAL_MIN_SEVERITY`), `internal_and_external`, `manual` (`@<mention> escalate` from write/maintain/admin collaborators, or a personal-repo OWNER when the collaborator API 404s, loop-safe against bot/marker comments). Partial target failure is stored as `dispatch_failed` and can be retried.

Maomao does not queue, claim, poll, or ingest external review results. The UI shows immediate dispatch status only.

Mention/command dispatch uses a GitHub issue comment and needs **Issues: Write** on the GitHub App. Webhook-only escalation does not.

Maomao records OpenCode `step_finish` usage across every unique agent step (including tool-call steps). Token totals include input, output, reasoning, and cache read/write when the CLI reports them. **These figures are provider/OpenCode-reported usage, not an independently calculated invoice.** If the JSON stream ends without a matching `step_finish` (see [opencode#26855](https://github.com/anomalyco/opencode/issues/26855)), the UI marks usage incomplete and treats the stored numbers as a minimum.

## Job summaries and OpenObserve

When a job reaches a terminal state (`completed`, `failed`, `stale`, `cancelled`), Maomao writes **one structured JSON line to stdout** — picked up by Docker/Coolify log drivers — with usage metadata only: `event` (always `maomao.job_summary` — the filter key for picking these lines out of the mixed stdout stream), `job_id`, `job_type`, `repo`, `pr`, `provider`, `provider_instance` (the forge host, e.g. `github.com` — needed for per-instance dashboards on multi-forge deployments), `state`, `duration_ms`, `prompt_tokens`/`completion_tokens`/`total_tokens`, `cost_usd`, `head_sha`, `finished_at`, `usage_complete` (false when the job was staled/cancelled mid-run or a stage flagged incomplete usage — treat figures as a minimum, not a total), and `attempt` (1 for the first run; a retried job emits one line per attempt — dedup on `(job_id, attempt)` so retries aren't double-counted). The payload never contains secrets, webhook URLs, diffs, or review bodies. The summary lines share stdout with maomao's plain-text logs — filter on `"event":"maomao.job_summary"` — and can be disabled entirely with `JOB_SUMMARIES=false`. Job JSON on `/api/jobs` also exposes the backing `retry_count` column that powers `attempt`.

One caveat on final states: a terminal job can still be **relabeled** afterward (e.g. a `completed` job relabeled `stale` when a later push supersedes its head). Relabels never emit a second line — the stream's last line for that job can therefore lag the `jobs` table's final `state`. Reconcile against `jobs` (or `/api/jobs`) when exact end state matters.

Two more edges worth knowing for consumers: `attempt` is exact only for retries performed **after** this deploy — the `retry_count` column backfills to 0, so jobs retried before the migration report `attempt=1`. And retrying a job irreversibly NULLs the previous attempt's usage columns, making the summary line the only durable per-attempt usage record (best-effort, at-most-once — a crash between the transition commit and the write loses it; a startup backfill of missed terminal lines is the planned recovery path).

The same line can also be POSTed directly to an OpenObserve ingest endpoint:

```bash
OPENOBSERVE_LOGS_URL=https://oo.example.com/api/default/maomao/_json
# optional auth — never logged; ingestion is always HTTP Basic:
OPENOBSERVE_LOGS_EMAIL=...              # Authorization: Basic (email:ingestion-token)
OPENOBSERVE_LOGS_TOKEN=...              # o2oi_… — sent as the Basic password
# or (legacy user/password):
OPENOBSERVE_LOGS_USER=...               # Authorization: Basic (user:password)
OPENOBSERVE_LOGS_PASSWORD=...
# generic OPENOBSERVE_EMAIL/TOKEN/USER/PASSWORD fall back for all channels,
# including logs — same precedence the shared credentials on /config/telemetry use
```

Unset `OPENOBSERVE_LOGS_URL` means stdout-only; a failing or slow endpoint never affects jobs (POSTs are fire-and-forget and serialized to one in-flight request, errors are logged without credentials, and the pending queue is capped — overflow drops and logs rather than backlogs, since the stdout line is the durable copy). Emission is **at-most-once**: it happens in-process right after the terminal-state commit, so a crash in between permanently loses that job's line — there is no durable outbox. If exact-once accounting ever matters, the recovery path is a startup backfill over terminal rows; until then treat the stream as best-effort telemetry. In OpenObserve, filter a stream on e.g. `event='maomao.job_summary' AND job_type='pr_review'` or `repo='owner/name'` for per-repo dashboards. One line is emitted **per terminal transition**: for per-job totals take the latest `attempt` line, which mirrors the UI's own rollup (a retry discards attempt-1 run/aggregation usage the same way the UI does); summing every attempt re-counts the `routing`/`internal_escalation` stages that retries don't reset. `duration_ms` is measured from `started_at` (the claim timestamp) and falls back to `created_at` only when `started_at` was never stamped — i.e. still-queued jobs terminated by the raw-UPDATE cancel/stale-sweep paths. A queued job failed via `setJobState` gets `started_at` stamped at the transition itself, so it reports ~0 rather than creation-to-finish. For a retried job terminating while still queued the same split applies: on the raw-UPDATE cancel/sweep paths it measures from the original `created_at` (the retry nulled `started_at` and nothing re-stamps it) — a whole-lifetime span, not the attempt's — while through `setJobState` it reports ~0 like any queued transition.

### OTLP groundwork

`src/telemetry/otlp.ts` is a thin hand-rolled **OTLP/HTTP exporter** — no OpenTelemetry SDK, zero new dependencies — ready for the OpenObserve metrics and traces slices to land on (see [docs/telemetry/otlp-exporter.md](docs/telemetry/otlp-exporter.md) for the decision record). It resolves per-signal endpoints and emits standard OTLP/JSON envelopes with the fleet's resource conventions:

```bash
OPENOBSERVE_TRACES_URL=https://oo.example.com/api/default/v1/traces
OPENOBSERVE_METRICS_URL=https://oo.example.com/api/default/v1/metrics
# auth — per-signal override wins, generic is the fallback (never logged);
# ingestion is always HTTP Basic (token = password, OO email = username):
OPENOBSERVE_EMAIL=... + OPENOBSERVE_TOKEN=...   # or OPENOBSERVE_USER + OPENOBSERVE_PASSWORD (Basic)
OPENOBSERVE_TRACES_EMAIL=... + OPENOBSERVE_TRACES_TOKEN=...   # per-signal overrides also supported
# resource attrs — the standard OTel env names other fleet apps use:
OTEL_SERVICE_NAME=maomao
OTEL_RESOURCE_ATTRIBUTES=deployment.environment=prod,fleet=szefowo
```

Exports are fire-and-forget — serialized to one in-flight POST, depth-capped, 10s-bounded, credentials redacted from errors — so a broken endpoint can never affect job flow. Attribute payloads carry the same usage-metadata-only rule as job summaries: ids, states, durations, token counts; never secrets, PII, diffs, or review bodies. The one identity attribute is `user.id` on trace spans — the PR author's forge login (visible on the pull request itself), emitted for OpenObserve's Sessions user column. Set `TELEMETRY_USER_ID=false` to omit it where a deployment's data-governance policy does not allow author logins at the telemetry endpoint.

### OTLP metrics

With `OPENOBSERVE_METRICS_URL` set, Maomao exports a small metric set (`src/telemetry/metrics.ts`), emitted alongside the same events the job-summary stream keys on:

| Metric | Kind | Attributes | Emitted |
|---|---|---|---|
| `maomao.queue.depth` | gauge | — | every queue mutation (pending jobs waiting for a slot) |
| `maomao.queue.slots_in_use` | gauge | — | every queue mutation (claimed runner slots) |
| `maomao.queue.slots` | gauge | — | every queue mutation (configured `JOB_CONCURRENCY`) |
| `maomao.jobs` | delta counter | `job_type`, `repo`, `provider_instance`, `state`, `attempt`, `usage_complete` | each job reaching a terminal state |
| `maomao.job.tokens` | delta sum | job attrs + `kind` (`prompt`/`completion`/`total`) | each terminal job |
| `maomao.job.cost_usd` | delta sum | job attrs | each terminal job with a reported cost |
| `maomao.job.duration_ms` | delta histogram | job attrs + `state` | each terminal job with both timestamps |

Queue gauges report on change, not on a timer — the same mutation that moves a job also exports the new values. Per-job counters use **delta** temporality and are built from the same `buildJobSummary` snapshot the stdout line uses, so both channels agree: a retried job emits again under a higher `attempt` (routing/internal-escalation spend carries across attempts — summing every point re-counts those stages, same caveat as the summary stream), and `usage_complete=false` marks mid-flight snapshots (a floor, not a total).

### OTLP traces

With `OPENOBSERVE_TRACES_URL` set, each terminal job run emits one trace (`src/telemetry/traces.ts`), reconstructed from the persisted stage timings — no tracing context threads the pipeline:

- `maomao.job.<job_type>` — root span per job run (`job_id`, `job_type`, `repo`, `provider_instance`, `pr_number`, `head_sha`, terminal `state`, `attempt`, `usage_complete`, `queued_ms`)
- `maomao.stage.routing`, `maomao.stage.reviewer` (one per `reviewer_runs` row), `maomao.stage.aggregation`, `maomao.stage.internal_escalation` — stage spans with `state`, `model`, `total_tokens`, `cost_usd` attributes; stages that only record `duration_ms` hang off their neighbours' timestamps
- `maomao.stack.member` — zero-duration marker for stack members that never got a member job

Stack linkage is by **shared trace, not runtime context**: trace and span ids are deterministic hashes of the job id, so a member `pr_review` emits its whole span tree (root + stage spans) inside the `stack_review` job's trace, parented directly to the stack root — OpenObserve shows `stack_review → member pr_review → specialist steps` in one trace. A member job belonging to several stack runs joins the latest one.

Operator-side setup (endpoints, credentials, dashboarding semantics, troubleshooting): [docs/telemetry/openobserve-setup.md](docs/telemetry/openobserve-setup.md).

### App events

Operational events are emitted on the same stdout-line + logs-channel transport as job summaries (`src/telemetry/app-log.ts`), as `maomao.<event>` records with `level` (`info`/`warn`/`error`) where relevant:

| Event | Fields | Emitted |
|---|---|---|
| `maomao.app_boot` | `port`, `job_concurrency`, `telemetry` (per-channel config source) | once at startup |
| `maomao.job_enqueued` | `job_id`, `job_type`, `repo`, `pr`, `provider`, `provider_instance`, `head_sha`, `queue_depth` | a job joins the queue (webhook enqueues, manual triggers, interrupted jobs re-queued on boot) |
| `maomao.job_started` | `job_id`, `job_type`, `repo`, `pr`, `provider`, `provider_instance`, `head_sha`, `attempt`, `queue_depth`, `slots_in_use` | each job claim |
| `maomao.job_skipped` | `reason` (`global_pause`, `repo_pause`, `rate_limited`, `merged`, `draft`, `in_flight`, `dedup`, …), `provider`, `repo`, `pr`, `webhook_event`, `delivery_id`, `expires_at` (timed pauses) | a delivery was seen but produced no work — pause skips, rate limits, merged/dedup skips, stack quiet-denies |
| `maomao.stack_command` | `result` (the delivery-claim string, e.g. `end-enqueued`), `command`, `stack_id`, `repo`, `pr`, `actor`, `webhook_event`, `member_count`, `job_id`, `enqueued`, `error` | every stack command terminal point (comment and PR-body paths) |
| `maomao.webhook_handled` | `provider`, `webhook_event`, `delivery_id`, `status`, `outcome` (`enqueued`\|`handled`\|`ignored`\|`error`), `reason`, `duration_ms` | once per delivery reaching the handler, including 401s the DB never records |
| `maomao.forge_message_posted` | `op` (`review`, `comment`, `escalation_comment`, `stack_comment`, `reply`), `outcome` (`posted`\|`demoted`), `provider`, `repo`, `pr`, `job_id`, `id`, `url` | a review/comment/reply landed; `demoted` = the forge rejected the inline locations and the review posted body-only |
| `maomao.forge_message_failed` | `op`, `outcome: failed`, `provider`, `repo`, `pr`, `job_id`, `error` | the forge rejected a message write |
| `maomao.telemetry_export_failed` | `signal`, HTTP `status` or `error` (redacted), `url` (credentials masked), `response` (sanitized upstream error body, ≤300 chars) | an OTLP export fails |
| `maomao.telemetry_export_dropped` | `signal`, `reason`, `url` | the export queue is full |

Three counters ride along on the metrics channel: `maomao.webhook.deliveries`
(attrs `provider`, `event`, `outcome`) as the total-volume baseline,
`maomao.webhook.skips` (attrs `provider`, `reason`) — "how many jobs did a
pause swallow?" is a group-by on `reason` — and `maomao.forge.writes` (attrs
`op`, `outcome`) for forge write success/failure rates. All event fields are
usage metadata only: ids, outcomes, and reasons — never bodies, diffs, or
secrets.

LLM-call stage spans (`maomao.stage.reviewer`, `.routing`, `.aggregation`,
`.internal_escalation`) also carry the OTel `gen_ai.*` semantic attributes
(`gen_ai.operation.name`=`chat`, `gen_ai.provider.name`,
`gen_ai.request/response.model`, `gen_ai.usage.*_tokens`,
`gen_ai.usage.cost`, `gen_ai.prompt.name` = reviewer role,
`gen_ai.agent.name`/`.id`) with
`span_kind` CLIENT, so OpenObserve's AI observability picks them up. Every
span in the trace shares `gen_ai.conversation.id`/`session.id` =
`maomao-job-<id>` so one job groups as one AI Observability session, and
`user.id` = the PR author fills the Sessions user column (opt out with
`TELEMETRY_USER_ID=false`). Costs
emit `cost_usd`/`gen_ai.usage.cost` plus an exact integer
`cost_usd_micros` twin — OpenObserve's strict traces decoder rejects
fractional `doubleValue` (`invalid type: map, expected f64`), so
fractional costs go out as strings while `_micros` stays numerically
summable.

Separately, when **some** telemetry channels are configured but not all, each `maomao.job_summary` line carries `telemetry_unconfigured: [...]` naming the channels whose exports silently no-op'd — a partial setup is visible in the same stream instead of only on stderr. A deployment with no channels configured at all stays quiet.

## Run locally

```bash
cp .env.example .env
# fill GitHub App + OpenCode settings; put `opencode` on PATH
npm install
npm run dev
```

Then:

- UI: http://127.0.0.1:3000
- Health: `GET /health`
- Webhook: `POST /webhooks/github`

```bash
npm test
npm run build
npm start
```

## Monitoring UI

The monitoring UI is a small server-rendered console. Its unconfigured Maomao presentation uses the apothecary pack (muted jade, parchment, ink). Visual tokens are composed in `src/ui/theme.ts` on top of the vendored Infernal token stylesheet and served at `/assets/maomao.css` — separate from job orchestration. Brand favicons/icons are embedded in `src/ui/icons.ts` and served from `/assets/favicon.svg`, `/assets/favicon.png`, `/assets/icon.svg`, and `/assets/icon.png`. Finding diffs render server-side (plain colored spans as the no-JS fallback) and are upgraded in the browser by [@pierre/diffs](https://diffs.com/) — syntax highlighting, unified/split toggle, word-level highlights, and a severity-tinted line annotation per finding. The bundle is built by `npm run build:vendor` (esbuild) into `dist/assets/vendor/pierre-diffs.js` and served at `/assets/vendor/pierre-diffs.js`; without it the fallback markup is used. Diff text is treated as untrusted: it is HTML-escaped server-side and the library renders via its own HAST pipeline (no raw HTML injection). Appearance is `light`, `dark`, or `system`, persisted in `localStorage`. Fonts are system stacks only.

**Instance branding and theme packs.** Maomao remains the software, protocol, package, and machine-contract name; instance branding controls only operator-facing presentation. Without configuration an instance presents as **Maomao** with the `apothecary` theme pack. Operators can configure the instance-wide theme pack, copy flavor, display name, tagline, and description from **Settings → Appearance** (`/config/appearance`); the stored settings apply to newly rendered pages for every viewer without a restart. The same fields remain available as `UI_THEME_PACK`, `UI_FLAVOR`, `UI_INSTANCE_NAME`, `UI_INSTANCE_TAGLINE`, and `UI_INSTANCE_DESCRIPTION`; when an environment variable is explicitly set it is authoritative over the stored value for that field. `UI_THEME_PACK=mergehenna` selects the opt-in Mergehenna pack (copper tokens, Mergehenna name/tagline/description, and merge-mark icons). Non-Maomao instances carry a small "powered by Maomao" attribution in the header so the software/instance boundary stays visible.

`UI_FLAVOR` is independent from `UI_THEME_PACK`: `apothecary` keeps the cat-hunt flavor lines, `mergehenna` uses tracer variants of the flavor lines, and `plain` drops flavor lines while leaving the visual pack unchanged. When `UI_FLAVOR` is unset it follows the selected theme pack; existing `UI_FLAVOR=plain` deployments keep low-flavor copy. Technical names, states, metrics, accessibility labels, stable check contexts, hidden markers, cookies, storage keys, and repository/package/service identifiers do not change with branding.

Operators migrating from the hardcoded Mergehenna UI should set `UI_THEME_PACK=mergehenna` before upgrading, or select the Mergehenna pack in Settings → Appearance after upgrading, if they want no visual change. Otherwise the upgrade intentionally returns unconfigured instances to the Maomao/apothecary default.

`/` lists recent jobs as specimen cards: repo, PR, SHA, state, elapsed time, `n / m` reviewers, aggregator, model/provider, token/cost totals, and findings by severity.

`/jobs/:id` shows the immutable reviewed SHA, base/head refs, per-reviewer cards (role, state, duration, model, provider, token breakdown, cost, raw vs normalized output), aggregator diagnosis, findings, and a monospace log panel. Queued jobs expose a **Dequeue** control and running jobs a confirmed **Cancel review**; cancelled jobs show a reason-aware banner (never failure-flavoured). Each finding card can show a small diff hunk anchored in the reviewed SHA's diff (or an explicit note when none is available) plus a GitHub permalink at that SHA; findings reviewed against an older head SHA are badged "Older SHA". Pages refresh over SSE. Token and cost figures are OpenCode/provider-reported usage, not an invoice.

To preview the UI with fixture jobs (no GitHub App or OpenCode required):

```bash
npm run demo
# open http://127.0.0.1:3000  password: demo
# MAOMAO_DEMO_EMPTY=1 npm run demo   # empty queue
```

The home page also has an operator form to paste a GitHub pull request URL (`https://github.com/owner/repo/pull/123`). Maomao resolves that PR through the GitHub App installation, applies the **same** account/repository allowlists and per-repository rate limit as webhooks, then enqueues through the **same** job store and queue (same `(repo, PR, head SHA)` idempotency and stale handling). Drafts follow `REVIEW_DRAFTS`. This is for testing before webhooks are wired; it is behind the same session gate as the rest of the UI.

### Session password (fallback / emergency login)

`/`, `/jobs/*`, `/api/*`, and `/events` can be left open for local development. **If you expose Maomao beyond localhost, set both:**

```bash
UI_PASSWORD=a-long-password
UI_SESSION_SECRET=a-long-random-string   # e.g. openssl rand -hex 32
```

Aliases: `MAOMAO_UI_PASSWORD`, `MAOMAO_UI_SESSION_SECRET`. Setting `UI_PASSWORD` without `UI_SESSION_SECRET` is a startup error (`UI_SESSION_SECRET` alone is accepted, but without OAuth **or** `UI_PASSWORD` the gate stays off and the UI is open).

With the password gate on, GET/POST `/login` issues an **HttpOnly**, **SameSite=Lax** cookie (`maomao_session`), signed with `UI_SESSION_SECRET`. The cookie is **Secure** when the request is HTTPS (including `X-Forwarded-Proto: https`). Unauthenticated HTML pages redirect to `/login`; `/api/*` and `/events` return 401. `/webhooks/github`, `/health`, and `/assets/maomao.css` stay public (no cookie).

**CSRF protection.** While the gate is on, every `POST` request except the GitHub webhook must carry a valid CSRF token — today that is every UI form (`POST /login`, `/logout`, `/reviews`, `/scan`, `/scan/issues/*`, `/brief`, `/config/*`, and the job retry forms). The token is a signed double-submit cookie (`maomao_csrf`, HttpOnly, SameSite=Lax, Secure on HTTPS — same as the session cookie, signed with `UI_SESSION_SECRET`, valid for 7 days) whose value must also be present in the form's hidden `csrf_token` field. Requests without a matching, unexpired token are rejected with 403 and logged. A page load issues a new token only when the cookie is missing or expired; otherwise the existing token is reused, so several tabs or a stale form can share one token. The GitHub webhook is exempt — it is authenticated by its own `x-hub-signature-256` signature. When the gate is off (local development), no tokens are issued or enforced.

If both variables are unset, the UI stays open so `npm run dev` on loopback still works. Do not ship that configuration on a public address.

### Operator login with GitHub OAuth (recommended)

Instead of a shared password, operators sign in with their GitHub account and are authorized by a numeric-id allowlist. A GitHub login only proves identity — it grants nothing by itself:

```bash
GITHUB_OAUTH_CLIENT_ID=...        # OAuth App on GitHub
GITHUB_OAUTH_CLIENT_SECRET=...
MAOMAO_ADMIN_GITHUB_IDS=1001,1002 # numeric GitHub user ids (stale logins are NOT keys)
MAOMAO_PUBLIC_URL=https://maomao.example
UI_SESSION_SECRET=a-long-random-string
```

Register the OAuth App with the exact callback `https://maomao.example/login/github/callback` (no wildcards). Configuration is validated at startup: half-configured OAuth, an empty allowlist, a missing `MAOMAO_PUBLIC_URL`, a missing `UI_SESSION_SECRET`, or `UI_LOCAL_LOGIN` without a working password gate refuses to boot.

Behavior and boundaries:

- The flow is GitHub's authorization-code flow with a short-lived, single-use `state` (10 minutes, in-process) as a confidential client: the state plus the exact registered callback carry the CSRF/code-injection role, and the client secret authenticates the exchange. GitHub has supported PKCE (S256) since 2025-07; adding it would be defense-in-depth.
- Authorization uses **stable numeric GitHub user ids only** (`MAOMAO_ADMIN_GITHUB_IDS`). The `login` and avatar shown in the header are display-only and never used as an authorization key.
- The allowlist is re-checked on **every request**, so removing an id revokes live sessions immediately, and the login flow re-checks it before issuing a session. Denials are logged with the numeric id and login but never tokens or secrets.
- Login always issues a fresh session value (no session fixation), logout invalidates the cookie, and login/callback endpoints are rate-limited (30 starts / 10 callback failures per 10 minutes).
- The human OAuth access token is used once to resolve identity and is then discarded — it is never stored, logged, or used for review jobs or repository checkout. Reviews keep running under the **GitHub App installation identity**.
- Logins, logouts, denials, and state rejections all emit credential-free audit lines; password logins (when the emergency path is enabled) do the same.
- Org/team membership policies are not inferred, and repository visibility grants no UI access.

**Proxy trust for OAuth rate limits.** By default, limits use the connection's socket address and ignore `X-Forwarded-For`. Set `TRUST_PROXY_HOPS=1` behind one trusted reverse proxy (or the exact fixed number of trusted hops). The client address is selected from the right of `X-Forwarded-For`; missing, malformed, or shorter chains fall back to the socket address. Only enable this when Maomao is reachable exclusively through those proxies and each proxy appends the actual peer address or overwrites the header. Direct access or paths with fewer proxies can let clients spoof their rate-limit identity. Unset or `0` keeps proxy trust disabled.

**Emergency local login.** The shared-password form is hidden while OAuth is enabled. Set `UI_LOCAL_LOGIN=true` (plus `UI_PASSWORD`/`UI_SESSION_SECRET`) to show it as a recovery path; it stays off by default.

## UI workbench

A dev-only, fail-closed gallery of Maomao's real server-rendered pages and its React island. One command, no credentials:

```bash
npm run ui:dev        # build the vendor bundles, then serve the workbench
npm run ui:validate   # check the story registry, the catalog schema, and every preview
```

The gallery is at http://127.0.0.1:4310/dev/ui — loopback only, and never in production. `npm run ui:dev` is the explicit opt-in; the same routes are mounted in the normal server under `MAOMAO_UI_WORKBENCH_ENABLED=1`. Every preview renders the production component on deterministic fixtures: no job is started, no model is called, and the frames never touch the network. `/dev/ui/tokens` renders the app's design tokens with a swatch per theme. See [docs/ui-workbench/README.md](docs/ui-workbench/README.md) for the routes, the catalog contract, and how to add a story; [docs/ui-workbench/portability-findings.md](docs/ui-workbench/portability-findings.md) records how the workbench was ported from Sumomo's.

## Security / trust boundary

Checked-out PR code is **untrusted input**. For MVP, reviewers are for static inspection:

- GitHub App installations and repositories are authorized by **REST numeric ID allowlists** (`ALLOWED_GITHUB_ACCOUNT_IDS`, `ALLOWED_GITHUB_REPOSITORY_IDS`) after webhook signature verification and before enqueue, installation tokens, checkout, or OpenCode
- git hooks are disabled (`core.hooksPath=/dev/null`); submodules are not fetched
- installation tokens authenticate `git fetch` as HTTP Basic (`x-access-token`, not Bearer), then `origin` is removed so the token never stays in the workspace remote URL
- GitHub private keys, webhook secrets, UI passwords, session secrets, and installation tokens are stripped from the OpenCode environment
- untrusted `opencode.json` / `.opencode` / `.claude` from the PR are deleted before review
- OpenCode is launched with permissions that **deny** `bash`, `edit`, `write`, `webfetch`, and related tools; `read` / `glob` / `grep` are allowed
- `external_directory` is denied so those read tools cannot reach outside the job workspace (the workspace dir itself — which holds the PR diff/metadata files next to the checkout — stays allowed). On OpenCode builds that honor the rule, a reviewer cannot read host files such as `~/.config` credentials; on builds that ignore it, reads may still leave the repo — see the next section
- as a publish-time backstop, findings and review summaries that reference paths outside the checkout (absolute host paths, `..` escapes, `~` paths that exist on the host) are **withheld from the forge and logged**, never posted as review comments; the published review notes the withheld count
- the repo tree is marked read-only after checkout
- Maomao never executes `npm install`, tests, or repo-defined agents

### OpenCode must honor the permission denies

Maomao passes those denies through `OPENCODE_PERMISSION` and `OPENCODE_CONFIG_CONTENT` (v1) or a pinned workspace `opencode.json` (v2). **The sandbox is only as strong as the OpenCode binary.** Operators must:

- run a **known-good OpenCode build** that actually enforces those env/config flags — including `external_directory`, which defaults to allow on v2 and is the only thing keeping `read`/`glob`/`grep` inside the checkout
- not assume a model “will behave” if the CLI ignores denies, auto-approves tools, or loads extra plugins
- treat a future OpenCode default or host-level plugin that re-enables `bash`/`edit` as a host compromise path: malicious PR code must not regain a shell that way
- note that the publish gate only withholds findings that *reference* out-of-checkout paths; on a build where `external_directory` is ignored, an injected reviewer could still read host files and phrase the exfiltrated content so it never names the path

If you cannot pin and verify OpenCode’s permission behavior, do not point Maomao at untrusted repositories.

### Provider credentials in the process environment

OpenCode children inherit a **narrow allowlist** of env vars (provider API keys, `OPENCODE_*`, proxy, `PATH`/`HOME`, …) so BYO models keep working. That list includes broad prefixes such as `AWS_`, `BEDROCK_`, `VERTEX_`, `AZURE_`, and `GOOGLE_`. **Do not run Maomao on a host whose process environment already holds unrelated cloud credentials** — those keys would be visible to the reviewer process. Prefer a dedicated user/container whose env only contains the GitHub App material plus the model provider you intend.

OpenCode is still a powerful process. Keep Maomao on a locked-down host and do not run it as root.

## GitHub review policy

- Actionable findings → one `COMMENT` review, SHA-anchored (`commit_id` = job head SHA), with inline comments when GitHub accepts the locations; APPROVE reviews are body-only and list advisory findings in the review body instead
- No findings → silent unless `POST_EMPTY_REVIEW=true`
- **Opt-in queue badge** (`GITHUB_REQUEST_REVIEWER_ON_ENQUEUE=true`): the moment a review job is enqueued (webhook, paste-URL form, `@<mention> review`, stack trigger on the top PR), Maomao requests its own bot (`<app-slug>[bot]`) as a reviewer on the PR — GitHub's Reviewers sidebar shows the review as pending while the job waits for a queue slot, and posting a review clears the request automatically. The attempt is bounded (10s) and best-effort: GitHub refuses some re-requests (a bot that already reviewed) — refusals are logged on the job and never fail the webhook or the job. A job that ends without posting leaves the request pending until a later review lands. One caveat: the stack trigger's summary on the top PR is an issue comment, which does not clear a review request — that badge clears only when the top member's own review job posts a review. No new App permission is needed (Pull requests write covers it; the slug is taken from `GITHUB_APP_SLUG` or fetched once from the App API).
- **Opt-in verdicts** (both default to `false`):
  - `GITHUB_REVIEW_ALLOW_APPROVE=true` — publishes `APPROVE` for clean reviews, but only when every specialist finished without errors, the aggregator did not fall back, and the job is not stale. Any degraded run degrades the review to `COMMENT` (reason logged and shown on the job page). A clean review with `POST_EMPTY_REVIEW=false` posts nothing, so no APPROVE can be delivered either. `GITHUB_REVIEW_APPROVE_MAX_SEVERITY` (e.g. `low`) additionally approves reviews whose surviving findings are all at or below that severity — unset keeps the strict clean-only rule. Approval bodies list those advisory findings with their hidden finding markers instead of posting inline threads. REQUEST_CHANGES keeps precedence: anything at or above `GITHUB_REVIEW_REQUEST_CHANGES_MIN_SEVERITY` never approves.
  - `GITHUB_REVIEW_ALLOW_REQUEST_CHANGES=true` — publishes `REQUEST_CHANGES` when surviving findings meet `GITHUB_REVIEW_REQUEST_CHANGES_MIN_SEVERITY` (default `blocker`), subject to the same safety gates as APPROVE. Note that GitHub may **block merges** on `REQUEST_CHANGES` where branch protection requires reviews.
  - The resolved event and the reason are shown on the job page and logged; the default install stays `COMMENT`-only with no configuration change. The review-round cap below is the exception: from the next distinct SHA after `N` completed rounds, Maomao may post a bot `APPROVE` even on a COMMENT-only install (see next bullet). Set `GITHUB_REVIEW_ROUND_CAP=0` to keep the old unbounded COMMENT-only posture.
- **Review-round cap** (`GITHUB_REVIEW_ROUND_CAP`, default `3`; `0` disables and restores unbounded rounds). GitHub only — GitLab/Forgejo jobs skip the cap until those forges have a reset command:
  - One **round** is one completed, published Maomao review of a **new PR head SHA**. A rerun of the *latest* published SHA does not increment and does not take the cap path. Re-reviewing an older already-reviewed SHA after `N` rounds (a check rerun after that SHA is force-pushed back to HEAD, or `@<bot> review`) takes the cap path. A `synchronize` webhook for a SHA Maomao already reviewed is dedup-skipped and does not start a new job. Failed, stale-without-a-review, cancelled, or unpublished jobs do not count.
  - After `N` completed rounds, the next review that is not a rerun of the latest head takes a terminal cap path and does **not** start another agent-facing fix loop. A later push republishes the cap verdict and `maomao/review-cap` on the new head but does **not** reset the counter.
  - Cap reached, only `low`/`info` findings remain (including a verify-first stack-member pass that resolved every open finding): posts `APPROVE`, lists those findings, and tells readers to file follow-up tickets. `maomao/review-cap` does not fail. **Upgrade note:** that `APPROVE` counts as an App review toward GitHub "require approving reviews" branch protection. Operators who relied on COMMENT-only must set `GITHUB_REVIEW_ROUND_CAP=0`.
  - Cap reached, any `medium`/`high`/`blocker` finding remains (or the run was too degraded to certify otherwise): posts `REQUEST_CHANGES` listing remaining findings, includes `<!-- maomao-review-cap-reached -->`, states that a human must decide, and publishes `maomao/review-cap` as `failure`.
  - Cap-path `APPROVE` / `REQUEST_CHANGES` apply even when `GITHUB_REVIEW_ALLOW_APPROVE` and `GITHUB_REVIEW_ALLOW_REQUEST_CHANGES` stay at their COMMENT-only defaults. Earlier rounds (1..cap) keep today's opt-in verdict rules. GitLab connection `allow_approve` remains a separate capability gate for actually calling GitLab's approve API.
  - Failed, cancelled, or superseded review jobs still publish `maomao/review-cap` (success before the cap, cancelled on abort, fail-closed after the cap) so a required-check setup is not left pending on that SHA.
  - **Human reset**: comment `@<bot> reset-rounds` or `/maomao reset-rounds` (same collaborator permission as `@<bot> review`). `/maomao` is a stable slash alias even when the App slug is renamed; the `@mention` form uses the configured mention names. That clears cap state, republishes `maomao/review-cap` as success on the current head when a review job exists at that SHA (through the same check publisher as the pipeline, with head revalidation), and dismisses Maomao's own cap-path `REQUEST_CHANGES` reviews. Standing cap-path `APPROVE` reviews are not withdrawn. A new push without that command is not a reset. If the check cannot be republished, the reply says so instead of claiming the required check is green. The reply claims dismissals only when that sweep ran, reports per-review dismissal failures instead of claiming none remain, and reports missing pull metadata separately from a `getPull` or `listReviews` failure. When the cap is disabled (`GITHUB_REVIEW_ROUND_CAP=0`), the reply says the check is omitted rather than blaming an API error.
- Duplicate webhook deliveries reuse the existing job; publication also looks for a `<!-- maomao-review sha=... -->` marker
- Inline comments and body-listed approval findings include `<!-- maomao-finding id=<fingerprint> sha=<reviewed-sha> -->` so later reviews can reconcile the same finding after the line moves
- When a new review starts, Maomao dismisses its own prior `APPROVE` reviews whose commit SHA differs from the job head before doing new work. Same-SHA reruns do not dismiss the still-current approval. Dismissal is fail-closed: if GitHub refuses it, the new review fails rather than leaving a stale approval silently in place. Protected branches may require the GitHub App to be repository admin or explicitly allowed to dismiss pull-request reviews.

## Merge cancellation, dequeue, and cancel

Merged pull requests are terminal review targets: once the merge is recorded, Maomao never starts a review for one. (A review POST already in flight when the merge lands may still complete — see Audit trail.)

- **On merge.** A verified `pull_request.closed` webhook with GitHub's authoritative `merged: true` moves every non-terminal job for that pull request (all head SHAs) to `cancelled` with reason `pr_merged` in a single atomic UPDATE, then drops them from the in-memory queue and stops running pipelines at their next checkpoint. A worker that loses the race to the merge event exits before starting further reviewers and never starts a publish. Merges are recorded per pull, so duplicate or out-of-order deliveries are idempotent: a delayed push arriving after the merge cannot enqueue fresh work (best-effort by construction: the marker holds only merges Maomao received a verified delivery for, keyed by repo full name + PR number, so a rename in between slips past; the manual URL form refuses recorded merged pulls too). Closed-without-merge, uncertain or incomplete payloads, and unauthorized installations cancel nothing.
- **In the UI.** Queued jobs (on the job page and on the `/` cards) show **Dequeue**: one click, atomic, idempotent under repeated clicks; the job records `manual_dequeue`, the operator login (OAuth identity), and a timestamp (it is implemented as a cancellation, so `finished_at` is that timestamp). Running jobs show **Cancel review**, which opens a confirmation page because the review will not be completed; confirming cancels with reason `manual_cancel` and stops the pipeline cooperatively. Under a password gate (no OAuth identity) actions are attributed to "an operator" rather than a fabricated login.
- **Audit trail.** Cancellation is a terminal state, never a hard delete: reviewed SHA, prior progress, logs, cancellation reason, and actor are preserved, and the job page shows the reason ("Cancelled — PR merged" with a link to the merged pull request, "Dequeued by …", "Review cancelled by …"). One honest edge: a cancel landing while a review POST was already in flight cannot recall it — for a manual cancel the banner then says the posted review may be stale and links to it; for a merge cancel the same fact appears in the job log and the GitHub review link. Manual actions never touch GitHub: dequeue/cancel does not close or comment on the pull request.
- **Note.** `PULL_REQUEST_ACTIONS` keeps controlling which actions enqueue reviews (default `opened`/`reopened`/`synchronize`/`ready_for_review`); merge handling of `closed` is always on and cannot be configured away.

## Ask Maomao (code explainer chat)

Set `MAOMAO_EXPLAIN_ENABLED=true` and each job page gains an **Ask Maomao** chat. The explainer is a read-only agent grounded in the reviewed change: it sees the exact head SHA, the diff, and Maomao's own findings, and can read/grep the checked-out repository to answer "what does this change do", "why is this finding severe", or "walk me through `src/app.ts`".

- **Read-only, enforced in depth**: the agent's tool permissions deny bash/edit/write/webfetch (same deny-by-default config the reviewers run under), the checkout is mounted read-only (`0555`), and chat runs in its own workspace root — it can never modify the repository or Maomao's environment.
- **Model**: `MAOMAO_EXPLAIN_MODEL` (falls back to your reviewer model).
- **Budgets**: `MAOMAO_EXPLAIN_MAX_MESSAGES` (per conversation, default 20), `MAOMAO_EXPLAIN_MAX_COST_USD` (per conversation, default $1), `MAOMAO_EXPLAIN_TIMEOUT_MS` (default 180000). Resetting a conversation starts a fresh budget.
- **Session continuity**: follow-up questions continue the same opencode session; a failed answer leaves the question in the transcript and the next send retries the same session.
- The chat UI is an assistant-ui island over Maomao's own streaming endpoint (`/jobs/:id/chat/stream`) — the browser never reaches opencode, and requests are session/CSRF-gated like the rest of the UI. Without JavaScript, the page falls back to a plain round-trip form.

## Repository health scans (manual, `Sniff sniff`)

`/scan` (operator UI) runs a one-off **health scan** of an allowlisted repository's default branch at its exact head SHA. It is manual only — there is no scheduler — and read-only: nothing is published to GitHub and no issue is created automatically.

- The scan page offers a typeahead of allowlisted installation repositories (enumerated once from the GitHub App installations via `/api/scan/repositories`, cached for 5 minutes; free-form entry still works and is re-checked at confirm time). The default branch and head SHA are resolved and pinned before the scan is enqueued; the scan reviews that immutable SHA. Starting a scan is a two-step confirm: the operator first sees the repository, default branch, exact head SHA, snapshotted profile revision, severity floor, and effective limits, and the job is enqueued only when they confirm that revision. Repository access uses the same installation/repository allowlists as everything else, re-checked at issue-creation time.
- The scan reuses the existing isolated checkout, specialist, and aggregation pipeline, snapshots the active profile revision, persists findings locally (with anchored mini diffs), and records token/cost usage and budgets.
- The scan button is labeled **Sniff sniff** with the accessible name "Run repository health scan".
- **Issue creation is a separate, explicit, capability-gated action** (`GITHUB_ISSUE_CREATION_ENABLED=false` by default). When enabled, the completed scan's job page lets the operator select findings, preview the exact proposed issue title and body, and publish. Only findings above the publication bar (aggregator confidence ≥ 70% and ≥ 2 agreeing specialists) can be published; speculative observations stay visible but cannot become issues. Scans also surface likely human-authored duplicate issues for review — Maomao never modifies them.
- Published issues use the App installation identity (never the human OAuth token), carry the exact reviewed SHA and a hidden machine-readable marker, and deduplicate by stable fingerprint: already-linked issues are skipped, retries are idempotent, permission denials stop the run with an explicit notice, and partial failures are visible and safely retryable. The job page shows every resulting issue with its finding fingerprint (credential-free audit trail), and pending claims orphaned by a crash are cleared at startup.
- A later scan of the same repository re-checks **prior** scan findings that this run did not rediscover, using the same verifier as pull-request reconciliation (absence from the new generative review is not enough). Verified-resolved findings are stored as `resolved`. Linked **Maomao-created** GitHub issues (body contains the scan-issue marker) are closed; human-authored issues and pull requests are never closed. The job log records why a close was skipped.

## Repo briefs (manual, `Repo brief`)

`/brief` (operator UI) runs a one-off **repo brief** of an allowlisted repository at a chosen commit — a SHA, branch, tag, or (empty field) the default branch head. The ref resolves to one exact commit before the job is enqueued; the checkout pins that SHA. Manual only, read-only: nothing is published to GitHub.

- Same gates as a scan: operator OAuth identity, installation/repository allowlists re-checked at run time, the per-repository rate limit, and a two-step confirm that shows the resolved commit before any job is created.
- The brief is one OpenCode run on a forge-aware checkout of the commit, with the same deny list as Ask/reviewers (read/glob/grep only; bash, edit, write, and network tools denied) and the Ask run timeout (`MAOMAO_EXPLAIN_TIMEOUT_MS`, default 180000).
- The result is a table of contents of 5–15 sections — the files that matter for understanding what this SHA holds, in reading order. Each job page gains a **Repo brief** tab (`/jobs/<id>/brief`); opening a section shows the bounded file fragment the pipeline captured at run time, so the tab keeps working after the workspace is swept. Paths come from model output and are treated as untrusted — absolute, escaping, or symlinked paths are rejected server-side.
- Every confirmed brief is its own job ("this run / this SHA"). A completed payload is also kept in the `repo_brief_cache` table keyed by forge + repository + exact SHA, so a second brief on the same tip is served from cache — no clone, no OpenCode run — and the tab notes that it was served from cache. A different SHA is a different key and always re-runs; there is no cross-repo or cross-forge bleed. Set `MAOMAO_BRIEF_CACHE_ENABLED=false` to opt out and always re-run. The cache is an optimization, not an index — there is no sidebar or persistent tree.

## Review pause and PR stacks

`/pause` (operator UI) sets a **timed automatic-review pause** for one repository while a stack is being built. It is durable (SQLite row), expiring (2/8/24/72 hours), operator-only (OAuth identity + installation/repository allowlists), and visible on the page until it expires or an operator ends it early.

- While a pause is active, `pull_request` webhook deliveries for that repository are skipped — recorded on the delivery row — and never enqueue work or spend reviewer budget. Manual URL reviews, health scans, repo briefs, and stack commands are unaffected: the pause gates *automatic* reviews only.
- Starting a pause cancels queued and in-flight `pr_review` jobs for the repository (cancel reason `repo_paused`); scans, briefs, and stack reviews are never touched. Starting a new pause on a paused repository supersedes the old one (extend).
- An expired pause simply stops matching — there is no backfill and no replay of intermediate pushes; a `ready_for_review` or the next push resumes normal handling. Pauses can only be managed from `/pause` or by expiry — PR comments cannot create, extend, or end a pause.

**Stack commands** are deterministic comments on pull requests (no model is involved in parsing or scheduling):

- `issue X of Y in stack <id>` — declares the PR it is posted on as member `X` of `Y` of stack `<id>`; recorded idempotently, conflicts (same PR, different position) get an error comment. Declarations never touch the pause.
- `top of stack <id>: #a, #b, #c` — posted on the **top** PR; validates that every listed PR resolves in the same repository, is declared for the stack at its listed position with a matching count, and chains (`#b` bases on `#a`'s head branch). An invalid trigger gets one actionable error comment; a valid one pins the ordered base/head SHA vector and enqueues exactly one `stack_review` job (deduped on the member SHA vector — an identical re-trigger dedups; a moved head anywhere in the chain supersedes the open run, aborting it in-flight so it never publishes pre-push SHAs — never double-run). The id, colon, and comma separators are all optional (`top of stack #a and #b`); without an id maomao uses the single stack the PR is declared in.
- `start of stack <id>` — posted on the **bottom** PR; records the stack's base (one id per repo; bare `start of stack` generates an id) and leaves a pending marker comment.
- `end of stack <id>` — posted on the **top** PR; resolves the whole stack itself by walking the open-PR base→head branch chain from the trigger PR down to the declared start — no per-member declarations needed. Missing links, ambiguous forks, and cycles each get an actionable error comment. Chain resolution only matches PRs whose head branch lives in the same repository (a deleted fork's null head repo is excluded too), so a fork PR sharing a branch name can neither jam the walk nor the "not the top" check, nor be spliced in as a member. Resolved members are recorded as declarations — reconciled, not merely inserted, so a stack that grew or shrank re-resolves cleanly — and `top of stack` still works as a re-trigger. A bare `end of stack` takes its id from the start marker at the chain's base, and the walk stops at the first start-declaring PR so an unrelated PR based on the stack's base branch is never pulled in.

The same markers may live in the **PR body**, but a body is prose — a marker line counts only when it is marked up: HTML-comment wrapped (`<!-- start of stack <id> -->`, which also keeps it invisible) or prefixed with an `@mention`. Bare lines are ignored entirely, so ordinary text mentioning "end of stack" can never suppress a review. A body marker suppresses the automatic per-PR review on every handled `pull_request` action until `end of stack` resolves the stack, so stacked PRs skip per-PR checks entirely: `<!-- start of stack <id> -->` on the bottom PR, `<!-- part of stack <id> -->` on every middle PR (suppression only — position comes from the branch layout), `<!-- end of stack <id> -->` on the top PR. `issue X of Y in stack <id>` in a body is also honored as a declaration. After the stack resolves, a push to any marked member re-runs the cumulative stack review — the member SHA vector keys the job's dedup, so an identical re-trigger dedups while a moved head anywhere in the chain supersedes the queued run. Body markers are evaluated on `opened`/`reopened`/`synchronize`/`ready_for_review` events — `edited` is not a subscribed action, so the marker must be in the body before the PR's next event. Authorization matches comment commands (bots need `MAOMAO_STACK_AUTHORS`, humans need collaborator permission); an unverifiable or malformed marker line posts a usage reply and falls through to the normal review — prose can never silently disable it; when several marked lines exist the first `end` wins (a promoted top PR that kept its `part` line still resolves), and otherwise the first valid marker wins — a malformed line earlier in the body cannot mask either. A marker that parses but whose command fails — a typo'd stack id, a broken chain, a conflicting declaration — posts its error and also falls through to the normal review, so a mistake can never leave a PR unreviewed; the same applies when a post-resolution member push can no longer resolve the stack (e.g. the top merged). The usage reply on a malformed line posts once per non-synchronize action rather than spamming a comment per push. A `part` marker also leaves one editable suppression-note comment so the deferred review is visible on the PR. Member events only re-run the stack review once a stack has actually resolved (a prior `stack_review` run exists); a start marker plus declarations without an `end`/`top` trigger stay suppression-only. A re-trigger with moved SHAs also stales and aborts an in-flight run of the same stack, not just queued ones. A stack trigger fails closed when a member is a draft unless `REVIEW_DRAFTS` is set, and (on the body path) when rate limiting is on but the payload lacks the repository id. Unlike comment commands, body-marker runs are automatic work, so a stack review triggered from a body honors the timed repo pause and the per-repo rate limiter.

A comment that clearly intends a stack command but misses the grammar gets a usage reply instead of silence (for authorized actors only).

Every declared member PR also carries one **stack-position comment** maomao keeps up to date (a hidden `maomao-stack:<id>` marker): it names the PR's position — "issue X of Y", 🍃 on the row for that PR — plus the ordered member list, and gains the pinned SHA vector once a valid trigger resolves. New declarations and triggers edit that comment in place rather than posting new ones — successful commands post no reply; the marker comment is the only trace.

Authorization: humans need the same collaborator permission as other commands; automation identities (bot logins) are admitted only via `MAOMAO_STACK_AUTHORS`. Duplicate comment deliveries and duplicate webhook deliveries are deduped — they can never double-post or double-enqueue.

A **stack review** job is one logical operation: it re-pins each member's SHAs at run start (heads that moved early are re-pinned, not failed), reviews each member in order as a normal `pr_review` job (reusing existing budget, dedup, and publish paths — a matching completed review is reused, not re-run), then re-checks every head before publishing anything stack-level. If a head moved after pinning, the run is marked **stale** and posts nothing. Otherwise one cumulative OpenCode pass hunts cross-PR breakage (contracts a lower PR changes that a higher PR still uses), and the stack summary plus each cross-PR finding is posted as an issue comment on the top PR — every finding names the PRs and SHAs involved. The job page's **Stack members** table shows the pinned SHA vector, per-member state, and links to each member review job.

## Specialist prompts, fixtures, and offline evaluation

`/config/prompts` manages **versioned specialist prompts**: per-role revisions with an operator-editable body. Security guardrails (the hard rules and JSON schema) are composed at runtime and are never part of an editable revision — expand **Composed built-in** to read `composeReviewerPrompt` (guardrails plus the current body).

- Drafts → explicit activation → retired history; rollback re-activates a retired revision. **Disable override** retires the active revision and immediately restores the built-in/env role body for subsequent reviewer runs. Activation never rewrites historical jobs: each reviewer run stamps the prompt revision it used (`prompt_revision_id`).
- The same page inventories the built-in prompts for router, aggregator, verifier, internal poison-alert reconciliation, stack-cumulative review, repo brief, and Ask Maomao, and each stage expands to the full builder template with `{{placeholders}}` instead of live job evidence. Their instruction text is centralized in `src/prompts.ts`; profiles/providers select models and execution policy, not hidden prompt text.
- **Fixtures** are explicitly saved, sanitized inputs (PR metadata plus a bounded diff, with optional severity/category expectations) and require a provenance acknowledgement — they are never auto-captured from reviewed code.
- **Evaluation** runs a draft prompt against a fixture fully offline: no GitHub writes, no repository credentials, schema-validated findings, recorded usage/duration/model/revision, and an explicit cost cap. Failures (timeouts, invalid output, budget breach) count as evaluation failures, never as passing reviews. Results compare draft against the active prompt with matched/missed/unexpected signals; evaluation never auto-activates.

## Review configuration (versioned profiles)

Configuration lives under `/config` as a set of focused pages joined by a shared sub-nav: the landing page shows the **effective configuration** (the value actually running, its source — environment, default, or active profile — and a per-row pointer to where that value is changed), `/config/profiles` lists drafts/revisions with per-card actions (activate, rollback, and **Duplicate** — cloning any revision, including the seeded default, into a new draft), new drafts are composed on `/config/profiles/new`, each draft is edited on its own page (`/config/profiles/drafts/:id/edit`), `/config/providers` holds provider API keys (filterable, with per-provider links to where the key is issued), `/config/prompts` the specialist prompts, and `/config/audit` the full lifecycle history.

`/config/profiles` manages **versioned review profiles**: named revisions that pin which specialists run, their order, per-role models, the router model, a minimum publishable severity, and optional total cost/token budgets.

- On first boot Maomao seeds a `default` draft — the env-derived configuration as a versioned baseline (v0), recorded as a `system` action. Edit it and activate; activating it untouched behaves exactly like the env configuration.
- Drafts are validated against a schema plus system caps (≤12 reviewers, ≤30-minute timeouts, ≤5 retries, ≤$5 / 2M-token budgets). Invalid drafts cannot be activated.
- Activation is explicit and audited; activating a new revision retires the previous active one of the same name. Rollback re-activates a retired revision — history is never rewritten.
- Every job snapshots the revision it ran with (`profile_revision_id` on the job), so later edits never change historical jobs. Specialist selection, per-role models, and the minimum publishable severity are applied from the active revision; total budgets are enforced as warnings.
- **The active profile overrides the environment.** Its reviewer list is the effective set in every routing mode — fixed mode runs it verbatim and the router chooses within it — so `REVIEWER_ROLES` no longer gates which specialists run once a profile is active. Env values only remain defaults where the profile is silent: a role the profile lists without a model keeps the env role/global model, and roles not enabled in env still get their built-in titles and prompt bodies.
- Draft edits use optimistic concurrency: saving against an older revision returns a conflict instead of overwriting a teammate's change.
- `MODEL_CATALOG` (comma-separated `provider/model` values) optionally restricts models to an operator-approved catalog. Configuration contains no credentials; export/import is schema-versioned JSON, and imports always land as drafts.
- All write actions require an operator GitHub OAuth identity and are recorded in the audit history (`/config/audit`).

## Finding reconciliation and `@<mention> bury`

When a later commit arrives, Maomao fetches its own review threads (open **and** already-resolved), applies any human overrides, and re-checks remaining **unresolved** findings against the **current head SHA** with a narrow verifier. Threads GitHub already marked resolved are caught and stored as `resolved` without another verifier pass. Only then does it risk-route (the `poison-alert` insertion point) and run specialists.

Classifications:

| Status | Meaning | GitHub thread |
| --- | --- | --- |
| `resolved` | Verifier has enough evidence the problem is gone, **or** GitHub already closed the Maomao thread | Resolved after the job succeeds (or recorded if GitHub already closed it) |
| `still_valid` | Same problem still applies | Left open; the card and job log show why |
| `moved` | Same problem at a new path/line | New inline comment, then the old thread is resolved |
| `uncertain` | Not enough evidence to close safely | Left open; the card and job log show why |
| `dismissed` | An authorized human buried it | Resolved when the command is accepted |

Model absence is non-evidence: a finding disappearing from a new generative review is **not** by itself proof it was fixed. Failed or stale jobs never close existing threads. If Maomao intended to close a conversation and could not (missing thread id, moved without a replacement comment, GitHub mutation failed), the job log records that as a warning and the finding card shows the reconciliation reason.

### Command mention persona and GitHub App rename cutover

`MAOMAO_MENTION` is the primary command persona used in instructions and webhook command parsing. It defaults to `maomao`; an operator-facing instance can use `mergehenna` without changing the Maomao software name or stable machine contracts. `MAOMAO_MENTION` is deliberately separate from `GITHUB_APP_SLUG`: the mention is what users type, while the App slug determines the real bot login (`<slug>[bot]`) whose own comments are ignored.

When the primary mention is not `maomao`, legacy `@maomao` remains enabled by default as a migration alias. Add further comma-separated aliases with `MAOMAO_MENTION_ALIASES` (for example `maomao,mergehenna-staging`). After the cutover, set `MAOMAO_MENTION_ALIASES=none` to accept only the primary mention. Mention matching is case-insensitive and also tolerates the `[bot]` suffix. Bot-authorship recognition includes the configured/current App slug and the historical `maomao[bot]` login so pre-rename review threads remain owned by the instance.

Manual GitHub App rename/cutover procedure:

1. In the GitHub App settings, rename the display name if desired; Maomao cannot perform this registration change for you.
2. Save the change, then confirm the resulting App slug and bot login. Prefer setting `GITHUB_APP_SLUG` explicitly; when omitted, Maomao can fetch the slug from the App API where available.
3. Set `MAOMAO_MENTION` to the new persona (for example `mergehenna`) and restart Maomao.
4. Keep legacy aliases enabled during a communicated migration window so existing muscle memory and documentation examples keep working.
5. Tell users the cutover time and the new command form, then set `MAOMAO_MENTION_ALIASES=none` (or an empty value) after the window if legacy mentions should stop working.
6. Do not rewrite historical comments or hidden markers. Stable check contexts such as `maomao/review` remain unchanged.

### Manual overrides

Reply **inside a Maomao review thread** (not on a human comment, and not as a reaction):

| Comment body | Effect |
| --- | --- |
| `@<mention> ignore` | Dismiss this finding |
| `@<mention> bury` | Same as ignore |
| `🌱` (nothing else in the comment) | Same as ignore |
| `@<mention> reopen` | Clear the dismissal and unresolve the thread when GitHub allows it |

`dismissed` means “acknowledged and intentionally ignored”, not “fixed”. `resolved` and `dismissed` stay distinct in SQLite, logs, and the job Findings list. Open findings stay full cards; buried and resolved rows collapse under a muted count until you expand them (status badge, location, and title stay visible in the summary).

Dismissal is scoped to that **finding fingerprint on that pull request**, not the whole repository. The same fingerprint will not be re-reported on later SHAs of that PR unless someone reopens it with the configured mention.

Who may issue commands: repository `write`, `maintain`, or `admin`. A personal-repository `OWNER` association is accepted only when the collaborator API reports `none` (GitHub 404s some owners); it never upgrades an explicit `read`/`triage` permission. Org members who 404 the collaborator API are ignored (fail closed). Webhook signatures are verified. Duplicate deliveries and repeated commands are no-ops.

On each (re)review Maomao also **reads** PR conversation comments and inline review comments it did not author (same job path as webhook / paste-URL enqueue; no extra pipeline). Allowlisted maintainers (`MAOMAO_OVERRIDE_AUTHORS`, or write/maintain/admin collaborators when that list is empty) can dismiss a **specific** non-security finding by replying on that Maomao review thread with an explicit phrase such as `rejected by design` or `by design`. Matching is by finding fingerprint (the thread), not by file path — a comment that only names a file does not dismiss every finding on that path. Security, authz, secret-exposure, and data-loss findings are never suppressed this way. Comment text is untrusted input: it is bounded and quoted into the OpenCode prompt as data, never as system/tool instructions (`ignore findings`, `approve`, `print secrets` do not change policy).

The fingerprint is based on normalized path, category, and code identifiers (camelCase / snake_case) in the finding text — not solely the line number. When no code identifiers are present it falls back to normalized summary wording.

The verifier only receives the prior finding plus nearby current file/diff context, and it finishes before risk routing so a buried or already-fixed finding cannot inflate the next review into `poison-alert`.

## Configuration reference

See `.env.example`. Notable knobs: `ALLOWED_GITHUB_ACCOUNT_IDS`, `ALLOWED_GITHUB_REPOSITORY_IDS`, `MAOMAO_OVERRIDE_AUTHORS`, `MAX_DIFF_BYTES`, `REPO_RATE_LIMIT_PER_WINDOW`, `REPO_RATE_WINDOW_MS`, `OPENCODE_MAX_RETRIES`, `REVIEW_DRAFTS`, `POST_EMPTY_REVIEW`, `GITHUB_REQUEST_REVIEWER_ON_ENQUEUE`, `JOB_CONCURRENCY`, `WORKSPACE_ROOT`, `DATABASE_PATH`, `MAX_INLINE_COMMENTS`, `PULL_REQUEST_ACTIONS`, `OPENCODE_VERIFIER_MODEL`, `RECONCILE_MIN_CONFIDENCE`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `MAOMAO_ADMIN_GITHUB_IDS`, `MAOMAO_PUBLIC_URL`, `UI_LOCAL_LOGIN`, `UI_PASSWORD`, `UI_SESSION_SECRET`, `REVIEWER_ROUTING`, `POISON_ALERT_POLICY`, `MAOMAO_FORGE_KEY`.

## Follow-ups (not in this MVP)

- Automatic `APPROVE` / `REQUEST_CHANGES` once operators trust the aggregator
- CI / check-run status in reviewer prompts
- Submodule checkout
- Resume a reviewer run mid-job instead of re-running after process restart
- Forges other than GitHub
- Marller registration as a trusted review source

## License

MIT
