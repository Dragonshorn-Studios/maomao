import type { Severity } from "../schema.js";
import { severityRank } from "../schema.js";
import type { ForgeVerdict } from "../forge/types.js";

/** Historical name for the persisted verdict vocabulary; forge-neutral since #18. */
export type ReviewEvent = ForgeVerdict;

export interface ReviewEventInput {
  allowApprove: boolean;
  allowRequestChanges: boolean;
  minSeverity: Severity;
  /**
   * Highest severity that still permits APPROVE (e.g. "low" approves reviews whose
   * worst findings are low/info). Undefined keeps the strict rule: APPROVE only
   * when the review is clean.
   */
  approveMaxSeverity?: Severity | null;
  /** True when the aggregated review produced no publishable findings and verdict "clean". */
  clean: boolean;
  findings: Array<{ severity?: string | null }>;
  allReviewersDone: boolean;
  aggregatorFallback: boolean;
  /**
   * Findings withheld by the out-of-checkout path gate (issue #176). Withheld
   * findings are excluded from `findings`, so without this gate an injected
   * reviewer could wrap real findings in host-path references and convert a
   * REQUEST_CHANGES into a vacuous approve-ceiling pass. Comment-only.
   */
  withheldCount?: number;
  stale: boolean;
  /**
   * Issue #261: once the per-PR review-round cap is reached, cap-path verdicts
   * bypass GITHUB_REVIEW_ALLOW_APPROVE / GITHUB_REVIEW_ALLOW_REQUEST_CHANGES.
   * Earlier rounds keep those flags. Stale jobs still stay comment-only.
   */
  reviewCap?: { reached: boolean; path?: "approve" | "request_changes"; reason?: string };
}

export interface ReviewEventDecision {
  event: ReviewEvent;
  reason: string;
}

/**
 * The only place a GitHub review event is chosen. Specialists and the aggregator never
 * select the event; verdicts degrade to COMMENT unless every safety gate passes.
 */
export function resolveReviewEvent(input: ReviewEventInput): ReviewEventDecision {
  if (input.stale) {
    return { event: "COMMENT", reason: "job is stale; comment-only" };
  }
  if (input.reviewCap?.reached && input.reviewCap.path) {
    return {
      event: input.reviewCap.path === "approve" ? "APPROVE" : "REQUEST_CHANGES",
      reason: input.reviewCap.reason ?? "review-round cap reached",
    };
  }
  if (!input.allReviewersDone) {
    return { event: "COMMENT", reason: "one or more reviewers did not finish cleanly; comment-only" };
  }
  if (input.aggregatorFallback) {
    return { event: "COMMENT", reason: "aggregator used the deterministic fallback; comment-only" };
  }
  if (input.withheldCount) {
    return { event: "COMMENT", reason: `${input.withheldCount} finding(s) withheld for out-of-checkout path references; comment-only` };
  }
  // severityRank is inverted: blocker=0 is the most severe, so "at or above the
  // threshold" means rank <= threshold rank (same convention as findingsMeetThreshold).
  const threshold = severityRank(input.minSeverity);
  const blockerCount = input.findings.filter(
    (finding) => severityRank((finding.severity ?? "info") as Severity) <= threshold,
  ).length;
  if (blockerCount > 0) {
    if (input.allowRequestChanges) {
      return {
        event: "REQUEST_CHANGES",
        reason: `${blockerCount} finding(s) at or above ${input.minSeverity} severity`,
      };
    }
    return { event: "COMMENT", reason: `request-changes disabled; ${blockerCount} finding(s) at or above ${input.minSeverity}` };
  }
  // "At or below" the approve ceiling means rank >= its rank (rank is inverted).
  const approveCeiling = input.approveMaxSeverity ?? null;
  const belowApproveCeiling =
    approveCeiling != null &&
    input.findings.every(
      (finding) => severityRank((finding.severity ?? "info") as Severity) >= severityRank(approveCeiling),
    );
  if (input.clean || belowApproveCeiling) {
    if (input.allowApprove) {
      return {
        event: "APPROVE",
        reason: input.clean
          ? "clean review, all reviewers finished"
          : `no findings above ${approveCeiling} severity`,
      };
    }
    return { event: "COMMENT", reason: "approve disabled; comment-only" };
  }
  return {
    event: "COMMENT",
    reason:
      approveCeiling != null
        ? `findings above the approve ceiling (${approveCeiling}); below request-changes threshold`
        : "findings below the request-changes threshold",
  };
}
