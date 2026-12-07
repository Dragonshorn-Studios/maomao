import { Hono, type Context } from "hono";
import { isIP } from "node:net";
import { streamSSE } from "hono/streaming";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Config } from "./config.js";
import { JOB_TYPES, type JobStore, type JobType } from "./jobs/store.js";
import { handleGithubWebhook } from "./github/webhooks.js";
import { handleGitLabWebhook } from "./gitlab/webhooks.js";
import { handleForgejoWebhook } from "./forgejo/webhooks.js";
import { ForgeConnectionStore, countConnections, toView } from "./forge/connections.js";
import type { TrustedCheckSettingsStore } from "./checks/settings.js";
import { renderTrustedChecksPage } from "./ui/trusted-checks.js";
import { probeConnection } from "./forge/probe.js";
import { InstanceUrlError } from "./forge/safe-http.js";
import { ChatService } from "./chat/service.js";
import { ChatStore } from "./chat/store.js";
import { renderChatPage } from "./ui/chat-page.js";
import { ChatBudgetError } from "./chat/service.js";
import type { ManualTriggerPort, GithubPort } from "./github/client.js";
import { enumerateGithubInstallationRepositories } from "./github/enumerate.js";
import type { OpenCodePort } from "./opencode/parse.js";
import { authorizeGithubAccount, authorizeGithubRepository, authorizeGithubTarget, logAuthorizationRejection, logRateLimited, rejectUnauthorized } from "./github/authorize.js";
import { registerQueuedReviewer } from "./github/reviewer-request.js";
import { repoRateLimitActive, RepoRateLimiter, WindowRateLimiter } from "./github/rate-limit.js";
import { parseGithubPullUrl, PullUrlError } from "./github/pull-url.js";
import { canIssueOverride } from "./findings/commands.js";
import { dispatchEnqueue, enqueuePullJob } from "./jobs/enqueue.js";
import { cancelJob, cancelJobsForRepoType, cancelJobsForType } from "./jobs/cancel.js";
import { LIVE_JOB_STATES } from "./config.js";
import { effectiveConfigEntries } from "./config-effective.js";
import type { ProfileFieldErrors, ProfileFormValues } from "./config-form.js";
import { decodeProfileAction, decodeProfileForm, applyProfileAction, profileFormToDefinition } from "./config-form.js";
import { KNOWN_REVIEWER_ROLES, PROVIDER_PROBE_PROMPT, promptBodyFromRolePrompt } from "./prompts.js";
import { subscribe } from "./events.js";
import { isProduction, workbenchFlagEnabled } from "./ui-workbench/gate.js";
import { mountWorkbench, WORKBENCH_PREFIX } from "./ui-workbench/mount.js";
import { redactSecrets, truncate } from "./util.js";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  renderConnectionsPage,
  renderScanConfirmPage,
  renderScanIssuePreviewPage,
  renderScanPage,
  renderBriefPage,
  renderBriefConfirmPage,
  renderBriefTabPage,
  renderPausePage,
  PAUSE_DURATIONS,
  renderCancelConfirmPage,
  renderConfigPage,
  renderProfilesPage,
  renderNewProfilePage,
  renderDraftEditPage,
  renderConfigAuditPage,
  renderConfigDeliveriesPage,
  renderProfileForm,
  QUEUE_VIEWS,
  renderHome,
  renderJob,
  renderReviewerBoard,
  setGlobalPauseProvider,
  renderLogin,
  renderPromptConfigPage,
  renderHealthPage,
  renderAppearancePage,
  THEME_CSS,
  THEME_URL,
  INFERNAL_CSS,
  INFERNAL_HREF,
  INFERNAL_URL,
  GUIDED_BUNDLE_HREF,
  PIERRE_DIFFS_HREF,
  CHAT_BUNDLE_HREF,
  primeDiskAssetVersion,
  TYPEAHEAD_HREF,
  TYPEAHEAD_JS,
  MODEL_PICKER_HREF,
  MODEL_PICKER_JS,
  themePackAssets,
  type PageOptions,
  type QueueView,
  type ScanConfirmNotice,
  type ScanIssueCreationData,
  type ScanIssuePreviewItem,
  type ScanPageData,
  type BriefConfirmNotice,
  type BriefPageData,
  type PausePageData,
  type RoleFormValues,
  roleFormValuesFromRole,
} from "./ui/index.js";
import { renderProvidersPage } from "./ui/providers.js";
import { renderGuidedDiffWorkspace, renderGuidedInboxPage, renderGuidedOpenError, renderGuidedSessionPage ,
  type GuidedPublishPanelView,
  type GuidedAttentionPanelView,
} from "./ui/guided.js";
import { parseUnifiedDiff } from "./guided/diff.js";
import { buildGuidedPublishPreview } from "./guided/publish-preview.js";
import { buildGuidedComparison, comparisonOverrides } from "./guided/comparison.js";
import { guidedPoisonAttentionOptional } from "./guided/attention.js";
import { GuidedHumanPublishStore, HUMAN_PUBLISH_PENDING_LEASE_MS, guidedHumanPayloadHash, submitHumanGitHubReview } from "./guided/human-publish.js";
import { guidedWalkthroughView, type GuidedWalkthroughStore } from "./guided/walkthrough-store.js";
import type { GuidedWalkthroughService } from "./guided/walkthrough.js";
import { listGuidedInbox, refreshGuidedInbox } from "./guided/inbox.js";
import { renderTelemetryPage, TELEMETRY_PAGE_HREF, TELEMETRY_PAGE_JS, type TelemetryProbeRow } from "./ui/telemetry.js";
import {
  TELEMETRY_CHANNELS,
  TelemetrySettingsStore,
  maskUrlCredentials,
  resolveChannelAuth,
  resolveChannelUrl,
  telemetryConfigPath,
  type TelemetryChannel,
  type TelemetryChannelConfig,
} from "./telemetry/settings.js";
import { probeTelemetryChannel } from "./telemetry/probe.js";
import { ProviderCredentialStore, opencodeAuthPath, providerAuthSecrets } from "./opencode/credentials.js";
import { opencodeEnvSecrets } from "./opencode/spawn.js";
import { ModelDiscovery } from "./opencode/models.js";
import { parseBriefPayload } from "./jobs/brief.js";
import { MERGE_READINESS_NAME, mergeLifecycleFor } from "./merge/lifecycle.js";
import { MergeCapabilityService } from "./merge/capability.js";
import type { MergeModeSettingsStore } from "./merge/settings.js";
import type { UiSettingsStore } from "./ui/settings.js";
import { resolveInstanceBranding, type UiFlavor, type UiThemePack } from "./branding.js";
import { renderMergeModesPage } from "./ui/merge-modes.js";
import { renderGuidedInboxSettingsPage } from "./ui/guided-inbox-settings.js";
import type { ForgeRegistry } from "./forge/registry.js";
import type { JobRow } from "./jobs/store.js";
import type { FindingRow } from "./findings/types.js";
import type { ConfigPageData } from "./ui/index.js";
import { issueWorthiness, parseAggregatedFindings, type IssueWorthiness } from "./findings/issue-worthiness.js";
import { findingPathViolations } from "./findings/path-boundary.js";
import { SCAN_ISSUE_MARKER_RE, scanIssueMarkerBase } from "./findings/identity.js";
import { githubSecrets } from "./config.js";
import type { JobQueue } from "./jobs/queue.js";
import {
  CSRF_COOKIE,
  CSRF_FIELD,
  CSRF_TTL_MS,
  OAuthStateStore,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  cookieSecure,
  csrfExemptPath,
  csrfRejectReason,
  isPublicPath,
  issueCsrfToken,
  passwordsMatch,
  safeNextPath,
  signOAuthSession,
  signSession,
  uiGateEnabled,
  verifyCsrfRequest,
  verifyCsrfToken,
  verifyOAuthSession,
  verifySession,
  type OAuthSession,
} from "./auth.js";
import { exchangeOAuthCodeDetails, fetchGithubUser, oauthAuthorizeUrl, oauthEnabled } from "./oauth.js";
import {
  GuidedInputError,
  guidedCommentView,
  guidedSessionView,
  type GuidedActor,
  type GuidedCommentInput,
  type GuidedSessionKey,
  type GuidedSessionPatch,
  type GuidedWriteOutcome,
  type GuidedReviewSessionRow,
  validateGuidedRepoPath,
} from "./guided/store.js";

export interface ServerContext {
  config: Config;
  /** Directory holding the esbuild-bundled @pierre/diffs asset (tests may override). */
  vendorAssetsDir?: string;
  store: JobStore;
  queue: JobQueue;
  startedAt: number;
  github?: ManualTriggerPort & Partial<GithubPort>;
  rateLimiter?: RepoRateLimiter;
  /** Injectable transport for the GitHub OAuth operator-login endpoints (tests). */
  oauthFetch?: typeof fetch;
  /** Offline prompt-evaluation runner (never touches GitHub). */
  opencode?: OpenCodePort;
  /** Persisted forge connections (GitLab). Undefined until MAOMAO_FORGE_KEY is set. */
  forgeConnections?: ForgeConnectionStore;
  /** Connection-bound forge registry used for read-only merge capability probes. */
  forge?: ForgeRegistry;
  /** OpenCode provider credential store (auth.json). Defaults to the path the spawned child resolves. */
  providerCredentials?: ProviderCredentialStore;
  /** Live model discovery via `opencode models`; the editor falls back to MODEL_CATALOG when unset. */
  modelDiscovery?: ModelDiscovery;
  /** "Ask Maomao" explainer backend; undefined until MAOMAO_EXPLAIN_ENABLED. */
  chat?: { service: ChatService; store: ChatStore };
  /** SHA-fingerprinted Guided Review walkthrough generation. */
  guidedWalkthrough?: { service: GuidedWalkthroughService; store: GuidedWalkthroughStore };
  /** Encrypted actor-owned credentials and audit rows for deliberate human publication. */
  guidedHumanPublish?: GuidedHumanPublishStore;
  /** Pipeline-owned seam that republishes merge readiness after an exact-SHA human-attention decision. */
  guidedAttentionReevaluate?: (jobId: number) => Promise<void>;
  /** Operator-managed OpenObserve settings for /config/telemetry; defaults to the XDG path. */
  telemetrySettings?: TelemetrySettingsStore;
  /** Operator-managed trusted-check pinning for /config/trusted-checks. */
  trustedCheckSettings?: TrustedCheckSettingsStore;
  /** Operator-managed merge-mode opt-in policy for /config/merge-modes. */
  mergeModeSettings?: MergeModeSettingsStore;
  /** Operator-managed instance branding for /config/appearance. */
  uiSettings?: UiSettingsStore;
  /** Injectable transport for the telemetry connection probe (tests). */
  telemetryFetch?: typeof fetch;
  /** The environment loadConfig consumed; defaults to process.env. Injectable for tests. */
  env?: NodeJS.ProcessEnv;
  /**
   * Resolves the peer address for the dev-only workbench gate. Defaults to
   * the socket address; tests inject a loopback address.
   */
  workbenchPeerAddress?: (c: Context<AppEnv>) => string | undefined;
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_START_LIMIT = 30;
const OAUTH_FAIL_LIMIT = 10;
const OAUTH_WINDOW_MS = 10 * 60 * 1000;
/** Global ceilings (10x per-IP) contain distributed abuse without letting one visitor lock everyone out. */
const OAUTH_GLOBAL_MULTIPLIER = 10;

type AppEnv = {
  Variables: { identity?: OAuthSession };
  Bindings: { incoming?: { socket: { remoteAddress?: string } } };
};

function clientKey(c: Context<AppEnv>, trustedHops: number): string {
  // @hono/node-server supplies the actual IncomingMessage, never a request header.
  const socketAddress = c.env?.incoming?.socket.remoteAddress || "local";
  if (trustedHops === 0) return socketAddress;
  const forwarded = c.req.header("x-forwarded-for")?.split(",").map((ip) => ip.trim());
  // Fail closed for missing/short chains or malformed addresses.
  if (!forwarded || forwarded.length < trustedHops || forwarded.some((ip) => !isIP(ip))) {
    return socketAddress;
  }
  return forwarded[forwarded.length - trustedHops];
}

// ---- Health-scan issue creation helpers ----

/** Checked checkboxes with name `fp[]` arrive as an array of strings (or a single value). */
function fingerprintList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return list
    .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    .map((entry) => entry.trim());
}

/** GitHub refuses writes with 403 (missing permission) or 404 (repo hidden from the App). */
function isPermissionDenied(error: unknown): boolean {
  if (isTransientAbuseLimit(error)) return false;
  const status = (error as { status?: unknown } | null)?.status;
  return status === 403 || status === 404;
}

/**
 * GitHub also uses 403 for transient conditions — abuse detection and both
 * secondary and primary rate limits ("API rate limit exceeded ..."). Those are
 * retryable, not a permission problem.
 */
function isTransientAbuseLimit(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /secondary rate limit|abuse|rate limit exceeded/i.test(message);
}

function duplicateSearchQuery(summary: string): string {
  return summary
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6)
    .join(" ");
}

/**
 * Finding text comes from the scanned repository. Neutralize any fake dedup
 * markers it may contain (so marker-based dedup cannot be spoofed) and redact
 * runtime secrets as defense in depth before the text lands in a public issue.
 */
function sanitizeIssueText(text: string, config: Config): string {
  return redactSecrets(text.replace(SCAN_ISSUE_MARKER_RE, "[neutralized maomao marker]"), githubSecrets(config));
}

function buildScanIssue(config: Config, job: JobRow, finding: FindingRow): { title: string; body: string } {
  const severity = (finding.severity ?? "info").toUpperCase();
  const marker = `${scanIssueMarkerBase(finding.fingerprint)} @ ${finding.reviewed_sha} -->`;
  const evidence = finding.diff_hunk ? `\n\n\`\`\`diff\n${sanitizeIssueText(finding.diff_hunk, config)}\n\`\`\`` : "";
  const body = `${marker}\n\n**${severity}** — ${sanitizeIssueText(finding.summary ?? "", config)}\n\n${sanitizeIssueText(finding.body ?? "", config)}\n\nFile: \`${sanitizeIssueText(finding.current_path ?? "unknown", config)}${finding.current_line ? `:${finding.current_line}` : ""}\`\nReviewed SHA: ${finding.reviewed_sha}\nDiscovered by a manual Maomao health scan (job ${job.id}).${evidence}`;
  return {
    title: `[maomao] ${severity}: ${sanitizeIssueText(finding.summary ?? finding.fingerprint, config)}`,
    body,
  };
}

interface ScanIssueEntry {
  row: FindingRow;
  agreed: string[];
  worth: IssueWorthiness;
}

/**
 * Resolves a scan's own open findings against the aggregator snapshot and the
 * publication bar — the single source both the job-page form and the issue
 * routes use, so they cannot drift on which findings are eligible.
 */
function scanOpenFindings(store: JobStore, job: JobRow): ScanIssueEntry[] {
  const aggregated = parseAggregatedFindings(job.aggregator_normalized, `job ${job.id} (${job.repo_full_name})`);
  return store
    .listFindings(job.repo_full_name, job.pr_number, {
      provider: job.provider,
      instance: job.provider_instance,
    })
    .filter((row) => row.status === "open" && row.last_job_id === job.id)
    .map((row) => {
      const aggregatedFinding = aggregated.get(row.fingerprint);
      return {
        row,
        agreed: aggregatedFinding?.reviewers_agreed ?? [],
        worth: issueWorthiness(aggregatedFinding),
      };
    });
}

/**
 * Resolves selected fingerprints against the job's own open findings and the
 * publication bar. Fingerprints that do not belong to this scan are reported
 * separately so crafted POSTs are rejected, not silently ignored.
 */
function scanIssueSelection(store: JobStore, job: JobRow, fingerprints: string[]): { selected: ScanIssueEntry[]; unknown: string[] } {
  const byFingerprint = new Map(scanOpenFindings(store, job).map((entry) => [entry.row.fingerprint, entry]));
  const selected: ScanIssueEntry[] = [];
  const unknown: string[] = [];
  for (const fingerprint of fingerprints) {
    const entry = byFingerprint.get(fingerprint);
    if (!entry) {
      unknown.push(fingerprint);
      continue;
    }
    selected.push(entry);
  }
  return { selected, unknown };
}

function setSessionCookie(c: Context<AppEnv>, value: string): void {
  setCookie(c, SESSION_COOKIE, value, {
    httpOnly: true,
    sameSite: "Lax",
    secure: cookieSecure(c.req.url, c.req.header("x-forwarded-proto")),
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

/** Static assets are content-fingerprinted at the embedding site (see
 * versionedUrl in src/ui/paths.ts): a deploy that changes any byte of an
 * asset changes the URL pages reference, so responses can cache immutably
 * for a year — no revalidation round-trips, and no cache anywhere (browser,
 * Cloudflare edge, corporate proxy) can ever serve a stale copy. This
 * replaces the hour-long unversioned caching that once stranded a
 * pre-rebrand stylesheet under mergehenna HTML at the Cloudflare edge. */
function staticAsset(c: Context<AppEnv>, body: string | Uint8Array, contentType: string) {
  return c.newResponse(typeof body === "string" ? body : body.slice().buffer, 200, {
    "content-type": contentType,
    "cache-control": "public, max-age=31536000, immutable",
  });
}

/** Recently-viewed jobs, most-recent first, as a dot-separated id list. The
 * cookie is self-referential convenience state — worst-case tampering shows
 * the operator their own jobs in a funny order — so it is not signed. */
const RECENT_COOKIE = "mh_recent";
const RECENT_LIMIT = 8;

function parseRecentCookie(value: string | undefined): number[] {
  if (!value) return [];
  return value
    .split(".")
    .map((part) => (/^[0-9]{1,10}$/.test(part) ? Number(part) : 0))
    .filter((id) => id > 0)
    .slice(0, RECENT_LIMIT);
}

function recordRecentJob(c: Context<AppEnv>, id: number): void {
  const existing = parseRecentCookie(getCookie(c, RECENT_COOKIE));
  const next = [id, ...existing.filter((entry) => entry !== id)].slice(0, RECENT_LIMIT);
  setCookie(c, RECENT_COOKIE, next.join("."), {
    httpOnly: true,
    sameSite: "Lax",
    secure: cookieSecure(c.req.url, c.req.header("x-forwarded-proto")),
    path: "/",
  });
}

function recentJobsFor(c: Context<AppEnv>, ctx: ServerContext): Array<{ id: number; title: string; state: string }> {
  const jobs: Array<{ id: number; title: string; state: string }> = [];
  for (const id of parseRecentCookie(getCookie(c, RECENT_COOKIE))) {
    const job = ctx.store.getJob(id);
    if (job) jobs.push({ id: job.id, title: job.pr_title, state: job.state });
  }
  return jobs;
}

function guidedActor(c: Context<AppEnv>): GuidedActor | undefined {
  const identity = c.get("identity");
  return identity ? { actorProvider: "github", actorId: String(identity.id) } : undefined;
}

function guidedIdentityRequired(c: Context<AppEnv>): Response {
  return c.json(
    {
      error: "guided_review_identity_required",
      message:
        "Guided Review drafts are private and attributed to a stable GitHub OAuth identity. Password-only sessions can review manually, but cannot create or edit attributable drafts.",
    },
    403,
  );
}

async function guidedBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  if ((c.req.header("content-type") ?? "").includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = (await c.req.json()) as unknown;
    } catch {
      throw new GuidedInputError("JSON body is malformed");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new GuidedInputError("JSON body must be an object");
    return parsed as Record<string, unknown>;
  }
  return (await c.req.parseBody()) as Record<string, unknown>;
}

function structuredBodyValue(value: unknown, name: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new GuidedInputError(`${name} must be valid JSON when sent as a form field`);
  }
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value == null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value === "true" || value === "1" || value === "on";
  return Boolean(value);
}

function numericBodyValue(value: unknown): unknown {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
}

function guidedId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new GuidedInputError("session id must be a positive integer");
  return id;
}

function guidedWriteResponse(c: Context<AppEnv>, outcome: GuidedWriteOutcome): Response {
  if (outcome.status === "not_found") return c.json({ error: "guided_review_session_not_found" }, 404);
  if (outcome.status === "conflict") {
    return c.json(
      {
        error: "guided_review_version_conflict",
        message: "The draft changed in another tab or request. Reload the returned version before overwriting it.",
        session: guidedSessionView(outcome.session),
      },
      409,
    );
  }
  if (outcome.status === "historical") {
    return c.json(
      {
        error: "guided_review_session_historical",
        message: "This draft is pinned to a superseded SHA and is read-only. Copy it explicitly to the current SHA before re-anchoring notes.",
        session: guidedSessionView(outcome.session),
      },
      409,
    );
  }
  return c.json({
    session: guidedSessionView(outcome.session),
    ...(outcome.comment ? { comment: guidedCommentView(outcome.comment) } : {}),
    ...(outcome.copied != null ? { copied: outcome.copied } : {}),
  });
}

async function guidedRoute(c: Context<AppEnv>, run: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GuidedInputError) return c.json({ error: "invalid_input", message: error.message }, 400);
    throw error;
  }
}

type GuidedLiveMetadata =
  | { ok: true; baseSha: string; headSha: string; installationId: number }
  | { ok: false; status: 400 | 403 | 502; error: string; message: string };

/**
 * Opening a workspace binds to the provider's current PR metadata whenever the
 * configured GitHub connection can resolve it. Explicit SHAs remain the test /
 * unavailable-provider fallback; later forge inbox adapters supply their own
 * live binding before calling the store.
 */
async function resolveGuidedLiveMetadata(
  ctx: ServerContext,
  input: Pick<GuidedSessionKey, "provider" | "instance" | "repoFullName" | "prNumber">,
): Promise<GuidedLiveMetadata | undefined> {
  const provider = typeof input.provider === "string" ? input.provider.trim().toLowerCase() : "";
  const instance = typeof input.instance === "string" ? input.instance.trim().toLowerCase() : "";
  if (provider !== "github" || instance !== "github.com" || !ctx.github) return undefined;
  const parts = typeof input.repoFullName === "string" ? input.repoFullName.split("/") : [];
  const [owner, repo] = parts;
  if (parts.length !== 2 || !owner || !repo) {
    return { ok: false, status: 400, error: "invalid_input", message: "repoFullName must be owner/repository" };
  }
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) {
    return { ok: false, status: 400, error: "invalid_input", message: "prNumber must be a positive integer" };
  }
  try {
    const installation = await ctx.github.getRepoInstallation(owner, repo);
    const accountAuth = authorizeGithubAccount(ctx.config, {
      installationId: installation.installationId,
      accountId: installation.accountId,
    });
    if (!accountAuth.ok) {
      logAuthorizationRejection({ installationId: installation.installationId, reason: accountAuth.reason });
      return { ok: false, status: 403, error: "forbidden", message: "Not authorized to review this installation or repository." };
    }
    let repositoryId: number | undefined;
    if (ctx.config.allowedGithubRepositoryIds.length > 0) {
      repositoryId = (await ctx.github.getRepository(owner, repo, installation.installationId)).id;
    }
    const pull = await ctx.github.getPull(installation.installationId, owner, repo, input.prNumber);
    const auth = rejectUnauthorized(ctx.config, {
      installationId: pull.installationId,
      accountId: pull.accountId || installation.accountId,
      repositoryId: pull.repositoryId || repositoryId,
    });
    if (!auth.ok) {
      return { ok: false, status: 403, error: "forbidden", message: "Not authorized to review this installation or repository." };
    }
    return { ok: true, baseSha: pull.baseSha, headSha: pull.headSha, installationId: installation.installationId };
  } catch (error) {
    if (isPermissionDenied(error)) {
      return { ok: false, status: 403, error: "forbidden", message: "Not authorized to review this installation or repository." };
    }
    const detail = truncate(redactSecrets(error instanceof Error ? error.message : String(error), githubSecrets(ctx.config)), 300);
    console.warn(`guided review metadata lookup failed for pr=${input.prNumber}: ${detail}`);
    return {
      ok: false,
      status: 502,
      error: "guided_review_metadata_unavailable",
      message: "Could not resolve current pull request metadata from GitHub; no draft was opened or changed.",
    };
  }
}

async function guidedInstallationId(ctx: ServerContext, session: { provider: string; provider_instance: string; repo_full_name: string }): Promise<number | undefined> {
  if (session.provider !== "github" || session.provider_instance !== "github.com" || !ctx.github) return undefined;
  const [owner, repo] = session.repo_full_name.split("/");
  if (!owner || !repo) return undefined;
  const installation = await ctx.github.getRepoInstallation(owner, repo);
  let repositoryId: number | undefined;
  if (ctx.config.allowedGithubRepositoryIds.length > 0) {
    repositoryId = (await ctx.github.getRepository(owner, repo, installation.installationId)).id;
  }
  const auth = rejectUnauthorized(ctx.config, {
    installationId: installation.installationId,
    accountId: installation.accountId,
    repositoryId,
  });
  if (!auth.ok) return undefined;
  return installation.installationId;
}

function guidedWalkthroughIdentity(session: GuidedReviewSessionRow) {
  return {
    provider: session.provider,
    instance: session.provider_instance,
    repoFullName: session.repo_full_name,
    prNumber: session.pr_number,
    baseSha: session.base_sha,
    headSha: session.head_sha,
  };
}

function guidedComparisonForSession(ctx: ServerContext, session: GuidedReviewSessionRow) {
  const job = ctx.store.reviewJobForComparison(session.repo_full_name, session.pr_number, session.head_sha, { provider: session.provider, instance: session.provider_instance });
  return buildGuidedComparison({
    session,
    comments: ctx.store.guidedReview.listComments(session.id).map(guidedCommentView),
    job,
    comparisonState: guidedSessionView(session).comparisonState,
    reviewerRuns: job ? ctx.store.listReviewerRuns(job.id) : [],
  });
}

