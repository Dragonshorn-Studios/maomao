import { join } from "node:path";
import type { Config } from "../config.js";
import { TERMINAL_JOB_STATES } from "../config.js";
import type { JobStore, JobRow, ReviewerRunRow, NewJobInput, StackMemberRow } from "./store.js";
import { coveredMemberOutcome, retiredMemberDedupKey } from "./store.js";
import type { GithubPort } from "../github/client.js";
import type { ForgePort } from "../forge/port.js";
import { ForgeRegistry } from "../forge/registry.js";
import type { ForgeConnectionStore } from "../forge/connections.js";
import type { ForgeDiscussion, ForgeInlineComment, ForgeRepoTarget, ForgeSummary, ForgeVerdict } from "../forge/types.js";
import { forgeTargetOf, scopeOf } from "../forge/types.js";
import { logForgeWrite } from "../telemetry/forge-log.js";
import { stackIdFromDedupKey } from "../stacks/commands.js";
import { publish } from "../events.js";
import { buildReviewBody, DEMOTED_BODY_LIMIT, findExistingReview, selectInlineComments, inlineCommentFingerprints } from "../forge/review-text.js";
import type { CheckoutPort } from "../checkout.js";
import {
  aggregatorUsagePersistence,
  usagePersistence,
  type OpenCodePort,
  type OpenCodeRunResult,
} from "../opencode/parse.js";
import { OpenCodeTimeoutError } from "../opencode/spawn.js";
import {
  buildAggregatorPrompt,
  buildBriefPrompt,
  buildInternalEscalationPrompt,
  buildReviewerPrompt,
  buildRouterPrompt,
  buildStackCumulativePrompt,
  KNOWN_REVIEWER_ROLES,
} from "../prompts.js";
import { applyProfileToSpecs, enqueuePullJob, reviewerSpecs } from "./enqueue.js";
import { jobSpend } from "./summary.js";
import type { ProfileDefinition } from "../config-revisions.js";
import { guidedPoisonAttentionOptional } from "../guided/attention.js";
import { PROFILE_MAX_TIMEOUT_MS } from "../config-revisions.js";
import {
  fallbackAggregator,
  capMissingTestSeverity,
  parseAggregatorResult,
  parseBriefResult,
  parseReviewerResult,
  severityRank,
  SchemaValidationError,
  extractJsonFromText,
  formatSchemaError,
  type AggregatorResult,
  type BriefResult,
  type ReviewerResult,
  type Severity,
} from "../schema.js";
import { buildBriefPayload, parseBriefPayload } from "./brief.js";
import { classifyPriorFindings, collectPriorFindings, findingsForPublish } from "../findings/reconcile.js";
import {
  collectHumanOverrides,
  emptyOverrideContext,
  isProtectedFinding,
  omitOverriddenFindings,
  type HumanOverrideContext,
} from "../findings/overrides.js";
import { resolveReviewEvent } from "./verdict.js";
import { applyReconciliationThreads, attachStoredThreadIds, closeResolvedScanIssues, findingDiffContext, persistClassifications, persistThreadsAsFindings } from "../findings/apply.js";
import { githubRetryReason } from "../github/errors.js";
import { fingerprintFinding } from "../findings/identity.js";
import { findingPathViolations, outsidePathReferences } from "../findings/path-boundary.js";
import type { ReconciliationSnapshot } from "../findings/types.js";
import { currentFindingsForRisk } from "../findings/types.js";
import { mapLimit, nowIso, sleep, truncate } from "../util.js";
import { authorizationLogLine, authorizeGithubTarget, logAuthorizationRejection } from "../github/authorize.js";
import { parseUnifiedDiff, scanRoutingSignals, relevantDiffHunks } from "../routing/signals.js";
import {
  diagnosisFallback,
  deterministicDecision,
  mergeModelDecision,
} from "../routing/select.js";
import { parseInternalEscalationResult, parseRouterResult } from "../routing/parse.js";
import { internalEscalationResultSchema } from "../routing/schema.js";
import type { RoutingDecision } from "../routing/types.js";
import {
  deliverSignedWebhook,
  escalationId,
  escalationMarker,
  parseEscalationMarker,
  resolveMention,
  sanitizePublicReason,
  targetKey,
} from "../routing/escalation.js";
import { ReviewCheckPublisher, reviewCheckInputForState, reviewConclusionForJob } from "../checks/review-check.js";
import {
  REVIEW_CAP_CHECK_LABEL,
  REVIEW_CAP_CHECK_NAME,
  REVIEW_CAP_EXTERNAL_PREFIX,
  reviewCapCheckInput,
} from "../checks/review-cap.js";
import {
  REVIEW_CAP_MARKER,
  remainingFindingsForCap,
  resolveReviewCapPath,
  reviewCapReason,
  reviewRoundCapFor,
  buildCapReviewSection,
  displayedReviewRoundCount,
  isBlockingCapReview,
  type ReviewCapPath,
  type ReviewRoundState,
} from "./review-rounds.js";
import { TRUSTED_CHECK_NAMES, TrustedCheckRunner, trustedCheckNativeName, type TrustedCheckResult } from "../checks/trusted.js";
import { mergeReadinessDecision } from "../checks/readiness.js";
import type { TrustedCheckSettingsStore } from "../checks/settings.js";
import {
  assignFindingIds,
  findingsMeetThreshold,
  mergeInternalEscalation,
  shouldRunExternal,
  shouldRunInternal,
  usageOverBudget,
  profileBudgetExceeded,
} from "../routing/policy.js";

export interface PipelineDeps {
  config: Config;
  store: JobStore;
  /** GitHub client for GitHub-only features (issue creation, scan-issue closing) and the default registry's backing client. */
  github: GithubPort;
  /** Registry resolving each job's forge port; defaults to a registry over `github`. */
  forge?: ForgeRegistry;
  /** Persisted forge connections backing the default registry's GitLab bindings. */
  connections?: ForgeConnectionStore;
  /** Optional check publisher override for focused tests; production uses the default review publisher. */
  checkPublisher?: ReviewCheckPublisher;
  /** Optional trusted-check runner override for focused tests. */
  trustedCheckRunner?: TrustedCheckRunner;
  /** Operator-managed trusted-check pinning; absent tests use static env config. */
  trustedCheckSettings?: TrustedCheckSettingsStore;
  checkout: CheckoutPort;
  opencode: OpenCodePort;
  getInstallationToken?: (installationId: number) => Promise<string>;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const aborts = new Map<number, AbortController>();

export function abortJob(jobId: number): void {
  aborts.get(jobId)?.abort();
}

const MERGE_READINESS_CHECK_NAME = "maomao/merge-readiness";

type TrustedPipelineHooks = {
  run: (job: JobRow, workspace: { repoDir: string; dir: string; diffPath: string }, signal: AbortSignal) => Promise<void>;
  finish: (job: JobRow, conclusion: "cancelled" | "action_required", reason: string) => Promise<void>;
  complete: (job: JobRow, reviewConclusion: string | undefined) => Promise<void>;
  routed: (job: JobRow, signal: AbortSignal) => Promise<void>;
};

function trustedCheckPublicationInput(result: TrustedCheckResult): Parameters<ReviewCheckPublisher["publish"]>[1] {
  const counts = new Map<string, number>();
  for (const finding of result.findings) counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
  const countText = [...counts.entries()].map(([severity, count]) => `${count} ${severity}`).join(", ") || "no findings";
  const firstFinding = result.findings[0];
  return {
    status: "completed",
    conclusion: result.conclusion,
    title: `Maomao ${result.name} check ${result.status}`,
    summary: [
      `${result.scannerName}${result.scannerVersion ? ` ${result.scannerVersion}` : ""} completed with status ${result.status}: ${countText}.`,
      `Pinned trusted-check revision: ${result.revision}.`,
      firstFinding ? `Top finding: ${firstFinding.severity} ${firstFinding.category}${firstFinding.file ? ` in ${firstFinding.file}${firstFinding.line ? `:${firstFinding.line}` : ""}` : ""} — ${firstFinding.summary}` : "",
      result.diagnostics ? `Diagnostics: ${result.diagnostics.slice(0, 1200)}` : "",
    ].filter(Boolean).join("\n\n"),
  };
}

export function createPipeline(deps: PipelineDeps) {
  const forge =
    deps.forge ?? new ForgeRegistry(deps.github, deps.config.github.appSlug, deps.getInstallationToken, deps.connections);
  const publisherDeps = {
    store: deps.store,
    forge,
    config: deps.config,
    publicUrl: deps.config.publicUrl,
  };
  const checks = deps.checkPublisher ?? new ReviewCheckPublisher(publisherDeps);
  const reviewCapChecks = new ReviewCheckPublisher(publisherDeps, {
    name: REVIEW_CAP_CHECK_NAME,
    label: REVIEW_CAP_CHECK_LABEL,
    externalPrefix: REVIEW_CAP_EXTERNAL_PREFIX,
  });
  const readinessPublisher = new ReviewCheckPublisher(publisherDeps, {
    name: MERGE_READINESS_CHECK_NAME,
    label: "Maomao merge readiness",
    externalPrefix: "maomao-merge-readiness",
  });
  const trustedChecks = deps.trustedCheckRunner ?? new TrustedCheckRunner(
    deps.config,
    () => deps.trustedCheckSettings?.effective() ?? { ...deps.config.trustedChecks, enabledChecks: [...TRUSTED_CHECK_NAMES] },
  );
  const activeTrustedCheckNames = () => TRUSTED_CHECK_NAMES.filter((name) => trustedChecks.enabledFor(name));
  const trustedPublicationMemory = new Set<string>();
  const trustedPolicyMemory = new Map<number, Awaited<ReturnType<TrustedCheckRunner["policyForRepo"]>>>();
  const guidedDiagnosisGraceMemory = new Map<number, string>();
  const trustedMemoryKey = (job: JobRow, name: (typeof TRUSTED_CHECK_NAMES)[number]) =>
    JSON.stringify([job.provider, job.provider_instance, job.repo_full_name, job.pr_number, job.head_sha, name]);

  const trustedPublishers = new Map<string, ReviewCheckPublisher>();
  function trustedPublisher(name: (typeof TRUSTED_CHECK_NAMES)[number]): ReviewCheckPublisher {
    const existing = trustedPublishers.get(name);
    if (existing) return existing;
    const publisher = new ReviewCheckPublisher(publisherDeps, {
      name: trustedCheckNativeName(name),
      label: `Maomao ${name} check`,
      externalPrefix: `maomao-${name}`,
    });
    trustedPublishers.set(name, publisher);
    return publisher;
  }

  function trustedKey(job: JobRow, name: (typeof TRUSTED_CHECK_NAMES)[number]) {
    return {
      provider: job.provider,
      providerInstance: job.provider_instance,
      repoFullName: job.repo_full_name,
      prNumber: job.pr_number,
      headSha: job.head_sha,
      name: trustedCheckNativeName(name),
    };
  }

  function forgetTrustedPublicationMemory(job: JobRow): void {
    for (const name of TRUSTED_CHECK_NAMES) trustedPublicationMemory.delete(trustedMemoryKey(job, name));
  }

  function trustedNamesWithPublications(job: JobRow): typeof TRUSTED_CHECK_NAMES {
    const active = new Set(activeTrustedCheckNames());
    for (const name of TRUSTED_CHECK_NAMES) {
      if (deps.store.getCheckPublication(trustedKey(job, name)) || trustedPublicationMemory.has(trustedMemoryKey(job, name))) active.add(name);
    }
    return TRUSTED_CHECK_NAMES.filter((name) => active.has(name));
  }

  async function publishReadinessTerminal(job: JobRow, conclusion: "cancelled" | "action_required", reason: string): Promise<void> {
    await readinessPublisher.publish(job, {
      status: "completed",
      conclusion,
      title: `Maomao merge readiness ${conclusion === "cancelled" ? "cancelled" : "requires action"}`,
      summary: `Merge readiness for ${job.job_type === "merge_group_check" ? "the GitHub merge group" : `PR #${job.pr_number}`} at ${job.head_sha.slice(0, 12)} is non-success: ${reason}`,
      validateHead: conclusion !== "cancelled",
    });
  }

  type GuidedAttentionOutcome = { state: "satisfied" | "waiting" | "auto_continue" | "not_required"; detail: string };

  function attentionKey(job: JobRow) {
    return { provider: job.provider, instance: job.provider_instance, repoFullName: job.repo_full_name, prNumber: job.pr_number, headSha: job.head_sha };
  }

  function attentionDecisionDetail(row: NonNullable<ReturnType<typeof deps.store.guidedAttention.decisionFor>>): string {
    const action = row.action === "delegate_to_maomao" ? "delegated to Maomao" : row.action === "skip_guided_review" ? "explicitly continued without Guided Review" : "human chose to review";
    return `${action} by ${row.actor_provider}:${row.actor_id} at ${row.created_at} (${row.reason_tag})`;
  }

  function guidedAttentionOptional(job: JobRow): boolean {
    return guidedPoisonAttentionOptional(profileDefinitionForJob(deps.store, job));
  }

  /** Bounded pre-review grace for exact-head Guided Review work on diagnosis jobs. */
  async function waitForGuidedDiagnosisGrace(job: JobRow, signal: AbortSignal): Promise<void> {
    if (job.job_type !== "pr_review" || job.routing_profile !== "diagnosis") return;
    const key = attentionKey(job);
    if (deps.store.guidedAttention.decisionFor(key)) return;
    if (!deps.store.guidedAttention.hasActiveHumanReview(key)) {
      guidedDiagnosisGraceMemory.set(job.id, "no active exact-SHA Guided Review draft; automatic review continued without delay");
      return;
    }
    const graceMs = deps.config.guidedReviewDiagnosisGraceMs;
    if (graceMs <= 0) {
      guidedDiagnosisGraceMemory.set(job.id, "diagnosis grace disabled; automatic review continued");
      return;
    }
    deps.store.log(job.id, `Guided Review diagnosis grace: allowing active exact-SHA human review up to ${graceMs}ms before automatic review continues`);
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      throwIfStale(deps.store, job.id, signal);
      await sleep(Math.min(500, deadline - Date.now()));
    }
    const detail = `diagnosis human-attention grace expired after ${graceMs}ms; automatic review continued`;
    guidedDiagnosisGraceMemory.set(job.id, detail);
    deps.store.log(job.id, detail);
  }

  /**
   * Guided Review attention seam. Observation never waits; diagnosis records
   * the bounded pre-review grace outcome; poison-alert remains non-green until
   * a persisted exact-SHA human decision.
   */
  function resolveMergeGroupGuidedAttention(job: JobRow): GuidedAttentionOutcome {
    const participants = mergeGroupParticipants(job);
    if (participants.length === 0) return { state: "not_required", detail: "merge group payload has no participant pull heads" };
    const waiting: string[] = [];
    const satisfied: string[] = [];
    for (const participant of participants) {
      const participantJob = deps.store.findLatestJobForPull(
        job.repo_full_name,
        participant.number,
        participant.headSha,
        {
          provider: job.provider,
          instance: job.provider_instance,
        },
        "pr_review",
      );
      if (!participantJob) continue;
      const decision = deps.store.guidedAttention.decisionFor({
        provider: job.provider,
        instance: job.provider_instance,
        repoFullName: job.repo_full_name,
        prNumber: participant.number,
        headSha: participant.headSha,
      });
      if (decision && !(decision.action === "skip_guided_review" && !guidedAttentionOptional(participantJob))) {
        satisfied.push(`PR #${participant.number}: ${attentionDecisionDetail(decision)}`);
        continue;
      }
      if (participantJob.routing_profile === "poison-alert" && !guidedAttentionOptional(participantJob)) waiting.push(`PR #${participant.number} at exact participant head ${participant.headSha.slice(0, 12)}`);
      else if (!participantJob.routing_profile && participantJob.state !== "completed" && participantJob.review_mode === "full") waiting.push(`PR #${participant.number} at exact participant head ${participant.headSha.slice(0, 12)} has unresolved review routing`);
    }
    if (waiting.length > 0) {
      return {
        state: "waiting",
        detail: `poison-alert merge-group participant requires an explicit exact-SHA decision before the group gate can go green: ${waiting.join("; ")}`,
      };
    }
    if (satisfied.length > 0) return { state: "satisfied", detail: `merge-group participant attention satisfied — ${satisfied.join("; ")}` };
    return { state: "not_required", detail: "no merge-group participant is routed poison-alert" };
  }

  function resolveGuidedHumanAttention(job: JobRow): GuidedAttentionOutcome {
    if (job.job_type === "merge_group_check") return resolveMergeGroupGuidedAttention(job);
    if (job.job_type !== "pr_review" || job.pr_number <= 0) return { state: "not_required", detail: "not a pull review" };
    const profile = job.routing_profile ?? "diagnosis";
    if (profile === "observation") return { state: "not_required", detail: "observation profile never waits for Guided Review" };
    const key = attentionKey(job);
    const existing = deps.store.guidedAttention.decisionFor(key);
    if (existing && !(existing.action === "skip_guided_review" && !guidedAttentionOptional(job))) return { state: "satisfied", detail: attentionDecisionDetail(existing) };
    if (profile === "diagnosis") {
      const remembered = guidedDiagnosisGraceMemory.get(job.id);
      if (remembered) return { state: "auto_continue", detail: remembered };
      return { state: "auto_continue", detail: "diagnosis grace already elapsed; automatic review continued" };
    }
    if (profile !== "poison-alert") return { state: "not_required", detail: `routing profile ${profile} has no guided human-attention requirement` };
    if (guidedAttentionOptional(job)) {
      return { state: "auto_continue", detail: "profile makes poison-alert Guided Review optional; merge readiness does not wait for a human-attention decision" };
    }

    return {
      state: "waiting",
      detail: "poison-alert requires an explicit exact-SHA decision: review myself or delegate this review to Maomao; no timeout silently delegates",
    };
  }

