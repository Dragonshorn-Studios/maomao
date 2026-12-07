import { randomUUID } from "node:crypto";
import type { SqliteDb } from "../db.js";
import type { CancelReason, JobState, ReviewerState } from "../config.js";
import { JOBS_PAGE_SIZE_DEFAULT, JOBS_PAGE_SIZE_MAX, LIVE_JOB_STATES, TERMINAL_JOB_STATES } from "../config.js";
import type { ForgeCheckConclusion, ForgeCheckStatus, ForgeScope, WebhookDeliveryContext } from "../forge/types.js";
import { IGNORED_RESULT_PREFIX, normalizeScope } from "../forge/types.js";
import {
  countDistinctPublishedShas,
  latestPublishedHeadSha,
  reviewRoundStateFromCount,
  type ReviewRoundState,
} from "./review-rounds.js";
import type { FindingPublicationSurface, FindingRow, FindingStatus } from "../findings/types.js";
import { nowIso } from "../util.js";
import { stackDedupPrefix } from "../stacks/commands.js";
import { publish } from "../events.js";
import { emitJobSummary, type JobSummaryOptions } from "./summary.js";
import { exportEventCounter, exportTerminalJobMetrics } from "../telemetry/metrics.js";
import { exportTerminalJobTraces } from "../telemetry/traces.js";
import { emitAppLog, type AppLogFields } from "../telemetry/app-log.js";
import type { TelemetrySettingsStore, TelemetrySharedConfig } from "../telemetry/settings.js";
import { resolveChannelUrl } from "../telemetry/settings.js";
import { ReviewConfigStore } from "../config-revisions.js";
import { PromptRevisionStore } from "../prompt-revisions.js";
import { GuidedReviewStore } from "../guided/store.js";
import { GuidedAttentionStore } from "../guided/attention.js";

/** Every job type the queue can hold — the single source of truth for the
 * union. Runtime validation and queue-family definitions derive from this
 * list so a new type can never compile while validation silently drops it. */
