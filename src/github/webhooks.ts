import { verify } from "@octokit/webhooks-methods";
import type { Config, PullRequestAction } from "../config.js";
import { TERMINAL_JOB_STATES } from "../config.js";
import { canIssueOverride, parseOverrideCommand } from "../findings/commands.js";
import { commandMentionNames } from "../mentions.js";
import {
  isMaomaoLogin,
  isMaomaoThread,
  findingComment,
  parseThreadFindingMarker,
  threadContainsComment,
  type GithubPort,
  type ManualTriggerPort,
  type ReviewThread,
} from "./client.js";
import { createHash, randomUUID } from "node:crypto";
import type { EnqueueResult, JobStore } from "../jobs/store.js";
import { enqueuePullJob } from "../jobs/enqueue.js";
import { extractStackBodyMarker, looksLikeStackCommand, parseStackCommand, resolveStackChain, stackDedupPrefix, validateStackMembers, type StackBodyMarker, type StackCommand } from "../stacks/commands.js";
import { upsertStackComment, upsertStackSuppressionNote } from "../stacks/comments.js";
import type { ResolvedPull } from "./client.js";
import { cancelJobsForPull } from "../jobs/cancel.js";
import { logAuthorizationRejection, logRateLimited, positiveGithubId, rejectUnauthorized } from "./authorize.js";
import { registerQueuedReviewer } from "./reviewer-request.js";
import { describeThreadResolveError } from "./errors.js";
import { repoRateLimitActive, type RepoRateLimiter } from "./rate-limit.js";
import {
  commentLooksLikeMaomaoEscalation,
  isBotActor,
  mentionsEscalateCommand,
  mentionsResetRoundsCommand,
  mentionsReviewCommand,
} from "../routing/escalation.js";
import { isBlockingCapReview } from "../jobs/review-rounds.js";
import {
  REVIEW_CAP_CHECK_LABEL,
  REVIEW_CAP_CHECK_NAME,
  REVIEW_CAP_EXTERNAL_PREFIX,
  reviewCapCheckInput,
} from "../checks/review-cap.js";
import { REVIEW_CHECK_NAME, ReviewCheckPublisher } from "../checks/review-check.js";
import { ForgeRegistry } from "../forge/registry.js";
import { DEFAULT_FORGE_SCOPE } from "../forge/types.js";
import { enqueueClaimResult, emitWebhookHandled, recordWebhookDelivery } from "../forge/deliveries.js";
import { logForgeWrite } from "../telemetry/forge-log.js";
import { mergeGroupMetadata, mergeGroupPrimaryPrNumber, parseMergeGroupPayload } from "./merge-group.js";
import { MERGE_READINESS_NAME } from "../merge/lifecycle.js";
import { TRUSTED_CHECK_NAMES, trustedCheckNativeName } from "../checks/trusted.js";

export interface WebhookRequest {
  event: string;
  deliveryId: string;
  signature: string;
  rawBody: string;
}

export type WebhookHandleResult = {
  status: number;
  body: Record<string, unknown>;
  enqueue?: EnqueueResult;
  dispatchJobId?: number;
};

// Structured skip record for a delivery that was seen but produced no work —
// the machine-readable replacement for the old free-text console.warns. One
// `maomao.job_skipped` line plus a reason-keyed counter point, so "how many
// jobs did a pause swallow?" is a group-by in OpenObserve.
function logJobSkipped(
  store: JobStore,
  input: {
    reason: string;
    repo: string;
    pr?: number | null;
    event: string;
    deliveryId?: string;
    expiresAt?: string;
  },
): void {
  store.appLog("job_skipped", {
    level: "warn",
    provider: "github",
    reason: input.reason,
    repo: input.repo,
    pr: input.pr ?? null,
    // Not `event`: that key would collide with the app-log line's own
    // `event: maomao.job_skipped` name in appLogPayload's spread.
    webhook_event: input.event,
    delivery_id: input.deliveryId || null,
    ...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
  });
  store.appCounter("maomao.webhook.skips", { provider: "github", reason: input.reason });
}

// One structured `maomao.stack_command` record per stack lifecycle terminal
// point — declared, started, triggered, rechecked, deduped, refused — keyed
// by the same result string the delivery row claims. Called from the shared
// finish closures so every command path (comment and PR-body alike) emits
// exactly one record without the run* functions each having to remember to.
function emitStackCommandLog(
  store: JobStore,
  input: {
    repo: string;
    pr: number;
    actor: string;
    webhookEvent: string;
    result: string;
    body: Record<string, unknown>;
  },
): void {
  const body = input.body;
  store.appLog("stack_command", {
    level: body.error != null ? "warn" : "info",
    provider: "github",
    result: input.result,
    command: body.command ?? null,
    stack_id: body.stackId ?? null,
    repo: input.repo,
    pr: input.pr,
    actor: input.actor,
    webhook_event: input.webhookEvent,
    member_count: body.memberCount ?? null,
    job_id: body.jobId ?? null,
    enqueued: body.enqueued ?? null,
    error: body.error ?? null,
  });
}

export interface IssueCommentWebhookPayload {
  action?: string;
  installation?: { id?: number; account?: { id?: number } };
  repository?: {
    id?: number;
    full_name?: string;
    name?: string;
    owner?: { login?: string; id?: number };
  };
  issue?: {
    number?: number;
    pull_request?: { url?: string };
  };
  comment?: {
    id?: number;
    body?: string | null;
    user?: { login?: string; type?: string };
    author_association?: string;
  };
  sender?: { login?: string; type?: string };
}

export interface ReviewCommentWebhookPayload {
  action?: string;
  installation?: { id?: number };
  repository?: {
    full_name?: string;
    name?: string;
    owner?: { login?: string };
  };
  pull_request?: {
    number?: number;
    head?: { sha?: string };
  };
  comment?: {
    id?: number;
    node_id?: string;
    body?: string;
    path?: string | null;
    in_reply_to_id?: number | null;
    user?: { login?: string; type?: string };
    author_association?: string;
  };
}

export interface PullRequestWebhookPayload {
  action?: string;
  installation?: { id?: number; account?: { id?: number } };
  repository?: {
    id?: number;
    full_name?: string;
    name?: string;
    owner?: { login?: string; id?: number };
  };
  pull_request?: {
    number?: number;
    title?: string;
    body?: string | null;
    html_url?: string;
    draft?: boolean;
    merged?: boolean;
    state?: string;
    updated_at?: string;
    requested_reviewers?: Array<{ login?: string }>;
    user?: { login?: string; type?: string };
    author_association?: string;
    base?: { sha?: string; ref?: string };
    head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
  };
}

export interface CheckRunWebhookPayload {
  action?: string;
  installation?: { id?: number; account?: { id?: number } };
  repository?: {
    id?: number;
    full_name?: string;
    name?: string;
    owner?: { login?: string; id?: number };
  };
  check_run?: {
    id?: number;
    name?: string;
    head_sha?: string;
    pull_requests?: Array<{
      number?: number;
      base?: { sha?: string; ref?: string };
      head?: { sha?: string; ref?: string };
    }>;
  };
  sender?: { login?: string; type?: string };
}

export interface CheckSuiteWebhookPayload {
  action?: string;
  installation?: { id?: number; account?: { id?: number } };
  repository?: {
    id?: number;
    full_name?: string;
    name?: string;
    owner?: { login?: string; id?: number };
  };
  check_suite?: {
    id?: number;
    head_sha?: string;
    pull_requests?: Array<{
      number?: number;
      base?: { sha?: string; ref?: string };
      head?: { sha?: string; ref?: string };
    }>;
  };
  sender?: { login?: string; type?: string };
}

export async function verifyGithubSignature(secret: string, rawBody: string, signature: string): Promise<boolean> {
  if (!secret || !signature) return false;
  try {
    return await verify(secret, rawBody, signature);
  } catch {
    return false;
  }
}

export function shouldHandlePullRequest(config: Config, payload: PullRequestWebhookPayload): {
  handle: boolean;
  reason?: string;
} {
  const action = payload.action as PullRequestAction | undefined;
  if (!action || !config.pullRequestActions.includes(action)) {
    return { handle: false, reason: `ignored action ${payload.action ?? "unknown"}` };
  }
  if (payload.pull_request?.draft && !config.reviewDrafts) {
    return { handle: false, reason: "ignored draft pull request" };
  }
  return { handle: true };
}

function numericId(value: unknown): number | undefined {
  return positiveGithubId(value);
}

export function parsePullRequestPayload(payload: PullRequestWebhookPayload): {
  installationId: number;
  githubAccountId?: number;
  githubRepositoryId?: number;
  repoFullName: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  prTitle: string;
  prBody: string;
  prHtmlUrl: string;
  prAuthor: string;
  prAuthorType?: string;
  prAuthorAssociation?: string;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  draft: boolean;
  state: string;
  pullUpdatedAt?: string;
  reviewRequested?: boolean;
  /** Null = deleted-fork head; undefined = field absent from the payload. */
  headRepoFullName?: string | null;
} {
  const installationId = numericId(payload.installation?.id);
  const githubAccountId =
    numericId(payload.installation?.account?.id) ?? numericId(payload.repository?.owner?.id);
  const githubRepositoryId = numericId(payload.repository?.id);
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const pr = payload.pull_request;
  if (!installationId || !repoOwner || !repoName || !repoFullName || !pr?.number || !pr.head?.sha || !pr.base?.sha) {
    throw new Error("webhook payload missing installation, repository, or pull request SHAs");
  }
  return {
    installationId,
    githubAccountId,
    githubRepositoryId,
    repoFullName,
    repoOwner,
    repoName,
    prNumber: pr.number,
    prTitle: pr.title ?? "",
    prBody: pr.body ?? "",
    prHtmlUrl: pr.html_url ?? "",
    prAuthor: pr.user?.login ?? "",
    prAuthorType: pr.user?.type,
    prAuthorAssociation: pr.author_association,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    baseRef: pr.base.ref ?? "",
    headRef: pr.head.ref ?? "",
    draft: pr.draft === true,
    state: pr.state ?? (payload.action === "closed" ? "closed" : "open"),
    pullUpdatedAt: pr.updated_at,
    reviewRequested: Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers.length > 0 : undefined,
    headRepoFullName: pr.head.repo === null ? null : (pr.head.repo?.full_name ?? undefined),
  };
}

function ignored(reason: string): WebhookHandleResult {
  return { status: 202, body: { ok: true, ignored: true, reason } };
}

/**
 * `pull_request.closed` with the authoritative `merged: true` flag: cancel every
 * non-terminal review job for that repository + PR (all head SHAs) through the
 * centralized cancellation service, and record the merge itself so later push
 * deliveries cannot enqueue work for the merged pull. Fails safe — an
 * incomplete payload or an uncertain merge state cancels nothing. Matches on
 * repo full name; a rename between enqueue and merge cancels nothing wrong,
 * but surviving jobs may still post to the merged pull.
 */
function handlePullClosed(
  input: {
    config: Config;
    store: JobStore;
    request: WebhookRequest;
    abortJobs?: (jobIds: number[]) => void;
  },
  payload: PullRequestWebhookPayload,
): WebhookHandleResult {
  const installationId = numericId(payload.installation?.id);
  const githubAccountId =
    numericId(payload.installation?.account?.id) ?? numericId(payload.repository?.owner?.id);
  const githubRepositoryId = numericId(payload.repository?.id);
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const prNumber = payload.pull_request?.number;
  if (!installationId || !repoOwner || !repoName || !repoFullName || !prNumber) {
    if (payload.pull_request?.merged === true) {
      // A merged pull we could not bind to an installation/repo left jobs
      // running with a 2xx answer; that must be visible somewhere.
      console.warn(
        `webhook: merged pull_request.closed payload missing context; nothing cancelled (delivery ${input.request.deliveryId || "unknown"})`,
      );
    }
    return ignored("closed payload missing installation, repository, or pull request context");
  }
  const auth = rejectUnauthorized(input.config, {
    installationId,
    accountId: githubAccountId,
    repositoryId: githubRepositoryId,
  });
  if (!auth.ok) {
    return ignored(auth.reason);
  }
  input.store.markGuidedInboxPullClosed(repoFullName, prNumber, payload.pull_request?.updated_at);
  // Never infer a merge from the PR merely being closed.
  if (payload.pull_request?.merged !== true) {
    return ignored("pull request closed without merge");
  }
  if (input.store.hasWebhookDelivery(input.request.deliveryId)) {
    return { status: 200, body: { ok: true, duplicate: true, reason: "duplicate delivery" } };
  }
  const deliveryId = input.request.deliveryId;
  // Record the merge before cancelling: the marker must exist even when no
  // job was active at merge time (the common case), because the enqueue gate
  // reads it and merged pulls cannot be reopened.
  input.store.markPullMerged(repoFullName, prNumber, deliveryId || null, undefined, payload.pull_request?.head?.sha);
  const { cancelledJobIds } = cancelJobsForPull(input.store, {
    repoFullName,
    prNumber,
    reason: "pr_merged",
    note: deliveryId ? `webhook delivery ${deliveryId}` : undefined,
    // Abort in-memory work before anything below can fail: cancellation is
    // idempotent, so a redelivery after a mid-handler crash retries safely.
    onCancelled: input.abortJobs,
  });
  // Claim only after cancelling: a crash in between must let the redelivery
  // retry, not report duplicate.
  input.store.claimWebhookDelivery(deliveryId, input.request.event, "pr_merged_cancel");
  return {
    status: 200,
    body: { ok: true, cancelled: cancelledJobIds.length, cancelledJobIds, repoFullName, prNumber },
  };
}