  async function publishMergeReadiness(job: JobRow, reviewConclusion: string | undefined) {
    let policy;
    try {
      policy = trustedPolicyMemory.get(job.id) ?? (typeof trustedChecks.policyForRepo === "function"
        ? await trustedChecks.policyForRepo(job.repo_full_name)
        : { requireReview: false, requiredChecks: activeTrustedCheckNames(), revision: "unconfigured", source: "default" as const });
    } catch (error) {
      await publishReadinessTerminal(job, "action_required", `trusted policy could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const rows = deps.store.listTrustedCheckResults(job.id);
    const humanAttention = resolveGuidedHumanAttention(job);
    const { conclusion, detail } = mergeReadinessDecision({
      reviewConclusion,
      requireReview: policy.requireReview,
      requiredChecks: policy.requiredChecks,
      results: rows,
      humanAttention,
    });
    await readinessPublisher.publish(job, {
      status: "completed",
      conclusion,
      title: `Maomao merge readiness ${conclusion === "success" ? "passed" : conclusion === "failure" ? "failed" : "requires action"}`,
      summary: [
        `${detail} for ${job.job_type === "merge_group_check" ? "the GitHub merge group" : `PR #${job.pr_number}`} at exact head ${job.head_sha.slice(0, 12)}.`,
        `Policy source: ${policy.source}; trusted revision: ${policy.revision}; review required: ${policy.requireReview ? "yes" : "no"}.`,
        `Guided human attention: ${humanAttention.detail}.`,
      ].join("\n\n"),
      validateHead: true,
    });
    trustedPolicyMemory.delete(job.id);
    guidedDiagnosisGraceMemory.delete(job.id);
    if (job.job_type === "pr_review") {
      try {
        await republishMergeGroupsForParticipant(job, false);
      } catch (error) {
        deps.store.log(job.id, `Guided attention merge-group re-evaluation failed: ${formatError(error)}`, "warn");
      }
    }
  }

  async function publishTrustedTerminal(job: JobRow, conclusion: "cancelled" | "action_required", reason: string): Promise<void> {
    if (job.job_type !== "pr_review" && job.job_type !== "merge_group_check") return;
    for (const name of trustedNamesWithPublications(job)) {
      const key = trustedKey(job, name);
      const existing = deps.store.getCheckPublication(key);
      if (existing?.status === "completed" && existing.conclusion && !(conclusion === "cancelled" && existing.conclusion === "action_required")) continue;
      await trustedPublisher(name).publish(job, {
        status: "completed",
        conclusion,
        title: `Maomao ${name} check ${conclusion === "cancelled" ? "cancelled" : "did not run"}`,
        summary: `The deterministic ${name} check did not complete for PR #${job.pr_number} at ${job.head_sha.slice(0, 12)}: ${reason}`,
        validateHead: conclusion !== "cancelled",
      });
    }
    await publishReadinessTerminal(job, conclusion, reason);
    trustedPolicyMemory.delete(job.id);
    guidedDiagnosisGraceMemory.delete(job.id);
    forgetTrustedPublicationMemory(job);
  }

  async function runTrustedChecks(job: JobRow, workspace: { repoDir: string; dir: string; diffPath: string }, signal: AbortSignal): Promise<void> {
    await readinessPublisher.publish(job, {
      status: "in_progress",
      stage: "evaluating",
      title: "Maomao merge readiness evaluating",
      summary: `Maomao is evaluating review and deterministic check results for PR #${job.pr_number} at ${job.head_sha.slice(0, 12)}.`,
    });
    const active = new Set(activeTrustedCheckNames());
    if (typeof trustedChecks.policyForRepo === "function") {
      trustedPolicyMemory.set(job.id, await trustedChecks.policyForRepo(job.repo_full_name));
    }
    const runPolicy = trustedPolicyMemory.get(job.id);
    for (const name of trustedNamesWithPublications(job)) {
      if (active.has(name)) continue;
      const existing = deps.store.getCheckPublication(trustedKey(job, name));
      if (existing?.status === "completed") continue;
      await trustedPublisher(name).publish(job, {
        status: "completed",
        conclusion: "cancelled",
        title: `Maomao ${name} check cancelled`,
        summary: `The deterministic ${name} check was disabled before it ran for PR #${job.pr_number} at ${job.head_sha.slice(0, 12)}.`,
        validateHead: false,
      });
    }
    for (const name of active) {
      const publisher = trustedPublisher(name);
      await publisher.publish(job, {
        status: "in_progress",
        stage: "scanning",
        title: `Maomao ${name} check running`,
        summary: `Maomao is running the pinned deterministic ${name} check for PR #${job.pr_number} at ${job.head_sha.slice(0, 12)}.`,
      });
      throwIfStale(deps.store, job.id, signal);
      const result = await trustedChecks.run({
        name,
        repoDir: workspace.repoDir,
        workspaceDir: workspace.dir,
        diffPath: workspace.diffPath,
        repoFullName: job.repo_full_name,
        ...(runPolicy ? { policy: runPolicy } : {}),
        signal,
      });
      deps.store.recordTrustedCheckResult({
        provider: job.provider,
        providerInstance: job.provider_instance,
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        headSha: job.head_sha,
        jobId: job.id,
        status: result.status,
        conclusion: result.conclusion,
        scannerName: result.scannerName,
        ...(result.scannerVersion ? { scannerVersion: result.scannerVersion } : {}),
        name: result.nativeName,
        revision: result.revision,
        findingsJson: JSON.stringify(result.findings),
        diagnostics: result.diagnostics,
        durationMs: result.durationMs,
      });
      deps.store.log(
        job.id,
        `Trusted ${name} check ${result.status}: ${result.findings.length} finding(s), scanner=${result.scannerName}${result.scannerVersion ? `@${result.scannerVersion}` : ""}, revision=${result.revision.slice(0, 12)}${result.diagnostics ? ` — ${result.diagnostics.split("\n")[0]?.slice(0, 240)}` : ""}`,
        result.status === "success" ? "info" : "warn",
      );
      await publisher.publish(deps.store.getJob(job.id) ?? job, trustedCheckPublicationInput(result));
    }
    forgetTrustedPublicationMemory(job);
  }
  function mergeGroupParticipants(job: JobRow): Array<{ number: number; headSha: string; title?: string; htmlUrl?: string }> {
    if (!job.merge_group_json) return [];
    try {
      const parsed = JSON.parse(job.merge_group_json) as { pullRequests?: Array<{ number?: number; headSha?: string; title?: string; htmlUrl?: string }> };
      return (parsed.pullRequests ?? []).filter((pr): pr is { number: number; headSha: string; title?: string; htmlUrl?: string } =>
        typeof pr.number === "number" && typeof pr.headSha === "string",
      );
    } catch {
      return [];
    }
  }

  /** Aggregate exact participant-head maomao/review publications for the merge group. */
  function mergeGroupReviewConclusion(job: JobRow): string | undefined {
    const participants = mergeGroupParticipants(job);
    if (participants.length === 0) return undefined;
    const conclusions: string[] = [];
    let missing = false;
    for (const participant of participants) {
      const row = deps.store.getCheckPublication({
        provider: job.provider,
        providerInstance: job.provider_instance,
        repoFullName: job.repo_full_name,
        prNumber: participant.number,
        headSha: participant.headSha,
        name: "maomao/review",
      });
      if (row?.status !== "completed" || !row.conclusion || !row.published_at) {
        missing = true;
        continue;
      }
      conclusions.push(row.conclusion);
    }
    // A known failure must not be hidden by another participant whose evidence
    // is unavailable: missing evidence is inconclusive, failed evidence is bad.
    if (conclusions.some((conclusion) => conclusion === "failure" || conclusion === "timed_out")) return "failure";
    if (missing) return undefined;
    if (conclusions.length === participants.length && conclusions.every((conclusion) => conclusion === "success")) return "success";
    return undefined;
  }

  function mergeReadinessPublication(job: JobRow) {
    return deps.store.getCheckPublication({
      provider: job.provider,
      providerInstance: job.provider_instance,
      repoFullName: job.repo_full_name,
      prNumber: job.pr_number,
      headSha: job.head_sha,
      name: MERGE_READINESS_CHECK_NAME,
    });
  }

  function mergeReadinessNeedsRepublish(job: JobRow): boolean {
    const publication = mergeReadinessPublication(job);
    return !publication || publication.status !== "completed" || !publication.conclusion || publication.conclusion === "action_required" || Boolean(publication.publish_error);
  }

  async function republishMergeGroupGuidedAttention(job: JobRow): Promise<void> {
    await publishMergeReadiness(job, mergeGroupReviewConclusion(job));
    const publication = mergeReadinessPublication(job);
    if (publication?.publish_error) throw new Error(`merge-group readiness publication failed: ${publication.publish_error}`);
  }

  async function republishMergeGroupsForParticipant(job: JobRow, strict: boolean): Promise<void> {
    if (job.job_type !== "pr_review" || job.pr_number <= 0) return;
    for (const groupJobId of deps.store.guidedAttention.mergeGroupIdsForParticipant(attentionKey(job))) {
      const groupJob = deps.store.getJob(groupJobId);
      if (
        !groupJob
        || groupJob.state !== "completed"
        || !mergeReadinessNeedsRepublish(groupJob)
        || resolveMergeGroupGuidedAttention(groupJob).state === "waiting"
      ) continue;
      try {
        await republishMergeGroupGuidedAttention(groupJob);
      } catch (error) {
        if (strict) throw error;
        deps.store.log(job.id, `Guided attention could not republish merge-group readiness for job ${groupJobId}: ${formatError(error)}`, "warn");
      }
    }
  }

  async function runMergeGroupJob(jobId: number, signal: AbortSignal): Promise<void> {
    const job = deps.store.getJob(jobId);
    if (!job) return;
    if (["stale", "cancelled"].includes(job.state)) {
      await publishTrustedTerminal(job, "cancelled", "the merge-group check was cancelled or superseded before the scanner started");
      return;
    }
    try {
      if (job.provider !== "github") throw new Error(`merge-group checks are only available for GitHub, not ${job.provider}`);
      const auth = authorizeGithubTarget(deps.config, {
        installationId: job.installation_id,
        accountId: job.github_account_id ?? undefined,
        repositoryId: job.github_repository_id ?? undefined,
      });
      if (!auth.ok) throw new Error(`unauthorized: ${auth.reason}`);
      deps.store.setJobState(jobId, "preparing", { started_at: nowIso() });
      deps.store.log(jobId, `Preparing GitHub merge-group workspace for ${job.repo_full_name} at synthetic head ${job.head_sha}`);
      throwIfStale(deps.store, jobId, signal);
      const provider = forge.forJob(job);
      if (!provider.getCommitDiff) throw new Error("GitHub merge-group checks require commit diff support");
      const target = forgeTargetOf(job);
      const clone = await provider.cloneSpec(target);
      const diff = await provider.getCommitDiff(
        { provider: target.provider, instance: target.instance, repoOwner: target.repoOwner, repoName: target.repoName, repoFullName: target.repoFullName },
        job.head_sha,
      );
      const workspace = await deps.checkout.prepare({
        jobId,
        cloneUrl: clone.cloneUrl,
        gitAuthArgs: clone.gitAuthArgs,
        remoteRef: job.head_ref || job.head_sha,
        secrets: [...clone.secrets, ...globalSecrets(deps.config)],
        baseSha: job.base_sha,
        headSha: job.head_sha,
        signal,
        fetchDiff: async () => diff,
        metadata: {
          repo: job.repo_full_name,
          mergeGroup: true,
          participants: mergeGroupParticipants(job),
          baseSha: job.base_sha,
          headSha: job.head_sha,
        },
      });
      deps.store.patchJob(jobId, { workspace_path: workspace.dir });
      deps.store.log(jobId, `Checked out merge-group synthetic head ${job.head_sha} into ${workspace.dir}`);
      throwIfStale(deps.store, jobId, signal);
      deps.store.setJobState(jobId, "reviewing");
      const current = deps.store.getJob(jobId) ?? job;
      await runTrustedChecks(current, workspace, signal);
      throwIfStale(deps.store, jobId, signal);
      // Review evidence is exact participant-head evidence when the payload carries
      // participant heads; scanner evidence is always freshly computed on the
      // synthetic combined tree. GitHub does not portably enumerate participants,
      // so a policy requiring review fails closed rather than treating queue
      // admission as proof that Maomao's own review check passed.
      const attentionAtPublish = resolveMergeGroupGuidedAttention(current);
      await publishMergeReadiness(current, mergeGroupReviewConclusion(current));
      throwIfStale(deps.store, jobId, signal);
      deps.store.setJobState(jobId, "completed", { aggregator_state: "done", finished_at: nowIso() });
      const completedJob = deps.store.getJob(jobId) ?? current;
      // Attention can resolve while the readiness publication is in flight;
      // re-resolve once this group row is terminal so that race cannot strand it.
      if (attentionAtPublish.state === "waiting" && mergeReadinessNeedsRepublish(completedJob) && resolveMergeGroupGuidedAttention(completedJob).state !== "waiting") {
        try {
          await republishMergeGroupGuidedAttention(completedJob);
        } catch (error) {
          deps.store.log(jobId, `Guided attention could not settle merge-group readiness at completion: ${formatError(error)}`, "warn");
        }
      }
      deps.store.log(jobId, `Merge-group checks completed for synthetic head ${job.head_sha}`);
    } catch (error) {
      const latest = deps.store.getJob(jobId) ?? job;
      if (deps.store.isStale(jobId) || signal.aborted) {
        await publishTrustedTerminal(latest, "cancelled", "the merge-group check was cancelled or superseded before completion");
        if (!deps.store.isStale(jobId)) deps.store.setJobState(jobId, "stale", { finished_at: nowIso() });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      await publishTrustedTerminal(latest, "action_required", message);
      deps.store.setJobState(jobId, "failed", { failure_reason: message, finished_at: nowIso() });
      deps.store.log(jobId, `Merge-group checks failed: ${message}`, "error");
    }
  }

  return {
    abortJob,
    async publishQueuedCheck(jobId: number): Promise<void> {
      const queuedJob = deps.store.getJob(jobId);
      // Merge-group jobs run deterministic checks only; maomao/review would
      // never have a completion transition on that job type.
      if (queuedJob?.job_type !== "merge_group_check") await checks.publishQueuedJobId(jobId);
      const job = queuedJob;
      if (!job || job.state !== "queued") return;
      await readinessPublisher.publish(job, {
        status: "queued",
        title: "Maomao merge readiness queued",
        summary: `Maomao queued merge-readiness evaluation for ${job.job_type === "merge_group_check" ? "the GitHub merge group" : `PR #${job.pr_number}`} at ${job.head_sha.slice(0, 12)}.`,
      });
      if (!trustedChecks.enabled()) return;
      await Promise.all(
        activeTrustedCheckNames().map((name) => {
          trustedPublicationMemory.add(trustedMemoryKey(job, name));
          return trustedPublisher(name).publish(job, {
            status: "queued",
            title: `Maomao ${name} check queued`,
            summary: `Maomao queued the pinned deterministic ${name} check for ${job.job_type === "merge_group_check" ? "the GitHub merge group" : `PR #${job.pr_number}`} at ${job.head_sha.slice(0, 12)}.`,
          });
        }),
      );
    },
    async publishCancelledCheck(jobId: number): Promise<void> {
      await checks.publishCancelledJobId(jobId);
      const job = deps.store.getJob(jobId);
      if (job) await publishTrustedTerminal(job, "cancelled", "the review job was cancelled or superseded before the scanner completed");
    },
    /** Re-evaluate the existing merge-readiness gate after a persisted Guided Review attention decision. */
    async republishGuidedAttention(jobId: number): Promise<void> {
      // A decision can land while the original job is in its short publication
      // transition. Wait briefly for that same run to settle rather than
      // dropping the only re-evaluation trigger; terminal cancellation/failure
      // still closes the seam without inventing a passing gate.
      let job = deps.store.getJob(jobId);
      for (let attempt = 0; job?.state === "publishing" && attempt < 20; attempt += 1) {
        await sleep(100);
        job = deps.store.getJob(jobId);
      }
      if (!job || job.state !== "completed") return;
      if (job.job_type === "merge_group_check") {
        if (mergeReadinessNeedsRepublish(job) && resolveMergeGroupGuidedAttention(job).state !== "waiting") await republishMergeGroupGuidedAttention(job);
        return;
      }
      if (job.job_type !== "pr_review") return;
      const reviewPublication = deps.store.getCheckPublication({
        provider: job.provider,
        providerInstance: job.provider_instance,
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        headSha: job.head_sha,
        name: "maomao/review",
      });
      await publishMergeReadiness(job, reviewPublication?.conclusion ?? reviewConclusionForJob(job));
      await republishMergeGroupsForParticipant(job, true);
      const readinessPublication = mergeReadinessPublication(job);
      if (readinessPublication?.publish_error) throw new Error(`merge-readiness publication failed: ${readinessPublication.publish_error}`);
    },
    /** Restart recovery: decisions are durable, so re-evaluate completed pull and merge-group gates left action_required by a crash. */
    async recoverGuidedAttention(): Promise<void> {
      const jobIds = new Set([
        ...deps.store.guidedAttention.completedJobsMissingDecidedReadiness(),
        ...deps.store.guidedAttention.completedMergeGroupsMissingReadiness(),
      ]);
      for (const jobId of jobIds) {
        try {
          await this.republishGuidedAttention(jobId);
        } catch (error) {
          deps.store.log(jobId, `Guided attention recovery could not republish merge readiness: ${formatError(error)}`, "warn");
        }
      }
    },
    async run(jobId: number): Promise<void> {
      const existing = aborts.get(jobId);
      if (existing) existing.abort();
      const controller = new AbortController();
      aborts.set(jobId, controller);
      try {
        const job = deps.store.getJob(jobId);
        // The global pause switch is a hard stop for review work: a job that
        // slipped past the enqueue gates (the switch raced its creation, or a
        // path forgot to check) is cancelled at claim time instead of run.
        if (
          job &&
          (job.job_type === "pr_review" || job.job_type === "stack_review") &&
          deps.store.getGlobalPause()
        ) {
          const cancelled = deps.store.cancelJobs({ jobId, scope: scopeOf(job) }, "reviews_paused", null);
          deps.store.log(
            jobId,
            cancelled.length
              ? "Cancelled: reviews are paused globally"
              : "Skipped run: reviews are paused globally",
            cancelled.length ? "info" : "warn",
          );
          if (cancelled.length) {
            await checks.publishCancelledJobId(jobId);
            publish({ type: "job", jobId });
            publish({ type: "jobs" });
          }
          return;
        }
        if (job?.job_type === "merge_group_check") {
          await runMergeGroupJob(jobId, controller.signal);
        } else if (job?.job_type === "health_scan") {
          await runScanJob(deps, forge, jobId, controller.signal);
        } else if (job?.job_type === "repo_brief") {
          await runBriefJob(deps, forge, jobId, controller.signal);
        } else if (job?.job_type === "stack_review") {
          await runStackJob(deps, forge, jobId, controller.signal, checks, { run: runTrustedChecks, finish: publishTrustedTerminal, complete: publishMergeReadiness, routed: waitForGuidedDiagnosisGrace }, reviewCapChecks);
        } else {
          await runJob(deps, forge, jobId, controller.signal, checks, { run: runTrustedChecks, finish: publishTrustedTerminal, complete: publishMergeReadiness, routed: waitForGuidedDiagnosisGrace }, reviewCapChecks);
        }
      } finally {
        if (aborts.get(jobId) === controller) aborts.delete(jobId);
      }
    },
    async dispatchExternal(jobId: number): Promise<void> {
      const job = deps.store.getJob(jobId);
      if (!job) return;
      await dispatchExternalEscalation(deps, job, undefined);
    },
  };
}

/** Definition of the profile revision snapshotted onto the job, if any. */
function profileDefinitionForJob(store: JobStore, job: JobRow): ProfileDefinition | null {
  if (!job.profile_revision_id) return null;
  const definition = store.configs.getRevision(job.profile_revision_id)?.definition ?? null;
  if (!definition) {
    store.log(
      job.id,
      `Job references profile revision #${job.profile_revision_id}, which no longer exists — falling back to env config`,
      "warn",
    );
  }
  return definition;
}

/** Per-role timeout overrides from a profile definition. */
function profileReviewerTimeouts(definition: ProfileDefinition | null): ReadonlyMap<string, number> {
  return new Map(
    (definition?.reviewers ?? [])
      .filter((reviewer) => reviewer.timeoutMs != null)
      .map((reviewer) => [reviewer.role, reviewer.timeoutMs as number]),
  );
}

/**
 * Persists the ceiling violation on the job so the UI alert and the logs agree:
 * every path that skips a paid stage records budget_exceeded_warning once.
 */
function patchBudgetWarning(store: JobStore, jobId: number, message: string): void {
  store.patchJob(jobId, { budget_exceeded_warning: message });
}

/**
 * Job-wide profile budget tracker. Usage accumulates across the verifier,
 * routing, reviewer, aggregation, and internal stages; `check()` returns and
 * latches the ceiling message once accumulated usage exceeds either optional
 * cap, so every later spend stage sees the same violation. Jobs without a
 * profile (or without ceilings) never trip it. Ceilings enforce at run
 * boundaries: runs already in flight when a cap trips still finish (the same
 * semantics as the poison-alert cap), so concurrent reviewers may collectively
 * overshoot by up to one in-flight batch — the retry loop also re-checks so
 * failed attempts cannot respend past a latched ceiling.
 */
interface ProfileBudget {
  behavior: "degrade" | "fail";
  check(): string | undefined;
  record(cost?: number | null, tokens?: number | null): void;
}

function createProfileBudget(definition: ProfileDefinition | null): ProfileBudget {
  const state = { cost: 0, tokens: 0 };
  let exceeded: string | undefined;
  return {
    behavior: definition?.onBudgetExceeded ?? "degrade",
    check(): string | undefined {
      if (exceeded) return exceeded;
      exceeded = profileBudgetExceeded({
        cost: state.cost,
        tokens: state.tokens,
        maxCostUsd: definition?.maxTotalCostUsd,
        maxTokens: definition?.maxTotalTokens,
      });
      return exceeded;
    },
    record(cost, tokens) {
      state.cost += cost ?? 0;
      state.tokens += tokens ?? 0;
    },
  };
}

/**
 * Canonical degraded-fallback aggregation patch — the single owner of what a
 * fallback aggregation looks like on the job row, shared by the budget
 * degradation path (no model output to preserve) and runAggregator's
 * model-failure catch (which preserves the truncated raw output).
 */
function applyAggregatorFallback(
  store: JobStore,
  jobId: number,
  model: string | null,
  reviewers: ReviewerResult[],
  raw: string | null,
  durationMs: number,
): AggregatorResult {
  const fallback = fallbackAggregator(reviewers);
  store.patchJob(jobId, {
    aggregator_raw: raw,
    aggregator_normalized: JSON.stringify(fallback, null, 2),
    aggregator_model: model,
    aggregator_state: "done",
    aggregator_fallback: 1,
    aggregator_finished_at: nowIso(),
    aggregator_duration_ms: durationMs,
  });
  return fallback;
}

/** Budget degradation: no model run happened, so there is no raw output to preserve. */
function degradedAggregation(
  store: JobStore,
  jobId: number,
  reviewers: ReviewerResult[],
  message: string,
): AggregatorResult {
  store.patchJob(jobId, { budget_exceeded_warning: message });
  return applyAggregatorFallback(store, jobId, null, reviewers, null, 0);
}


async function dismissSupersededApprovals(deps: PipelineDeps, provider: ForgePort, job: JobRow): Promise<void> {
  const target = forgeTargetOf(job);
  const summaries = await provider.listSummaries(target);
  const staleApprovals = summaries.filter(
    (summary) =>
      summary.verdict === "APPROVE" &&
      summary.commitId &&
      summary.commitId !== job.head_sha &&
      provider.isBotLogin(summary.userLogin),
  );
  if (staleApprovals.length === 0) return;
  if (!provider.dismissReview) {
    throw new Error(
      `cannot dismiss ${staleApprovals.length} stale Maomao approval(s): forge does not support review dismissal`,
    );
  }
  for (const approval of staleApprovals) {
    try {
      await provider.dismissReview(
        target,
        approval.id,
        `Superseded by a new Maomao review for ${job.head_sha}.`,
      );
      deps.store.log(job.id, `Dismissed stale Maomao approval ${approval.id} for ${approval.commitId}`);
    } catch (error) {
      throw new Error(
        `cannot dismiss stale Maomao approval ${approval.id} for ${approval.commitId}: ${formatError(error)}`,
      );
    }
  }
}

/**
 * Shared reviewer stage with profile budget enforcement: each run is
 * rescheduled only while the job-wide budget allows; once a ceiling trips,
 * degrade mode skips the remaining runs and fail mode aborts the job.
 */
async function runProfileReviewers(
  deps: PipelineDeps,
  job: JobRow,
  runs: ReviewerRunRow[],
  repoDir: string,
  files: string[],
  signal: AbortSignal,
  budget: ProfileBudget,
  timeouts: ReadonlyMap<string, number>,
  humanOverrides?: HumanOverrideContext,
): Promise<void> {
  const store = deps.store;
  await mapLimit(runs, deps.config.opencode.reviewerConcurrency, async (run) => {
    throwIfStale(store, job.id, signal);
    const over = budget.check();
    if (over) {
      if (budget.behavior === "fail") throw new Error(`profile budget exceeded — ${over}`);
      store.patchReviewer(run.id, {
        state: "failed",
        validation_error: `skipped: profile budget exceeded — ${over}`,
        finished_at: nowIso(),
      });
      store.log(job.id, `Reviewer ${run.role} skipped: ${over}`, "warn", run.id);
      patchBudgetWarning(store, job.id, over);
      return;
    }
    await runReviewer(deps, job, run, repoDir, files, signal, timeouts.get(run.role), budget, humanOverrides);
  });
}

/**
 * Shared aggregation stage with profile budget enforcement: a latched budget
 * violation replaces the aggregator model run with the deterministic fallback
 * (degrade) or aborts the job (fail); a successful run feeds its usage back
 * into the tracker.
 */
