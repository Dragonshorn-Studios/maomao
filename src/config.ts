import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { clamp, parseBoolean, parseCsv, parseIdList, parseInteger, parseNumber, replaceEscapedNewlines } from "./util.js";
import { loadForgeKey } from "./forge/secretbox.js";
import { DEFAULT_REVIEWER_ROLES, KNOWN_REVIEWER_ROLES, type ReviewerRole } from "./prompts.js";
import { parseExternalTargetsJson, validateCommandText } from "./routing/escalation.js";
import {
  POISON_ALERT_POLICIES,
  ROUTING_MODES,
  type PoisonAlertConfig,
  type PoisonAlertPolicy,
  type RouterConfig,
  type RoutingMode,
} from "./routing/types.js";
import type { Severity } from "./schema.js";
import { loadInstanceBranding, type InstanceBranding, type UiFlavor } from "./branding.js";
import { normalizeMentionName, parseMentionAliases } from "./mentions.js";

export type JobState =
  | "queued"
  | "preparing"
  | "routing"
  | "reconciling"
  | "reviewing"
  | "aggregating"
  | "sniffing"
  | "publishing"
  | "completed"
  | "failed"
  | "stale"
  | "cancelled";

export type ReviewerState = "queued" | "running" | "done" | "failed" | "stale" | "cancelled";

/** Terminal states: a job reaching one never transitions again. */
export const TERMINAL_JOB_STATES: readonly JobState[] = ["completed", "failed", "stale", "cancelled"];

/** States after a worker claimed the job: cancelling these discards partial work. */
export const LIVE_JOB_STATES: readonly JobState[] = [
  "preparing",
  "reconciling",
  "routing",
  "reviewing",
  "aggregating",
  "sniffing",
  "publishing",
];

/** Why a job reached the terminal `cancelled` state; persisted in jobs.cancelled_reason. */
export type CancelReason = "pr_merged" | "manual_dequeue" | "manual_cancel" | "repo_paused" | "reviews_paused";

/** Home-queue page size; JobStore.listJobsPage clamps limits into [1, JOBS_PAGE_SIZE_MAX]. */
export const JOBS_PAGE_SIZE_DEFAULT = 25;
export const JOBS_PAGE_SIZE_MAX = 100;

/**
 * `closed` is handled specially (merge-triggered cancellation) and is never a
 * valid enqueue action, so it is not in DEFAULT_ACTIONS and cannot be enabled
 * through PULL_REQUEST_ACTIONS.
 */
export type PullRequestAction = "opened" | "reopened" | "synchronize" | "ready_for_review" | "closed";

export interface GithubConfig {
  appId: string;
  privateKey: string;
  webhookSecret: string;
  appSlug: string;
}

export interface OpenCodeConfig {
  bin: string;
  reviewerModel: string;
  aggregatorModel: string;
  verifierModel: string;
  extraArgs: string[];
  timeoutMs: number;
  verifierTimeoutMs: number;
  maxRetries: number;
  reviewerConcurrency: number;
}

export interface TrustedChecksConfig {
  /** Trusted definitions are disabled unless an immutable revision and source are configured. */
  repoUrl: string;
  localPath: string;
  revision: string;
  /** Explicit development/test escape hatch; production runs fail closed without bubblewrap. */
  allowUnsafeLocal: boolean;
}