export interface GithubWebhookInput {
  config: Config;
  store: JobStore;
  request: WebhookRequest;
  rateLimiter?: RepoRateLimiter;
  github?: GithubPort & Partial<ManualTriggerPort>;
  /** Queue hook so cancelled jobs are dropped from memory before the claim/audit steps. */
  abortJobs?: (jobIds: number[]) => void;
}

export async function handleGithubWebhook(input: GithubWebhookInput): Promise<WebhookHandleResult> {
  const startedAt = Date.now();
  const result = await handleGithubWebhookRequest(input);
  // Boundary bookkeeping: record verified deliveries the inner handlers left
  // unclaimed — every `ignored` answer (unsupported events, non-command
  // comments, out-of-scope actions) plus clean `ok` results. Failures stay
  // unclaimed so redeliveries can retry.
  recordWebhookDelivery({
    store: input.store,
    deliveryId: input.request.deliveryId,
    event: input.request.event,
    rawBody: input.request.rawBody,
    result,
  });
  emitWebhookHandled(input.store, {
    provider: "github",
    event: input.request.event,
    deliveryId: input.request.deliveryId,
    result,
    durationMs: Date.now() - startedAt,
  });
  return result;
}

async function handleGithubWebhookRequest(input: GithubWebhookInput): Promise<WebhookHandleResult> {
  const valid = await verifyGithubSignature(
    input.config.github.webhookSecret,
    input.request.rawBody,
    input.request.signature,
  );
  if (!valid) {
    return { status: 401, body: { error: "invalid signature" } };
  }

  if (input.request.event === "ping") {
    return { status: 200, body: { ok: true, event: "ping" } };
  }

  if (input.request.event === "merge_group") {
    let payload: { action?: string };
    try {
      payload = JSON.parse(input.request.rawBody) as { action?: string };
    } catch {
      return { status: 400, body: { error: "invalid JSON" } };
    }
    if (payload.action !== "checks_requested") {
      return ignored(`ignored merge_group action ${payload.action ?? "unknown"}`);
    }
    try {
      const parsed = parseMergeGroupPayload(JSON.parse(input.request.rawBody));
      const auth = rejectUnauthorized(input.config, {
        installationId: parsed.installationId,
        accountId: parsed.githubAccountId,
        repositoryId: parsed.githubRepositoryId,
      });
      if (!auth.ok) return ignored(auth.reason);
      const first = parsed.participants[0];
      const enqueue = input.store.enqueue({
        repoFullName: parsed.repoFullName,
        repoOwner: parsed.repoOwner,
        repoName: parsed.repoName,
        installationId: parsed.installationId,
        ...(parsed.githubAccountId ? { githubAccountId: parsed.githubAccountId } : {}),
        ...(parsed.githubRepositoryId ? { githubRepositoryId: parsed.githubRepositoryId } : {}),
        prNumber: mergeGroupPrimaryPrNumber(parsed.headRef, parsed.participants),
        prTitle: `GitHub merge group for ${parsed.baseRef}`,
        prBody: parsed.participants.length
          ? `Native merge-group validation for ${parsed.participants.map((pr) => `#${pr.number}@${pr.headSha.slice(0, 12)}`).join(", ")}`
          : "Native merge-group validation; participant heads were not enumerated by the forge",
        prHtmlUrl: first?.htmlUrl ?? "",
        prAuthor: "github-merge-queue",
        baseSha: parsed.baseSha,
        headSha: parsed.headSha,
        baseRef: parsed.baseRef,
        headRef: parsed.headRef,
        webhookDeliveryId: input.request.deliveryId,
        webhookEvent: `${input.request.event}.${payload.action}`,
        reviewers: [],
        jobType: "merge_group_check",
        dedupKey: `merge-group:${parsed.headRef}`,
        mergeGroupJson: mergeGroupMetadata(parsed),
      });
      input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, enqueueClaimResult(enqueue));
      return {
        status: enqueue.created ? 202 : 200,
        body: { ok: true, jobId: enqueue.job.id, created: enqueue.created, skippedReason: enqueue.skippedReason, headSha: enqueue.job.head_sha },
        enqueue,
      };
    } catch (error) {
      return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  }

  if (input.request.event === "issue_comment") {
    return await handleIssueComment(input);
  }

  if (input.request.event === "pull_request_review_comment") {
    return handleReviewCommentWebhook(input);
  }

  if (input.request.event === "check_run") {
    return handleCheckRunWebhook(input);
  }

  if (input.request.event === "check_suite") {
    return handleCheckSuiteWebhook(input);
  }

  if (input.request.event !== "pull_request") {
    return ignored(`event ${input.request.event}`);
  }

  let payload: PullRequestWebhookPayload;
  try {
    payload = JSON.parse(input.request.rawBody) as PullRequestWebhookPayload;
  } catch {
    return { status: 400, body: { error: "invalid JSON" } };
  }

  let cachedPull: ReturnType<typeof parsePullRequestPayload> | undefined;
  try {
    const parsed = parsePullRequestPayload(payload);
    const cacheAuth = rejectUnauthorized(input.config, {
      installationId: parsed.installationId,
      accountId: parsed.githubAccountId,
      repositoryId: parsed.githubRepositoryId,
    });
    if (cacheAuth.ok) {
      if (payload.action !== "closed" && !input.store.hasMergedPull(parsed.repoFullName, parsed.prNumber)) input.store.upsertGuidedInboxPull(parsed);
      cachedPull = parsed;
    }
  } catch {
    // Malformed or incomplete payloads still use the event-specific fail-safe paths below.
  }

  if (payload.action === "closed") {
    return handlePullClosed(input, payload);
  }

  const decision = shouldHandlePullRequest(input.config, payload);
  if (!decision.handle) {
    return ignored(decision.reason ?? "ignored");
  }

  try {
    const parsed = cachedPull ?? parsePullRequestPayload(payload);
    const auth = rejectUnauthorized(input.config, {
      installationId: parsed.installationId,
      accountId: parsed.githubAccountId,
      repositoryId: parsed.githubRepositoryId,
    });
    if (!auth.ok) {
      return ignored(auth.reason);
    }

    // GitHub does not guarantee delivery order: a delayed or redelivered push
    // event arriving after the merge must not enqueue fresh work for a merged
    // pull. The marker is written by every verified merged close (even with
    // zero active jobs) and merged pulls cannot be reopened, so the gate is
    // permanent. Keyed by repo full name, so a rename slips past it.
    if (input.store.hasMergedPull(parsed.repoFullName, parsed.prNumber)) {
      logJobSkipped(input.store, {
        reason: "merged",
        repo: parsed.repoFullName,
        pr: parsed.prNumber,
        event: `${input.request.event}.${payload.action}`,
        deliveryId: input.request.deliveryId,
      });
      return ignored("pull request already merged; not enqueueing");
    }

    // Stack markers in the PR body (start/end/part of stack, or an
    // "issue X of Y" declaration — the line must be HTML-comment wrapped or
    // @mention-prefixed) suppress the automatic per-PR review and drive the stack
    // lifecycle instead. Checked before the pauses: markers are bookkeeping,
    // and an "end" marker reports the global pause rather than vanishing like
    // a skipped review. An unactionable marker (no client, unauthorized
    // actor) returns null and falls through to the normal review below.
    const stackMarker = extractStackBodyMarker(parsed.prBody);
    if (stackMarker) {
      // Marker handling can post comments — a redelivered event must not
      // duplicate them (the comment path dedupes by comment id already).
      if (input.store.hasWebhookDelivery(input.request.deliveryId)) {
        input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, "duplicate-delivery");
        return { status: 200, body: { ok: true, duplicate: true } };
      }
      const handled = await handleStackBodyMarker(input, parsed, payload, stackMarker);
      if (handled) return handled;
      // The marker fell through to the normal review — claim the delivery so
      // a redelivery does not re-post the marker's usage reply.
      input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, "marker-fallthrough");
    }

    // Instance-wide review pause: the operator's global switch stops every
    // automatic enqueue regardless of repository, so it is checked before the
    // per-repo pause. Same claim-and-log semantics as the repo pause below.
    const globalPause = input.store.getGlobalPause();
    if (globalPause) {
      input.store.claimWebhookDelivery(
        input.request.deliveryId,
        input.request.event,
        "paused (global)",
      );
      logJobSkipped(input.store, {
        reason: "global_pause",
        repo: parsed.repoFullName,
        pr: parsed.prNumber,
        event: `${input.request.event}.${payload.action}`,
        deliveryId: input.request.deliveryId,
      });
      return ignored("reviews paused globally");
    }

    // Timed repository pause (issue #99): while active, automatic
    // pull_request deliveries enqueue nothing and spend nothing. The skip is
    // claimed on the delivery row (idempotent across redelivery) and logged;
    // manual forms, scans, briefs, and stack commands are unaffected. An
    // expired pause falls through with no backfill of intermediate SHAs.
    const pause = input.store.getActivePause(parsed.repoFullName);
    if (pause) {
      input.store.claimWebhookDelivery(
        input.request.deliveryId,
        input.request.event,
        `paused (expires ${pause.expires_at})`,
      );
      logJobSkipped(input.store, {
        reason: "repo_pause",
        repo: parsed.repoFullName,
        pr: parsed.prNumber,
        event: `${input.request.event}.${payload.action}`,
        deliveryId: input.request.deliveryId,
        expiresAt: pause.expires_at,
      });
      return ignored(`automatic reviews paused until ${pause.expires_at}`);
    }

    const rateOn = repoRateLimitActive(input.config.repoRateLimitPerWindow, input.config.repoRateWindowMs);
    if (rateOn) {
      if (parsed.githubRepositoryId == null) {
        logAuthorizationRejection({
          installationId: parsed.installationId,
          reason: "missing repository id",
        });
        return ignored("missing repository id");
      }
      if (
        input.rateLimiter &&
        !input.rateLimiter.wouldAllow(
          parsed.githubRepositoryId,
          input.config.repoRateLimitPerWindow,
          input.config.repoRateWindowMs,
        )
      ) {
        logJobSkipped(input.store, {
          reason: "rate_limited",
          repo: parsed.repoFullName,
          pr: parsed.prNumber,
          event: `${input.request.event}.${payload.action}`,
          deliveryId: input.request.deliveryId,
        });
        logRateLimited({
          installationId: parsed.installationId,
          repositoryId: parsed.githubRepositoryId,
        });
        return ignored("rate limited");
      }
    }

    const enqueue = enqueuePullJob(input.store, input.config, {
      ...parsed,
      webhookDeliveryId: input.request.deliveryId,
      webhookEvent: `${input.request.event}.${payload.action}`,
    });
    if (
      enqueue.created &&
      rateOn &&
      parsed.githubRepositoryId != null &&
      input.rateLimiter
    ) {
      input.rateLimiter.record(
        parsed.githubRepositoryId,
        input.config.repoRateLimitPerWindow,
        input.config.repoRateWindowMs,
      );
    }
    if (enqueue.created && input.github) {
      await registerQueuedReviewer({
        github: input.github,
        config: input.config,
        store: input.store,
        job: enqueue.job,
      });
    }
    input.store.claimWebhookDelivery(
      input.request.deliveryId,
      input.request.event,
      enqueueClaimResult(enqueue),
    );
    return {
      status: enqueue.created ? 202 : 200,
      body: {
        ok: true,
        jobId: enqueue.job.id,
        created: enqueue.created,
        skippedReason: enqueue.skippedReason,
        staleJobIds: enqueue.staleJobIds,
        headSha: enqueue.job.head_sha,
      },
      enqueue,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `webhook: enqueue failed for ${input.request.event}.${payload.action} delivery ${input.request.deliveryId || "unknown"}: ${message}`,
    );
    return {
      status: 400,
      body: { error: message },
    };
  }
}