async function runBudgetedAggregation(
  deps: PipelineDeps,
  job: JobRow,
  reviewers: ReviewerResult[],
  cwd: string,
  files: string[],
  signal: AbortSignal,
  budget: ProfileBudget,
  humanOverrides?: HumanOverrideContext,
): Promise<AggregatorResult> {
  const store = deps.store;
  store.setJobState(job.id, "aggregating", {
    aggregator_state: "running",
    aggregator_started_at: nowIso(),
    aggregator_model: deps.config.opencode.aggregatorModel || deps.config.opencode.reviewerModel || null,
  });
  store.log(job.id, `Aggregating ${reviewers.length} reviewer result(s)`);
  const over = budget.check();
  if (over) {
    if (budget.behavior === "fail") throw new Error(`profile budget exceeded — ${over}`);
    store.log(job.id, `Aggregator model skipped: ${over}`, "warn");
    return degradedAggregation(store, job.id, reviewers, over);
  }
  const aggregated = await runAggregator(deps, job, reviewers, cwd, files, signal, budget, humanOverrides);
  // A stage that spent while the tracker had room can spill past a ceiling on
  // its own usage; surface the latch immediately (fail mode aborts downstream
  // anyway; degrade records the warning and publishes partials).
  const spilled = budget.check();
  if (spilled && budget.behavior === "degrade") {
    patchBudgetWarning(store, job.id, spilled);
    store.log(job.id, `Profile budget exceeded after aggregation: ${spilled}`, "warn");
  }
  return aggregated;
}

const CARRY_FORWARD_WEBHOOK_EVENTS = new Set(["pull_request.synchronize", "stack_review"]);

/**
 * A pure restack/rebase carries a published verdict only when both sides of the
 * reviewed diff are tree-identical. Head-tree equality alone is insufficient:
 * a moved base can change the meaning of the same final tree.
 */
async function treeEquivalentReview(
  deps: PipelineDeps,
  provider: ForgePort,
  job: JobRow,
): Promise<JobRow | undefined> {
  if (job.job_type !== "pr_review" || !CARRY_FORWARD_WEBHOOK_EVENTS.has(job.webhook_event ?? "")) return undefined;
  if (!provider.getCommitTree) return undefined;
  const prior = deps.store.latestPublishedReviewAtOtherHead(job.repo_full_name, job.pr_number, job.head_sha, scopeOf(job));
  if (!prior || !["APPROVE", "COMMENT", "REQUEST_CHANGES"].includes(prior.review_event ?? "") || !prior.github_review_id) return undefined;
  if (prior.profile_revision_id !== job.profile_revision_id) return undefined;
  try {
    const target = forgeTargetOf(job);
    const [priorBaseTree, priorHeadTree, baseTree, headTree] = await Promise.all([
      provider.getCommitTree!(target, prior.base_sha),
      provider.getCommitTree!(target, prior.head_sha),
      provider.getCommitTree!(target, job.base_sha),
      provider.getCommitTree!(target, job.head_sha),
    ]);
    if (priorBaseTree === baseTree && priorHeadTree === headTree) {
      const summaries = await provider.listSummaries(target);
      const priorSummary = summaries.find((summary) => summary.id === prior.github_review_id);
      if (!priorSummary) {
        deps.store.log(job.id, `Prior published review ${prior.github_review_id} is no longer visible; running normal review`, "warn");
        return undefined;
      }
      if (priorSummary.dismissed) {
        deps.store.log(job.id, `Prior published review ${prior.github_review_id} was dismissed; running normal review`);
        return undefined;
      }
      return prior;
    }
  } catch (error) {
    deps.store.log(
      job.id,
      `Tree-equivalence probe failed; running normal review: ${error instanceof Error ? error.message : String(error)}`,
      "warn",
    );
  }
  return undefined;
}