export interface Config {
  host: string;
  port: number;
  /** Number of trusted reverse proxies, counted from the socket inward. Zero ignores XFF. */
  trustProxyHops: number;
  databasePath: string;
  workspaceRoot: string;
  workspaceRetentionHours: number;
  logLevel: string;
  github: GithubConfig;
  opencode: OpenCodeConfig;
  reviewers: ReviewerRole[];
  routing: RouterConfig;
  poisonAlert: PoisonAlertConfig;
  jobConcurrency: number;
  jobSummaries: boolean;
  reviewDrafts: boolean;
  postEmptyReview: boolean;
  /** Opt-in: request the App bot as a PR reviewer at enqueue time (queue badge). */
  requestReviewerOnEnqueue: boolean;
  pullRequestActions: PullRequestAction[];
  maxInlineComments: number;
  /** Bounded grace period for active Guided Review work on diagnosis-profile jobs. */
  guidedReviewDiagnosisGraceMs: number;
  reconcileMinConfidence: number;
  uiPassword: string;
  uiSessionSecret: string;
  /** Operator-approved model catalog (provider/model). Empty = allow any well-formed model. */
  modelCatalog: string[];
  /** Explicit issue creation from health scans. Disabled by default. */
  issueCreationEnabled: boolean;
  /** Operator-facing instance identity and visual/copy pack selection. */
  branding: InstanceBranding;
  /** Resolved flavor copy pack; independent from the visual theme pack. */
  uiFlavor: UiFlavor;
  /** Opt-in GitHub review verdicts. Defaults keep every review COMMENT-only. */
  reviewAllowApprove: boolean;
  reviewAllowRequestChanges: boolean;
  reviewRequestChangesMinSeverity: Severity;
  /** Highest finding severity that still permits APPROVE. Null = only fully clean reviews approve. */
  reviewApproveMaxSeverity: Severity | null;
  /**
   * Max completed review rounds (distinct published head SHAs) per pull request
   * before the cap path. Default 3. `0` disables the cap (unbounded, pre-#261).
   */
  reviewRoundCap: number;
  /** GitHub OAuth (operator login). Empty strings = OAuth disabled. */
  oauthClientId: string;
  oauthClientSecret: string;
  /** GitHub user REST numeric ids allowed to operate the UI. Empty list refuses to boot when OAuth is enabled. */
  adminGithubIds: number[];
  /** Emergency shared-password form on the login page. Only honored while OAuth is enabled. */
  uiLocalLogin: boolean;
  /** Public base URL used to build the exact OAuth callback URL. */
  publicUrl: string;
  /** GitHub user/org REST numeric ids (`installation.account.id`). Empty = unrestricted on this axis. */
  allowedGithubAccountIds: number[];
  /** GitHub repository REST numeric ids (`repository.id`). Empty = unrestricted on this axis. */
  allowedGithubRepositoryIds: number[];
  /**
   * GitHub logins allowed to dismiss findings via explicit comment phrases
   * (`rejected by design`, `by design`, …). Empty = any write/maintain/admin collaborator.
   */
  overrideAuthors: string[];
  /**
   * Automation/bot logins allowed to post stack declarations and top triggers
   * via PR comments (issue #99). Human commenters authorize by repository
   * permission instead; a bot login outside this list can never command the
   * stack flow. Empty = no automation identity is admitted.
   */
  stackCommandAuthors: string[];
  /** Max pull-request diff size in bytes; download aborts at this cap. `0` disables. */
  maxDiffBytes: number;
  /** Max created jobs per repository id inside `repoRateWindowMs` (per process). `0` disables. */
  repoRateLimitPerWindow: number;
  repoRateWindowMs: number;
  /**
   * Whole-run token ceiling for a stack review's member jobs (issue #136).
   * Only spend the run itself enqueued counts — reusing a completed
   * same-head member review is free. Bottom and tip members are exempt;
   * middle members downgrade to verify/skipped-budget past it. `0` disables.
   */
  stackTokenCap: number;
  /** Key sealing forge connection tokens at rest. Absent until a forge connection needs one. */
  forgeKey?: Buffer;
  /** Operator-pinned deterministic check definitions. */
  trustedChecks: TrustedChecksConfig;
  /** MVP bootstrap: seed one GitLab connection from env at boot (all three required). */
  gitlabBootstrap?: {
    baseUrl: string;
    token: string;
    webhookSecret: string;
  };
  /** "Ask Maomao" code-explainer chat on the job page. Disabled by default. */
  chat: {
    enabled: boolean;
    model: string;
    maxMessages: number;
    maxCostUsd: number;
    timeoutMs: number;
  };
  /** Repo-brief settings (issue #89). */
  brief: {
    /** When true, a completed brief payload is reused for repeat briefs on the same forge/repo/SHA. */
    cacheEnabled: boolean;
  };
}