async function handleIssueComment(input: {
  config: Config;
  store: JobStore;
  request: WebhookRequest;
  github?: GithubPort & Partial<ManualTriggerPort>;
}): Promise<WebhookHandleResult> {
  let payload: IssueCommentWebhookPayload;
  try {
    payload = JSON.parse(input.request.rawBody) as IssueCommentWebhookPayload;
  } catch {
    return { status: 400, body: { error: "invalid JSON" } };
  }
  if (payload.action !== "created") {
    return { status: 202, body: { ok: true, ignored: true, reason: `ignored action ${payload.action ?? "unknown"}` } };
  }
  if (!payload.issue?.pull_request) {
    return { status: 202, body: { ok: true, ignored: true, reason: "not a pull request comment" } };
  }
  const body = payload.comment?.body ?? "";
  const actor = payload.comment?.user ?? payload.sender;
  // Stack commands run before the bot filter: allowlisted automation
  // identities (MAOMAO_STACK_AUTHORS) may issue them; every other actor is
  // authorized by collaborator permission inside the handler.
  const mentionNames = commandMentionNames(input.config.poisonAlert);
  const stackCommand = parseStackCommand(body);
  if (stackCommand || looksLikeStackCommand(body)) {
    return handleStackCommand(input, payload, stackCommand);
  }
  if (isBotActor({ login: actor?.login, type: actor?.type })) {
    return { status: 202, body: { ok: true, ignored: true, reason: "ignored bot comment" } };
  }
  if (commentLooksLikeMaomaoEscalation(body)) {
    return { status: 202, body: { ok: true, ignored: true, reason: "ignored maomao marker comment" } };
  }
  // "@<bot> reset-rounds" / "/maomao reset-rounds" — human reset of the
  // per-PR review-round cap (issue #261). A later push is not a reset.
  if (mentionsResetRoundsCommand(body, mentionNames)) {
    return handleResetRoundsCommand(input, payload);
  }
  // "@<bot> review" — explicit re-review request: enqueues a fresh full
  // specialist pass on the current head, never a verify-first run.
  if (mentionsReviewCommand(body, mentionNames)) {
    return handleReviewCommand(input, payload);
  }
  if (!mentionsEscalateCommand(body, mentionNames, input.config.poisonAlert.escalateCommand)) {
    return { status: 202, body: { ok: true, ignored: true, reason: "not an escalate command" } };
  }
  const installationId = payload.installation?.id;
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const prNumber = payload.issue.number;
  const actorLogin = actor?.login;
  if (!installationId || !repoOwner || !repoName || !repoFullName || !prNumber || !actorLogin || !input.github) {
    return { status: 202, body: { ok: true, ignored: true, reason: "missing github context" } };
  }
  const permission = await input.github.getCollaboratorPermission(installationId, repoOwner, repoName, actorLogin);
  if (!canIssueOverride(permission, payload.comment?.author_association)) {
    return { status: 202, body: { ok: true, ignored: true, reason: "actor is not authorized to escalate", actor: actorLogin, permission } };
  }
  const job = input.store.findLatestJobForPull(repoFullName, prNumber);
  if (!job) {
    return { status: 202, body: { ok: true, ignored: true, reason: "no maomao job for this pull request" } };
  }
  if (job.state === "cancelled" || job.state === "stale") {
    // The job can never dispatch; accepting would swallow the operator's
    // intent with a success response and no GitHub-visible trace.
    return {
      status: 202,
      body: { ok: true, ignored: true, reason: `job for this pull request is ${job.state}; not escalating` },
    };
  }
  input.store.patchJob(job.id, { manual_escalate_requested: 1 });
  input.store.log(job.id, `Authorized escalate command from ${actorLogin}`);
  // Claim with the command name like the GitLab escalate path so the
  // deliveries log shows "escalate", not a bare boundary-recorded "ok".
  input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, "escalate");
  return {
    status: 202,
    body: { ok: true, dispatchJobId: job.id, jobId: job.id, headSha: job.head_sha },
    dispatchJobId: job.id,
  };
}

// Stack commands (issue #99): "issue X of Y in stack <id>" declares a member,
// "top of stack <id>: #n,…" validates the whole stack and enqueues exactly one
// stack_review job, and "start of stack <id>" on the bottom PR + "end of stack
// <id>" on the top resolve the members from the branch layout instead. The
// same markers may live in a PR body (extractStackBodyMarker): any marker
// suppresses the automatic per-PR review until the end marker runs. Success
// leaves one self-updating marker comment per member PR (the only visible
// trace — no chatter); rejections get one actionable error comment. Duplicate
// comment deliveries are deduped by comment id so they can never double-post
// or double-enqueue.

/** Everything a stack command needs, whether it arrived as a PR comment or a PR body marker. */
interface StackCommandContext {
  input: {
    config: Config;
    store: JobStore;
    request: WebhookRequest;
    github?: GithubPort & Partial<ManualTriggerPort>;
    rateLimiter?: RepoRateLimiter;
  };
  installationId: number;
  repoOwner: string;
  repoName: string;
  repoFullName: string;
  prNumber: number;
  actorLogin: string;
  githubAccountId?: number;
  githubRepositoryId?: number;
  webhookEvent: string;
  /** The triggering PR already resolved — set on the body-marker path. */
  selfPull?: ResolvedPull;
  commentId?: number;
  /** True on the body-marker path: stack runs are automatic work there, so
   * the repo pause and per-repo rate limiter apply (comment commands are
   * deliberately exempt as manual operator acts). */
  enforceSpendControls?: boolean;
  finish: (result: string, body: Record<string, unknown>) => WebhookHandleResult;
}

const STACK_USAGE =
  `Not a stack command I can run. Use "start of stack <id>" here and "end of stack <id>" on the top PR, ` +
  `or declare each member ("issue X of Y in stack <id>") and trigger with "top of stack <id>: #a, #b" — ids are optional when they are unambiguous.`;