async function runJob(
  deps: PipelineDeps,
  forge: ForgeRegistry,
  jobId: number,
  signal: AbortSignal,
  checks: ReviewCheckPublisher,
  trustedHooks: TrustedPipelineHooks,
  reviewCapChecks: ReviewCheckPublisher,
): Promise<void> {
  const { store, config } = deps;
  let job = store.getJob(jobId);
  if (!job) {
    // No row exists to log into; the queue runner still records the failure.
    console.warn(`pipeline: job ${jobId} vanished before run`);
    return;
  }
  if (["stale", "cancelled"].includes(job.state)) {
    store.log(jobId, `Skipped run: job is ${job.state}`, "warn");
    await trustedHooks.finish(job, "cancelled", "the review job was cancelled or superseded before the scanner started");
    return;
  }
  if (job.state === "completed") {
    if (job.manual_escalate_requested && jobHasPendingDispatch(store, job)) {
      await dispatchExternalEscalation(deps, job, undefined);
    }
    return;
  }

  const auth =
    job.provider === "github"
      ? authorizeGithubTarget(config, {
          installationId: job.installation_id,
          accountId: job.github_account_id ?? undefined,
          repositoryId: job.github_repository_id ?? undefined,
        })
      : // Non-GitHub jobs were authorized by their connection binding at the
        // webhook (scope + secret + enabled checks); GitHub allowlists do not
        // apply to them.
        { ok: true as const };
  if (!auth.ok) {
    const subject = {
      installationId: job.installation_id,
      repositoryId: job.github_repository_id ?? undefined,
      reason: auth.reason,
    };
    logAuthorizationRejection(subject);
    store.log(jobId, authorizationLogLine(subject), "warn");
    for (const run of store.listReviewerRuns(jobId)) {
      if (run.state === "queued" || run.state === "running") {
        store.patchReviewer(run.id, {
          state: "failed",
          validation_error: `unauthorized: ${auth.reason}`,
          finished_at: nowIso(),
        });
      }
    }
    store.setJobState(jobId, "failed", {
      failure_reason: `unauthorized: ${auth.reason}`,
      finished_at: nowIso(),
    });
    return;
  }

  try {
    store.setJobState(jobId, "preparing", { started_at: nowIso() });
    void checks.publish(store.getJob(jobId) ?? job, { status: "in_progress", stage: "preparing" });
    store.log(jobId, `Preparing isolated workspace for ${job.repo_full_name}#${job.pr_number} @ ${job.head_sha}`);
    throwIfStale(store, jobId, signal);

    const target = forgeTargetOf(job);
    const provider = forge.forJob(job);
    throwIfStale(store, jobId, signal);
    const roundState = store.reviewRoundState(job, reviewRoundCapFor(job, config.reviewRoundCap));
    const carriedPrior = roundState.capReached ? undefined : await treeEquivalentReview(deps, provider, job);
    if (roundState.capReached) {
      store.log(jobId, `Review-round cap (${roundState.cap}) already reached for this pull request; skipping carry-forward and applying the cap path`);
    }
    // In the byte-equivalent case the old review is not semantically stale,
    // so do not dismiss it merely because the commit object was rewritten.
    if (!carriedPrior) await dismissSupersededApprovals(deps, provider, job);
    if (carriedPrior) {
      job = { ...job, review_mode: "carried" };
      store.patchJob(jobId, { review_mode: "carried" });
      store.log(
        jobId,
        `Tree-equivalent rebase: base and head trees match reviewed job ${carriedPrior.id} @ ${carriedPrior.head_sha.slice(0, 8)}; analysis will be carried forward`,
      );
      for (const run of store.listReviewerRuns(jobId)) {
        if (run.state === "queued") {
          store.patchReviewer(run.id, {
            state: "cancelled",
            validation_error: "tree-equivalent carry-forward — specialist review not run",
            finished_at: nowIso(),
          });
        }
      }
    }
    const clone = await provider.cloneSpec(target);
    const diff = await provider.getChangeDiff(target, config.maxDiffBytes);
    const diffBytes = Buffer.byteLength(diff, "utf8");
    if (config.maxDiffBytes > 0 && diffBytes > config.maxDiffBytes) {
      throw new Error(`diff exceeds MAX_DIFF_BYTES (${diffBytes} > ${config.maxDiffBytes})`);
    }
    const workspace = await deps.checkout.prepare({
      jobId,
      cloneUrl: clone.cloneUrl,
      gitAuthArgs: clone.gitAuthArgs,
      remoteRef: clone.remoteRef,
      secrets: [...clone.secrets, ...globalSecrets(config)],
      baseSha: job.base_sha,
      headSha: job.head_sha,
      signal,
      fetchDiff: async () => diff,
      metadata: {
        repo: job.repo_full_name,
        pr: job.pr_number,
        title: job.pr_title,
        baseSha: job.base_sha,
        headSha: job.head_sha,
      },
    });
    store.patchJob(jobId, { workspace_path: workspace.dir });
    store.log(jobId, `Checked out ${job.head_sha} into ${workspace.dir}`);
    throwIfStale(store, jobId, signal);

    const profileDefinition = profileDefinitionForJob(store, job);
    const reviewerTimeouts = profileReviewerTimeouts(profileDefinition);
    const profileBudget = createProfileBudget(profileDefinition);
    const snapshot = carriedPrior
      ? treeEquivalentSnapshot(deps, job, await reconciliationContext(deps, provider, job))
      : await reconcileAndRoute(deps, provider, job, workspace.repoDir, workspace.dir, diff, signal, profileBudget, profileDefinition);
    throwIfStale(store, jobId, signal);

    // Verify-first (issue #123): the reconciler already re-checked every open
    // finding against this head, so a verify-mode job publishes that result
    // directly — no router call, no specialist fan-out, no aggregation.
    let aggregated: AggregatorResult;
    let reviewerCount = 0;
    if (job.review_mode === "verify" || job.review_mode === "carried") {
      aggregated = verifyOnlyAggregate(job, snapshot, carriedPrior);
      store.patchJob(jobId, { aggregator_normalized: JSON.stringify(aggregated, null, 2) });
      store.log(jobId, `${job.review_mode === "carried" ? "Carry-forward validation" : "Verify-first pass"}: ${aggregated.summary}`);
    } else {
      await routeSpecialists(deps, job, diff, workspace.repoDir, [workspace.diffPath, workspace.metaPath], signal, profileBudget);
      const routed = store.getJob(jobId);
      const currentFindings = currentFindingsForRisk(snapshot.items);
      store.patchJob(jobId, {
        risk_profile: routed?.routing_profile ?? null,
        risk_reason: routed?.routing_reason ?? null,
      });
      store.log(
        jobId,
        `Risk route: ${routed?.routing_profile ?? "diagnosis"} — ${routed?.routing_reason ?? ""}; current findings=${currentFindings.length} (resolved/dismissed excluded)`,
      );
      throwIfStale(store, jobId, signal);
      if (routed) await trustedHooks.routed(routed, signal);
      throwIfStale(store, jobId, signal);

      store.setJobState(jobId, "reviewing");
      void checks.publish(store.getJob(jobId) ?? job, { status: "in_progress", stage: "reviewing" });
      const runs = store.listReviewerRuns(jobId).filter((run) => run.state !== "done");
      await runProfileReviewers(
        deps,
        job,
        runs,
        workspace.repoDir,
        [workspace.diffPath, workspace.metaPath],
        signal,
        profileBudget,
        reviewerTimeouts,
        snapshot.humanOverrides,
      );
      throwIfStale(store, jobId, signal);

      const completedRuns = store.listReviewerRuns(jobId);
      const parsedReviewers: ReviewerResult[] = [];
      for (const run of completedRuns) {
        if (run.state === "done" && run.normalized_json) {
          parsedReviewers.push(JSON.parse(run.normalized_json) as ReviewerResult);
        }
      }
      if (parsedReviewers.length === 0) {
        // Degrade cannot rescue zero output: with no reviewer results there is nothing
        // to publish, so this path still fails — but with an explicit budget reason.
        const over = profileBudget.check();
        if (over) throw new Error(`profile budget exceeded — ${over}`);
        throw new Error("all specialist reviewers failed or produced invalid JSON");
      }
      reviewerCount = parsedReviewers.length;

      aggregated = await runBudgetedAggregation(
        deps,
        job,
        parsedReviewers,
        workspace.repoDir,
        [workspace.diffPath],
        signal,
        profileBudget,
        snapshot.humanOverrides,
      );
      throwIfStale(store, jobId, signal);

      const afterReviewers = store.getJob(jobId);
      if (afterReviewers && shouldRunInternal(config.poisonAlert.policy, config.poisonAlert.internal.enabled, afterReviewers.routing_profile ?? "")) {
        const internalOver = profileBudget.check();
        if (internalOver) {
          if (profileBudget.behavior === "fail") throw new Error(`profile budget exceeded — ${internalOver}`);
          patchBudgetWarning(store, jobId, internalOver);
          store.patchJob(jobId, {
            internal_escalation_state: "skipped",
            internal_escalation_reason: `profile budget exceeded — ${internalOver}`,
          });
          store.log(jobId, `Internal poison-alert pass skipped: ${internalOver}`, "warn");
        } else {
          aggregated = await runInternalEscalation(deps, afterReviewers, aggregated, diff, workspace.repoDir, signal, profileBudget);
        }
        throwIfStale(store, jobId, signal);
      }

      aggregated = {
        ...aggregated,
        findings: assignFindingIds(aggregated.findings),
      };
      store.patchJob(jobId, { aggregator_normalized: JSON.stringify(aggregated, null, 2) });
    }

    throwIfStale(store, jobId, signal);
    await trustedHooks.run(store.getJob(jobId) ?? job, workspace, signal);
    throwIfStale(store, jobId, signal);

    store.setJobState(jobId, "publishing", { aggregator_state: "done" });
    void checks.publish(store.getJob(jobId) ?? job, { status: "in_progress", stage: "publishing" });
    const publication = await publishReview(deps, provider, job, aggregated, reviewerCount, snapshot, diff, workspace.repoDir, signal, carriedPrior);
    const posted = publication.posted;
    const afterPublish = store.getJob(jobId) ?? job;
    if (posted) {
      store.patchJob(jobId, { github_review_id: posted.id, github_review_url: posted.url });
    }
    store.log(
      jobId,
      posted ? `Published ${store.getJob(jobId)?.review_event ?? "COMMENT"} review ${posted.id}` : "No GitHub review posted",
    );
    if (store.isStale(jobId)) {
      throw new Error("stale");
    }
    persistClassifications(store, job, snapshot.items, diff);
    try {
      const threads = await provider.listDiscussions(forgeTargetOf(job));
      persistThreadsAsFindings({
        store,
        job,
        threads,
        postedFingerprints: posted?.postedFingerprints ?? [],
        bodyPublishedFingerprints: posted?.bodyPublishedFingerprints ?? [],
        diff,
      });
    } catch (error) {
      store.log(jobId, `Could not refresh finding thread ids: ${formatError(error)}`, "warn");
    }
    const closeSnapshot = attachStoredThreadIds(store, job, snapshot);
    try {
      const applied = await applyReconciliationThreads({
        forge: provider,
        job,
        snapshot: closeSnapshot,
        postedFingerprints: posted?.postedFingerprints ?? [],
      });
      if (applied.resolved.length > 0) {
        store.log(
          jobId,
          `Resolved ${applied.resolved.length} prior thread(s) after successful review (${applied.resolved.join(", ")})`,
        );
      }
      for (const skip of applied.skipped) {
        if (!skip.wantedClose) continue;
        store.log(jobId, `Did not close thread for ${skip.fingerprint}: ${skip.reason}`, "warn");
      }
      for (const failure of applied.failed) {
        store.log(jobId, `Could not resolve thread for ${failure.fingerprint}: ${failure.reason}`, "warn");
        const item = closeSnapshot.items.find((candidate) => candidate.fingerprint === failure.fingerprint);
        // A resolve that failed must not leave the DB claiming a state GitHub
        // does not have: keep the finding visible so the next run retries.
        // (dismissed is a human override; moved was already republished.)
        if (item?.status === "resolved") {
          store.setFindingStatus(
            job.repo_full_name,
            job.pr_number,
            failure.fingerprint,
            "uncertain",
            githubRetryReason("thread", failure.reason),
            scopeOf(job),
          );
        }
      }
    } catch (error) {
      store.log(jobId, `Thread resolve deferred: ${formatError(error)}`, "warn");
    }

    throwIfStale(store, jobId, signal);
    await dispatchExternalEscalation(deps, store.getJob(jobId) ?? afterPublish, aggregated);
    // Cancellation/supersession can win during the escalation network call.
    // Re-check before claiming a successful terminal check, and again after it
    // before writing the terminal job state.
    throwIfStale(store, jobId, signal);
    const latestBeforeCompletion = store.getJob(jobId) ?? job;
    const terminalCheckInput = reviewCheckInputForState({ ...latestBeforeCompletion, state: "completed" }, publication.clean, publication.event);
    await checks.publish(
      { ...latestBeforeCompletion, state: "completed" },
      terminalCheckInput,
    );
    await publishReviewCapCheck(
      reviewCapChecks,
      latestBeforeCompletion,
      store.reviewRoundState(latestBeforeCompletion, reviewRoundCapFor(latestBeforeCompletion, config.reviewRoundCap)),
      publication.capPath,
    );
    if (terminalCheckInput.status === "completed") {
      await trustedHooks.complete(latestBeforeCompletion, terminalCheckInput.conclusion);
    }
    throwIfStale(store, jobId, signal);
    store.setJobState(jobId, "completed", {
      github_review_id: posted?.id ?? store.getJob(jobId)?.github_review_id ?? null,
      github_review_url: posted?.url ?? store.getJob(jobId)?.github_review_url ?? null,
      finished_at: nowIso(),
    });
  } catch (error) {
    if (store.isStale(jobId) || signal.aborted) {
      const afterAbort = store.getJob(jobId);
      const cancelled = afterAbort?.state === "cancelled";
      // A review POST already in flight can complete despite cancellation, so
      // the row — not the happy path's local variables — is the source of truth.
      const reviewPosted = Boolean(afterAbort?.github_review_id);
      let abortNote = "Job aborted or marked stale; skipping publish";
      if (cancelled) {
        abortNote = reviewPosted
          ? "Job cancelled after a review was posted; the posted review is stale"
          : "Job cancelled before publish; no review posted";
      }
      store.log(jobId, abortNote, "warn");
      const runningInternal = afterAbort?.internal_escalation_state === "running";
      if (runningInternal) {
        store.patchJob(jobId, {
          internal_escalation_state: "failed",
          internal_escalation_reason: "job ended before the internal pass finished",
        });
      }
      const latest = store.getJob(jobId) ?? job;
      await checks.publish(
        { ...latest, state: cancelled ? "cancelled" : "stale" },
        reviewCheckInputForState({ ...latest, state: cancelled ? "cancelled" : "stale" }),
      );
      await publishReviewCapCheck(
        reviewCapChecks,
        latest,
        store.reviewRoundState(latest, reviewRoundCapFor(latest, config.reviewRoundCap)),
        undefined,
        cancelled ? "cancelled" : "stale",
      );
      await trustedHooks.finish(latest, "cancelled", "the review job was cancelled or superseded before the scanner completed");
      if (!store.isStale(jobId)) store.setJobState(jobId, "stale", { finished_at: nowIso() });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    for (const run of store.listReviewerRuns(jobId)) {
      if (run.state === "queued" || run.state === "running") {
        store.patchReviewer(run.id, {
          state: "failed",
          validation_error: "job ended before this reviewer finished",
          finished_at: nowIso(),
        });
      }
    }
    const latest = store.getJob(jobId) ?? job;
    await checks.publish(
      { ...latest, state: "failed", failure_reason: message },
      reviewCheckInputForState({ ...latest, state: "failed", failure_reason: message }),
    );
    await publishReviewCapCheck(
      reviewCapChecks,
      latest,
      store.reviewRoundState(latest, reviewRoundCapFor(latest, config.reviewRoundCap)),
      undefined,
      "failed",
    );
    await trustedHooks.finish(latest, "action_required", `the review job failed before the scanner completed: ${message.slice(0, 500)}`);
    store.setJobState(jobId, "failed", {
      failure_reason: message,
      finished_at: nowIso(),
      aggregator_state: store.getJob(jobId)?.aggregator_state === "done" ? "done" : "failed",
    });
    store.log(jobId, `Job failed: ${message}`, "error");
  }
}

/**
 * On-demand repository health scan of the pinned default-branch head SHA. Read-only:
 * checkout + specialists + aggregation, findings persisted locally. Never publishes a
 * GitHub review and never creates issues — issue creation is a separate operator action.
 */
async function runScanJob(deps: PipelineDeps, forge: ForgeRegistry, jobId: number, signal: AbortSignal): Promise<void> {
  const store = deps.store;
  const config = deps.config;
  const job = store.getJob(jobId);
  if (!job) return;
  try {
    // Health scans are a GitHub feature; non-github scan jobs fail with an
    // honest reason instead of a confusing cross-forge allowlist failure.
    if (job.provider !== "github") {
      store.setJobState(jobId, "failed", {
        failure_reason: `health scans are not available for ${job.provider}:${job.provider_instance}`,
        finished_at: nowIso(),
      });
      return;
    }
    // Allowlists can change after enqueue; re-check before doing any work.
    const auth = authorizeGithubTarget(config, {
      installationId: job.installation_id,
      accountId: job.github_account_id ?? undefined,
      repositoryId: job.github_repository_id ?? undefined,
    });
    if (!auth.ok) {
      logAuthorizationRejection({ installationId: job.installation_id, reason: auth.reason });
      store.setJobState(jobId, "failed", { failure_reason: `unauthorized: ${auth.reason}`, finished_at: nowIso() });
      return;
    }
    store.setJobState(jobId, "preparing", { started_at: nowIso() });
    store.log(jobId, `Health scan of ${job.repo_full_name} at ${job.head_sha}`);
    const provider = forge.forJob(job);
    if (!provider.getCommitDiff) throw new Error("health scans require a forge provider with commit diff support");
    const target = forgeTargetOf(job);
    const diff = await provider.getCommitDiff(target, job.head_sha);
    if (config.maxDiffBytes > 0 && diff.length > config.maxDiffBytes) {
      throw new Error(`commit diff exceeds MAX_DIFF_BYTES (${diff.length} > ${config.maxDiffBytes})`);
    }
    const clone = await provider.cloneSpec(target, { anonymous: job.installation_id === 0 });
    const workspace = await deps.checkout.prepare({
      jobId,
      cloneUrl: clone.cloneUrl,
      gitAuthArgs: clone.gitAuthArgs,
      remoteRef: clone.remoteRef,
      secrets: [...clone.secrets, ...globalSecrets(config)],
      baseSha: job.head_sha,
      headSha: job.head_sha,
      signal,
      fetchDiff: async () => diff,
      metadata: {
        repo: job.repo_full_name,
        pr: 0,
        title: job.pr_title,
        baseSha: job.head_sha,
        headSha: job.head_sha,
      },
    });
    store.patchJob(jobId, { workspace_path: workspace.dir });
    throwIfStale(store, jobId, signal);

    const profileDefinition = profileDefinitionForJob(store, job);
    const reviewerTimeouts = profileReviewerTimeouts(profileDefinition);
    const profileBudget = createProfileBudget(profileDefinition);

    await routeSpecialists(deps, job, diff, workspace.repoDir, [], signal, profileBudget);
    store.setJobState(jobId, "reviewing");
    const runs = store.listReviewerRuns(jobId);
    store.log(jobId, `Running ${runs.length} specialist(s)`);
    await runProfileReviewers(
      deps,
      job,
      runs,
      workspace.repoDir,
      [workspace.diffPath, workspace.metaPath],
      signal,
      profileBudget,
      reviewerTimeouts,
    );
    const parsedReviewers = runs
      .map((run) => ({ run: store.getReviewerRun(run.id), role: run.role }))
      .filter((entry): entry is { run: ReviewerRunRow; role: string } => entry.run?.state === "done")
      .map((entry) => ({ ...entry, parsed: parseReviewerResult(entry.run.normalized_json ?? "") }));
    if (parsedReviewers.length === 0) {
      // Degrade cannot rescue zero output: with no reviewer results there is nothing
      // to publish, so this path still fails — but with an explicit budget reason.
      const over = profileBudget.check();
      if (over) throw new Error(`profile budget exceeded — ${over}`);
      throw new Error("all specialist reviewers failed or produced invalid JSON");
    }

    let aggregated = await runBudgetedAggregation(
      deps,
      job,
      parsedReviewers.map((entry) => entry.parsed),
      workspace.repoDir,
      [workspace.diffPath],
      signal,
      profileBudget,
    );
    throwIfStale(store, jobId, signal);
    aggregated = { ...aggregated, findings: assignFindingIds(aggregated.findings) };
    store.patchJob(jobId, { aggregator_normalized: JSON.stringify(aggregated, null, 2) });

    // Persist scan findings locally; issue creation is a separate, explicit operator action.
    const threshold = severityRank(
      profileDefinitionForJob(store, job)?.minPublishableSeverity ?? "info",
    );
    const currentFingerprints = new Set<string>();
    let persisted = 0;
    for (const finding of aggregated.findings) {
      if (severityRank(finding.severity) > threshold) continue;
      const context = findingDiffContext(diff, finding.file, finding.line);
      const fingerprint = fingerprintFinding({ ...finding });
      currentFingerprints.add(fingerprint);
      store.upsertFinding({
        repoFullName: job.repo_full_name,
        prNumber: 0,
        scope: scopeOf(job),
        fingerprint,
        status: "open",
        reviewedSha: job.head_sha,
        currentSha: job.head_sha,
        originalPath: finding.file,
        originalLine: finding.line,
        currentPath: finding.file,
        currentLine: finding.line,
        category: finding.category,
        summary: finding.summary,
        body: finding.body,
        severity: finding.severity,
        confidence: finding.confidence,
        diffHunk: context.diffHunk,
        diffNote: context.diffNote,
        lastJobId: job.id,
      });
      persisted += 1;
    }

    const stored = store.listFindings(job.repo_full_name, 0, scopeOf(job));
    const priors = collectPriorFindings({ threads: [], stored }).filter(
      (prior) => !currentFingerprints.has(prior.fingerprint),
    );
    store.log(
      jobId,
      `Reconciling ${priors.length} prior scan finding(s) for ${job.repo_full_name} @ ${job.head_sha}`,
    );
    throwIfStale(store, jobId, signal);
    const items = await classifyPriorFindings({
      onVerifierError: (message) => store.log(jobId, `Verifier failed: ${message}`, "warn"),
      config,
      opencode: deps.opencode,
      job,
      repoDir: workspace.repoDir,
      diff,
      workspaceDir: workspace.dir,
      priors,
      signal,
      budgetBlock: () => profileBudget.check(),
      onVerifierUsage: (usage) => profileBudget.record(usage.cost, usage.totalTokens),
      verifier: profileDefinition?.verifier,
    });
    for (const item of items) {
      store.log(
        jobId,
        `Finding ${item.fingerprint} classified ${item.status} (confidence=${item.confidence}): ${item.reason}`,
      );
    }
    persistClassifications(store, job, items, diff);
    store.patchJob(jobId, { reconciliation_json: JSON.stringify({ headSha: job.head_sha, items }) });
    throwIfStale(store, jobId, signal);
    try {
      const closed = await closeResolvedScanIssues({
        github: deps.github,
        store,
        job,
        items,
      });
      if (closed.closed.length > 0) {
        store.log(
          jobId,
          `Closed ${closed.closed.length} Maomao scan issue(s) for resolved findings (${closed.closed.join(", ")})`,
        );
      }
      for (const skip of closed.skipped) {
        if (!skip.wantedClose) continue;
        store.log(jobId, `Did not close issue for ${skip.fingerprint}: ${skip.reason}`, "warn");
      }
      for (const failure of closed.failed) {
        store.log(jobId, `Could not close issue for ${failure.fingerprint}: ${failure.reason}`, "warn");
        store.setFindingStatus(
          job.repo_full_name,
          job.pr_number,
          failure.fingerprint,
          "uncertain",
          githubRetryReason("issue", failure.reason),
          scopeOf(job),
        );
      }
    } catch (error) {
      store.log(jobId, `Scan issue close deferred: ${formatError(error)}`, "warn");
    }

    store.setJobState(jobId, "completed", {
      aggregator_state: "done",
      finished_at: nowIso(),
    });
    store.log(jobId, `Health scan completed: ${persisted} finding(s) persisted; no GitHub review posted`);
  } catch (error) {
    if (store.isStale(jobId) || signal.aborted) {
      const cancelled = store.getJob(jobId)?.state === "cancelled";
      store.log(jobId, cancelled ? "Scan cancelled" : "Scan aborted or marked stale", "warn");
      if (!store.isStale(jobId)) store.setJobState(jobId, "stale", { finished_at: nowIso() });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    for (const run of store.listReviewerRuns(jobId)) {
      if (run.state === "queued" || run.state === "running") {
        store.patchReviewer(run.id, {
          state: "failed",
          validation_error: "job ended before this reviewer finished",
          finished_at: nowIso(),
        });
      }
    }
    store.setJobState(jobId, "failed", {
      failure_reason: message,
      finished_at: nowIso(),
      aggregator_state: store.getJob(jobId)?.aggregator_state === "done" ? "done" : "failed",
    });
    store.log(jobId, `Scan failed: ${message}`, "error");
  }
}

/**
 * Repo-brief job (issue #88): a forge-aware checkout of the chosen SHA, then a
 * single read-only OpenCode run producing a 5–15-section TOC. The pipeline
 * reads bounded fragments of each section's file into `jobs.brief_json` before
 * the workspace is swept, so the TOC keeps working after retention cleans up.
 * No findings, no aggregation, nothing posted to the forge.
 *
 * Issue #89: payloads also persist into repo_brief_cache keyed by
 * forge/repo/SHA, so a repeat brief on the same tip skips both the checkout
 * and the OpenCode run — the new job is its own run that happens to be served
 * from cache. Ask still works on cache-hit jobs: it lazily prepares its own
 * chat workspace when the job has none.
 */
async function runBriefJob(deps: PipelineDeps, forge: ForgeRegistry, jobId: number, signal: AbortSignal): Promise<void> {
  const store = deps.store;
  const config = deps.config;
  const job = store.getJob(jobId);
  if (!job) return;
  try {
    // Repo briefs are a GitHub feature like health scans.
    if (job.provider !== "github") {
      store.setJobState(jobId, "failed", {
        failure_reason: `repo briefs are not available for ${job.provider}:${job.provider_instance}`,
        finished_at: nowIso(),
      });
      return;
    }
    // Allowlists can change after enqueue; re-check before doing any work.
    const auth = authorizeGithubTarget(config, {
      installationId: job.installation_id,
      accountId: job.github_account_id ?? undefined,
      repositoryId: job.github_repository_id ?? undefined,
    });
    if (!auth.ok) {
      logAuthorizationRejection({ installationId: job.installation_id, reason: auth.reason });
      store.setJobState(jobId, "failed", { failure_reason: `unauthorized: ${auth.reason}`, finished_at: nowIso() });
      return;
    }
    store.setJobState(jobId, "preparing", { started_at: nowIso() });
    store.log(jobId, `Repo brief of ${job.repo_full_name} at ${job.head_sha}`);
    const run = store.listReviewerRuns(jobId).find((entry) => entry.role === "repo_brief");
    if (!run) throw new Error("repo brief run was not enqueued");

    // A cache hit for this exact forge/repo/SHA skips the clone and the
    // OpenCode pass entirely; the stored payload's own sha is re-checked
    // before serving so a mismatched row can never produce a wrong brief.
    // An operator-picked model bypasses the cache: the point of an override
    // is a different run, and a bespoke result must not replace the shared
    // default-model copy either. run.model can't mark the override alone —
    // runBriefRun rewrites it to the resolved value, so a retried default
    // brief would look overridden; only a value that differs from the
    // resolved default counts (an explicit pick of the default model is
    // semantically a default run).
    const defaultModel = deps.config.chat.model || deps.config.opencode.reviewerModel;
    const modelOverride = run.model != null && run.model !== defaultModel;
    if (config.brief.cacheEnabled && modelOverride) {
      store.log(jobId, `Model override (${run.model}) — bypassing the repo brief cache`);
    }
    if (config.brief.cacheEnabled && !modelOverride) {
      const cached = store.getRepoBriefCache(job.provider, job.provider_instance, job.repo_full_name, job.head_sha);
      const cachedPayload = cached ? parseBriefPayload(cached.payload) : undefined;
      if (cachedPayload && cachedPayload.sha === job.head_sha) {
        store.patchJob(jobId, { brief_json: JSON.stringify({ ...cachedPayload, served_from_cache: true }) });
        store.patchReviewer(run.id, { state: "done", finished_at: nowIso() });
        store.setJobState(jobId, "completed", { finished_at: nowIso() });
        store.log(
          jobId,
          `Repo brief served from the brief cache (generated ${cachedPayload.generated_at}): ${cachedPayload.sections.length} section(s), no OpenCode run`,
        );
        return;
      }
    }

    const provider = forge.forJob(job);
    const target = forgeTargetOf(job);
    const clone = await provider.cloneSpec(target, { anonymous: job.installation_id === 0 });
    const workspace = await deps.checkout.prepare({
      jobId,
      cloneUrl: clone.cloneUrl,
      gitAuthArgs: clone.gitAuthArgs,
      remoteRef: clone.remoteRef,
      secrets: [...clone.secrets, ...globalSecrets(config)],
      baseSha: job.head_sha,
      headSha: job.head_sha,
      signal,
      // Briefs read the tree, not a diff; the PR ref fetch (refs/pull/0/head)
      // fails and the checkout falls back to the head SHA refspec.
      fetchDiff: async () => "",
      metadata: {
        repo: job.repo_full_name,
        pr: 0,
        title: job.pr_title,
        baseSha: job.head_sha,
        headSha: job.head_sha,
      },
    });
    store.patchJob(jobId, { workspace_path: workspace.dir });
    throwIfStale(store, jobId, signal);

    store.setJobState(jobId, "reviewing");
    const brief = await runBriefRun(deps, job, run, workspace.repoDir, signal);
    const finished = store.getReviewerRun(run.id);
    if (!brief || finished?.state !== "done") {
      throw new Error(finished?.validation_error ?? "repo brief run failed");
    }
    throwIfStale(store, jobId, signal);

    const payload = await buildBriefPayload(workspace.repoDir, {
      repo: job.repo_full_name,
      sha: job.head_sha,
      brief,
    });
    store.patchJob(jobId, { brief_json: JSON.stringify(payload) });
    if (config.brief.cacheEnabled && !modelOverride) {
      store.putRepoBriefCache(job.provider, job.provider_instance, job.repo_full_name, job.head_sha, JSON.stringify(payload));
    }
    store.setJobState(jobId, "completed", { finished_at: nowIso() });
    store.log(
      jobId,
      `Repo brief completed: ${payload.sections.length} section(s), ${payload.sections.filter((section) => section.fragment != null).length} fragment(s) persisted`,
    );
  } catch (error) {
    if (store.isStale(jobId) || signal.aborted) {
      const cancelled = store.getJob(jobId)?.state === "cancelled";
      store.log(jobId, cancelled ? "Repo brief cancelled" : "Repo brief aborted or marked stale", "warn");
      if (!store.isStale(jobId)) store.setJobState(jobId, "stale", { finished_at: nowIso() });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    for (const run of store.listReviewerRuns(jobId)) {
      if (run.state === "queued" || run.state === "running") {
        store.patchReviewer(run.id, {
          state: "failed",
          validation_error: "job ended before this run finished",
          finished_at: nowIso(),
        });
      }
    }
    store.setJobState(jobId, "failed", {
      failure_reason: message,
      finished_at: nowIso(),
    });
    store.log(jobId, `Repo brief failed: ${message}`, "error");
  }
}

// Stack reviews (issue #99): one job orchestrates a whole stack. It re-pins
// member SHAs at run start, reviews each member in dependency order as a
// normal pr_review job (same budgets, limits, and per-PR publishing), then
// re-checks every head and — only when nothing moved — runs one cumulative
// OpenCode pass for cross-PR breakage and posts the stack summary plus
// cross-PR findings on the top PR.
//
// Member retries (issue #123): a member review that ends stale/failed is
// re-pinned and retried in place instead of killing the whole run, so one
// moving PR can no longer strand later members QUEUED forever. Retries are
// bounded per member per run; an exhausted member is escalated in the stack
// summary while the rest of the stack proceeds.
const STACK_MEMBER_MAX_RETRIES = 2;

/**
 * Stack envelope (issue #123): a stack bigger than this only gets the normal
 * mode at the bottom and the tip — middle members are downgraded to
 * verify-only when they have a prior pass to check, or skipped outright
 * (skipped-budget) when they do not.
 */
const STACK_MAX_MEMBERS = 10;

// The second envelope limit is the whole-run token ceiling summed across
// member jobs (routing + specialist runs + aggregation + escalations). Only
// spend this run itself enqueued counts (issue #136): reusing a completed
// same-head member review is free. Once the run's recorded spend passes
// `config.stackTokenCap` (env STACK_TOKEN_CAP, default 10M, 0 disables) the
// same middle-member downgrade applies and the cumulative pass is skipped;
// the bottom and tip members always keep their normal mode.

/**
 * Members the run never finished must not render QUEUED/REVIEWING forever on
 * the member rail. A member left 'reviewing' whose member job already
 * completed (the run died between the review finishing and the rail update)
 * is marked 'done' — the review is live — while everything else ends
 * 'skipped'.
 */
function skipUnreachedStackMembers(store: JobStore, jobId: number): void {
  for (const member of store.listStackMembers(jobId)) {
    if (member.state === "queued") {
      store.patchStackMember(member.id, { state: "skipped" });
    } else if (member.state === "reviewing") {
      const memberJob = member.member_job_id != null ? store.getJob(member.member_job_id) : null;
      // A member job still in flight keeps the member 'reviewing': on a dead
      // stack, resolveStackMemberCoverage settles it when that job ends, so
      // the rail reflects the review the PR actually received (issue #136).
      if (memberJob && !TERMINAL_JOB_STATES.includes(memberJob.state)) continue;
      store.patchStackMember(member.id, { state: coveredMemberOutcome(memberJob?.state) });
    }
  }
}

/**
 * Verify-first (issue #123): once a member has a completed review on an
 * earlier head, a moved head only re-checks its open findings. Hard-risk
 * diffs (auth/secrets/billing/migrations/deploy) always get the full
 * specialist pipeline; a first pass has nothing to verify and runs full.
 *
 * A `budgeted` middle member (over the member cap or the token ceiling)
 * never gets specialists at all: verify when there is a prior pass to
 * re-check, otherwise skip — a first pass has nothing a verify can check.
 */
async function stackMemberReviewMode(
  deps: PipelineDeps,
  provider: ForgePort,
  job: JobRow,
  member: StackMemberRow,
  info: { title: string; body: string },
  budgeted: boolean,
): Promise<"full" | "verify" | "skip"> {
  const prior = deps.store.latestCompletedReviewAtOtherHead(
    job.repo_full_name,
    member.pr_number,
    member.head_sha,
    scopeOf(job),
  );
  if (budgeted) return prior ? "verify" : "skip";
  if (!prior) return "full";
  const diff = await provider.getChangeDiff({ ...forgeTargetOf(job), changeNumber: member.pr_number }, deps.config.maxDiffBytes);
  const signals = scanRoutingSignals({ diff, title: info.title, body: info.body });
  if (signals.hardRiskFamilies.length > 0) {
    deps.store.log(
      job.id,
      `Stack member #${member.pr_number}: hard-risk diff families (${signals.hardRiskFamilies.join(", ")}) — full specialist re-run`,
    );
    return "full";
  }
  deps.store.log(
    job.id,
    `Stack member #${member.pr_number}: verify-first pass (prior completed review job ${prior.id} @ ${prior.head_sha.slice(0, 8)})`,
  );
  return "verify";
}

/**
 * Changed paths shared by two or more members — the only situation where a
 * cross-PR breakage pass can find anything. Disjoint diffs cannot interact,
 * so the expensive cumulative run is skipped for them.
 */
function stackSharedPaths(members: StackMemberRow[], diffs: Map<number, string>): string[] {
  const seen = new Map<string, number>();
  for (const member of members) {
    for (const file of parseUnifiedDiff(diffs.get(member.pr_number) ?? "")) {
      const first = seen.get(file.path);
      if (first === undefined) seen.set(file.path, member.pr_number);
      else if (first !== member.pr_number) seen.set(file.path, -1);
    }
  }
  return [...seen.entries()].filter(([, pr]) => pr === -1).map(([path]) => path).sort();
}

/** Recorded model spend of one member job: routing, specialists, aggregation, escalations. */
function memberJobSpend(store: JobStore, jobId: number): { cost: number; tokens: number } {
  const spend = jobSpend(store.getJob(jobId), store.listReviewerRuns(jobId));
  return { cost: spend.costUsd ?? 0, tokens: spend.totalTokens };
}

async function runStackJob(
  deps: PipelineDeps,
  forge: ForgeRegistry,
  jobId: number,
  signal: AbortSignal,
  checks: ReviewCheckPublisher,
  trustedHooks: TrustedPipelineHooks,
  reviewCapChecks: ReviewCheckPublisher,
): Promise<void> {
  const { store, config } = deps;
  const job = store.getJob(jobId);
  if (!job) return;
  if (["stale", "cancelled"].includes(job.state)) {
    skipUnreachedStackMembers(store, jobId);
    store.log(jobId, `Skipped run: job is ${job.state}`, "warn");
    return;
  }
  if (job.state === "completed") return;
  try {
    if (job.provider !== "github") {
      store.setJobState(jobId, "failed", {
        failure_reason: `stack reviews are not available for ${job.provider}:${job.provider_instance}`,
        finished_at: nowIso(),
      });
      return;
    }
    const auth = authorizeGithubTarget(config, {
      installationId: job.installation_id,
      accountId: job.github_account_id ?? undefined,
      repositoryId: job.github_repository_id ?? undefined,
    });
    if (!auth.ok) {
      logAuthorizationRejection({ installationId: job.installation_id, reason: auth.reason });
      store.setJobState(jobId, "failed", { failure_reason: `unauthorized: ${auth.reason}`, finished_at: nowIso() });
      return;
    }
    const provider = forge.forJob(job);
    const members = store.listStackMembers(jobId);
    if (!members.length) {
      store.setJobState(jobId, "failed", { failure_reason: "stack review has no recorded members", finished_at: nowIso() });
      return;
    }
    // Keys carry the member SHA vector: `stack:<id>@<vec>` — the id is the part
    // between the prefix and the last `@`.
    const stackId = job.dedup_key.startsWith("stack:") ? stackIdFromDedupKey(job.dedup_key) : job.dedup_key;
    const memberTarget = (prNumber: number) => ({ ...forgeTargetOf(job), changeNumber: prNumber });
    store.setJobState(jobId, "preparing", { started_at: nowIso() });

    // Phase 1 — re-resolve and pin every member's base/head at run start.
    // Heads that moved before the run began simply update the pins; a move
    // detected later (pre-publish) marks the result stale instead.
    const meta = new Map<number, { title: string; body: string; htmlUrl: string; author: string }>();
    for (const member of members) {
      throwIfStale(store, jobId, signal);
      const change = await provider.getChange(memberTarget(member.pr_number));
      meta.set(member.pr_number, { title: change.title, body: change.body, htmlUrl: change.htmlUrl, author: change.author });
      if (change.baseSha !== member.base_sha || change.headSha !== member.head_sha) {
        store.patchStackMember(member.id, { baseSha: change.baseSha, headSha: change.headSha });
        member.base_sha = change.baseSha;
        member.head_sha = change.headSha;
        store.log(
          jobId,
          `Re-pinned #${member.pr_number} at ${change.headSha.slice(0, 8)} (base ${change.baseSha.slice(0, 8)}) before review`,
        );
      }
    }

    // Phase 2 — member reviews in dependency order. Each runs as a standard
    // pr_review job so the existing budget, concurrency, dedup, and publish
    // paths apply unchanged; a matching completed job is reused as-is. A
    // member that ends stale/failed is re-pinned and retried in place
    // (bounded by STACK_MEMBER_MAX_RETRIES); one that still cannot complete
    // is escalated in the stack summary while later members proceed.
    // Verify-first (issue #123): a member that already has a completed
    // review on an earlier head re-checks its open findings instead of
    // burning the full specialist set again, unless the diff trips the
    // router's hard-risk families.
    store.setJobState(jobId, "reviewing");
    const memberJobs: { member: (typeof members)[number]; jobId: number; covered?: boolean; coveredEnded?: string }[] = [];
    const memberEscalations: string[] = [];
    const memberSkips: string[] = [];
    let stackTokens = 0;
    for (let index = 0; index < members.length; index++) {
      const member = members[index]!;
      const info = meta.get(member.pr_number)!;
      // Envelope: the bottom and the tip always keep their normal mode. A
      // middle member in an oversized stack — or after this run's recorded
      // member spend crosses the token cap — is downgraded: verify when it
      // has a prior pass to re-check, skipped-budget when it does not. A
      // member whose review already completed at this exact head is reused
      // for free (issue #136), so the envelope never downgrades it. Only
      // 'completed' counts — awaiting a queued/in-flight row is not free.
      const edgeMember = index === 0 || index === members.length - 1;
      const freeReuse =
        !edgeMember &&
        store.completedReviewAtHead(job.repo_full_name, member.pr_number, member.head_sha, scopeOf(job)) != null;
      const budgeted =
        !edgeMember &&
        !freeReuse &&
        (members.length > STACK_MAX_MEMBERS || (config.stackTokenCap > 0 && stackTokens > config.stackTokenCap));
      const reviewMode = await stackMemberReviewMode(deps, provider, job, member, info, budgeted);
      if (reviewMode === "skip") {
        const reason =
          members.length > STACK_MAX_MEMBERS
            ? `stack has ${members.length} members (max ${STACK_MAX_MEMBERS})`
            : `stack token cap ${config.stackTokenCap} exceeded`;
        store.patchStackMember(member.id, { state: "skipped" });
        memberSkips.push(`#${member.pr_number}`);
        store.log(jobId, `Stack member #${member.pr_number} skipped-budget: ${reason}`, "warn");
        continue;
      }
      let memberJobId: number | null = null;
      let outcome = "missing";
      let covered = false;
      let attempt = 0;
      for (; attempt <= STACK_MEMBER_MAX_RETRIES; attempt++) {
        throwIfStale(store, jobId, signal);
        if (attempt > 0) {
          // Re-resolve the head before retrying: a stale member usually means
          // it moved. A moved head keeps the shared dedup key so the retry
          // joins (or reuses) whichever job superseded the last attempt.
          const previousHead = member.head_sha;
          const change = await provider.getChange(memberTarget(member.pr_number));
          if (change.headSha !== member.head_sha || change.baseSha !== member.base_sha) {
            store.patchStackMember(member.id, { baseSha: change.baseSha, headSha: change.headSha });
            member.base_sha = change.baseSha;
            member.head_sha = change.headSha;
            store.log(
              jobId,
              `Re-pinned #${member.pr_number} at ${change.headSha.slice(0, 8)} (base ${change.baseSha.slice(0, 8)}) for retry`,
            );
          }
          // Dedup matches on head_sha alone: whenever this retry lands at the
          // previous attempt's head — fully unchanged coordinates or a
          // base-only move — it would dedup onto the previous terminal row
          // and consume the attempt doing zero work. That row is terminal
          // now, so move its dedup key aside and let the fresh row claim the
          // shared slot, keeping webhook dedup and supersession coverage.
          if (memberJobId != null && change.headSha === previousHead) {
            const retired = store.retireJobDedupKey(memberJobId, retiredMemberDedupKey(jobId, member.pr_number, attempt));
            if (!retired) {
              store.log(jobId, `Could not retire dedup key on job ${memberJobId} for #${member.pr_number} retry`, "warn");
            }
          }
        }
        store.patchStackMember(member.id, { state: "reviewing" });
        // Members route through enqueuePullJob like a standalone review:
        // routed modes create zero runs so the router picks specialists,
        // fixed mode preselects the configured set. Pre-seeding the full
        // reviewer list here made every member read as "Preselected reviewer
        // set" (source=fixed) and skip routing entirely. Verify-first members
        // run no specialists at all.
        const memberInput = {
          repoFullName: job.repo_full_name,
          repoOwner: job.repo_owner,
          repoName: job.repo_name,
          installationId: job.installation_id,
          githubAccountId: job.github_account_id ?? undefined,
          githubRepositoryId: job.github_repository_id ?? undefined,
          prNumber: member.pr_number,
          prTitle: info.title,
          prBody: info.body,
          prHtmlUrl: info.htmlUrl,
          prAuthor: info.author,
          baseSha: member.base_sha,
          headSha: member.head_sha,
          baseRef: member.base_ref,
          headRef: member.head_ref,
          webhookDeliveryId: job.webhook_delivery_id ?? undefined,
          webhookEvent: "stack_review",
          jobType: "pr_review" as const,
          reviewMode,
        };
        const enqueued =
          reviewMode === "verify"
            ? store.enqueue({ ...memberInput, reviewers: [] })
            : enqueuePullJob(store, config, memberInput);
        memberJobId = enqueued.job.id;
        store.patchStackMember(member.id, { memberJobId, state: "reviewing" });
        if (enqueued.created) {
          store.log(jobId, `Reviewing stack member #${member.pr_number} as job ${memberJobId}`);
          await runJob(deps, forge, memberJobId, signal, checks, trustedHooks, reviewCapChecks);
          outcome = await waitForJob(deps.store, memberJobId, jobId, signal);
          // Run envelope (issue #136): only spend this run itself enqueued
          // counts — a reused job's recorded tokens belong to the run that
          // spent them. Counted once the attempt reaches a terminal state.
          stackTokens += memberJobSpend(store, memberJobId).tokens;
        } else if (enqueued.job.state === "queued") {
          // Coverage already in flight: a queued member job can never start
          // while this run holds the only queue worker, so awaiting it would
          // deadlock the run. Leave the member 'reviewing' — the queued job
          // publishes itself when a worker frees (issue #136).
          store.log(
            jobId,
            `Stack member #${member.pr_number} covered by queued job ${memberJobId} — continuing without waiting`,
          );
          covered = true;
          break;
        } else {
          store.log(
            jobId,
            `Stack member #${member.pr_number} reuses existing job ${memberJobId} (${enqueued.job.state})`,
          );
          outcome = await waitForJob(deps.store, memberJobId, jobId, signal);
        }
        if (outcome === "completed") {
          // A completed review only counts while it still describes the live
          // head: finishing at a since-moved SHA is re-pinned and retried
          // like a staled member rather than carried into the summary.
          const change = await provider.getChange(memberTarget(member.pr_number));
          if (change.headSha === member.head_sha) break;
          outcome = "stale";
          store.log(
            jobId,
            `Stack member #${member.pr_number} completed at ${member.head_sha.slice(0, 8)} but head moved to ${change.headSha.slice(0, 8)}; re-pinning`,
            "warn",
          );
        }
        // A cancelled member was stopped on purpose (operator or pause) —
        // record it and move on rather than resurrecting cancelled work.
        if (outcome === "cancelled") break;
        if (attempt < STACK_MEMBER_MAX_RETRIES) {
          store.log(
            jobId,
            `Stack member #${member.pr_number} review ended ${outcome} (job ${memberJobId}); retry ${attempt + 1}/${STACK_MEMBER_MAX_RETRIES}`,
            "warn",
          );
        }
      }
      if (covered) {
        memberJobs.push({ member, jobId: memberJobId!, covered: true });
        continue;
      }
      if (outcome !== "completed") {
        // Cancelled means someone stopped it on purpose; 'skipped' renders
        // that honestly on the member rail while the escalation still says
        // exactly which outcome ended it.
        store.patchStackMember(member.id, { state: outcome === "cancelled" ? "skipped" : "failed" });
        const attempts = Math.min(attempt + 1, STACK_MEMBER_MAX_RETRIES + 1);
        memberEscalations.push(
          `#${member.pr_number} ended ${outcome}${memberJobId ? ` (job ${memberJobId})` : ""} after ${attempts} attempt(s) — review this PR manually`,
        );
        store.log(
          jobId,
          `Stack member #${member.pr_number} review did not complete after ${attempts} attempt(s): ${outcome}`,
          "warn",
        );
        continue;
      }
      store.patchStackMember(member.id, { state: "done" });
      memberJobs.push({ member, jobId: memberJobId! });
    }

    // Phase 3 — re-check every head before anything stack-level is published.
    // A moved head makes this run's view inconsistent: mark it stale and post
    // nothing; the next trigger re-pins at run start instead.
    const diffs = new Map<number, string>();
    for (const member of members) {
      throwIfStale(store, jobId, signal);
      const change = await provider.getChange(memberTarget(member.pr_number));
      if (change.headSha !== member.head_sha) {
        store.setJobState(jobId, "stale", { finished_at: nowIso() });
        store.log(
          jobId,
          `PR #${member.pr_number} head moved ${member.head_sha.slice(0, 8)} → ${change.headSha.slice(0, 8)} after review; stack result stale, nothing published`,
          "warn",
        );
        return;
      }
      diffs.set(member.pr_number, await provider.getChangeDiff(memberTarget(member.pr_number), config.maxDiffBytes));
    }

    // Phase 4 — cumulative pass over the stack tip plus every member diff.
    // Two gates keep it cheap: it only runs when members share changed paths
    // (disjoint diffs cannot interact), and never after the stack token
    // ceiling already tripped inside the member loop.
    const cumulativeRun = store.listReviewerRuns(jobId).find((entry) => entry.role === "stack_cumulative");
    const top = members[members.length - 1]!;
    const sharedPaths = stackSharedPaths(members, diffs);
    const overBudget = config.stackTokenCap > 0 && stackTokens > config.stackTokenCap;
    let cumulative: ReviewerResult;
    let cumulativeNote = "";
    // The cumulative pass's checkout — also the repoDir the out-of-checkout
    // publish gate resolves against. Stays undefined when the pass is skipped
    // (which always yields zero cross-PR findings).
    let crossRepoDir: string | undefined;
    if (sharedPaths.length === 0 || overBudget) {
      cumulative = { schema_version: 1, reviewer: "stack_cumulative", verdict: "clean", summary: "", findings: [] };
      cumulativeNote = overBudget
        ? `Cross-PR pass skipped — stack token cap ${config.stackTokenCap} exceeded (${stackTokens} tokens recorded across member reviews).`
        : "Cross-PR pass skipped — member diffs share no changed paths.";
      if (cumulativeRun) {
        store.patchReviewer(cumulativeRun.id, {
          state: "done",
          normalized_json: JSON.stringify({ ...cumulative, summary: cumulativeNote }, null, 2),
          finished_at: nowIso(),
          duration_ms: 0,
          validation_error: null,
        });
      }
      store.log(jobId, `Stack cumulative pass skipped: ${overBudget ? "stack token cap exceeded" : "member diffs share no changed paths"}`);
    } else {
      store.log(
        jobId,
        `Stack cumulative pass covering ${sharedPaths.length} shared path(s): ${sharedPaths.slice(0, 5).join(", ")}${sharedPaths.length > 5 ? "…" : ""}`,
      );
      const clone = await provider.cloneSpec(memberTarget(top.pr_number), {
        anonymous: job.installation_id === 0,
      });
      const workspace = await deps.checkout.prepare({
        jobId,
        cloneUrl: clone.cloneUrl,
        gitAuthArgs: clone.gitAuthArgs,
        remoteRef: clone.remoteRef,
        secrets: [...clone.secrets, ...globalSecrets(config)],
        baseSha: top.head_sha,
        headSha: top.head_sha,
        signal,
        fetchDiff: async () => diffs.get(top.pr_number) ?? "",
        metadata: {
          repo: job.repo_full_name,
          pr: top.pr_number,
          title: job.pr_title,
          baseSha: top.head_sha,
          headSha: top.head_sha,
        },
      });
      store.patchJob(jobId, { workspace_path: workspace.dir });
      crossRepoDir = workspace.repoDir;
      throwIfStale(store, jobId, signal);
      const result = await runStackCumulativeRun(deps, job, cumulativeRun, workspace.repoDir, stackId, members, diffs, meta, signal);
      if (!result) {
        throw new Error("stack cumulative pass failed");
      }
      cumulative = result;
    }

    // Reconcile delegated coverage (issue #136): a queued member job that
    // already reached a terminal state resolves the member — 'done' when it
    // completed, 'skipped' when it died — while coverage still in flight
    // stays 'reviewing'. Runs once before publishing (the summary labels
    // still-live coverage "coverage already queued" and carries dead
    // coverage's escalation) and again at completion, closing the window in
    // between. Coverage settling after the run ends is picked up by
    // store.resolveStackMemberCoverage.
    const reconcileCoverage = (): string[] => {
      const dead: string[] = [];
      for (const entry of memberJobs) {
        if (!entry.covered || entry.coveredEnded) continue;
        const coveredState = store.getJob(entry.jobId)?.state;
        if (!coveredState || !TERMINAL_JOB_STATES.includes(coveredState)) continue;
        store.patchStackMember(entry.member.id, { state: coveredMemberOutcome(coveredState) });
        if (coveredState === "completed") {
          // Settled as a review — stop tagging it as in-flight coverage.
          entry.covered = false;
        } else {
          entry.coveredEnded = coveredState;
          dead.push(
            `#${entry.member.pr_number}'s queued coverage ended ${coveredState} (job ${entry.jobId}) — review this PR manually`,
          );
          store.log(
            jobId,
            `Stack member #${entry.member.pr_number}'s queued coverage (job ${entry.jobId}) ended ${coveredState}`,
            "warn",
          );
        }
      }
      return dead;
    };
    memberEscalations.push(...reconcileCoverage());

    // Phase 5 — publish the stack summary and each cross-PR finding as issue
    // comments on the top PR, naming every PR and SHA involved.
    store.setJobState(jobId, "publishing");
    // Same out-of-checkout gate as publishReview (issue #176) — cross-PR
    // findings come from a model run too.
    const crossFindings: typeof cumulative.findings = [];
    let withheldCross = 0;
    const withheldCrossRefs = new Set<string>();
    for (const finding of cumulative.findings) {
      const violations = findingPathViolations(
        { file: finding.file, summary: finding.summary, reason: finding.reason },
        crossRepoDir,
      );
      if (violations.length === 0) {
        crossFindings.push(finding);
        continue;
      }
      withheldCross += 1;
      for (const violation of violations) withheldCrossRefs.add(violation.ref);
      store.log(
        jobId,
        `Withholding cross-PR finding (${finding.file ?? "no file"}): references ${violations
          .map((violation) => violation.ref)
          .join(", ")} outside the checkout — not publishing`,
        "warn",
      );
    }
    const ordered = members
      .map((member) => `#${member.pr_number}@${member.head_sha.slice(0, 8)}`)
      .join(" → ");
    const cumulativeSummaryRefs = cumulative.summary
      ? outsidePathReferences(cumulative.summary, crossRepoDir)
      : [];
    if (cumulativeSummaryRefs.length > 0) {
      store.log(
        jobId,
        `Withholding stack cumulative summary: references ${cumulativeSummaryRefs.join(", ")} outside the checkout`,
        "warn",
      );
    }
    const cumulativeSummary =
      cumulativeSummaryRefs.length > 0
        ? "(summary withheld — it referenced files outside the checkout; see the Maomao job log)"
        : cumulative.summary;
    const summaryBody =
      `**Stack review "${stackId}"** — reviewed ${members.length} pull request(s) in order: ${ordered}.\n\n` +
      `Member reviews: ${
        memberJobs
          .filter((entry) => !entry.coveredEnded)
          .map((entry) => {
            const mode = store.getJob(entry.jobId)?.review_mode;
            const tag = mode === "verify" ? ", verify" : entry.covered ? ", coverage already queued" : "";
            return `#${entry.member.pr_number} (job ${entry.jobId}${tag})`;
          })
          .join(", ") || "none"
      }.\n\n` +
      (memberEscalations.length ? `**Needs human review** — ${memberEscalations.join("; ")}.\n\n` : "") +
      (members.length > STACK_MAX_MEMBERS || overBudget
        ? `**Stack budget** — ${
            members.length > STACK_MAX_MEMBERS
              ? `stack has ${members.length} members (max ${STACK_MAX_MEMBERS})`
              : `member reviews recorded ${stackTokens} tokens (cap ${config.stackTokenCap})`
          }; middle members run verify-only.${memberSkips.length ? ` Skipped-budget (no prior pass to verify): ${memberSkips.join(", ")}.` : ""}\n\n`
        : "") +
      (cumulativeNote ? `${cumulativeNote}\n\n` : cumulativeSummary ? `${cumulativeSummary}\n\n` : "") +
      `Cross-PR findings: ${crossFindings.length}.` +
      (withheldCross > 0
        ? ` (${withheldCross} withheld: referenced ${[...withheldCrossRefs]
            .slice(0, 5)
            .map((ref) => `\`${ref}\``)
            .join(", ")} outside the checked-out repository)`
        : "");
    await postStackComment(deps, job, top.pr_number, summaryBody);
    for (const finding of crossFindings) {
      const location = finding.file ? `\`${finding.file}${finding.line ? `:${finding.line}` : ""}\`\n\n` : "";
      await postStackComment(
        deps,
        job,
        top.pr_number,
        `**Cross-PR finding (${finding.severity})** — ${finding.summary}\n\n${location}${finding.reason}\n\n_Stack "${stackId}" · members ${ordered}_`,
      );
    }
    // Coverage that settled between the publish-time reconcile and now
    // resolves its member the same way — plus a follow-up comment so dead
    // coverage still escalates to a human.
    const lateCoverageDeaths = reconcileCoverage();
    if (lateCoverageDeaths.length) {
      await postStackComment(deps, job, top.pr_number, `**Needs human review** — ${lateCoverageDeaths.join("; ")}.`);
    }
    store.setJobState(jobId, "completed", { finished_at: nowIso() });
    store.log(
      jobId,
      `Stack review completed: ${members.length} member(s), ${cumulative.findings.length} cross-PR finding(s)`,
    );
  } catch (error) {
    skipUnreachedStackMembers(store, jobId);
    if (store.isStale(jobId) || signal.aborted) {
      const cancelled = store.getJob(jobId)?.state === "cancelled";
      store.log(jobId, cancelled ? "Stack review cancelled" : "Stack review aborted or marked stale", "warn");
      if (!store.isStale(jobId)) store.setJobState(jobId, "stale", { finished_at: nowIso() });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    for (const run of store.listReviewerRuns(jobId)) {
      if (run.state === "queued" || run.state === "running") {
        store.patchReviewer(run.id, {
          state: "failed",
          validation_error: "job ended before this run finished",
          finished_at: nowIso(),
        });
      }
    }
    store.setJobState(jobId, "failed", { failure_reason: message, finished_at: nowIso() });
    store.log(jobId, `Stack review failed: ${message}`, "error");
  }
}