const DEFAULT_ACTIONS: PullRequestAction[] = [
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
];

export function loadPrivateKey(env: NodeJS.ProcessEnv = process.env): string {
  const path = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  if (path) {
    const resolved = resolve(path);
    if (!existsSync(resolved)) {
      throw new Error(`GITHUB_APP_PRIVATE_KEY_PATH not found: ${resolved}`);
    }
    return readFileSync(resolved, "utf8").trim();
  }
  const raw = env.GITHUB_APP_PRIVATE_KEY ?? "";
  return replaceEscapedNewlines(raw).trim();
}

function loadReviewers(env: NodeJS.ProcessEnv): ReviewerRole[] {
  const ids = parseCsv(env.REVIEWER_ROLES);
  const selected = ids.length > 0 ? ids : DEFAULT_REVIEWER_ROLES.map((role) => role.id);
  const byId = new Map(KNOWN_REVIEWER_ROLES.map((role) => [role.id, role]));
  return selected.map((id) => {
    const known = byId.get(id);
    const envPrompt = env[`REVIEWER_PROMPT_${id.toUpperCase().replaceAll("-", "_")}`];
    const envModel = env[`REVIEWER_MODEL_${id.toUpperCase().replaceAll("-", "_")}`];
    if (known) {
      return {
        ...known,
        prompt: envPrompt?.trim() || known.prompt,
        model: envModel?.trim() || known.model,
      };
    }
    return {
      id,
      title: id,
      prompt:
        envPrompt?.trim() ||
        `Review this pull request in the role of "${id}". Focus only on that specialty. Do not modify files.`,
      model: envModel?.trim(),
    };
  });
}

function parseRoutingMode(raw: string | undefined): RoutingMode {
  const value = (raw?.trim().toLowerCase() || "hybrid") as RoutingMode;
  if ((ROUTING_MODES as readonly string[]).includes(value)) return value;
  throw new Error(`REVIEWER_ROUTING must be one of ${ROUTING_MODES.join(", ")}`);
}

function parsePolicy(raw: string | undefined): PoisonAlertPolicy {
  const value = (raw?.trim().toLowerCase() || "internal_and_external") as PoisonAlertPolicy;
  if ((POISON_ALERT_POLICIES as readonly string[]).includes(value)) return value;
  throw new Error(`POISON_ALERT_POLICY must be one of ${POISON_ALERT_POLICIES.join(", ")}`);
}

function parseSeverity(raw: string | undefined, fallback: Severity, source = "severity list"): Severity {
  const value = (raw?.trim().toLowerCase() || fallback) as Severity;
  if (["blocker", "high", "medium", "low", "info"].includes(value)) return value;
  throw new Error(`${source} must be blocker, high, medium, low, or info`);
}

function loadRouting(env: NodeJS.ProcessEnv): RouterConfig {
  return {
    mode: parseRoutingMode(env.REVIEWER_ROUTING),
    model: env.OPENCODE_ROUTER_MODEL?.trim() || "",
    timeoutMs: parseInteger(env.ROUTER_TIMEOUT_MS, 60_000),
    maxDiffChars: Math.max(500, parseInteger(env.ROUTER_MAX_DIFF_CHARS, 12_000)),
    maxReviewers: Math.max(1, parseInteger(env.ROUTER_MAX_REVIEWERS, 6)),
    maxContextChars: Math.max(1_000, parseInteger(env.ROUTER_MAX_CONTEXT_CHARS, 24_000)),
    observationMaxFiles: Math.max(1, parseInteger(env.ROUTER_OBSERVATION_MAX_FILES, 2)),
    observationMaxLines: Math.max(1, parseInteger(env.ROUTER_OBSERVATION_MAX_LINES, 40)),
    poisonAlertMinFiles: Math.max(1, parseInteger(env.ROUTER_POISON_ALERT_MIN_FILES, 20)),
    poisonAlertMinLines: Math.max(1, parseInteger(env.ROUTER_POISON_ALERT_MIN_LINES, 500)),
  };
}