export const JOB_TYPES = ["pr_review", "health_scan", "repo_brief", "stack_review", "merge_group_check"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export interface JobRow {
  id: number;
  repo_full_name: string;
  repo_owner: string;
  repo_name: string;
  installation_id: number;
  /** Forge identity of the connection this job belongs to (issue #18). */
  provider: string;
  provider_instance: string;
  /** Connection binding for non-GitHub forges; null for the env-configured GitHub App. */
  forge_connection_id: string | null;
  github_account_id: number | null;
  github_repository_id: number | null;
  pr_number: number;
  pr_title: string;
  pr_body: string;
  pr_html_url: string;
  pr_author: string;
  base_sha: string;
  head_sha: string;
  base_ref: string;
  head_ref: string;
  webhook_delivery_id: string | null;
  webhook_event: string | null;
  state: JobState;
  failure_reason: string | null;
  workspace_path: string | null;
  github_review_id: string | null;
  github_review_url: string | null;
  review_event: string | null;
  review_event_reason: string | null;
  aggregator_fallback: number | null;
  cancelled_reason: CancelReason | null;
  cancelled_by: string | null;
  profile_revision_id: number | null;
  job_type: JobType;
  /** "full" runs the specialist pipeline; "verify" only reconciles open findings (issue #123). */
  review_mode: "full" | "verify" | "carried";
  scan_branch: string | null;
  /** Repo-brief payload (TOC + persisted file fragments), JSON; null for other job types. */
  brief_json: string | null;
  /** GitHub merge-group payload subset (participant PRs/SHAs), JSON; null for other job types. */
  merge_group_json: string | null;
  /**
   * Dedup discriminator for the jobs UNIQUE key: '' for PR reviews and scans
   * (one job per repo+PR+SHA), a per-request nonce for repo briefs — every
   * confirmed brief is its own job and repeats hit repo_brief_cache instead.
   */
  dedup_key: string;
  aggregator_raw: string | null;
  aggregator_normalized: string | null;
  aggregator_model: string | null;
  aggregator_provider: string | null;
  aggregator_state: ReviewerState;
  aggregator_started_at: string | null;
  aggregator_finished_at: string | null;
  aggregator_duration_ms: number | null;
  aggregator_first_output_ms: number | null;
  aggregator_prompt_tokens: number | null;
  aggregator_completion_tokens: number | null;
  aggregator_cost: number | null;
  aggregator_reasoning_tokens: number | null;
  aggregator_cache_read_tokens: number | null;
  aggregator_cache_write_tokens: number | null;
  aggregator_total_tokens: number | null;
  aggregator_usage_complete: number | null;
  aggregator_usage_warning: string | null;
  reconciliation_json: string | null;
  risk_profile: string | null;
  risk_reason: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  routing_state: string | null;
  routing_mode: string | null;
  routing_profile: string | null;
  routing_reason: string | null;
  routing_confidence: number | null;
  routing_signals: string | null;
  routing_reviewers: string | null;
  routing_source: string | null;
  routing_model: string | null;
  routing_provider: string | null;
  routing_raw: string | null;
  routing_prompt_tokens: number | null;
  routing_completion_tokens: number | null;
  routing_cost: number | null;
  routing_total_tokens: number | null;
  routing_usage_complete: number | null;
  routing_usage_warning: string | null;
  routing_duration_ms: number | null;
  routing_first_output_ms: number | null;
  internal_escalation_state: string | null;
  internal_escalation_reason: string | null;
  internal_escalation_model: string | null;
  internal_escalation_provider: string | null;
  internal_escalation_raw: string | null;
  internal_escalation_normalized: string | null;
  internal_escalation_prompt_tokens: number | null;
  internal_escalation_completion_tokens: number | null;
  internal_escalation_cost: number | null;
  internal_escalation_total_tokens: number | null;
  internal_escalation_usage_complete: number | null;
  internal_escalation_usage_warning: string | null;
  internal_escalation_duration_ms: number | null;
  internal_escalation_first_output_ms: number | null;
  internal_escalation_alert_cleared: number | null;
  external_dispatch_status: string | null;
  external_dispatch_reason: string | null;
  external_dispatch_targets: string | null;
  external_dispatch_error: string | null;
  budget_exceeded_warning: string | null;
  escalation_id: string | null;
  poison_alert_policy: string | null;
  manual_escalate_requested: number | null;
  /** Bumped by retryFailedReviewers — discriminates terminal summary lines per attempt. */
  retry_count: number;
}

export interface CheckPublicationKey {
  provider: string;
  providerInstance: string;
  repoFullName: string;
  prNumber: number;
  headSha: string;
  name: string;
}

export interface CheckPublicationRow {
  id: number;
  provider: string;
  provider_instance: string;
  repo_full_name: string;
  pr_number: number;
  head_sha: string;
  name: string;
  external_id: string;
  job_id: number | null;
  status: string;
  conclusion: string | null;
  native_id: string | null;
  native_url: string | null;
  details_url: string | null;
  title: string;
  summary: string;
  publish_error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

export interface TrustedCheckResultRow {
  id: number;
  provider: string;
  provider_instance: string;
  repo_full_name: string;
  pr_number: number;
  head_sha: string;
  job_id: number | null;
  name: string;
  status: string;
  conclusion: string;
  scanner_name: string;
  scanner_version: string | null;
  revision: string;
  findings_json: string;
  diagnostics: string;
  duration_ms: number;
  created_at: string;
  updated_at: string;
}

export interface ReviewerRunRow {
  id: number;
  job_id: number;
  role: string;
  title: string;
  model: string | null;
  provider: string | null;
  state: ReviewerState;
  attempt: number;
  raw_output: string | null;
  normalized_json: string | null;
  validation_error: string | null;
  stdout: string | null;
  stderr: string | null;
  exit_code: number | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  usage_complete: number | null;
  prompt_revision_id: number | null;
  usage_warning: string | null;
  /** Spawn → first OpenCode stdout event (cold start + TTFT), null if never emitted. */
  first_output_ms: number | null;
}

export interface JobLogRow {
  id: number;
  job_id: number;
  reviewer_run_id: number | null;
  level: string;
  message: string;
  created_at: string;
}

export interface RepoPauseRow {
  id: number;
  provider: string;
  provider_instance: string;
  repo_full_name: string;
  actor: string;
  created_at: string;
  expires_at: string;
  ended_at: string | null;
  ended_by: string | null;
}

export interface GlobalPauseRow {
  id: number;
  actor: string;
  created_at: string;
  ended_at: string | null;
  ended_by: string | null;
}

export interface StackDeclarationRow {
  id: number;
  provider: string;
  provider_instance: string;
  repo_full_name: string;
  stack_id: string;
  pr_number: number;
  position: number;
  expected_count: number;
  actor: string;
  comment_id: string | null;
  created_at: string;
}

export interface StackStartRow {
  id: number;
  provider: string;
  provider_instance: string;
  repo_full_name: string;
  stack_id: string;
  pr_number: number;
  actor: string;
  comment_id: string | null;
  created_at: string;
}

export interface StackMemberRow {
  id: number;
  job_id: number;
  position: number;
  pr_number: number;
  base_ref: string;
  head_ref: string;
  base_sha: string;
  head_sha: string;
  member_job_id: number | null;
  state: string;
}

/** Member-rail resolution for delegated coverage: the covering job's outcome is the member's. */
export function coveredMemberOutcome(jobState: string | undefined): "done" | "skipped" {
  return jobState === "completed" ? "done" : "skipped";
}

export interface NewJobInput {
  repoFullName: string;
  repoOwner: string;
  repoName: string;
  installationId: number;
  /** Forge identity; defaults to the env-configured GitHub connection. */
  provider?: string;
  providerInstance?: string;
  forgeConnectionId?: string | null;
  githubAccountId?: number;
  githubRepositoryId?: number;
  prNumber: number;
  prTitle: string;
  prBody: string;
  prHtmlUrl: string;
  prAuthor: string;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  webhookDeliveryId?: string;
  webhookEvent?: string;
  reviewers: { role: string; title: string; model?: string }[];
  jobType?: JobType;
  /** Only meaningful for pr_review jobs; other types ignore it. */
  reviewMode?: "full" | "verify";
  scanBranch?: string | null;
  /** Serialized participant metadata for merge_group_check jobs. */
  mergeGroupJson?: string | null;
  /** Dedup discriminator inside the jobs UNIQUE; repo_brief overrides this with a nonce. */
  dedupKey?: string;
  /** stack_review members. When provided, they are inserted in the same
   * transaction as the job row, so a stack job is never claimable without
   * its members. Ignored when enqueue dedups onto an existing queued job —
   * callers repin those instead (repinQueuedStackJob). */
  stackMembers?: { position: number; prNumber: number; baseRef: string; headRef: string; baseSha: string; headSha: string }[];
}

/**
 * Dedup-key namespace for terminal member rows moved aside by
 * `retireJobDedupKey`: '' stays the live, shared identity covered by dedup
 * and head-move supersession; `stack-member-retired:*` marks a dead row that
 * no longer claims the slot. Pipeline callers build keys through this so the
 * convention lives next to the store that interprets it.
 */
export function retiredMemberDedupKey(stackJobId: number, prNumber: number, attempt: number): string {
  return `stack-member-retired:${stackJobId}:${prNumber}:${attempt}`;
}

export interface GuidedInboxPullRow {
  provider: string;
  provider_instance: string;
  repo_full_name: string;
  pr_number: number;
  installation_id: number;
  github_account_id: number | null;
  github_repository_id: number | null;
  title: string;
  author: string;
  url: string;
  base_sha: string;
  head_sha: string;
  draft: number;
  state: string;
  review_requested: number | null;
  pull_updated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface GuidedInboxPullInput {
  installationId: number;
  githubAccountId?: number;
  githubRepositoryId?: number;
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  prHtmlUrl: string;
  prAuthor: string;
  baseSha: string;
  headSha: string;
  draft: boolean;
  state: string;
  pullUpdatedAt?: string;
  reviewRequested?: boolean;
}

export interface EnqueueResult {
  job: JobRow;
  created: boolean;
  skippedReason?: string;
  staleJobIds: number[];
}

export interface WebhookDeliveryRow {
  provider: string;
  provider_instance: string;
  delivery_id: string;
  event: string;
  action: string | null;
  repo_full_name: string | null;
  actor: string | null;
  result: string;
  /** 1 when the result carries IGNORED_RESULT_PREFIX — observational rows
   * that never claim the dedup slot. Read the column, never the prefix. */
  ignored: number;
  created_at: string;
}

export interface EscalationDispatchRow {
  id: number;
  escalation_id: string;
  job_id: number;
  provider: string;
  instance: string;
  repo_full_name: string;
  pr_number: number;
  head_sha: string;
  policy: string;
  target_key: string;
  target_type: string;
  status: string;
  detail: string | null;
  created_at: string;
  updated_at: string;
}

// Non-terminal = claimed-to-be-running states plus queued. Derived, never
// hand-copied: crash recovery, reset, retry guards, and cancellation all scope
// to exactly these states via ACTIVE_STATES_SQL.
const ACTIVE_JOB_STATES: readonly JobState[] = ["queued", ...LIVE_JOB_STATES];

// Single source of truth for "non-terminal": crash recovery, reset, retry guards,
// and cancellation all scope to exactly these states.
const ACTIVE_STATES_SQL = ACTIVE_JOB_STATES.map((state) => `'${state}'`).join(", ");

// Sentinel thrown inside retryFailedReviewers' transaction to roll the whole
// retry back when a reviewer-run guard misses mid-transaction.
class RunGuardMiss extends Error {}

// Claimed-to-be-running states only (no 'queued'): the stack enqueue stales an
// in-flight run on the same membership key so its abort propagates (issue #131).
const LIVE_STATES_SQL = LIVE_JOB_STATES.map((state) => `'${state}'`).join(", ");

// Terminal states, derived from the same constant the pipeline reconciles on.
const TERMINAL_STATES_SQL = TERMINAL_JOB_STATES.map((state) => `'${state}'`).join(", ");

// The non-stack dedup slot's WHERE clause — enqueue's exact-match lookup and
// completedReviewAtHead must agree on these coordinates or the free-reuse
// exemption drifts from what dedup actually lands on (issue #136).
const NON_STACK_DEDUP_PREDICATE =
  "provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha = ? AND job_type = ? AND dedup_key = ?";

const TERMINAL_SKIP_REQUEUE: JobState[] = [
  "completed",
  "publishing",
  "queued",
  "preparing",
  "reconciling",
  "routing",
  "reviewing",
  "aggregating",
  "sniffing",
];

const JOB_PATCH_KEYS = new Set<string>([
  "failure_reason",
  "review_event",
  "review_mode",
  "review_event_reason",
  "aggregator_fallback",
  "workspace_path",
  "github_review_id",
  "github_review_url",
  "aggregator_raw",
  "aggregator_normalized",
  "aggregator_model",
  "aggregator_provider",
  "aggregator_state",
  "aggregator_started_at",
  "aggregator_finished_at",
  "aggregator_duration_ms",
  "aggregator_first_output_ms",
  "aggregator_prompt_tokens",
  "aggregator_completion_tokens",
  "aggregator_cost",
  "aggregator_reasoning_tokens",
  "aggregator_cache_read_tokens",
  "aggregator_cache_write_tokens",
  "aggregator_total_tokens",
  "aggregator_usage_complete",
  "aggregator_usage_warning",
  "routing_state",
  "routing_mode",
  "routing_profile",
  "routing_reason",
  "routing_confidence",
  "routing_signals",
  "routing_reviewers",
  "routing_source",
  "routing_model",
  "routing_provider",
  "routing_raw",
  "routing_prompt_tokens",
  "routing_completion_tokens",
  "routing_cost",
  "routing_total_tokens",
  "routing_usage_complete",
  "routing_usage_warning",
  "routing_duration_ms",
  "routing_first_output_ms",
  "internal_escalation_state",
  "internal_escalation_reason",
  "internal_escalation_model",
  "internal_escalation_provider",
  "internal_escalation_raw",
  "internal_escalation_normalized",
  "internal_escalation_prompt_tokens",
  "internal_escalation_completion_tokens",
  "internal_escalation_cost",
  "internal_escalation_total_tokens",
  "internal_escalation_usage_complete",
  "internal_escalation_usage_warning",
  "internal_escalation_duration_ms",
  "internal_escalation_first_output_ms",
  "internal_escalation_alert_cleared",
  "external_dispatch_status",
  "external_dispatch_reason",
  "external_dispatch_targets",
  "external_dispatch_error",
  "budget_exceeded_warning",
  "escalation_id",
  "poison_alert_policy",
  "manual_escalate_requested",
  "reconciliation_json",
  "risk_profile",
  "risk_reason",
  "brief_json",
]);

export class JobStore {
  /** Versioned review-profile configuration over the same database. */
  readonly configs: ReviewConfigStore;
  /** Versioned specialist prompts, fixtures, and evaluations over the same database. */
  readonly prompts: PromptRevisionStore;
  /** Actor-private Guided Review drafts over the same database. */
  readonly guidedReview: GuidedReviewStore;
  /** Exact-SHA human attention/delegation decisions for Guided Review. */
  readonly guidedAttention: GuidedAttentionStore;

  constructor(
    private readonly db: SqliteDb,
    modelCatalog: string[] = [],
    /**
     * emitJobSummaries: opt-in — production (src/index.ts) passes true.
     * Off by default so synthetic/fixture stores (the demo UI, tests, any
     * future harness) never write telemetry lines or POST to an
     * OPENOBSERVE_LOGS_URL exported in the surrounding shell.
     */
    private readonly opts: { emitJobSummaries?: boolean; telemetry?: TelemetrySettingsStore } = {},
  ) {
    this.configs = new ReviewConfigStore(db, modelCatalog);
    this.prompts = new PromptRevisionStore(db);
    this.guidedReview = new GuidedReviewStore(db);
    this.guidedAttention = new GuidedAttentionStore(db);
  }

  enqueue(input: NewJobInput & { profileRevisionId?: number }): EnqueueResult {
    const createdAt = nowIso();
    const staleJobIds: number[] = [];
    // Pre-transition rows per staled job: only rows that were live or queued
    // *transition* into 'stale' — already-terminal rows are only relabeled for
    // history and must not emit a second job-summary line (issue #139). The
    // full row is kept so emission reports the in-transaction snapshot.
    const staleRows = new Map<number, JobRow>();
    // Same snapshot for reviewer runs: a retry/reset landing between commit
    // and emission can't pair the terminal row with already-reset usage.
    const staleRuns = new Map<number, ReviewerRunRow[]>();
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });

    const jobType = input.jobType ?? "pr_review";
    // Repo briefs are per-request jobs: a fresh nonce keeps every confirmed
    // brief distinct, and identical repeats are served by repo_brief_cache.
    // Stack reviews dedup on a membership key `stack:<id>@<prs>` (issue #131):
    // a push with unchanged membership lands on the same job, a membership
    // change supersedes it.
    const dedupKey = jobType === "repo_brief" ? randomUUID() : (input.dedupKey ?? "");

    // BEGIN IMMEDIATE for every emission-path write transaction: take the
    // write lock up front so a hypothetical second writer gets busy_timeout
    // instead of a deferred-read SQLITE_BUSY_SNAPSHOT mid-sweep.
    const result = this.db.transaction(() => {
      // Briefs are pinned to an immutable SHA, so a newer SHA can never stale
      // one — and marking an in-flight brief stale would abort it mid-run.
      // dedup_key joins the stale scope so two stacks sharing a top PR never
      // abort each other ('' preserves the pr_review/scan behavior).
      if (jobType === "stack_review") {
        // Stack-job identity is membership, not the SHA vector (issue #131):
        // a mid/tip push lands on the same dedup key, so an in-flight run on
        // that key is staled here for the caller to abort — its replacement
        // is the INSERT below. Queued rows survive for the dedup hit (they
        // are re-pinned in place), terminal rows stay untouched as history.
        const stale = this.db
          .prepare(
            `SELECT * FROM jobs
             WHERE provider = ? AND provider_instance = ? AND repo_full_name = ?
               AND job_type = 'stack_review' AND dedup_key = ? AND state IN (${LIVE_STATES_SQL})`,
          )
          .all(scope.provider, scope.instance, input.repoFullName, dedupKey) as JobRow[];
        const staled = stale.length
          ? (this.db
              .prepare(
                `UPDATE jobs
                 SET state = 'stale', updated_at = ?, finished_at = COALESCE(finished_at, ?)
                 WHERE id IN (${stale.map(() => "?").join(", ")}) AND state IN (${LIVE_STATES_SQL})
                 RETURNING id`,
              )
              .all(createdAt, createdAt, ...stale.map((row) => row.id)) as { id: number }[])
          : [];
        // Only rows the guarded UPDATE actually transitioned get aborted/emitted.
        const transitionedIds = new Set(staled.map((row) => row.id));
        staleJobIds.push(...transitionedIds);
        // Retire before snapshotting so emitted runs carry their post-retirement
        // state — a run mid-flight at stale time must not read as still running.
        this.retireReviewerRuns([...transitionedIds], "stale");
        for (const row of stale) {
          staleRows.set(row.id, row);
          if (transitionedIds.has(row.id) && ACTIVE_JOB_STATES.includes(row.state)) {
            staleRuns.set(row.id, this.listReviewerRuns(row.id));
          }
        }
        // Dead same-key rows at this head would collide with the recheck row
        // on the jobs UNIQUE — move their dedup key aside (the
        // `stack-retired:` namespace never claims stack identity back).
        this.db
          .prepare(
            `UPDATE jobs SET dedup_key = 'stack-retired:' || id, updated_at = ?
             WHERE provider = ? AND provider_instance = ? AND repo_full_name = ?
               AND job_type = 'stack_review' AND dedup_key = ? AND head_sha = ?
               AND state NOT IN (${ACTIVE_STATES_SQL})`,
          )
          .run(nowIso(), scope.provider, scope.instance, input.repoFullName, dedupKey, input.headSha);
      } else if (jobType !== "repo_brief") {
        const stale = this.db
          .prepare(
            `SELECT * FROM jobs
             WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha != ?
               AND job_type = ? AND dedup_key = ? AND state NOT IN ('stale', 'cancelled')`,
          )
          .all(scope.provider, scope.instance, input.repoFullName, input.prNumber, input.headSha, jobType, dedupKey) as JobRow[];
        const staledIds = stale.length
          ? new Set(
              (this.db
                .prepare(
                  `UPDATE jobs
                   SET state = 'stale', updated_at = ?, finished_at = COALESCE(finished_at, ?)
                   WHERE id IN (${stale.map(() => "?").join(", ")}) AND state NOT IN ('stale', 'cancelled')
                   RETURNING id`,
                )
                .all(createdAt, createdAt, ...stale.map((row) => row.id)) as { id: number }[]).map((row) => row.id),
            )
          : new Set<number>();
        // Only rows the guarded UPDATE actually transitioned get aborted/emitted.
        staleJobIds.push(...staledIds);
        // Retire before snapshotting (same reason as the stack branch above).
        this.retireReviewerRuns([...staledIds], "stale");
        for (const row of stale) {
          if (staledIds.has(row.id)) {
            this.resolveStackMemberCoverage(row.id, "stale");
            if (ACTIVE_JOB_STATES.includes(row.state)) staleRuns.set(row.id, this.listReviewerRuns(row.id));
          }
          staleRows.set(row.id, row);
        }
      }

      const existing = this.db
        .prepare(
          jobType === "stack_review"
            ? // Membership key + queued state: only a still-waiting job dedups —
              // anything else gets a fresh row on the same key.
              `SELECT * FROM jobs WHERE provider = ? AND provider_instance = ? AND repo_full_name = ?
               AND job_type = 'stack_review' AND dedup_key = ? AND state = 'queued'`
            : `SELECT * FROM jobs WHERE ${NON_STACK_DEDUP_PREDICATE}`,
        )
        .get(
          ...(jobType === "stack_review"
            ? [scope.provider, scope.instance, input.repoFullName, dedupKey]
            : [scope.provider, scope.instance, input.repoFullName, input.prNumber, input.headSha, jobType, dedupKey]),
        ) as JobRow | undefined;

      if (existing) {
        const skippedReason = skipReason(existing);
        return { job: existing, created: false, skippedReason, staleJobIds };
      }

      const insert = this.db
        .prepare(
          `INSERT INTO jobs (
            repo_full_name, repo_owner, repo_name, installation_id, provider, provider_instance, forge_connection_id,
            github_account_id, github_repository_id, pr_number,
            pr_title, pr_body, pr_html_url, pr_author, base_sha, head_sha, base_ref, head_ref,
            webhook_delivery_id, webhook_event, profile_revision_id, job_type, review_mode, scan_branch, merge_group_json, dedup_key, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          input.repoFullName,
          input.repoOwner,
          input.repoName,
          input.installationId,
          scope.provider,
          scope.instance,
          input.forgeConnectionId ?? null,
          input.githubAccountId ?? null,
          input.githubRepositoryId ?? null,
          input.prNumber,
          input.prTitle,
          input.prBody,
          input.prHtmlUrl,
          input.prAuthor,
          input.baseSha,
          input.headSha,
          input.baseRef,
          input.headRef,
          input.webhookDeliveryId ?? null,
          input.webhookEvent ?? null,
          input.profileRevisionId ?? this.configs.resolveProfileForRepo(input.repoFullName)?.id ?? null,
          jobType,
          input.reviewMode ?? "full",
          input.scanBranch ?? null,
          input.mergeGroupJson ?? null,
          dedupKey,
          createdAt,
          createdAt,
        );

      const jobId = Number(insert.lastInsertRowid);
      const reviewerInsert = this.db.prepare(
        `INSERT INTO reviewer_runs (job_id, role, title, model, state) VALUES (?, ?, ?, ?, 'queued')`,
      );
      for (const reviewer of input.reviewers) {
        reviewerInsert.run(jobId, reviewer.role, reviewer.title, reviewer.model ?? null);
      }
      // Same transaction as the job INSERT: a stack job row must never be
      // visible without its members (the queue worker fails it as member-less)
      // and a concurrent repin of this job can never race a separate insert
      // into duplicated stack_run_members rows.
      if (jobType === "stack_review" && input.stackMembers?.length) {
        this.insertStackMembers(jobId, input.stackMembers);
      }

      const job = this.getJob(jobId);
      if (!job) throw new Error("failed to load inserted job");
      return { job, created: true, staleJobIds };
    }).immediate();

    publish({ type: "jobs" });
    for (const id of staleJobIds) {
      publish({ type: "job", jobId: id });
      const pre = staleRows.get(id);
      if (pre && ACTIVE_JOB_STATES.includes(pre.state)) {
        // A claimed-running job's usage snapshot can still grow while the
        // caller aborts it — flag the line as a floor, not a final tally.
        this.emitTerminalSummary(id, {
          partialUsage: LIVE_JOB_STATES.includes(pre.state),
          job: { ...pre, state: "stale", finished_at: pre.finished_at ?? createdAt, updated_at: createdAt },
          runs: staleRuns.get(id),
        });
      }
    }
    if (result.job) publish({ type: "job", jobId: result.job.id });
    return result;
  }

  /**
   * Move a terminal job's dedup_key aside so a same-coordinates retry can
   * claim the shared slot. Stack member retries call this on the previous
   * attempt's job before re-enqueueing: the fresh row lands back on the
   * shared '' key, so webhook dedup and the head-move stale sweep keep
   * covering it. Terminal rows need no supersession, so only those are
   * rekeyed — the call is a no-op on a live job (returns false).
   */
  retireJobDedupKey(jobId: number, dedupKey: string): boolean {
    const row = this.db
      .prepare(`UPDATE jobs SET dedup_key = ?, updated_at = ? WHERE id = ? AND state NOT IN (${ACTIVE_STATES_SQL}) RETURNING id`)
      .get(dedupKey, nowIso(), jobId) as { id: number } | undefined;
    return row != null;
  }

  /**
   * Repo-brief cache (issue #89): the persisted brief payload (TOC + file
   * fragments) for one forge/repo pinned at one exact SHA. A new SHA is a
   * different key, so moved tips miss by construction; there is no cross-repo
   * or cross-forge bleed because the key carries all three identifiers.
   */
  getRepoBriefCache(
    provider: string,
    providerInstance: string,
    repoFullName: string,
    sha: string,
  ): { payload: string; created_at: string } | undefined {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(`SELECT payload, created_at FROM repo_brief_cache WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND sha = ?`)
      .get(scope.provider, scope.instance, repoFullName, sha) as { payload: string; created_at: string } | undefined;
  }

  putRepoBriefCache(provider: string, providerInstance: string, repoFullName: string, sha: string, payload: string): void {
    const scope = normalizeScope({ provider, instance: providerInstance });
    this.db
      .prepare(
        `INSERT OR REPLACE INTO repo_brief_cache (provider, provider_instance, repo_full_name, sha, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(scope.provider, scope.instance, repoFullName, sha, payload, nowIso());
  }

  /**
   * Timed automatic-review pause (issue #99). Durable and expiring: one
   * pause per repo at a time — creating a new one supersedes an active row
   * (operator "extend"), and expiry is checked on read so lapsed pauses
   * silently stop gating future webhooks.
   */
  createPause(input: {
    repoFullName: string;
    actor: string;
    durationMs: number;
    provider?: string;
    providerInstance?: string;
  }): RepoPauseRow {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    const now = nowIso();
    const expiresAt = new Date(Date.now() + input.durationMs).toISOString();
    this.db
      .prepare(
        `UPDATE repo_pauses SET ended_at = ?, ended_by = ?
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND ended_at IS NULL`,
      )
      .run(now, `${input.actor} (superseded)`, scope.provider, scope.instance, input.repoFullName);
    const insert = this.db
      .prepare(
        `INSERT INTO repo_pauses (provider, provider_instance, repo_full_name, actor, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(scope.provider, scope.instance, input.repoFullName, input.actor, now, expiresAt);
    return this.db.prepare(`SELECT * FROM repo_pauses WHERE id = ?`).get(insert.lastInsertRowid) as RepoPauseRow;
  }

  getActivePause(repoFullName: string, provider?: string, providerInstance?: string): RepoPauseRow | undefined {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM repo_pauses
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ?
           AND ended_at IS NULL AND expires_at > ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(scope.provider, scope.instance, repoFullName, nowIso()) as RepoPauseRow | undefined;
  }

  listActivePauses(): RepoPauseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM repo_pauses WHERE ended_at IS NULL AND expires_at > ? ORDER BY repo_full_name`,
      )
      .all(nowIso()) as RepoPauseRow[];
  }

  endPause(id: number, actor: string): boolean {
    const updated = this.db
      .prepare(`UPDATE repo_pauses SET ended_at = ?, ended_by = ? WHERE id = ? AND ended_at IS NULL`)
      .run(nowIso(), actor, id);
    return updated.changes > 0;
  }

  /**
   * Instance-wide review pause (operator "Pause reviews" switch). Durable and
   * indefinite: unlike repo_pauses there is no expiry — reviews resume only
   * when an operator ends it. One active row at a time; pausing while paused
   * supersedes the previous row so the audit trail records both actors.
   */
  setGlobalPause(actor: string): GlobalPauseRow {
    const now = nowIso();
    this.db
      .prepare(`UPDATE global_pauses SET ended_at = ?, ended_by = ? WHERE ended_at IS NULL`)
      .run(now, `${actor} (superseded)`);
    const insert = this.db
      .prepare(`INSERT INTO global_pauses (actor, created_at) VALUES (?, ?)`)
      .run(actor, now);
    return this.db.prepare(`SELECT * FROM global_pauses WHERE id = ?`).get(insert.lastInsertRowid) as GlobalPauseRow;
  }

  getGlobalPause(): GlobalPauseRow | undefined {
    return this.db
      .prepare(`SELECT * FROM global_pauses WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1`)
      .get() as GlobalPauseRow | undefined;
  }

  endGlobalPause(actor: string): boolean {
    const updated = this.db
      .prepare(`UPDATE global_pauses SET ended_at = ?, ended_by = ? WHERE ended_at IS NULL`)
      .run(nowIso(), actor);
    return updated.changes > 0;
  }

  /**
   * Records one stack member declaration (issue #99). Idempotent on an
   * identical repeat; fails closed on conflicting declarations so an
   * ambiguous stack is rejected before any model work.
   */
  upsertStackDeclaration(input: {
    repoFullName: string;
    stackId: string;
    prNumber: number;
    position: number;
    expectedCount: number;
    actor: string;
    commentId?: string;
    provider?: string;
    providerInstance?: string;
  }): { ok: true; created: boolean } | { ok: false; error: string } {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    const existing = this.db
      .prepare(
        `SELECT * FROM stack_declarations
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND stack_id = ? AND pr_number = ?`,
      )
      .get(scope.provider, scope.instance, input.repoFullName, input.stackId, input.prNumber) as StackDeclarationRow | undefined;
    if (existing) {
      if (existing.position === input.position && existing.expected_count === input.expectedCount) {
        return { ok: true, created: false };
      }
      return {
        ok: false,
        error: `PR #${input.prNumber} is already declared as issue ${existing.position} of ${existing.expected_count} in stack "${input.stackId}"`,
      };
    }
    const occupant = this.db
      .prepare(
        `SELECT pr_number FROM stack_declarations
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND stack_id = ? AND position = ?`,
      )
      .get(scope.provider, scope.instance, input.repoFullName, input.stackId, input.position) as { pr_number: number } | undefined;
    if (occupant && occupant.pr_number !== input.prNumber) {
      return {
        ok: false,
        error: `position ${input.position} in stack "${input.stackId}" is already declared by PR #${occupant.pr_number}`,
      };
    }
    this.db
      .prepare(
        `INSERT INTO stack_declarations (provider, provider_instance, repo_full_name, stack_id, pr_number, position, expected_count, actor, comment_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        scope.provider,
        scope.instance,
        input.repoFullName,
        input.stackId,
        input.prNumber,
        input.position,
        input.expectedCount,
        input.actor,
        input.commentId ?? null,
        nowIso(),
      );
    return { ok: true, created: true };
  }

  /**
   * Records a whole resolved member list atomically, reconciling it against
   * what the stack already knows. Unlike a manual "issue X of Y" declaration
   * the resolved branch layout is authoritative: members that left the chain
   * (merged, rebased out) lose their row, and surviving members have their
   * position and expected_count updated — so a stack that grew or shrank
   * re-resolves cleanly instead of deadlocking on the stored count.
   */
  recordStackDeclarations(input: {
    repoFullName: string;
    stackId: string;
    actor: string;
    members: { prNumber: number; position: number; expectedCount: number }[];
    provider?: string;
    providerInstance?: string;
  }): { ok: true; created: number } | { ok: false; error: string } {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    const memberPrs = new Set(input.members.map((m) => m.prNumber));
    let created = 0;
    const apply = this.db.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM stack_declarations
           WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND stack_id = ?`,
        )
        .all(scope.provider, scope.instance, input.repoFullName, input.stackId) as StackDeclarationRow[];
      for (const row of existing) {
        if (!memberPrs.has(row.pr_number)) {
          this.db.prepare(`DELETE FROM stack_declarations WHERE id = ?`).run(row.id);
        }
      }
      const byPr = new Map(existing.map((row) => [row.pr_number, row]));
      for (const member of input.members) {
        const row = byPr.get(member.prNumber);
        if (row) {
          if (row.position !== member.position || row.expected_count !== member.expectedCount) {
            this.db
              .prepare(`UPDATE stack_declarations SET position = ?, expected_count = ? WHERE id = ?`)
              .run(member.position, member.expectedCount, row.id);
          }
          continue;
        }
        this.db
          .prepare(
            `INSERT INTO stack_declarations (provider, provider_instance, repo_full_name, stack_id, pr_number, position, expected_count, actor, comment_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            scope.provider,
            scope.instance,
            input.repoFullName,
            input.stackId,
            member.prNumber,
            member.position,
            member.expectedCount,
            input.actor,
            null,
            nowIso(),
          );
        created += 1;
      }
    });
    try {
      apply();
      return { ok: true, created };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  listStackDeclarations(repoFullName: string, stackId: string, provider?: string, providerInstance?: string): StackDeclarationRow[] {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM stack_declarations
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND stack_id = ?
         ORDER BY position`,
      )
      .all(scope.provider, scope.instance, repoFullName, stackId) as StackDeclarationRow[];
  }

  /** Every stack a PR is declared in — infers the id on a bare "top of stack" trigger. */
  listStackDeclarationsForPull(repoFullName: string, prNumber: number, provider?: string, providerInstance?: string): StackDeclarationRow[] {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM stack_declarations
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?
         ORDER BY stack_id`,
      )
      .all(scope.provider, scope.instance, repoFullName, prNumber) as StackDeclarationRow[];
  }

  /**
   * Marks the bottom PR of a start/end stack (issue #99). One start per stack
   * id per repository: a repeat on the same PR is idempotent, on a different
   * PR it is a conflict so a uid can never quietly move stacks.
   */
  upsertStackStart(input: {
    repoFullName: string;
    stackId: string;
    prNumber: number;
    actor: string;
    commentId?: string;
    provider?: string;
    providerInstance?: string;
  }): { ok: true; created: boolean } | { ok: false; error: string } {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    const existing = this.db
      .prepare(
        `SELECT * FROM stack_starts
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND stack_id = ?`,
      )
      .get(scope.provider, scope.instance, input.repoFullName, input.stackId) as StackStartRow | undefined;
    if (existing) {
      if (existing.pr_number === input.prNumber) {
        return { ok: true, created: false };
      }
      return {
        ok: false,
        error: `stack "${input.stackId}" already starts at PR #${existing.pr_number} — pick a new id or reuse it for that stack`,
      };
    }
    this.db
      .prepare(
        `INSERT INTO stack_starts (provider, provider_instance, repo_full_name, stack_id, pr_number, actor, comment_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        scope.provider,
        scope.instance,
        input.repoFullName,
        input.stackId,
        input.prNumber,
        input.actor,
        input.commentId ?? null,
        nowIso(),
      );
    return { ok: true, created: true };
  }

  getStackStart(repoFullName: string, stackId: string, provider?: string, providerInstance?: string): StackStartRow | undefined {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM stack_starts
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND stack_id = ?`,
      )
      .get(scope.provider, scope.instance, repoFullName, stackId) as StackStartRow | undefined;
  }

  /** Start markers sitting on one PR — the lookup for a bare "end of stack". */
  listStackStarts(repoFullName: string, provider?: string, providerInstance?: string): StackStartRow[] {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM stack_starts
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ?`,
      )
      .all(scope.provider, scope.instance, repoFullName) as StackStartRow[];
  }

  listStackStartsForPull(repoFullName: string, prNumber: number, provider?: string, providerInstance?: string): StackStartRow[] {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM stack_starts
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?
         ORDER BY stack_id`,
      )
      .all(scope.provider, scope.instance, repoFullName, prNumber) as StackStartRow[];
  }

  /**
   * Supersedes still-open stack runs whose member vector differs from the
   * re-trigger's — the per-vector dedup key ('stack:<id>@<vector>') never
   * stale-matches them, so this marks them stale explicitly. Mirrors
   * enqueue's own stale step (every state but stale/cancelled), matching
   * both the legacy 'stack:<id>' key and the vector form so a queued job
   * from before the vector keys shipped is superseded too. The caller must
   * abort the returned ids so an in-flight run stops publishing reviews for
   * the superseded SHAs.
   */
  staleOpenStackJobs(repoFullName: string, stackId: string, exceptDedupKey: string, provider?: string, providerInstance?: string): number[] {
    const scope = normalizeScope({ provider, instance: providerInstance });
    const now = nowIso();
    // Snapshot + transition in one transaction so the pre-state map stays
    // accurate if the process model ever gains a second writer.
    const rows = this.db.transaction(() => {
      const stale = this.db
        .prepare(
          `SELECT * FROM jobs
           WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND job_type = 'stack_review'
             AND state NOT IN ('stale', 'cancelled')
             AND (dedup_key = ? OR dedup_key LIKE ? ESCAPE '\\') AND dedup_key != ?`,
        )
        .all(
          scope.provider,
          scope.instance,
          repoFullName,
          stackDedupPrefix(stackId),
          `${stackDedupPrefix(escapeLike(stackId))}@%`,
          exceptDedupKey,
        ) as JobRow[];
      const staledIds = new Set(
        stale.length
          ? (this.db
              .prepare(
                `UPDATE jobs SET state = 'stale', updated_at = ?, finished_at = COALESCE(finished_at, ?)
                 WHERE id IN (${stale.map(() => "?").join(", ")}) AND state NOT IN ('stale', 'cancelled')
                 RETURNING id`,
              )
              .all(now, now, ...stale.map((row) => row.id)) as { id: number }[]).map((row) => row.id)
          : [],
      );
      // Only rows the guarded UPDATE actually transitioned get aborted/emitted.
      const transitioned = stale.filter((row) => staledIds.has(row.id));
      this.retireReviewerRuns(transitioned.map((row) => row.id), "stale");
      // Run snapshot for the emitting rows (pre-state ACTIVE), captured in the
      // same transaction as the transition.
      const runs = new Map(
        transitioned
          .filter((row) => ACTIVE_JOB_STATES.includes(row.state))
          .map((row) => [row.id, this.listReviewerRuns(row.id)] as const),
      );
      return { transitioned, runs };
    }).immediate();
    const ids = rows.transitioned.map((r) => r.id);
    for (const row of rows.transitioned) {
      // Already-terminal rows are only relabeled — emitting them again would
      // double-count spend on the dashboards this stream feeds.
      if (ACTIVE_JOB_STATES.includes(row.state)) {
        this.emitTerminalSummary(row.id, {
          partialUsage: LIVE_JOB_STATES.includes(row.state),
          job: { ...row, state: "stale", finished_at: row.finished_at ?? now, updated_at: now },
          runs: rows.runs.get(row.id),
        });
      }
    }
    return ids;
  }

  /** A stack counts as resolved once any stack_review job exists for it —
   *  the signal resumeResolvedStack uses so undeclared stacks can't auto-run.
   *  Matches both `stack:<id>` (pre-vector keys) and `stack:<id>@<vec>`. */
  hasStackReview(repoFullName: string, stackId: string, provider?: string, providerInstance?: string): boolean {
    const scope = normalizeScope({ provider, instance: providerInstance });
    return !!this.db
      .prepare(
        `SELECT 1 FROM jobs
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND job_type = 'stack_review'
           AND (dedup_key = ? OR dedup_key LIKE ? ESCAPE '\\')
         LIMIT 1`,
      )
      .get(scope.provider, scope.instance, repoFullName, stackDedupPrefix(stackId), `stack:${escapeLike(stackId)}@%`);
  }

  /**
   * Newest completed pr_review for a pull request at a head other than
   * `headSha` — the "first completed pass" the stack cost path (issue #123)
   * checks before choosing verify-first over a full specialist re-run.
   */
  latestCompletedReviewAtOtherHead(
    repoFullName: string,
    prNumber: number,
    headSha: string,
    scope?: Partial<ForgeScope>,
  ): JobRow | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?
           AND job_type = 'pr_review' AND state = 'completed' AND head_sha != ?
         ORDER BY finished_at DESC, id DESC
         LIMIT 1`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, prNumber, headSha) as JobRow | undefined;
  }

  /**
   * Distinct published review rounds for a pull request in the current cycle.
   * A round is a completed (or later-staled) pr_review with a delivered review
   * id. Failed, cancelled, and unpublished jobs do not count.
   */
  listPublishedReviewRounds(
    repoFullName: string,
    prNumber: number,
    scope?: Partial<ForgeScope>,
  ): Array<{ id: number; headSha: string; state: string; githubReviewId: string | null; finishedAt: string | null }> {
    const resolved = normalizeScope(scope);
    const rows = this.db
      .prepare(
        `SELECT id, head_sha, state, github_review_id, finished_at
         FROM jobs
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?
           AND job_type = 'pr_review' AND github_review_id IS NOT NULL
           AND state IN ('completed', 'stale')
         ORDER BY id ASC`,
      )
      .all(resolved.provider, resolved.instance, repoFullName, prNumber) as Array<{
      id: number;
      head_sha: string;
      state: string;
      github_review_id: string | null;
      finished_at: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      headSha: row.head_sha,
      state: row.state,
      githubReviewId: row.github_review_id,
      finishedAt: row.finished_at,
    }));
  }

  getReviewCycle(
    repoFullName: string,
    prNumber: number,
    scope?: Partial<ForgeScope>,
  ): { cycle_started_at: string; cap_reached_at: string | null; reset_by: string | null; reset_at: string | null } | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(
        `SELECT cycle_started_at, cap_reached_at, reset_by, reset_at
         FROM pr_review_cycles
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, prNumber) as
      | { cycle_started_at: string; cap_reached_at: string | null; reset_by: string | null; reset_at: string | null }
      | undefined;
  }

  reviewRoundState(
    job: Pick<JobRow, "provider" | "provider_instance" | "repo_full_name" | "pr_number" | "id" | "head_sha">,
    cap: number,
  ): ReviewRoundState {
    const scope = { provider: job.provider, instance: job.provider_instance };
    const cycle = this.getReviewCycle(job.repo_full_name, job.pr_number, scope);
    const rounds = this.listPublishedReviewRounds(job.repo_full_name, job.pr_number, scope);
    const since = cycle?.reset_at ?? null;
    const latestSha = latestPublishedHeadSha(rounds, { excludeJobId: job.id, since });
    const counted = countDistinctPublishedShas(rounds, {
      excludeJobId: job.id,
      // Exclude the current SHA only when this job is a rerun of the latest
      // published head. Recycling an older SHA after N rounds must count.
      excludeHeadSha: latestSha === job.head_sha ? job.head_sha : undefined,
      // A human reset stamps reset_at; a later push must not start a new cycle.
      since,
    });
    return reviewRoundStateFromCount({
      shas: counted.shas,
      cap,
      persistedReached: Boolean(cycle?.cap_reached_at),
      resetAt: cycle?.reset_at ?? null,
      latestSha,
    });
  }

  markReviewCapReached(
    job: Pick<JobRow, "provider" | "provider_instance" | "repo_full_name" | "pr_number">,
    expectedResetAt: string | null = null,
  ): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO pr_review_cycles (
           provider, provider_instance, repo_full_name, pr_number, cycle_started_at, cap_reached_at, reset_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, provider_instance, repo_full_name, pr_number) DO UPDATE SET
           cap_reached_at = COALESCE(pr_review_cycles.cap_reached_at, excluded.cap_reached_at)
         WHERE ifnull(pr_review_cycles.reset_at, '') = ifnull(excluded.reset_at, '')`,
      )
      .run(
        job.provider,
        job.provider_instance,
        job.repo_full_name,
        job.pr_number,
        now,
        now,
        expectedResetAt,
      );
  }

  resetReviewCycle(
    job: Pick<JobRow, "provider" | "provider_instance" | "repo_full_name" | "pr_number">,
    actor: string,
  ): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO pr_review_cycles (
           provider, provider_instance, repo_full_name, pr_number,
           cycle_started_at, cap_reached_at, reset_by, reset_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(provider, provider_instance, repo_full_name, pr_number) DO UPDATE SET
           cycle_started_at = excluded.cycle_started_at,
           cap_reached_at = NULL,
           reset_by = excluded.reset_by,
           reset_at = excluded.reset_at`,
      )
      .run(job.provider, job.provider_instance, job.repo_full_name, job.pr_number, now, actor, now);
  }

  /**
   * Newest published review for a pull request at another head, including a
   * completed row later marked stale by the replacement head's enqueue. The
   * stale transition is exactly what a tree-preserving rebase does, so carry-
   * forward cannot require the row to still read 'completed'.
   */
  latestPublishedReviewAtOtherHead(
    repoFullName: string,
    prNumber: number,
    headSha: string,
    scope?: Partial<ForgeScope>,
  ): JobRow | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?
           AND job_type = 'pr_review' AND state IN ('completed', 'stale') AND head_sha != ?
           AND github_review_id IS NOT NULL
         ORDER BY finished_at DESC, id DESC
         LIMIT 1`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, prNumber, headSha) as JobRow | undefined;
  }

  /**
   * A completed pr_review at exactly `headSha` on the shared '' dedup slot —
   * the only same-head row a stack member can reuse for free (issue #136):
   * awaiting it is instant and adds no spend to this run's envelope. Queued
   * or in-flight rows don't qualify — waiting on them is not free (a queued
   * row may never start while the stack holds the only queue worker). The
   * predicate is enqueue's own dedup coordinates, bound to the member shape
   * (job_type 'pr_review', dedup_key '') so it cannot drift from dedup.
   */
  completedReviewAtHead(
    repoFullName: string,
    prNumber: number,
    headSha: string,
    scope?: Partial<ForgeScope>,
  ): JobRow | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(`SELECT * FROM jobs WHERE ${NON_STACK_DEDUP_PREDICATE} AND state = 'completed' LIMIT 1`)
      .get(resolved.provider, resolved.instance, repoFullName, prNumber, headSha, "pr_review", "") as JobRow | undefined;
  }

  /**
   * The job holding the shared '' dedup slot at this head — the row a
   * same-head enqueue dedups onto, whatever its state or review_mode. The
   * re-review command reads it to decide between upgrading a queued job,
   * reporting an in-flight one, or retiring a terminal one for a fresh run.
   */
  reviewJobAtDedupSlot(
    repoFullName: string,
    prNumber: number,
    headSha: string,
    scope?: Partial<ForgeScope>,
  ): JobRow | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(`SELECT * FROM jobs WHERE ${NON_STACK_DEDUP_PREDICATE} LIMIT 1`)
      .get(resolved.provider, resolved.instance, repoFullName, prNumber, headSha, "pr_review", "") as JobRow | undefined;
  }

  /**
   * Newest exact-head review job for human comparison, across retired dedup
   * keys. Deliberate same-SHA reruns supersede older artifacts, while a new
   * commit can never enter this result because the head SHA is exact.
   */
  reviewJobForComparison(
    repoFullName: string,
    prNumber: number,
    headSha: string,
    scope?: Partial<ForgeScope>,
  ): JobRow | undefined {
    const resolved = normalizeScope(scope);
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha = ? AND job_type = 'pr_review'
         ORDER BY id DESC`,
      )
      .all(resolved.provider, resolved.instance, repoFullName, prNumber, headSha) as JobRow[];
    return rows[0];
  }

  /**
   * A member job that reached a terminal state resolves delegated coverage on
   * finished stack runs (issue #136): 'reviewing' member rows on a dead stack
   * can only be queued-coverage delegations — the member job's outcome is
   * theirs ('done' when it completed, 'skipped' otherwise). Members of live
   * runs are untouched; the run's own retry/reconcile logic owns them.
   */
  resolveStackMemberCoverage(jobId: number, jobState: JobState): void {
    if (!TERMINAL_JOB_STATES.includes(jobState)) return;
    const rows = this.db
      .prepare(
        `SELECT id, job_id, pr_number FROM stack_run_members
         WHERE member_job_id = ? AND state = 'reviewing'
           AND job_id IN (SELECT id FROM jobs WHERE state IN (${TERMINAL_STATES_SQL}))`,
      )
      .all(jobId) as { id: number; job_id: number; pr_number: number }[];
    if (!rows.length) return;
    this.db
      .prepare(
        `UPDATE stack_run_members SET state = ?
         WHERE member_job_id = ? AND state = 'reviewing'
           AND job_id IN (SELECT id FROM jobs WHERE state IN (${TERMINAL_STATES_SQL}))`,
      )
      .run(coveredMemberOutcome(jobState), jobId);
    // The rail flips but no summary will be posted again — leave a visible
    // trace on the stack job's own log for operators.
    for (const row of rows) {
      this.log(
        row.job_id,
        `Stack member #${row.pr_number}'s queued coverage (job ${jobId}) ended ${jobState}`,
        "warn",
      );
    }
  }

  /**
   * Re-pin a still-queued stack_review job after a mid/tip push that kept the
   * membership: the row's top/bottom SHAs and the member snapshot move to the
   * new heads in place — no new stack-job row (issue #131). Returns false when
   * the job was claimed in the meantime, leaving the run's own Phase-1 re-pin
   * to pick the heads up.
   */
  repinQueuedStackJob(
    jobId: number,
    head: { baseSha: string; headSha: string; baseRef: string; headRef: string },
    members: { position: number; prNumber: number; baseRef: string; headRef: string; baseSha: string; headSha: string }[],
  ): boolean {
    return this.db.transaction(() => {
      const updated = this.db
        .prepare(`UPDATE jobs SET base_sha = ?, head_sha = ?, base_ref = ?, head_ref = ?, updated_at = ? WHERE id = ? AND state = 'queued'`)
        .run(head.baseSha, head.headSha, head.baseRef, head.headRef, nowIso(), jobId);
      if (updated.changes === 0) return false;
      this.db.prepare(`DELETE FROM stack_run_members WHERE job_id = ?`).run(jobId);
      this.insertStackMembers(jobId, members);
      return true;
    })();
  }

  /** Ordered SHA vector snapshot for a stack_review job (issue #99). */
  insertStackMembers(
    jobId: number,
    members: { position: number; prNumber: number; baseRef: string; headRef: string; baseSha: string; headSha: string }[],
  ): void {
    const insert = this.db.prepare(
      `INSERT INTO stack_run_members (job_id, position, pr_number, base_ref, head_ref, base_sha, head_sha)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const member of members) {
      insert.run(jobId, member.position, member.prNumber, member.baseRef, member.headRef, member.baseSha, member.headSha);
    }
  }

  listStackMembers(jobId: number): StackMemberRow[] {
    return this.db
      .prepare(`SELECT * FROM stack_run_members WHERE job_id = ? ORDER BY position`)
      .all(jobId) as StackMemberRow[];
  }

  /** Compact member rows for stack_review jobs — the queue cards render a mini
   * member rail from these. One query for the whole page. */
  stackMemberSummaries(
    jobIds: number[],
  ): Map<number, { position: number; prNumber: number; memberJobId: number | null; state: string }[]> {
    const summaries = new Map<number, { position: number; prNumber: number; memberJobId: number | null; state: string }[]>();
    if (!jobIds.length) return summaries;
    const placeholders = jobIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT job_id, position, pr_number, member_job_id, state FROM stack_run_members WHERE job_id IN (${placeholders}) ORDER BY job_id, position`,
      )
      .all(...jobIds) as { job_id: number; position: number; pr_number: number; member_job_id: number | null; state: string }[];
    for (const row of rows) {
      const list = summaries.get(row.job_id) ?? [];
      list.push({ position: row.position, prNumber: row.pr_number, memberJobId: row.member_job_id, state: row.state });
      summaries.set(row.job_id, list);
    }
    return summaries;
  }

  patchStackMember(id: number, patch: { baseSha?: string; headSha?: string; memberJobId?: number; state?: string }): void {
    if (patch.baseSha === undefined && patch.headSha === undefined && patch.memberJobId === undefined && patch.state === undefined) return;
    this.db
      .prepare(
        `UPDATE stack_run_members
         SET base_sha = COALESCE(?, base_sha), head_sha = COALESCE(?, head_sha), member_job_id = COALESCE(?, member_job_id), state = COALESCE(?, state)
         WHERE id = ?`,
      )
      .run(patch.baseSha ?? null, patch.headSha ?? null, patch.memberJobId ?? null, patch.state ?? null, id);
  }

  /** Durable audit/intent row for one logical native check at one exact SHA. */
  beginCheckPublication(input: CheckPublicationKey & {
    externalId: string;
    jobId: number;
    status: ForgeCheckStatus;
    conclusion?: ForgeCheckConclusion;
    title: string;
    summary: string;
    detailsUrl?: string;
  }): CheckPublicationRow {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO check_publications (
          provider, provider_instance, repo_full_name, pr_number, head_sha, name, external_id, job_id,
          status, conclusion, details_url, title, summary, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(provider, provider_instance, repo_full_name, pr_number, head_sha, name) DO UPDATE SET
          external_id = excluded.external_id,
          job_id = excluded.job_id,
          status = excluded.status,
          conclusion = excluded.conclusion,
          details_url = excluded.details_url,
          title = excluded.title,
          summary = excluded.summary,
          native_id = NULL,
          native_url = NULL,
          publish_error = NULL,
          published_at = NULL,
          attempts = check_publications.attempts + 1,
          updated_at = excluded.updated_at`,
      )
      .run(
        scope.provider,
        scope.instance,
        input.repoFullName,
        input.prNumber,
        input.headSha,
        input.name,
        input.externalId,
        input.jobId,
        input.status,
        input.conclusion ?? null,
        input.detailsUrl ?? null,
        input.title,
        input.summary,
        now,
        now,
      );
    const row = this.getCheckPublication(input);
    if (!row) throw new Error("failed to load check publication");
    return row;
  }

  finishCheckPublication(
    key: CheckPublicationKey,
    result: { nativeId?: string; nativeUrl?: string; error?: string; published?: boolean },
  ): void {
    const scope = normalizeScope({ provider: key.provider, instance: key.providerInstance });
    this.db
      .prepare(
        `UPDATE check_publications
         SET native_id = COALESCE(?, native_id),
             native_url = COALESCE(?, native_url),
             publish_error = ?,
             published_at = CASE WHEN ? THEN ? ELSE published_at END,
             updated_at = ?
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha = ? AND name = ?`,
      )
      .run(
        result.nativeId ?? null,
        result.nativeUrl ?? null,
        result.error ?? null,
        result.published ? 1 : 0,
        nowIso(),
        nowIso(),
        scope.provider,
        scope.instance,
        key.repoFullName,
        key.prNumber,
        key.headSha,
        key.name,
      );
  }

  getCheckPublication(key: CheckPublicationKey): CheckPublicationRow | undefined {
    const scope = normalizeScope({ provider: key.provider, instance: key.providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM check_publications
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha = ? AND name = ?`,
      )
      .get(scope.provider, scope.instance, key.repoFullName, key.prNumber, key.headSha, key.name) as
      | CheckPublicationRow
      | undefined;
  }

  /** Durable PR associations for one logical native check at one exact SHA. */
  listCheckPublicationsForHead(input: {
    repoFullName: string;
    headSha: string;
    name: string;
    provider?: string;
    providerInstance?: string;
  }): CheckPublicationRow[] {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    return this.db
      .prepare(
        `SELECT * FROM check_publications
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND head_sha = ? AND name = ?`,
      )
      .all(scope.provider, scope.instance, input.repoFullName, input.headSha, input.name) as CheckPublicationRow[];
  }

  recordTrustedCheckResult(input: CheckPublicationKey & {
    jobId: number;
    status: string;
    conclusion: string;
    scannerName: string;
    scannerVersion?: string;
    revision: string;
    findingsJson: string;
    diagnostics: string;
    durationMs: number;
  }): void {
    const scope = normalizeScope({ provider: input.provider, instance: input.providerInstance });
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO trusted_check_results (
          provider, provider_instance, repo_full_name, pr_number, head_sha, job_id, name, status, conclusion,
          scanner_name, scanner_version, revision, findings_json, diagnostics, duration_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, provider_instance, repo_full_name, pr_number, head_sha, name) DO UPDATE SET
          job_id = excluded.job_id,
          status = excluded.status,
          conclusion = excluded.conclusion,
          scanner_name = excluded.scanner_name,
          scanner_version = excluded.scanner_version,
          revision = excluded.revision,
          findings_json = excluded.findings_json,
          diagnostics = excluded.diagnostics,
          duration_ms = excluded.duration_ms,
          updated_at = excluded.updated_at`,
      )
      .run(
        scope.provider,
        scope.instance,
        input.repoFullName,
        input.prNumber,
        input.headSha,
        input.jobId,
        input.name,
        input.status,
        input.conclusion,
        input.scannerName,
        input.scannerVersion ?? null,
        input.revision,
        input.findingsJson,
        input.diagnostics,
        input.durationMs,
        now,
        now,
      );
  }

  listTrustedCheckResults(jobId: number): TrustedCheckResultRow[] {
    return this.db.prepare(`SELECT * FROM trusted_check_results WHERE job_id = ? ORDER BY name`).all(jobId) as TrustedCheckResultRow[];
  }

  getJob(id: number): JobRow | undefined {
    return this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | undefined;
  }

  listJobs(limit = 50): JobRow[] {
    return this.db.prepare(`SELECT * FROM jobs ORDER BY id DESC LIMIT ?`).all(limit) as JobRow[];
  }

  /**
   * Latest PR-review job per forge/repo/pull, newest first. The optional id
   * cursor lets background reconciliation walk the whole catalog in bounded
   * batches instead of either hammering every forge or permanently missing
   * long-lived pulls.
   */
  listLatestPullReviewJobsPage(input: { beforeId?: number; limit: number; provider?: string }): { jobs: JobRow[]; hasMore: boolean } {
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit)));
    const clauses = ["job_type = 'pr_review'"];
    const params: unknown[] = [];
    if (input.provider) {
      clauses.push("provider = ?");
      params.push(input.provider);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY provider, provider_instance, repo_full_name, pr_number ORDER BY id DESC
           ) AS rn
           FROM jobs WHERE ${clauses.join(" AND ")}
         ) WHERE rn = 1 AND id < ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...params, input.beforeId ?? Number.MAX_SAFE_INTEGER, limit + 1) as JobRow[];
    return { jobs: rows.slice(0, limit), hasMore: rows.length > limit };
  }

  /**
   * Pancake easter egg: derived, not stored — every completed job is one
   * pancake, counting straight off the jobs table so restarts and retries
   * never double-count. `latestId` is the newest completed job id (0 if none);
   * the UI compares it against a localStorage high-water mark to decide when
   * to play the animation.
   */
  pancakeStats(): { count: number; latestId: number } {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count, MAX(id) AS latest FROM jobs WHERE state = 'completed'`)
      .get() as { count: number; latest: number | null };
    return { count: row.count, latestId: row.latest ?? 0 };
  }

  /**
   * Keyset pagination over the job list, newest first. Cursors are exclusive
   * job ids: `before` pages older than that id, `after` pages newer. A +1
   * probe row (plus an existence check for the opposite edge) derives
   * hasOlder/hasNewer without offsets, so newly queued jobs never reshuffle
   * an open cursor window. Limit is clamped into [1, JOBS_PAGE_SIZE_MAX]; no
   * cursor validation happens here — callers own it (the home route drops
   * malformed values and re-renders the first page when a cursor yields
   * nothing).
   */
  listJobsPage(input: { before?: number; after?: number; limit?: number; forge?: { provider: string; instance: string }; includeStale?: boolean; repo?: string; jobType?: JobRow["job_type"]; jobTypes?: Array<JobRow["job_type"]> }): {
    jobs: JobRow[];
    hasOlder: boolean;
    hasNewer: boolean;
  } {
    const requested = input.limit ?? JOBS_PAGE_SIZE_DEFAULT;
    const limit = Math.min(Number.isFinite(requested) ? Math.max(1, requested) : JOBS_PAGE_SIZE_DEFAULT, JOBS_PAGE_SIZE_MAX);
    const whereParts: string[] = [];
    const whereParams: unknown[] = [];
    if (input.forge) {
      whereParts.push("provider = ?", "provider_instance = ?");
      whereParams.push(input.forge.provider, input.forge.instance);
    }
    if (input.repo) {
      whereParts.push("repo_full_name = ?");
      whereParams.push(input.repo);
    }
    if (input.jobType) {
      whereParts.push("job_type = ?");
      whereParams.push(input.jobType);
    } else if (input.jobTypes?.length) {
      // The home queue's family views (merge queue vs operations) filter to a
      // fixed set of types; a single jobType always wins when both are given.
      whereParts.push(`job_type IN (${input.jobTypes.map(() => "?").join(", ")})`);
      whereParams.push(...input.jobTypes);
    }
    // Superseded rows outnumber live ones on tip-thrashed stacks; the list
    // hides them unless the caller asks for the full history.
    if (!input.includeStale) {
      whereParts.push("state != 'stale'");
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    // Cursor filters must ride the same WHERE as the page itself.
    const withId = (comparator: string) =>
      whereSql ? `${whereSql} AND id ${comparator} ?` : `WHERE id ${comparator} ?`;
    if (input.after != null) {
      const probed = this.db
        .prepare(`SELECT * FROM jobs ${withId(">")} ORDER BY id ASC LIMIT ?`)
        .all(...whereParams, input.after, limit + 1) as JobRow[];
      // Rows arrive oldest→newest; reverse into the page's newest-first order.
      const jobs = probed.slice(0, limit).reverse();
      const hasNewer = probed.length > limit;
      const oldestOnPage = jobs[jobs.length - 1]?.id ?? input.after;
      const hasOlder = Boolean(
        this.db.prepare(`SELECT id FROM jobs ${withId("<")} LIMIT 1`).get(...whereParams, oldestOnPage),
      );
      return { jobs, hasOlder, hasNewer };
    }
    if (input.before != null) {
      const probed = this.db
        .prepare(`SELECT * FROM jobs ${withId("<")} ORDER BY id DESC LIMIT ?`)
        .all(...whereParams, input.before, limit + 1) as JobRow[];
      const jobs = probed.slice(0, limit);
      const hasOlder = probed.length > limit;
      const newestOnPage = jobs[0]?.id ?? input.before;
      const hasNewer = Boolean(
        this.db.prepare(`SELECT id FROM jobs ${withId(">")} LIMIT 1`).get(...whereParams, newestOnPage),
      );
      return { jobs, hasOlder, hasNewer };
    }
    const probed = this.db
      .prepare(`SELECT * FROM jobs ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...whereParams, limit + 1) as JobRow[];
    const jobs = probed.slice(0, limit);
    return { jobs, hasOlder: probed.length > limit, hasNewer: false };
  }

  /** Stale rows hidden by the default list view, scoped like `listJobsPage`. */
  supersededJobCount(
    forge?: { provider: string; instance: string },
    types?: readonly string[],
    repo?: string,
  ): number {
    const where = forge ? `AND provider = ? AND provider_instance = ?` : "";
    const typeWhere = types?.length ? `AND job_type IN (${types.map(() => "?").join(", ")})` : "";
    const repoWhere = repo ? `AND repo_full_name = ?` : "";
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM jobs WHERE state = 'stale' ${where} ${typeWhere} ${repoWhere}`)
      .get(...(forge ? [forge.provider, forge.instance] : []), ...(types ?? []), ...(repo ? [repo] : [])) as {
      count: number;
    };
    return row.count;
  }

  /** Distinct forge scopes present in the jobs table, for dashboard filters. */
  listForgeScopes(): Array<{ provider: string; instance: string }> {
    return this.db
      .prepare(`SELECT DISTINCT provider, provider_instance AS instance FROM jobs ORDER BY provider, provider_instance`)
      .all() as Array<{ provider: string; instance: string }>;
  }

  /** Distinct repositories present in the jobs table, for the home filter. */
  listRepoNames(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT repo_full_name FROM jobs ORDER BY repo_full_name`)
      .all() as { repo_full_name: string }[];
    return rows.map((row) => row.repo_full_name);
  }

  /** The /reviewers board: specialist runs joined to their owning job (and
   * stack membership via `stack_job_id`), active runs first — newest inside
   * each group — optionally filtered by run state. Paged by offset;
   * `total` is the filtered row count for page links. */
  listReviewerRunBoard(input?: { state?: ReviewerState; offset?: number; limit?: number }): {
    rows: Array<
      ReviewerRunRow & {
        job_state: JobState;
        job_type: JobRow["job_type"];
        forge_provider: string;
        provider_instance: string;
        repo_full_name: string;
        pr_number: number;
        pr_title: string;
        head_sha: string;
        review_mode: JobRow["review_mode"];
        review_event: string | null;
        github_review_id: string | null;
        github_review_url: string | null;
        stack_job_id: number | null;
      }
    >;
    total: number;
  } {
    const bounded = Math.min(Math.max(1, input?.limit ?? 50), 500);
    const offset = Math.max(0, input?.offset ?? 0);
    const where = input?.state ? `WHERE r.state = ?` : "";
    const params = input?.state ? [input.state] : [];
    const { total } = this.db
      .prepare(`SELECT COUNT(*) AS total FROM reviewer_runs r ${where}`)
      .get(...params) as { total: number };
    const rows = this.db
      .prepare(
        `SELECT r.*, j.state AS job_state, j.job_type, j.provider AS forge_provider, j.provider_instance,
                j.repo_full_name, j.pr_number, j.pr_title, j.head_sha, j.review_mode,
                j.review_event, j.github_review_id, j.github_review_url,
                (SELECT m.job_id FROM stack_run_members m WHERE m.member_job_id = j.id
                 ORDER BY m.id DESC LIMIT 1) AS stack_job_id
         FROM reviewer_runs r
         JOIN jobs j ON j.id = r.job_id
         ${where}
         ORDER BY CASE WHEN r.state IN ('queued', 'running') THEN 0 ELSE 1 END, r.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, bounded, offset) as Array<
      ReviewerRunRow & {
        job_state: JobState;
        job_type: JobRow["job_type"];
        forge_provider: string;
        provider_instance: string;
        repo_full_name: string;
        pr_number: number;
        pr_title: string;
        head_sha: string;
        review_mode: JobRow["review_mode"];
        review_event: string | null;
        github_review_id: string | null;
        github_review_url: string | null;
        stack_job_id: number | null;
      }
    >;
    return { rows, total };
  }

  /**
   * Member-job linkage for the home list: which stack_review job launched
   * each member job on the page, with its position, so member jobs nest
   * under their stack card instead of listing standalone.
   */
  stackMembershipForJobs(memberJobIds: number[]): Map<number, { stackJobId: number; position: number; memberState: string }> {
    const map = new Map<number, { stackJobId: number; position: number; memberState: string }>();
    if (!memberJobIds.length) return map;
    const placeholders = memberJobIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT member_job_id, job_id AS stack_job_id, position, state FROM stack_run_members WHERE member_job_id IN (${placeholders}) ORDER BY job_id`,
      )
      .all(...memberJobIds) as { member_job_id: number; stack_job_id: number; position: number; state: string }[];
    for (const row of rows) {
      map.set(row.member_job_id, { stackJobId: row.stack_job_id, position: row.position, memberState: row.state });
    }
    return map;
  }

  /**
   * Member jobs for stack cards on the home list — the full job rows so they
   * can nest under the stack card even when a repo/type filter kept the
   * member jobs themselves off the page.
   */
  memberJobsForStacks(stackJobIds: number[]): Map<number, { job: JobRow; position: number }[]> {
    const map = new Map<number, { job: JobRow; position: number }[]>();
    if (!stackJobIds.length) return map;
    const placeholders = stackJobIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT j.*, m.job_id AS stack_job_id, m.position
         FROM stack_run_members m JOIN jobs j ON j.id = m.member_job_id
         WHERE m.job_id IN (${placeholders}) AND m.member_job_id IS NOT NULL
         ORDER BY m.job_id, m.position`,
      )
      .all(...stackJobIds) as (JobRow & { stack_job_id: number; position: number })[];
    for (const row of rows) {
      const { stack_job_id, position, ...job } = row;
      const list = map.get(stack_job_id) ?? [];
      list.push({ job, position });
      map.set(stack_job_id, list);
    }
    return map;
  }

  listInterruptedJobs(): JobRow[] {
    // Derive the IN-list from ACTIVE_JOB_STATES so a new job state cannot drift out of crash recovery.
    return this.db
      .prepare(`SELECT * FROM jobs WHERE state IN (${ACTIVE_STATES_SQL})`)
      .all() as JobRow[];
  }

  listReviewerRuns(jobId: number): ReviewerRunRow[] {
    return this.db
      .prepare(`SELECT * FROM reviewer_runs WHERE job_id = ? ORDER BY id ASC`)
      .all(jobId) as ReviewerRunRow[];
  }

  getReviewerRun(id: number): ReviewerRunRow | undefined {
    return this.db.prepare(`SELECT * FROM reviewer_runs WHERE id = ?`).get(id) as ReviewerRunRow | undefined;
  }

  listLogs(jobId: number, limit = 300): JobLogRow[] {
    return this.db
      .prepare(`SELECT * FROM job_logs WHERE job_id = ? ORDER BY id DESC LIMIT ?`)
      .all(jobId, limit)
      .reverse() as JobLogRow[];
  }

  setJobState(id: number, state: JobState, extra: Partial<JobRow> = {}, opts?: { keepCurrentState?: boolean }): void {
    // Read + write in one transaction with a state-guarded UPDATE — the same
    // pattern cancelJobs/staleOpenStackJobs use — so the terminal-emission
    // pre-state stays accurate even if a second writer ever appears.
    const transition = this.db.transaction(() => {
      const current = this.getJob(id);
      if (!current) return undefined;
      // keepCurrentState (patchJob): the caller isn't requesting a transition,
      // so the SET clause re-writes whatever the row says NOW — never a state
      // the caller last saw outside the transaction, which under a second
      // writer would revert a concurrent transition.
      const targetState = opts?.keepCurrentState ? current.state : state;
      // `stale` and `cancelled` are one-way terminal states: a late pipeline
      // failure (or a racing transition) must not resurrect or relabel them.
      // Same-state patches still apply — patchJob relies on this.
      if ((current.state === "stale" || current.state === "cancelled") && targetState !== current.state) {
        // This runs inside error-handling paths; its own failure must not escape.
        try {
          this.log(id, `Ignored state transition ${current.state} -> ${state} on terminal job`, "warn");
        } catch (error) {
          console.error(`store: could not log refused transition for job ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
        return undefined;
      }
      const updatedAt = nowIso();
      const startedAt = extra.started_at ?? current.started_at ?? (targetState !== "queued" ? updatedAt : null);
      const finishedAt =
        extra.finished_at ??
        (TERMINAL_JOB_STATES.includes(targetState) ? (current.finished_at ?? updatedAt) : current.finished_at);
      const fields: Record<string, unknown> = {
        state: targetState,
        started_at: startedAt,
        finished_at: finishedAt,
        updated_at: updatedAt,
      };
      for (const [key, value] of Object.entries(extra)) {
        if (value === undefined) continue;
        if (key === "started_at" || key === "finished_at" || key === "state") continue;
        if (JOB_PATCH_KEYS.has(key)) fields[key] = value;
      }
      const assignments = Object.keys(fields).map((column) => `${column} = ?`);
      const values = Object.keys(fields).map((column) => fields[column]);
      const { changes } = this.db
        .prepare(`UPDATE jobs SET ${assignments.join(", ")} WHERE id = ? AND state = ?`)
        .run(...values, id, current.state);
      if (changes === 0) {
        // Same warn as the refused-transition path: a raced state change must
        // be visible in the job log, not silently dropped.
        try {
          this.log(id, `Ignored state transition ${current.state} -> ${targetState}: job state changed concurrently`, "warn");
        } catch (error) {
          console.error(`store: could not log raced transition for job ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
        return undefined;
      }
      // Dead jobs retire their live runs so the /reviewers queue stays honest.
      if (targetState === "stale" || targetState === "cancelled") this.retireReviewerRuns([id], targetState);
      const emits = TERMINAL_JOB_STATES.includes(targetState) && !TERMINAL_JOB_STATES.includes(current.state);
      // `written` + `runs` are the exact post-transition snapshots: passing
      // them to emission keeps the emitted line atomic with the transition
      // instead of re-reading after commit (a re-entrant publish subscriber
      // or a hypothetical second writer could mutate the rows in between).
      // Reading runs after the retireReviewerRuns UPDATE is safe: retirement
      // only touches run state/finished_at, never the usage columns the line
      // reports.
      return {
        pre: current,
        target: targetState,
        written: { ...current, ...fields } as JobRow,
        runs: emits ? this.listReviewerRuns(id) : undefined,
      };
    }).immediate();
    if (!transition) return;
    // Also settles delegated stack-member coverage: a covered member on a
    // finished run takes this job's outcome. No-ops for members of live
    // runs — the stack's own retry/reconcile logic owns those rows.
    this.resolveStackMemberCoverage(id, transition.target);
    if (TERMINAL_JOB_STATES.includes(transition.target) && !TERMINAL_JOB_STATES.includes(transition.pre.state)) {
      // Stale/cancel of a claimed-running job snapshots usage mid-flight — the
      // run may not have unwound its usage yet, so the line is a floor.
      const partialUsage =
        (transition.target === "stale" || transition.target === "cancelled") &&
        LIVE_JOB_STATES.includes(transition.pre.state);
      this.emitTerminalSummary(id, { partialUsage, job: transition.written, runs: transition.runs });
    }
    publish({ type: "job", jobId: id });
    publish({ type: "jobs" });
  }

  /**
   * Per job landing in a terminal state: one structured stdout line (+
   * optional OpenObserve log POST, issue #139) and OTLP metrics/traces
   * exports (#141/#142). Emission never throws — a broken sink or ingest
   * endpoint must not break job bookkeeping.
   */
  private emitTerminalSummary(jobId: number, opts?: JobSummaryOptions): void {
    if (this.opts.emitJobSummaries !== true) return;
    const env = process.env;
    const telemetry = this.opts.telemetry;
    const shared = telemetry?.shared();
    // A channel with no resolvable endpoint no-ops its export silently — flag
    // those channels on the summary line itself so a partial OpenObserve
    // setup is visible in the same stream. Pure stdout deployments (all
    // three unconfigured) are indistinguishable from intentional stdout-only
    // and stay quiet.
    const unconfigured = (["logs", "metrics", "traces"] as const).filter(
      (channel) => !resolveChannelUrl(channel, env, telemetry?.get(channel), shared),
    );
    const summaryOpts: JobSummaryOptions = {
      ...opts,
      telemetryUnconfigured:
        unconfigured.length > 0 && unconfigured.length < 3 ? [...unconfigured] : undefined,
    };
    const logsStored = telemetry?.get("logs");
    emitJobSummary(this, jobId, env, summaryOpts, logsStored, shared);
    exportTerminalJobMetrics(this, jobId, env, opts, telemetry?.get("metrics"), shared, logsStored);
    exportTerminalJobTraces(this, jobId, env, opts, telemetry?.get("traces"), shared, logsStored);
  }

  /**
   * Structured operational app-log line (`maomao.<event>`) for paths outside
   * the job lifecycle: webhook skips, forge message writes, stack commands.
   * Same gate and channel resolution as the terminal summary — synthetic and
   * fixture stores (emitJobSummaries unset) stay silent so tests never POST.
   */
  appLog(event: string, fields: AppLogFields = {}): void {
    if (this.opts.emitJobSummaries !== true) return;
    const telemetry = this.opts.telemetry;
    emitAppLog(event, fields, process.env, telemetry?.get("logs"), telemetry?.shared());
  }

  /**
   * One DELTA +1 counter point for an operational event that never reaches a
   * terminal job transition (webhook outcomes, forge writes). Same gate as
   * appLog; no-ops unless a metrics endpoint is configured.
   */
  appCounter(name: string, attributes: Record<string, string | number | boolean>): void {
    if (this.opts.emitJobSummaries !== true) return;
    const telemetry = this.opts.telemetry;
    exportEventCounter(
      name,
      attributes,
      process.env,
      telemetry?.get("metrics"),
      telemetry?.shared(),
      telemetry?.get("logs"),
    );
  }

  patchJob(id: number, extra: Partial<JobRow>): void {
    const job = this.getJob(id);
    if (!job) return;
    // Not a transition: keepCurrentState makes the guarded UPDATE re-write
    // the state the row holds inside the transaction rather than echo the
    // stale read above, which could revert a concurrent transition.
    this.setJobState(id, job.state, extra, { keepCurrentState: true });
  }

  isStale(id: number): boolean {
    const job = this.getJob(id);
    return !job || job.state === "stale" || job.state === "cancelled";
  }

  /**
   * Moves every matching non-terminal job to `cancelled` and returns the ids
   * that actually transitioned: a SELECT snapshots pre-transition states for
   * the terminal-summary emission, then a guarded UPDATE (still matching on
   * active states) performs the transition and retires their live reviewer
   * runs to `cancelled` — all in one transaction. Idempotent by construction:
   * terminal jobs (completed, failed, stale, already cancelled) never match,
   * so a duplicate merge webhook is a no-op. The where-union makes an
   * unfiltered database-wide cancellation unrepresentable.
   */
  cancelJobs(
    where:
      | { jobId: number }
      | { repoFullName: string; prNumber: number; scope?: Partial<ForgeScope> }
      | { repoFullName?: string; jobType: string; scope?: Partial<ForgeScope> },
    reason: CancelReason,
    actor: string | null,
  ): number[] {
    const now = nowIso();
    const scope = normalizeScope("scope" in where ? where.scope : undefined);
    const clauses = [`state IN (${ACTIVE_STATES_SQL})`];
    const whereValues: unknown[] = [];
    // A type-wide (global) cancel targets every forge scope; all other
    // variants stay inside the normalized scope like before.
    const spansScopes = "jobType" in where && where.repoFullName == null;
    if (!spansScopes) {
      clauses.push("provider = ?", "provider_instance = ?");
      whereValues.push(scope.provider, scope.instance);
    }
    if ("jobId" in where) {
      clauses.push("id = ?");
      whereValues.push(where.jobId);
    } else if ("jobType" in where) {
      clauses.push("job_type = ?");
      whereValues.push(where.jobType);
      if (where.repoFullName != null) {
        clauses.push("repo_full_name = ?");
        whereValues.push(where.repoFullName);
      }
    } else {
      clauses.push("repo_full_name = ?", "pr_number = ?");
      whereValues.push(where.repoFullName, where.prNumber);
    }
    // Snapshot pre-transition state in the same transaction as the UPDATE:
    // cancel of a claimed-running job emits a summary whose usage figures may
    // still grow as the run unwinds, and the pair must stay atomic if the
    // process model ever gains a second writer.
    const { preStates, preRuns, rows } = this.db.transaction(() => {
      const snapshot = new Map(
        (this.db.prepare(`SELECT * FROM jobs WHERE ${clauses.join(" AND ")}`).all(...whereValues) as JobRow[]).map(
          (row) => [row.id, row],
        ),
      );
      const updated = this.db
        .prepare(
          `UPDATE jobs
           SET state = 'cancelled', cancelled_reason = ?, cancelled_by = ?,
               finished_at = COALESCE(finished_at, ?), updated_at = ?
           WHERE ${clauses.join(" AND ")}
           RETURNING id`,
        )
        .all(reason, actor, now, now, ...whereValues) as { id: number }[];
      this.retireReviewerRuns(updated.map((row) => row.id), "cancelled");
      // Run snapshot per transitioned row — same transaction, so a retry or
      // second writer landing after commit can't pair the cancelled row with
      // already-reset attempt usage.
      const preRuns = new Map(updated.map((row) => [row.id, this.listReviewerRuns(row.id)] as const));
      return { preStates: snapshot, preRuns, rows: updated };
    }).immediate();
    for (const row of rows) this.resolveStackMemberCoverage(row.id, "cancelled");
    for (const row of rows) {
      const pre = preStates.get(row.id);
      this.emitTerminalSummary(row.id, {
        partialUsage: pre != null && LIVE_JOB_STATES.includes(pre.state),
        job: pre
          ? {
              ...pre,
              state: "cancelled",
              cancelled_reason: reason,
              cancelled_by: actor,
              finished_at: pre.finished_at ?? now,
              updated_at: now,
            }
          : undefined,
        runs: preRuns.get(row.id),
      });
    }
    return rows.map((row) => row.id);
  }

  /**
   * Records that a pull request merged, keyed by repo + PR number and carrying
   * the exact merged head SHA when the forge supplied it. Written on every
   * verified merged close delivery — independent of whether any job was
   * cancelled — so the enqueue gate holds even when nothing was running.
   * Merged pulls cannot be reopened, so the record is permanent.
   */
  markPullMerged(
    repoFullName: string,
    prNumber: number,
    deliveryId: string | null,
    scope?: Partial<ForgeScope>,
    headSha?: string,
  ): void {
    const resolved = normalizeScope(scope);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO merged_pulls (repo_full_name, pr_number, provider, provider_instance, merged_at, delivery_id, head_sha)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(repoFullName, prNumber, resolved.provider, resolved.instance, nowIso(), deliveryId, headSha ?? null);
  }

  /** True only when a verified merge webhook recorded this exact immutable head. */
  hasMergedPullAtHead(repoFullName: string, prNumber: number, headSha: string, scope?: Partial<ForgeScope>): boolean {
    const resolved = normalizeScope(scope);
    const row = this.db
      .prepare(
        `SELECT head_sha FROM merged_pulls WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, prNumber) as { head_sha: string | null } | undefined;
    return row?.head_sha === headSha;
  }

  /** True once a verified webhook recorded this pull as merged. */
  hasMergedPull(repoFullName: string, prNumber: number, scope?: Partial<ForgeScope>): boolean {
    const resolved = normalizeScope(scope);
    return Boolean(
      this.db
        .prepare(
          `SELECT repo_full_name FROM merged_pulls WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ?`,
        )
        .get(resolved.provider, resolved.instance, repoFullName, prNumber),
    );
  }

  upsertGuidedInboxPull(input: GuidedInboxPullInput): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO guided_inbox_pulls (
           provider, provider_instance, repo_full_name, pr_number, installation_id,
           github_account_id, github_repository_id,
           title, author, url, base_sha, head_sha, draft, state, review_requested,
           pull_updated_at, created_at, updated_at
         ) VALUES ('github', 'github.com', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, provider_instance, repo_full_name, pr_number) DO UPDATE SET
           installation_id = excluded.installation_id,
           github_account_id = COALESCE(excluded.github_account_id, guided_inbox_pulls.github_account_id),
           github_repository_id = COALESCE(excluded.github_repository_id, guided_inbox_pulls.github_repository_id),
           title = excluded.title,
           author = excluded.author,
           url = excluded.url,
           base_sha = excluded.base_sha,
           head_sha = excluded.head_sha,
           draft = excluded.draft,
           state = excluded.state,
           review_requested = COALESCE(excluded.review_requested, guided_inbox_pulls.review_requested),
           pull_updated_at = COALESCE(excluded.pull_updated_at, guided_inbox_pulls.pull_updated_at),
           updated_at = excluded.updated_at
         WHERE excluded.pull_updated_at IS NULL
            OR guided_inbox_pulls.pull_updated_at IS NULL
            OR excluded.pull_updated_at >= guided_inbox_pulls.pull_updated_at`,
      )
      .run(
        input.repoFullName,
        input.prNumber,
        input.installationId,
        input.githubAccountId ?? null,
        input.githubRepositoryId ?? null,
        input.prTitle,
        input.prAuthor,
        input.prHtmlUrl,
        input.baseSha,
        input.headSha,
        input.draft ? 1 : 0,
        input.state,
        input.reviewRequested == null ? null : input.reviewRequested ? 1 : 0,
        input.pullUpdatedAt ?? null,
        now,
        now,
      );
  }

  markGuidedInboxPullClosed(repoFullName: string, prNumber: number, pullUpdatedAt?: string): void {
    this.db
      .prepare(
        `UPDATE guided_inbox_pulls
         SET state = 'closed', pull_updated_at = COALESCE(?, pull_updated_at), updated_at = ?
         WHERE provider = 'github' AND provider_instance = 'github.com' AND repo_full_name = ? AND pr_number = ?
           AND (? IS NULL OR pull_updated_at IS NULL OR ? >= pull_updated_at)`,
      )
      .run(pullUpdatedAt ?? null, nowIso(), repoFullName, prNumber, pullUpdatedAt ?? null, pullUpdatedAt ?? null);
  }

  closeMissingGuidedInboxRepos(openRepoFullNames: string[], unchangedSince?: string): void {
    const now = nowIso();
    const untouched = unchangedSince ? "AND updated_at <= ?" : "";
    const args = unchangedSince ? [unchangedSince] : [];
    if (openRepoFullNames.length === 0) {
      this.db.prepare(`UPDATE guided_inbox_pulls SET state = 'closed', updated_at = ? WHERE provider = 'github' AND provider_instance = 'github.com' AND state = 'open' ${untouched}`).run(now, ...args);
      return;
    }
    const placeholders = openRepoFullNames.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE guided_inbox_pulls SET state = 'closed', updated_at = ?
         WHERE provider = 'github' AND provider_instance = 'github.com' AND state = 'open' AND repo_full_name NOT IN (${placeholders}) ${untouched}`,
      )
      .run(now, ...openRepoFullNames, ...args);
  }

  closeMissingGuidedInboxPulls(repoFullName: string, openPrNumbers: number[], unchangedSince?: string): void {
    const now = nowIso();
    const untouched = unchangedSince ? "AND updated_at <= ?" : "";
    const args = unchangedSince ? [unchangedSince] : [];
    if (openPrNumbers.length === 0) {
      this.db.prepare(`UPDATE guided_inbox_pulls SET state = 'closed', updated_at = ? WHERE provider = 'github' AND provider_instance = 'github.com' AND repo_full_name = ? AND state = 'open' ${untouched}`).run(now, repoFullName, ...args);
      return;
    }
    const placeholders = openPrNumbers.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE guided_inbox_pulls SET state = 'closed', updated_at = ?
         WHERE provider = 'github' AND provider_instance = 'github.com' AND repo_full_name = ? AND state = 'open' AND pr_number NOT IN (${placeholders}) ${untouched}`,
      )
      .run(now, repoFullName, ...openPrNumbers, ...args);
  }

  pruneClosedGuidedInboxPulls(retentionMs = 30 * 24 * 60 * 60 * 1000): void {
    const cutoff = new Date(Date.now() - retentionMs).toISOString();
    this.db.prepare(`DELETE FROM guided_inbox_pulls WHERE state = 'closed' AND updated_at < ?`).run(cutoff);
  }

  guidedInboxCacheStats(): { totalRows: number; openPulls: number; repos: number; lastCacheWriteAt?: string } {
    this.pruneClosedGuidedInboxPulls();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total_rows,
                COALESCE(SUM(CASE WHEN state = 'open' THEN 1 ELSE 0 END), 0) AS open_pulls,
                COUNT(DISTINCT repo_full_name) AS repos,
                MAX(updated_at) AS last_cache_write_at
         FROM guided_inbox_pulls`,
      )
      .get() as { total_rows: number; open_pulls: number; repos: number; last_cache_write_at: string | null };
    return {
      totalRows: row.total_rows,
      openPulls: row.open_pulls,
      repos: row.repos,
      lastCacheWriteAt: row.last_cache_write_at ?? undefined,
    };
  }

  listGuidedInboxPulls(): GuidedInboxPullRow[] {
    this.pruneClosedGuidedInboxPulls();
    return this.db
      .prepare(
        `SELECT * FROM guided_inbox_pulls
         WHERE state = 'open'
         ORDER BY COALESCE(pull_updated_at, updated_at) DESC, pr_number DESC`,
      )
      .all() as GuidedInboxPullRow[];
  }

  resetInterrupted(id: number): void {
    const updatedAt = nowIso();
    this.db
      .prepare(
        `UPDATE jobs SET state = 'queued', failure_reason = NULL, started_at = NULL, finished_at = NULL,
         aggregator_state = 'queued', aggregator_started_at = NULL, aggregator_finished_at = NULL, updated_at = ?
         WHERE id = ? AND state IN (${ACTIVE_STATES_SQL})`,
      )
      .run(updatedAt, id);
    this.db
      .prepare(
        `UPDATE reviewer_runs SET state = 'queued', started_at = NULL, finished_at = NULL, attempt = 0
         WHERE job_id = ? AND state IN ('queued', 'running')`,
      )
      .run(id);
    publish({ type: "job", jobId: id });
  }

  retryFailedReviewers(jobId: number, runId?: number): { ok: true; reset: number } | { ok: false; error: string } {
    const job = this.getJob(jobId);
    if (!job) return { ok: false, error: "job not found" };
    if (job.state === "stale" || job.state === "cancelled") {
      return { ok: false, error: `cannot retry a ${job.state} job` };
    }
    if (ACTIVE_JOB_STATES.includes(job.state)) {
      return { ok: false, error: "job is still running" };
    }

    const runs = this.listReviewerRuns(jobId);
    if (runId != null) {
      const run = runs.find((row) => row.id === runId);
      if (!run) return { ok: false, error: "reviewer run not found" };
      if (run.state !== "failed") return { ok: false, error: "only failed reviewers can be retried" };
    }
    const targets = runs.filter((run) => run.state === "failed" && (runId == null || run.id === runId));
    if (targets.length === 0) return { ok: false, error: "no failed reviewers to retry" };

    const updatedAt = nowIso();
    // Guarded writes inside the transaction — same pattern as setJobState/
    // cancelJobs: the requeue (and each run reset) only lands if the row is
    // still in the state the pre-checks validated.
    let guardPassed = true;
    let resetCount = 0;
    try {
      this.db.transaction(() => {
        const { changes } = this.db
          .prepare(
            `UPDATE jobs SET
               state = 'queued', failure_reason = NULL, started_at = NULL, finished_at = NULL,
               retry_count = retry_count + 1,
               aggregator_state = 'queued', aggregator_started_at = NULL, aggregator_finished_at = NULL,
               aggregator_raw = NULL, aggregator_normalized = NULL, aggregator_duration_ms = NULL,
               aggregator_prompt_tokens = NULL, aggregator_completion_tokens = NULL, aggregator_cost = NULL,
               aggregator_reasoning_tokens = NULL, aggregator_cache_read_tokens = NULL,
               aggregator_cache_write_tokens = NULL, aggregator_total_tokens = NULL,
               aggregator_usage_complete = NULL, aggregator_usage_warning = NULL,
               updated_at = ?
             WHERE id = ? AND state = ?`,
          )
          .run(updatedAt, jobId, job.state);
        if (changes === 0) {
          guardPassed = false;
          return;
        }
        const reset = this.db.prepare(
          `UPDATE reviewer_runs SET
             state = 'queued', attempt = 0, validation_error = NULL, raw_output = NULL,
             normalized_json = NULL, stdout = NULL, stderr = NULL, exit_code = NULL,
             started_at = NULL, finished_at = NULL, duration_ms = NULL,
             prompt_tokens = NULL, completion_tokens = NULL, cost = NULL,
             reasoning_tokens = NULL, cache_read_tokens = NULL, cache_write_tokens = NULL,
             total_tokens = NULL, usage_complete = NULL, usage_warning = NULL
           WHERE id = ? AND state = 'failed'`,
        );
        for (const run of targets) resetCount += reset.run(run.id).changes;
        // A mid-transaction run-guard miss must roll back the requeue too: a
        // retried job whose failed runs kept stale state would aggregate
        // stale output and emit a phantom attempt line.
        if (resetCount !== targets.length) throw new RunGuardMiss();
      }).immediate();
    } catch (error) {
      if (error instanceof RunGuardMiss) return { ok: false, error: "reviewer run state changed — retry aborted" };
      throw error;
    }
    if (!guardPassed) return { ok: false, error: "job state changed — retry aborted" };

    this.log(
      jobId,
      runId == null
        ? `Retrying ${targets.length} failed reviewer(s)`
        : `Retrying failed reviewer ${targets[0]?.role}`,
    );
    publish({ type: "job", jobId });
    publish({ type: "jobs" });
    return { ok: true, reset: resetCount };
  }

  /** Moves queued/running specialist runs to the terminal `stale`/`cancelled`
   * state of their owning job so a dead job's runs stop masquerading as
   * queued work on the /reviewers board. Runs already done/failed keep their
   * recorded outcome. */
  retireReviewerRuns(jobIds: number[], state: "stale" | "cancelled"): number {
    if (jobIds.length === 0) return 0;
    const marks = jobIds.map(() => "?").join(",");
    return this.db
      .prepare(
        `UPDATE reviewer_runs SET state = ?, finished_at = COALESCE(finished_at, ?)
         WHERE job_id IN (${marks}) AND state IN ('queued', 'running')`,
      )
      .run(state, nowIso(), ...jobIds).changes;
  }

  patchReviewer(id: number, extra: Partial<ReviewerRunRow>): void {
    const current = this.getReviewerRun(id);
    if (!current) return;
    // `stale`/`cancelled` are one-way run states, mirroring the job rule: a
    // late pipeline write must not resurrect a run retired with its job. The
    // rest of the write still lands so a model call that finished after its
    // job died keeps its recorded output and token/cost accounting.
    if ((current.state === "stale" || current.state === "cancelled") && extra.state !== undefined && extra.state !== current.state) {
      delete extra.state;
    }
    const columns: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) continue;
      columns.push(`${key} = ?`);
      values.push(value);
    }
    if (columns.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE reviewer_runs SET ${columns.join(", ")} WHERE id = ?`).run(...values);
    publish({ type: "job", jobId: current.job_id });
  }

  log(jobId: number, message: string, level = "info", reviewerRunId?: number): void {
    this.db
      .prepare(
        `INSERT INTO job_logs (job_id, reviewer_run_id, level, message, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(jobId, reviewerRunId ?? null, level, message, nowIso());
    publish({ type: "log", jobId });
  }

  jobSummary(job: JobRow): {
    reviewersDone: number;
    reviewersTotal: number;
    reviewersFailed: number;
  } {
    const runs = this.listReviewerRuns(job.id);
    return {
      reviewersTotal: runs.length,
      reviewersDone: runs.filter((run) => run.state === "done").length,
      reviewersFailed: runs.filter((run) => run.state === "failed").length,
    };
  }

  ensureReviewerRuns(jobId: number, reviewers: { role: string; title: string; model?: string }[]): void {
    // Runs created after the job died must inherit its terminal state — a
    // 'queued' insert here would land on the board as work that can never run.
    const job = this.getJob(jobId);
    const state = job && (job.state === "stale" || job.state === "cancelled") ? job.state : "queued";
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO reviewer_runs (job_id, role, title, model, state, finished_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const stamp = state === "queued" ? null : nowIso();
    for (const reviewer of reviewers) {
      insert.run(jobId, reviewer.role, reviewer.title, reviewer.model ?? null, state, stamp);
    }
    publish({ type: "job", jobId });
  }

  // ---- Health-scan issue creation ----

  /**
   * Claims a fingerprint before issue creation (issue_number 0 = pending).
   * Returns true only when this call won the claim: concurrent submits lose the race,
   * and a pending row left by a crashed run is retried by clearing it on failure.
   */
  claimScanIssue(input: {
    jobId: number;
    repoFullName: string;
    fingerprint: string;
    title: string;
    scope?: Partial<ForgeScope>;
  }): boolean {
    const scope = normalizeScope(input.scope);
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO scan_issues (job_id, repo_full_name, provider, provider_instance, fingerprint, issue_number, issue_url, title, created_at)
         VALUES (?, ?, ?, ?, ?, 0, '', ?, ?)`,
      )
      .run(input.jobId, input.repoFullName, scope.provider, scope.instance, input.fingerprint, input.title, nowIso());
    return ((result as { changes?: number }).changes ?? 0) === 1;
  }

  /** Records/updates the resulting issue for a claimed fingerprint. */
  recordScanIssue(input: {
    jobId: number;
    repoFullName: string;
    fingerprint: string;
    issueNumber: number;
    issueUrl: string;
    title: string;
    scope?: Partial<ForgeScope>;
  }): void {
    const scope = normalizeScope(input.scope);
    this.db
      .prepare(
        `INSERT INTO scan_issues (job_id, repo_full_name, provider, provider_instance, fingerprint, issue_number, issue_url, title, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, provider_instance, repo_full_name, fingerprint) DO UPDATE SET
           issue_number = excluded.issue_number,
           issue_url = excluded.issue_url,
           title = excluded.title,
           job_id = excluded.job_id`,
      )
      .run(input.jobId, input.repoFullName, scope.provider, scope.instance, input.fingerprint, input.issueNumber, input.issueUrl, input.title, nowIso());
  }

  listScanIssues(jobId: number): Array<{ id: number; job_id: number; repo_full_name: string; fingerprint: string; issue_number: number; issue_url: string; title: string; created_at: string }> {
    return this.db
      .prepare(`SELECT * FROM scan_issues WHERE job_id = ? ORDER BY id ASC`)
      .all(jobId) as Array<{ id: number; job_id: number; repo_full_name: string; fingerprint: string; issue_number: number; issue_url: string; title: string; created_at: string }>;
  }

  getScanIssue(repoFullName: string, fingerprint: string, scope?: Partial<ForgeScope>): { issue_number: number; issue_url: string; title: string } | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(
        `SELECT issue_number, issue_url, title FROM scan_issues WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND fingerprint = ?`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, fingerprint) as { issue_number: number; issue_url: string; title: string } | undefined;
  }

  clearScanIssue(repoFullName: string, fingerprint: string, scope?: Partial<ForgeScope>): void {
    const resolved = normalizeScope(scope);
    this.db
      .prepare(
        `DELETE FROM scan_issues WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND fingerprint = ? AND issue_number = 0`,
      )
      .run(resolved.provider, resolved.instance, repoFullName, fingerprint);
  }

  hasScanIssue(repoFullName: string, fingerprint: string, scope?: Partial<ForgeScope>): boolean {
    const resolved = normalizeScope(scope);
    return Boolean(
      this.db
        .prepare(
          `SELECT id FROM scan_issues WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND fingerprint = ?`,
        )
        .get(resolved.provider, resolved.instance, repoFullName, fingerprint),
    );
  }

  /**
   * Targeted status rewrite for one finding row (e.g. downgrading a "resolved"
   * whose GitHub thread resolve failed, so the next run retries it).
   */
  setFindingStatus(
    repoFullName: string,
    prNumber: number,
    fingerprint: string,
    status: FindingStatus,
    reconciliationReason: string,
    scope?: Partial<ForgeScope>,
  ): void {
    const resolved = normalizeScope(scope);
    this.db
      .prepare(
        `UPDATE findings SET status = ?, reconciliation_reason = ?, updated_at = ?
         WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND fingerprint = ?`,
      )
      .run(status, reconciliationReason, nowIso(), resolved.provider, resolved.instance, repoFullName, prNumber, fingerprint);
  }

  /**
   * Deletes pending claims (issue_number 0) left behind by a crashed creation
   * loop. Only safe at boot — while the process runs, an in-flight loop may own
   * such a row. Returns the number of claims removed.
   */
  clearOrphanedScanIssueClaims(): number {
    const result = this.db.prepare(`DELETE FROM scan_issues WHERE issue_number = 0`).run();
    return (result as { changes?: number }).changes ?? 0;
  }

  findLatestJobForPull(repoFullName: string, prNumber: number, headSha?: string, scope?: Partial<ForgeScope>, jobType?: string): JobRow | undefined {
    const resolved = normalizeScope(scope);
    if (headSha) {
      const typeClause = jobType ? "AND job_type = ?" : "";
      const values: unknown[] = [resolved.provider, resolved.instance, repoFullName, prNumber, headSha];
      if (jobType) values.push(jobType);
      return this.db
        .prepare(
          `SELECT * FROM jobs WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha = ? ${typeClause} ORDER BY id DESC LIMIT 1`,
        )
        .get(...values) as JobRow | undefined;
    }
    return this.db
      .prepare(
        `SELECT * FROM jobs WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, prNumber) as JobRow | undefined;
  }

  listDispatches(jobId: number): EscalationDispatchRow[] {
    return this.db
      .prepare(`SELECT * FROM escalation_dispatches WHERE job_id = ? ORDER BY id ASC`)
      .all(jobId) as EscalationDispatchRow[];
  }

  claimDispatch(input: {
    escalationId: string;
    jobId: number;
    provider: string;
    instance: string;
    repoFullName: string;
    prNumber: number;
    headSha: string;
    policy: string;
    targetKey: string;
    targetType: string;
  }): { created: boolean; row: EscalationDispatchRow } {
    const now = nowIso();
    const existing = this.db
      .prepare(
        `SELECT * FROM escalation_dispatches
         WHERE provider = ? AND instance = ? AND repo_full_name = ? AND pr_number = ? AND head_sha = ? AND policy = ? AND target_key = ?`,
      )
      .get(
        input.provider,
        input.instance,
        input.repoFullName,
        input.prNumber,
        input.headSha,
        input.policy,
        input.targetKey,
      ) as EscalationDispatchRow | undefined;
    if (existing) {
      if (existing.status === "dispatched" || existing.status === "dispatching") {
        return { created: false, row: existing };
      }
      this.updateDispatch(existing.id, "dispatching");
      return { created: true, row: { ...existing, status: "dispatching" } };
    }
    const insert = this.db
      .prepare(
        `INSERT INTO escalation_dispatches (
          escalation_id, job_id, provider, instance, repo_full_name, pr_number, head_sha, policy,
          target_key, target_type, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?)`,
      )
      .run(
        input.escalationId,
        input.jobId,
        input.provider,
        input.instance,
        input.repoFullName,
        input.prNumber,
        input.headSha,
        input.policy,
        input.targetKey,
        input.targetType,
        now,
        now,
      );
    const row = this.db
      .prepare(`SELECT * FROM escalation_dispatches WHERE id = ?`)
      .get(Number(insert.lastInsertRowid)) as EscalationDispatchRow;
    return { created: true, row };
  }

  updateDispatch(id: number, status: string, detail?: string): void {
    this.db
      .prepare(`UPDATE escalation_dispatches SET status = ?, detail = COALESCE(?, detail), updated_at = ? WHERE id = ?`)
      .run(status, detail ?? null, nowIso(), id);
  }

  listFindings(repoFullName: string, prNumber: number, scope?: Partial<ForgeScope>): FindingRow[] {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(
        `SELECT * FROM findings WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? ORDER BY id ASC`,
      )
      .all(resolved.provider, resolved.instance, repoFullName, prNumber) as FindingRow[];
  }

  getFinding(repoFullName: string, prNumber: number, fingerprint: string, scope?: Partial<ForgeScope>): FindingRow | undefined {
    const resolved = normalizeScope(scope);
    return this.db
      .prepare(
        `SELECT * FROM findings WHERE provider = ? AND provider_instance = ? AND repo_full_name = ? AND pr_number = ? AND fingerprint = ?`,
      )
      .get(resolved.provider, resolved.instance, repoFullName, prNumber, fingerprint) as FindingRow | undefined;
  }

  upsertFinding(input: {
    repoFullName: string;
    prNumber: number;
    fingerprint: string;
    scope?: Partial<ForgeScope>;
    status: FindingStatus;
    reviewedSha: string;
    currentSha?: string | null;
    githubThreadId?: string | null;
    githubCommentId?: string | null;
    originalPath?: string | null;
    originalLine?: number | null;
    currentPath?: string | null;
    currentLine?: number | null;
    category?: string | null;
    summary: string;
    body?: string | null;
    severity?: string | null;
    confidence?: number | null;
    dismissedBy?: string | null;
    dismissedAt?: string | null;
    dismissCommand?: string | null;
    reopenedBy?: string | null;
    reopenedAt?: string | null;
    reopenCommand?: string | null;
    reconciliationConfidence?: number | null;
    reconciliationReason?: string | null;
    publicationSurface?: FindingPublicationSurface | null;
    diffHunk?: string | null;
    diffNote?: string | null;
    lastJobId?: number | null;
  }): FindingRow {
    const scope = normalizeScope(input.scope);
    const existing = this.getFinding(input.repoFullName, input.prNumber, input.fingerprint, scope);
    if (
      existing?.status === "dismissed" &&
      input.status !== "dismissed" &&
      !(input.status === "open" && input.reopenedBy)
    ) {
      return existing;
    }
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO findings (
          repo_full_name, pr_number, provider, provider_instance, fingerprint, status, reviewed_sha, current_sha,
          github_thread_id, github_comment_id, original_path, original_line, current_path, current_line,
          category, summary, body, severity, confidence,
          dismissed_by, dismissed_at, dismiss_command, reopened_by, reopened_at, reopen_command,
          reconciliation_confidence, reconciliation_reason, publication_surface, diff_hunk, diff_note, last_job_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, provider_instance, repo_full_name, pr_number, fingerprint) DO UPDATE SET
          status = excluded.status,
          reviewed_sha = excluded.reviewed_sha,
          current_sha = COALESCE(excluded.current_sha, findings.current_sha),
          github_thread_id = COALESCE(excluded.github_thread_id, findings.github_thread_id),
          github_comment_id = COALESCE(excluded.github_comment_id, findings.github_comment_id),
          original_path = COALESCE(excluded.original_path, findings.original_path),
          original_line = COALESCE(excluded.original_line, findings.original_line),
          current_path = COALESCE(excluded.current_path, findings.current_path),
          current_line = COALESCE(excluded.current_line, findings.current_line),
          category = COALESCE(excluded.category, findings.category),
          summary = excluded.summary,
          body = COALESCE(excluded.body, findings.body),
          severity = COALESCE(excluded.severity, findings.severity),
          confidence = COALESCE(excluded.confidence, findings.confidence),
          dismissed_by = excluded.dismissed_by,
          dismissed_at = excluded.dismissed_at,
          dismiss_command = excluded.dismiss_command,
          reopened_by = excluded.reopened_by,
          reopened_at = excluded.reopened_at,
          reopen_command = excluded.reopen_command,
          reconciliation_confidence = COALESCE(excluded.reconciliation_confidence, findings.reconciliation_confidence),
          reconciliation_reason = COALESCE(excluded.reconciliation_reason, findings.reconciliation_reason),
          publication_surface = COALESCE(excluded.publication_surface, findings.publication_surface),
          diff_hunk = CASE
            WHEN excluded.diff_hunk IS NULL AND excluded.diff_note IS NULL THEN findings.diff_hunk
            ELSE excluded.diff_hunk
          END,
          diff_note = CASE
            WHEN excluded.diff_hunk IS NULL AND excluded.diff_note IS NULL THEN findings.diff_note
            ELSE excluded.diff_note
          END,
          last_job_id = COALESCE(excluded.last_job_id, findings.last_job_id),
          updated_at = excluded.updated_at`,
      )
      .run(
        input.repoFullName,
        input.prNumber,
        scope.provider,
        scope.instance,
        input.fingerprint,
        input.status,
        input.reviewedSha,
        input.currentSha ?? null,
        input.githubThreadId ?? null,
        input.githubCommentId ?? null,
        input.originalPath ?? null,
        input.originalLine ?? null,
        input.currentPath ?? null,
        input.currentLine ?? null,
        input.category ?? null,
        input.summary,
        input.body ?? null,
        input.severity ?? null,
        input.confidence ?? null,
        input.dismissedBy ?? null,
        input.dismissedAt ?? null,
        input.dismissCommand ?? null,
        input.reopenedBy ?? null,
        input.reopenedAt ?? null,
        input.reopenCommand ?? null,
        input.reconciliationConfidence ?? null,
        input.reconciliationReason ?? null,
        input.publicationSurface ?? null,
        input.diffHunk ?? null,
        input.diffNote ?? null,
        input.lastJobId ?? null,
        now,
        now,
      );
    const row = this.getFinding(input.repoFullName, input.prNumber, input.fingerprint, scope);
    if (!row) throw new Error("failed to upsert finding");
    return row;
  }

  dismissFinding(input: {
    repoFullName: string;
    prNumber: number;
    fingerprint: string;
    scope?: Partial<ForgeScope>;
    actor: string;
    command: string;
    reviewedSha: string;
    githubThreadId?: string | null;
    githubCommentId?: string | null;
    summary: string;
    path?: string | null;
    line?: number | null;
    category?: string | null;
    severity?: string | null;
    body?: string | null;
  }): { finding: FindingRow; changed: boolean } {
    const scope = normalizeScope(input.scope);
    const existing = this.getFinding(input.repoFullName, input.prNumber, input.fingerprint, scope);
    if (existing?.status === "dismissed") {
      return { finding: existing, changed: false };
    }
    const finding = this.upsertFinding({
      repoFullName: input.repoFullName,
      prNumber: input.prNumber,
      fingerprint: input.fingerprint,
      scope,
      status: "dismissed",
      reviewedSha: existing?.reviewed_sha ?? input.reviewedSha,
      currentSha: input.reviewedSha,
      githubThreadId: input.githubThreadId ?? existing?.github_thread_id,
      githubCommentId: input.githubCommentId ?? existing?.github_comment_id,
      originalPath: existing?.original_path ?? input.path,
      originalLine: existing?.original_line ?? input.line,
      currentPath: input.path ?? existing?.current_path,
      currentLine: input.line ?? existing?.current_line,
      category: input.category ?? existing?.category,
      summary: existing?.summary || input.summary,
      body: input.body ?? existing?.body,
      severity: input.severity ?? existing?.severity,
      dismissedBy: input.actor,
      dismissedAt: nowIso(),
      dismissCommand: input.command,
    });
    return { finding, changed: true };
  }

  reopenFinding(input: {
    repoFullName: string;
    prNumber: number;
    fingerprint: string;
    scope?: Partial<ForgeScope>;
    actor: string;
    command: string;
    reviewedSha: string;
    githubThreadId?: string | null;
    githubCommentId?: string | null;
    summary: string;
  }): { finding: FindingRow; changed: boolean } {
    const scope = normalizeScope(input.scope);
    const existing = this.getFinding(input.repoFullName, input.prNumber, input.fingerprint, scope);
    if (existing && existing.status !== "dismissed") {
      return { finding: existing, changed: false };
    }
    const finding = this.upsertFinding({
      repoFullName: input.repoFullName,
      prNumber: input.prNumber,
      fingerprint: input.fingerprint,
      scope,
      status: "open",
      reviewedSha: existing?.reviewed_sha ?? input.reviewedSha,
      currentSha: input.reviewedSha,
      githubThreadId: input.githubThreadId ?? existing?.github_thread_id,
      githubCommentId: input.githubCommentId ?? existing?.github_comment_id,
      originalPath: existing?.original_path,
      originalLine: existing?.original_line,
      currentPath: existing?.current_path,
      currentLine: existing?.current_line,
      category: existing?.category,
      summary: existing?.summary || input.summary,
      body: existing?.body,
      severity: existing?.severity,
      dismissedBy: null,
      dismissedAt: null,
      dismissCommand: null,
      reopenedBy: input.actor,
      reopenedAt: nowIso(),
      reopenCommand: input.command,
    });
    return { finding, changed: true };
  }

  claimWebhookDelivery(
    deliveryId: string,
    event: string,
    result: string,
    scope?: Partial<ForgeScope>,
    context?: WebhookDeliveryContext,
  ): boolean {
    if (!deliveryId) return true;
    const resolved = normalizeScope(scope);
    // The ignored flag is derived here — the single sniff point for the
    // result-prefix vocabulary — so every consumer gates on the stored column.
    const ignored = result.startsWith(IGNORED_RESULT_PREFIX) ? 1 : 0;
    const insert = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_deliveries (delivery_id, event, result, ignored, created_at, provider, provider_instance, repo_full_name, action, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        deliveryId,
        event,
        result,
        ignored,
        nowIso(),
        resolved.provider,
        resolved.instance,
        context?.repoFullName ?? null,
        context?.action ?? null,
        context?.actor ?? null,
      );
    if (insert.changes === 0) {
      // The row exists: a previously ignored delivery that a redelivery now
      // handled (rate-limit window passed, job landed, …) takes the real
      // outcome; a redelivery still ignored keeps the first reason. Context
      // columns only backfill — never overwrite a claim's own result or
      // context.
      this.db
        .prepare(
          `UPDATE webhook_deliveries SET
            result = CASE WHEN ignored = 1 AND ? = 0 THEN ? ELSE result END,
            ignored = CASE WHEN ignored = 1 AND ? = 0 THEN 0 ELSE ignored END,
            repo_full_name = COALESCE(repo_full_name, ?),
            action = COALESCE(action, ?),
            actor = COALESCE(actor, ?)
          WHERE provider = ? AND provider_instance = ? AND delivery_id = ?`,
        )
        .run(
          ignored,
          result,
          ignored,
          context?.repoFullName ?? null,
          context?.action ?? null,
          context?.actor ?? null,
          resolved.provider,
          resolved.instance,
          deliveryId,
        );
    }
    return insert.changes > 0;
  }

  /** Newest-first delivery log for the /config/deliveries page. `before` is a
   * keyset cursor on (created_at, delivery_id) — value columns, not rowid, so
   * issued links survive a VACUUM (webhook_deliveries has a composite TEXT
   * primary key, so rowids are not stable across one). created_at is the
   * insert-time ISO stamp; delivery_id breaks same-millisecond ties. */
  listWebhookDeliveries(
    options: { limit?: number; before?: { createdAt: string; deliveryId: string } } = {},
  ): WebhookDeliveryRow[] {
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 100), 500));
    const columns =
      "provider, provider_instance, delivery_id, event, action, repo_full_name, actor, result, ignored, created_at";
    if (options.before != null) {
      return this.db
        .prepare(
          `SELECT ${columns} FROM webhook_deliveries
           WHERE created_at < ? OR (created_at = ? AND delivery_id < ?)
           ORDER BY created_at DESC, delivery_id DESC LIMIT ?`,
        )
        .all(options.before.createdAt, options.before.createdAt, options.before.deliveryId, limit) as WebhookDeliveryRow[];
    }
    return this.db
      .prepare(`SELECT ${columns} FROM webhook_deliveries ORDER BY created_at DESC, delivery_id DESC LIMIT ?`)
      .all(limit) as WebhookDeliveryRow[];
  }

  /** Delivery dedup gate. Ignored rows are observational only — they do NOT
   * dedup, so a redelivery of a transiently ignored event (rate limited,
   * escalated before any job existed) still reprocesses, restoring the
   * pre-logging retry behavior. Handled results (enqueued, commands, …) gate
   * redeliveries to `duplicate` as before. */
  hasWebhookDelivery(deliveryId: string, scope?: Partial<ForgeScope>): boolean {
    if (!deliveryId) return false;
    const resolved = normalizeScope(scope);
    const row = this.db
      .prepare(
        `SELECT delivery_id FROM webhook_deliveries WHERE provider = ? AND provider_instance = ? AND delivery_id = ? AND ignored = 0`,
      )
      .get(resolved.provider, resolved.instance, deliveryId) as { delivery_id: string } | undefined;
    return Boolean(row);
  }

  claimReviewCommand(
    commentId: string,
    deliveryId: string,
    command: string,
    result: string,
    scope?: Partial<ForgeScope>,
  ): boolean {
    const resolved = normalizeScope(scope);
    const insert = this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_review_commands (comment_id, delivery_id, command, result, created_at, provider, provider_instance)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(commentId, deliveryId, command, result, nowIso(), resolved.provider, resolved.instance);
    return insert.changes > 0;
  }

  hasReviewCommand(commentId: string, scope?: Partial<ForgeScope>): boolean {
    const resolved = normalizeScope(scope);
    const row = this.db
      .prepare(
        `SELECT comment_id FROM processed_review_commands WHERE provider = ? AND provider_instance = ? AND comment_id = ?`,
      )
      .get(resolved.provider, resolved.instance, commentId) as { comment_id: string } | undefined;
    return Boolean(row);
  }
}

// LIKE escaping for user-supplied stack ids ('_' and '%' are wildcards).
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function skipReason(existing: JobRow): string | undefined {
  if (existing.github_review_id) return "already published for this SHA";
  if (TERMINAL_SKIP_REQUEUE.includes(existing.state) && existing.state !== "failed") {
    return `job already ${existing.state} for this SHA`;
  }
  if (existing.state === "failed") return "failed job exists for this SHA; not auto-retried";
  if (existing.state === "stale") return "job already marked stale";
  if (existing.state === "cancelled") return "job cancelled";
  return "duplicate";
}