/** Await a member review job; the stack job's own staleness/abort still wins. */
async function waitForJob(store: JobStore, memberJobId: number, stackJobId: number, signal: AbortSignal): Promise<string> {
  for (;;) {
    throwIfStale(store, stackJobId, signal);
    const member = store.getJob(memberJobId);
    if (!member) return "missing";
    if (["completed", "failed", "stale", "cancelled"].includes(member.state)) return member.state;
    await sleep(2000, signal);
  }
}

/**
 * Post an issue comment on a member PR. Publishing is the stack review's
 * whole purpose: a failure must fail the job (visible to the operator, and
 * retried as a fresh run once a head moves) rather than silently complete
 * with nothing posted.
 */
async function postStackComment(deps: PipelineDeps, job: JobRow, prNumber: number, body: string): Promise<void> {
  if (typeof deps.github.createIssueComment !== "function") {
    throw new Error("stack review cannot publish: GitHub client has no issue-comment port");
  }
  try {
    const posted = await deps.github.createIssueComment({
      installationId: job.installation_id,
      owner: job.repo_owner,
      repo: job.repo_name,
      pullNumber: prNumber,
      body,
    });
    logForgeWrite(deps.store, {
      op: "stack_comment",
      outcome: "posted",
      provider: job.provider,
      repo: job.repo_full_name,
      pr: prNumber,
      jobId: job.id,
      id: posted?.id ?? null,
      url: posted?.url || null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logForgeWrite(deps.store, {
      op: "stack_comment",
      outcome: "failed",
      provider: job.provider,
      repo: job.repo_full_name,
      pr: prNumber,
      jobId: job.id,
      error: message,
    });
    deps.store.log(job.id, `Stack comment for #${prNumber} failed: ${message}`, "error");
    throw new Error(`failed to publish stack review on #${prNumber}: ${message}`);
  }
}

/** The cumulative OpenCode pass; retries follow the standard reviewer budget. */
async function runStackCumulativeRun(
  deps: PipelineDeps,
  job: JobRow,
  run: ReviewerRunRow | undefined,
  cwd: string,
  stackId: string,
  members: { pr_number: number; base_sha: string; head_sha: string }[],
  diffs: Map<number, string>,
  meta: Map<number, { title: string }>,
  signal: AbortSignal,
): Promise<ReviewerResult | undefined> {
  const model = run?.model || deps.config.chat.model || deps.config.opencode.reviewerModel;
  const retries = Math.max(0, deps.config.opencode.maxRetries);
  const prompt = buildStackCumulativePrompt({
    repoFullName: job.repo_full_name,
    stackId,
    members: members.map((member) => ({
      prNumber: member.pr_number,
      prTitle: meta.get(member.pr_number)?.title ?? "",
      baseSha: member.base_sha,
      headSha: member.head_sha,
      diff: truncate(diffs.get(member.pr_number) ?? "(diff unavailable)", Math.max(10_000, deps.config.maxDiffBytes)),
    })),
  });
  let lastError = "unknown error";
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    throwIfStale(deps.store, job.id, signal);
    const started = Date.now();
    if (run) {
      deps.store.patchReviewer(run.id, {
        state: "running",
        attempt,
        model: model || null,
        provider: model.includes("/") ? model.split("/")[0] : null,
        started_at: nowIso(),
      });
    }
    deps.store.log(job.id, `Stack cumulative attempt ${attempt}/${retries + 1} model=${model || "(default)"}`, "info", run?.id);
    let result: OpenCodeRunResult | undefined;
    try {
      result = await deps.opencode.run({
        cwd,
        model,
        prompt,
        files: [],
        timeoutMs: deps.config.chat.timeoutMs,
        extraArgs: deps.config.opencode.extraArgs,
        bin: deps.config.opencode.bin,
        title: `maomao-stack-${job.id}`,
        signal,
      });
      const parsed = parseReviewerResult(result.text || result.stdout, "stack_cumulative");
      const calibrated = { ...parsed, findings: capMissingTestSeverity(parsed.findings) };
      if (run) {
        deps.store.patchReviewer(run.id, {
          state: "done",
          raw_output: truncate(result.text || result.stdout, 200_000),
          normalized_json: JSON.stringify(calibrated, null, 2),
          stdout: truncate(result.stdout, 80_000),
          stderr: truncate(result.stderr, 20_000),
          exit_code: result.exitCode,
          finished_at: nowIso(),
          duration_ms: Date.now() - started,
          ...usagePersistence(result.usage),
          validation_error: null,
        });
      }
      deps.store.log(job.id, `Stack cumulative done: ${calibrated.findings.length} cross-PR finding(s)`, "info", run?.id);
      return calibrated;
    } catch (error) {
      lastError = formatError(error);
      // Timeouts reject before `result` exists; keep the error-carried partial
      // output on the run row. This pass inlines every member diff, so its
      // prompts are exactly the ones that cross OPENCODE_PROMPT_STDIN_THRESHOLD.
      const timedOut = timeoutDiagnostics(error);
      const output = failureOutput(result, error);
      if (run) {
        deps.store.patchReviewer(run.id, {
          state: "failed",
          validation_error: lastError,
          raw_output: output ? truncate(result ? result.text || result.stdout : output.stdout, 200_000) : null,
          stdout: output ? truncate(output.stdout, 80_000) : null,
          stderr: output ? truncate(output.stderr, 20_000) : null,
          exit_code: result?.exitCode ?? null,
          finished_at: nowIso(),
          duration_ms: Date.now() - started,
          ...(result ? usagePersistence(result.usage) : {}),
        });
      }
      deps.store.log(
        job.id,
        `Stack cumulative attempt ${attempt} failed: ${lastError}${timedOut.tail ? ` (${timedOut.firstOutput}${timedOut.tail})` : ""}`,
        "warn",
        run?.id,
      );
      if (attempt <= retries) await sleep(500 * attempt, signal);
    }
  }
  return undefined;
}

/**
 * The single OpenCode run behind a repo brief. Shares the reviewers' deny list
 * (applied in opencode spawn for every run) and the Ask budget knob: timeout
 * comes from `config.chat` so briefs and Ask are bounded the same way.
 */
async function runBriefRun(
  deps: PipelineDeps,
  job: JobRow,
  run: ReviewerRunRow,
  cwd: string,
  signal: AbortSignal,
): Promise<BriefResult | undefined> {
  // The run's stored model wins; otherwise follow the Ask model, then the
  // generic reviewer default.
  const model = run.model || deps.config.chat.model || deps.config.opencode.reviewerModel;
  const retries = Math.max(0, deps.config.opencode.maxRetries);
  let lastError = "unknown error";

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    throwIfStale(deps.store, job.id, signal);
    const started = Date.now();
    deps.store.patchReviewer(run.id, {
      state: "running",
      attempt,
      model: model || null,
      provider: model.includes("/") ? model.split("/")[0] : null,
      started_at: nowIso(),
    });
    deps.store.log(job.id, `Repo brief attempt ${attempt}/${retries + 1} model=${model || "(default)"}`, "info", run.id);

    let result: OpenCodeRunResult | undefined;
    try {
      result = await deps.opencode.run({
        cwd,
        model,
        prompt: buildBriefPrompt({ repoFullName: job.repo_full_name, sha: job.head_sha }),
        files: [],
        timeoutMs: deps.config.chat.timeoutMs,
        extraArgs: deps.config.opencode.extraArgs,
        bin: deps.config.opencode.bin,
        title: `maomao-brief-${job.id}`,
        signal,
        onStdout: (chunk) => {
          if (chunk.includes("error")) deps.store.log(job.id, chunk.slice(0, 500), "debug", run.id);
        },
      });
      const parsed = parseBriefResult(result.text || result.stdout);
      deps.store.patchReviewer(run.id, {
        state: "done",
        raw_output: truncate(result.text || result.stdout, 200_000),
        normalized_json: JSON.stringify(parsed, null, 2),
        stdout: truncate(result.stdout, 80_000),
        stderr: truncate(result.stderr, 20_000),
        exit_code: result.exitCode,
        finished_at: nowIso(),
        duration_ms: Date.now() - started,
        ...usagePersistence(result.usage),
        validation_error: null,
      });
      deps.store.log(job.id, `Repo brief done: ${parsed.sections.length} section(s)`, "info", run.id);
      if (result.usage.complete === false && result.usage.warning) {
        deps.store.log(job.id, result.usage.warning, "warn", run.id);
      }
      return parsed;
    } catch (error) {
      lastError = formatError(error);
      // Timeouts reject before `result` exists; keep the error-carried partial
      // output on the run row for the same post-mortem as reviewer runs.
      const timedOut = timeoutDiagnostics(error);
      const output = failureOutput(result, error);
      const cliDump = output ? truncate((output.stderr || output.stdout).trim(), 500) : "";
      deps.store.patchReviewer(run.id, {
        state: "failed",
        validation_error: lastError,
        raw_output: output ? truncate(result ? result.text || result.stdout : output.stdout, 200_000) : null,
        stdout: output ? truncate(output.stdout, 80_000) : null,
        stderr: output ? truncate(output.stderr, 20_000) : null,
        exit_code: result?.exitCode ?? null,
        finished_at: nowIso(),
        duration_ms: Date.now() - started,
        ...(result ? usagePersistence(result.usage) : {}),
      });
      deps.store.log(
        job.id,
        `Repo brief attempt ${attempt} failed: ${lastError}${timedOut.tail ? ` (${timedOut.firstOutput}${timedOut.tail})` : ""}${cliDump ? ` — ${cliDump}` : ""}`,
        "warn",
        run.id,
      );
      if (attempt <= retries) await sleep(500 * attempt, signal);
    }
  }
  return undefined;
}