function loadPoisonAlert(env: NodeJS.ProcessEnv): PoisonAlertConfig {
  const fallback = env.POISON_ALERT_INTERNAL_FALLBACK?.trim().toLowerCase() === "fail" ? "fail" : "keep_first_pass";
  const mentionName = normalizeMentionName(env.MAOMAO_MENTION);
  return {
    policy: parsePolicy(env.POISON_ALERT_POLICY),
    mentionName,
    mentionAliases: parseMentionAliases(env.MAOMAO_MENTION_ALIASES, mentionName),
    escalateCommand: validateCommandText(env.POISON_ALERT_ESCALATE_COMMAND?.trim() || "escalate"),
    internal: {
      enabled: parseBoolean(env.POISON_ALERT_INTERNAL_ENABLED, false),
      model: env.POISON_ALERT_INTERNAL_MODEL?.trim() || "",
      maxCostUsd: Math.max(0, parseNumber(env.POISON_ALERT_INTERNAL_MAX_COST_USD, 0.3)),
      maxTokens: Math.max(0, parseInteger(env.POISON_ALERT_INTERNAL_MAX_TOKENS, 150_000)),
      timeoutSeconds: Math.max(1, parseInteger(env.POISON_ALERT_INTERNAL_TIMEOUT_SECONDS, 300)),
      retries: Math.max(0, parseInteger(env.POISON_ALERT_INTERNAL_RETRIES, 1)),
      context: "findings_and_relevant_hunks",
      fallback,
    },
    external: {
      enabled: parseBoolean(env.POISON_ALERT_EXTERNAL_ENABLED, false),
      targets: parseExternalTargetsJson(env.POISON_ALERT_EXTERNAL_TARGETS_JSON),
      minSeverity: parseSeverity(env.POISON_ALERT_EXTERNAL_MIN_SEVERITY, "high", "POISON_ALERT_EXTERNAL_MIN_SEVERITY"),
    },
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const proxyHops = env.TRUST_PROXY_HOPS?.trim() || "0";
  if (!/^\d+$/.test(proxyHops) || !Number.isSafeInteger(Number(proxyHops))) {
    throw new Error("TRUST_PROXY_HOPS must be a nonnegative safe integer");
  }
  const actions = parseCsv(env.PULL_REQUEST_ACTIONS) as PullRequestAction[];
  const pullRequestActions = (actions.length > 0 ? actions : DEFAULT_ACTIONS).filter((action) =>
    DEFAULT_ACTIONS.includes(action),
  ) as PullRequestAction[];
  const branding = loadInstanceBranding(env);

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    port: parseInteger(env.PORT, 3000),
    trustProxyHops: Number(proxyHops),
    databasePath: env.DATABASE_PATH?.trim() || "./data/maomao.sqlite",
    workspaceRoot: env.WORKSPACE_ROOT?.trim() || "./data/workspaces",
    workspaceRetentionHours: parseInteger(env.WORKSPACE_RETENTION_HOURS, 24),
    logLevel: env.LOG_LEVEL?.trim() || "info",
    github: {
      appId: env.GITHUB_APP_ID?.trim() || "",
      privateKey: loadPrivateKey(env),
      webhookSecret: env.GITHUB_WEBHOOK_SECRET?.trim() || "",
      appSlug: env.GITHUB_APP_SLUG?.trim() || "",
    },
    opencode: {
      bin: env.OPENCODE_BIN?.trim() || "opencode",
      reviewerModel: env.OPENCODE_REVIEWER_MODEL?.trim() || "",
      aggregatorModel: env.OPENCODE_AGGREGATOR_MODEL?.trim() || env.OPENCODE_REVIEWER_MODEL?.trim() || "",
      verifierModel:
        env.OPENCODE_VERIFIER_MODEL?.trim() || env.OPENCODE_REVIEWER_MODEL?.trim() || "",
      extraArgs: parseCsv(env.OPENCODE_EXTRA_ARGS).flatMap((arg) => arg.split(" ")).filter(Boolean),
      timeoutMs: parseInteger(env.OPENCODE_TIMEOUT_MS, 10 * 60 * 1000),
      verifierTimeoutMs: parseInteger(env.OPENCODE_VERIFIER_TIMEOUT_MS, 2 * 60 * 1000),
      maxRetries: clamp(parseInteger(env.OPENCODE_MAX_RETRIES, 1), 0, 5),
      reviewerConcurrency: Math.max(1, parseInteger(env.OPENCODE_REVIEWER_CONCURRENCY, 2)),
    },
    reviewers: loadReviewers(env),
    routing: loadRouting(env),
    poisonAlert: loadPoisonAlert(env),
    jobConcurrency: Math.max(1, parseInteger(env.JOB_CONCURRENCY, 1)),
    // Opt-out for the stdout/ingest terminal job-summary lines (issue #139).
    jobSummaries: parseBoolean(env.JOB_SUMMARIES, true),
    reviewDrafts: parseBoolean(env.REVIEW_DRAFTS, false),
    postEmptyReview: parseBoolean(env.POST_EMPTY_REVIEW, false),
    requestReviewerOnEnqueue: parseBoolean(env.GITHUB_REQUEST_REVIEWER_ON_ENQUEUE, false),
    pullRequestActions,
    maxInlineComments: Math.max(0, parseInteger(env.MAX_INLINE_COMMENTS, 12)),
    guidedReviewDiagnosisGraceMs: Math.min(15 * 60_000, Math.max(0, parseInteger(env.GUIDED_REVIEW_DIAGNOSIS_GRACE_MS, 120_000))),
    reconcileMinConfidence: clamp01(env.RECONCILE_MIN_CONFIDENCE, 0.7),
    uiPassword: env.UI_PASSWORD?.trim() || env.MAOMAO_UI_PASSWORD?.trim() || "",
    uiSessionSecret: env.UI_SESSION_SECRET?.trim() || env.MAOMAO_UI_SESSION_SECRET?.trim() || "",
    oauthClientId: env.GITHUB_OAUTH_CLIENT_ID?.trim() || "",
    oauthClientSecret: env.GITHUB_OAUTH_CLIENT_SECRET?.trim() || "",
    adminGithubIds: parseIdList(env.MAOMAO_ADMIN_GITHUB_IDS, "MAOMAO_ADMIN_GITHUB_IDS"),
    uiLocalLogin: parseBoolean(env.UI_LOCAL_LOGIN, false),
    publicUrl: env.MAOMAO_PUBLIC_URL?.trim().replace(/\/+$/, "") || "",
    modelCatalog: parseCsv(env.MODEL_CATALOG),
    issueCreationEnabled: parseBoolean(env.GITHUB_ISSUE_CREATION_ENABLED, false),
    branding,
    uiFlavor: branding.copyFlavor,
    reviewAllowApprove: parseBoolean(env.GITHUB_REVIEW_ALLOW_APPROVE, false),
    reviewAllowRequestChanges: parseBoolean(env.GITHUB_REVIEW_ALLOW_REQUEST_CHANGES, false),
    reviewRequestChangesMinSeverity: parseSeverity(
      env.GITHUB_REVIEW_REQUEST_CHANGES_MIN_SEVERITY,
      "blocker",
      "GITHUB_REVIEW_REQUEST_CHANGES_MIN_SEVERITY",
    ),
    reviewApproveMaxSeverity: env.GITHUB_REVIEW_APPROVE_MAX_SEVERITY?.trim()
      ? parseSeverity(env.GITHUB_REVIEW_APPROVE_MAX_SEVERITY, "low", "GITHUB_REVIEW_APPROVE_MAX_SEVERITY")
      : null,
    reviewRoundCap: Math.max(0, parseInteger(env.GITHUB_REVIEW_ROUND_CAP, 3)),
    allowedGithubAccountIds: parseIdList(env.ALLOWED_GITHUB_ACCOUNT_IDS, "ALLOWED_GITHUB_ACCOUNT_IDS"),
    allowedGithubRepositoryIds: parseIdList(env.ALLOWED_GITHUB_REPOSITORY_IDS, "ALLOWED_GITHUB_REPOSITORY_IDS"),
    overrideAuthors: parseCsv(env.MAOMAO_OVERRIDE_AUTHORS).map((login) => login.toLowerCase()),
    stackCommandAuthors: parseCsv(env.MAOMAO_STACK_AUTHORS).map((login) => login.toLowerCase()),
    maxDiffBytes: clamp(parseInteger(env.MAX_DIFF_BYTES, 1_048_576), 0, 50 * 1024 * 1024),
    repoRateLimitPerWindow: Math.max(0, parseInteger(env.REPO_RATE_LIMIT_PER_WINDOW, 6)),
    repoRateWindowMs: Math.max(0, parseInteger(env.REPO_RATE_WINDOW_MS, 60 * 60 * 1000)),
    stackTokenCap: Math.max(0, parseInteger(env.STACK_TOKEN_CAP, 10_000_000)),
    forgeKey: loadForgeKey(env),
    trustedChecks: {
      repoUrl: env.MAOMAO_TRUSTED_CHECKS_REPO_URL?.trim() || "",
      localPath: env.MAOMAO_TRUSTED_CHECKS_PATH?.trim() || "",
      revision: env.MAOMAO_TRUSTED_CHECKS_REVISION?.trim().toLowerCase() || "",
      allowUnsafeLocal: parseBoolean(env.MAOMAO_TRUSTED_CHECKS_ALLOW_UNSAFE_LOCAL, false),
    },
    gitlabBootstrap: parseGitLabBootstrap(env),
    chat: {
      enabled: parseBoolean(env.MAOMAO_EXPLAIN_ENABLED, false),
      model: env.MAOMAO_EXPLAIN_MODEL?.trim() || "",
      maxMessages: clamp(parseInteger(env.MAOMAO_EXPLAIN_MAX_MESSAGES, 20), 1, 200),
      maxCostUsd: Math.max(0, parseNumber(env.MAOMAO_EXPLAIN_MAX_COST_USD, 1)),
      timeoutMs: clamp(parseInteger(env.MAOMAO_EXPLAIN_TIMEOUT_MS, 180_000), 5_000, 600_000),
    },
    brief: {
      cacheEnabled: parseBoolean(env.MAOMAO_BRIEF_CACHE_ENABLED, true),
    },
  };
}