function guidedPublishPanelForSession(input: {
  ctx: ServerContext;
  store?: GuidedHumanPublishStore;
  session: GuidedReviewSessionRow;
  actor?: GuidedActor;
  login?: string;
  oauthConfigured: boolean;
  workspacePath: string;
}): GuidedPublishPanelView {
  const { session, actor, store } = input;
  const connectHref = `/guided/publish/github/connect?next=${encodeURIComponent(input.workspacePath)}`;
  if (session.provider !== "github" || session.provider_instance !== "github.com") {
    return { state: "unsupported", message: "Human publication is currently available only for GitHub.com guided reviews; the private draft and comparison remain available.", canConnect: false };
  }
  if (!actor) {
    return { state: "password", message: "Password-only sessions cannot publish attributable human reviews. Sign in with GitHub OAuth; the private draft and comparison remain available.", canConnect: false };
  }
  if (!input.oauthConfigured || !store) {
    return { state: "unsupported", message: "This instance has no GitHub OAuth human-publication capability configured.", canConnect: false };
  }
  const publication = store.publicationForSession(session.id);
  if (publication?.status === "published") {
    return { state: "published", message: "Published as the connected human GitHub account. Re-submitting this same guided draft is blocked to avoid duplicate reviews.", publicationUrl: publication.html_url ?? undefined, canConnect: false, login: input.login };
  }
  if (publication?.status === "pending") {
    const pendingLeaseExpired = Date.parse(publication.updated_at) <= Date.now() - HUMAN_PUBLISH_PENDING_LEASE_MS;
    if (!pendingLeaseExpired) {
      return { state: "pending", message: "A publication attempt is already in progress; duplicate submission is blocked.", canConnect: false, login: input.login };
    }
    return { state: "stale_pending", message: "The prior publication attempt did not complete before its lease expired. Retry first checks GitHub for the exact idempotency payload before any new write.", canConnect: false, login: input.login };
  }
  if (publication?.status === "uncertain") {
    return { state: "uncertain", message: `The prior submission outcome was uncertain (${publication.error_code ?? "network"}). Retrying first checks GitHub for the exact idempotency marker.`, canConnect: false, login: input.login };
  }
  const credential = store.credentialStatus(actor);
  if (credential.state !== "ready") {
    const message = credential.state === "missing"
      ? "No human GitHub publication token is connected. Connect explicitly before any GitHub write can occur."
      : credential.state === "expired"
        ? "The human GitHub publication token expired. Reconnect it deliberately; the private draft remains available."
        : "The human GitHub publication token was revoked locally. Reconnect it deliberately to publish.";
    return { state: credential.state, message, canConnect: true, connectHref, scope: credential.scope, login: input.login };
  }
  return {
    state: publication?.status === "failed" ? "failed" : "ready",
    message: publication?.status === "failed"
      ? `The prior deliberate publication was rejected (${publication.error_code ?? "github_error"}). Fix the cause or re-check the preview before retrying.`
      : "Human publication is connected. No GitHub write occurs until you preview and confirm this exact payload.",
    scope: credential.scope,
    canConnect: true,
    connectHref,
    login: input.login,
  };
}

function guidedAttentionPanelForSession(ctx: ServerContext, session: GuidedReviewSessionRow): GuidedAttentionPanelView | undefined {
  const job = ctx.store.reviewJobForComparison(session.repo_full_name, session.pr_number, session.head_sha, { provider: session.provider, instance: session.provider_instance });
  const profile = job?.routing_profile;
  if (!job || (profile !== "poison-alert" && profile !== "diagnosis")) return undefined;
  const key = { provider: session.provider, instance: session.provider_instance, repoFullName: session.repo_full_name, prNumber: session.pr_number, headSha: session.head_sha };
  const optional = guidedPoisonAttentionOptional(job.profile_revision_id ? ctx.store.configs.getRevision(job.profile_revision_id)?.definition : undefined);
  const decision = ctx.store.guidedAttention.decisionFor(key);
  if (decision && !(decision.action === "skip_guided_review" && !optional)) {
    return {
      state: "decided",
      profile,
      message: "The exact-SHA human-attention decision is recorded for the merge-readiness gate.",
      decision: { action: decision.action, actor: `${decision.actor_provider}:${decision.actor_id}`, reasonTag: decision.reason_tag, createdAt: decision.created_at },
    };
  }
  if (profile === "diagnosis") {
    return { state: "informational", profile, message: "Diagnosis jobs use only a bounded grace period for active guided review, then continue automatically." };
  }
  return {
    state: "pending",
    profile,
    optional,
    message: optional
      ? "This profile makes Guided Review optional for poison-alert pulls. Merge readiness can pass without a decision; use the warning action only to record an explicit skip."
      : "Poison-alert merge readiness is waiting for an explicit human decision. It will not silently delegate on timeout.",
  };
}

async function guidedActorRepoPermission(
  ctx: ServerContext,
  c: Context<AppEnv>,
  session: GuidedReviewSessionRow,
  installationId?: number,
): Promise<
  | { ok: true; installationId: number; permission: string }
  | { ok: false; status: 403 | 502 | 503; error: string; message: string }