function globalSecrets(config: Config): string[] {
  return [config.github.privateKey, config.github.webhookSecret].filter((value) => value.length > 4);
}

function throwIfStale(store: JobStore, jobId: number, signal: AbortSignal): void {
  if (signal.aborted || store.isStale(jobId)) {
    throw new Error("stale");
  }
}

function persistDecision(
  store: JobStore,
  jobId: number,
  decision: RoutingDecision,
  poisonAlertPolicy: string | null,
  extra: Partial<JobRow> = {},
): void {
  const reason = sanitizePublicReason(decision.reason, 300) || "router decision";
  // Record the escalation policy as soon as the profile is known, so the UI can show the
  // planned channels while the job is still running (not only after dispatch).
  store.patchJob(jobId, {
    ...extra,
    poison_alert_policy: decision.profile === "poison-alert" ? poisonAlertPolicy : null,
    routing_state: "done",
    routing_profile: decision.profile,
    routing_reason: reason,
    routing_confidence: decision.confidence,
    routing_signals: JSON.stringify(decision.signals),
    routing_reviewers: JSON.stringify(decision.reviewers),
    routing_source: decision.source,
    routing_raw: decision.modelRaw ? truncate(decision.modelRaw, 20_000) : extra.routing_raw,
    risk_profile: decision.profile,
    risk_reason: reason,
  });
}

async function routeSpecialists(
  deps: PipelineDeps,
  job: JobRow,
  diff: string,
  cwd: string,
  files: string[],
  signal: AbortSignal,
  profileBudget?: ProfileBudget,
): Promise<void> {
  const { store, config } = deps;
  const existing = store.listReviewerRuns(job.id);
  // A profile revision stamped on the job is the reviewer universe: the GUI
  // profile overrides env REVIEWER_ROLES for role selection and routing alike.
  const profileDefinition = profileDefinitionForJob(store, job);
  const allowlist = profileDefinition?.reviewers.length
    ? profileDefinition.reviewers.map((reviewer) => reviewer.role)
    : config.reviewers.map((role) => role.id);
  const roleCatalog = allowlist.map((id) => {
    const configured = config.reviewers.find((role) => role.id === id);
    const builtIn = KNOWN_REVIEWER_ROLES.find((role) => role.id === id);
    const custom = store.configs.getCustomRole(id);
    return {
      id,
      title: configured?.title ?? builtIn?.title ?? custom?.title ?? id,
      description: custom?.description ? custom.description.slice(0, 500) : undefined,
    };
  });

  if (config.routing.mode === "fixed") {
    if (existing.length === 0) {
      store.ensureReviewerRuns(job.id, applyProfileToSpecs(store, config, reviewerSpecs(config), job.profile_revision_id, { wholeProfileSet: true }));
    }
    const roles = store.listReviewerRuns(job.id).map((run) => run.role);
    persistDecision(store, job.id, {
      profile: "diagnosis",
      reviewers: roles,
      reason: "Fixed reviewer set from configuration",
      confidence: 1,
      source: "fixed",
      signals: scanRoutingSignals({ diff, title: job.pr_title, body: job.pr_body }),
      hardRuleEscalated: false,
    }, null, { routing_mode: "fixed" });
    store.log(job.id, `Routing skipped (fixed): ${roles.join(", ") || "(none)"}`);
    return;
  }

  if (existing.length > 0 && job.routing_profile) {
    store.log(job.id, `Routing reused: profile=${job.routing_profile} reviewers=${existing.map((run) => run.role).join(", ")}`);
    return;
  }

  if (existing.length > 0) {
    const roles = existing.map((run) => run.role);
    persistDecision(store, job.id, {
      profile: "diagnosis",
      reviewers: roles,
      reason: "Preselected reviewer set for this job",
      confidence: 1,
      source: "fixed",
      signals: scanRoutingSignals({ diff, title: job.pr_title, body: job.pr_body }),
      hardRuleEscalated: false,
    }, null, { routing_mode: config.routing.mode });
    store.log(job.id, `Routing recorded preselected reviewers: ${roles.join(", ")}`);
    return;
  }

  store.setJobState(job.id, "routing", { routing_state: "running", routing_mode: config.routing.mode });
  const signals = scanRoutingSignals({ diff, title: job.pr_title, body: job.pr_body });
  let decision: RoutingDecision;
  const profileRouterModel = profileDefinition?.routerModel;
  const routerModel = profileRouterModel || config.routing.model || config.opencode.reviewerModel;
  const useModel = (config.routing.mode === "model" || config.routing.mode === "hybrid") && Boolean(routerModel);

  if (!useModel) {
    decision = deterministicDecision(signals, allowlist, config.routing);
  } else {
    const started = Date.now();
    try {
      const result = await deps.opencode.run({
        cwd,
        model: routerModel,
        prompt: buildRouterPrompt({
          allowedRoles: allowlist,
          roleCatalog,
          signals,
          diff,
          maxDiffChars: config.routing.maxDiffChars,
          title: job.pr_title,
          body: job.pr_body,
        }),
        files,
        timeoutMs: config.routing.timeoutMs,
        extraArgs: config.opencode.extraArgs,
        bin: config.opencode.bin,
        title: `maomao-router-${job.id}`,
        signal,
      });
      const parsed = parseRouterResult(result.text || result.stdout);
      decision = mergeModelDecision(
        {
          profile: parsed.profile,
          reviewers: parsed.reviewers,
          reason: parsed.reason,
          confidence: parsed.confidence,
        },
        signals,
        allowlist,
        config.routing,
        result.text || result.stdout,
      );
      const usage = usagePersistence(result.usage);
      store.patchJob(job.id, {
        routing_model: routerModel,
        routing_provider: routerModel.includes("/") ? routerModel.split("/")[0] : null,
        routing_prompt_tokens: usage.prompt_tokens,
        routing_completion_tokens: usage.completion_tokens,
        routing_cost: usage.cost,
        routing_total_tokens: usage.total_tokens,
        routing_usage_complete: usage.usage_complete,
        routing_usage_warning: usage.usage_warning,
        routing_duration_ms: Date.now() - started,
        routing_first_output_ms: result.firstOutputMs ?? null,
        routing_raw: truncate(result.text || result.stdout, 20_000),
      });
      profileBudget?.record(result.usage.cost, result.usage.totalTokens);
    } catch (error) {
      const message = formatError(error);
      const timedOut = timeoutDiagnostics(error);
      store.log(
        job.id,
        `Router model failed (${message})${timedOut.tail ? ` (${timedOut.firstOutput}${timedOut.tail})` : ""}; falling back to diagnosis`,
        "warn",
      );
      decision = diagnosisFallback(signals, allowlist, config.routing, `Router failed: ${message}`);
      store.patchJob(job.id, {
        routing_model: routerModel,
        routing_duration_ms: Date.now() - started,
        routing_usage_warning: message,
      });
    }
  }

  persistDecision(
    store,
    job.id,
    decision,
    decision.profile === "poison-alert" ? config.poisonAlert.policy : null,
    { routing_mode: config.routing.mode },
  );
  // Pass the router's raw picks: reviewerSpecs filters by env membership,
  // which would silently drop a profile-only role the router chose. When the
  // profile defines an alert-level reviewer list it replaces the picks here.
  const runSpecs = applyProfileToSpecs(store, config, reviewerSpecs(config, decision.reviewers), job.profile_revision_id, {
    requestedRoles: decision.reviewers,
    level: decision.profile,
  });
  store.ensureReviewerRuns(job.id, runSpecs);
  const runRoles = runSpecs.map((spec) => spec.role).join(", ");
  store.log(
    job.id,
    `Routed profile=${decision.profile} source=${decision.source} reviewers=${decision.reviewers.join(", ")}` +
      (runRoles !== decision.reviewers.join(", ") ? ` → profile ${decision.profile} list runs ${runRoles}` : "") +
      ` reason=${decision.reason}`,
  );
}

/**
 * Compact aggregate for a verify-mode job (issue #123): the reconciler's
 * classifications are the whole result — no new findings are produced, and
 * `findingsForPublish` still re-publishes "moved" items inline from the
 * snapshot. The verdict is "clean" only when nothing open survived.
 */
function verifyOnlyAggregate(job: JobRow, snapshot: ReconciliationSnapshot, carriedPrior?: JobRow): AggregatorResult {
  if (job.review_mode === "carried" && carriedPrior) {
    const priorReview = carriedPrior.github_review_url ? ` Prior review: ${carriedPrior.github_review_url}` : "";
    const unresolved = snapshot.items.filter((item) => item.status !== "resolved" && item.status !== "dismissed").length;
    const dismissed = snapshot.items.filter((item) => item.status === "dismissed").length;
    const resolved = snapshot.items.filter((item) => item.status === "resolved").length;
    return {
      schema_version: 1,
      verdict: unresolved === 0 && (snapshot.items.length > 0 || carriedPrior.review_event === "APPROVE") ? "clean" : "comment",
      summary:
        `Carry-forward validation at ${job.head_sha.slice(0, 8)}: base and head trees are identical to reviewed job ${carriedPrior.id} at ${carriedPrior.head_sha.slice(0, 8)}. ` +
        `No verifier, specialist, or aggregation pass was rerun; the prior ${carriedPrior.review_event} verdict is carried forward only while its findings remain open. ` +
        `${unresolved} finding(s) remain open, ${resolved} resolved, ${dismissed} dismissed.${priorReview}`,
      findings: [],
    };
  }
  let resolved = 0;
  let moved = 0;
  let stillOpen = 0;
  let checked = 0;
  for (const item of snapshot.items) {
    if (item.status === "dismissed") continue;
    checked += 1;
    if (item.status === "resolved") resolved += 1;
    else if (item.status === "moved") moved += 1;
    else stillOpen += 1;
  }
  return {
    schema_version: 1,
    verdict: stillOpen + moved > 0 ? "comment" : "clean",
    summary:
      `Verify-first pass at ${job.head_sha.slice(0, 8)}: re-checked ${checked} open finding(s) — ` +
      `${resolved} resolved, ${moved} moved, ${stillOpen} still open. Specialist review skipped; request a full review to re-scan.`,
    findings: [],
  };
}

async function reconciliationContext(
  deps: PipelineDeps,
  forge: ForgePort,
  job: JobRow,
): Promise<{
  humanOverrides: HumanOverrideContext;
  priors: ReturnType<typeof collectPriorFindings>;
}> {
  deps.store.setJobState(job.id, "reconciling");
  const threads = await forge.listDiscussions(forgeTargetOf(job));
  const humanOverrides = await loadHumanOverrides(deps, forge, job, threads);
  persistFingerprintOverrides(deps, job, humanOverrides);
  if (humanOverrides.commentCount > 0 || humanOverrides.overrides.length > 0) {
    deps.store.log(
      job.id,
      `Human discussion: ${humanOverrides.commentCount} non-Maomao comment(s), ${humanOverrides.overrides.length} allowlisted dismiss signal(s)`,
    );
  }
  const stored = deps.store.listFindings(job.repo_full_name, job.pr_number, scopeOf(job));
  const priors = collectPriorFindings({ threads, stored });
  deps.store.log(
    job.id,
    `Reconciling ${priors.length} prior finding(s) for ${job.repo_full_name}#${job.pr_number} @ ${job.head_sha}`,
  );
  return { humanOverrides, priors };
}

function treeEquivalentSnapshot(
  deps: PipelineDeps,
  job: JobRow,
  context: { humanOverrides: HumanOverrideContext; priors: ReturnType<typeof collectPriorFindings> },
): ReconciliationSnapshot {
  const items = context.priors.map((prior) => {
    const base = {
      fingerprint: prior.fingerprint,
      confidence: 1,
      threadId: prior.threadId,
      commentId: prior.commentId,
      originalPath: prior.path,
      originalLine: prior.line,
      currentPath: prior.path,
      currentLine: prior.line,
      category: prior.category,
      summary: prior.summary,
      body: prior.body,
      severity: prior.severity,
    };
    if (prior.dismissed) {
      return { ...base, status: "dismissed" as const, reason: "authorized human override" };
    }
    if (prior.settledResolved) {
      return {
        ...base,
        status: "resolved" as const,
        reason: prior.githubAlreadyResolved ? "Forge thread already resolved" : "already resolved; no open thread to re-check",
        githubAlreadyResolved: true,
      };
    }
    return { ...base, status: "still_valid" as const, reason: "tree-equivalent diff; finding location and content are unchanged" };
  });
  const snapshot: ReconciliationSnapshot = { headSha: job.head_sha, items, humanOverrides: context.humanOverrides };
  deps.store.patchJob(job.id, { reconciliation_json: JSON.stringify(snapshot) });
  return snapshot;
}

async function reconcileAndRoute(
  deps: PipelineDeps,
  forge: ForgePort,
  job: JobRow,
  repoDir: string,
  workspaceDir: string,
  diff: string,
  signal: AbortSignal,
  profileBudget?: ProfileBudget,
  profileDefinition?: ProfileDefinition | null,
): Promise<ReconciliationSnapshot> {
  const { humanOverrides, priors } = await reconciliationContext(deps, forge, job);
  const items = await classifyPriorFindings({
    onVerifierError: (message) => deps.store.log(job.id, `Verifier failed: ${message}`, "warn"),
    config: deps.config,
    opencode: deps.opencode,
    job,
    repoDir,
    diff,
    workspaceDir,
    priors,
    signal,
    budgetBlock: profileBudget ? () => profileBudget.check() : undefined,
    onVerifierUsage: profileBudget
      ? (usage) => profileBudget.record(usage.cost, usage.totalTokens)
      : undefined,
    verifier: profileDefinition?.verifier,
  });
  const snapshot: ReconciliationSnapshot = { headSha: job.head_sha, items, humanOverrides };
  for (const item of items) {
    deps.store.log(
      job.id,
      `Finding ${item.fingerprint} classified ${item.status} (confidence=${item.confidence}): ${item.reason}`,
    );
  }
  deps.store.patchJob(job.id, {
    reconciliation_json: JSON.stringify(snapshot),
  });
  return snapshot;
}