/**
 * The MVP single-connection GitLab bootstrap. Only complete configurations
 * count: a partial set is far more likely a typo than an intent, and a
 * connection without a webhook secret cannot receive events.
 */
function parseGitLabBootstrap(env: NodeJS.ProcessEnv): Config["gitlabBootstrap"] {
  const baseUrl = env.GITLAB_BASE_URL?.trim();
  const token = env.GITLAB_TOKEN?.trim();
  const webhookSecret = env.GITLAB_WEBHOOK_SECRET?.trim();
  if (!baseUrl && !token && !webhookSecret) return undefined;
  const set = [baseUrl, token, webhookSecret].filter(Boolean).length;
  if (set < 3) {
    throw new Error("GITLAB_BASE_URL, GITLAB_TOKEN, and GITLAB_WEBHOOK_SECRET must be set together");
  }
  return { baseUrl: baseUrl!, token: token!, webhookSecret: webhookSecret! };
}

export function assertRuntimeConfig(
  config: Config,
  forgeState: { forgeConnections: number; gitlabBootstrap: boolean } = {
    forgeConnections: 0,
    gitlabBootstrap: Boolean(config.gitlabBootstrap),
  },
): void {
  // The GitHub App is only mandatory while it is the only forge that could
  // receive events: a GitLab-only deployment (persisted connections or the
  // env bootstrap) boots without GitHub credentials. Operator OAuth login
  // still requires them below, since it is GitHub-based.
  const hasForgePath = forgeState.forgeConnections > 0 || forgeState.gitlabBootstrap;
  const missing: string[] = [];
  if (!hasForgePath) {
    if (!config.github.appId) missing.push("GITHUB_APP_ID");
    if (!config.github.privateKey) missing.push("GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH");
    if (!config.github.webhookSecret) missing.push("GITHUB_WEBHOOK_SECRET");
  }
  if (missing.length > 0) {
    throw new Error(`Missing required configuration: ${missing.join(", ")}`);
  }
  if (config.reviewers.length === 0) {
    throw new Error("At least one reviewer role is required");
  }
  if (config.opencode.timeoutMs <= 0) {
    throw new Error("OPENCODE_TIMEOUT_MS must be a positive number of milliseconds");
  }
  if (config.routing.mode === "model" && !config.routing.model && !config.opencode.reviewerModel) {
    throw new Error("REVIEWER_ROUTING=model requires OPENCODE_ROUTER_MODEL or OPENCODE_REVIEWER_MODEL");
  }
  if (config.poisonAlert.internal.enabled && !config.poisonAlert.internal.model) {
    throw new Error("POISON_ALERT_INTERNAL_ENABLED requires POISON_ALERT_INTERNAL_MODEL");
  }
  const trustedSource = Boolean(config.trustedChecks.repoUrl || config.trustedChecks.localPath);
  if (trustedSource && !/^[0-9a-f]{40}$/.test(config.trustedChecks.revision)) {
    throw new Error("Trusted checks require MAOMAO_TRUSTED_CHECKS_REVISION to be a full commit SHA");
  }
  if (config.trustedChecks.repoUrl && config.trustedChecks.localPath) {
    throw new Error("Set either MAOMAO_TRUSTED_CHECKS_REPO_URL or MAOMAO_TRUSTED_CHECKS_PATH, not both");
  }
  const passwordSet = Boolean(config.uiPassword);
  const secretSet = Boolean(config.uiSessionSecret);
  if (passwordSet && !secretSet) {
    throw new Error("UI_PASSWORD requires UI_SESSION_SECRET (or unset both, for an open local UI)");
  }
  const oauthIdSet = Boolean(config.oauthClientId);
  const oauthSecretSet = Boolean(config.oauthClientSecret);
  if (oauthIdSet !== oauthSecretSet) {
    throw new Error("Set both GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET (or neither)");
  }
  if (oauthIdSet) {
    if (!secretSet) {
      throw new Error("GitHub OAuth requires UI_SESSION_SECRET for session signing");
    }
    if (config.adminGithubIds.length === 0) {
      throw new Error("GitHub OAuth requires MAOMAO_ADMIN_GITHUB_IDS (numeric GitHub user ids)");
    }
    if (!config.publicUrl) {
      throw new Error("GitHub OAuth requires MAOMAO_PUBLIC_URL to build the exact callback URL");
    }
  }
  if (config.uiLocalLogin && (!passwordSet || !secretSet)) {
    throw new Error("UI_LOCAL_LOGIN requires both UI_PASSWORD and UI_SESSION_SECRET");
  }
  if ((forgeState.forgeConnections > 0 || forgeState.gitlabBootstrap) && !config.forgeKey) {
    throw new Error("Forge connections require MAOMAO_FORGE_KEY (64 hex chars) or MAOMAO_FORGE_KEY_FILE");
  }
}

export function githubSecrets(config: Config): string[] {
  return [config.github.privateKey, config.github.webhookSecret, config.oauthClientSecret].filter(
    (value) => value.length >= 4,
  );
}

function clamp01(value: string | undefined, fallback: number): number {
  if (value == null || value === "") return fallback;
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}