async function stackReply(ctx: StackCommandContext, text: string): Promise<void> {
  try {
    const posted = await ctx.input.github?.createIssueComment?.({
      installationId: ctx.installationId,
      owner: ctx.repoOwner,
      repo: ctx.repoName,
      pullNumber: ctx.prNumber,
      body: text,
    });
    logForgeWrite(ctx.input.store, {
      op: "reply",
      outcome: "posted",
      repo: ctx.repoFullName,
      pr: ctx.prNumber,
      id: posted?.id ?? null,
      url: posted?.url || null,
    });
  } catch (error) {
    logForgeWrite(ctx.input.store, {
      op: "reply",
      outcome: "failed",
      repo: ctx.repoFullName,
      pr: ctx.prNumber,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Dynamic text interpolated into posted comments — API error strings and
// anything else attacker-influenced — is rendered as a literal code span so
// it can never break or fake markdown in the reply.
function mdInline(text: string): string {
  return "`" + text.replace(/[\r\n]+/g, " ").replace(/`/g, "'") + "`";
}

type FullReviewRequest =
  | { kind: "upgraded"; jobId: number }
  | { kind: "in-flight"; jobId: number; state: string }
  | { kind: "retire-failed"; jobId: number }
  | { kind: "skipped"; jobId: number; skippedReason?: string }
  | { kind: "created"; jobId: number; enqueue: EnqueueResult };

/** Shared exact-head full-review enqueue semantics for operator-initiated reruns. */
async function enqueueFullReview(
  input: {
    config: Config;
    store: JobStore;
    github: GithubPort & Partial<ManualTriggerPort>;
  },
  options: {
    pull: ResolvedPull;
    installationId: number;
    webhookDeliveryId?: string;
    webhookEvent: string;
  },
): Promise<FullReviewRequest> {
  const { pull } = options;
  const occupant = input.store.reviewJobAtDedupSlot(pull.repoFullName, pull.prNumber, pull.headSha);
  if (occupant && !TERMINAL_JOB_STATES.includes(occupant.state)) {
    if (occupant.state === "queued" && occupant.review_mode === "verify") {
      input.store.patchJob(occupant.id, { review_mode: "full" });
      return { kind: "upgraded", jobId: occupant.id };
    }
    return { kind: "in-flight", jobId: occupant.id, state: occupant.state };
  }
  if (occupant) {
    const retired = input.store.retireJobDedupKey(occupant.id, `rereview:${occupant.id}`);
    if (!retired) return { kind: "retire-failed", jobId: occupant.id };
  }

  const enqueue = enqueuePullJob(input.store, input.config, {
    repoFullName: pull.repoFullName,
    repoOwner: pull.repoOwner,
    repoName: pull.repoName,
    installationId: options.installationId, // the webhook's installation — ResolvedPull leaves it 0
    githubAccountId: pull.accountId || undefined,
    githubRepositoryId: pull.repositoryId || undefined,
    prNumber: pull.prNumber,
    prTitle: pull.prTitle,
    prBody: pull.prBody,
    prHtmlUrl: pull.prHtmlUrl,
    prAuthor: pull.prAuthor,
    baseSha: pull.baseSha,
    headSha: pull.headSha,
    baseRef: pull.baseRef,
    headRef: pull.headRef,
    webhookDeliveryId: options.webhookDeliveryId,
    webhookEvent: options.webhookEvent,
    reviewMode: "full",
  });
  if (!enqueue.created) {
    return { kind: "skipped", jobId: enqueue.job.id, skippedReason: enqueue.skippedReason };
  }
  await registerQueuedReviewer({
    github: input.github,
    config: input.config,
    store: input.store,
    job: enqueue.job,
  });
  return { kind: "created", jobId: enqueue.job.id, enqueue };
}

/**
 * "@<bot> review": an explicit operator re-review request. Unlike escalate
 * (a flag on the latest job) this produces a fresh FULL pr_review at the
 * current head: a queued verify-first job upgrades in place, a terminal job
 * on the shared dedup slot (a completed verify pass, a prior review)
 * rekeys aside so the new job claims it, and an in-flight review is
 * reported rather than disturbed. Authorization mirrors the escalate
 * command.
 */
async function handleReviewCommand(
  input: {
    config: Config;
    store: JobStore;
    request: WebhookRequest;
    github?: GithubPort & Partial<ManualTriggerPort>;
  },
  payload: IssueCommentWebhookPayload,
): Promise<WebhookHandleResult> {
  const actor = payload.comment?.user ?? payload.sender;
  const actorLogin = actor?.login;
  const installationId = numericId(payload.installation?.id);
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const prNumber = payload.issue?.number;
  const commentId = numericId(payload.comment?.id);
  if (
    !installationId ||
    !repoOwner ||
    !repoName ||
    !repoFullName ||
    !prNumber ||
    !actorLogin ||
    !input.github ||
    typeof input.github.getPull !== "function"
  ) {
    return { status: 202, body: { ok: true, ignored: true, reason: "missing github context for re-review" } };
  }

  const finish = (result: string, body: Record<string, unknown>): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    if (commentId != null) input.store.claimReviewCommand(String(commentId), input.request.deliveryId, "review", result);
    return {
      status: 200,
      body,
      dispatchJobId: typeof body.dispatchJobId === "number" ? body.dispatchJobId : undefined,
      enqueue: body.enqueue as WebhookHandleResult["enqueue"],
    };
  };

  // Comment-level dedup: a retried delivery of the same comment must not
  // enqueue (or reply) twice.
  if (commentId != null && input.store.hasReviewCommand(String(commentId))) {
    return finish("duplicate", { ok: true, duplicate: true, reason: "duplicate command comment" });
  }

  const reply = async (text: string): Promise<void> => {
    try {
      const posted = await input.github?.createIssueComment?.({
        installationId,
        owner: repoOwner,
        repo: repoName,
        pullNumber: prNumber,
        body: text,
      });
      logForgeWrite(input.store, {
        op: "reply",
        outcome: "posted",
        repo: repoFullName,
        pr: prNumber,
        id: posted?.id ?? null,
        url: posted?.url || null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logForgeWrite(input.store, {
        op: "reply",
        outcome: "failed",
        repo: repoFullName,
        pr: prNumber,
        error: message,
      });
    }
  };

  const permission = await input.github.getCollaboratorPermission(installationId, repoOwner, repoName, actorLogin);
  if (!canIssueOverride(permission, payload.comment?.author_association)) {
    return finish("review-unauthorized", {
      ok: true,
      ignored: true,
      reason: "actor is not authorized to request a re-review",
      actor: actorLogin,
      permission,
    });
  }

  let pull: ResolvedPull;
  try {
    pull = await input.github.getPull(installationId, repoOwner, repoName, prNumber);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await reply(`Could not re-review: this pull request does not resolve (${mdInline(message)}).`);
    return finish("review-unresolved", { ok: false, error: `pull unresolved: ${message}` });
  }

  const auth = rejectUnauthorized(input.config, {
    installationId: pull.installationId || installationId,
    accountId: pull.accountId || numericId(payload.installation?.account?.id) || numericId(payload.repository?.owner?.id),
    repositoryId: pull.repositoryId || numericId(payload.repository?.id),
  });
  if (!auth.ok) {
    return finish("review-unauthorized-target", { ok: true, ignored: true, reason: auth.reason });
  }
  if (input.store.hasMergedPull(repoFullName, prNumber)) {
    await reply("Not re-reviewing — this pull request is already merged.");
    logJobSkipped(input.store, {
      reason: "merged",
      repo: repoFullName,
      pr: prNumber,
      event: input.request.event,
      deliveryId: input.request.deliveryId,
    });
    return finish("review-merged", { ok: true, ignored: true, reason: "pull request already merged" });
  }
  if (pull.draft && !input.config.reviewDrafts) {
    await reply("Not re-reviewing — this pull request is a draft.");
    logJobSkipped(input.store, {
      reason: "draft",
      repo: repoFullName,
      pr: prNumber,
      event: input.request.event,
      deliveryId: input.request.deliveryId,
    });
    return finish("review-draft", { ok: true, ignored: true, reason: "draft pull request" });
  }

  const rerun = await enqueueFullReview(
    { config: input.config, store: input.store, github: input.github },
    {
      pull,
      installationId,
      webhookDeliveryId: input.request.deliveryId,
      webhookEvent: "issue_comment.review",
    },
  );
  if (rerun.kind === "upgraded") {
    await reply(`Re-review requested — queued job ${rerun.jobId} upgraded to a full specialist review.`);
    return finish("review-upgraded", { ok: true, jobId: rerun.jobId, dispatchJobId: rerun.jobId });
  }
  if (rerun.kind === "in-flight") {
    await reply(`A review is already ${rerun.state} at this head — job ${rerun.jobId}.`);
    logJobSkipped(input.store, {
      reason: "in_flight",
      repo: repoFullName,
      pr: prNumber,
      event: input.request.event,
      deliveryId: input.request.deliveryId,
    });
    return finish("review-in-flight", { ok: true, jobId: rerun.jobId, reason: `job already ${rerun.state} for this SHA` });
  }
  if (rerun.kind === "retire-failed") {
    await reply(`Could not re-review — job ${rerun.jobId} still holds this head's review slot.`);
    logJobSkipped(input.store, {
      reason: "retire_failed",
      repo: repoFullName,
      pr: prNumber,
      event: input.request.event,
      deliveryId: input.request.deliveryId,
    });
    return finish("review-retire-failed", { ok: false, error: "could not retire dedup slot", jobId: rerun.jobId });
  }
  if (rerun.kind === "skipped") {
    await reply(`Re-review not queued — ${mdInline(rerun.skippedReason ?? "a job already exists for this head")}.`);
    logJobSkipped(input.store, {
      reason: "dedup",
      repo: repoFullName,
      pr: prNumber,
      event: input.request.event,
      deliveryId: input.request.deliveryId,
    });
    return finish("review-skipped", { ok: true, created: false, skippedReason: rerun.skippedReason, jobId: rerun.jobId });
  }
  await reply(`Queued a full re-review of ${mdInline(pull.headSha.slice(0, 8))} — job ${rerun.jobId}.`);
  return finish("review", { ok: true, created: true, jobId: rerun.jobId, enqueue: rerun.enqueue });
}

/**
 * Human reset for the per-PR review-round cap (issue #261). A later push is
 * not a reset. Operators comment `@maomao reset-rounds` or `/maomao reset-rounds`
 * with the same collaborator gate as `@maomao review`.
 */
async function handleResetRoundsCommand(
  input: {
    config: Config;
    store: JobStore;
    request: WebhookRequest;
    github?: GithubPort & Partial<ManualTriggerPort>;
  },
  payload: IssueCommentWebhookPayload,
): Promise<WebhookHandleResult> {
  const actor = payload.comment?.user ?? payload.sender;
  const actorLogin = actor?.login;
  const installationId = numericId(payload.installation?.id);
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const prNumber = payload.issue?.number;
  const commentId = numericId(payload.comment?.id);
  if (
    !installationId ||
    !repoOwner ||
    !repoName ||
    !repoFullName ||
    !prNumber ||
    !actorLogin ||
    !input.github
  ) {
    return { status: 202, body: { ok: true, ignored: true, reason: "missing github context for reset-rounds" } };
  }

  const finish = (result: string, body: Record<string, unknown>): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    if (commentId != null) input.store.claimReviewCommand(String(commentId), input.request.deliveryId, "reset-rounds", result);
    return { status: 200, body };
  };

  if (commentId != null && input.store.hasReviewCommand(String(commentId))) {
    return finish("duplicate", { ok: true, duplicate: true, reason: "duplicate command comment" });
  }

  const reply = async (text: string): Promise<void> => {
    try {
      const posted = await input.github?.createIssueComment?.({
        installationId,
        owner: repoOwner,
        repo: repoName,
        pullNumber: prNumber,
        body: text,
      });
      logForgeWrite(input.store, {
        op: "reply",
        outcome: "posted",
        repo: repoFullName,
        pr: prNumber,
        id: posted?.id ?? null,
        url: posted?.url || null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logForgeWrite(input.store, {
        op: "reply",
        outcome: "failed",
        repo: repoFullName,
        pr: prNumber,
        error: message,
      });
    }
  };

  const permission = await input.github.getCollaboratorPermission(installationId, repoOwner, repoName, actorLogin);
  if (!canIssueOverride(permission, payload.comment?.author_association)) {
    return finish("reset-rounds-unauthorized", {
      ok: true,
      ignored: true,
      reason: "actor is not authorized to reset review rounds",
      actor: actorLogin,
      permission,
    });
  }

  let pull: ResolvedPull | undefined;
  let pullLookupFailed = false;
  try {
    if (typeof input.github.getPull === "function") {
      pull = await input.github.getPull(installationId, repoOwner, repoName, prNumber);
    }
  } catch {
    pullLookupFailed = true;
    // Cycle reset still proceeds; GitHub writes below are skipped without a head SHA.
  }

  const auth = rejectUnauthorized(input.config, {
    installationId: pull?.installationId || installationId,
    accountId: pull?.accountId || numericId(payload.installation?.account?.id) || numericId(payload.repository?.owner?.id),
    repositoryId: pull?.repositoryId || numericId(payload.repository?.id),
  });
  if (!auth.ok) {
    return finish("reset-rounds-unauthorized-target", { ok: true, ignored: true, reason: auth.reason });
  }

  const cycleKey = {
    provider: DEFAULT_FORGE_SCOPE.provider,
    provider_instance: DEFAULT_FORGE_SCOPE.instance,
    repo_full_name: repoFullName,
    pr_number: prNumber,
  };
  input.store.resetReviewCycle(cycleKey, actorLogin);

  const headSha = pull?.headSha;
  const capEnabled = input.config.reviewRoundCap > 0;
  const jobAtHead = headSha ? input.store.reviewJobForComparison(repoFullName, prNumber, headSha) : undefined;
  let checkUpdated = false;
  const check = capEnabled
    ? reviewCapCheckInput({
        round: {
          shas: [],
          roundCount: 0,
          cap: input.config.reviewRoundCap,
          capEnabled: true,
          capReached: false,
          resetAt: null,
          latestSha: null,
        },
        reset: true,
      })
    : undefined;
  if (headSha && check) {
    // Only pair the audit row with a job that actually lives at this head —
    // synthesizing `{ ...oldJob, head_sha: liveHead }` would stamp the new
    // SHA onto an old job id / Details URL.
    if (jobAtHead) {
      const publisher = new ReviewCheckPublisher(
        {
          store: input.store,
          forge: new ForgeRegistry(input.github, input.config.github.appSlug),
          config: input.config,
          publicUrl: input.config.publicUrl,
        },
        {
          name: REVIEW_CAP_CHECK_NAME,
          label: REVIEW_CAP_CHECK_LABEL,
          externalPrefix: REVIEW_CAP_EXTERNAL_PREFIX,
        },
      );
      await publisher.publish(jobAtHead, check);
      const published = input.store.getCheckPublication({
        provider: jobAtHead.provider,
        providerInstance: jobAtHead.provider_instance,
        repoFullName,
        prNumber,
        headSha: jobAtHead.head_sha,
        name: REVIEW_CAP_CHECK_NAME,
      });
      checkUpdated = Boolean(published?.published_at);
    }
  }

  let dismissSweepRan = false;
  let dismissedCapReviews = 0;
  let dismissFailures = 0;
  let dismissListFailed = false;
  if (headSha && input.github.dismissReview && input.github.listReviews) {
    try {
      const reviews = await input.github.listReviews(installationId, repoOwner, repoName, prNumber);
      dismissSweepRan = true;
      for (const review of reviews) {
        if (!isBlockingCapReview(review)) continue;
        if (!isMaomaoLogin(review.userLogin, input.config.github.appSlug)) continue;
        try {
          await input.github.dismissReview({
            installationId,
            owner: repoOwner,
            repo: repoName,
            pullNumber: prNumber,
            reviewId: review.id,
            message: "Review-round cap was reset by an operator.",
          });
          dismissedCapReviews += 1;
        } catch (error) {
          dismissFailures += 1;
          console.warn(
            `reset-rounds: could not dismiss cap review ${review.id} on ${repoFullName}#${prNumber}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } catch (error) {
      dismissListFailed = true;
      console.warn(
        `reset-rounds: could not list reviews for ${repoFullName}#${prNumber}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const replyLines = [
    "Review-round cap reset. The next Maomao review starts a new cycle; a push without this command does not.",
  ];
  const standingApprove = "Standing cap-path APPROVE reviews are not withdrawn.";
  if (dismissSweepRan && dismissFailures > 0 && dismissedCapReviews > 0) {
    replyLines.push(
      `Dismissed ${dismissedCapReviews} cap-path REQUEST_CHANGES review(s); ${dismissFailures} could not be dismissed. ${standingApprove}`,
    );
  } else if (dismissSweepRan && dismissFailures > 0) {
    replyLines.push(
      `Could not dismiss ${dismissFailures} standing cap-path REQUEST_CHANGES review(s). ${standingApprove}`,
    );
  } else if (dismissSweepRan && dismissedCapReviews > 0) {
    replyLines.push(
      `Dismissed ${dismissedCapReviews} cap-path REQUEST_CHANGES review(s). ${standingApprove}`,
    );
  } else if (dismissSweepRan) {
    replyLines.push(`No standing cap-path REQUEST_CHANGES reviews to dismiss. ${standingApprove}`);
  } else if (pullLookupFailed || dismissListFailed) {
    replyLines.push(`Could not list or dismiss cap-path REQUEST_CHANGES reviews (API error). ${standingApprove}`);
  } else if (!headSha) {
    replyLines.push(
      `Could not list or dismiss cap-path REQUEST_CHANGES reviews (missing pull metadata). ${standingApprove}`,
    );
  }
  if (!capEnabled) {
    replyLines.push("`maomao/review-cap` is not published because `GITHUB_REVIEW_ROUND_CAP` is 0.");
  } else if (checkUpdated) {
    replyLines.push("If `maomao/review-cap` was failing, it is now non-failing on this head.");
  } else if (pullLookupFailed) {
    replyLines.push(
      "`maomao/review-cap` could not be republished on this head (API error). Confirm the check on GitHub; the next review will republish it.",
    );
  } else if (!headSha) {
    replyLines.push(
      "`maomao/review-cap` could not be republished on this head (missing pull metadata). Confirm the check on GitHub; the next review will republish it.",
    );
  } else if (!jobAtHead) {
    replyLines.push(
      "`maomao/review-cap` was not republished because no review job exists at this head yet; the next review will publish it as not-reached.",
    );
  } else {
    replyLines.push(
      "`maomao/review-cap` could not be republished on this head (Checks permission or API error). Confirm the check on GitHub; the next review will republish it.",
    );
  }
  await reply(replyLines.join(" "));
  return finish("reset-rounds", { ok: true, reset: true, actor: actorLogin, checkUpdated, capEnabled });
}

const RERUNNABLE_CHECK_NAMES = new Set([
  REVIEW_CHECK_NAME,
  REVIEW_CAP_CHECK_NAME,
  MERGE_READINESS_NAME,
  ...TRUSTED_CHECK_NAMES.map((name) => trustedCheckNativeName(name)),
]);

type CheckPullLink = {
  number?: number;
  head?: { sha?: string };
};

function matchingPayloadPullNumbers(pulls: CheckPullLink[], headSha: string): Set<number> {
  return new Set(
    pulls
      .filter((pull) => pull.number && (!pull.head?.sha || pull.head.sha === headSha))
      .map((pull) => pull.number!)
      .filter((number) => Number.isInteger(number) && number > 0),
  );
}

function resolveCheckRerunPullNumber(
  payloadPullNumbers: Set<number>,
  publicationPrNumbers: number[] = [],
): number | undefined {
  const publicationNumbers = [...new Set(publicationPrNumbers)].filter((number) => Number.isInteger(number) && number > 0);
  let candidates = publicationNumbers;
  if (candidates.length && payloadPullNumbers.size) {
    candidates = candidates.filter((number) => payloadPullNumbers.has(number));
  }
  if (!candidates.length && !publicationNumbers.length) {
    candidates = [...payloadPullNumbers];
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

async function processCheckRerequest(
  input: GithubWebhookInput,
  context: {
    resultPrefix: "check-run" | "check-suite";
    webhookEvent: "check_run.rerequested" | "check_suite.rerequested";
    objectNoun: "check run" | "check suite";
    headSha: string;
    publicationCheckName: string;
    installationId: number;
    accountId?: number;
    repositoryId?: number;
    repoOwner: string;
    repoName: string;
    repoFullName: string;
    actorLogin?: string;
    actorType?: string;
    payloadPullNumbers: Set<number>;
  },
): Promise<WebhookHandleResult> {
  const prefix = context.resultPrefix;
  const finish = (result: string, body: Record<string, unknown>, status = 200): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    return {
      status,
      body,
      dispatchJobId: typeof body.dispatchJobId === "number" ? body.dispatchJobId : undefined,
      enqueue: body.enqueue as WebhookHandleResult["enqueue"],
    };
  };
  const ignore = (result: string, reason: string, extra: Record<string, unknown> = {}) =>
    finish(result, { ok: true, ignored: true, reason, ...extra }, 202);

  if (!context.actorLogin || isBotActor({ login: context.actorLogin, type: context.actorType })) {
    return ignore(`${prefix}-unauthorized`, "check rerun requester is missing or is a bot");
  }
  if (!input.github || typeof input.github.getPull !== "function") {
    return ignore(`${prefix}-missing-github`, "missing github context for check rerun");
  }

  const publicationPrNumbers = input.store
    .listCheckPublicationsForHead({
      repoFullName: context.repoFullName,
      headSha: context.headSha,
      name: context.publicationCheckName,
    })
    .map((publication) => publication.pr_number);
  const prNumber = resolveCheckRerunPullNumber(context.payloadPullNumbers, publicationPrNumbers);
  if (!prNumber) {
    return ignore(`${prefix}-unresolved-pr`, `${context.objectNoun} is not linked to exactly one matching pull request`);
  }

  const permission = await input.github.getCollaboratorPermission(
    context.installationId,
    context.repoOwner,
    context.repoName,
    context.actorLogin,
  );
  if (!canIssueOverride(permission)) {
    return ignore(`${prefix}-unauthorized`, "actor is not authorized to rerun checks", { actor: context.actorLogin, permission });
  }

  let pull: ResolvedPull;
  try {
    pull = await input.github.getPull(context.installationId, context.repoOwner, context.repoName, prNumber);
  } catch (error) {
    return { status: 400, body: { error: `pull unresolved: ${error instanceof Error ? error.message : String(error)}` } };
  }

  const auth = rejectUnauthorized(input.config, {
    installationId: pull.installationId || context.installationId,
    accountId: pull.accountId || context.accountId,
    repositoryId: pull.repositoryId || context.repositoryId,
  });
  if (!auth.ok) return ignore(`${prefix}-unauthorized-target`, auth.reason);
  if (input.store.hasMergedPull(context.repoFullName, prNumber)) {
    return ignore(`${prefix}-merged`, "pull request already merged");
  }
  if (pull.draft && !input.config.reviewDrafts) {
    return ignore(`${prefix}-draft`, "draft pull request");
  }
  if (pull.headSha !== context.headSha) {
    return ignore(`${prefix}-stale`, `${context.objectNoun} SHA is not the pull request's current head`, {
      requestedHeadSha: context.headSha,
      currentHeadSha: pull.headSha,
    });
  }

  const rerun = await enqueueFullReview(
    { config: input.config, store: input.store, github: input.github },
    {
      pull,
      installationId: context.installationId,
      webhookDeliveryId: input.request.deliveryId,
      webhookEvent: context.webhookEvent,
    },
  );
  if (rerun.kind === "upgraded") {
    return finish(`${prefix}-rerun-upgraded`, { ok: true, jobId: rerun.jobId, dispatchJobId: rerun.jobId });
  }
  if (rerun.kind === "in-flight") {
    return finish(`${prefix}-rerun-in-flight`, { ok: true, jobId: rerun.jobId, reason: `job already ${rerun.state} for this SHA` });
  }
  if (rerun.kind === "retire-failed") {
    return finish(`${prefix}-rerun-retire-failed`, { ok: false, error: "could not retire dedup slot", jobId: rerun.jobId });
  }
  if (rerun.kind === "skipped") {
    return finish(`${prefix}-rerun-skipped`, {
      ok: true,
      created: false,
      skippedReason: rerun.skippedReason,
      jobId: rerun.jobId,
    });
  }
  return finish(`${prefix}-rerun`, { ok: true, created: true, jobId: rerun.jobId, enqueue: rerun.enqueue });
}

/**
 * GitHub's check-run rerun button produces `check_run.rerequested`. Maomao's
 * checks are publications from one exact-head review job rather than four
 * independently executable scanners, so any Maomao check rerun requeues that
 * whole job. The event still resolves the live pull and refuses a stale SHA.
 */
async function handleCheckRunWebhook(input: GithubWebhookInput): Promise<WebhookHandleResult> {
  let payload: CheckRunWebhookPayload;
  try {
    payload = JSON.parse(input.request.rawBody) as CheckRunWebhookPayload;
  } catch {
    return { status: 400, body: { error: "invalid JSON" } };
  }

  const finish = (result: string, body: Record<string, unknown>, status = 200): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    return {
      status,
      body,
      dispatchJobId: typeof body.dispatchJobId === "number" ? body.dispatchJobId : undefined,
      enqueue: body.enqueue as WebhookHandleResult["enqueue"],
    };
  };
  const ignore = (result: string, reason: string, extra: Record<string, unknown> = {}) =>
    finish(result, { ok: true, ignored: true, reason, ...extra }, 202);

  if (payload.action !== "rerequested") {
    return ignore(`check-run-action-${payload.action ?? "unknown"}`, `ignored check_run action ${payload.action ?? "unknown"}`);
  }
  const checkRun = payload.check_run;
  const installationId = numericId(payload.installation?.id);
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  if (!checkRun?.name || !checkRun.head_sha || !installationId || !repoOwner || !repoName || !repoFullName) {
    return { status: 400, body: { error: "check_run payload missing installation, repository, or check-run context" } };
  }
  if (!RERUNNABLE_CHECK_NAMES.has(checkRun.name)) {
    return ignore("check-run-not-maomao", `check run ${checkRun.name} is not managed by Maomao`);
  }

  return processCheckRerequest(input, {
    resultPrefix: "check-run",
    webhookEvent: "check_run.rerequested",
    objectNoun: "check run",
    headSha: checkRun.head_sha,
    publicationCheckName: checkRun.name,
    installationId,
    accountId: numericId(payload.installation?.account?.id) ?? numericId(payload.repository?.owner?.id),
    repositoryId: numericId(payload.repository?.id),
    repoOwner,
    repoName,
    repoFullName,
    actorLogin: payload.sender?.login,
    actorType: payload.sender?.type,
    payloadPullNumbers: matchingPayloadPullNumbers(checkRun.pull_requests ?? [], checkRun.head_sha),
  });
}

/**
 * GitHub's "re-run all checks" control targets the whole per-app check suite.
 * It has the same exact-head safety requirements as an individual check rerun.
 */
async function handleCheckSuiteWebhook(input: GithubWebhookInput): Promise<WebhookHandleResult> {
  let payload: CheckSuiteWebhookPayload;
  try {
    payload = JSON.parse(input.request.rawBody) as CheckSuiteWebhookPayload;
  } catch {
    return { status: 400, body: { error: "invalid JSON" } };
  }

  const finish = (result: string, body: Record<string, unknown>, status = 200): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    return { status, body };
  };
  const ignore = (result: string, reason: string) =>
    finish(result, { ok: true, ignored: true, reason }, 202);

  if (payload.action !== "rerequested") {
    return ignore(`check-suite-action-${payload.action ?? "unknown"}`, `ignored check_suite action ${payload.action ?? "unknown"}`);
  }
  const checkSuite = payload.check_suite;
  const installationId = numericId(payload.installation?.id);
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  if (!checkSuite?.head_sha || !installationId || !repoOwner || !repoName || !repoFullName) {
    return { status: 400, body: { error: "check_suite payload missing installation, repository, or check-suite context" } };
  }

  return processCheckRerequest(input, {
    resultPrefix: "check-suite",
    webhookEvent: "check_suite.rerequested",
    objectNoun: "check suite",
    headSha: checkSuite.head_sha,
    publicationCheckName: REVIEW_CHECK_NAME,
    installationId,
    accountId: numericId(payload.installation?.account?.id) ?? numericId(payload.repository?.owner?.id),
    repositoryId: numericId(payload.repository?.id),
    repoOwner,
    repoName,
    repoFullName,
    actorLogin: payload.sender?.login,
    actorType: payload.sender?.type,
    payloadPullNumbers: matchingPayloadPullNumbers(checkSuite.pull_requests ?? [], checkSuite.head_sha),
  });
}

// Stack commands are privileged: allowlisted bot identities, or humans with
// write-level authorization. Shared by the comment and PR-body entry points
// so the two paths can never drift apart on who may drive a stack.
async function authorizeStackActor(
  input: {
    config: Config;
    github?: GithubPort & Partial<ManualTriggerPort>;
  },
  actor: {
    login: string;
    type?: string;
    association?: string;
    installationId: number;
    repoOwner: string;
    repoName: string;
  },
): Promise<{ ok: true } | { ok: false; reason: string; permission?: string }> {
  if (isBotActor({ login: actor.login, type: actor.type })) {
    // Automation identities are admitted only via the explicit allowlist.
    if (!input.config.stackCommandAuthors.includes(actor.login.toLowerCase())) {
      return { ok: false, reason: "bot actor is not an allowlisted stack command author" };
    }
    return { ok: true };
  }
  const permission = await input.github!.getCollaboratorPermission(
    actor.installationId,
    actor.repoOwner,
    actor.repoName,
    actor.login,
  );
  if (!canIssueOverride(permission, actor.association)) {
    return { ok: false, reason: "actor is not authorized for stack commands", permission };
  }
  return { ok: true };
}

// "issue X of Y in stack <id>" records one member declaration. Shared by the
// comment and PR-body paths so both enforce the same conflict rules.
async function runStackDeclare(
  ctx: StackCommandContext,
  decl: { stackId: string; position: number; expectedCount: number },
): Promise<WebhookHandleResult> {
  const result = ctx.input.store.upsertStackDeclaration({
    repoFullName: ctx.repoFullName,
    stackId: decl.stackId,
    prNumber: ctx.prNumber,
    position: decl.position,
    expectedCount: decl.expectedCount,
    actor: ctx.actorLogin,
    commentId: ctx.commentId != null ? String(ctx.commentId) : undefined,
  });
  if (!result.ok) {
    await stackReply(ctx, `Could not record stack membership: ${result.error}.`);
    return ctx.finish("declare-conflict", { ok: true, command: "declare", stackId: decl.stackId, recorded: false, error: result.error });
  }
  if (result.created) {
    const declarations = ctx.input.store.listStackDeclarations(ctx.repoFullName, decl.stackId);
    await refreshStackComments(
      ctx,
      decl.stackId,
      declarations.map((d) => ({ position: d.position, prNumber: d.pr_number, expectedCount: d.expected_count })),
    );
  }
  return ctx.finish(result.created ? "declare-recorded" : "declare-duplicate", {
    ok: true,
    command: "declare",
    stackId: decl.stackId,
    recorded: result.created,
  });
}

// Every member PR carries one marker comment naming its position in the
// stack; each accepted declare/trigger rewrites all of them so a partial
// declaration set still shows the same shared picture. Per-member failures
// warn only — the comment is informational, the command still stands.
async function refreshStackComments(
  ctx: StackCommandContext,
  stackId: string,
  members: { position: number; prNumber: number; headSha?: string; expectedCount: number }[],
): Promise<void> {
  for (const member of members) {
    try {
      await upsertStackComment({
        github: ctx.input.github!,
        installationId: ctx.installationId,
        repoOwner: ctx.repoOwner,
        repoName: ctx.repoName,
        selfPrNumber: member.prNumber,
        stackId,
        expectedCount: member.expectedCount,
        members,
      });
    } catch (error) {
      logForgeWrite(ctx.input.store, {
        op: "stack_comment",
        outcome: "failed",
        repo: ctx.repoFullName,
        pr: member.prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// Stack-job identity is membership (issue #131): stack_id + the ordered PR
// set, not the member SHA vector. A mid/tip push lands on the same key and
// rechecks the existing job, while a PR joining or leaving the stack yields
// a new key whose job supersedes the old one.
function stackDedupKey(stackId: string, members: { prNumber: number }[]): string {
  const membership = members.map((m) => m.prNumber).join("/");
  return `${stackDedupPrefix(stackId)}@${createHash("sha1").update(membership).digest("hex").slice(0, 12)}`;
}

// The enqueue tail shared by "top of stack" and "end of stack": pause
// check, job enqueue, marker comments on every member, stack_run_members.
async function runStackEnqueue(
  ctx: StackCommandContext,
  stackId: string,
  pulls: ResolvedPull[],
  via: "top" | "end",
): Promise<WebhookHandleResult> {
  // Automatic stack triggers share the quiet deny path with pr_review: a
  // spend-control refusal claims the delivery and emits a structured skip
  // record, but leaves no PR comment — tip thrash must not flood the thread
  // (issue #130). Manual comment commands still get the actionable reply.
  const quietDeny = (reason: string, expiresAt?: string): void => {
    logJobSkipped(ctx.input.store, {
      reason,
      repo: ctx.repoFullName,
      pr: ctx.prNumber,
      event: ctx.webhookEvent,
      deliveryId: ctx.input.request.deliveryId,
      expiresAt,
    });
  };
  // A stack run is reviews: the global pause blocks it like any other
  // enqueue. Checked after validation so the reply is still a useful error.
  if (ctx.input.store.getGlobalPause()) {
    if (ctx.enforceSpendControls) {
      quietDeny("global_pause");
    } else {
      await stackReply(ctx, `Could not run stack "${stackId}": reviews are paused globally — resume on /pause.`);
    }
    return ctx.finish(`${via}-paused`, { ok: true, command: via, stackId, enqueued: false, error: "reviews paused globally" });
  }
  const rateOn = repoRateLimitActive(ctx.input.config.repoRateLimitPerWindow, ctx.input.config.repoRateWindowMs);
  // Stack-aware budget (issue #130): the first created job of a stack in a
  // window records the repo hit AND a per-stack marker; later re-triggers of
  // the same stack in that window only supersede, so they charge 0 and skip
  // the cap check entirely — tip thrash never burns N slots.
  const stackBudgetKey =
    ctx.githubRepositoryId != null ? `stack:${ctx.githubRepositoryId}:${stackId}` : "";
  const stackAlreadyCharged =
    rateOn &&
    stackBudgetKey !== "" &&
    ctx.input.rateLimiter != null &&
    ctx.input.rateLimiter.hasHitInWindow(stackBudgetKey, ctx.input.config.repoRateWindowMs);
  if (ctx.enforceSpendControls) {
    const repoPause = ctx.input.store.getActivePause(ctx.repoFullName);
    if (repoPause) {
      quietDeny("repo_pause", repoPause.expires_at);
      return ctx.finish(`${via}-paused`, { ok: true, command: via, stackId, enqueued: false, error: `paused until ${repoPause.expires_at}` });
    }
    if (rateOn && ctx.githubRepositoryId == null) {
      quietDeny("missing_repository_id");
      logAuthorizationRejection({ installationId: ctx.installationId, reason: "missing repository id" });
      return ctx.finish(`${via}-rate-limited`, { ok: true, command: via, stackId, enqueued: false, error: "missing repository id" });
    }
    if (
      rateOn &&
      !stackAlreadyCharged &&
      ctx.githubRepositoryId != null &&
      ctx.input.rateLimiter &&
      !ctx.input.rateLimiter.wouldAllow(
        ctx.githubRepositoryId,
        ctx.input.config.repoRateLimitPerWindow,
        ctx.input.config.repoRateWindowMs,
      )
    ) {
      quietDeny("rate_limited");
      logRateLimited({ installationId: ctx.installationId, repositoryId: ctx.githubRepositoryId });
      return ctx.finish(`${via}-rate-limited`, { ok: true, command: via, stackId, enqueued: false, error: "rate limited" });
    }
  }
  // Draft members are not reviewable by default — the same REVIEW_DRAFTS gate
  // every other entry point applies, fail-closed so an end trigger cannot
  // spend on work an author marked not-ready.
  if (!ctx.input.config.reviewDrafts) {
    const drafts = pulls.filter((pull) => pull.draft);
    if (drafts.length > 0) {
      await stackReply(
        ctx,
        `Could not run stack "${stackId}": ${drafts.map((p) => `#${p.prNumber}`).join(", ")} ${drafts.length > 1 ? "are" : "is"} still draft — mark ${drafts.length > 1 ? "them" : "it"} ready for review or set REVIEW_DRAFTS=true.`,
      );
      return ctx.finish(`${via}-drafts`, { ok: true, command: via, stackId, enqueued: false, error: "draft members" });
    }
  }
  const members = pulls.map((pull, index) => ({
    position: index + 1,
    prNumber: pull.prNumber,
    baseRef: pull.baseRef,
    headRef: pull.headRef,
    baseSha: pull.baseSha,
    headSha: pull.headSha,
    prTitle: pull.prTitle,
  }));
  const top = members[members.length - 1]!;
  const bottom = members[0]!;
  const topPull = pulls[pulls.length - 1]!;
  const dedupKey = stackDedupKey(stackId, members);
  // Membership change supersedes: every stack_review row for this stack on a
  // *different* key goes stale before enqueueing, and the ids fold into the
  // enqueue result so dispatchEnqueue aborts in-flight runs (a push must stop
  // a running review from publishing pre-push SHAs). The same-key row is kept
  // — enqueue() decides between re-pin (queued), abort+replace (in-flight),
  // or a re-queued child row (terminal).
  const staleJobIds = ctx.input.store.staleOpenStackJobs(ctx.repoFullName, stackId, dedupKey);
  const enqueue = ctx.input.store.enqueue({
    repoFullName: ctx.repoFullName,
    repoOwner: ctx.repoOwner,
    repoName: ctx.repoName,
    installationId: ctx.installationId,
    githubAccountId: ctx.githubAccountId,
    githubRepositoryId: ctx.githubRepositoryId,
    prNumber: top.prNumber,
    prTitle: topPull.prTitle,
    prBody: topPull.prBody,
    prHtmlUrl: topPull.prHtmlUrl,
    prAuthor: topPull.prAuthor,
    baseSha: bottom.baseSha,
    headSha: top.headSha,
    baseRef: bottom.baseRef,
    headRef: top.headRef,
    webhookDeliveryId: ctx.input.request.deliveryId,
    webhookEvent: ctx.webhookEvent,
    // One placeholder run row for the cumulative pass; member reviews get
    // the profile reviewers when runStackJob enqueues them as pr_review jobs.
    reviewers: [{ role: "stack_cumulative", title: "Stack cumulative" }],
    jobType: "stack_review",
    dedupKey,
    // Members ride enqueue's own transaction: a separate insert after the
    // awaited comment refresh could interleave with a concurrent delivery's
    // repin (DELETE+INSERT) and double every member row.
    stackMembers: members,
  });
  await refreshStackComments(
    ctx,
    stackId,
    members.map((m) => ({
      position: m.position,
      prNumber: m.prNumber,
      headSha: m.headSha,
      expectedCount: members.length,
    })),
  );
  if (enqueue.created && ctx.input.github) {
    await registerQueuedReviewer({
      github: ctx.input.github,
      config: ctx.input.config,
      store: ctx.input.store,
      job: enqueue.job,
    });
  }
  if (enqueue.created && ctx.enforceSpendControls && rateOn && ctx.githubRepositoryId != null && ctx.input.rateLimiter && !stackAlreadyCharged) {
    ctx.input.rateLimiter.record(
      ctx.githubRepositoryId,
      ctx.input.config.repoRateLimitPerWindow,
      ctx.input.config.repoRateWindowMs,
    );
    // Marker hit under a separate key: it never joins the repo's numeric
    // window, it only proves this stack already paid this window.
    ctx.input.rateLimiter.recordKey(stackBudgetKey, 1, ctx.input.config.repoRateWindowMs);
  }
  let rechecked = false;
  if (enqueue.created) {
    // Members went in with the job row (see the enqueue call above).
    ctx.input.store.log(
      enqueue.job.id,
      `Stack "${stackId}" of ${members.length} triggered by ${ctx.actorLogin}: ` +
        members.map((m) => `#${m.prNumber}@${m.headSha.slice(0, 8)}`).join(" → "),
    );
  } else {
    // The membership key dedups only onto a still-queued job: a push that
    // moved heads rechecks that same job — the member snapshot and the
    // row's tip/base SHAs are re-pinned, no new stack-job row (issue #131).
    const storedMembers = ctx.input.store.listStackMembers(enqueue.job.id);
    rechecked =
      enqueue.job.head_sha !== top.headSha ||
      enqueue.job.base_sha !== bottom.baseSha ||
      members.some(
        (member, index) =>
          storedMembers[index]?.pr_number !== member.prNumber ||
          storedMembers[index]?.base_sha !== member.baseSha ||
          storedMembers[index]?.head_sha !== member.headSha,
      );
    if (
      rechecked &&
      ctx.input.store.repinQueuedStackJob(
        enqueue.job.id,
        { baseSha: bottom.baseSha, headSha: top.headSha, baseRef: bottom.baseRef, headRef: top.headRef },
        members,
      )
    ) {
      ctx.input.store.log(
        enqueue.job.id,
        `Stack "${stackId}" rechecked after a member push — re-pinned ` +
          members.map((m) => `#${m.prNumber}@${m.headSha.slice(0, 8)}`).join(" → "),
      );
    }
  }
  enqueue.staleJobIds.unshift(...staleJobIds);
  const result = ctx.finish(enqueue.created ? `${via}-enqueued` : rechecked ? `${via}-rechecked` : `${via}-deduped`, {
    ok: true,
    command: via,
    stackId,
    enqueued: enqueue.created,
    rechecked,
    memberCount: members.length,
    jobId: enqueue.job.id,
    staleJobIds: enqueue.staleJobIds,
  });
  return { ...result, enqueue };
}

// "start of stack <id>" marks the bottom PR; the marker comment is the only
// trace. A bare "start of stack" generates the id so authors never need one.
async function runStackStart(ctx: StackCommandContext, stackId?: string): Promise<WebhookHandleResult> {
  // A bare "start" reuses the id this PR already holds — important on the
  // body-marker path, where every handled pull_request action re-fires it.
  const startId =
    stackId ??
    ctx.input.store.listStackStartsForPull(ctx.repoFullName, ctx.prNumber)[0]?.stack_id ??
    `stack-${randomUUID().slice(0, 8)}`;
  const start = ctx.input.store.upsertStackStart({
    repoFullName: ctx.repoFullName,
    stackId: startId,
    prNumber: ctx.prNumber,
    actor: ctx.actorLogin,
    commentId: ctx.commentId != null ? String(ctx.commentId) : undefined,
  });
  if (!start.ok) {
    await stackReply(ctx, `Could not start a stack: ${start.error}.`);
    return ctx.finish("start-conflict", { ok: true, command: "start", stackId: startId, recorded: false, error: start.error });
  }
  // Only a fresh marker writes the pending comment — a redelivered event must
  // not overwrite the resolved member list an "end" trigger already posted.
  if (start.created) {
    try {
      await upsertStackComment({
        github: ctx.input.github!,
        installationId: ctx.installationId,
        repoOwner: ctx.repoOwner,
        repoName: ctx.repoName,
        selfPrNumber: ctx.prNumber,
        stackId: startId,
        expectedCount: 1,
        members: [{ position: 1, prNumber: ctx.prNumber }],
        pending: true,
      });
    } catch (error) {
      logForgeWrite(ctx.input.store, {
        op: "stack_comment",
        outcome: "failed",
        repo: ctx.repoFullName,
        pr: ctx.prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return ctx.finish(start.created ? "start-recorded" : "start-duplicate", {
    ok: true,
    command: "start",
    stackId: startId,
    recorded: start.created,
  });
}

// "end of stack <id>" on the top PR resolves the whole stack from the
// branch layout: open PRs chain base→head down to the declared start. The id
// is optional when exactly one start marker sits at the chain's base.
async function runStackEnd(ctx: StackCommandContext, stackId?: string, endPrNumber = ctx.prNumber): Promise<WebhookHandleResult> {
  if (typeof ctx.input.github?.listOpenPulls !== "function") {
    await stackReply(
      ctx,
      'Could not run a stack review: this build cannot list open pull requests — use "top of stack <id>: #a, #b" instead.',
    );
    return ctx.finish("end-unsupported", {
      ok: true,
      command: "end",
      stackId,
      enqueued: false,
      error: "github client cannot list open pull requests",
    });
  }
  let openPulls: ResolvedPull[];
  try {
    openPulls = await ctx.input.github.listOpenPulls(ctx.installationId, ctx.repoOwner, ctx.repoName);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await stackReply(ctx, `Could not run stack${stackId ? ` "${stackId}"` : ""}: could not list open pull requests in ${ctx.repoFullName} (${mdInline(message)}).`);
    return ctx.finish("end-error", { ok: true, command: "end", stackId, enqueued: false, error: message });
  }
  // The payload's copy of the triggering PR is authoritative: splice it over
  // the API entry so a listing that is missing the PR — or still shows the
  // pre-push SHA — cannot pin the review to stale data.
  if (ctx.selfPull) {
    const idx = openPulls.findIndex((p) => p.prNumber === ctx.selfPull!.prNumber);
    if (idx >= 0) openPulls[idx] = ctx.selfPull;
    else openPulls.push(ctx.selfPull);
  }
  let endStackId = stackId;
  let resolvedPulls: ResolvedPull[];
  if (endStackId) {
    const start = ctx.input.store.getStackStart(ctx.repoFullName, endStackId);
    if (!start) {
      await stackReply(ctx, `Could not run stack "${endStackId}": no "start of stack ${endStackId}" was seen in ${ctx.repoFullName}.`);
      return ctx.finish("end-no-start", { ok: true, command: "end", stackId: endStackId, enqueued: false, error: "no start marker" });
    }
    const chain = resolveStackChain({ pulls: openPulls, startPrNumber: start.pr_number, endPrNumber });
    if (!chain.ok) {
      await stackReply(ctx, `Could not run stack "${endStackId}": ${chain.error}.`);
      return ctx.finish("end-invalid", { ok: true, command: "end", stackId: endStackId, enqueued: false, error: chain.error });
    }
    resolvedPulls = chain.pulls;
  } else {
    // Start markers are explicit lower boundaries: a PR declaring one
    // terminates the natural-bottom walk so a foreign PR based on the
    // stack's base branch is never spliced into the chain.
    const startPrNumbers = new Set(
      ctx.input.store.listStackStarts(ctx.repoFullName).map((s) => s.pr_number),
    );
    const chain = resolveStackChain({ pulls: openPulls, startPrNumbers, endPrNumber });
    if (!chain.ok) {
      await stackReply(ctx, `Could not run a stack review: ${chain.error}.`);
      return ctx.finish("end-invalid", { ok: true, command: "end", enqueued: false, error: chain.error });
    }
    const starts = ctx.input.store.listStackStartsForPull(ctx.repoFullName, chain.pulls[0]!.prNumber);
    if (starts.length !== 1) {
      await stackReply(
        ctx,
        starts.length === 0
          ? `Could not run a stack review: the chain below #${endPrNumber} bottoms out at #${chain.pulls[0]!.prNumber}, which has no "start of stack" marker — post "start of stack <id>" there or name the stack: "end of stack <id>".`
          : `Could not run a stack review: #${chain.pulls[0]!.prNumber} starts ${starts.length} stacks (${starts.map((s) => `"${s.stack_id}"`).join(", ")}) — name the stack: "end of stack <id>".`,
      );
      return ctx.finish("end-no-stack-id", { ok: true, command: "end", enqueued: false, error: "no stack id" });
    }
    endStackId = starts[0]!.stack_id;
    resolvedPulls = chain.pulls;
  }
  // Record each resolved member as a declaration so marker comments and any
  // later "top of stack" re-trigger see the same picture. A pre-existing
  // declaration that disagrees with the branch layout aborts the run —
  // atomically, so a failed end never leaves a torn declaration set.
  const recorded = ctx.input.store.recordStackDeclarations({
    repoFullName: ctx.repoFullName,
    stackId: endStackId,
    actor: ctx.actorLogin,
    members: resolvedPulls.map((member, i) => ({
      prNumber: member.prNumber,
      position: i + 1,
      expectedCount: resolvedPulls.length,
    })),
  });
  if (!recorded.ok) {
    await stackReply(ctx, `Could not run stack "${endStackId}": ${recorded.error}.`);
    return ctx.finish("end-declare-conflict", { ok: true, command: "end", stackId: endStackId, enqueued: false, error: recorded.error });
  }
  return runStackEnqueue(ctx, endStackId, resolvedPulls, "end");
}

// A marked member's event after the stack resolved re-runs the cumulative
// review — the body marker suppresses per-PR review permanently, so a push
// to a non-top member would otherwise land with no review at all. Resolves
// the chain again so fresh SHAs are pinned; the per-vector dedup key makes
// the re-run safe. Returns null when the marker's stack has not resolved (or
// the PR is not a member), leaving the normal marker handling to proceed.
async function resumeResolvedStack(ctx: StackCommandContext, preferredId?: string): Promise<WebhookHandleResult | null> {
  let stackId = preferredId;
  if (!stackId) {
    const ids = [
      ...new Set([
        ...ctx.input.store.listStackDeclarationsForPull(ctx.repoFullName, ctx.prNumber).map((d) => d.stack_id),
        ...ctx.input.store.listStackStartsForPull(ctx.repoFullName, ctx.prNumber).map((s) => s.stack_id),
      ]),
    ];
    if (ids.length !== 1) return null;
    stackId = ids[0]!;
  }
  // Only a stack that actually resolved before may auto-run on member events
  // — a start row plus declarations alone (no end/top ever fired) is just a
  // pending declaration set and must not turn a member push into spend.
  if (!ctx.input.store.hasStackReview(ctx.repoFullName, stackId)) return null;
  const start = ctx.input.store.getStackStart(ctx.repoFullName, stackId);
  const declarations = ctx.input.store.listStackDeclarations(ctx.repoFullName, stackId);
  const top = declarations[declarations.length - 1];
  if (!start || !top) return null;
  const isMember =
    start.pr_number === ctx.prNumber || declarations.some((d) => d.pr_number === ctx.prNumber);
  if (!isMember) return null;
  return runStackEnd(ctx, stackId, top.pr_number);
}

async function handleStackCommand(
  input: {
    config: Config;
    store: JobStore;
    request: WebhookRequest;
    github?: GithubPort & Partial<ManualTriggerPort>;
  },
  payload: IssueCommentWebhookPayload,
  command: StackCommand | null,
): Promise<WebhookHandleResult> {
  const actor = payload.comment?.user ?? payload.sender;
  const actorLogin = actor?.login;
  const installationId = payload.installation?.id;
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const prNumber = payload.issue?.number;
  if (!installationId || !repoOwner || !repoName || !repoFullName || !prNumber || !actorLogin || !input.github) {
    return { status: 202, body: { ok: true, ignored: true, reason: "missing github context" } };
  }
  // Stack commands only make sense on pull requests — the same text on a
  // plain issue must not record a declaration against an issue number.
  if (!payload.issue?.pull_request) {
    return { status: 202, body: { ok: true, ignored: true, reason: "stack commands require a pull request comment" } };
  }

  const authorization = await authorizeStackActor(input, {
    login: actorLogin,
    type: actor?.type,
    association: payload.comment?.author_association,
    installationId,
    repoOwner,
    repoName,
  });
  if (!authorization.ok) {
    return {
      status: 202,
      body: { ok: true, ignored: true, reason: authorization.reason, actor: actorLogin, permission: authorization.permission },
    };
  }

  const commentId = payload.comment?.id;
  if (commentId != null && input.store.hasReviewCommand(String(commentId))) {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, "duplicate-stack-command");
    return { status: 200, body: { ok: true, duplicate: true, reason: "duplicate command comment" } };
  }
  const finish = (result: string, body: Record<string, unknown>): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    if (commentId != null) input.store.claimReviewCommand(String(commentId), input.request.deliveryId, "stack-command", result);
    emitStackCommandLog(input.store, { repo: repoFullName, pr: prNumber, actor: actorLogin, webhookEvent: "issue_comment", result, body });
    return { status: 200, body };
  };
  // enforceSpendControls stays unset here on purpose: comment commands are
  // manual operator acts and are exempt from the automatic-review spend
  // controls (repo pause/rate limiter), while the body-marker path enforces
  // them because it is automatic work.
  const ctx: StackCommandContext = {
    input,
    installationId,
    repoOwner,
    repoName,
    repoFullName,
    prNumber,
    actorLogin,
    githubAccountId: numericId(payload.installation?.account?.id) ?? numericId(payload.repository?.owner?.id),
    githubRepositoryId: numericId(payload.repository?.id),
    webhookEvent: "issue_comment",
    commentId: commentId ?? undefined,
    finish,
  };

  // The comment clearly intended a stack command but missed the grammar —
  // authorized actors get the usage reply; everyone else was filtered above.
  if (!command) {
    await stackReply(ctx, STACK_USAGE);
    return finish("command-invalid", { ok: true, ignored: false, reason: "unrecognized stack command" });
  }

  if (command.kind === "declare") {
    return runStackDeclare(ctx, command);
  }

  if (command.kind === "start") {
    return runStackStart(ctx, command.stackId);
  }
  if (command.kind === "end") {
    return runStackEnd(ctx, command.stackId);
  }

  // "top of stack: #a, #b" without an id is legal — infer it from the stacks
  // this PR is declared in. Exactly one is unambiguous; zero or several get
  // an actionable error.
  let stackId = command.stackId;
  if (!stackId) {
    const stackIds = [...new Set(input.store.listStackDeclarationsForPull(repoFullName, prNumber).map((d) => d.stack_id))];
    if (stackIds.length === 1) {
      stackId = stackIds[0]!;
    } else {
      await stackReply(
        ctx,
        stackIds.length === 0
          ? `Could not run a stack review: no stack id given and PR #${prNumber} is not declared in any stack — declare it first ("issue X of Y in stack <id>") or name the stack: "top of stack <id>: #a, #b".`
          : `Could not run a stack review: no stack id given and PR #${prNumber} is declared in ${stackIds.length} stacks (${stackIds.map((id) => `"${id}"`).join(", ")}) — name the stack: "top of stack <id>: #a, #b".`,
      );
      return finish("top-no-stack-id", { ok: true, command: "top", enqueued: false, error: "no stack id" });
    }
  }

  if (typeof input.github.getPull !== "function") {
    return { status: 202, body: { ok: true, ignored: true, reason: "github client cannot resolve pull requests" } };
  }
  const getPull = input.github.getPull.bind(input.github);
  const pulls: ResolvedPull[] = [];
  for (const n of command.prNumbers) {
    try {
      pulls.push(await getPull(installationId, repoOwner, repoName, n));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await stackReply(ctx, `Could not run stack "${stackId}": PR #${n} does not resolve in ${repoFullName} (${mdInline(message)}).`);
      return finish("top-unresolved", { ok: true, command: "top", stackId, enqueued: false, error: `PR #${n} unresolved` });
    }
  }
  const declarations = input.store.listStackDeclarations(repoFullName, stackId);
  const validation = validateStackMembers({
    stackId,
    prNumbers: command.prNumbers,
    pulls,
    declarations,
    repoFullName,
    commentPrNumber: prNumber,
  });
  if (!validation.ok) {
    await stackReply(ctx, `Could not run stack "${stackId}": ${validation.error}.`);
    return finish("top-invalid", { ok: true, command: "top", stackId, enqueued: false, error: validation.error });
  }
  return runStackEnqueue(ctx, stackId, pulls, "top");
}

// A stack marker found in a PR body: suppress the automatic per-PR review
// and run the marker instead. Same authorization as comment commands — bots
// only via MAOMAO_STACK_AUTHORS, humans via collaborator permission — because
// suppressing review is itself a privileged act. Returns null when the marker
// cannot be verified, leaving the normal enqueue path to review the PR.
async function handleStackBodyMarker(
  input: {
    config: Config;
    store: JobStore;
    request: WebhookRequest;
    github?: GithubPort & Partial<ManualTriggerPort>;
    rateLimiter?: RepoRateLimiter;
  },
  parsed: ReturnType<typeof parsePullRequestPayload>,
  payload: PullRequestWebhookPayload,
  marker: StackBodyMarker,
): Promise<WebhookHandleResult | null> {
  if (
    !input.github ||
    !parsed.prAuthor ||
    parsed.githubAccountId == null ||
    parsed.githubRepositoryId == null
  ) {
    return null;
  }
  const authorization = await authorizeStackActor(input, {
    login: parsed.prAuthor,
    type: parsed.prAuthorType,
    association: parsed.prAuthorAssociation,
    installationId: parsed.installationId,
    repoOwner: parsed.repoOwner,
    repoName: parsed.repoName,
  });
  if (!authorization.ok) {
    return null;
  }
  const finish = (result: string, body: Record<string, unknown>): WebhookHandleResult => {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, result);
    emitStackCommandLog(input.store, {
      repo: parsed.repoFullName,
      pr: parsed.prNumber,
      actor: parsed.prAuthor,
      webhookEvent: `pull_request.${payload.action}`,
      result,
      body,
    });
    return { status: 200, body };
  };
  const ctx: StackCommandContext = {
    input,
    installationId: parsed.installationId,
    repoOwner: parsed.repoOwner,
    repoName: parsed.repoName,
    repoFullName: parsed.repoFullName,
    prNumber: parsed.prNumber,
    actorLogin: parsed.prAuthor,
    githubAccountId: parsed.githubAccountId,
    githubRepositoryId: parsed.githubRepositoryId,
    webhookEvent: `pull_request.${payload.action}`,
    enforceSpendControls: true,
    selfPull: {
      installationId: parsed.installationId,
      accountId: parsed.githubAccountId,
      repositoryId: parsed.githubRepositoryId,
      repoOwner: parsed.repoOwner,
      repoName: parsed.repoName,
      repoFullName: parsed.repoFullName,
      prNumber: parsed.prNumber,
      prTitle: parsed.prTitle,
      prBody: parsed.prBody,
      prHtmlUrl: parsed.prHtmlUrl,
      prAuthor: parsed.prAuthor,
      baseSha: parsed.baseSha,
      headSha: parsed.headSha,
      baseRef: parsed.baseRef,
      headRef: parsed.headRef,
      headRepoFullName: parsed.headRepoFullName,
      draft: payload.pull_request?.draft ?? false,
    },
    finish,
  };
  if (marker.kind === "invalid") {
    // A body is prose: a line that merely starts with a stack keyword must
    // not suppress the review. Reply with usage so the author sees the
    // correction, then fall through to the normal enqueue. The body cannot
    // change on synchronize (only "edited" could alter it, and that action
    // is not subscribed), so the usage reply fires once per non-synchronize
    // action instead of spamming a comment per push.
    if (payload.action !== "synchronize") {
      await stackReply(ctx, STACK_USAGE);
    }
    return null;
  }
  // Post-resolution member events (push/reopen on a marked PR) resume the
  // cumulative review — see resumeResolvedStack. A failed resume (top
  // merged, chain broken) falls through to the normal review like every
  // other marker failure — it can never leave the PR unreviewed.
  if (marker.kind !== "end") {
    const resumed = await resumeResolvedStack(ctx, marker.stackId);
    if (resumed) return resumed.body.error == null ? resumed : null;
  }
  if (marker.kind === "part") {
    // Leave a GitHub-visible trace that review is deferred: an invisible
    // HTML-comment marker plus invisible suppression must not be the only
    // record that a PR is skipping automatic review.
    const noteGithub = ctx.input.github;
    if (noteGithub && typeof noteGithub.listIssueComments === "function") {
      try {
        await upsertStackSuppressionNote({
          github: noteGithub,
          installationId: ctx.installationId,
          repoOwner: ctx.repoOwner,
          repoName: ctx.repoName,
          selfPrNumber: ctx.prNumber,
          stackId: marker.stackId,
        });
      } catch (error) {
        logForgeWrite(ctx.input.store, {
          op: "stack_comment",
          outcome: "failed",
          repo: ctx.repoFullName,
          pr: ctx.prNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return finish("member-marker", {
      ok: true,
      ignored: true,
      reason: `declared part of stack${marker.stackId ? ` "${marker.stackId}"` : ""}; awaiting "end of stack"`,
      stackId: marker.stackId,
    });
  }
  // A grammar-valid marker whose command FAILED posts its error reply and
  // falls through to the normal review — a typo'd stack id must never leave
  // the PR unreviewed. (The delivery is already claimed, so a redelivery
  // dedupes instead of double-reviewing.)
  const fallThroughOnError = (result: WebhookHandleResult): WebhookHandleResult | null =>
    result.body.error == null ? result : null;
  if (marker.kind === "declare") {
    return fallThroughOnError(
      await runStackDeclare(ctx, { stackId: marker.stackId, position: marker.position, expectedCount: marker.expectedCount }),
    );
  }
  if (marker.kind === "start") {
    return fallThroughOnError(await runStackStart(ctx, marker.stackId));
  }
  // An "end" the port cannot resolve must not swallow the PR's review —
  // fall through and let the normal enqueue handle it.
  if (typeof input.github?.listOpenPulls !== "function") {
    return null;
  }
  return fallThroughOnError(await runStackEnd(ctx, marker.stackId));
}

async function webhookAppSlug(input: { config: Config; github?: GithubPort }): Promise<string> {
  if (input.config.github.appSlug) return input.config.github.appSlug;
  try {
    return (await input.github?.getAppSlug?.()) || "";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`github webhook: app slug lookup failed; falling back to default bot identity: ${detail}`);
    return "";
  }
}

async function handleReviewCommentWebhook(input: {
  config: Config;
  store: JobStore;
  request: WebhookRequest;
  github?: GithubPort;
}): Promise<WebhookHandleResult> {
  if (input.store.hasWebhookDelivery(input.request.deliveryId)) {
    return { status: 200, body: { ok: true, duplicate: true, reason: "duplicate delivery" } };
  }

  let payload: ReviewCommentWebhookPayload;
  try {
    payload = JSON.parse(input.request.rawBody) as ReviewCommentWebhookPayload;
  } catch {
    return { status: 400, body: { error: "invalid JSON" } };
  }

  if (payload.action !== "created") {
    return { status: 202, body: { ok: true, ignored: true, reason: `ignored action ${payload.action ?? "unknown"}` } };
  }

  const comment = payload.comment;
  const body = comment?.body ?? "";
  const mentionNames = commandMentionNames(input.config.poisonAlert);
  const parsed = parseOverrideCommand(body, mentionNames);
  if (!parsed) {
    return { status: 202, body: { ok: true, ignored: true, reason: "not an override command" } };
  }

  const commentId = comment?.id;
  if (commentId != null && input.store.hasReviewCommand(String(commentId))) {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, "duplicate-comment");
    return { status: 200, body: { ok: true, duplicate: true, reason: "duplicate command comment" } };
  }

  if (!comment?.in_reply_to_id) {
    return { status: 202, body: { ok: true, ignored: true, reason: "override commands must be thread replies" } };
  }

  const actor = comment.user?.login;
  const appSlug = await webhookAppSlug(input);
  const actorIsBot = (comment.user?.type ?? "").toLowerCase() === "bot";
  if (!actor || actorIsBot || isMaomaoLogin(actor, appSlug)) {
    return { status: 202, body: { ok: true, ignored: true, reason: "ignored bot or missing author" } };
  }

  const installationId = payload.installation?.id;
  const repoOwner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const repoFullName = payload.repository?.full_name;
  const prNumber = payload.pull_request?.number;
  if (!installationId || !repoOwner || !repoName || !repoFullName || !prNumber || !input.github) {
    return { status: 202, body: { ok: true, ignored: true, reason: "missing github context" } };
  }

  const permission = await input.github.getCollaboratorPermission(installationId, repoOwner, repoName, actor);
  if (!canIssueOverride(permission, payload.comment?.author_association)) {
    // Unclaimed on purpose: the boundary records this as `ignored:`, which is
    // observational only — a redelivery after the actor gains permission must
    // reprocess, not answer `duplicate`.
    return {
      status: 202,
      body: { ok: true, ignored: true, reason: "unauthorized", actor, permission },
    };
  }

  const threads = await input.github.listReviewThreads(installationId, repoOwner, repoName, prNumber);
  const thread = findCommandThread(threads, comment.id, comment.in_reply_to_id);
  if (!thread || !isMaomaoThread(thread)) {
    input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, "not-maomao-thread");
    return { status: 202, body: { ok: true, ignored: true, reason: "not a Maomao review thread" } };
  }

  const commentWithMarker = findingComment(thread);
  const marker = parseThreadFindingMarker(thread);
  if (!marker) {
    return { status: 202, body: { ok: true, ignored: true, reason: "thread is missing a finding marker" } };
  }

  const reviewedSha = payload.pull_request?.head?.sha || marker.sha;
  const summary = (commentWithMarker?.body ?? marker.id).replace(/<!--[\s\S]*?-->/g, "").trim().slice(0, 240) || marker.id;

  if (parsed.command === "dismiss") {
    const result = input.store.dismissFinding({
      repoFullName,
      prNumber,
      fingerprint: marker.id,
      actor,
      command: parsed.token,
      reviewedSha,
      githubThreadId: thread.id,
      githubCommentId: commentWithMarker?.databaseId != null ? String(commentWithMarker.databaseId) : String(comment.in_reply_to_id),
      summary,
      path: comment.path ?? commentWithMarker?.path ?? thread.path,
      line: commentWithMarker?.line ?? thread.line,
    });
    try {
      await input.github.resolveReviewThread(installationId, thread.id);
    } catch (error) {
      // Dismissal is persisted; the next successful review will retry resolve.
      return finishCommand(input, commentId, parsed.token, {
        ok: true,
        command: parsed.command,
        token: parsed.token,
        fingerprint: marker.id,
        changed: result.changed,
        threadResolved: false,
        warning: describeThreadResolveError(error),
      });
    }
    return finishCommand(input, commentId, parsed.token, {
      ok: true,
      command: parsed.command,
      token: parsed.token,
      fingerprint: marker.id,
      changed: result.changed,
      threadResolved: true,
      status: "dismissed",
    });
  }

  const result = input.store.reopenFinding({
    repoFullName,
    prNumber,
    fingerprint: marker.id,
    actor,
    command: parsed.token,
    reviewedSha,
    githubThreadId: thread.id,
    githubCommentId: commentWithMarker?.databaseId != null ? String(commentWithMarker.databaseId) : String(comment.in_reply_to_id),
    summary,
  });
  try {
    await input.github.unresolveReviewThread(installationId, thread.id);
  } catch (error) {
    return finishCommand(input, commentId, parsed.token, {
      ok: true,
      command: parsed.command,
      token: parsed.token,
      fingerprint: marker.id,
      changed: result.changed,
      threadUnresolved: false,
      warning: describeThreadResolveError(error),
    });
  }
  return finishCommand(input, commentId, parsed.token, {
    ok: true,
    command: parsed.command,
    token: parsed.token,
    fingerprint: marker.id,
    changed: result.changed,
    threadUnresolved: true,
    status: "open",
  });
}

function finishCommand(
  input: { store: JobStore; request: WebhookRequest },
  commentId: number | undefined,
  command: string,
  body: Record<string, unknown>,
): WebhookHandleResult {
  input.store.claimWebhookDelivery(input.request.deliveryId, input.request.event, command);
  if (commentId != null) input.store.claimReviewCommand(String(commentId), input.request.deliveryId, command, "ok");
  return { status: 200, body };
}

function findCommandThread(
  threads: ReviewThread[],
  commentId: number | undefined,
  inReplyToId: number,
): ReviewThread | undefined {
  return threads.find((thread) => {
    if (commentId != null && threadContainsComment(thread, commentId)) return true;
    return threadContainsComment(thread, inReplyToId);
  });
}