async function runReviewer(
  deps: PipelineDeps,
  job: JobRow,
  run: ReviewerRunRow,
  cwd: string,
  files: string[],
  signal: AbortSignal,
  profileTimeoutMs?: number,
  profileBudget?: ProfileBudget,
  humanOverrides?: HumanOverrideContext,
): Promise<void> {
  // Profile-added roles may not appear in env REVIEWER_ROLES; fall back to the
  // built-in catalog, then operator-defined custom roles, so they still get
  // their authored prompt body. A custom role's stored body flows through the
  // same path as role.prompt (guardrails composed in buildReviewerPrompt).
  const customRole = deps.store.configs.getCustomRole(run.role);
  const role =
    deps.config.reviewers.find((item) => item.id === run.role) ??
    KNOWN_REVIEWER_ROLES.find((item) => item.id === run.role) ??
    (customRole
      ? { id: customRole.slug, title: customRole.title, prompt: customRole.prompt, model: customRole.model ?? undefined }
      : undefined);
  // The run's stored model (profile revision / enqueue spec) wins over config defaults.
  const model = run.model || role?.model || deps.config.opencode.reviewerModel;
  // An active prompt revision overrides the role's authored body; guardrails stay composed here.
  const promptRevision = deps.store.prompts.getActivePrompt(run.role);
  if (promptRevision) {
    deps.store.patchReviewer(run.id, { prompt_revision_id: promptRevision.id });
  }
  const retries = Math.max(0, deps.config.opencode.maxRetries);
  let lastError = "unknown error";
  // A custom role's own timeout is the fallback between the profile entry's
  // override and the global default. A timed-out attempt that still produced
  // output was making progress, so its retry gets double the budget (capped
  // at the profile schema's system cap).
  let attemptTimeoutMs = profileTimeoutMs ?? customRole?.timeout_ms ?? deps.config.opencode.timeoutMs;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    throwIfStale(deps.store, job.id, signal);
    const started = Date.now();
    deps.store.patchReviewer(run.id, {
      state: "running",
      attempt,
      model: model || null,
      provider: model.includes("/") ? model.split("/")[0] : null,
      started_at: nowIso(),
    });
    deps.store.log(job.id, `Reviewer ${run.role} attempt ${attempt}/${retries + 1} model=${model || "(default)"} timeout=${Math.round(attemptTimeoutMs / 1000)}s`, "info", run.id);

    let result: OpenCodeRunResult | undefined;
    try {
      const prompt = buildReviewerPrompt({
        role: role ?? { id: run.role, title: run.title, prompt: `Review as ${run.role}` },
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        prTitle: job.pr_title,
        prBody: job.pr_body,
        baseSha: job.base_sha,
        headSha: job.head_sha,
        author: job.pr_author,
        promptBody: promptRevision?.body,
        humanOverrideDigest: humanOverrides?.digest,
      });
      result = await deps.opencode.run({
        cwd,
        model,
        prompt,
        files,
        timeoutMs: attemptTimeoutMs,
        extraArgs: deps.config.opencode.extraArgs,
        bin: deps.config.opencode.bin,
        title: `maomao-${run.role}-${job.id}`,
        signal,
        onStdout: (chunk) => {
          if (chunk.includes("error")) deps.store.log(job.id, chunk.slice(0, 500), "debug", run.id);
        },
      });
      const parsed = parseReviewerResult(result.text || result.stdout, run.role, (dropped) => {
        deps.store.log(job.id, `Reviewer ${run.role} dropped ${dropped} placeholder finding(s); raw output preserved`, "warn");
      });
      deps.store.patchReviewer(run.id, {
        state: "done",
        raw_output: truncate(result.text || result.stdout, 200_000),
        normalized_json: JSON.stringify(parsed, null, 2),
        stdout: truncate(result.stdout, 80_000),
        stderr: truncate(result.stderr, 20_000),
        exit_code: result.exitCode,
        finished_at: nowIso(),
        duration_ms: Date.now() - started,
        first_output_ms: result.firstOutputMs ?? null,
        ...usagePersistence(result.usage),
        validation_error: null,
      });
      deps.store.log(
        job.id,
        `Reviewer ${run.role} done: verdict=${parsed.verdict} findings=${parsed.findings.length}`,
        "info",
        run.id,
      );
      if (result.usage.complete === false && result.usage.warning) {
        deps.store.log(job.id, result.usage.warning, "warn", run.id);
      }
      profileBudget?.record(result.usage.cost, result.usage.totalTokens);
      return;
    } catch (error) {
      lastError = formatError(error);
      // A timeout rejects before `result` is ever set — the captured process
      // output rides on the error instead, and is persisted exactly like a
      // failed run's output so the job page shows how far opencode got.
      const timedOut = timeoutDiagnostics(error);
      const output = failureOutput(result, error);
      const cliDump = output ? truncate((output.stderr || output.stdout).trim(), 500) : "";
      // Failed attempts still spent tokens/cost; on a later retry the run row
      // is overwritten, so the tracker must absorb partial usage per attempt.
      if (result) profileBudget?.record(result.usage.cost, result.usage.totalTokens);
      deps.store.patchReviewer(run.id, {
        state: "failed",
        validation_error: lastError,
        raw_output: output ? truncate(result ? result.text || result.stdout : output.stdout, 200_000) : null,
        stdout: output ? truncate(output.stdout, 80_000) : null,
        stderr: output ? truncate(output.stderr, 20_000) : null,
        exit_code: result?.exitCode ?? null,
        finished_at: nowIso(),
        duration_ms: Date.now() - started,
        first_output_ms: output?.firstOutputMs ?? null,
        ...(result ? usagePersistence(result.usage) : {}),
      });
      deps.store.log(
        job.id,
        `Reviewer ${run.role} attempt ${attempt} failed: ${lastError}${timedOut.tail ? ` (${timedOut.firstOutput}${timedOut.tail})` : ""}${cliDump ? ` — ${cliDump}` : ""}`,
        "warn",
        run.id,
      );
      if (attempt <= retries) {
        if (error instanceof OpenCodeTimeoutError && (error.firstOutputMs != null || (error.stdout + error.stderr).trim() !== "")) {
          const doubled = Math.min(attemptTimeoutMs * 2, PROFILE_MAX_TIMEOUT_MS);
          if (doubled > attemptTimeoutMs) {
            attemptTimeoutMs = doubled;
            deps.store.log(
              job.id,
              `Reviewer ${run.role} timed out with partial output — retrying with doubled timeout ${Math.round(doubled / 1000)}s`,
              "info",
              run.id,
            );
          }
        }
        await sleep(500 * attempt, signal);
        // A spent attempt may have tripped the ceiling; do not respend.
        const over = profileBudget?.check();
        if (over) {
          deps.store.log(job.id, `Reviewer ${run.role} retries stopped: ${over}`, "warn", run.id);
          break;
        }
      }
    }
  }
}

async function runAggregator(
  deps: PipelineDeps,
  job: JobRow,
  reviewers: ReviewerResult[],
  cwd: string,
  files: string[],
  signal: AbortSignal,
  profileBudget?: ProfileBudget,
  humanOverrides?: HumanOverrideContext,
): Promise<AggregatorResult> {
  const model = deps.config.opencode.aggregatorModel || deps.config.opencode.reviewerModel;
  const started = Date.now();
  // Hoisted so the catch can preserve the raw output for debugging.
  let result: Awaited<ReturnType<OpenCodePort["run"]>> | undefined;
  try {
    result = await deps.opencode.run({
      cwd,
      model,
      prompt: buildAggregatorPrompt({
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        prTitle: job.pr_title,
        baseSha: job.base_sha,
        headSha: job.head_sha,
        reviewerEvidence: reviewers,
        humanOverrideDigest: humanOverrides?.digest,
      }),
      files,
      timeoutMs: deps.config.opencode.timeoutMs,
      extraArgs: deps.config.opencode.extraArgs,
      bin: deps.config.opencode.bin,
      title: `maomao-aggregator-${job.id}`,
      signal,
    });
    const parsed = parseAggregatorResult(result.text || result.stdout, (dropped) => {
      deps.store.log(job.id, `Aggregator dropped ${dropped} placeholder finding(s); raw output preserved`, "warn");
    });
    deps.store.patchJob(job.id, {
      aggregator_raw: truncate(result.text || result.stdout, 200_000),
      aggregator_normalized: JSON.stringify(parsed, null, 2),
      aggregator_model: model || null,
      aggregator_provider: model.includes("/") ? model.split("/")[0] : null,
      aggregator_state: "done",
      aggregator_fallback: 0,
      aggregator_finished_at: nowIso(),
      aggregator_duration_ms: Date.now() - started,
      aggregator_first_output_ms: result.firstOutputMs ?? null,
      ...aggregatorUsagePersistence(result.usage),
    });
    profileBudget?.record(result.usage.cost, result.usage.totalTokens);
    return parsed;
  } catch (error) {
    const message = formatError(error);
    const timedOut = timeoutDiagnostics(error);
    deps.store.log(
      job.id,
      `Aggregator OpenCode run failed (${message})${timedOut.tail ? ` (${timedOut.firstOutput}${timedOut.tail})` : ""}; using deterministic fallback`,
      "warn",
    );
    // A run that executed but failed to parse still spent usage; the columns are
    // not persisted on this path, so account the spend straight from the result.
    if (result) profileBudget?.record(result.usage.cost, result.usage.totalTokens);
    return applyAggregatorFallback(
      deps.store,
      job.id,
      model || null,
      reviewers,
      // Preserve the model's output for debugging; the reason is in the log above.
      // A timeout's partial output rides on the error since `result` is never set.
      truncate(result?.text || result?.stdout || timedOut.stdout || timedOut.stderr || "", 200_000),
      Date.now() - started,
    );
  }
}

async function runInternalEscalation(
  deps: PipelineDeps,
  job: JobRow,
  firstPass: AggregatorResult,
  diff: string,
  cwd: string,
  signal: AbortSignal,
  profileBudget?: ProfileBudget,
): Promise<AggregatorResult> {
  const internal = deps.config.poisonAlert.internal;
  if (!internal.model) {
    deps.store.patchJob(job.id, {
      internal_escalation_state: "skipped",
      internal_escalation_reason: "POISON_ALERT_INTERNAL_MODEL is not configured",
    });
    deps.store.log(job.id, "Internal poison-alert pass skipped: no model configured", "warn");
    return firstPass;
  }

  // The lab model runs as its own stage so the UI can say "Sniffing" instead of "Aggregating".
  deps.store.setJobState(job.id, "sniffing");
  const started = Date.now();
  deps.store.patchJob(job.id, {
    internal_escalation_state: "running",
    internal_escalation_model: internal.model,
    internal_escalation_provider: internal.model.includes("/") ? internal.model.split("/")[0] : null,
  });
  deps.store.log(job.id, `Internal poison-alert pass model=${internal.model}`);

  const files = assignFindingIds(firstPass.findings)
    .map((finding) => finding.file)
    .filter((file): file is string => Boolean(file));
  const hunks = relevantDiffHunks(diff, files, deps.config.routing.maxContextChars);
  const retries = Math.max(0, internal.retries);
  let lastError = "unknown error";
  // Hoisted so the catch can account usage from a run that executed but threw.
  let result: Awaited<ReturnType<OpenCodePort["run"]>> | undefined;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    throwIfStale(deps.store, job.id, signal);
    result = undefined;
    try {
      result = await deps.opencode.run({
        cwd,
        model: internal.model,
        prompt: buildInternalEscalationPrompt({
          signals: JSON.parse(job.routing_signals || "null") ?? scanRoutingSignals({ diff }),
          firstPass,
          hunks,
          reason: job.routing_reason || "poison-alert",
        }),
        timeoutMs: internal.timeoutSeconds * 1000,
        extraArgs: deps.config.opencode.extraArgs,
        bin: deps.config.opencode.bin,
        title: `maomao-poison-alert-${job.id}`,
        signal,
      });
      const usage = usagePersistence(result.usage);
      const over = usageOverBudget({
        cost: usage.cost,
        tokens: usage.total_tokens,
        maxCostUsd: internal.maxCostUsd,
        maxTokens: internal.maxTokens,
      });
      deps.store.patchJob(job.id, {
        internal_escalation_raw: truncate(result.text || result.stdout, 200_000),
        internal_escalation_prompt_tokens: usage.prompt_tokens,
        internal_escalation_completion_tokens: usage.completion_tokens,
        internal_escalation_cost: usage.cost,
        internal_escalation_total_tokens: usage.total_tokens,
        internal_escalation_usage_complete: usage.usage_complete,
        internal_escalation_usage_warning: over ?? usage.usage_warning,
        internal_escalation_duration_ms: Date.now() - started,
        internal_escalation_first_output_ms: result.firstOutputMs ?? null,
        internal_escalation_model: internal.model,
        internal_escalation_provider: internal.model.includes("/") ? internal.model.split("/")[0] : null,
      });
      // Count the spend whether the pass clears the alert or breaks on its own cap.
      profileBudget?.record(usage.cost, usage.total_tokens);
      if (over) {
        deps.store.log(job.id, over, "warn");
        lastError = over;
        break;
      }
      const parsed = parseInternalEscalationResult(result.text || result.stdout, (dropped) => {
        deps.store.log(job.id, `Internal escalation dropped ${dropped} placeholder finding(s); raw output preserved`, "warn");
      });
      const merged = mergeInternalEscalation(firstPass, parsed);
      deps.store.patchJob(job.id, {
        internal_escalation_state: "done",
        internal_escalation_normalized: JSON.stringify(parsed, null, 2),
        internal_escalation_alert_cleared: parsed.alert_cleared ? 1 : 0,
        internal_escalation_reason: parsed.alert_cleared ? "internal pass cleared the alert" : "internal pass confirmed risk",
        aggregator_normalized: JSON.stringify(merged, null, 2),
      });
      deps.store.log(
        job.id,
        `Internal poison-alert pass done: alert_cleared=${parsed.alert_cleared} findings=${merged.findings.length}`,
      );
      return merged;
    } catch (error) {
      lastError = formatError(error);
      // The attempt executed and may have spent on the profile budget even
      // though its output was unusable.
      if (result) profileBudget?.record(result.usage.cost, result.usage.totalTokens);
      const timedOut = timeoutDiagnostics(error);
      const partialRaw = timedOut.stdout || timedOut.stderr;
      if (partialRaw) {
        // Append beneath a full raw from an earlier attempt instead of
        // clobbering it — the schema failure that caused the retry stays
        // visible next to the hang's partial output.
        const previous = deps.store.getJob(job.id)?.internal_escalation_raw;
        const marked = `\n\n[attempt ${attempt} timed out — ${timedOut.firstOutput}]\n${partialRaw}`;
        deps.store.patchJob(job.id, {
          internal_escalation_raw: previous
            ? truncate(previous + marked, 200_000)
            : truncate(partialRaw, 200_000),
        });
      }
      deps.store.log(
        job.id,
        `Internal poison-alert attempt ${attempt} failed: ${lastError}${timedOut.tail ? ` (${timedOut.firstOutput}${timedOut.tail})` : ""}`,
        "warn",
      );
      if (attempt <= retries) await sleep(500 * attempt, signal);
    }
  }

  deps.store.patchJob(job.id, {
    internal_escalation_state: "failed",
    internal_escalation_reason: lastError,
    internal_escalation_duration_ms: Date.now() - started,
  });
  if (internal.fallback === "fail") throw new Error(`internal poison-alert pass failed: ${lastError}`);
  deps.store.log(job.id, `Keeping first-pass findings after internal escalation failure: ${lastError}`, "warn");
  return firstPass;
}

interface ReviewPublication {
  /** Whether the completed run is clean after reconciliation, filtering, suppression, and severity policy. */
  clean: boolean;
  /** The event this run would publish, even when an existing review makes reposting unnecessary. */
  event: ForgeVerdict;
  /** Cap-path verdict when the per-PR review-round cap has been reached (issue #261). */
  capPath?: ReviewCapPath;
  posted?: { id: string; url: string; postedFingerprints: string[]; bodyPublishedFingerprints?: string[] };
}