> {
  const login = c.get("identity")?.login;
  const [owner, repo] = session.repo_full_name.split("/");
  if (!login || !owner || !repo || !ctx.github?.getCollaboratorPermission) {
    return { ok: false, status: 503, error: "collaborator_permission_unavailable", message: "GitHub collaborator authorization is unavailable." };
  }
  try {
    const resolvedInstallationId = installationId ?? await guidedInstallationId(ctx, session);
    if (!resolvedInstallationId) return { ok: false, status: 403, error: "forbidden", message: "The repository installation is not authorized." };
    const permission = await ctx.github.getCollaboratorPermission(resolvedInstallationId, owner, repo, login);
    if (!canIssueOverride(permission)) {
      return { ok: false, status: 403, error: "forbidden", message: `GitHub collaborator permission ${permission || "none"} cannot release a poison-alert human-attention gate or resolve review threads. Write, maintain, or admin permission is required.` };
    }
    return { ok: true, installationId: resolvedInstallationId, permission };
  } catch (error) {
    return { ok: false, status: 502, error: "collaborator_permission_unavailable", message: `Could not verify GitHub collaborator permission: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function guidedActorCanWriteRepo(ctx: ServerContext, c: Context<AppEnv>, session: GuidedReviewSessionRow, installationId?: number): Promise<{ ok: true } | { ok: false; response: Response }> {
  const result = await guidedActorRepoPermission(ctx, c, session, installationId);
  if (!result.ok) return { ok: false, response: c.json({ error: result.error, message: result.message }, result.status) };
  return { ok: true };
}

export function createApp(ctx: ServerContext): Hono<AppEnv> {
  const mergeCapabilities = ctx.forge ? new MergeCapabilityService(ctx.forge, undefined, ctx.mergeModeSettings) : undefined;
  const app = new Hono<AppEnv>();
  // Every page renders the top banner while the global pause switch is on;
  // the provider reads the store live so toggles take effect on next load.
  setGlobalPauseProvider(() => {
    const pause = ctx.store.getGlobalPause();
    return pause ? { actor: pause.actor, since: pause.created_at } : undefined;
  });
  const oauthOn = oauthEnabled(ctx.config);
  const passwordGateOn = uiGateEnabled(ctx.config.uiPassword, ctx.config.uiSessionSecret);
  const gateOn = oauthOn || passwordGateOn;
  const passwordLoginOn = passwordGateOn && (!oauthOn || ctx.config.uiLocalLogin);
  const pageOpts = { showLogout: gateOn, uiFlavor: ctx.config.uiFlavor, branding: ctx.config.branding, mentionName: ctx.config.poisonAlert.mentionName };
  const loginPageOpts = { showGithub: oauthOn, showPassword: passwordLoginOn, branding: ctx.config.branding };
  const applyInstanceBranding = (env: NodeJS.ProcessEnv) => {
    const branding = resolveInstanceBranding(env, ctx.uiSettings?.stored() ?? {});
    Object.assign(ctx.config.branding, branding);
    ctx.config.uiFlavor = branding.copyFlavor;
    pageOpts.uiFlavor = branding.copyFlavor;
  };
  if (ctx.uiSettings) applyInstanceBranding(ctx.env ?? process.env);
  const renderLoginDenied = (c: Context<AppEnv>) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.html(renderLogin({ ...loginPageOpts, error: "oauth-denied" }), 403);
  };
  const rateLimiter = ctx.rateLimiter ?? new RepoRateLimiter();
  const authLimiter = new WindowRateLimiter();
  const PROVIDER_TEST_LIMIT = 5;
  const PROVIDER_TEST_WINDOW_MS = 10 * 60 * 1000;
  const providerTestLimiter = new WindowRateLimiter();
  let providerTestInFlight = false;
  let telemetryTestInFlight = false;
  const oauthStates = new OAuthStateStore();
  const humanPublish = ctx.guidedHumanPublish;

  // Security headers land after next() so they also cover responses that
  // middleware issues directly (auth redirects, 401/403 JSON). The dev
  // workbench is exempt from the framing ban because it previews stories in
  // same-origin iframes; it is loopback-only and refuses production, so the
  // exemption is unreachable for real traffic.
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
    if (c.req.path !== WORKBENCH_PREFIX && !c.req.path.startsWith(`${WORKBENCH_PREFIX}/`)) {
      c.header("Content-Security-Policy", "frame-ancestors 'none'");
    }
  });

  // Dev-only UI workbench. The gate answers a hard 404 before anything else
  // when the flag is off, the process runs in production, or the peer is not
  // on the loopback interface — no redirect, no partial page.
  mountWorkbench(app, {
    enabled: workbenchFlagEnabled(ctx.env ?? process.env),
    production: isProduction(ctx.env ?? process.env),
    peerAddress: ctx.workbenchPeerAddress,
    announce: true,
  });

  app.use("*", async (c, next) => {
    if (!gateOn || isPublicPath(c.req.path)) return next();
    const token = getCookie(c, SESSION_COOKIE);
    const oauthSession = verifyOAuthSession(ctx.config.uiSessionSecret, token);
    if (oauthSession) {
      // Re-check the allowlist on every request so removing an id revokes live sessions immediately.
      if (!ctx.config.adminGithubIds.includes(oauthSession.id)) {
        console.warn(`auth: session denied (not allowlisted) id=${oauthSession.id} login=${oauthSession.login}`);
        // Clear the stale cookie so the noise (and the denial) ends after this response.
        deleteCookie(c, SESSION_COOKIE, { path: "/" });
        if (c.req.path.startsWith("/api/") || c.req.path === "/events") {
          return c.json({ error: "forbidden" }, 403);
        }
        return renderLoginDenied(c);
      }
      c.set("identity", oauthSession);
      return next();
    }
    if (verifySession(ctx.config.uiSessionSecret, token)) return next();
    if (c.req.path.startsWith("/api/") || c.req.path === "/events") {
      return c.json({ error: "unauthorized" }, 401);
    }
    const url = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`, 302);
  });

  app.use("*", async (c, next) => {
    if (!gateOn || c.req.method !== "POST" || csrfExemptPath(c.req.path)) return next();
    const cookieToken = getCookie(c, CSRF_COOKIE);
    let fieldToken: string | undefined;
    let bodyNext: string | undefined;
    const guidedJsonApi =
      c.req.path.startsWith("/api/guided-review/") && (c.req.header("content-type") ?? "").includes("application/json");
    try {
      if (guidedJsonApi) {
        // Guided Review is a JSON autosave API. Read a clone for CSRF so the
        // route can still consume the original JSON body; other POST surfaces
        // remain form-only by design.
        const body = (await c.req.raw.clone().json()) as unknown;
        if (body && typeof body === "object" && !Array.isArray(body)) {
          const record = body as Record<string, unknown>;
          if (typeof record[CSRF_FIELD] === "string") fieldToken = record[CSRF_FIELD];
        }
      } else {
        // parseBody caches the parsed form on the request, so route handlers can parse it again.
        const body = await c.req.parseBody();
        if (typeof body[CSRF_FIELD] === "string") fieldToken = body[CSRF_FIELD];
        if (typeof body.next === "string") bodyNext = body.next;
      }
    } catch (error) {
      console.warn(
        `csrf: could not parse body for ${c.req.path}:`,
        error instanceof Error ? error.message : error,
      );
      fieldToken = undefined;
    }
    if (!verifyCsrfRequest(ctx.config.uiSessionSecret, cookieToken, fieldToken)) {
      console.warn(`csrf rejected: ${csrfRejectReason(cookieToken, fieldToken)} path=${c.req.path}`);
      if (c.req.path === "/login") {
        return c.html(
          renderLogin({
            ...loginPageOpts,
            error: "csrf",
            nextPath: safeNextPath(bodyNext ?? c.req.query("next")),
            csrfToken: passwordLoginOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
          }),
          403,
        );
      }
      return c.html(CSRF_FAILURE_HTML, 403);
    }
    return next();
  });

  app.get("/login", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const token = getCookie(c, SESSION_COOKIE);
    const nextPath = safeNextPath(c.req.query("next"));
    if (verifySession(ctx.config.uiSessionSecret, token) || verifyOAuthSession(ctx.config.uiSessionSecret, token)) {
      return c.redirect(nextPath, 302);
    }
    return c.html(
      renderLogin({
        ...loginPageOpts,
        nextPath,
        csrfToken: passwordLoginOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
      }),
    );
  });

  app.post("/login", async (c) => {
    if (!passwordLoginOn) {
      console.warn("auth: password login attempted while disabled");
      return c.redirect("/login", 302);
    }
    const body = await c.req.parseBody();
    const password = typeof body.password === "string" ? body.password : "";
    const nextPath = safeNextPath(typeof body.next === "string" ? body.next : c.req.query("next"));
    // The explicit uiPassword check matters: passwordsMatch("", "") is true, and uiPassword is
    // "" whenever the password gate is off.
    if (!ctx.config.uiPassword || !passwordsMatch(password, ctx.config.uiPassword)) {
      console.warn("auth: password login failed");
      return c.html(
        renderLogin({
          ...loginPageOpts,
          error: "invalid",
          nextPath,
          csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
        }),
        401,
      );
    }
    console.log("auth: password login");
    setSessionCookie(c, signSession(ctx.config.uiSessionSecret));
    return c.redirect(nextPath, 302);
  });

  app.get("/login/github", (c) => {
    if (!oauthOn) return c.redirect("/login", 302);
    const ip = clientKey(c, ctx.config.trustProxyHops);
    if (
      !authLimiter.wouldAllow(`start:${ip}`, OAUTH_START_LIMIT, OAUTH_WINDOW_MS) ||
      !authLimiter.wouldAllow("start:global", OAUTH_START_LIMIT * OAUTH_GLOBAL_MULTIPLIER, OAUTH_WINDOW_MS)
    ) {
      console.warn(`auth: oauth start rate limit tripped ip=${ip}`);
      return c.text("Too many sign-in attempts; try again later.", 429);
    }
    authLimiter.record(`start:${ip}`, OAUTH_START_LIMIT, OAUTH_WINDOW_MS);
    authLimiter.record("start:global", OAUTH_START_LIMIT * OAUTH_GLOBAL_MULTIPLIER, OAUTH_WINDOW_MS);
    const state = oauthStates.issue(Date.now(), OAUTH_STATE_TTL_MS, safeNextPath(c.req.query("next")));
    return c.redirect(oauthAuthorizeUrl(ctx.config, state), 302);
  });

  app.get("/login/github/callback", async (c) => {
    if (!oauthOn) return c.redirect("/login", 302);
    const ip = clientKey(c, ctx.config.trustProxyHops);
    if (
      !authLimiter.wouldAllow(`fail:${ip}`, OAUTH_FAIL_LIMIT, OAUTH_WINDOW_MS) ||
      !authLimiter.wouldAllow("fail:global", OAUTH_FAIL_LIMIT * OAUTH_GLOBAL_MULTIPLIER, OAUTH_WINDOW_MS)
    ) {
      console.warn(`auth: oauth failure rate limit tripped ip=${ip}`);
      return c.text("Too many failed sign-ins; try again later.", 429);
    }
    const url = new URL(c.req.url);
    const oauthState = oauthStates.consumeEntry(url.searchParams.get("state") ?? undefined);
    const next = oauthState?.next;
    if (next === undefined) {
      authLimiter.record(`fail:${ip}`, OAUTH_FAIL_LIMIT, OAUTH_WINDOW_MS);
      authLimiter.record("fail:global", OAUTH_FAIL_LIMIT * OAUTH_GLOBAL_MULTIPLIER, OAUTH_WINDOW_MS);
      console.warn(`auth: oauth state rejected (missing, expired, or replayed) ip=${ip}`);
      return c.html(renderLogin({ ...loginPageOpts, error: "oauth-state" }), 403);
    }
    const providerError = url.searchParams.get("error");
    if (providerError) {
      // User-initiated cancel or provider-side refusal: no code exists, so this is not a
      // protocol failure and does not count toward the failure budget.
      console.log(`auth: oauth sign-in not completed at provider (${providerError}) ip=${ip}`);
      return c.html(renderLogin({ ...loginPageOpts, error: "oauth-cancelled" }), 400);
    }
    const fetchImpl = ctx.oauthFetch ?? fetch;
    const tokenDetails = await exchangeOAuthCodeDetails(ctx.config, url.searchParams.get("code") ?? "", fetchImpl);
    const accessToken = tokenDetails?.accessToken;
    const user = accessToken ? await fetchGithubUser(accessToken, fetchImpl) : undefined;
    if (!user) {
      authLimiter.record(`fail:${ip}`, OAUTH_FAIL_LIMIT, OAUTH_WINDOW_MS);
      authLimiter.record("fail:global", OAUTH_FAIL_LIMIT * OAUTH_GLOBAL_MULTIPLIER, OAUTH_WINDOW_MS);
      console.warn("auth: oauth token exchange or user lookup failed");
      return c.html(renderLogin({ ...loginPageOpts, error: "oauth-failed" }), 502);
    }
    if (!ctx.config.adminGithubIds.includes(user.id)) {
      authLimiter.record(`fail:${ip}`, OAUTH_FAIL_LIMIT, OAUTH_WINDOW_MS);
      authLimiter.record("fail:global", OAUTH_FAIL_LIMIT * OAUTH_GLOBAL_MULTIPLIER, OAUTH_WINDOW_MS);
      console.warn(`auth: oauth login denied id=${user.id} login=${user.login} ip=${ip}`);
      return renderLoginDenied(c);
    }
    if (oauthState?.purpose.startsWith("guided-human-publish:")) {
      if (oauthState.purpose.slice("guided-human-publish:".length) !== String(user.id)) {
        console.warn(`auth: guided human publish credential actor mismatch state-user=${user.id}`);
        return c.html(renderLogin({ ...loginPageOpts, error: "oauth-state" }), 403);
      }
      if (!humanPublish || !tokenDetails) {
        return c.html(renderLogin({ ...loginPageOpts, error: "oauth-failed" }), 502);
      }
      humanPublish.saveCredential({ actorProvider: "github", actorId: String(user.id) }, tokenDetails.accessToken, tokenDetails.scope || "repo", tokenDetails.expiresAt);
      console.log(`auth: guided human publish credential connected id=${user.id} login=${user.login} scope=${tokenDetails.scope || "repo"}`);
      return c.redirect(`${safeNextPath(next)}#publish`, 302);
    }
    // Rotation: always issue a fresh session value at login; the human access token above is
    // used once for identity and never stored. Guided publication uses the separate purpose-bound
    // flow above and stores that credential encrypted instead.
    setSessionCookie(
      c,
      signOAuthSession(ctx.config.uiSessionSecret, { id: user.id, login: user.login, avatarUrl: user.avatarUrl }),
    );
    console.log(`auth: oauth login id=${user.id} login=${user.login}`);
    return c.redirect(safeNextPath(next), 302);
  });

  app.get("/guided/publish/github/connect", async (c) => {
    const actor = guidedActor(c);
    if (!actor) return guidedIdentityRequired(c);
    if (!oauthOn || !humanPublish) {
      return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "GitHub OAuth human publication is not configured on this instance." }), 503);
    }
    const next = safeNextPath(c.req.query("next") ?? "/guided");
    let scope = "repo";
    const match = next.match(/^\/guided\/github\/([^/]+)\/([^/]+)\/(\d+)/);
    if (match && ctx.github) {
      try {
        const installation = await ctx.github.getRepoInstallation(decodeURIComponent(match[1]), decodeURIComponent(match[2]));
        const repository = await ctx.github.getRepository(decodeURIComponent(match[1]), decodeURIComponent(match[2]), installation.installationId);
        // Classic OAuth cannot request pull_requests:write directly. public_repo is the
        // narrowest equivalent for public repositories; private repositories require repo.
        scope = repository.private === false ? "public_repo" : "repo";
      } catch {
        scope = "repo";
      }
    }
    const state = oauthStates.issue(Date.now(), OAUTH_STATE_TTL_MS, next, `guided-human-publish:${actor.actorId}`);
    return c.redirect(oauthAuthorizeUrl(ctx.config, state, scope), 302);
  });

  app.post("/guided/publish/github/disconnect", (c) => {
    const actor = guidedActor(c);
    if (!actor) return guidedIdentityRequired(c);
    humanPublish?.revokeCredential(actor);
    let next = "/guided";
    try {
      const referer = c.req.header("referer");
      if (referer) next = safeNextPath(new URL(referer).pathname);
    } catch {
      next = "/guided";
    }
    return c.redirect(`${next}#publish`, 303);
  });

  app.post("/logout", (c) => {
    // /logout is a public path, so the session middleware never set `identity`; derive it here.
    const identity = verifyOAuthSession(ctx.config.uiSessionSecret, getCookie(c, SESSION_COOKIE));
    if (identity) console.log(`auth: logout id=${identity.id} login=${identity.login}`);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect(gateOn ? "/login" : "/", 302);
  });

  app.get("/health", (c) => {
    const payload = {
      ok: true,
      uptimeSec: Math.round((Date.now() - ctx.startedAt) / 1000),
      service: "maomao",
    };
    const accept = c.req.header("accept") ?? "";
    const wantsHtml = accept.includes("text/html") && c.req.query("json") !== "1";
    if (wantsHtml) {
      const token = getCookie(c, SESSION_COOKIE);
      const oauth = verifyOAuthSession(ctx.config.uiSessionSecret, token);
      const identity =
        oauth && ctx.config.adminGithubIds.includes(oauth.id)
          ? { login: oauth.login, avatarUrl: oauth.avatarUrl }
          : undefined;
      const authed = Boolean(identity) || verifySession(ctx.config.uiSessionSecret, token);
      return c.html(
        renderHealthPage({
          ...payload,
          options: {
            ...pageOpts,
            showLogout: gateOn && authed,
            identity,
            // Public probes must not mint CSRF cookies; reuse an existing session's token.
            csrfToken: gateOn && authed ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
          },
        }),
      );
    }
    return c.json(payload);
  });

  app.get("/assets/maomao.css", (c) => staticAsset(c, THEME_CSS, "text/css; charset=utf-8"));

  app.get(INFERNAL_HREF, (c) => staticAsset(c, INFERNAL_CSS, "text/css; charset=utf-8"));

  // The @pierre/diffs browser bundle (built by `npm run build:vendor`). Read
  // once from disk and cached; 404 before the first build so pages fall back
  // to the server-rendered diff markup.
  const vendorDir = ctx.vendorAssetsDir ?? resolve(process.cwd(), "dist/assets/vendor");
  const assetsDir = ctx.vendorAssetsDir ? resolve(ctx.vendorAssetsDir, "..") : resolve(process.cwd(), "dist/assets");
  let chatBundle: string | undefined;
  app.get(CHAT_BUNDLE_HREF, (c) => {
    if (chatBundle === undefined) {
      try {
        chatBundle = readFileSync(resolve(assetsDir, "chat.js"), "utf8");
        primeDiskAssetVersion(CHAT_BUNDLE_HREF, chatBundle);
      } catch {
        console.warn("assets: chat bundle not built; run npm run build:vendor");
        return c.text("Not found", 404);
      }
    }
    return staticAsset(c, chatBundle, "text/javascript; charset=utf-8");
  });
  let pierreBundle: string | undefined;
  app.get(PIERRE_DIFFS_HREF, (c) => {
    // Only successful reads are cached: a server started before the vendor
    // build keeps retrying, so the asset appears without a restart.
    if (pierreBundle === undefined) {
      try {
        pierreBundle = readFileSync(resolve(vendorDir, "pierre-diffs.js"), "utf8");
        primeDiskAssetVersion(PIERRE_DIFFS_HREF, pierreBundle);
      } catch {
        console.warn("assets: pierre-diffs bundle not built; run npm run build:vendor");
        return c.text("Not found", 404);
      }
    }
    return staticAsset(c, pierreBundle, "text/javascript; charset=utf-8");
  });

  let guidedBundle: string | undefined;
  app.get(GUIDED_BUNDLE_HREF, (c) => {
    if (guidedBundle === undefined) {
      try {
        guidedBundle = readFileSync(resolve(assetsDir, "guided.js"), "utf8");
        primeDiskAssetVersion(GUIDED_BUNDLE_HREF, guidedBundle);
      } catch {
        console.warn("assets: guided bundle not built; run npm run build:vendor");
        return c.text("Not found", 404);
      }
    }
    return staticAsset(c, guidedBundle, "text/javascript; charset=utf-8");
  });

  // Prime the vendor-bundle fingerprints eagerly: pages rendered before the
  // first asset request would otherwise embed the unversioned fallback. A
  // missing bundle stays unprimed — dev servers started before build:vendor
  // fall back to the bare path, which 404s either way until the build runs.
  for (const [href, file] of [
    [CHAT_BUNDLE_HREF, resolve(assetsDir, "chat.js")],
    [GUIDED_BUNDLE_HREF, resolve(assetsDir, "guided.js")],
    [PIERRE_DIFFS_HREF, resolve(vendorDir, "pierre-diffs.js")],
  ] as const) {
    try {
      const body = readFileSync(file, "utf8");
      primeDiskAssetVersion(href, body);
      if (href === CHAT_BUNDLE_HREF) chatBundle = body;
      else if (href === GUIDED_BUNDLE_HREF) guidedBundle = body;
      else pierreBundle = body;
    } catch {
      // Not built yet — the lazy path in the asset routes keeps retrying.
    }
  }

  app.get(TYPEAHEAD_HREF, (c) => staticAsset(c, TYPEAHEAD_JS, "text/javascript; charset=utf-8"));

  app.get(MODEL_PICKER_HREF, (c) => staticAsset(c, MODEL_PICKER_JS, "text/javascript; charset=utf-8"));

  app.get(TELEMETRY_PAGE_HREF, (c) => staticAsset(c, TELEMETRY_PAGE_JS, "text/javascript; charset=utf-8"));

  // Brand icons come from the active built-in pack; asset paths stay stable
  // while the operator appearance setting may change the pack at runtime.
  const brandAssets = () => themePackAssets(ctx.config.branding.themePack);
  const iconAssets: Array<[string, string, () => string]> = [
    ["/assets/favicon.svg", "image/svg+xml", () => brandAssets().faviconSvg],
    ["/assets/icon.svg", "image/svg+xml", () => brandAssets().faviconSvg],
  ];
  for (const [path, contentType, body] of iconAssets) {
    app.get(path, (c) => staticAsset(c, body(), `${contentType}; charset=utf-8`));
  }
  const pngAssets: Array<[string, () => string]> = [
    ["/assets/favicon.png", () => brandAssets().faviconPngBase64],
    ["/assets/icon.png", () => brandAssets().iconPngBase64],
  ];
  for (const [path, base64] of pngAssets) {
    app.get(path, (c) => staticAsset(c, new Uint8Array(Buffer.from(base64(), "base64")), "image/png"));
  }

  app.post("/webhooks/github", async (c) => {
    const rawBody = await c.req.text();
    const result = await handleGithubWebhook({
      config: ctx.config,
      store: ctx.store,
      github: isReviewGithub(ctx.github) ? ctx.github : undefined,
      request: {
        event: c.req.header("x-github-event") ?? "",
        deliveryId: c.req.header("x-github-delivery") ?? "",
        signature: c.req.header("x-hub-signature-256") ?? "",
        rawBody,
      },
      rateLimiter,
      // Dropped from the in-memory queue inside the handler, before any
      // post-cancellation logging could fail; abortMany is idempotent.
      abortJobs: (ids) => ctx.queue.abortMany(ids),
    });
    if (result.enqueue) {
      dispatchEnqueue(ctx.queue, result.enqueue);
    }
    if (result.dispatchJobId) {
      ctx.queue.enqueue(result.dispatchJobId);
    }
    return c.json(result.body, result.status as 200);
  });

  app.post("/webhooks/gitlab/:connectionId", async (c) => {
    if (!ctx.forgeConnections) {
      return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    }
    const rawBody = await c.req.text();
    const result = await handleGitLabWebhook({
      config: ctx.config,
      store: ctx.store,
      connections: ctx.forgeConnections,
      rateLimiter,
      connectionId: c.req.param("connectionId"),
      request: {
        event: c.req.header("x-gitlab-event") ?? "",
        rawBody,
        webhookId: c.req.header("webhook-id"),
        webhookTimestamp: c.req.header("webhook-timestamp"),
        webhookSignature: c.req.header("webhook-signature"),
        legacyToken: c.req.header("x-gitlab-token"),
        eventUuid: c.req.header("x-gitlab-event-uuid"),
        webhookUuid: c.req.header("x-gitlab-webhook-uuid"),
      },
      // Dropped from the in-memory queue inside the handler, before any
      // post-cancellation logging could fail; abortMany is idempotent.
      abortJobs: (ids) => ctx.queue.abortMany(ids),
    });
    if (result.enqueue) {
      dispatchEnqueue(ctx.queue, result.enqueue);
    }
    if (result.dispatchJobId) {
      ctx.queue.enqueue(result.dispatchJobId);
    }
    return c.json(result.body, result.status as 200);
  });

  app.post("/webhooks/forgejo/:connectionId", async (c) => {
    if (!ctx.forgeConnections) {
      return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    }
    const rawBody = await c.req.text();
    const result = await handleForgejoWebhook({
      config: ctx.config,
      store: ctx.store,
      connections: ctx.forgeConnections,
      rateLimiter,
      connectionId: c.req.param("connectionId"),
      request: {
        event: c.req.header("x-forgejo-event") ?? c.req.header("x-gitea-event") ?? "",
        rawBody,
        deliveryId: c.req.header("x-forgejo-delivery") ?? c.req.header("x-gitea-delivery") ?? c.req.header("x-github-delivery") ?? undefined,
        forgejoSignature: c.req.header("x-forgejo-signature") ?? undefined,
        giteaSignature: c.req.header("x-gitea-signature") ?? undefined,
        hubSignature256: c.req.header("x-hub-signature-256") ?? undefined,
        gogsSignature: c.req.header("x-gogs-signature") ?? undefined,
      },
      abortJobs: (ids) => ctx.queue.abortMany(ids),
    });
    if (result.enqueue) {
      dispatchEnqueue(ctx.queue, result.enqueue);
    }
    return c.json(result.body, result.status as 200);
  });

  app.get("/reviews", (c) => c.redirect("/", 302));

  app.post("/reviews", async (c) => {
    const body = await c.req.parseBody();
    const rawUrl = typeof body.url === "string" ? body.url : "";
    const csrfToken = gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined;
    const identity = c.get("identity");
    // The error re-render is the default merge-queue view: scope the page
    // to that family so operations jobs don't leak onto it.
    const homePage = ctx.store.listJobsPage({ jobTypes: [...(QUEUE_VIEWS[0].types ?? [])] });
    const home = (extra: { error?: string; notice?: string; reviewUrl?: string } = {}) =>
      c.html(
        renderHome(homePage.jobs, ctx.store, {
          ...pageOpts,
          identity,
          csrfToken,
          ...extra,
          reviewUrl: extra.reviewUrl ?? rawUrl,
          pagination: { hasOlder: homePage.hasOlder, hasNewer: homePage.hasNewer },
        }),
        extra.error ? 400 : 200,
      );

    if (ctx.store.getGlobalPause()) {
      return home({ error: "Reviews are paused globally — resume from the /pause page." });
    }

    let parsed: { owner: string; repo: string; number: number };
    try {
      parsed = parseGithubPullUrl(rawUrl);
    } catch (error) {
      const message = error instanceof PullUrlError ? error.message : "Could not parse that pull request URL.";
      return home({ error: message });
    }

    if (!ctx.github) {
      return home({ error: "GitHub App client is not configured on this process." });
    }

    try {
      const installation = await ctx.github.getRepoInstallation(parsed.owner, parsed.repo);
      const accountAuth = authorizeGithubAccount(ctx.config, {
        installationId: installation.installationId,
        accountId: installation.accountId,
      });
      if (!accountAuth.ok) {
        logAuthorizationRejection({
          installationId: installation.installationId,
          reason: accountAuth.reason,
        });
        return home({ error: "Not authorized to review this installation or repository." });
      }

      let repositoryId: number | undefined;
      if (ctx.config.allowedGithubRepositoryIds.length > 0) {
        const repository = await ctx.github.getRepository(
          parsed.owner,
          parsed.repo,
          installation.installationId,
        );
        repositoryId = repository.id;
        const repoAuth = rejectUnauthorized(ctx.config, {
          installationId: installation.installationId,
          accountId: installation.accountId,
          repositoryId: repository.id,
        });
        if (!repoAuth.ok) {
          return home({ error: "Not authorized to review this installation or repository." });
        }
      }

      const pull = await ctx.github.getPull(installation.installationId, parsed.owner, parsed.repo, parsed.number);
      const subject = {
        installationId: pull.installationId,
        accountId: pull.accountId || installation.accountId,
        repositoryId: pull.repositoryId || repositoryId,
      };
      const auth = rejectUnauthorized(ctx.config, subject);
      if (!auth.ok) {
        return home({ error: "Not authorized to review this installation or repository." });
      }

      if (pull.draft && !ctx.config.reviewDrafts) {
        return home({ error: "Ignored draft pull request (set REVIEW_DRAFTS=true to review drafts)." });
      }

      // A pull a verified webhook recorded as merged is a terminal review
      // target, no matter what the URL form says (best-effort: merges Maomao
      // never saw are not in the marker table).
      if (ctx.store.hasMergedPull(pull.repoFullName, pull.prNumber)) {
        return home({ error: "This pull request is already merged; not queueing a review." });
      }

      const resolvedRepoId = subject.repositoryId;
      const rateOn = repoRateLimitActive(ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs);
      if (rateOn) {
        if (resolvedRepoId == null) {
          logAuthorizationRejection({
            installationId: pull.installationId,
            reason: "missing repository id",
          });
          return home({ error: "Not authorized to review this installation or repository." });
        }
        if (
          !rateLimiter.wouldAllow(
            resolvedRepoId,
            ctx.config.repoRateLimitPerWindow,
            ctx.config.repoRateWindowMs,
          )
        ) {
          logRateLimited({ installationId: pull.installationId, repositoryId: resolvedRepoId });
          return home({ error: "Rate limited for this repository; try again later." });
        }
      }

      const enqueue = enqueuePullJob(ctx.store, ctx.config, {
        repoFullName: pull.repoFullName,
        repoOwner: pull.repoOwner,
        repoName: pull.repoName,
        installationId: pull.installationId,
        githubAccountId: subject.accountId,
        githubRepositoryId: resolvedRepoId,
        prNumber: pull.prNumber,
        prTitle: pull.prTitle,
        prBody: pull.prBody,
        prHtmlUrl: pull.prHtmlUrl,
        prAuthor: pull.prAuthor,
        baseSha: pull.baseSha,
        headSha: pull.headSha,
        baseRef: pull.baseRef,
        headRef: pull.headRef,
        webhookEvent: "manual.ui",
      });
      if (enqueue.created && rateOn && resolvedRepoId != null) {
        rateLimiter.record(resolvedRepoId, ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs);
      }
      // Dispatch before the badge: the review must enter the queue without
      // waiting on GitHub's reviewer API (the badge is best-effort).
      dispatchEnqueue(ctx.queue, enqueue);
      if (enqueue.created && ctx.github) {
        await registerQueuedReviewer({
          github: ctx.github,
          config: ctx.config,
          store: ctx.store,
          job: enqueue.job,
        });
      }
      const notice = enqueue.created ? "queued" : "exists";
      return c.redirect(`/jobs/${enqueue.job.id}?notice=${notice}`, 302);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return home({ error: message });
    }
  });

  const guidedPageOpts = (c: Context<AppEnv>): PageOptions => ({
    ...pageOpts,
    identity: c.get("identity"),
    csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
  });
  const guidedFiltersFrom = (c: Context<AppEnv>) => ({
    repo: c.req.query("repo") || undefined,
    author: c.req.query("author") || undefined,
    reviewState: c.req.query("reviewState") || undefined,
    maomaoState: c.req.query("maomaoState") || undefined,
    offset: Number(c.req.query("offset") || 0) || 0,
  });
  const renderGuidedInbox = async (c: Context<AppEnv>, directError?: string, directUrl?: string, status = 200) => {
    const filters = guidedFiltersFrom(c);
    const page = await listGuidedInbox({ config: ctx.config, store: ctx.store, forgeConnections: ctx.forgeConnections, actor: guidedActor(c), filters });
    return c.html(renderGuidedInboxPage({ options: guidedPageOpts(c), page, filters, directError, directUrl }), status as 200);
  };

  app.get("/guided", async (c) => renderGuidedInbox(c));

  app.post("/guided/sync", async (c) => {
    const result = await refreshGuidedInbox({ config: ctx.config, store: ctx.store, github: ctx.github });
    if (result.errors.length > 0) {
      console.warn(`guided inbox sync partial: ${result.errors.join("; ")}`);
      return renderGuidedInbox(c, "Guided Review inbox synchronization was partial; webhook-cached rows remain authoritative until the next successful sync.", undefined, result.pulls === 0 ? 502 : 200);
    }
    return c.redirect("/guided");
  });

  app.post("/guided/open", async (c) => {
    const body = await c.req.parseBody();
    const rawUrl = typeof body.url === "string" ? body.url : "";
    try {
      const parsed = parseGithubPullUrl(rawUrl);
      return guidedTargetResponse(c, parsed.owner, parsed.repo, parsed.number, true, true);
    } catch (error) {
      const message = error instanceof PullUrlError ? error.message : "Could not parse that pull request URL.";
      return renderGuidedInbox(c, message, rawUrl, 400);
    }
  });

  const guidedTargetResponse = async (
    c: Context<AppEnv>,
    owner: string,
    repo: string,
    prNumber: number,
    createSession: boolean,
    redirectAfterOpen = false,
  ): Promise<Response> => {
    const failure = async (message: string, status: 400 | 403 | 404 | 502 = 400) =>
      c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: message }), status);
    if (!ctx.github) return failure("GitHub App client is not configured on this process.", 502);
    if (!owner || !repo || !Number.isInteger(prNumber) || prNumber <= 0) return failure("Malformed pull request coordinates.", 400);
    try {
      const installation = await ctx.github.getRepoInstallation(owner, repo);
      const pull = await ctx.github.getPull(installation.installationId, owner, repo, prNumber);
      const auth = rejectUnauthorized(ctx.config, {
        installationId: pull.installationId,
        accountId: pull.accountId || installation.accountId,
        repositoryId: pull.repositoryId,
      });
      if (!auth.ok) return failure("Not authorized to review this installation or repository.", 403);
      if (pull.state && pull.state !== "open") return failure("Only open pull requests can enter Guided Review.", 400);
      const actor = guidedActor(c);
      const key = actor
        ? {
            ...actor,
            provider: "github",
            instance: "github.com",
            repoFullName: `${owner}/${repo}`,
            prNumber,
            baseSha: pull.baseSha,
            headSha: pull.headSha,
          }
        : undefined;
      const opened = actor && key && createSession ? ctx.store.guidedReview.open(key) : undefined;
      const existing = !opened && actor && key ? ctx.store.guidedReview.findExact(actor, key) : undefined;
      const session = opened?.session ?? existing;
      let walkthrough;
      if (session && ctx.guidedWalkthrough) {
        try {
          walkthrough = guidedWalkthroughView(ctx.guidedWalkthrough.service.ensure(session, installation.installationId));
        } catch (error) {
          const detail = truncate(redactSecrets(error instanceof Error ? error.message : String(error), githubSecrets(ctx.config)), 300);
          console.warn(`guided walkthrough enqueue failed for session ${session.id}: ${detail}`);
          walkthrough = {
            fingerprint: "",
            status: "failed" as const,
            payload: undefined,
            error: `Could not enqueue walkthrough generation: ${detail}`,
            cancelRequested: false,
            requestCount: 0,
            createdAt: "",
            updatedAt: "",
            startedAt: null,
            finishedAt: null,
          };
        }
      }
      if (redirectAfterOpen) return c.redirect(`/guided/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${prNumber}`, 302);
      let diffWorkspace = "";
      if (ctx.forge || ctx.github.getCompareDiff) {
        try {
          const forgePort = ctx.forge?.forJob({
            provider: "github",
            provider_instance: "github.com",
            installation_id: installation.installationId,
          });
          const target = {
            provider: "github",
            instance: "github.com",
            repoOwner: owner,
            repoName: repo,
            repoFullName: `${owner}/${repo}`,
            changeNumber: prNumber,
            baseSha: pull.baseSha,
            headSha: pull.headSha,
          };
          if (!forgePort && !ctx.github.getCompareDiff) throw new Error("SHA-pinned Guided Review requires GitHub compare-diff support");
          const rawDiff = forgePort
            ? await forgePort.getChangeDiff(target, ctx.config.maxDiffBytes)
            : await ctx.github.getCompareDiff!(installation.installationId, owner, repo, pull.baseSha, pull.headSha, ctx.config.maxDiffBytes);
          const files = parseUnifiedDiff(rawDiff, { maxFiles: 300, maxLinesPerFile: 2000 });
          const rawFileCount = rawDiff.split("\n").filter((line) => line.startsWith("diff --git ")).length;
          diffWorkspace = renderGuidedDiffWorkspace({
            files,
            diffTruncated: rawFileCount > files.length,
            statusFilter: c.req.query("status") || undefined,
            baseSha: pull.baseSha,
            headSha: pull.headSha,
            sessionId: session?.id,
            sessionVersion: session?.version,
            viewedFiles: session ? (JSON.parse(session.viewed_files_json) as string[]) : [],
            csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
            sessionView: session ? guidedSessionView(session) : undefined,
            walkthrough,
            comments: session ? ctx.store.guidedReview.listComments(session.id).map(guidedCommentView) : [],
            comparison: session ? guidedComparisonForSession(ctx, session) : undefined,
            attention: session ? guidedAttentionPanelForSession(ctx, session) : undefined,
            publish: session ? guidedPublishPanelForSession({ ctx, store: humanPublish, session, actor, login: c.get("identity")?.login, oauthConfigured: oauthOn, workspacePath: `/guided/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${prNumber}` }) : undefined,
            pullUrl: pull.prHtmlUrl,
            readOnly: !actor,
          });
        } catch (error) {
          diffWorkspace = renderGuidedDiffWorkspace({
            files: [],
            diffError: `Could not load the authoritative pull request diff: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      } else {
        diffWorkspace = renderGuidedDiffWorkspace({ files: [], diffError: "The configured GitHub client cannot load SHA-pinned comparison diffs." });
      }
      return c.html(renderGuidedSessionPage({
        options: guidedPageOpts(c),
        repoFullName: `${owner}/${repo}`,
        prNumber,
        title: pull.prTitle || `Pull request #${prNumber}`,
        author: pull.prAuthor,
        url: pull.prHtmlUrl,
        baseSha: pull.baseSha,
        headSha: pull.headSha,
        sessionId: session?.id,
        sessionVersion: session?.version,
        commentCount: session ? ctx.store.guidedReview.activeCommentCount(session.id) : undefined,
        readOnly: !actor,
        canStart: Boolean(actor && !session),
        staleFrom: opened?.staleFrom ? { id: opened.staleFrom.id, baseSha: opened.staleFrom.base_sha, headSha: opened.staleFrom.head_sha } : undefined,
        diffWorkspace,
      }));
    } catch (error) {
      if (isPermissionDenied(error)) return failure("Not authorized to review this installation or repository.", 403);
      console.warn(`guided inbox open failed for ${owner}/${repo}#${prNumber}: ${truncate(redactSecrets(error instanceof Error ? error.message : String(error), githubSecrets(ctx.config)), 300)}`);
      return failure("Could not resolve current pull request metadata from GitHub.", 502);
    }
  };

  app.get("/guided/github/:owner/:repo/:number", async (c) =>
    guidedTargetResponse(c, c.req.param("owner"), c.req.param("repo"), Number(c.req.param("number")), false),
  );

  app.post("/guided/github/:owner/:repo/:number/open", async (c) =>
    guidedTargetResponse(c, c.req.param("owner"), c.req.param("repo"), Number(c.req.param("number")), true, true),
  );

  app.post("/api/guided-review/sessions/open", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const body = await guidedBody(c);
      const input: GuidedSessionKey = {
        ...actor,
        provider: body.provider as string,
        instance: (body.instance ?? body.providerInstance) as string,
        repoFullName: body.repoFullName as string,
        prNumber: numericBodyValue(body.prNumber) as number,
        baseSha: body.baseSha as string,
        headSha: body.headSha as string,
      };
      const live = await resolveGuidedLiveMetadata(ctx, input);
      if (live && !live.ok) return c.json({ error: live.error, message: live.message }, live.status);
      if (live?.ok) {
        input.baseSha = live.baseSha;
        input.headSha = live.headSha;
      }
      const opened = ctx.store.guidedReview.open(input);
      if (live?.ok && ctx.guidedWalkthrough) {
        try {
          ctx.guidedWalkthrough.service.ensure(opened.session, live.installationId);
        } catch (error) {
          console.warn(`guided walkthrough enqueue failed for session ${opened.session.id}: ${truncate(redactSecrets(error instanceof Error ? error.message : String(error), githubSecrets(ctx.config)), 300)}`);
        }
      }
      return c.json({
        session: guidedSessionView(opened.session),
        comments: opened.comments.map(guidedCommentView),
        staleFrom: opened.staleFrom ? guidedSessionView(opened.staleFrom) : null,
      });
    }),
  );

  app.get("/api/guided-review/sessions/:id", (c) =>
    guidedRoute(c, () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      return c.json({
        session: guidedSessionView(session),
        comments: ctx.store.guidedReview.listComments(session.id).map(guidedCommentView),
      });
    }),
  );

  app.get("/api/guided-review/sessions/:id/walkthrough", (c) =>
    guidedRoute(c, () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (!ctx.guidedWalkthrough) return c.json({ error: "guided_walkthrough_unavailable" }, 503);
      const row = ctx.guidedWalkthrough.store.getCurrentForIdentity(guidedWalkthroughIdentity(session));
      if (!row) return c.json({ walkthrough: { fingerprint: "", status: "pending", payload: undefined, error: null } });
      return c.json({ walkthrough: guidedWalkthroughView(row) });
    }),
  );

  app.post("/api/guided-review/sessions/:id/walkthrough/retry", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (!ctx.guidedWalkthrough) return c.json({ error: "guided_walkthrough_unavailable" }, 503);
      const installationId = await guidedInstallationId(ctx, session);
      if (!installationId) return c.json({ error: "forbidden" }, 403);
      const row = ctx.guidedWalkthrough.store.getCurrentForIdentity(guidedWalkthroughIdentity(session));
      if (!row) return c.json({ error: "guided_walkthrough_not_found" }, 404);
      const fresh = ctx.guidedWalkthrough.service.retry(row, installationId);
      return c.json({ walkthrough: fresh ? guidedWalkthroughView(fresh) : undefined });
    }),
  );

  app.post("/api/guided-review/sessions/:id/walkthrough/cancel", (c) =>
    guidedRoute(c, () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (!ctx.guidedWalkthrough) return c.json({ error: "guided_walkthrough_unavailable" }, 503);
      const row = ctx.guidedWalkthrough.store.getCurrentForIdentity(guidedWalkthroughIdentity(session));
      if (!row) return c.json({ error: "guided_walkthrough_not_found" }, 404);
      ctx.guidedWalkthrough.service.cancel(row);
      return c.json({ walkthrough: guidedWalkthroughView(ctx.guidedWalkthrough.store.get(row.id) ?? row) });
    }),
  );



  app.post("/guided/sessions/:id/attention", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      const body = await c.req.parseBody();
      const action = body.action === "review_myself" || body.action === "delegate_to_maomao" || body.action === "skip_guided_review" ? body.action : undefined;
      const reasonTag = typeof body.reasonTag === "string" ? body.reasonTag : "";
      const reasonDetail = typeof body.reasonDetail === "string" ? body.reasonDetail : null;
      if (!action) return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Choose either review myself or delegate this review to Maomao." }), 400);
      const key = { provider: session.provider, instance: session.provider_instance, repoFullName: session.repo_full_name, prNumber: session.pr_number, headSha: session.head_sha };
      const job = ctx.store.reviewJobForComparison(session.repo_full_name, session.pr_number, session.head_sha, { provider: session.provider, instance: session.provider_instance });
      if (!job || job.routing_profile !== "poison-alert") {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "This exact head has no poison-alert human-attention gate waiting for a decision." }), 400);
      }
      const attentionOptional = guidedPoisonAttentionOptional(job.profile_revision_id ? ctx.store.configs.getRevision(job.profile_revision_id)?.definition : undefined);
      if (action === "skip_guided_review" && !attentionOptional) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "This profile requires Guided Review for poison-alert pulls; the optional skip action is not available." }), 400);
      }
      const permission = await guidedActorRepoPermission(ctx, c, session);
      if (!permission.ok) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: `${permission.message} No attention decision was recorded.` }), permission.status);
      }
      const [owner, repo] = session.repo_full_name.split("/");
      const reevaluate = ctx.guidedAttentionReevaluate;
      if (!reevaluate) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "The Guided Review merge-readiness integration is not configured on this server; no attention decision was recorded." }), 503);
      }
      let outcome;
      try {
        outcome = ctx.store.guidedAttention.recordDecision(actor, key, action, reasonTag, reasonDetail);
      } catch (error) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: error instanceof Error ? error.message : "Malformed attention decision." }), 400);
      }
      if (outcome.status === "conflict") {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: `Another exact-SHA human-attention decision already exists: ${outcome.row.action} by ${outcome.row.actor_provider}:${outcome.row.actor_id}. A new head requires a new decision.` }), 409);
      }
      try {
        await reevaluate(job.id);
      } catch (error) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: `The decision was recorded, but merge-readiness re-evaluation failed: ${error instanceof Error ? error.message : String(error)}. Repeat the same decision after recovery; it is idempotent.` }), 502);
      }
      return c.redirect(`/guided/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${session.pr_number}#attention`, 303);
    }),
  );

  app.post("/guided/sessions/:id/publish", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (!humanPublish) return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Human publication is not configured on this instance." }), 503);
      const body = await c.req.parseBody();
      const version = Number(body.version);
      if (!Number.isInteger(version) || version <= 0 || body.confirm !== "yes") {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Malformed or unconfirmed human publication request." }), 400);
      }
      if (session.historical_at) return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Historical SHA-pinned drafts cannot be published." }), 409);
      if (session.version !== version) return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "The guided draft changed after this confirmation. Refresh, preview the exact payload again, then confirm." }), 409);
      if (session.provider !== "github" || session.provider_instance !== "github.com") {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Human publication is available only for GitHub.com guided reviews." }), 400);
      }
      const token = humanPublish.accessToken(actor);
      if (!token) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Human publication authorization is missing, expired, or revoked. Reconnect it deliberately before publishing." }), 403);
      }
      const sessionView = guidedSessionView(session);
      const preview = buildGuidedPublishPreview(sessionView, ctx.store.guidedReview.listComments(session.id).map(guidedCommentView));
      const payloadHash = guidedHumanPayloadHash(preview);
      let reservation;
      try {
        reservation = humanPublish.reservePublication({
          sessionId: session.id,
          actor,
          repoFullName: session.repo_full_name,
          prNumber: session.pr_number,
          headSha: session.head_sha,
          event: preview.event,
          payloadHash,
        });
      } catch {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "A publication attempt for this guided draft already exists; duplicate submission is blocked." }), 409);
      }
      const existing = reservation.row;
      const workspace = `/guided/github/${encodeURIComponent(session.repo_full_name.split("/")[0])}/${encodeURIComponent(session.repo_full_name.split("/")[1])}/${session.pr_number}#publish`;
      if (existing.status === "published") return c.redirect(workspace, 303);
      if (!reservation.created) {
        // Failed/uncertain rows must be atomically reclaimed before the async GitHub
        // submission; otherwise concurrent retries can both pass the guard. A pending
        // row is reclaimable only after the submission lease has expired, which is
        // the recovery path for a process crash between reservation and completion.
        const stalePendingBefore = new Date(Date.now() - HUMAN_PUBLISH_PENDING_LEASE_MS).toISOString();
        if (!humanPublish.reopenPublication(existing.id, preview.event, payloadHash, { stalePendingBefore })) {
          const message = existing.status === "pending"
            ? "A publication attempt is already in progress; duplicate submission is blocked."
            : "This guided draft already has a different publication state. Refresh before retrying.";
          return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: message }), 409);
        }
      }
      humanPublish.audit(actor, session.id, "publish_attempt", `event=${preview.event}`);
      const result = await submitHumanGitHubReview({
        fetchImpl: ctx.oauthFetch ?? fetch,
        token,
        actorId: actor.actorId,
        sessionId: session.id,
        repoFullName: session.repo_full_name,
        prNumber: session.pr_number,
        preview,
      });
      if (result.status === "published" || result.status === "duplicate") {
        humanPublish.finishPublication(existing.id, "published", { reviewId: result.reviewId, htmlUrl: result.htmlUrl ?? null, errorCode: null });
        humanPublish.audit(actor, session.id, result.status === "duplicate" ? "publish_recovered_existing" : "published", `review=${result.reviewId}`);
        return c.redirect(workspace, 303);
      }
      humanPublish.finishPublication(existing.id, result.status, { errorCode: result.errorCode });
      humanPublish.audit(actor, session.id, `publish_${result.status}`, result.errorCode);
      return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: result.message }), result.status === "failed" ? 400 : 502);
    }),
  );

  app.get("/api/guided-review/sessions/:id/comparison", (c) =>
    guidedRoute(c, () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      return c.json({ comparison: guidedComparisonForSession(ctx, session) });
    }),
  );

  app.post("/guided/sessions/:id/comparison/pair", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      const body = await c.req.parseBody();
      const version = Number(body.version);
      const humanClientId = typeof body.humanClientId === "string" ? body.humanClientId : "";
      const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint : "";
      const decision = body.decision === "confirm" || body.decision === "reject" || body.decision === "exclude" || body.decision === "adopt" || body.decision === "clear" ? body.decision : undefined;
      if (!Number.isInteger(version) || version <= 0 || !decision || (!["exclude", "adopt"].includes(decision) && !humanClientId) || (decision !== "clear" && !fingerprint)) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Malformed comparison pairing request." }), 400);
      }
      const comparison = guidedComparisonForSession(ctx, session);
      const humanKeys = new Set([
        ...comparison.humanOnly.map((item) => item.key),
        ...comparison.agreements.map((item) => item.human.key),
        ...comparison.uncertain.map((item) => item.human.key),
      ]);
      const maomaoFingerprints = new Set([
        ...comparison.maomaoOnly.map((item) => item.fingerprint),
        ...comparison.agreements.map((item) => item.maomao.fingerprint),
        ...comparison.uncertain.map((item) => item.maomao.fingerprint),
      ]);
      if (decision !== "clear" && decision !== "exclude" && decision !== "adopt" && (!humanKeys.has(humanClientId) || !maomaoFingerprints.has(fingerprint))) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Comparison pairing does not belong to this pinned review evidence." }), 400);
      }
      if ((decision === "exclude" || decision === "adopt") && !maomaoFingerprints.has(fingerprint)) {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Maomao finding does not belong to this pinned review evidence." }), 400);
      }
      if (decision === "adopt") {
        const item = comparison.maomaoOnly.find((candidate) => candidate.fingerprint === fingerprint);
        if (!item) {
          return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "Only unpaired Maomao-only findings can be adopted into the human draft." }), 400);
        }
        const inline = Boolean(item.path && item.line);
        const adopted = ctx.store.guidedReview.upsertComment(session.id, actor, version, {
          clientId: `maomao-${item.fingerprint}`,
          kind: inline ? "inline" : "general",
          body: item.path && !item.line ? `${item.path}: ${item.summary}` : item.summary,
          path: inline ? item.path : undefined,
          side: inline ? "RIGHT" : undefined,
          line: inline ? item.line : undefined,
          severity: item.severity === "low" || item.severity === "medium" || item.severity === "high" || item.severity === "critical" ? item.severity : null,
          category: item.category,
          publishable: true,
        });
        if (adopted.status === "conflict") {
          return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "The guided session changed while you compared findings. Reload and repeat the adoption." }), 409);
        }
        if (adopted.status !== "ok") return c.json({ error: adopted.status }, adopted.status === "not_found" ? 404 : 400);
        const [owner, repo] = session.repo_full_name.split("/");
        return c.redirect(`/guided/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${session.pr_number}#compare`, 303);
      }
      const current = guidedSessionView(session).comparisonState;
      const base = current && typeof current === "object" && !Array.isArray(current) ? { ...(current as Record<string, unknown>) } : {};
      const pairs = { ...comparisonOverrides(current) };
      if (decision === "clear") delete pairs[humanClientId];
      else if (decision === "exclude") pairs[`maomao-exclude-${fingerprint}`] = { fingerprint, decision };
      else pairs[humanClientId] = { fingerprint, decision };
      base.pairs = pairs;
      const outcome = ctx.store.guidedReview.updateSession(session.id, actor, version, { comparisonState: base });
      if (outcome.status === "conflict") {
        return c.html(renderGuidedOpenError({ options: guidedPageOpts(c), error: "The guided session changed while you compared findings. Reload and repeat the pairing decision." }), 409);
      }
      if (outcome.status !== "ok") return c.json({ error: outcome.status }, outcome.status === "not_found" ? 404 : 400);
      const [owner, repo] = session.repo_full_name.split("/");
      return c.redirect(`/guided/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${session.pr_number}#compare`, 303);
    }),
  );

  app.get("/api/guided-review/sessions/:id/file", (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (session.provider !== "github" || session.provider_instance !== "github.com" || !ctx.github?.getFileContent) {
        return c.json({ error: "guided_review_context_unavailable", message: "Exact-SHA surrounding code is unavailable for this forge connection." }, 503);
      }
      const path = validateGuidedRepoPath(c.req.query("path"));
      const side = c.req.query("side") === "base" ? "base" : "head";
      const ref = side === "base" ? session.base_sha : session.head_sha;
      const parts = session.repo_full_name.split("/");
      if (parts.length !== 2) return c.json({ error: "invalid_input", message: "session repository is malformed" }, 400);
      const [owner, repo] = parts;
      try {
        const installation = await ctx.github.getRepoInstallation(owner, repo);
        let repositoryId: number | undefined;
        if (ctx.config.allowedGithubRepositoryIds.length > 0) {
          repositoryId = (await ctx.github.getRepository(owner, repo, installation.installationId)).id;
        }
        const auth = rejectUnauthorized(ctx.config, {
          installationId: installation.installationId,
          accountId: installation.accountId,
          repositoryId,
        });
        if (!auth.ok) return c.json({ error: "forbidden" }, 403);
        const content = await ctx.github.getFileContent(installation.installationId, owner, repo, path, ref, 200_000);
        return c.json({ path, side, sha: ref, content });
      } catch (error) {
        if ((error as { status?: number }).status === 404) return c.json({ path, side, sha: ref, absent: true });
        if (isPermissionDenied(error)) return c.json({ error: "forbidden" }, 403);
        const detail = truncate(redactSecrets(error instanceof Error ? error.message : String(error), githubSecrets(ctx.config)), 240);
        return c.json({ error: "guided_review_context_unavailable", message: detail }, 502);
      }
    }),
  );

  app.get("/api/guided-review/sessions/:id/preview", (c) =>
    guidedRoute(c, () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      const preview = buildGuidedPublishPreview(
        guidedSessionView(session),
        ctx.store.guidedReview.listComments(session.id).map(guidedCommentView),
      );
      return c.json({ preview });
    }),
  );

  app.get("/api/guided-review/sessions/:id/discussions", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (!ctx.forge || session.provider !== "github" || session.provider_instance !== "github.com") return c.json({ discussions: [], unsupported: true });
      const installationId = await guidedInstallationId(ctx, session);
      if (!installationId) return c.json({ error: "forbidden" }, 403);
      const permission = await guidedActorCanWriteRepo(ctx, c, session, installationId);
      if (!permission.ok) return permission.response;
      const [repoOwner, repoName] = session.repo_full_name.split("/");
      if (!repoOwner || !repoName) return c.json({ error: "invalid_input", message: "repoFullName must be owner/repository" }, 400);
      const forge = ctx.forge.forJob({ provider: session.provider, provider_instance: session.provider_instance, installation_id: installationId });
      const discussions = await forge.listDiscussions({
        provider: session.provider,
        instance: session.provider_instance,
        repoOwner,
        repoName,
        repoFullName: session.repo_full_name,
        changeNumber: session.pr_number,
      });
      const botNames = new Set([ctx.config.github.appSlug, `${ctx.config.github.appSlug}[bot]`].filter(Boolean));
      return c.json({
        discussions: discussions.filter((discussion) => !discussion.isResolved).map((discussion) => ({
          id: discussion.id,
          path: discussion.path,
          line: discussion.line,
          maomaoAuthored: discussion.comments.some((comment) => comment.authorLogin ? botNames.has(comment.authorLogin) : false),
          comments: discussion.comments.slice(-3).map((comment) => ({ authorLogin: comment.authorLogin, body: comment.body, path: comment.path, line: comment.line })),
        })),
      });
    }),
  );

  app.post("/api/guided-review/sessions/:id/discussions/resolve", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const session = ctx.store.guidedReview.getOwned(guidedId(c.req.param("id")), actor);
      if (!session) return c.json({ error: "guided_review_session_not_found" }, 404);
      if (!ctx.forge || session.provider !== "github" || session.provider_instance !== "github.com") return c.json({ error: "unsupported" }, 422);
      const body = await guidedBody(c);
      const discussionId = typeof body.discussionId === "string" ? body.discussionId.trim() : "";
      if (!discussionId) throw new GuidedInputError("discussionId is required");
      const installationId = await guidedInstallationId(ctx, session);
      if (!installationId) return c.json({ error: "forbidden" }, 403);
      const permission = await guidedActorCanWriteRepo(ctx, c, session, installationId);
      if (!permission.ok) return permission.response;
      const [repoOwner, repoName] = session.repo_full_name.split("/");
      if (!repoOwner || !repoName) return c.json({ error: "invalid_input", message: "repoFullName must be owner/repository" }, 400);
      const forge = ctx.forge.forJob({ provider: session.provider, provider_instance: session.provider_instance, installation_id: installationId });
      const target = {
        provider: session.provider,
        instance: session.provider_instance,
        repoOwner,
        repoName,
        repoFullName: session.repo_full_name,
        changeNumber: session.pr_number,
      } as const;
      const discussions = await forge.listDiscussions(target);
      if (!discussions.some((discussion) => discussion.id === discussionId && !discussion.isResolved)) {
        return c.json({ error: "discussion_not_found", message: "The unresolved discussion does not belong to this pull request." }, 404);
      }
      await forge.resolveDiscussion(target, discussionId);
      return c.json({ ok: true });
    }),
  );

  app.post("/api/guided-review/sessions/:id", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const body = await guidedBody(c);
      const patch: GuidedSessionPatch = {};
      if (Object.hasOwn(body, "status")) patch.status = body.status as GuidedSessionPatch["status"];
      if (Object.hasOwn(body, "currentPath")) patch.currentPath = body.currentPath as string | null;
      if (Object.hasOwn(body, "currentHunk")) patch.currentHunk = body.currentHunk as string | null;
      if (Object.hasOwn(body, "position")) patch.position = structuredBodyValue(body.position, "position");
      if (Object.hasOwn(body, "viewedFiles")) patch.viewedFiles = structuredBodyValue(body.viewedFiles, "viewedFiles") as string[];
      if (Object.hasOwn(body, "draftSummary")) patch.draftSummary = body.draftSummary as string;
      if (Object.hasOwn(body, "draftVerdict")) patch.draftVerdict = body.draftVerdict as GuidedSessionPatch["draftVerdict"];
      if (Object.hasOwn(body, "walkthroughRef")) patch.walkthroughRef = body.walkthroughRef as string | null;
      if (Object.hasOwn(body, "comparisonState")) {
        patch.comparisonState = structuredBodyValue(body.comparisonState, "comparisonState");
      }
      const outcome = ctx.store.guidedReview.updateSession(
        guidedId(c.req.param("id")),
        actor,
        numericBodyValue(body.version) as number,
        patch,
        typeof body.mutationId === "string" ? body.mutationId : undefined,
      );
      return guidedWriteResponse(c, outcome);
    }),
  );

  app.post("/api/guided-review/sessions/:id/comments", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const body = await guidedBody(c);
      const input: GuidedCommentInput = {
        clientId: body.clientId as string,
        kind: body.kind as GuidedCommentInput["kind"],
        body: body.body as string,
        path: body.path as string | null | undefined,
        side: body.side as GuidedCommentInput["side"],
        line: numericBodyValue(body.line) as number | null | undefined,
        hunkAnchor: body.hunkAnchor as string | null | undefined,
        severity: body.severity as GuidedCommentInput["severity"],
        category: body.category as string | null | undefined,
        publishable: optionalBoolean(body.publishable),
        mutationId: typeof body.mutationId === "string" ? body.mutationId : undefined,
      };
      const outcome = ctx.store.guidedReview.upsertComment(
        guidedId(c.req.param("id")),
        actor,
        numericBodyValue(body.version) as number,
        input,
      );
      return guidedWriteResponse(c, outcome);
    }),
  );

  app.post("/api/guided-review/sessions/:id/comments/delete", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const body = await guidedBody(c);
      const outcome = ctx.store.guidedReview.deleteComment(
        guidedId(c.req.param("id")),
        actor,
        numericBodyValue(body.version) as number,
        body.clientId as string,
        typeof body.mutationId === "string" ? body.mutationId : undefined,
      );
      return guidedWriteResponse(c, outcome);
    }),
  );

  app.post("/api/guided-review/sessions/:id/copy", async (c) =>
    guidedRoute(c, async () => {
      const actor = guidedActor(c);
      if (!actor) return guidedIdentityRequired(c);
      const body = await guidedBody(c);
      const outcome = ctx.store.guidedReview.copyToSha(
        guidedId(c.req.param("id")),
        actor,
        body.targetBaseSha as string,
        body.targetHeadSha as string,
      );
      return guidedWriteResponse(c, outcome);
    }),
  );

  app.get("/", (c) => {
    const cursor = jobsPageCursor(c.req.query("before"), c.req.query("after"));
    // Forge filter: `?forge=provider:instance`, validated against the scopes
    // that actually have jobs so stale links degrade to the unfiltered view.
    const scopes = ctx.store.listForgeScopes();
    const requested = c.req.query("forge");
    const forge =
      requested && scopes.length > 1
        ? scopes.find((scope) => `${scope.provider}:${scope.instance}` === requested)
        : undefined;
    // `?superseded=1` includes stale (superseded) rows; the default view hides
    // them so tip-thrashed stacks show one card, not a wall of history.
    const showSuperseded = c.req.query("superseded") === "1";
    // `?view=` splits the queue by job family: the merge queue (the reviews
    // and merge-group checks that gate merging) is the default surface;
    // operations collects scans and briefs; `all` is the undivided history.
    const requestedView = c.req.query("view");
    const view: QueueView = requestedView === "ops" || requestedView === "all" ? requestedView : "merge";
    const viewDef = QUEUE_VIEWS.find((entry) => entry.id === view) ?? QUEUE_VIEWS[0];
    // `?repo=` / `?type=` — validated against what the jobs table actually
    // holds so stale links degrade to the unfiltered view. A type outside
    // the active view's family is dropped: it could only render empty.
    const repoNames = ctx.store.listRepoNames();
    const requestedRepo = c.req.query("repo");
    const repo = requestedRepo && repoNames.includes(requestedRepo) ? requestedRepo : undefined;
    const requestedType = c.req.query("type");
    const jobType =
      (JOB_TYPES as readonly string[]).includes(requestedType ?? "") &&
      (!viewDef.types || (viewDef.types as readonly string[]).includes(requestedType ?? ""))
        ? (requestedType as JobType)
        : undefined;
    const jobTypes = jobType ? undefined : viewDef.types ? [...viewDef.types] : undefined;
    const pageInput = { forge, includeStale: showSuperseded, repo, jobType, jobTypes };
    let page = ctx.store.listJobsPage({ ...cursor, ...pageInput });
    // Only out-of-range cursors empty the page: after at/past the newest id,
    // or before at/below the oldest id. (A before cursor past the newest id
    // never gets here empty — the store's id< query already returns the
    // newest page.) If the page is empty while jobs exist, re-render the
    // first page and say why instead of a dead end.
    let staleCursorNotice: string | undefined;
    if (page.jobs.length === 0) {
      page = ctx.store.listJobsPage(pageInput);
      if (page.jobs.length > 0 && (cursor.before != null || cursor.after != null)) {
        staleCursorNotice = forge
          ? "That page no longer exists — showing the newest matching jobs instead."
          : "That page no longer exists — showing the newest jobs instead.";
      }
    }
    return c.html(
      renderHome(page.jobs, ctx.store, {
        ...pageOpts,
        identity: c.get("identity"),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        notice: noticeText(c.req.query("notice")) ?? staleCursorNotice,
        error: c.req.query("error") || undefined,
        pagination: { hasOlder: page.hasOlder, hasNewer: page.hasNewer },
        forgeScopes: scopes.length > 1 ? scopes : undefined,
        activeForge: forge ? `${forge.provider}:${forge.instance}` : undefined,
        superseded: showSuperseded
          ? { active: true, hidden: 0 }
          : // The count mirrors what the toggle can actually reveal: the
            // active job-type refinement when one is set, else the view's
            // job family — never stale rows of other families.
            { active: false, hidden: ctx.store.supersededJobCount(forge, jobType ? [jobType] : viewDef.types, repo) },
        jobFilters: { repos: repoNames, repo, type: jobType },
        queueView: { active: view },
        recentJobs: recentJobsFor(c, ctx),
      }),
    );
  });

  // Specialist-run board: every reviewer run with the review or stack job it
  // belongs to, active runs first — status-filtered, 50 per page.
  app.get("/reviewers", (c) => {
    const RUN_STATES = ["queued", "running", "done", "failed", "stale", "cancelled"] as const;
    const rawState = c.req.query("state");
    const state = RUN_STATES.includes(rawState as (typeof RUN_STATES)[number])
      ? (rawState as (typeof RUN_STATES)[number])
      : undefined;
    const pageSize = 50;
    const rawPage = Math.floor(Number(c.req.query("page")));
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(rawPage, 10_000) : 1;
    const board = ctx.store.listReviewerRunBoard({ state, offset: (page - 1) * pageSize, limit: pageSize });
    return c.html(
      renderReviewerBoard(board.rows, {
        ...pageOpts,
        identity: c.get("identity"),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        runFilters: { state },
        runPagination: { page, pageSize, total: board.total },
        recentJobs: recentJobsFor(c, ctx),
      }),
    );
  });



  app.post("/jobs/:id/chat/stream", async (c) => {
    if (!ctx.config.chat.enabled || !ctx.chat) return c.text("Not found", 404);
    const jobId = Number(c.req.param("id"));
    const job = ctx.store.getJob(jobId);
    if (!job) return c.text("Not found", 404);
    const body = await c.req.parseBody();
    const question = typeof body.question === "string" ? body.question.trim().slice(0, 4_000) : "";
    if (!question) {
      return c.json({ error: "Write a question first." }, 400);
    }
    const chat = ctx.chat;
    const conversation = chat.store.getOrCreateConversation(jobId, actionActor(c) ?? null);
    const encoder = new TextEncoder();
    // Client disconnects cancel the response stream before the abort signal
    // kills the run; enqueueing into a cancelled controller throws, so every
    // stream op is guarded and treated as a disconnect.
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        closed = true;
      },
      async start(controller) {
        const send = (payload: Record<string, unknown>) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            closed = true;
          }
        };
        try {
          await chat.service.send({
            job,
            conversation,
            question,
            signal: c.req.raw.signal,
            onEvent: (event) => {
              if (event.kind === "text") send({ delta: event.text });
              else if (event.kind === "reasoning") send({ reasoning: event.text });
              else send({ tool: { id: event.id, name: event.name, status: event.status } });
            },
          });
          send({ done: true });
        } catch (error) {
          if (!(error instanceof Error && error.name === "AbortError")) {
            const raw = error instanceof Error ? error.message : String(error);
            send({ error: redactSecrets(raw, githubSecrets(ctx.config)).slice(0, 300) });
          }
        } finally {
          closed = true;
          try {
            controller.close();
          } catch {
            // Already cancelled by the client disconnect.
          }
        }
      },
    });
    return c.newResponse(stream, 200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  app.post("/jobs/:id/chat/messages", async (c) => {
    if (!ctx.config.chat.enabled || !ctx.chat) return c.text("Not found", 404);
    const jobId = Number(c.req.param("id"));
    const job = ctx.store.getJob(jobId);
    if (!job) return c.text("Not found", 404);
    const body = await c.req.parseBody();
    const question = typeof body.question === "string" ? body.question.trim().slice(0, 4_000) : "";
    if (!question) return c.redirect(`/jobs/${jobId}/chat?notice=empty`, 303);
    const conversation = ctx.chat.store.getOrCreateConversation(jobId, actionActor(c) ?? null);
    try {
      await ctx.chat.service.send({
        job,
        conversation,
        question,
        signal: c.req.raw.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        // Operator navigated away mid-answer; the partial question stays in the
        // transcript and the conversation is recoverable. Redirect cleanly.
        return c.redirect(`/jobs/${jobId}/chat`, 303);
      }
      if (error instanceof ChatBudgetError) {
        const code = error.kind === "cost" ? "budget-cost" : "budget-messages";
        return c.redirect(`/jobs/${jobId}/chat?error=${code}`, 303);
      }
      // Run failures persist last_error on the conversation; do not put raw
      // model/OpenCode text into the query string (logs, Referer, history).
      return c.redirect(`/jobs/${jobId}/chat`, 303);
    }
    return c.redirect(`/jobs/${jobId}/chat`, 303);
  });

  app.post("/jobs/:id/chat/reset", (c) => {
    if (!ctx.config.chat.enabled || !ctx.chat) return c.text("Not found", 404);
    const jobId = Number(c.req.param("id"));
    if (!ctx.store.getJob(jobId)) return c.text("Not found", 404);
    ctx.chat.store.supersedeActive(jobId);
    ctx.chat.store.createConversation(jobId, actionActor(c) ?? null);
    return c.redirect(`/jobs/${jobId}/chat`, 303);
  });

  app.get("/jobs/:id/chat", (c) => {
    if (!ctx.config.chat.enabled || !ctx.chat) return c.text("Not found", 404);
    const jobId = Number(c.req.param("id"));
    const job = ctx.store.getJob(jobId);
    if (!job) return c.text("Not found", 404);
    const conversation = ctx.chat.store.activeConversationForJob(jobId);
    const messages = conversation ? ctx.chat.store.listMessages(conversation.id) : [];
    return c.html(
      renderChatPage({
        job,
        conversation,
        messages,
        enabled: true,
        maxMessages: ctx.config.chat.maxMessages,
        usedCost: ctx.chat.store.usage(conversation?.id ?? 0).cost,
        maxCostUsd: ctx.config.chat.maxCostUsd,
        model: ctx.config.chat.model || ctx.config.opencode.reviewerModel || "",
        findings: ctx.store
          .listFindings(job.repo_full_name, job.pr_number)
          .filter((finding) => finding.status === "open" || finding.status === "still_valid")
          .slice(0, 5)
          .map((finding) => ({ severity: finding.severity, summary: finding.summary })),
        options: {
          ...pageOpts,
          identity: c.get("identity"),
          csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
          notice: chatNoticeText(c.req.query("notice")),
          error: chatErrorText(c.req.query("error"), ctx.config.chat),
        },
      }),
    );
  });

  app.get("/jobs/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const job = ctx.store.getJob(id);
    if (!job) return c.text("Not found", 404);
    recordRecentJob(c, id);
    const latest = ctx.store.findLatestJobForPull(job.repo_full_name, job.pr_number, undefined, {
      provider: job.provider,
      instance: job.provider_instance,
    });
    return c.html(
      renderJob(job, ctx.store.listReviewerRuns(id), ctx.store.listLogs(id), {
        ...pageOpts,
        identity: c.get("identity"),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        prHeadSha: latest?.head_sha ?? job.head_sha,
        chatEnabled: ctx.config.chat.enabled && ctx.chat != null,
        notice: noticeText(c.req.query("notice"), job.repo_full_name, job.pr_number, job.head_sha),
        error: c.req.query("error") || undefined,
        prFindings: ctx.store.listFindings(job.repo_full_name, job.pr_number, {
          provider: job.provider,
          instance: job.provider_instance,
        }),
        scanIssueCreation: scanIssueCreationData(job),
        scanIssues: job.job_type === "health_scan" ? ctx.store.listScanIssues(job.id) : undefined,
        stackMembers: job.job_type === "stack_review" ? ctx.store.listStackMembers(job.id) : undefined,
        memberJobs: job.job_type === "stack_review" ? ctx.store.memberJobsForStacks([job.id]).get(job.id) : undefined,
        mergeCapabilities: job.job_type === "pr_review" && mergeCapabilities ? await mergeCapabilities.forJob(job) : undefined,
        mergeLifecycle: job.job_type === "pr_review" ? mergeLifecycleFor(
          job,
          ctx.store.getCheckPublication({
            provider: job.provider,
            providerInstance: job.provider_instance,
            repoFullName: job.repo_full_name,
            prNumber: job.pr_number,
            headSha: job.head_sha,
            name: MERGE_READINESS_NAME,
          }),
          ctx.store.hasMergedPullAtHead(job.repo_full_name, job.pr_number, job.head_sha, { provider: job.provider, instance: job.provider_instance }),
          job.job_type === "pr_review" && mergeCapabilities ? (await mergeCapabilities.forJob(job)).nativeMergeScheduled === true : false,
        ) : undefined,
      }),
    );
  });

  app.post("/jobs/:id/retry", (c) => retryJob(c, ctx, pageOpts, Number(c.req.param("id"))));
  app.post("/jobs/:id/reviewers/:runId/retry", (c) => {
    const runId = Number(c.req.param("runId"));
    if (!Number.isFinite(runId)) return c.text("Not found", 404);
    return retryJob(c, ctx, pageOpts, Number(c.req.param("id")), runId);
  });

  app.post("/jobs/:id/dequeue", (c) => dequeueJob(c, ctx, pageOpts, Number(c.req.param("id"))));
  app.get("/jobs/:id/cancel", (c) => renderCancelConfirm(c, ctx, pageOpts, Number(c.req.param("id"))));
  app.post("/jobs/:id/cancel", (c) => cancelRunningJob(c, ctx, pageOpts, Number(c.req.param("id"))));

  // ---- Versioned review-profile configuration (/config) ----
  const configWriteDenied = (c: Context<AppEnv>) =>
    c.html(
      renderProfilesPage(
        profilesPageData(c, {
          error: "Writing configuration requires an operator GitHub OAuth identity.",
          canWrite: false,
        }),
      ),
      403,
    );
  const configActor = (c: Context<AppEnv>): { login: string } | undefined => c.get("identity");
  const parseDefinition = (
    raw: string | undefined,
  ): { ok: true; definition: unknown } | { ok: false; error: string } => {
    try {
      return { ok: true, definition: JSON.parse(raw ?? "{}") };
    } catch {
      return { ok: false, error: "Definition must be valid JSON." };
    }
  };
  const KNOWN_ROLE_OPTIONS = KNOWN_REVIEWER_ROLES.map((role) => ({ id: role.id, title: role.title }));
  /** MODEL_CATALOG entries merged with live-discovered models (deduped). */
  const mergedModelCatalog = () => {
    const discovered = ctx.modelDiscovery?.snapshot();
    const configured = new Set(
      providerCreds()
        .list()
        .filter((status) => status.source !== "none")
        .map((status) => status.id),
    );
    const seen = new Set<string>();
    const modelCatalog: Array<{ id: string; hint?: string }> = [];
    for (const id of ctx.config.modelCatalog) {
      if (seen.has(id)) continue;
      seen.add(id);
      modelCatalog.push({ id, hint: "in MODEL_CATALOG" });
    }
    for (const id of discovered?.models ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      modelCatalog.push({
        id,
        hint: configured.has(id.split("/")[0] ?? "") ? "key configured" : "discovered via opencode models",
      });
    }
    return modelCatalog;
  };
  const profileEditorBase = () => {
    const discovered = ctx.modelDiscovery?.snapshot();
    // Discovered models only widen the picker when MODEL_CATALOG is unset:
    // a configured catalog is the approved list — validateModelCatalog rejects
    // anything else on save, so offering unsavable options is misleading.
    const approved = new Set(ctx.config.modelCatalog);
    const modelCatalog = mergedModelCatalog().filter(
      (entry) => ctx.config.modelCatalog.length === 0 || approved.has(entry.id),
    );
    return {
      knownRoles: allRoleOptions(),
      modelCatalog,
      catalogEnforced: ctx.config.modelCatalog.length > 0,
      discovery: ctx.modelDiscovery
        ? { count: discovered?.models.length ?? 0, fetchedAt: discovered?.fetchedAt ?? 0, error: discovered?.error }
        : undefined,
    };
  };

  const allRoleOptions = () => [
    ...KNOWN_ROLE_OPTIONS,
    ...ctx.store.configs.listCustomRoles().map((role) => ({ id: role.slug, title: `${role.title} (custom)` })),
  ];

  const profilesPageData = (
    c: Context<AppEnv>,
    opts: {
      notice?: string;
      error?: string;
      canWrite?: boolean;
      form?: { values: ProfileFormValues; errors?: ProfileFieldErrors };
    } = {},
  ): ConfigPageData => ({
    identity: c.get("identity"),
    branding: ctx.config.branding,
    revisions: ctx.store.configs.listRevisions(),
    profileRoutes: ctx.store.configs.listProfileRoutes(),
    audit: [],
    canWrite: opts.canWrite ?? gateOn,
    csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
    notice: opts.notice,
    error: opts.error,
    profileEditor: { ...profileEditorBase(), ...(opts.form ? { form: opts.form } : {}) },
  });

  const renderProfilesWithError = (
    c: Context<AppEnv>,
    message: string,
    status: 400 | 403 | 404 | 409,
  ) => c.html(renderProfilesPage(profilesPageData(c, { error: message })), status);


  // ---- Forge connections ----

  app.get("/connections", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.forgeConnections) {
      return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    }
    const rows = ctx.forgeConnections.list().map(toView);
    return c.html(
      renderConnectionsPage({
        connections: rows,
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        options: {
          ...pageOpts,
          identity: c.get("identity"),
          notice: c.req.query("notice") ?? undefined,
          error: c.req.query("error") ?? undefined,
        },
      }),
    );
  });

  app.post("/connections", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.forgeConnections) {
      return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    }
    const body = await c.req.parseBody();
    const text = (name: string) => (typeof body[name] === "string" ? (body[name] as string).trim() : "");
    const checked = (name: string) => body[name] === "1";
    const redirect = (query: string) => c.redirect(`/connections${query}`, 303);
    try {
      const providerText = text("provider");
      if (providerText && providerText !== "gitlab" && providerText !== "forgejo") {
        throw new Error("provider must be gitlab or forgejo");
      }
      const provider = (providerText || "gitlab") as "gitlab" | "forgejo";
      const row = ctx.forgeConnections.create({
        provider,
        label: text("label"),
        instanceUrl: text("instanceUrl"),
        token: typeof body.token === "string" ? body.token : "",
        tokenType:
          provider === "forgejo"
            ? "pat"
            : (["project", "group", "pat"] as const).includes(text("tokenType") as "project")
              ? (text("tokenType") as "project" | "group" | "pat")
              : "pat",
        scopeType: (["instance", "group", "project"] as const).includes(text("scopeType") as "instance")
          ? (text("scopeType") as "instance" | "group" | "project")
          : "instance",
        scopePath: text("scopePath"),
        webhookSecret: typeof body.webhookSecret === "string" ? body.webhookSecret : "",
        caPem: typeof body.caPem === "string" && body.caPem.trim() ? body.caPem : undefined,
        allowPrivateNetwork: checked("allowPrivateNetwork"),
        allowInsecureHttp: checked("allowInsecureHttp"),
        allowApprove: provider === "forgejo" ? false : checked("allowApprove"),
      });
      const probe = await probeConnection(ctx.forgeConnections, row.id, { timeoutMs: 10_000 });
      if (probe.ok) {
        const caveats = [
          probe.scopesError ? `scopes unavailable (${probe.scopesError})` : undefined,
          probe.versionError ? `version unavailable (${probe.versionError})` : undefined,
        ].filter(Boolean);
        return redirect(
          `?notice=${encodeURIComponent(`Connection created and validated as ${probe.botUsername} on ${row.instance_base_url}.${caveats.length ? ` ${caveats.join("; ")}.` : ""}`)}`,
        );
      }
      return redirect(
        `?error=${encodeURIComponent(`Connection created, but validation failed: ${probe.error} The token or URL can be corrected after deleting and re-adding the connection.`)}`,
      );
    } catch (error) {
      const message =
        error instanceof InstanceUrlError
          ? `instance URL rejected: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      console.warn(`connections: create failed: ${message.replace(/[\x00-\x1f]/g, " ")}`);
      return redirect(`?error=${encodeURIComponent(message)}`);
    }
  });

  app.post("/connections/:id/probe", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.forgeConnections) return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    const id = c.req.param("id");
    const row = ctx.forgeConnections.get(id);
    const probe = await probeConnection(ctx.forgeConnections, id, { timeoutMs: 10_000 });
    if (probe.ok) {
      return c.redirect(`/connections?notice=${encodeURIComponent(`Probe ok: ${probe.botUsername}${probe.version ? ` on ${row?.provider === "forgejo" ? "Forgejo" : "GitLab"} ${probe.version}` : ""}`)}`, 303);
    }
    return c.redirect(`/connections?error=${encodeURIComponent(`Probe failed: ${probe.error}`)}`, 303);
  });

  app.post("/connections/:id/toggle", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.forgeConnections) return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    const id = c.req.param("id");
    const row = ctx.forgeConnections.get(id);
    if (!row) return c.text("Not found", 404);
    ctx.forgeConnections.update(id, { enabled: row.enabled !== 1 });
    return c.redirect("/connections", 303);
  });

  app.post("/connections/:id/delete", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.forgeConnections) return c.text("Forge connections require MAOMAO_FORGE_KEY", 503);
    if (!ctx.forgeConnections.delete(c.req.param("id"))) {
      return c.text("Not found", 404);
    }
    return c.redirect("/connections", 303);
  });

  // ---- Provider API keys (/config/providers) — written to OpenCode's auth.json ----
  const providerCreds = () => ctx.providerCredentials ?? new ProviderCredentialStore(opencodeAuthPath(ctx.env ?? process.env), ctx.env ?? process.env);
  const providerSecrets = () => [
    ...githubSecrets(ctx.config),
    ...opencodeEnvSecrets(ctx.env ?? process.env),
    ...providerAuthSecrets(ctx.env ?? process.env),
    ...providerCreds().storedSecrets(),
  ];
  const renderProviders = (
    c: Context<AppEnv>,
    extra: { notice?: string; error?: string; status?: number } = {},
  ) =>
    c.html(
      renderProvidersPage({
        providers: providerCreds().list(),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        canWrite: gateOn,
        modelCatalog: mergedModelCatalog(),
        modelsFetchedAt: ctx.modelDiscovery?.snapshot().fetchedAt,
        modelsError: ctx.modelDiscovery?.snapshot().error,
        options: { ...pageOpts, identity: c.get("identity"), notice: extra.notice, error: extra.error },
      }),
      (extra.status ?? 200) as 200 | 400 | 403 | 429 | 503,
    );

  app.get("/config/providers", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return renderProviders(c, { notice: c.req.query("notice") ?? undefined, error: c.req.query("error") ?? undefined });
  });

  app.post("/config/providers/:id", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const body = await c.req.parseBody();
    const key = typeof body.key === "string" ? body.key : "";
    const result = providerCreds().set(c.req.param("id"), key);
    if (!result.ok) return renderProviders(c, { error: result.error, status: 400 });
    // Re-run discovery so the new key's models (and Test key) work immediately.
    await ctx.modelDiscovery?.refresh();
    return c.redirect("/config/providers?notice=" + encodeURIComponent(`Key for ${c.req.param("id")} saved to auth.json.`), 303);
  });

  app.post("/config/providers/:id/delete", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const result = providerCreds().delete(c.req.param("id"));
    if (!result.ok) return renderProviders(c, { error: result.error, status: 400 });
    const note = result.removed
      ? `Stored key for ${c.req.param("id")} removed.`
      : `No stored key for ${c.req.param("id")}.`;
    await ctx.modelDiscovery?.refresh();
    return c.redirect("/config/providers?notice=" + encodeURIComponent(note), 303);
  });

  // Spawns a real `opencode run` against one discovered/catalogued model of
  // the provider — the same runner reviews use — so a saved key is proven
  // against the actual spawn path, not just the auth.json write.
  app.post("/config/providers/:id/test", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.opencode) {
      return renderProviders(c, { error: "Provider test is unavailable on this process (no OpenCode runner).", status: 503 });
    }
    // A test spawns a real (billable) opencode run: serialize them and cap the
    // rate — this is operator verification, not a hot path. Single-operator
    // app: one global bucket, so a spoofed X-Forwarded-For gains nothing.
    if (!providerTestLimiter.wouldAllow("provider-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS)) {
      return renderProviders(c, { error: "Too many provider tests — wait a few minutes before trying again.", status: 429 });
    }
    if (providerTestInFlight) {
      return renderProviders(c, { error: "A provider test is already running — try again when it finishes.", status: 429 });
    }
    const id = c.req.param("id");
    providerTestInFlight = true;
    try {
      const model =
        ctx.modelDiscovery?.snapshot().models.find((m) => m.split("/")[0] === id) ??
        ctx.config.modelCatalog.find((m) => m.split("/")[0] === id);
      if (!model) {
        return renderProviders(c, {
          error: `No model known for ${id} yet — run "Refresh model list" on the profile editor or add one to MODEL_CATALOG first.`,
          status: 400,
        });
      }
      // Mirror the button's own invariant: only spawn when a key exists — a
      // stale tab or hand-crafted POST shouldn't burn a billable run.
      const status = providerCreds().list().find((p) => p.id === id);
      if (!status || status.source === "none") {
        return renderProviders(c, {
          error: `No key configured for ${id} — save one or set its environment variable first.`,
          status: 400,
        });
      }
      // The button submits the key field's current value, but the run verifies
      // the stored/env key — refuse rather than silently verify the wrong key.
      const body = await c.req.parseBody();
      if (typeof body.key === "string" && body.key.trim()) {
        return renderProviders(c, {
          error: "Save or clear the pasted key first — 'Test key' verifies the stored/env key, not the one in the field.",
          status: 400,
        });
      }
      providerTestLimiter.record("provider-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS);
      const secrets = providerSecrets();
      const workspace = await mkdtemp(join(tmpdir(), "maomao-provider-test-"));
      try {
        const result = await ctx.opencode.run({
          cwd: workspace,
          model,
          prompt: PROVIDER_PROBE_PROMPT,
          timeoutMs: 60_000,
          extraArgs: ctx.config.opencode.extraArgs,
          title: `maomao-provider-test-${id}`,
          signal: c.req.raw.signal,
        });
        if (result.exitCode !== 0) {
          const detail = truncate(
            redactSecrets(result.stderr.trim() || result.stdout.trim(), secrets) || "no output",
            300,
          );
          return renderProviders(c, {
            error: `${model} exited ${result.exitCode}: ${detail}`,
            status: 400,
          });
        }
        // Any non-empty reply means the key authenticated and the model
        // responded — even a refusal proves the spawn path works.
        if (!(result.text || "").trim()) {
          return renderProviders(c, {
            error: `${model} exited 0 but produced no reply — nothing confirms the key actually reached the model.`,
            status: 400,
          });
        }
        return c.redirect(
          "/config/providers?notice=" + encodeURIComponent(`${id} key verified — ${model} answered a real opencode run.`),
          303,
        );
      } finally {
        await rm(workspace, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error), providerSecrets());
      return renderProviders(c, {
        error: `${id} test failed: ${message}`,
        status: 400,
      });
    } finally {
      providerTestInFlight = false;
    }
  });

  // ---- OpenObserve telemetry (/config/telemetry) — per-channel endpoint + credentials ----
  // Stored settings are write-only like provider keys (fingerprint display);
  // env wins per field. Probes POST one usage-metadata-only payload to the
  // endpoint — real round-trip proof, not just a config save.
  const telemetrySettings = () =>
    ctx.telemetrySettings ?? new TelemetrySettingsStore(telemetryConfigPath(ctx.env ?? process.env));
  const telemetryEnv = () => ctx.env ?? process.env;
  const telemetryChannelParam = (c: Context<AppEnv>): TelemetryChannel | null => {
    const param = c.req.param("channel");
    return TELEMETRY_CHANNELS.some((ch) => ch.id === param) ? (param as TelemetryChannel) : null;
  };
  const telemetryField = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const renderTelemetry = (
    c: Context<AppEnv>,
    extra: { notice?: string; error?: string; status?: number; probeResults?: TelemetryProbeRow[] } = {},
  ) =>
    c.html(
      renderTelemetryPage({
        channels: telemetrySettings().status(telemetryEnv()),
        shared: telemetrySettings().sharedStatus(telemetryEnv()),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        canWrite: gateOn,
        probeResults: extra.probeResults,
        options: { ...pageOpts, identity: c.get("identity"), notice: extra.notice, error: extra.error },
      }),
      (extra.status ?? 200) as 200 | 400 | 429 | 503,
    );

  const runTelemetryProbe = async (
    c: Context<AppEnv>,
    channel: TelemetryChannel,
    config: TelemetryChannelConfig,
    label: string,
  ): Promise<Response> => {
    // One request/response POST to an external endpoint — serialize probes
    // and cap the rate like provider tests (operator verification, not a hot
    // path; a single global bucket suffices for a single-operator app).
    if (!providerTestLimiter.wouldAllow("telemetry-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS)) {
      return renderTelemetry(c, { error: "Too many connection tests — wait a few minutes before trying again.", status: 429 });
    }
    if (telemetryTestInFlight) {
      return renderTelemetry(c, { error: "A connection test is already running — try again when it finishes.", status: 429 });
    }
    telemetryTestInFlight = true;
    try {
      const result = await probeTelemetryChannel(channel, config, telemetryEnv(), ctx.telemetryFetch ?? fetch);
      providerTestLimiter.record("telemetry-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS);
      if (result.ok) {
        const cleartext =
          config.url?.startsWith("http://") && (config.token || config.user)
            ? " Warning: http endpoint — credentials were sent in cleartext."
            : "";
        return renderTelemetry(c, { notice: `${label}: probe accepted — HTTP ${result.status}.${cleartext}` });
      }
      return renderTelemetry(c, { error: `${label}: ${result.detail}`, status: 400 });
    } finally {
      telemetryTestInFlight = false;
    }
  };

  /** One probe → one compact result row for the Test all summary. */
  const probeRow = async (channel: TelemetryChannel): Promise<TelemetryProbeRow> => {
    const env = telemetryEnv();
    const settings = telemetrySettings();
    const url = resolveChannelUrl(channel, env, settings.get(channel), settings.shared());
    const masked = url ? maskUrlCredentials(url) : undefined;
    if (!url) return { channel, ok: false, detail: "not configured — set the shared connection or an override" };
    const result = await probeTelemetryChannel(
      channel,
      { url, ...resolveChannelAuth(channel, env, settings.get(channel), settings.shared()) },
      env,
      ctx.telemetryFetch ?? fetch,
    );
    if (result.ok) return { channel, ok: true, detail: `Connected — HTTP ${result.status}`, url: masked };
    return { channel, ok: false, detail: result.detail, url: masked };
  };

  const renderTrustedChecks = (
    c: Context<AppEnv>,
    extra: { notice?: string; error?: string; status?: number } = {},
  ) => {
    if (!ctx.trustedCheckSettings) return c.text("Trusted-check settings are unavailable on this process", 503);
    return c.html(
      renderTrustedChecksPage({
        status: ctx.trustedCheckSettings.status(),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        canWrite: gateOn,
        options: { ...pageOpts, identity: c.get("identity"), notice: extra.notice, error: extra.error },
      }),
      (extra.status ?? 200) as 200 | 400 | 503,
    );
  };

  const renderAppearance = (
    c: Context<AppEnv>,
    extra: { notice?: string; error?: string; status?: number } = {},
  ) => {
    if (!ctx.uiSettings) return c.text("Appearance settings are unavailable on this process", 503);
    const env = ctx.env ?? process.env;
    const stored = ctx.uiSettings.stored();
    return c.html(
      renderAppearancePage({
        effective: resolveInstanceBranding(env, stored),
        stored,
        hasStored: ctx.uiSettings.hasStored(),
        env,
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        canWrite: gateOn,
        options: { ...pageOpts, identity: c.get("identity"), notice: extra.notice, error: extra.error },
      }),
      (extra.status ?? 200) as 200 | 400 | 503,
    );
  };

  app.get("/config/appearance", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return renderAppearance(c, { notice: c.req.query("notice") ?? undefined });
  });

  app.post("/config/appearance", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.uiSettings) return c.text("Appearance settings are unavailable on this process", 503);
    const body = await c.req.parseBody();
    const text = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : undefined);
    const result = ctx.uiSettings.save({
      themePack: text("themePack") as UiThemePack | undefined,
      copyFlavor: text("copyFlavor") as UiFlavor | undefined,
      name: text("name"),
      tagline: text("tagline"),
      description: text("description"),
    });
    if (!result.ok) return renderAppearance(c, { error: result.error, status: 400 });
    applyInstanceBranding(ctx.env ?? process.env);
    return c.redirect(`/config/appearance?notice=${encodeURIComponent("Appearance saved. New pages use the updated instance branding immediately.")}`, 303);
  });

  app.post("/config/appearance/delete", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.uiSettings) return c.text("Appearance settings are unavailable on this process", 503);
    const result = ctx.uiSettings.clear();
    applyInstanceBranding(ctx.env ?? process.env);
    const note = result.removed ? "Stored appearance settings cleared." : "No stored appearance settings.";
    return c.redirect(`/config/appearance?notice=${encodeURIComponent(note)}`, 303);
  });

  app.get("/config/trusted-checks", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return renderTrustedChecks(c, { notice: c.req.query("notice") ?? undefined, error: c.req.query("error") ?? undefined });
  });

  app.post("/config/trusted-checks", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.trustedCheckSettings) return c.text("Trusted-check settings are unavailable on this process", 503);
    const body = await c.req.parseBody();
    const text = (name: string) => (typeof body[name] === "string" ? (body[name] as string).trim() : "");
    const enabledChecks = [
      ...(body.secrets === "1" ? ["secrets" as const] : []),
      ...(body.security === "1" ? ["security" as const] : []),
    ];
    const result = ctx.trustedCheckSettings.save({
      repoUrl: text("repoUrl"),
      localPath: text("localPath"),
      revision: text("revision"),
      enabledChecks,
    });
    if (!result.ok) return renderTrustedChecks(c, { error: result.error, status: 400 });
    return c.redirect(`/config/trusted-checks?notice=${encodeURIComponent("Trusted-check settings saved. They apply to subsequent scans.")}`, 303);
  });

  app.post("/config/trusted-checks/delete", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.trustedCheckSettings) return c.text("Trusted-check settings are unavailable on this process", 503);
    const result = ctx.trustedCheckSettings.clear();
    const note = result.removed ? "Stored trusted-check settings cleared." : "No stored trusted-check settings.";
    return c.redirect(`/config/trusted-checks?notice=${encodeURIComponent(note)}`, 303);
  });

  const renderMergeModes = (
    c: Context<AppEnv>,
    extra: { notice?: string; error?: string; status?: number } = {},
  ) => {
    if (!ctx.mergeModeSettings) return c.text("Merge-mode settings are unavailable on this process", 503);
    return c.html(
      renderMergeModesPage({
        rules: ctx.mergeModeSettings.list(),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
        canWrite: gateOn,
        options: { ...pageOpts, identity: c.get("identity"), notice: extra.notice, error: extra.error },
      }),
      (extra.status ?? 200) as 200 | 400 | 503,
    );
  };

  app.get("/config/merge-modes", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return renderMergeModes(c, { notice: c.req.query("notice") ?? undefined, error: c.req.query("error") ?? undefined });
  });

  app.post("/config/merge-modes", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.mergeModeSettings) return c.text("Merge-mode settings are unavailable on this process", 503);
    const body = await c.req.parseBody();
    const text = (name: string) => (typeof body[name] === "string" ? (body[name] as string).trim() : "");
    const result = ctx.mergeModeSettings.save({
      provider: text("provider"),
      providerInstance: text("providerInstance"),
      repoFullName: text("repoFullName"),
      mergeMode: text("mergeMode"),
      actor: actionActor(c),
    });
    if (!result.ok) return renderMergeModes(c, { error: result.error, status: 400 });
    return c.redirect(`/config/merge-modes?notice=${encodeURIComponent("Merge mode saved. Native actions still require the forge integration that implements them.")}`, 303);
  });

  app.post("/config/merge-modes/delete", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!ctx.mergeModeSettings) return c.text("Merge-mode settings are unavailable on this process", 503);
    const body = await c.req.parseBody();
    const id = Number(typeof body.id === "string" ? body.id : 0);
    const result = Number.isInteger(id) && id > 0 ? ctx.mergeModeSettings.clear(id, actionActor(c) ?? "operator") : { removed: false };
    const note = result.removed ? "Merge-mode rule deleted." : "Merge-mode rule not found.";
    return c.redirect(`/config/merge-modes?notice=${encodeURIComponent(note)}`, 303);
  });

  app.get("/config/telemetry", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return renderTelemetry(c, { notice: c.req.query("notice") ?? undefined, error: c.req.query("error") ?? undefined });
  });

  // Registered before /config/telemetry/:channel so "test" isn't read as a channel id.
  app.post("/config/telemetry/test", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const body = await c.req.parseBody();
    const channel = typeof body.channel === "string" && TELEMETRY_CHANNELS.some((ch) => ch.id === body.channel)
      ? (body.channel as TelemetryChannel)
      : null;
    if (!channel) return renderTelemetry(c, { error: "Unknown telemetry channel.", status: 400 });
    const url = telemetryField(body.url);
    if (!url) return renderTelemetry(c, { error: "Endpoint URL is required for an ad-hoc test.", status: 400 });
    return runTelemetryProbe(c, channel, {
      url,
      email: telemetryField(body.email),
      token: telemetryField(body.token),
      user: telemetryField(body.user),
      password: telemetryField(body.password),
    }, `ad-hoc ${channel}`);
  });

  // Auth is one slot with two methods: ingestion (email + token, sent as
  // Basic email:token) and legacy basic (user + password). Typing any field
  // of a method replaces that method — merging with its stored half so e.g.
  // a new email keeps the stored token — and drops the other method;
  // all-blank keeps the whole stored credential.
  const savedAuth = (
    stored: { email?: string; token?: string; user?: string; password?: string },
    typed: { email?: string; token?: string; user?: string; password?: string },
  ): { email?: string; token?: string; user?: string; password?: string } => {
    const ingestionTyped = typed.email !== undefined || typed.token !== undefined;
    const basicTyped = typed.user !== undefined || typed.password !== undefined;
    if (ingestionTyped) return { email: typed.email ?? stored.email, token: typed.token ?? stored.token };
    if (basicTyped) return { user: typed.user ?? stored.user, password: typed.password ?? stored.password };
    return { email: stored.email, token: stored.token, user: stored.user, password: stored.password };
  };

  // Human-facing warnings for a saved credential: an incomplete ingestion
  // pair cannot authenticate, and typing both methods is ambiguous.
  const authWarnings = (
    typed: { email?: string; token?: string; user?: string; password?: string },
    saved: { email?: string; token?: string },
  ): string[] => {
    const warnings: string[] = [];
    if (typed.email !== undefined || typed.token !== undefined) {
      if (typed.user !== undefined || typed.password !== undefined) {
        warnings.push("both an ingestion token and user/password were provided — the ingestion token will be used");
      }
      if (saved.token && !saved.email) {
        warnings.push("the ingestion token has no OpenObserve email — add the email or the credential cannot authenticate");
      } else if (saved.email && !saved.token) {
        warnings.push("an OpenObserve email without an ingestion token has no effect — add the token");
      }
    }
    return warnings;
  };

  // Shared connection (base URL + logs stream + credentials the three
  // channels inherit). Registered before /config/telemetry/:channel so
  // "shared" isn't read as a channel id.
  // Probes all three channels against their effective config and renders a
  // compact per-channel summary on the page. Registered before
  // /config/telemetry/:channel so "test-all" isn't read as a channel id.
  app.post("/config/telemetry/test-all", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    if (!providerTestLimiter.wouldAllow("telemetry-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS)) {
      return renderTelemetry(c, { error: "Too many connection tests — wait a few minutes before trying again.", status: 429 });
    }
    if (telemetryTestInFlight) {
      return renderTelemetry(c, { error: "A connection test is already running — try again when it finishes.", status: 429 });
    }
    telemetryTestInFlight = true;
    try {
      const results: TelemetryProbeRow[] = [];
      for (const meta of TELEMETRY_CHANNELS) results.push(await probeRow(meta.id));
      providerTestLimiter.record("telemetry-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS);
      const failed = results.filter((r) => !r.ok).length;
      return renderTelemetry(c, {
        probeResults: results,
        ...(failed
          ? { error: `${failed} of ${results.length} channel probes failed.`, status: 400 }
          : { notice: "All three channels connected." }),
      });
    } finally {
      telemetryTestInFlight = false;
    }
  });

  app.post("/config/telemetry/shared", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const body = await c.req.parseBody();
    const stored = telemetrySettings().shared() ?? {};
    const newAuth = {
      email: telemetryField(body.email),
      token: telemetryField(body.token),
      user: telemetryField(body.user),
      password: telemetryField(body.password),
    };
    const auth = savedAuth(stored, newAuth);
    const result = telemetrySettings().setShared({
      baseUrl: telemetryField(body.baseUrl) ?? stored.baseUrl,
      stream: telemetryField(body.stream) ?? stored.stream,
      ...auth,
    });
    if (!result.ok) return renderTelemetry(c, { error: result.error, status: 400 });
    const warnings = authWarnings(newAuth, auth);
    const note = `Shared connection saved.${warnings.length ? ` ${warnings.join("; ")}.` : ""}`;
    return c.redirect("/config/telemetry?notice=" + encodeURIComponent(note), 303);
  });

  // Removes only the stored credentials, keeping base URL and stream.
  app.post("/config/telemetry/shared/delete-auth", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const stored = telemetrySettings().shared() ?? {};
    const result = telemetrySettings().setShared({
      baseUrl: stored.baseUrl,
      stream: stored.stream,
    });
    if (!result.ok) return renderTelemetry(c, { error: result.error, status: 400 });
    return c.redirect("/config/telemetry?notice=" + encodeURIComponent("Stored credential cleared — base URL and stream kept."), 303);
  });

  app.post("/config/telemetry/shared/delete", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const result = telemetrySettings().clearShared();
    if (!result.ok) return renderTelemetry(c, { error: result.error, status: 400 });
    const note = result.removed ? "Stored shared connection cleared." : "No stored shared connection.";
    return c.redirect("/config/telemetry?notice=" + encodeURIComponent(note), 303);
  });

  app.post("/config/telemetry/:channel", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const channel = telemetryChannelParam(c);
    if (!channel) return renderTelemetry(c, { error: "Unknown telemetry channel.", status: 400 });
    const body = await c.req.parseBody();
    const stored = telemetrySettings().get(channel) ?? {};
    const newAuth = {
      email: telemetryField(body[`${channel}-email`]),
      token: telemetryField(body[`${channel}-token`]),
      user: telemetryField(body[`${channel}-user`]),
      password: telemetryField(body[`${channel}-password`]),
    };
    const auth = savedAuth(stored, newAuth);
    const result = telemetrySettings().set(channel, {
      url: telemetryField(body[`url-${channel}`]) ?? stored.url,
      ...auth,
    });
    if (!result.ok) return renderTelemetry(c, { error: result.error, status: 400 });
    const warnings = authWarnings(newAuth, auth);
    const note = `${channel} override saved.${warnings.length ? ` ${warnings.join("; ")}.` : ""}`;
    return c.redirect("/config/telemetry?notice=" + encodeURIComponent(note), 303);
  });

  app.post("/config/telemetry/:channel/test", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const channel = telemetryChannelParam(c);
    if (!channel) return renderTelemetry(c, { error: "Unknown telemetry channel.", status: 400 });
    // Verify the *effective* config (env wins over stored, shared fills
    // the gaps) — same invariant as provider tests: never silently verify
    // different credentials than the ones in force.
    const stored = telemetrySettings().get(channel);
    const shared = telemetrySettings().shared();
    const env = telemetryEnv();
    const url = resolveChannelUrl(channel, env, stored, shared);
    if (!url) return renderTelemetry(c, { error: `No ${channel} endpoint configured — set the env var, the shared connection, or a URL first.`, status: 400 });
    return runTelemetryProbe(c, channel, { url, ...resolveChannelAuth(channel, env, stored, shared) }, channel);
  });

  app.post("/config/telemetry/:channel/delete", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const channel = telemetryChannelParam(c);
    if (!channel) return renderTelemetry(c, { error: "Unknown telemetry channel.", status: 400 });
    const result = telemetrySettings().clear(channel);
    if (!result.ok) return renderTelemetry(c, { error: result.error, status: 400 });
    const note = result.removed ? `Stored ${channel} settings cleared.` : `No stored ${channel} settings.`;
    return c.redirect("/config/telemetry?notice=" + encodeURIComponent(note), 303);
  });

  /**
   * Profile editor "Test models" (issue #145): probes every non-empty model
   * field on the posted form — same opencode-run probe as Providers → Test
   * key — sequentially and deduped by provider/model, under the same
   * billable-run limiter + in-flight guard. Renders the result on the editor
   * without persisting anything; secrets stay server-side (stderr is
   * redacted before display).
   */
  const runProfileModelTest = async (
    c: Context<AppEnv>,
    body: Record<string, unknown>,
    renderPage: (opts: { values: ProfileFormValues; notice?: string; error?: string; status: 200 | 400 | 429 | 503 }) => Response,
  ): Promise<Response> => {
    const values = decodeProfileForm(body);
    if (!ctx.opencode) {
      return renderPage({ values, error: "Model test is unavailable on this process (no OpenCode runner).", status: 503 });
    }
    if (!providerTestLimiter.wouldAllow("provider-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS)) {
      return renderPage({ values, error: "Too many model tests — wait a few minutes before trying again.", status: 429 });
    }
    if (providerTestInFlight) {
      return renderPage({ values, error: "A model test is already running — try again when it finishes.", status: 429 });
    }
    const models = [
      ...new Set(
        [values.routerModel, values.verifierModel, values.guidedModel, ...values.reviewers.map((row) => row.model)]
          .map((model) => model.trim())
          .filter((model) => model !== ""),
      ),
    ];
    if (models.length === 0) {
      return renderPage({ values, notice: "Nothing to test — every model field is empty (inherits the default model).", status: 200 });
    }
    providerTestLimiter.record("provider-test", PROVIDER_TEST_LIMIT, PROVIDER_TEST_WINDOW_MS);
    providerTestInFlight = true;
    const secrets = providerSecrets();
    try {
      const workspace = await mkdtemp(join(tmpdir(), "maomao-profile-test-"));
      try {
        const failures: string[] = [];
        for (const model of models) {
          try {
            const result = await ctx.opencode.run({
              cwd: workspace,
              model,
              prompt: PROVIDER_PROBE_PROMPT,
              timeoutMs: 60_000,
              extraArgs: ctx.config.opencode.extraArgs,
              title: "maomao-profile-test",
              signal: c.req.raw.signal,
            });
            if (result.exitCode !== 0) {
              const detail = truncate(redactSecrets(result.stderr.trim() || result.stdout.trim(), secrets) || "no output", 200);
              failures.push(`${model} exited ${result.exitCode} (${detail})`);
            } else if (!(result.text || "").trim()) {
              failures.push(`${model} produced no reply`);
            }
          } catch (error) {
            const detail = truncate(redactSecrets(error instanceof Error ? error.message : String(error), secrets), 200);
            failures.push(`${model} failed (${detail})`);
          }
        }
        if (failures.length === 0) {
          return renderPage({
            values,
            notice: `${models.length === 1 ? "1 model" : `${models.length} models`} reachable — ${models.join(", ")} answered a real opencode run.`,
            status: 200,
          });
        }
        return renderPage({
          values,
          error: `${failures.length}/${models.length} ${models.length === 1 ? "model" : "models"} unreachable — ${failures.join("; ")}`,
          status: 400,
        });
      } finally {
        await rm(workspace, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      const message = truncate(redactSecrets(error instanceof Error ? error.message : String(error), secrets), 200);
      return renderPage({ values, error: `Model test failed: ${message}`, status: 400 });
    } finally {
      providerTestInFlight = false;
    }
  };

  // Re-runs `opencode models` so the profile editor's datalist picks up newly
  // configured providers (a stored key in auth.json only appears in the list
  // after a refresh).
  app.post("/config/models/refresh", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const snap = await ctx.modelDiscovery?.refresh();
    const key = snap?.error ? "models-refresh-failed" : "models-refreshed";
    // The providers page's refresh button lands back there, not on the editor.
    const base = c.req.query("next") === "providers" ? "/config/providers" : "/config/profiles/new";
    return c.redirect(base + "?notice=" + key, 303);
  });

  app.get("/config/guided-inbox", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(renderGuidedInboxSettingsPage({
      options: { ...pageOpts, identity: c.get("identity"), notice: c.req.query("notice"), error: c.req.query("error") },
      csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
      canWrite: gateOn,
      stats: ctx.store.guidedInboxCacheStats(),
    }));
  });

  app.post("/config/guided-inbox/sync", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const result = await refreshGuidedInbox({ config: ctx.config, store: ctx.store, github: ctx.github });
    if (result.errors.length > 0) {
      console.warn(`guided inbox settings backfill partial: ${result.errors.join("; ")}`);
      const pullLabel = result.pulls === 1 ? "pull request" : "pull requests";
      const repoLabel = result.repos === 1 ? "repository" : "repositories";
      return c.redirect(`/config/guided-inbox?error=${encodeURIComponent(`Backfill was partial: ${result.pulls} open ${pullLabel} across ${result.repos} ${repoLabel} were reconciled, but ${result.errors.length} error${result.errors.length === 1 ? "" : "s"} occurred. Cached rows remain authoritative until the next successful sync.`)}`, 303);
    }
    const pullLabel = result.pulls === 1 ? "pull request" : "pull requests";
    const repoLabel = result.repos === 1 ? "repository" : "repositories";
    return c.redirect(`/config/guided-inbox?notice=${encodeURIComponent(`Backfilled ${result.pulls} open ${pullLabel} across ${result.repos} ${repoLabel}.`)}`, 303);
  });

  app.get("/config", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(
      renderConfigPage({
        identity: c.get("identity"),
        branding: ctx.config.branding,
        revisions: [],
        audit: [],
        canWrite: gateOn,
        effectiveConfig: effectiveConfigEntries(
          ctx.config,
          ctx.env ?? process.env,
          ctx.store.configs.getActiveRevision("default") ?? null,
          telemetrySettings(),
          ctx.uiSettings?.stored() ?? {},
        ),
      }),
    );
  });

  const profileNotices: Record<string, string> = {
    "draft-created": "Draft created.",
    "draft-saved": "Draft saved.",
    activated: "Revision activated.",
    "rolled-back": "Revision rolled back.",
    deactivated: "Revision deactivated.",
    "draft-discarded": "Draft discarded.",
    "revision-deleted": "Revision deleted.",
    "route-added": "Repo route added.",
    "route-removed": "Repo route removed.",
    imported: "Configuration imported as drafts.",
    "models-refreshed": "Model list refreshed from opencode models.",
    "models-refresh-failed": "Model list refresh failed — see the note in the profile editor for details.",
  };

  app.get("/config/profiles", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(renderProfilesPage(profilesPageData(c, { notice: profileNotices[c.req.query("notice") ?? ""] })));
  });

  app.get("/config/profiles/new", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(renderNewProfilePage(profilesPageData(c, { notice: profileNotices[c.req.query("notice") ?? ""] })));
  });

  app.get("/config/profiles/drafts/:id/edit", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const revision = ctx.store.configs.getRevision(Number(c.req.param("id")));
    if (!revision || revision.status !== "draft") {
      return renderProfilesWithError(c, "Draft not found.", 404);
    }
    return c.html(
      renderDraftEditPage({
        branding: ctx.config.branding,
        revision,
        identity: c.get("identity"),
        canWrite: gateOn,
        csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
        notice: c.req.query("notice") ?? undefined,
        profileEditor: profileEditorBase(),
      }),
    );
  });

  app.get("/config/audit", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(
      renderConfigAuditPage({
        branding: ctx.config.branding,
        identity: c.get("identity"),
        revisions: [],
        audit: ctx.store.configs.listAudit(100),
        canWrite: gateOn,
      }),
    );
  });

  app.get("/config/deliveries", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const pageSize = 50;
    // Cursor is "<created_at>|<delivery_id>" — value columns, stable across
    // VACUUM (unlike rowid). created_at ISO stamps never contain "|".
    const beforeRaw = c.req.query("before");
    const sep = beforeRaw?.indexOf("|") ?? -1;
    const before =
      beforeRaw && sep > 0 ? { createdAt: beforeRaw.slice(0, sep), deliveryId: beforeRaw.slice(sep + 1) } : undefined;
    const deliveries = ctx.store.listWebhookDeliveries({ limit: pageSize, before });
    const oldest = deliveries[deliveries.length - 1];
    return c.html(
      renderConfigDeliveriesPage({
        branding: ctx.config.branding,
        identity: c.get("identity"),
        revisions: [],
        audit: [],
        deliveries,
        deliveriesBefore:
          deliveries.length === pageSize && oldest ? `${oldest.created_at}|${oldest.delivery_id}` : null,
        canWrite: gateOn,
      }),
    );
  });

  /**
   * Structured-editor form handling: applies add/remove/reorder actions by
   * re-rendering the form with mutated values (no persistence), or decodes
   * and validates on save. Raw-JSON submissions (no `editor` field) keep the
   * old path so scripts and export/import round-trips are unaffected.
   */
  type ProfileFormOutcome =
    | { kind: "render"; response: Response }
    | { kind: "save"; definition: unknown; note?: string };

  /**
   * Structural actions and validation failures re-render the page the form
   * lives on — via the caller's `renderForm` callback (the profiles page for
   * creates, the draft-edit page for updates) — with the in-progress form
   * state applied, never a bare fragment, and never a persistence side
   * effect: noop actions (boundary/malformed clicks) also land there
   * untouched.
   */
  const handleProfileForm = (
    body: Record<string, unknown>,
    renderForm: (
      form: { values: ProfileFormValues; errors: ProfileFieldErrors },
      status: 200 | 400,
    ) => Response,
  ): ProfileFormOutcome => {
    let values = decodeProfileForm(body);
    let definition: unknown;
    const action = decodeProfileAction(body);
    const errors: ProfileFieldErrors = {};
    const isStructural = action.kind !== "save";
    if (action.kind === "noop") {
      errors.form = "That row action does not apply — nothing changed.";
    } else if (action.kind !== "save") {
      values = applyProfileAction(values, action, allRoleOptions().map((role) => role.id));
    } else {
      const built = profileFormToDefinition(values, ctx.store.configs.listCustomRoles().map((role) => role.slug));
      if (!built.ok) {
        for (const [key, message] of Object.entries(built.errors)) {
          if (key !== "form" && !errors[key]) errors[key] = message;
        }
        if (!errors.form) errors.form = built.errors.form;
      } else {
        definition = built.definition;
        // Semantic checks the schema cannot express: duplicates flag the later
        // row, and an empty reviewer list must be an explicit choice.
        const seen = new Map<string, number>();
        values.reviewers.forEach((row, index) => {
          if (!row.role) return;
          const first = seen.get(row.role);
          if (first != null && !errors[`reviewer_role_${index}`]) {
            errors[`reviewer_role_${index}`] = `role already used in reviewer ${first + 1}`;
          } else {
            seen.set(row.role, index);
          }
        });
      }
    }
    // Structural actions and failures re-render the caller's page; a noop
    // click is a harmless no-op (200 with a status note), validation
    // failures 400.
    if (isStructural || Object.keys(errors).length > 0) {
      return { kind: "render", response: renderForm({ values, errors }, isStructural ? 200 : 400) };
    }
    return { kind: "save", definition, note: values.note };
  };

  app.post("/config/drafts", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const bodyPreview = await c.req.parseBody();
    if (bodyPreview.editor === "structured") {
      if (decodeProfileAction(bodyPreview).kind === "test") {
        return runProfileModelTest(c, bodyPreview, (opts) =>
          c.html(
            renderNewProfilePage(
              profilesPageData(c, { notice: opts.notice, error: opts.error, form: { values: opts.values } }),
            ),
            opts.status,
          ),
        );
      }
      const outcome = handleProfileForm(bodyPreview, (form, status) =>
        c.html(
          renderNewProfilePage(profilesPageData(c, { error: form.errors.form, form })),
          status,
        ),
      );
      if (outcome.kind === "render") return outcome.response;
      const result = ctx.store.configs.createDraft({
        definition: outcome.definition,
        note: outcome.note,
        createdBy: actor.login,
      });
      if ("error" in result) {
        const values = decodeProfileForm(bodyPreview);
        return c.html(
          renderNewProfilePage(
            profilesPageData(c, {
              error: result.issues.join("; "),
              form: { values, errors: { form: result.issues.join("; ") } },
            }),
          ),
          400,
        );
      }
      return c.redirect("/config/profiles?notice=draft-created", 302);
    }
    const parsed = parseDefinition(typeof bodyPreview.definition === "string" ? bodyPreview.definition : undefined);
    if (!parsed.ok) return renderProfilesWithError(c, parsed.error, 400);
    const result = ctx.store.configs.createDraft({
      definition: parsed.definition,
      createdBy: actor.login,
    });
    if ("error" in result) return renderProfilesWithError(c, result.issues.join("; "), 400);
    return c.redirect("/config/profiles?notice=draft-created", 302);
  });

  app.post("/config/drafts/:id", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const bodyPreview = await c.req.parseBody();
    const revisionId = Number(c.req.param("id"));
    const rawEditSeq = Number(bodyPreview.expected_edit_seq ?? -1);
    if (bodyPreview.editor === "structured") {
      const existing = ctx.store.configs.getRevision(revisionId);
      if (!existing || existing.status !== "draft") {
        return renderProfilesWithError(c, "Draft not found.", 404);
      }
      // A malformed hidden field (NaN binds as NULL in SQLite and never
      // matches) is treated as the sequence the form was rendered with,
      // rather than a misleading concurrency conflict.
      const editSeq = Number.isFinite(rawEditSeq) ? rawEditSeq : existing.editSeq;
      const renderEditPage = (
        form: { values: ProfileFormValues; errors: ProfileFieldErrors },
        status: 200 | 400,
      ) =>
        c.html(
          renderDraftEditPage({
            branding: ctx.config.branding,
            revision: existing,
            identity: c.get("identity"),
            canWrite: gateOn,
            csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
            error: form.errors.form,
            profileEditor: profileEditorBase(),
            form,
          }),
          status,
        );
      if (decodeProfileAction(bodyPreview).kind === "test") {
        return runProfileModelTest(c, bodyPreview, (opts) =>
          c.html(
            renderDraftEditPage({
              branding: ctx.config.branding,
              revision: existing,
              identity: c.get("identity"),
              canWrite: gateOn,
              csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
              notice: opts.notice,
              error: opts.error,
              profileEditor: profileEditorBase(),
              form: { values: opts.values },
            }),
            opts.status,
          ),
        );
      }
      const outcome = handleProfileForm(bodyPreview, renderEditPage);
      if (outcome.kind === "render") return outcome.response;
      const result = ctx.store.configs.updateDraft({
        id: revisionId,
        definition: outcome.definition,
        note: outcome.note,
        expectedEditSeq: editSeq,
        updatedBy: actor.login,
      });
      if ("error" in result && result.error === "conflict") {
        return renderProfilesWithError(
          c,
          "Conflict: this draft was saved by someone else. Reload and re-apply your edit.",
          409,
        );
      }
      if ("error" in result) {
        if (result.error !== "invalid") {
          return renderProfilesWithError(c, "Draft not found.", 404);
        }
        const values = decodeProfileForm(bodyPreview);
        return renderEditPage(
          { values, errors: { form: result.issues.join("; ") } },
          400,
        );
      }
      return c.redirect("/config/profiles?notice=draft-saved", 302);
    }
    const parsed = parseDefinition(typeof bodyPreview.definition === "string" ? bodyPreview.definition : undefined);
    if (!parsed.ok) return renderProfilesWithError(c, parsed.error, 400);
    const rawJsonExisting = ctx.store.configs.getRevision(revisionId);
    const rawJsonEditSeq = Number.isFinite(rawEditSeq) ? rawEditSeq : rawJsonExisting?.editSeq ?? -1;
    const result = ctx.store.configs.updateDraft({
      id: revisionId,
      definition: parsed.definition,
      expectedEditSeq: rawJsonEditSeq,
      updatedBy: actor.login,
    });
    if ("error" in result && result.error === "conflict") {
      return renderProfilesWithError(
        c,
        "Conflict: this draft was saved by someone else. Reload and re-apply your edit.",
        409,
      );
    }
    if ("error" in result) return renderProfilesWithError(c, result.error === "invalid" ? result.issues.join("; ") : "Draft not found.", 400);
    return c.redirect("/config/profiles?notice=draft-saved", 302);
  });

  app.post("/config/revisions/:id/activate", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const result = ctx.store.configs.activateRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=activated", 302);
  });

  app.post("/config/revisions/:id/duplicate", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const existing = ctx.store.configs.getRevision(Number(c.req.param("id")));
    if (!existing) return renderProfilesWithError(c, "Revision not found.", 404);
    const used = new Set(ctx.store.configs.listRevisions().map((revision) => revision.name));
    let name = `${existing.name}-copy`;
    for (let i = 2; used.has(name); i += 1) name = `${existing.name}-copy-${i}`;
    const result = ctx.store.configs.createDraft({
      definition: { ...existing.definition, name },
      note: `Duplicated from #${existing.id} (${existing.name}).`,
      createdBy: actor.login,
    });
    if ("error" in result) return renderProfilesWithError(c, result.issues.join("; "), 400);
    return c.redirect(`/config/profiles/drafts/${result.revision.id}/edit`, 303);
  });

  app.post("/config/revisions/:id/rollback", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const result = ctx.store.configs.rollbackRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=rolled-back", 302);
  });

  app.post("/config/revisions/:id/deactivate", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const result = ctx.store.configs.deactivateRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=deactivated", 302);
  });

  app.post("/config/revisions/:id/discard", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const result = ctx.store.configs.discardDraft(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=draft-discarded", 302);
  });

  app.post("/config/revisions/:id/delete", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const result = ctx.store.configs.deleteRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=revision-deleted", 302);
  });

  /**
   * "Edit" on an active/retired revision forks it into a same-named draft —
   * activating that draft supersedes it, keeping the versioned history.
   * Drafts edit in place via the dedicated editor page instead.
   */
  app.post("/config/revisions/:id/edit", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const existing = ctx.store.configs.getRevision(Number(c.req.param("id")));
    if (!existing) return renderProfilesWithError(c, "Revision not found.", 404);
    if (existing.status === "draft") {
      return c.redirect(`/config/profiles/drafts/${existing.id}/edit`, 303);
    }
    const result = ctx.store.configs.createDraft({
      definition: existing.definition,
      note: `Edit of #${existing.id}.`,
      createdBy: actor.login,
    });
    if ("error" in result) return renderProfilesWithError(c, result.issues.join("; "), 400);
    return c.redirect(`/config/profiles/drafts/${result.revision.id}/edit`, 303);
  });

  app.post("/config/roles", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const body = await c.req.parseBody();
    const asStr = (value: unknown) => (typeof value === "string" ? value : "");
    const timeoutSeconds = asStr(body.role_timeout).trim();
    const parsedTimeout = timeoutSeconds === "" ? undefined : Number(timeoutSeconds);
    const values: RoleFormValues = {
      slug: asStr(body.role_slug).trim(),
      title: asStr(body.role_title).trim(),
      description: asStr(body.role_description).trim(),
      prompt: asStr(body.role_prompt),
      model: asStr(body.role_model).trim(),
      timeoutSeconds,
    };
    const timeoutMs =
      parsedTimeout === undefined ? undefined : Number.isFinite(parsedTimeout) ? Math.round(parsedTimeout * 1000) : -1;
    const result = ctx.store.configs.upsertCustomRole({
      slug: values.slug,
      title: values.title,
      description: values.description,
      prompt: values.prompt,
      model: values.model || undefined,
      timeoutMs,
      actor: actor.login,
    });
    if ("error" in result) {
      return c.html(
        renderPromptConfigPage(
          promptsPageData(c, {
            roleForm: { values, errors: result.error, editing: Boolean(ctx.store.configs.getCustomRole(values.slug)) },
            error: result.error,
          }),
        ),
        400,
      );
    }
    return c.redirect("/config/prompts?notice=role-saved", 302);
  });

  app.post("/config/roles/:slug/delete", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const result = ctx.store.configs.deleteCustomRole(c.req.param("slug"), actor.login);
    if ("error" in result) return renderPromptError(c, result.error, 400);
    return c.redirect("/config/prompts?notice=role-deleted", 302);
  });

  app.post("/config/routes", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const body = await c.req.parseBody();
    const result = ctx.store.configs.addProfileRoute({
      pattern: typeof body.pattern === "string" ? body.pattern : "",
      profileName: typeof body.profile_name === "string" ? body.profile_name : "",
      createdBy: actor.login,
    });
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=route-added", 302);
  });

  app.post("/config/routes/:id/delete", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const result = ctx.store.configs.deleteProfileRoute(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=route-removed", 302);
  });

  app.get("/config/export", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.json(ctx.store.configs.exportConfig());
  });

  app.post("/config/import", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return configWriteDenied(c);
    const body = await c.req.parseBody();
    const raw = typeof body.payload === "string" ? body.payload : "";
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return renderProfilesWithError(c, "Import payload must be valid JSON.", 400);
    }
    const result = ctx.store.configs.importConfig({ payload, actor: actor.login });
    if ("error" in result) return renderProfilesWithError(c, result.error, 400);
    return c.redirect("/config/profiles?notice=imported", 302);
  });

  // ---- Versioned specialist prompts, fixtures, and evaluation (/config/prompts) ----
  const promptViews = () =>
    ctx.store.prompts.listPromptRevisions().map((revision) => ({
      id: revision.id,
      role_id: revision.role_id,
      status: revision.status,
      body: revision.body,
      note: revision.note,
      created_by: revision.created_by,
      editSeq: revision.edit_seq,
      created_at: revision.created_at,
      updated_at: revision.updated_at,
      activated_at: revision.activated_at,
    }));
  const fixtureViews = () =>
    ctx.store.prompts.listFixtures().map((fixture) => ({
      id: fixture.id,
      name: fixture.name,
      prMeta: JSON.parse(fixture.pr_meta) as Record<string, unknown>,
      diffChars: fixture.diff.length,
      expectations: JSON.parse(fixture.expectations_json ?? "[]") as Array<{
        severity: string;
        category?: string;
        pathContains?: string;
      }>,
      saved_by: fixture.saved_by,
      created_at: fixture.created_at,
    }));
  const evaluationViews = () =>
    ctx.store.prompts.listEvaluations().map((evaluation) => ({
      id: evaluation.id,
      prompt_revision_id: evaluation.prompt_revision_id,
      fixture_id: evaluation.fixture_id,
      model: evaluation.model,
      status: evaluation.status,
      findings: JSON.parse(evaluation.findings_json ?? "[]") as Array<{
        severity?: string;
        category?: string;
        file?: string;
        summary?: string;
      }>,
      usage: evaluation.usage_json ? (JSON.parse(evaluation.usage_json) as { cost?: number; totalTokens?: number }) : null,
      duration_ms: evaluation.duration_ms,
      error: evaluation.error,
      created_at: evaluation.created_at,
    }));

  const promptsPageData = (
    c: Context<AppEnv>,
    opts: {
      notice?: string;
      error?: string;
      canWrite?: boolean;
      roleForm?: { values: RoleFormValues; errors?: string; editing?: boolean };
    } = {},
  ) => ({
    identity: c.get("identity"),
    branding: ctx.config.branding,
    revisions: promptViews(),
    fixtures: fixtureViews(),
    evaluations: evaluationViews(),
    modelCatalog: mergedModelCatalog(),
    customRoles: ctx.store.configs.listCustomRoles(),
    roleModelCatalog: profileEditorBase().modelCatalog,
    roleCatalogEnforced: ctx.config.modelCatalog.length > 0,
    canWrite: opts.canWrite ?? gateOn,
    csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
    notice: opts.notice,
    error: opts.error,
    roleForm: opts.roleForm,
  });

  const promptWriteDenied = (c: Context<AppEnv>) =>
    c.html(
      renderPromptConfigPage(
        promptsPageData(c, {
          canWrite: false,
          error: "Writing prompt configuration requires an operator GitHub OAuth identity.",
        }),
      ),
      403,
    );

  const renderPromptError = (c: Context<AppEnv>, message: string, status: 400 | 403 | 409 | 503 = 400) =>
    c.html(renderPromptConfigPage(promptsPageData(c, { error: message })), status);

  app.get("/config/prompts", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const notices: Record<string, string> = {
      "draft-created": "Prompt draft created.",
      "draft-saved": "Prompt draft saved.",
      activated: "Prompt revision activated.",
      deactivated: "Prompt override disabled; the built-in prompt is active again.",
      "rolled-back": "Prompt revision rolled back.",
      "fixture-saved": "Fixture saved.",
      evaluated: "Evaluation recorded.",
      "role-saved": "Custom role saved.",
      "role-deleted": "Custom role deleted.",
    };
    const editSlug = c.req.query("edit_role");
    const dupSlug = c.req.query("duplicate_role");
    let roleForm: { values: RoleFormValues; editing?: boolean } | undefined;
    if (editSlug) {
      const row = ctx.store.configs.getCustomRole(editSlug);
      if (row) roleForm = { values: roleFormValuesFromRole(row), editing: true };
    } else if (dupSlug) {
      const custom = ctx.store.configs.getCustomRole(dupSlug);
      const copySlug = (base: string) => `${base.slice(0, 44)}-copy`;
      if (custom) {
        roleForm = {
          values: { ...roleFormValuesFromRole(custom), slug: copySlug(custom.slug), title: `Copy of ${custom.title}` },
        };
      } else {
        const builtin = KNOWN_REVIEWER_ROLES.find((role) => role.id === dupSlug);
        if (builtin) {
          const body = ctx.store.prompts.getActivePrompt(dupSlug)?.body ?? promptBodyFromRolePrompt(builtin.prompt);
          roleForm = {
            values: {
              slug: copySlug(builtin.id),
              title: `Copy of ${builtin.title}`,
              description: "",
              prompt: body,
              model: "",
              timeoutSeconds: "",
            },
          };
        }
      }
    }
    return c.html(
      renderPromptConfigPage(
        promptsPageData(c, { notice: notices[c.req.query("notice") ?? ""], roleForm }),
      ),
    );
  });

  app.post("/config/prompts/drafts", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const body = await c.req.parseBody();
    const result = ctx.store.prompts.createDraft({
      roleId: typeof body.role_id === "string" ? body.role_id.trim() : "",
      body: typeof body.body === "string" ? body.body : "",
      createdBy: actor.login,
    });
    if ("error" in result) return renderPromptError(c, result.issues.join("; "));
    return c.redirect("/config/prompts?notice=draft-created", 302);
  });

  app.post("/config/prompts/drafts/:id", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const body = await c.req.parseBody();
    const result = ctx.store.prompts.updatePromptDraft({
      id: Number(c.req.param("id")),
      body: typeof body.body === "string" ? body.body : "",
      expectedEditSeq: Number(body.expected_edit_seq ?? -1),
      updatedBy: actor.login,
    });
    if ("error" in result && result.error === "conflict") {
      return renderPromptError(c, "Conflict: this draft was saved by someone else. Reload and re-apply your edit.", 409);
    }
    if ("error" in result) {
      return renderPromptError(c, result.error === "invalid" ? result.issues.join("; ") : "Prompt draft not found.", 400);
    }
    return c.redirect("/config/prompts?notice=draft-saved", 302);
  });

  app.post("/config/prompts/:id/activate", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const result = ctx.store.prompts.activatePromptRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderPromptError(c, result.error, 400);
    return c.redirect("/config/prompts?notice=activated", 302);
  });

  app.post("/config/prompts/:id/rollback", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const result = ctx.store.prompts.rollbackPromptRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderPromptError(c, result.error, 400);
    return c.redirect("/config/prompts?notice=rolled-back", 302);
  });

  app.post("/config/prompts/:id/deactivate", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const result = ctx.store.prompts.deactivatePromptRevision(Number(c.req.param("id")), actor.login);
    if ("error" in result) return renderPromptError(c, result.error, 400);
    return c.redirect("/config/prompts?notice=deactivated", 302);
  });

  app.post("/config/prompts/fixtures", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    const body = await c.req.parseBody();
    let prMeta: Record<string, unknown> = {};
    try {
      prMeta = JSON.parse(typeof body.pr_meta === "string" && body.pr_meta ? body.pr_meta : "{}");
    } catch {
      return renderPromptError(c, "Fixture PR metadata must be valid JSON.", 400);
    }
    const result = ctx.store.prompts.saveFixture({
      name: typeof body.name === "string" ? body.name : "",
      prMeta,
      diff: typeof body.diff === "string" ? body.diff : "",
      savedBy: actor.login,
      acknowledged: body.acknowledged === "on" || body.acknowledged === "true",
    });
    if ("error" in result) return renderPromptError(c, result.issues.join("; "), 400);
    return c.redirect("/config/prompts?notice=fixture-saved", 302);
  });

  app.post("/config/prompts/evaluate", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) return promptWriteDenied(c);
    if (!ctx.opencode) return renderPromptError(c, "Prompt evaluation is unavailable on this process (no OpenCode runner).", 503);
    const body = await c.req.parseBody();
    const promptRevisionId = Number(body.prompt_revision_id);
    const fixtureId = Number(body.fixture_id);
    const maxCostUsd = typeof body.max_cost_usd === "string" && body.max_cost_usd ? Number(body.max_cost_usd) : undefined;
    if (!Number.isFinite(promptRevisionId) || !Number.isFinite(fixtureId)) {
      return renderPromptError(c, "Prompt revision and fixture must be numeric ids.", 400);
    }
    if (maxCostUsd !== undefined && !Number.isFinite(maxCostUsd)) {
      return renderPromptError(c, "Max cost must be a number.", 400);
    }
    let expectations: Array<{ severity: string; category?: string; pathContains?: string }> = [];
    try {
      expectations = JSON.parse(typeof body.expectations === "string" && body.expectations ? body.expectations : "[]");
    } catch {
      return renderPromptError(c, "Expectations must be valid JSON.", 400);
    }
    void expectations; // stored on the fixture; evaluation compares against fixture.expectations
    const result = await ctx.store.prompts.evaluatePrompt({
      promptRevisionId,
      fixtureId,
      model: typeof body.model === "string" && body.model ? body.model : ctx.config.opencode.reviewerModel,
      maxCostUsd,
      actor: actor.login,
      opencode: ctx.opencode,
      extraArgs: ctx.config.opencode.extraArgs,
    });
    if ("error" in result) return renderPromptError(c, result.error, 400);
    if (result.evaluation.status === "failed") {
      return renderPromptError(c, `Evaluation failed: ${result.evaluation.error ?? "unknown error"}`, 400);
    }
    return c.redirect(`/config/prompts?notice=evaluated`, 302);
  });

  const scanPageData = (c: Context<AppEnv>, extra: Pick<ScanPageData, "error"> = {}): ScanPageData => {
    const profileRevision = ctx.store.configs.getActiveRevision("default");
    const recentScans = ctx.store
      .listJobs(75)
      .filter((job) => job.job_type === "health_scan" && job.state === "completed")
      .slice(0, 8)
      .map((job) => ({ id: job.id, repoFullName: job.repo_full_name, headSha: job.head_sha }));
    return {
      canScan: Boolean(c.get("identity")),
      identity: c.get("identity"),
    branding: ctx.config.branding,
      csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
      issueCreationEnabled: ctx.config.issueCreationEnabled,
      profileRevision: profileRevision ? { id: profileRevision.id, name: profileRevision.name } : null,
      recentScans,
      ...extra,
    };
  };
  const renderScanDenied = (c: Context<AppEnv>, message: string) =>
    c.html(renderScanPage(scanPageData(c, { error: message })), 403);

  /** Selection state for the issue-creation form on a completed scan's job page. */
  const scanIssueCreationData = (job: JobRow): ScanIssueCreationData | undefined => {
    if (job.job_type !== "health_scan" || job.state !== "completed") return undefined;
    const findings = scanOpenFindings(ctx.store, job).map((entry) => ({
      fingerprint: entry.row.fingerprint,
      summary: entry.row.summary,
      severity: entry.row.severity ?? "info",
      confidence: entry.row.confidence,
      agreed: entry.agreed,
      worthy: entry.worth.worthy,
      unworthyReason: entry.worth.worthy ? undefined : entry.worth.reason,
    }));
    const enabled =
      ctx.config.issueCreationEnabled &&
      Boolean(ctx.github && isReviewGithub(ctx.github) && ctx.github.createIssue && ctx.github.listOpenIssuesByMarker);
    return { enabled, jobId: job.id, findings };
  };

  // ---- On-demand repository health scans (/scan) ----
  const parseRepoInput = (raw: string): { owner: string; repo: string } | undefined => {
    const trimmed = raw.trim();
    const short = trimmed.match(/^([\w.-]+)\/([\w.-]+)$/);
    if (short) return { owner: short[1], repo: short[2].replace(/\.git$/, "") };
    try {
      const url = new URL(trimmed);
      if (url.hostname !== "github.com") return undefined;
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return undefined;
      return { owner: parts[0], repo: parts[1].replace(/\.git$/, "") };
    } catch {
      return undefined;
    }
  };

  app.get("/scan", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(renderScanPage(scanPageData(c)));
  });

  app.post("/scan", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) {
      return c.html(
        renderScanPage(scanPageData(c, { error: "Scanning requires an operator GitHub OAuth identity." })),
        403,
      );
    }
    if (!ctx.github || !isReviewGithub(ctx.github)) {
      return c.html(
        renderScanPage(scanPageData(c, { error: "GitHub App client is not configured on this process." })),
        503,
      );
    }
    const body = await c.req.parseBody();
    const parsed = parseRepoInput(typeof body.repo === "string" ? body.repo : "");
    if (!parsed) {
      return c.html(
        renderScanPage(scanPageData(c, { error: "Enter a repository as owner/repo or a GitHub URL." })),
        400,
      );
    }
    try {
      const installation = await ctx.github.getRepoInstallation(parsed.owner, parsed.repo);
      const accountAuth = authorizeGithubAccount(ctx.config, {
        installationId: installation.installationId,
        accountId: installation.accountId,
      });
      if (!accountAuth.ok) {
        logAuthorizationRejection({ installationId: installation.installationId, reason: accountAuth.reason });
        return renderScanDenied(c, "Not authorized to scan this installation or repository.");
      }
      const repository = await ctx.github.getRepository(parsed.owner, parsed.repo, installation.installationId);
      const repoAuth = rejectUnauthorized(ctx.config, {
        installationId: installation.installationId,
        accountId: installation.accountId,
        repositoryId: repository.id,
      });
      if (!repoAuth.ok) {
        return renderScanDenied(c, "Not authorized to scan this installation or repository.");
      }
      // The rate limiter and the job row both key on this id; a malformed one must not
      // fall through and masquerade as a rate limit (or as an unkeyed job).
      if (!Number.isSafeInteger(repository.id) || repository.id <= 0) {
        return c.html(
          renderScanPage(scanPageData(c, { error: "Could not resolve a valid repository id for this scan." })),
          502,
        );
      }
      if (!ctx.github.getRepositoryHead || !ctx.github.getCommitDiff) {
        return renderScanDenied(c, "This GitHub client does not support repository scans.");
      }
      const head = await ctx.github.getRepositoryHead(installation.installationId, parsed.owner, parsed.repo);

      // Same per-repository budget as manual PR reviews (and webhook reviews).
      // Previewing a confirmation must not consume budget, so the check is a
      // wouldAllow probe; the hit is recorded only when a job is actually created
      // (duplicate no-ops don't count).
      const rateOn = repoRateLimitActive(ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs);
      if (
        rateOn &&
        !rateLimiter.wouldAllow(repository.id, ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs)
      ) {
        logRateLimited({ installationId: installation.installationId, repositoryId: repository.id });
        return c.html(
          renderScanPage(scanPageData(c, { error: "Rate limited for this repository; try again later." })),
          429,
        );
      }

      // Two-step start: the operator first sees the exact revision, then confirms it.
      // An all-empty confirmation payload means the POST came from the step-1 form
      // (repo only) — a preview, not a failed confirmation. A confirming POST is
      // valid only for what the operator was shown: revision id, sha, and branch must
      // all match the freshly resolved head. Any mismatch re-renders the confirmation
      // with current values and a notice; no job is enqueued from a confirmation
      // that fails this check.
      const confirmedSha = typeof body.sha === "string" ? body.sha.trim() : "";
      const confirmedBranch = typeof body.branch === "string" ? body.branch.trim() : "";
      const confirmedRevision = typeof body.revision_id === "string" ? body.revision_id.trim() : "";
      const activeRevision = ctx.store.configs.resolveProfileForRepo(`${parsed.owner}/${parsed.repo}`);
      const shaConfirmed = confirmedSha === head.headSha;
      const branchConfirmed = confirmedBranch === head.defaultBranch;
      const revisionConfirmed = confirmedRevision === (activeRevision ? String(activeRevision.id) : "");
      if (!shaConfirmed || !branchConfirmed || !revisionConfirmed) {
        const notice: ScanConfirmNotice | undefined =
          confirmedSha === "" && confirmedBranch === "" && confirmedRevision === ""
            ? undefined
            : confirmedSha !== "" && confirmedSha !== head.headSha
              ? { kind: "sha", fromSha: confirmedSha }
              : confirmedBranch !== "" && confirmedBranch !== head.defaultBranch
                ? { kind: "branch", fromBranch: confirmedBranch }
                : !revisionConfirmed
                  ? { kind: "revision" }
                  : { kind: "incomplete" };
        return c.html(
          renderScanConfirmPage({
            identity: c.get("identity"),
            branding: ctx.config.branding,
            csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
            repo: `${parsed.owner}/${parsed.repo}`,
            branch: head.defaultBranch,
            sha: head.headSha,
            profileRevision: activeRevision ? { id: activeRevision.id, name: activeRevision.name } : null,
            severityFloor: activeRevision?.definition.minPublishableSeverity ?? "info",
            limits: {
              diffCapBytes: ctx.config.maxDiffBytes > 0 ? ctx.config.maxDiffBytes : null,
              reviewerTimeoutMs: ctx.config.opencode.timeoutMs,
              maxRetries: ctx.config.opencode.maxRetries,
            },
            notice,
          }),
        );
      }

      const created = ctx.store.enqueue({
        repoFullName: `${parsed.owner}/${parsed.repo}`,
        repoOwner: parsed.owner,
        repoName: parsed.repo,
        installationId: installation.installationId,
        githubAccountId: installation.accountId,
        githubRepositoryId: repository.id,
        prNumber: 0,
        prTitle: `Repository health scan (${head.defaultBranch})`,
        prBody: `Manual health scan of the default branch (${head.defaultBranch}) at a pinned SHA.`,
        prHtmlUrl: `https://github.com/${parsed.owner}/${parsed.repo}`,
        prAuthor: actor.login,
        baseSha: head.headSha,
        headSha: head.headSha,
        baseRef: head.defaultBranch,
        headRef: head.defaultBranch,
        webhookEvent: "manual.scan",
        jobType: "health_scan",
        scanBranch: head.defaultBranch,
        // Exactly the revision the operator confirmed, not whatever is active now.
        profileRevisionId: activeRevision?.id,
        reviewers: [],
      });
      if (created.created && rateOn) {
        rateLimiter.record(repository.id, ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs);
      }
      ctx.store.log(created.job.id, `Health scan enqueued by ${actor.login} for ${head.defaultBranch} @ ${head.headSha}`);
      dispatchEnqueue(ctx.queue, created);
      return c.redirect(`/jobs/${created.job.id}?notice=${created.created ? "scan-queued" : "exists"}`, 302);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`scan: could not start scan for ${parsed.owner}/${parsed.repo}: ${message}`);
      return c.html(renderScanPage(scanPageData(c, { error: message })), 400);
    }
  });

  // ---- Repo briefs (/brief) — a read-only TOC of one commit (issue #88) ----

  const briefPageData = (c: Context<AppEnv>, extra: Pick<BriefPageData, "error"> = {}): BriefPageData => {
    const recentBriefs = ctx.store
      .listJobs(75)
      .filter((job) => job.job_type === "repo_brief" && job.state === "completed")
      .slice(0, 8)
      .map((job) => ({ id: job.id, repoFullName: job.repo_full_name, headSha: job.head_sha }));
    return {
      branding: ctx.config.branding,
      canBrief: Boolean(c.get("identity")),
      identity: c.get("identity"),
      csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
      recentBriefs,
      model: ctx.config.chat.model || ctx.config.opencode.reviewerModel,
      timeoutMs: ctx.config.chat.timeoutMs,
      modelCatalog: mergedModelCatalog(),
      ...extra,
    };
  };
  const renderBriefDenied = (c: Context<AppEnv>, message: string) =>
    c.html(renderBriefPage(briefPageData(c, { error: message })), 403);

  app.get("/brief", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(renderBriefPage(briefPageData(c)));
  });

  app.post("/brief", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) {
      return c.html(
        renderBriefPage(briefPageData(c, { error: "Repo briefs require an operator GitHub OAuth identity." })),
        403,
      );
    }
    if (!ctx.github || !isReviewGithub(ctx.github)) {
      return c.html(
        renderBriefPage(briefPageData(c, { error: "GitHub App client is not configured on this process." })),
        503,
      );
    }
    const body = await c.req.parseBody();
    // Optional model override for this run only; an override brief bypasses
    // the shared brief cache entirely (see runBriefJob).
    const modelInput = (typeof body.model === "string" ? body.model.trim() : "").slice(0, 200);
    const parsed = parseRepoInput(typeof body.repo === "string" ? body.repo : "");
    if (!parsed) {
      return c.html(
        renderBriefPage(briefPageData(c, { error: "Enter a repository as owner/repo or a GitHub URL." })),
        400,
      );
    }
    try {
      const installation = await ctx.github.getRepoInstallation(parsed.owner, parsed.repo);
      const accountAuth = authorizeGithubAccount(ctx.config, {
        installationId: installation.installationId,
        accountId: installation.accountId,
      });
      if (!accountAuth.ok) {
        logAuthorizationRejection({ installationId: installation.installationId, reason: accountAuth.reason });
        return renderBriefDenied(c, "Not authorized to brief this installation or repository.");
      }
      const repository = await ctx.github.getRepository(parsed.owner, parsed.repo, installation.installationId);
      const repoAuth = rejectUnauthorized(ctx.config, {
        installationId: installation.installationId,
        accountId: installation.accountId,
        repositoryId: repository.id,
      });
      if (!repoAuth.ok) {
        return renderBriefDenied(c, "Not authorized to brief this installation or repository.");
      }
      if (!Number.isSafeInteger(repository.id) || repository.id <= 0) {
        return c.html(
          renderBriefPage(briefPageData(c, { error: "Could not resolve a valid repository id for this brief." })),
          502,
        );
      }
      if (!ctx.github.getRepositoryHead || !ctx.github.getCommit) {
        return renderBriefDenied(c, "This GitHub client does not support repo briefs.");
      }

      // The operator may name a SHA, short SHA, branch, or tag; an empty field
      // means the default branch head. Either way it resolves to one exact
      // commit the confirmation shows and the checkout pins.
      const refInput = typeof body.ref === "string" ? body.ref.trim() : "";
      let resolvedRef: string;
      let resolvedSha: string;
      if (refInput) {
        const commit = await ctx.github
          .getCommit(installation.installationId, parsed.owner, parsed.repo, refInput)
          // 404/422 are the only "this ref does not resolve" answers; a 5xx or
          // rate-limit failure must surface as itself, not as a bad ref.
          .catch((error: unknown) => {
            const status =
              error && typeof error === "object" && "status" in error
                ? Number((error as { status: unknown }).status)
                : undefined;
            if (status === 404 || status === 422) return undefined;
            throw error;
          });
        if (!commit?.sha) {
          return c.html(
            renderBriefPage(briefPageData(c, { error: `Could not resolve "${refInput}" to a commit in ${parsed.owner}/${parsed.repo}.` })),
            400,
          );
        }
        resolvedRef = refInput;
        resolvedSha = commit.sha;
      } else {
        const head = await ctx.github.getRepositoryHead(installation.installationId, parsed.owner, parsed.repo);
        resolvedRef = head.defaultBranch;
        resolvedSha = head.headSha;
      }

      // Same per-repository budget as scans and manual PR reviews; the preview
      // probes with wouldAllow and the hit is recorded only on creation.
      const rateOn = repoRateLimitActive(ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs);
      if (
        rateOn &&
        !rateLimiter.wouldAllow(repository.id, ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs)
      ) {
        logRateLimited({ installationId: installation.installationId, repositoryId: repository.id });
        return c.html(
          renderBriefPage(briefPageData(c, { error: "Rate limited for this repository; try again later." })),
          429,
        );
      }

      // Two-step start, same contract as /scan: the operator sees the resolved
      // commit, then confirms it. A confirming POST is valid only for the ref
      // and SHA it was shown; anything else re-renders with fresh values.
      const confirmedSha = typeof body.sha === "string" ? body.sha.trim() : "";
      const confirmedRef = typeof body.ref === "string" ? body.ref.trim() : "";
      const refLabel = refInput || resolvedRef;
      const shaConfirmed = confirmedSha === resolvedSha;
      const refConfirmed = confirmedRef === refLabel;
      if (!shaConfirmed || !refConfirmed) {
        // A POST with no `sha` field came from the step-1 form (repo + optional
        // ref) — a preview, not a confirmation attempt — so it gets the plain
        // page rather than a warning. Notices are only for real confirms that
        // carried a `sha` field and did not match.
        const notice: BriefConfirmNotice | undefined =
          typeof body.sha !== "string"
            ? undefined
            : confirmedSha !== "" && confirmedSha !== resolvedSha
              ? { kind: "sha", fromSha: confirmedSha }
              : confirmedRef !== "" && confirmedRef !== refLabel
                ? { kind: "ref", fromRef: confirmedRef }
                : { kind: "incomplete" };
        return c.html(
          renderBriefConfirmPage({
            branding: ctx.config.branding,
            identity: c.get("identity"),
            csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
            repo: `${parsed.owner}/${parsed.repo}`,
            ref: refLabel,
            sha: resolvedSha,
            model: ctx.config.chat.model || ctx.config.opencode.reviewerModel,
            modelOverride: modelInput,
            timeoutMs: ctx.config.chat.timeoutMs,
            notice,
          }),
        );
      }

      const created = ctx.store.enqueue({
        repoFullName: `${parsed.owner}/${parsed.repo}`,
        repoOwner: parsed.owner,
        repoName: parsed.repo,
        installationId: installation.installationId,
        githubAccountId: installation.accountId,
        githubRepositoryId: repository.id,
        prNumber: 0,
        prTitle: `Repo brief (${refLabel})`,
        prBody: `Manual repo brief of ${refLabel} at a pinned SHA.`,
        prHtmlUrl: `https://github.com/${parsed.owner}/${parsed.repo}`,
        prAuthor: actor.login,
        baseSha: resolvedSha,
        headSha: resolvedSha,
        baseRef: refLabel,
        headRef: refLabel,
        webhookEvent: "manual.brief",
        jobType: "repo_brief",
        reviewers: [{ role: "repo_brief", title: "Repo brief", ...(modelInput ? { model: modelInput } : {}) }],
      });
      if (created.created && rateOn) {
        rateLimiter.record(repository.id, ctx.config.repoRateLimitPerWindow, ctx.config.repoRateWindowMs);
      }
      ctx.store.log(created.job.id, `Repo brief enqueued by ${actor.login} for ${refLabel} @ ${resolvedSha}${modelInput ? ` (model override: ${modelInput})` : ""}`);
      dispatchEnqueue(ctx.queue, created);
      return c.redirect(`/jobs/${created.job.id}?notice=${created.created ? "brief-queued" : "exists"}`, 302);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`brief: could not start brief for ${parsed.owner}/${parsed.repo}: ${message}`);
      return c.html(renderBriefPage(briefPageData(c, { error: message })), 400);
    }
  });

  /** The in-job brief tab: TOC on /jobs/:id/brief, one fragment on ?section=N. */
  app.get("/jobs/:id/brief", (c) => {
    const id = Number(c.req.param("id"));
    const job = ctx.store.getJob(id);
    if (!job || job.job_type !== "repo_brief") return c.text("Not found", 404);
    const payload = parseBriefPayload(job.brief_json);
    const sectionParam = c.req.query("section");
    const sectionIndex =
      sectionParam !== undefined && /^\d+$/.test(sectionParam) ? Number(sectionParam) : undefined;
    return c.html(
      renderBriefTabPage({
        branding: ctx.config.branding,
        job,
        payload,
        sectionIndex,
        identity: c.get("identity"),
        csrfToken: gateOn ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
      }),
    );
  });

  const pausePageData = (
    c: Context<AppEnv>,
    extra: { error?: string; notice?: string } = {},
  ): PausePageData => ({
    canOperate: Boolean(configActor(c)),
    identity: c.get("identity"),
    branding: ctx.config.branding,
    csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
    pauses: ctx.store.listActivePauses().map((pause) => ({
      id: pause.id,
      repoFullName: pause.repo_full_name,
      expiresAt: pause.expires_at,
      actor: pause.actor,
    })),
    globalPause: (() => {
      const pause = ctx.store.getGlobalPause();
      return pause ? { actor: pause.actor, since: pause.created_at } : undefined;
    })(),
    ...extra,
  });

  // Timed automatic-review pause (issue #99): an operator gates pull_request
  // webhook enqueue for one repository until an expiry; manual forms and
  // stack commands are unaffected, and enabling cancels pending pr_review
  // jobs so queued work never starts expensive reviewers inside the window.
  app.get("/pause", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    return c.html(renderPausePage(pausePageData(c, { notice: c.req.query("notice") })));
  });

  app.post("/pause", async (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) {
      return c.html(
        renderPausePage(pausePageData(c, { error: "Managing review pauses requires an operator GitHub OAuth identity." })),
        403,
      );
    }
    if (!ctx.github || !isReviewGithub(ctx.github)) {
      return c.html(
        renderPausePage(pausePageData(c, { error: "GitHub App client is not configured on this process." })),
        503,
      );
    }
    const body = await c.req.parseBody();
    const parsed = parseRepoInput(typeof body.repo === "string" ? body.repo : "");
    if (!parsed) {
      return c.html(renderPausePage(pausePageData(c, { error: "Enter a repository as owner/repo or a GitHub URL." })), 400);
    }
    const hours = Number(body.duration_hours);
    if (!PAUSE_DURATIONS.some((d) => d.hours === hours)) {
      return c.html(renderPausePage(pausePageData(c, { error: "Pick one of the offered pause durations." })), 400);
    }
    try {
      const installation = await ctx.github.getRepoInstallation(parsed.owner, parsed.repo);
      const accountAuth = authorizeGithubAccount(ctx.config, {
        installationId: installation.installationId,
        accountId: installation.accountId,
      });
      const repository = accountAuth.ok
        ? await ctx.github.getRepository(parsed.owner, parsed.repo, installation.installationId)
        : undefined;
      const repoAuth =
        accountAuth.ok && repository
          ? rejectUnauthorized(ctx.config, {
              installationId: installation.installationId,
              accountId: installation.accountId,
              repositoryId: repository.id,
            })
          : accountAuth;
      if (!repoAuth.ok) {
        logAuthorizationRejection({ installationId: installation.installationId, reason: repoAuth.reason });
        return c.html(
          renderPausePage(pausePageData(c, { error: "Not authorized to pause reviews on this installation or repository." })),
          403,
        );
      }
      const repoFullName = `${parsed.owner}/${parsed.repo}`;
      const pause = ctx.store.createPause({
        repoFullName,
        actor: actor.login,
        durationMs: hours * 60 * 60 * 1000,
      });
      // Queued and in-flight automatic reviews for the repo are cancelled at
      // the same moment the pause takes effect; scans, briefs, and stack
      // reviews are explicit operator actions and are never touched.
      const { cancelledJobIds } = cancelJobsForRepoType(ctx.store, {
        repoFullName,
        jobType: "pr_review",
        reason: "repo_paused",
        actor: actor.login,
        note: `paused until ${pause.expires_at}`,
        onCancelled: (ids) => ctx.queue.abortMany(ids),
      });
      return c.redirect(
        `/pause?notice=${encodeURIComponent(
          `Automatic reviews for ${repoFullName} paused until ${pause.expires_at}` +
            (cancelledJobIds.length ? ` — cancelled ${cancelledJobIds.length} job(s)` : ""),
        )}`,
        302,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`pause: could not pause ${parsed.owner}/${parsed.repo}: ${message}`);
      return c.html(renderPausePage(pausePageData(c, { error: message })), 400);
    }
  });

  // Instance-wide switch: pauses every review enqueue (webhooks, manual
  // form, stack trigger) until resumed, and cancels all non-terminal
  // pr_review and stack_review jobs the moment it turns on.
  app.post("/pause/global", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) {
      return c.html(
        renderPausePage(pausePageData(c, { error: "Managing review pauses requires an operator GitHub OAuth identity." })),
        403,
      );
    }
    ctx.store.setGlobalPause(actor.login);
    const cancelled = ["pr_review", "stack_review"].flatMap(
      (jobType) =>
        cancelJobsForType(ctx.store, {
          jobType,
          reason: "reviews_paused",
          actor: actor.login,
          note: "global pause enabled",
          onCancelled: (ids) => ctx.queue.abortMany(ids),
        }).cancelledJobIds,
    );
    return c.redirect(
      `/pause?notice=${encodeURIComponent(
        "Reviews paused globally" + (cancelled.length ? ` — cancelled ${cancelled.length} job(s)` : ""),
      )}`,
      302,
    );
  });

  app.post("/pause/global/end", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) {
      return c.html(
        renderPausePage(pausePageData(c, { error: "Managing review pauses requires an operator GitHub OAuth identity." })),
        403,
      );
    }
    ctx.store.endGlobalPause(actor.login);
    return c.redirect(`/pause?notice=${encodeURIComponent("Reviews resumed")}`, 302);
  });

  app.post("/pause/:id/end", (c) => {
    if (!gateOn) return c.redirect("/", 302);
    const actor = configActor(c);
    if (!actor) {
      return c.html(
        renderPausePage(pausePageData(c, { error: "Managing review pauses requires an operator GitHub OAuth identity." })),
        403,
      );
    }
    ctx.store.endPause(Number(c.req.param("id")), actor.login);
    return c.redirect("/pause", 302);
  });

  type ScanIssuePort = ManualTriggerPort & {
    createIssue: NonNullable<GithubPort["createIssue"]>;
    listOpenIssuesByMarker: NonNullable<GithubPort["listOpenIssuesByMarker"]>;
    searchOpenIssues?: NonNullable<GithubPort["searchOpenIssues"]>;
  };
  // Shared preconditions for previewing and publishing scan issues: operator
  // identity, enabled capability, a capable GitHub client, a completed scan
  // job, and allowlists re-checked at write time (they may have changed since
  // the scan ran).
  const scanIssueGuard = async (
    c: Context<AppEnv>,
  ): Promise<{ actor: { login: string }; job: JobRow; port: ScanIssuePort } | { failure: Response }> => {
    const actor = configActor(c);
    if (!actor) {
      return {
        failure: c.html(
          renderScanPage(scanPageData(c, { error: "Creating issues requires an operator GitHub OAuth identity." })),
          403,
        ),
      };
    }
    if (!ctx.config.issueCreationEnabled) {
      return {
        failure: c.html(
          renderScanPage(scanPageData(c, { error: "Issue creation is disabled (GITHUB_ISSUE_CREATION_ENABLED=false)." })),
          403,
        ),
      };
    }
    if (!ctx.github || !isReviewGithub(ctx.github)) {
      return { failure: renderScanDenied(c, "GitHub App client is not configured on this process.") };
    }
    const github = ctx.github;
    if (!github.createIssue || !github.listOpenIssuesByMarker) {
      return { failure: renderScanDenied(c, "This GitHub client does not support issue creation.") };
    }
    const body = await c.req.parseBody();
    const jobId = Number(body.job_id);
    const job = Number.isFinite(jobId) ? ctx.store.getJob(jobId) : undefined;
    if (!job || job.job_type !== "health_scan" || job.state !== "completed") {
      return { failure: renderScanDenied(c, "Issue creation requires a completed health-scan job.") };
    }
    const writeAuth = authorizeGithubTarget(ctx.config, {
      installationId: job.installation_id,
      accountId: job.github_account_id ?? undefined,
      repositoryId: job.github_repository_id ?? undefined,
    });
    if (!writeAuth.ok) {
      logAuthorizationRejection({ installationId: job.installation_id, reason: writeAuth.reason });
      return { failure: renderScanDenied(c, "Not authorized to create issues in this installation or repository.") };
    }
    return { actor, job, port: github as ScanIssuePort };
  };

  app.post("/scan/issues/preview", async (c) => {
    const guard = await scanIssueGuard(c);
    if ("failure" in guard) return guard.failure;
    const { job, port } = guard;
    const body = await c.req.parseBody();
    const fingerprints = fingerprintList(body["fp[]"]);
    if (fingerprints.length === 0) {
      return renderScanDenied(c, "Select at least one finding to preview.");
    }
    const selection = scanIssueSelection(ctx.store, job, fingerprints);
    if (selection.unknown.length > 0) {
      return renderScanDenied(c, `${selection.unknown.length} selected finding(s) do not belong to this scan.`);
    }
    const rejected: string[] = [];
    const items: ScanIssuePreviewItem[] = [];
    for (const entry of selection.selected) {
      if (!entry.worth.worthy) {
        rejected.push(`${entry.row.summary || entry.row.fingerprint}: ${entry.worth.reason}`);
        continue;
      }
      const markerBase = scanIssueMarkerBase(entry.row.fingerprint);
      const { title, body: issueBody } = buildScanIssue(ctx.config, job, entry.row);
      let skip: { reason: string; url?: string } | undefined;
      // Repo-scoped on purpose: an issue recorded by an earlier scan of the same
      // repository still tracks this fingerprint. issue_number 0 = pending claim.
      const local = ctx.store.getScanIssue(job.repo_full_name, entry.row.fingerprint, {
        provider: job.provider,
        instance: job.provider_instance,
      });
      if (local) {
        skip = {
          reason: local.issue_number === 0 ? "a publication claim for this finding is already in flight" : "a Maomao issue already tracks this finding",
          url: local.issue_url || undefined,
        };
      }
      let dedupCheckFailed = false;
      try {
        const remote = await port.listOpenIssuesByMarker(job.installation_id, job.repo_owner, job.repo_name, `${markerBase} `);
        if (!skip && remote.length > 0) {
          skip = { reason: "an existing Maomao issue already tracks this finding", url: remote[0]?.url };
        }
      } catch (error) {
        dedupCheckFailed = true;
        ctx.store.log(job.id, `Remote dedup check failed for ${entry.row.fingerprint}: ${error instanceof Error ? error.message : String(error)}`, "warn");
      }
      // Best-effort surfacing of likely human-authored duplicates; the operator
      // reviews them, Maomao never modifies them, and a failed search blocks nothing.
      let duplicates: Array<{ number: number; title: string; url: string }> = [];
      const query = duplicateSearchQuery(entry.row.summary ?? "");
      if (port.searchOpenIssues && !skip && query) {
        try {
          duplicates = await port.searchOpenIssues(job.installation_id, job.repo_owner, job.repo_name, query);
        } catch (error) {
          ctx.store.log(job.id, `Duplicate search failed for ${entry.row.fingerprint}: ${error instanceof Error ? error.message : String(error)}`, "warn");
        }
      }
      items.push({
        fingerprint: entry.row.fingerprint,
        severity: entry.row.severity ?? "info",
        title,
        body: issueBody,
        agreed: entry.agreed,
        skip,
        dedupCheckFailed,
        duplicates: Array.isArray(duplicates) ? duplicates : [],
      });
    }
    if (items.length === 0) {
      return renderScanDenied(c, `No selected finding passes the publication bar. ${rejected.join(" ")}`);
    }
    return c.html(
      renderScanIssuePreviewPage({
        identity: c.get("identity"),
        branding: ctx.config.branding,
        csrfToken: ensureCsrfToken(c, ctx.config.uiSessionSecret),
        job: { id: job.id, repoFullName: job.repo_full_name, headSha: job.head_sha },
        items,
        rejected,
      }),
    );
  });

  app.post("/scan/issues", async (c) => {
    const guard = await scanIssueGuard(c);
    if ("failure" in guard) return guard.failure;
    const { actor, job, port } = guard;
    const body = await c.req.parseBody();
    const fingerprints = fingerprintList(body["fp[]"]);
    if (fingerprints.length === 0) {
      return renderScanDenied(c, "Select at least one finding to create issues for.");
    }
    const selection = scanIssueSelection(ctx.store, job, fingerprints);
    if (selection.unknown.length > 0) {
      return renderScanDenied(c, `${selection.unknown.length} selected finding(s) do not belong to this scan.`);
    }
    // The publication bar is re-verified here so a crafted POST cannot publish
    // speculative findings by skipping the preview.
    const creatable = selection.selected.filter((entry) => entry.worth.worthy);
    if (creatable.length === 0) {
      return renderScanDenied(c, "No selected finding passes the publication bar (confidence and specialist consensus).");
    }
    // Same out-of-checkout gate as the review publish path (issue #176): a
    // finding carrying a host path may be exfiltrated content and must never
    // become a GitHub issue either. The workspace may already be swept, so
    // the check falls back to absolute/traversal refs when repoDir is gone.
    const scanRepoDir = job.workspace_path ? join(job.workspace_path, "repo") : undefined;
    const pathSafe = creatable.filter((entry) => {
      const violations = findingPathViolations(
        {
          file: entry.row.current_path ?? entry.row.original_path,
          summary: entry.row.summary,
          body: entry.row.body,
        },
        scanRepoDir,
      );
      if (violations.length === 0) return true;
      ctx.store.log(
        job.id,
        `Withholding finding ${entry.row.fingerprint} from issue creation: references ${violations
          .map((violation) => violation.ref)
          .join(", ")} outside the checkout`,
        "warn",
      );
      return false;
    });
    if (pathSafe.length === 0) {
      return renderScanDenied(c, "Selected finding(s) were withheld: they reference paths outside the checked-out repository.");
    }
    const droppedReasons = selection.selected.flatMap((entry) => (entry.worth.worthy ? [] : [entry.worth.reason]));
    if (droppedReasons.length > 0) {
      ctx.store.log(
        job.id,
        `Skipped ${droppedReasons.length} selected finding(s) below the publication bar: ${droppedReasons.join("; ")}`,
        "warn",
      );
    }
    let createdCount = 0;
    let skipped = 0;
    let failed = 0;
    let permissionDenied = false;
    for (const entry of pathSafe) {
      const finding = entry.row;
      const markerBase = scanIssueMarkerBase(finding.fingerprint);
      try {
        const existingLocal = ctx.store.hasScanIssue(job.repo_full_name, finding.fingerprint, {
          provider: job.provider,
          instance: job.provider_instance,
        });
        if (existingLocal) {
          skipped += 1;
          continue;
        }
        // Atomic claim: a concurrent submit loses the race and counts as skipped.
        const claimed = ctx.store.claimScanIssue({
          jobId: job.id,
          repoFullName: job.repo_full_name,
          fingerprint: finding.fingerprint,
          title: finding.summary ?? finding.fingerprint,
          scope: { provider: job.provider, instance: job.provider_instance },
        });
        if (!claimed) {
          skipped += 1;
          continue;
        }
        const remote = await port.listOpenIssuesByMarker(job.installation_id, job.repo_owner, job.repo_name, `${markerBase} `);
        if (remote.length > 0) {
          ctx.store.recordScanIssue({
            jobId: job.id,
            repoFullName: job.repo_full_name,
            fingerprint: finding.fingerprint,
            scope: { provider: job.provider, instance: job.provider_instance },
            issueNumber: remote[0].number,
            issueUrl: remote[0].url,
            title: `maomao: ${finding.summary ?? finding.fingerprint}`,
          });
          ctx.store.log(
            job.id,
            `Linked existing issue #${remote[0].number} (${remote[0].url}) to finding ${finding.fingerprint}`,
          );
          skipped += 1;
          continue;
        }
        const { title, body: issueBody } = buildScanIssue(ctx.config, job, finding);
        const issue = await port.createIssue(job.installation_id, job.repo_owner, job.repo_name, title, issueBody);
        try {
          ctx.store.recordScanIssue({
            jobId: job.id,
            repoFullName: job.repo_full_name,
            fingerprint: finding.fingerprint,
            scope: { provider: job.provider, instance: job.provider_instance },
            issueNumber: issue.number,
            issueUrl: issue.url,
            title,
          });
        } catch (recordError) {
          // The issue exists on GitHub; never report it as a failed creation.
          ctx.store.log(
            job.id,
            `Issue #${issue.number} created (${issue.url}) but provenance recording failed: ${recordError instanceof Error ? recordError.message : String(recordError)} — verify before retrying.`,
            "warn",
          );
        }
        // Credential-free audit trail: actor is in the summary line below, and
        // each created issue is tied to its finding fingerprint here.
        ctx.store.log(job.id, `Created issue #${issue.number} (${issue.url}) for finding ${finding.fingerprint}`);
        createdCount += 1;
      } catch (error) {
        failed += 1;
        // Release the claim so a later retry can try this finding again. Cleanup
        // must not throw out of the handler: an orphaned pending claim would
        // make every future attempt see this finding as already tracked.
        try {
          ctx.store.clearScanIssue(job.repo_full_name, finding.fingerprint, {
            provider: job.provider,
            instance: job.provider_instance,
          });
        } catch (cleanupError) {
          ctx.store.log(
            job.id,
            `Could not release the pending claim for ${finding.fingerprint}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
            "error",
          );
        }
        if (isPermissionDenied(error)) {
          permissionDenied = true;
          ctx.store.log(
            job.id,
            `Issue creation stopped: GitHub refused the write (status ${String((error as { status?: unknown }).status)}): ${error instanceof Error ? error.message : String(error)} — the App installation likely lacks the "Issues: write" permission. Grant it, then retry; already-created issues are skipped.`,
            "warn",
          );
          break;
        }
        ctx.store.log(job.id, `Issue creation failed for ${finding.fingerprint}: ${error instanceof Error ? error.message : String(error)}`, "warn");
      }
    }
    const notAttempted = permissionDenied ? creatable.length - (createdCount + skipped + failed) : 0;
    ctx.store.log(
      job.id,
      `Issue creation by ${actor.login}: ${createdCount} created, ${skipped} skipped (already present), ${failed} failed${notAttempted > 0 ? `, ${notAttempted} not attempted` : ""}`,
    );
    if (permissionDenied) {
      return c.redirect(`/jobs/${job.id}?notice=issues-permission`, 302);
    }
    if (failed > 0) {
      return c.redirect(`/jobs/${job.id}?notice=issues-partial:${failed}`, 302);
    }
    if (createdCount === 0) {
      return c.redirect(`/jobs/${job.id}?notice=issues-none:${skipped}`, 302);
    }
    return c.redirect(`/jobs/${job.id}?notice=issues-created`, 302);
  });

  type ScanRepoOption = { fullName: string; installationId: number; repositoryId: number; accountId: number | null };
  const SCAN_REPO_CACHE_TTL_MS = 5 * 60 * 1000;
  let scanRepoCache: { at: number; options: ScanRepoOption[] } | null = null;
  let scanRepoInflight: Promise<ScanRepoOption[]> | null = null;

  const enumerateScanRepos = async (): Promise<ScanRepoOption[]> => {
    if (!ctx.github) throw new Error("this GitHub client does not support repository search");
    return enumerateGithubInstallationRepositories(ctx.github, ctx.config, "scan");
  };

  // Allowlist-filtered installation repositories for the scan-page typeahead.
  // Enumeration is cached: installations×repos is expensive and the allowlists
  // change rarely; the confirm step re-validates against live allowlists anyway.
  // Empty results are NOT cached — a transient outage would otherwise pin an
  // empty suggestion list for the full TTL. Concurrent cold-cache requests share
  // one in-flight enumeration instead of stampeding GitHub.
  app.get("/api/scan/repositories", async (c) => {
    if (!c.get("identity")) {
      return c.json({ error: "repository search requires an operator GitHub OAuth identity" }, 403);
    }
    if (!ctx.github || !ctx.github.listAppInstallations || !ctx.github.listInstallationRepositories) {
      return c.json({ error: "this GitHub client does not support repository search" }, 503);
    }
    const now = Date.now();
    if (!scanRepoCache || now - scanRepoCache.at > SCAN_REPO_CACHE_TTL_MS) {
      scanRepoCache = null;
      if (!scanRepoInflight) {
        scanRepoInflight = enumerateScanRepos().finally(() => {
          scanRepoInflight = null;
        });
      }
      try {
        const options = await scanRepoInflight;
        if (options.length > 0) scanRepoCache = { at: now, options };
      } catch (error) {
        console.warn(`scan: repository enumeration failed: ${error instanceof Error ? error.message : String(error)}`);
        return c.json({ error: "could not enumerate installation repositories" }, 502);
      }
    }
    return c.json({ repositories: scanRepoCache?.options ?? [] });
  });

  app.get("/api/jobs", (c) => {
    const jobs = ctx.store.listJobs(75).map((job) => ({
      ...job,
      ...ctx.store.jobSummary(job),
    }));
    return c.json({ jobs });
  });

  app.get("/api/jobs/:id", (c) => {
    const id = Number(c.req.param("id"));
    const job = ctx.store.getJob(id);
    if (!job) return c.json({ error: "not found" }, 404);
    return c.json({
      job,
      reviewers: ctx.store.listReviewerRuns(id),
      logs: ctx.store.listLogs(id),
      findings: ctx.store.listFindings(job.repo_full_name, job.pr_number, {
        provider: job.provider,
        instance: job.provider_instance,
      }),
      ...ctx.store.jobSummary(job),
    });
  });

  app.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: JSON.stringify({ type: "hello" }) });
      const unsubscribe = subscribe((event) => {
        void stream.writeSSE({ data: JSON.stringify(event) });
      });
      const ping = setInterval(() => {
        void stream.writeSSE({ data: JSON.stringify({ type: "hello" }) });
      }, 15000);
      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(ping);
          unsubscribe();
          resolve();
        });
      });
    }),
  );

  return app;
}

/**
 * Parses home-queue pagination cursors. Malformed, zero, negative, or
 * beyond-MAX_SAFE_INTEGER values are dropped (caller renders the first page)
 * — pagination input must never 500. Well-formed but out-of-range cursors
 * pass through untouched: the store's exclusive `id <` query already serves
 * the newest page for a before cursor above the newest id, and the GET /
 * route re-renders the first page if a cursor would otherwise show an empty
 * list.
 */
function jobsPageCursor(beforeRaw: string | undefined, afterRaw: string | undefined): { before?: number; after?: number } {
  const parse = (raw: string | undefined): number | undefined => {
    if (!raw || !/^-?\d+$/.test(raw.trim())) return undefined;
    const value = Number(raw.trim());
    if (!Number.isSafeInteger(value) || value <= 0) return undefined;
    return value;
  };
  const before = parse(beforeRaw);
  const after = parse(afterRaw);
  // before wins when both are present (links only ever carry one).
  if (before != null) return { before };
  if (after != null) return { after };
  return {};
}

/** Chat UI flashes: allowlisted codes only — never reflect raw query text. */
function chatNoticeText(code: string | undefined): string | undefined {
  if (code === "empty") return "Write a question first.";
  return noticeText(code);
}

function chatErrorText(code: string | undefined, chat: Config["chat"]): string | undefined {
  if (code === "budget-messages") {
    return `This conversation reached its message limit (${chat.maxMessages}); reset it to start a new one.`;
  }
  if (code === "budget-cost") {
    return `This conversation reached its cost ceiling ($${chat.maxCostUsd.toFixed(2)}); reset it to start a new one.`;
  }
  return undefined;
}

function noticeText(
  code: string | undefined,
  repo?: string,
  pr?: number,
  sha?: string,
): string | undefined {
  if (code === "queued") {
    const target = repo && pr != null ? ` ${repo}#${pr}` : "";
    const short = sha ? ` (${sha.slice(0, 12)})` : "";
    return `Queued a review${target}${short} for this exact head SHA.`;
  }
  if (code === "scan-queued") {
    return "Health scan queued for the pinned default-branch head SHA.";
  }
  if (code === "brief-queued") {
    return "Repo brief queued for the pinned commit.";
  }
  if (code === "issues-created") {
    return "GitHub issues created for the selected findings (deduplicated).";
  }
  if (code === "issues-permission") {
    return "Issue creation stopped: GitHub refused the write — the App installation likely lacks the Issues: write permission. Grant it, then retry; already-created issues are skipped.";
  }
  if (code?.startsWith("issues-none")) {
    return `No new issues created: ${code.split(":")[1] ?? "0"} finding(s) already tracked or publication-claimed.`;
  }
  if (code?.startsWith("issues-partial")) {
    return `Some issues could not be created (${code.split(":")[1] ?? "unknown"} failures). Retrying is safe: already-created issues are skipped.`;
  }
  if (code === "exists") {
    return "A job already exists for this repository, pull request, and head SHA.";
  }
  if (code === "retry") {
    return "Re-queued failed reviewer(s) for this head SHA.";
  }
  if (code === "dequeued") {
    return "Job dequeued. It will not run; history and logs are preserved. Nothing was posted to GitHub.";
  }
  if (code === "dequeue-already") {
    return "This job was already dequeued.";
  }
  if (code === "cancelled-review") {
    return "Review cancelled. Work stops at the next checkpoint and the review will not be completed; if a review already reached GitHub it is linked from the job page.";
  }
  if (code === "cancel-already") {
    return "This job was already cancelled.";
  }
  return undefined;
}

// Reuses a still-valid token instead of rotating: per-request rotation would 403 forms open in other tabs.
function ensureCsrfToken(c: Context, secret: string): string {
  const existing = getCookie(c, CSRF_COOKIE);
  if (existing && verifyCsrfToken(secret, existing)) return existing;
  const token = issueCsrfToken(secret);
  setCookie(c, CSRF_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: cookieSecure(c.req.url, c.req.header("x-forwarded-proto")),
    path: "/",
    maxAge: Math.floor(CSRF_TTL_MS / 1000),
  });
  return token;
}

function retryJob(c: Context<AppEnv>, ctx: ServerContext, pageOpts: PageOptions, jobId: number, runId?: number) {
  const job = ctx.store.getJob(jobId);
  if (!job) return c.text("Not found", 404);
  const result = ctx.store.retryFailedReviewers(jobId, runId);
  if (!result.ok) {
    return renderJobError(c, ctx, pageOpts, job, result.error);
  }
  ctx.queue.enqueue(jobId);
  return c.redirect(`/jobs/${jobId}?notice=retry`, 302);
}

/**
 * Operator attribution for manual queue actions. Password-gate sessions (and
 * an open UI) have no identity: persist null and let the copy layer say
 * "an operator" rather than writing a plausible-looking login into the audit.
 */
function actionActor(c: Context<AppEnv>): string | undefined {
  return c.get("identity")?.login;
}

function renderJobError(
  c: Context<AppEnv>,
  ctx: ServerContext,
  pageOpts: PageOptions,
  job: JobRow,
  error: string,
) {
  const latest = ctx.store.findLatestJobForPull(job.repo_full_name, job.pr_number, undefined, {
    provider: job.provider,
    instance: job.provider_instance,
  });
  return c.html(
    renderJob(job, ctx.store.listReviewerRuns(job.id), ctx.store.listLogs(job.id), {
      ...pageOpts,
      identity: c.get("identity"),
      csrfToken: pageOpts.showLogout ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
      prHeadSha: latest?.head_sha ?? job.head_sha,
      error,
      prFindings: ctx.store.listFindings(job.repo_full_name, job.pr_number, {
        provider: job.provider,
        instance: job.provider_instance,
      }),
    }),
    400,
  );
}

/**
 * Removes a queued job through the shared cancellation service: atomic,
 * idempotent, history preserved, and nothing is posted to GitHub.
 */
function dequeueJob(c: Context<AppEnv>, ctx: ServerContext, pageOpts: PageOptions, jobId: number) {
  const job = ctx.store.getJob(jobId);
  if (!job) return c.text("Not found", 404);
  if (job.state !== "queued") {
    // Repeated clicks and stale UI submissions are idempotent, not errors.
    if (job.state === "cancelled" && job.cancelled_reason === "manual_dequeue") {
      return c.redirect(`/jobs/${jobId}?notice=dequeue-already`, 302);
    }
    return renderJobError(c, ctx, pageOpts, job, `Only queued jobs can be dequeued; this one is ${job.state}.`);
  }
  const result = cancelJob(ctx.store, jobId, {
    reason: "manual_dequeue",
    actor: actionActor(c),
    onCancelled: (ids) => ctx.queue.abortMany(ids),
  });
  if (!result.ok) {
    return renderJobError(c, ctx, pageOpts, job, result.error);
  }
  return c.redirect(`/jobs/${jobId}?notice=${result.already ? "dequeue-already" : "dequeued"}`, 302);
}

function renderCancelConfirm(c: Context<AppEnv>, ctx: ServerContext, pageOpts: PageOptions, jobId: number) {
  const job = ctx.store.getJob(jobId);
  if (!job) return c.text("Not found", 404);
  if (!LIVE_JOB_STATES.includes(job.state)) {
    // The click must not just disappear: tell the operator why there is no form.
    const error =
      job.state === "queued"
        ? "This job is queued, not running — use Dequeue to remove it."
        : `This job is no longer running (${job.state}); there is nothing to cancel.`;
    return c.redirect(`/jobs/${jobId}?error=${encodeURIComponent(error)}`, 302);
  }
  return c.html(
    renderCancelConfirmPage({
      identity: c.get("identity"),
      branding: ctx.config.branding,
      csrfToken: pageOpts.showLogout ? ensureCsrfToken(c, ctx.config.uiSessionSecret) : undefined,
      showLogout: pageOpts.showLogout,
      job: {
        id: job.id,
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        prTitle: job.pr_title,
        headSha: job.head_sha,
        jobType: job.job_type,
      },
    }),
  );
}

function cancelRunningJob(c: Context<AppEnv>, ctx: ServerContext, pageOpts: PageOptions, jobId: number) {
  const job = ctx.store.getJob(jobId);
  if (!job) return c.text("Not found", 404);
  // A resubmission against an already-cancelled job is idempotent, not an
  // error — whatever cancelled it (this route, the merge webhook, a dequeue).
  if (job.state === "cancelled") {
    return c.redirect(`/jobs/${jobId}?notice=cancel-already`, 302);
  }
  if (!LIVE_JOB_STATES.includes(job.state)) {
    return renderJobError(
      c,
      ctx,
      pageOpts,
      job,
      `Only running reviews can be cancelled this way; this one is ${job.state}.`,
    );
  }
  const result = cancelJob(ctx.store, jobId, {
    reason: "manual_cancel",
    actor: actionActor(c),
    onCancelled: (ids) => ctx.queue.abortMany(ids),
  });
  if (!result.ok) {
    return renderJobError(c, ctx, pageOpts, job, result.error);
  }
  return c.redirect(`/jobs/${jobId}?notice=cancelled-review`, 302);
}

const CSRF_FAILURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Maomao — form expired</title>
  <link rel="stylesheet" href="${INFERNAL_URL}"/>
  <link rel="stylesheet" href="${THEME_URL}"/>
</head>
<body>
  <main id="main">
    <p class="error" role="alert">This form was missing a valid CSRF token, or its token expired. Go back, reload the page, and try again.</p>
    <p><a href="/">Back to jobs</a></p>
  </main>
</body>
</html>`;

function isReviewGithub(github: (ManualTriggerPort & Partial<GithubPort>) | undefined): github is ManualTriggerPort & GithubPort {
  return Boolean(
    github &&
      typeof github.listReviewThreads === "function" &&
      typeof github.resolveReviewThread === "function" &&
      typeof github.getCollaboratorPermission === "function",
  );
}