async function publishReview(
  deps: PipelineDeps,
  forge: ForgePort,
  job: JobRow,
  aggregated: AggregatorResult,
  reviewerCount: number,
  snapshot: ReconciliationSnapshot,
  diff: string,
  repoDir: string,
  signal: AbortSignal,
  carriedPrior?: JobRow,
): Promise<ReviewPublication> {
  if (deps.store.isStale(job.id)) return { clean: false, event: "COMMENT" };
  const target = forgeTargetOf(job);

  const existing: ForgeSummary[] = await forge.listSummaries(target);
  const already = findExistingReview(existing, job.head_sha);

  let publishable = findingsForPublish(aggregated.findings, snapshot);
  // Path-boundary gate (issue #176): a reviewer injected into reading host
  // files can smuggle them into finding fields. Anything referencing a path
  // outside the checkout is withheld from the forge and logged, never posted.
  const outside = publishable.map((finding) => ({ finding, violations: findingPathViolations(finding, repoDir) }));
  let withheldCount = 0;
  const withheldRefs = new Set<string>();
  publishable = outside.flatMap(({ finding, violations }) => {
    if (violations.length === 0) return [finding];
    withheldCount += 1;
    for (const violation of violations) withheldRefs.add(violation.ref);
    return [];
  });
  const overridden = omitOverriddenFindings(publishable, snapshot.humanOverrides?.overrides ?? []);
  publishable = overridden.kept;
  // severityRank is inverted (blocker=0), so "at or above" the minimum means rank <= threshold.
  const profileDefinition = profileDefinitionForJob(deps.store, job);
  if (profileDefinition) {
    const threshold = severityRank(profileDefinition.minPublishableSeverity);
    publishable = publishable.filter(
      (finding) => severityRank((finding.severity ?? "info") as Severity) <= threshold,
    );
  }
  const dismissedCount = snapshot.items.filter((item) => item.status === "dismissed").length;
  const findingsCount = publishable.length;
  // A review only counts as clean when the aggregator said so AND nothing survived filtering.
  const clean = findingsCount === 0 && aggregated.verdict === "clean";

  // Only the orchestrator selects the GitHub event; specialists never do.
  const runs = deps.store.listReviewerRuns(job.id);
  const allReviewersDone = job.review_mode === "carried" || (runs.length > 0 && runs.every((run) => run.state === "done" && !run.validation_error));
  const aggregatorFallback = (deps.store.getJob(job.id)?.aggregator_fallback ?? 0) === 1;
  const carriedVerdict = carriedPrior?.review_event;
  const carriedStillOpen = snapshot.items.length === 0 || snapshot.items.some((item) => item.status !== "resolved" && item.status !== "dismissed");
  const carriedEventAllowed =
    carriedVerdict === "COMMENT" ||
    (carriedVerdict === "APPROVE" && deps.config.reviewAllowApprove) ||
    (carriedVerdict === "REQUEST_CHANGES" && deps.config.reviewAllowRequestChanges);
  const roundState = deps.store.reviewRoundState(job, reviewRoundCapFor(job, deps.config.reviewRoundCap));
  // Verify-mode jobs never create specialist runs, so `allReviewersDone` is
  // false for them; the verifier + snapshot are the whole result. Cap
  // trustworthiness follows that completed verify (or carry-forward) pass.
  const capReviewersDone =
    job.review_mode === "verify" || job.review_mode === "carried" || allReviewersDone;
  const capTrustworthy = capReviewersDone && !aggregatorFallback && !withheldCount && !deps.store.isStale(job.id);
  const capFindings = remainingFindingsForCap({
    publishable: publishable.map((finding) => ({
      severity: finding.severity,
      summary: finding.summary,
      file: finding.file,
      line: finding.line,
      fingerprint: finding.fingerprint,
    })),
    snapshotItems: snapshot.items,
  });
  const capPath = roundState.capReached
    ? resolveReviewCapPath({ findings: capFindings, trustworthy: capTrustworthy })
    : undefined;
  if (capPath) {
    deps.store.markReviewCapReached(job, roundState.resetAt);
    deps.store.log(
      job.id,
      `Review-round cap (${roundState.cap}) reached after ${roundState.roundCount} completed round(s); applying ${capPath} regardless of GITHUB_REVIEW_ALLOW_APPROVE / GITHUB_REVIEW_ALLOW_REQUEST_CHANGES`,
    );
  }
  const decision = capPath
    ? resolveReviewEvent({
        allowApprove: deps.config.reviewAllowApprove,
        allowRequestChanges: deps.config.reviewAllowRequestChanges,
        minSeverity: deps.config.reviewRequestChangesMinSeverity,
        approveMaxSeverity: deps.config.reviewApproveMaxSeverity,
        clean,
        findings: publishable,
        allReviewersDone,
        aggregatorFallback,
        withheldCount,
        stale: deps.store.isStale(job.id),
        reviewCap: {
          reached: true,
          path: capPath,
          reason: reviewCapReason(capPath, roundState.cap, roundState.roundCount),
        },
      })
    : job.review_mode === "carried" && carriedStillOpen && carriedEventAllowed && (carriedVerdict === "APPROVE" || carriedVerdict === "COMMENT" || carriedVerdict === "REQUEST_CHANGES")
    ? {
        event: carriedVerdict as ForgeVerdict,
        reason: `carried forward from tree-equivalent review job ${carriedPrior?.id} at ${carriedPrior?.head_sha.slice(0, 8)}`,
      }
    : resolveReviewEvent({
        allowApprove: deps.config.reviewAllowApprove,
        allowRequestChanges: deps.config.reviewAllowRequestChanges,
        minSeverity: deps.config.reviewRequestChangesMinSeverity,
        approveMaxSeverity: deps.config.reviewApproveMaxSeverity,
        clean,
        findings: publishable,
        allReviewersDone,
        aggregatorFallback,
        withheldCount,
        stale: deps.store.isStale(job.id),
      });

  const alreadyCap = already
    ? existing.some((summary) => summary.id === already.id && summary.body.includes(REVIEW_CAP_MARKER))
    : false;
  const capEscalates = Boolean(capPath && already && (!alreadyCap || already.verdict !== decision.event));
  const escalatesExisting =
    capEscalates ||
    (already && decision.event === "REQUEST_CHANGES" && already.verdict != null && already.verdict !== "REQUEST_CHANGES");
  if (already && !escalatesExisting) {
    deps.store.log(job.id, `Review already exists for ${job.head_sha}; skipping publish`);
    const deliveredEvent =
      already.verdict === "APPROVE" || already.verdict === "COMMENT" || already.verdict === "REQUEST_CHANGES"
        ? already.verdict
        : "COMMENT";
    deps.store.patchJob(job.id, {
      review_event: deliveredEvent,
      review_event_reason: capPath
        ? `existing maomao cap-path ${deliveredEvent} review found by marker`
        : "existing maomao review found by marker",
    });
    return { clean, event: deliveredEvent, capPath, posted: { ...already, postedFingerprints: [] } };
  }
  if (already && escalatesExisting) {
    deps.store.log(
      job.id,
      capPath
        ? `Posting a cap-path ${decision.event} review for ${job.head_sha}; the existing review was ${already.verdict}`
        : `Posting a new REQUEST_CHANGES review for ${job.head_sha}; the existing review was ${already.verdict}`,
    );
  }

  for (const { finding, violations } of outside) {
    if (violations.length === 0) continue;
    deps.store.log(
      job.id,
      `Withholding finding ${finding.fingerprint} (${finding.file ?? "no file"}): references ${violations
        .map((violation) => violation.ref)
        .join(", ")} outside the checkout — not publishing`,
      "warn",
    );
  }
  for (const entry of overridden.suppressed) {
    deps.store.dismissFinding({
      repoFullName: job.repo_full_name,
      prNumber: job.pr_number,
      scope: scopeOf(job),
      fingerprint: entry.finding.fingerprint,
      actor: entry.override.author,
      command: entry.override.signal,
      reviewedSha: job.head_sha,
      summary: entry.finding.summary,
      path: entry.finding.file,
      line: entry.finding.line,
      category: entry.finding.category,
      severity: entry.finding.severity,
      body: entry.finding.body,
    });
    deps.store.log(
      job.id,
      `Omitting ${entry.finding.category ?? "finding"} ${entry.finding.fingerprint} (${entry.finding.file ?? "?"}:${entry.finding.line ?? "?"}): ${entry.override.signal} by ${entry.override.author}`,
    );
  }
  if (dismissedCount > 0) {
    deps.store.log(job.id, `Omitting ${dismissedCount} dismissed finding(s) from this review`);
  }

  // Withheld findings still post: the suppression notice must reach the PR.
  // Cap-path verdicts always post — APPROVE/REQUEST_CHANGES is the terminal signal.
  if (clean && withheldCount === 0 && !deps.config.postEmptyReview && job.review_mode !== "carried" && !capPath) {
    const reason = `${decision.reason}; not posting because POST_EMPTY_REVIEW is false`;
    deps.store.log(job.id, `Clean review with no findings; POST_EMPTY_REVIEW is false, not posting`);
    deps.store.patchJob(job.id, { review_event: "COMMENT", review_event_reason: reason });
    return { clean, event: decision.event, capPath };
  }

  deps.store.log(job.id, `Review event: ${decision.event} (${decision.reason})`);

  // Approvals are deliberately body-only: advisory findings belong in the
  // summary review, not as noisy inline threads that can block merge queues.
  // Comment/request-changes reviews keep inline placement because those
  // findings need direct action on the diff.
  const approvalBodyOnly = decision.event === "APPROVE";
  const selected = approvalBodyOnly
    ? { comments: [], demoted: publishable.map((finding) => ({ finding, reason: "approval_body_only" })) }
    : selectInlineComments(publishable, {
        limit: deps.config.maxInlineComments,
        headSha: job.head_sha,
        diff,
      });
  const { comments, demoted } = selected;
  if (!approvalBodyOnly) {
    for (const entry of demoted) {
      deps.store.log(
        job.id,
        `Finding not shown inline: ${entry.finding.file}:${entry.finding.line} is not in the diff (${entry.reason}); listing it in the review body`,
        "warn",
      );
    }
  }
  // The summary rides into the review body too — a tainted one is withheld
  // whole rather than partially scrubbed (secrets would not be path-shaped).
  const summaryRefs = outsidePathReferences(aggregated.summary, repoDir);
  let summary = aggregated.summary;
  if (summaryRefs.length > 0) {
    deps.store.log(
      job.id,
      `Withholding review summary: references ${summaryRefs.join(", ")} outside the checkout`,
      "warn",
    );
    summary = "(summary withheld — it referenced files outside the checkout; see the Maomao job log)";
  }
  const approvalBodyLimit = Math.max(DEMOTED_BODY_LIMIT, deps.config.maxInlineComments);
  const body = buildReviewBody({
    headSha: job.head_sha,
    summary,
    findingsCount,
    reviewerCount,
    // Cap section already lists remaining findings; skip the demoted duplicate.
    demoted: capPath ? [] : demoted,
    ...(capPath
      ? {
          capSection: buildCapReviewSection({
            path: capPath,
            roundCount: roundState.roundCount,
            cap: roundState.cap,
            findings: capFindings,
            limit: approvalBodyLimit,
          }),
        }
      : {}),
    demotedLimit: approvalBodyOnly ? approvalBodyLimit : undefined,
    withheldCount,
    withheldRefs: [...withheldRefs],
  });
  // Re-check staleness after the decision: an APPROVE must never land on a superseded SHA.
  throwIfStale(deps.store, job.id, signal);
  let posted: Awaited<ReturnType<ForgePort["publishReview"]>>;
  try {
    posted = await forge.publishReview({
      target,
      commitId: job.head_sha,
      body,
      comments,
      verdict: decision.event satisfies ForgeVerdict,
    });
  } catch (error) {
    logForgeWrite(deps.store, {
      op: "review",
      outcome: "failed",
      provider: job.provider,
      repo: job.repo_full_name,
      pr: job.pr_number,
      jobId: job.id,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  // The forge silently degrades a review to body-only when inline locations
  // are rejected; surface that loss instead of letting it look like the
  // findings were never selected. A missing postedComments field means the
  // port predates the field and posted everything.
  const inlineDemoted = comments.length > 0 && (posted.postedComments ?? comments).length === 0;
  if (inlineDemoted) {
    deps.store.log(
      job.id,
      `Forge rejected all ${comments.length} inline comment location(s); review posted body-only`,
      "warn",
    );
  }
  logForgeWrite(deps.store, {
    op: "review",
    outcome: inlineDemoted ? "demoted" : "posted",
    provider: job.provider,
    repo: job.repo_full_name,
    pr: job.pr_number,
    jobId: job.id,
    id: posted.id,
    url: posted.url || null,
  });
  // Record the event only after the forge accepted the review, so a recorded event
  // always corresponds to a delivered one.
  deps.store.patchJob(job.id, {
    review_event: decision.event,
    review_event_reason: decision.reason,
  });
  // Fingerprints of what the forge actually accepted, not what we intended:
  // publishReview degrades to a body-only review when inline locations are rejected.
  const postedFingerprints = inlineCommentFingerprints(posted.postedComments ?? comments);
  const bodyPublishedFingerprints: string[] = [];
  if (approvalBodyOnly) {
    // Body-listed approval findings are the intended replacement publication,
    // so a moved prior thread may close even though there is no new inline thread.
    // Persist only the entries actually rendered within the body cap; without
    // an inline thread, SQLite is the next run's evidence that they remain open.
    for (const entry of demoted.slice(0, approvalBodyLimit)) {
      const fingerprint = entry.finding.fingerprint ?? fingerprintFinding(entry.finding);
      bodyPublishedFingerprints.push(fingerprint);
      if (!postedFingerprints.includes(fingerprint)) postedFingerprints.push(fingerprint);
      const context = findingDiffContext(diff, entry.finding.file, entry.finding.line);
      deps.store.upsertFinding({
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        scope: scopeOf(job),
        fingerprint,
        status: "open",
        reviewedSha: job.head_sha,
        currentSha: job.head_sha,
        originalPath: entry.finding.file ?? null,
        originalLine: entry.finding.line ?? null,
        currentPath: entry.finding.file ?? null,
        currentLine: entry.finding.line ?? null,
        category: entry.finding.category ?? null,
        summary: entry.finding.summary,
        body: entry.finding.body ?? null,
        severity: entry.finding.severity ?? null,
        confidence: entry.finding.confidence ?? null,
        reconciliationReason: "published in approval body",
        publicationSurface: "approval_body",
        diffHunk: context.diffHunk,
        diffNote: context.diffNote,
        lastJobId: job.id,
      });
    }
  }
  for (const warning of posted.warnings ?? []) {
    deps.store.log(job.id, warning, "warn");
  }

  // A reset-rounds command can land after we resolved the cap path but before
  // this POST returned. The cap_reached_at fence already refuses to re-arm the
  // cycle; withdraw a blocking cap review so the PR is not left REQUEST_CHANGES
  // after the human reset, and drop capPath so maomao/review-cap is not-reached.
  let publishedCapPath = capPath;
  if (capPath) {
    const afterPost = deps.store.reviewRoundState(job, reviewRoundCapFor(job, deps.config.reviewRoundCap));
    if (!afterPost.capReached) {
      deps.store.log(
        job.id,
        "Human reset the review-round cap while this review was publishing; withdrawing the cap verdict",
        "warn",
      );
      publishedCapPath = undefined;
      if (isBlockingCapReview({ verdict: decision.event, body }) && forge.dismissReview) {
        try {
          await forge.dismissReview(target, posted.id, "Review-round cap was reset by an operator.");
        } catch (error) {
          deps.store.log(
            job.id,
            `Could not dismiss cap-path review ${posted.id} after reset: ${error instanceof Error ? error.message : String(error)}`,
            "warn",
          );
        }
      }
    }
  }

  return { clean, event: decision.event, capPath: publishedCapPath, posted: { ...posted, postedFingerprints, bodyPublishedFingerprints } };
}

async function publishReviewCapCheck(
  publisher: ReviewCheckPublisher,
  job: JobRow,
  round: ReviewRoundState,
  capPath: ReviewCapPath | undefined,
  terminal?: "failed" | "cancelled" | "stale",
): Promise<void> {
  if (job.job_type !== "pr_review" || job.pr_number <= 0) return;
  const displayedCount = displayedReviewRoundCount({ round, headSha: job.head_sha, terminal });
  const input = reviewCapCheckInput({
    round: { ...round, roundCount: displayedCount },
    path: capPath,
    terminal,
  });
  if (!input) return;
  await publisher.publish(job, input);
}

async function dispatchExternalEscalation(
  deps: PipelineDeps,
  job: JobRow,
  aggregated: AggregatorResult | undefined,
): Promise<void> {
  const config = deps.config.poisonAlert;
  const latest = deps.store.getJob(job.id) ?? job;
  // External pages must never fire for a job that was cancelled or superseded
  // while the pipeline was between checkpoints (completed jobs still dispatch);
  // the target loop below re-checks per iteration.
  if (latest.state === "stale" || latest.state === "cancelled") {
    deps.store.log(latest.id, `External dispatch skipped: job is ${latest.state}`, "warn");
    return;
  }
  const findings = aggregated?.findings ?? parseStoredFindings(latest.aggregator_normalized);
  const withIds = assignFindingIds(findings);
  const alertCleared = latest.internal_escalation_alert_cleared === 1;
  const internalFailed = latest.internal_escalation_state === "failed";
  const internalRan = latest.internal_escalation_state === "done" || internalFailed;
  const meets = findingsMeetThreshold(withIds, config.external.minSeverity);
  const want = shouldRunExternal({
    policy: config.policy,
    enabled: config.external.enabled,
    profile: latest.routing_profile ?? "",
    manualRequested: Boolean(latest.manual_escalate_requested),
    internalRan,
    internalFailed,
    alertCleared: alertCleared || !meets,
  });

  if (!want) {
    if (!latest.external_dispatch_status || latest.external_dispatch_status === "not_requested") {
      const reason = alertCleared
        ? "internal pass cleared the alert"
        : latest.routing_profile !== "poison-alert"
          ? "profile is not poison-alert"
          : "external dispatch not requested by policy";
      const patch: Partial<JobRow> = {
        external_dispatch_status: "not_requested",
        external_dispatch_reason: reason,
      };
      if (latest.routing_profile === "poison-alert" || latest.manual_escalate_requested) {
        patch.poison_alert_policy = config.policy;
      }
      deps.store.patchJob(job.id, patch);
    }
    return;
  }

  if (!latest.github_review_id && !latest.github_review_url) {
    deps.store.patchJob(job.id, {
      external_dispatch_status: "dispatch_failed",
      external_dispatch_reason: "Maomao review was not published; external dispatch skipped",
      poison_alert_policy: config.policy,
    });
    deps.store.log(job.id, "External poison-alert dispatch skipped because the Maomao review was not published", "warn");
    return;
  }

  const scope = scopeOf(latest);
  const provider = scope.provider;
  const instance = scope.instance;
  const id = latest.escalation_id || escalationId({
    provider,
    instance,
    repoFullName: latest.repo_full_name,
    prNumber: latest.pr_number,
    headSha: latest.head_sha,
    policy: config.policy,
  });
  deps.store.patchJob(job.id, {
    external_dispatch_status: "dispatching",
    external_dispatch_targets: JSON.stringify(config.external.targets),
    escalation_id: id,
    poison_alert_policy: config.policy,
  });

  const findingsList = withIds.map((finding) => finding.id).join(", ") || "(none)";
  // Same out-of-checkout gate as the review body (issue #176): the escalation
  // reason is model text and would otherwise publish host-path references.
  const riskReason = latest.routing_reason || aggregated?.summary || "";
  const riskRepoDir = latest.workspace_path ? join(latest.workspace_path, "repo") : undefined;
  const riskRefs = outsidePathReferences(riskReason, riskRepoDir);
  if (riskRefs.length > 0) {
    deps.store.log(
      latest.id,
      `Withholding escalation reason: references ${riskRefs.join(", ")} outside the checkout`,
      "warn",
    );
  }
  const riskSummary =
    (riskRefs.length === 0 ? sanitizePublicReason(riskReason, 300) : "") || "poison-alert";
  const errors: string[] = [];
  let anySuccess = false;

  for (const target of config.external.targets) {
    // The loop is not a checkpoint: a merge or cancellation landing between
    // targets must stop the remaining pages, not just the first one.
    if (deps.store.isStale(latest.id)) {
      deps.store.log(latest.id, `External dispatch aborted: job became ${deps.store.getJob(latest.id)?.state ?? "stale"} mid-dispatch`, "warn");
      return;
    }
    const key = targetKey(target);
    const claimed = deps.store.claimDispatch({
      escalationId: id,
      jobId: latest.id,
      provider,
      instance,
      repoFullName: latest.repo_full_name,
      prNumber: latest.pr_number,
      headSha: latest.head_sha,
      policy: config.policy,
      targetKey: key,
      targetType: target.type,
    });
    if (!claimed.created && claimed.row.status === "dispatched") {
      anySuccess = true;
      continue;
    }
    try {
      if (target.type === "webhook") {
        const env = deps.env ?? process.env;
        const url = env[target.urlSecretRef]?.trim();
        const secret = env[target.signingSecretRef]?.trim();
        if (!url || !secret) throw new Error(`missing ${target.urlSecretRef} or ${target.signingSecretRef}`);
        const payload = JSON.stringify({
          event: "maomao.poison_alert",
          escalation_id: id,
          provider,
          instance,
          repository: latest.repo_full_name,
          pull_request: latest.pr_number,
          head_sha: latest.head_sha,
          job_id: latest.id,
          review_id: latest.github_review_id,
          review_url: latest.github_review_url,
          profile: latest.routing_profile,
          reason: riskSummary,
          policy: config.policy,
          finding_ids: withIds.map((finding) => finding.id),
          risk_summary: riskSummary,
          status: "dispatched",
        });
        const delivered = await deliverSignedWebhook({
          url,
          secret,
          body: payload,
          fetchImpl: deps.fetchImpl,
        });
        if (!delivered.ok) throw new Error(delivered.error || `webhook status ${delivered.status}`);
        deps.store.updateDispatch(claimed.row.id, "dispatched", `webhook ${delivered.status}`);
        anySuccess = true;
      } else {
        const recipient = resolveMention(target.recipient, latest.repo_owner);
        const command = target.type === "command" ? target.command : undefined;
        const marker = escalationMarker({
          id,
          provider,
          instance,
          repo: latest.repo_full_name,
          pr: latest.pr_number,
          sha: latest.head_sha,
          job: latest.id,
          targetKey: key,
          status: "dispatched",
        });
        if (deps.github.listIssueComments) {
          const comments = await deps.github.listIssueComments(
            latest.installation_id,
            latest.repo_owner,
            latest.repo_name,
            latest.pr_number,
          );
          const already = comments.find((comment) => {
            const parsed = parseEscalationMarker(comment.body);
            return parsed?.id === id && parsed.sha === latest.head_sha && parsed.target === key;
          });
          if (already) {
            deps.store.updateDispatch(claimed.row.id, "dispatched", `comment ${already.id}`);
            anySuccess = true;
            continue;
          }
        }
        if (!deps.github.createIssueComment) {
          throw new Error("GitHub issue comments are not available on this client");
        }
        const lines = [
          marker,
          command ? `${recipient} ${command}` : recipient,
          "",
          `Maomao published a poison-alert review for \`${latest.repo_full_name}#${latest.pr_number}\` at \`${latest.head_sha}\`.`,
          latest.github_review_url ? `Review: ${latest.github_review_url}` : "",
          `Finding IDs: ${findingsList}`,
          `Risk: ${riskSummary}`,
          "",
          "This is a fire-and-forget notification. Maomao does not track downstream review completion.",
        ].filter((line) => line !== "");
        const posted = await deps.github.createIssueComment({
          installationId: latest.installation_id,
          owner: latest.repo_owner,
          repo: latest.repo_name,
          pullNumber: latest.pr_number,
          body: lines.join("\n"),
        });
        deps.store.updateDispatch(claimed.row.id, "dispatched", posted.url || posted.id);
        logForgeWrite(deps.store, {
          op: "escalation_comment",
          outcome: "posted",
          provider: latest.provider,
          repo: latest.repo_full_name,
          pr: latest.pr_number,
          jobId: latest.id,
          id: posted.id,
          url: posted.url || null,
        });
        anySuccess = true;
      }
    } catch (error) {
      const message = formatError(error);
      errors.push(`${target.type}: ${message}`);
      deps.store.updateDispatch(claimed.row.id, "dispatch_failed", message);
      // Webhook targets are signed POSTs, not forge messages — only the
      // mention/comment paths belong on the forge-write stream.
      if (target.type !== "webhook") {
        logForgeWrite(deps.store, {
          op: "escalation_comment",
          outcome: "failed",
          provider: latest.provider,
          repo: latest.repo_full_name,
          pr: latest.pr_number,
          jobId: latest.id,
          error: message,
        });
      }
    }
  }

  const jobStatus = errors.length === 0 ? "dispatched" : "dispatch_failed";
  deps.store.patchJob(job.id, {
    external_dispatch_status: jobStatus,
    external_dispatch_reason:
      errors.length === 0
        ? "immediate dispatch completed"
        : anySuccess
          ? `partial dispatch: ${errors.join("; ")}`
          : errors.join("; ") || "dispatch failed",
    external_dispatch_error: errors.length ? errors.join("; ") : null,
  });
  deps.store.log(
    job.id,
    anySuccess
      ? `External poison-alert dispatch ${errors.length ? "partially " : ""}completed`
      : `External poison-alert dispatch failed: ${errors.join("; ")}`,
    errors.length ? "warn" : "info",
  );
}

function jobHasPendingDispatch(store: JobStore, job: JobRow): boolean {
  if (job.external_dispatch_status !== "dispatched") return true;
  return store.listDispatches(job.id).some((row) => row.status !== "dispatched");
}

function parseStoredFindings(raw: string | null): AggregatorResult["findings"] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as AggregatorResult;
    return Array.isArray(parsed.findings) ? parsed.findings : [];
  } catch {
    return [];
  }
}

function formatError(error: unknown): string {
  // ZodError.message is an unbounded multi-line JSON dump; formatSchemaError
  // keeps validation_error/failure_reason to bounded field paths.
  return formatSchemaError(error);
}

/** Diagnostics for a timed-out opencode run: what it printed before the kill
 * and when it first spoke. `firstOutputMs === undefined` means the process
 * never wrote to stdout (stderr-only output still leaves it undefined) — the
 * strongest hint the hang predates the model (spawn, env, credentials)
 * rather than a stalled generation. */
function timeoutDiagnostics(error: unknown): {
  tail: string;
  firstOutput: string;
  stdout: string;
  stderr: string;
  firstOutputMs?: number;
} {
  if (!(error instanceof OpenCodeTimeoutError)) return { tail: "", firstOutput: "", stdout: "", stderr: "" };
  const source = (error.stderr || error.stdout).trim();
  return {
    // firstOutput's "no output ever produced" already covers the empty case.
    tail: source ? ` — last output: ${truncate(source.slice(-500), 500)}` : "",
    firstOutput:
      error.firstOutputMs != null
        ? `first output ${error.firstOutputMs}ms after start`
        : "no output ever produced",
    stdout: error.stdout,
    stderr: error.stderr,
    firstOutputMs: error.firstOutputMs,
  };
}

/** Output to persist for a failed run: the resolved result's when the run
 * executed, else the partial output a timeout rejection carries. Undefined
 * when there is nothing to keep (e.g. a timeout that captured no output). */
function failureOutput(
  result: OpenCodeRunResult | undefined,
  error: unknown,
): { stdout: string; stderr: string; firstOutputMs?: number } | undefined {
  if (result) return result;
  if (error instanceof OpenCodeTimeoutError && (error.stdout || error.stderr)) {
    return { stdout: error.stdout, stderr: error.stderr, firstOutputMs: error.firstOutputMs };
  }
  return undefined;
}

async function loadHumanOverrides(
  deps: PipelineDeps,
  forge: ForgePort,
  job: JobRow,
  threads: ForgeDiscussion[],
): Promise<HumanOverrideContext> {
  try {
    return await collectHumanOverrides({
      forge,
      config: deps.config,
      job,
      threads,
    });
  } catch (error) {
    deps.store.log(job.id, `Could not load PR comments for overrides: ${formatError(error)}`, "warn");
    return emptyOverrideContext();
  }
}

function persistFingerprintOverrides(
  deps: PipelineDeps,
  job: JobRow,
  context: HumanOverrideContext,
): void {
  if (context.overrides.length === 0) return;
  const stored = deps.store.listFindings(job.repo_full_name, job.pr_number, scopeOf(job));
  const byFingerprint = new Map(stored.map((row) => [row.fingerprint, row]));
  for (const override of context.overrides) {
    if (!override.fingerprint) continue;
    const row = byFingerprint.get(override.fingerprint);
    if (
      isProtectedFinding({
        category: row?.category ?? undefined,
        summary: row?.summary || override.quote,
        body: row?.body ?? undefined,
      })
    ) {
      continue;
    }
    deps.store.dismissFinding({
      repoFullName: job.repo_full_name,
      prNumber: job.pr_number,
      scope: scopeOf(job),
      fingerprint: override.fingerprint,
      actor: override.author,
      command: override.signal,
      reviewedSha: job.head_sha,
      summary: row?.summary || override.quote || override.fingerprint,
      path: override.path ?? row?.current_path,
      line: override.line ?? row?.current_line,
      category: row?.category,
      severity: row?.severity,
      body: row?.body,
      githubThreadId: row?.github_thread_id,
      githubCommentId: row?.github_comment_id,
    });
  }
}
