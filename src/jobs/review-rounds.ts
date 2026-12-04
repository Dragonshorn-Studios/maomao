import type { Severity } from "../schema.js";
import { severityRank } from "../schema.js";

/** Hidden marker in cap-path review bodies so comment parsers agree with `maomao/review-cap`. */
export const REVIEW_CAP_MARKER = "<!-- maomao-review-cap-reached -->";

/** Stable native check name; safe to add as a required branch-protection check. */
export const REVIEW_CAP_CHECK_NAME = "maomao/review-cap";

export const DEFAULT_REVIEW_ROUND_CAP = 3;

export type ReviewCapPath = "approve" | "request_changes";

export interface PublishedReviewRound {
  id: number;
  headSha: string;
  state: string;
  githubReviewId: string | null;
  finishedAt: string | null;
}

export interface ReviewRoundState {
  /** Distinct published head SHAs in the current cycle, excluding the active job. */
  shas: string[];
  roundCount: number;
  cap: number;
  /** False when the operator set the cap to 0 (unbounded). */
  capEnabled: boolean;
  /** True once this cycle has already used `cap` published rounds (or was persisted). */
  capReached: boolean;
  /** Cycle boundary observed when this state was computed; used to fence cap writes. */
  resetAt: string | null;
  /** Most recently published head in this cycle (may be excluded from `shas` on a rerun). */
  latestSha: string | null;
}

function isCountablePublishedRound(
  round: PublishedReviewRound,
  opts: { excludeJobId?: number; since?: string | null },
): boolean {
  if (opts.excludeJobId != null && round.id === opts.excludeJobId) return false;
  if (!round.githubReviewId) return false;
  if (round.state !== "completed" && round.state !== "stale") return false;
  // Inclusive: a round that finished in the same millisecond as reset_at is
  // still the old cycle. A later publish in that same ms is under-counted
  // rather than inflating the new cycle toward the cap.
  if (opts.since && (round.finishedAt ?? "") <= opts.since) return false;
  return Boolean(round.headSha);
}

/**
 * One round is one completed, published `pr_review` of a distinct head SHA.
 * Same-SHA reruns, failed/stale-without-publish, cancelled, and unpublished
 * jobs do not increment the counter.
 */
export function countDistinctPublishedShas(
  rounds: PublishedReviewRound[],
  opts: { excludeJobId?: number; excludeHeadSha?: string; since?: string | null } = {},
): { shas: string[]; count: number } {
  const seen = new Set<string>();
  for (const round of rounds) {
    if (!isCountablePublishedRound(round, opts)) continue;
    if (opts.excludeHeadSha && round.headSha === opts.excludeHeadSha) continue;
    seen.add(round.headSha);
  }
  const shas = [...seen];
  return { shas, count: shas.length };
}

/**
 * Head SHA of the most recently finished published round. A rerun of that
 * latest SHA is not a new round; force-pushing an older already-reviewed SHA
 * is, and must not evade the cap.
 */
export function latestPublishedHeadSha(
  rounds: PublishedReviewRound[],
  opts: { excludeJobId?: number; since?: string | null } = {},
): string | undefined {
  let latest: PublishedReviewRound | undefined;
  for (const round of rounds) {
    if (!isCountablePublishedRound(round, opts)) continue;
    if (!latest) {
      latest = round;
      continue;
    }
    const finished = round.finishedAt ?? "";
    const latestFinished = latest.finishedAt ?? "";
    if (finished > latestFinished || (finished === latestFinished && round.id > latest.id)) {
      latest = round;
    }
  }
  return latest?.headSha;
}

/** True for Maomao's own standing cap-path REQUEST_CHANGES review. */
export function isBlockingCapReview(review: {
  dismissed?: boolean;
  verdict?: string | null;
  body?: string | null;
}): boolean {
  if (review.dismissed) return false;
  if (review.verdict !== "REQUEST_CHANGES") return false;
  return (review.body ?? "").includes(REVIEW_CAP_MARKER);
}

/**
 * Round count shown on `maomao/review-cap`. A failed/cancelled job is not a
 * completed round. A new successful SHA that is not yet in `round.shas` is
 * counted as the in-progress round.
 */
export function displayedReviewRoundCount(input: {
  round: ReviewRoundState;
  headSha: string;
  terminal?: "failed" | "cancelled" | "stale";
}): number {
  if (input.round.shas.includes(input.headSha)) return input.round.roundCount;
  // A rerun of the latest published head excludes that SHA from `shas` so it
  // does not take the cap path. The completed round still exists in the cycle.
  if (input.round.latestSha === input.headSha && !input.round.capReached) {
    return input.round.roundCount + 1;
  }
  if (input.terminal) return input.round.roundCount;
  if (input.round.capReached) return input.round.roundCount;
  return input.round.roundCount + 1;
}

/** Cap is GitHub-only until other forges have a reset-rounds command. */
export function reviewRoundCapFor(job: { provider: string }, cap: number): number {
  return job.provider === "github" ? cap : 0;
}

export function reviewRoundStateFromCount(input: {
  shas: string[];
  cap: number;
  persistedReached: boolean;
  resetAt?: string | null;
  latestSha?: string | null;
}): ReviewRoundState {
  const cap = Math.max(0, input.cap);
  const capEnabled = cap > 0;
  return {
    shas: input.shas,
    roundCount: input.shas.length,
    cap,
    capEnabled,
    capReached: capEnabled && (input.persistedReached || input.shas.length >= cap),
    resetAt: input.resetAt ?? null,
    latestSha: input.latestSha ?? null,
  };
}

/** Same ceiling as `GITHUB_REVIEW_APPROVE_MAX_SEVERITY=low` (low and info). */
export function onlyLowOrInfoFindings(findings: Array<{ severity?: string | null }>): boolean {
  return findings.every(
    (finding) => severityRank((finding.severity ?? "info") as Severity) >= severityRank("low"),
  );
}

/**
 * Cap-path choice. `trustworthy` is false when the run was degraded (reviewer
 * failure, aggregator fallback, withheld path-boundary findings) — we cannot
 * certify that only low/info remain, so a human must decide.
 */
export function resolveReviewCapPath(input: {
  findings: Array<{ severity?: string | null }>;
  trustworthy: boolean;
}): ReviewCapPath {
  if (!input.trustworthy) return "request_changes";
  return onlyLowOrInfoFindings(input.findings) ? "approve" : "request_changes";
}

export function reviewCapReason(path: ReviewCapPath, cap: number, roundCount: number): string {
  if (path === "approve") {
    return `review-round cap (${cap}) reached after ${roundCount} completed round(s); remaining findings are low/info`;
  }
  return `review-round cap (${cap}) reached after ${roundCount} completed round(s); higher-severity findings remain; a human must decide`;
}

export interface CapFindingLine {
  severity?: string | null;
  summary: string;
  file?: string | null;
  line?: number | null;
}

function findingLocation(finding: CapFindingLine): string {
  const file = (finding.file ?? "").trim();
  if (!file) return "";
  return finding.line ? ` — \`${file}:${finding.line}\`` : ` — \`${file}\``;
}

function findingLine(finding: CapFindingLine): string {
  const severity = (finding.severity ?? "info").trim() || "info";
  const summary = finding.summary.trim() || "(no summary)";
  return `- **${severity}**: ${summary}${findingLocation(finding)}`;
}

/**
 * Review-body section for a cap verdict. Lists summary/severity/path only —
 * never finding bodies or evidence, which can carry secret-shaped values.
 */
export function buildCapReviewSection(input: {
  path: ReviewCapPath;
  roundCount: number;
  cap: number;
  findings: CapFindingLine[];
  limit?: number;
}): string {
  const limit = input.limit ?? 20;
  const shown = input.findings.slice(0, limit);
  const extra = input.findings.length - shown.length;
  const lines = shown.map(findingLine);
  if (extra > 0) lines.push(`- … and ${extra} more`);
  const list = lines.length > 0 ? lines.join("\n") : "- (none)";
  if (input.path === "approve") {
    return [
      REVIEW_CAP_MARKER,
      `The review-round cap (${input.cap}) was reached after ${input.roundCount} completed round(s).`,
      "Remaining low/info findings should be turned into follow-up tickets rather than blocking this PR. Maomao does not open those tickets itself.",
      "",
      "Remaining low/info findings:",
      "",
      list,
      "",
    ].join("\n");
  }
  return [
    REVIEW_CAP_MARKER,
    `The review-round cap (${input.cap}) was reached after ${input.roundCount} completed round(s).`,
    "A **human must decide**. Agents must not start another fix round.",
    "",
    "Remaining findings:",
    "",
    list,
    "",
  ].join("\n");
}

/**
 * Remaining findings for a cap-path verdict: newly publishable items plus
 * still-open snapshot items (still_valid / moved / uncertain). Verify-mode
 * jobs produce an empty aggregator list, so the snapshot is the only source
 * of leftover severity.
 */
export function remainingFindingsForCap(input: {
  publishable: Array<CapFindingLine & { fingerprint?: string }>;
  snapshotItems: Array<{
    fingerprint: string;
    status: string;
    severity?: string | null;
    summary: string;
    currentPath?: string | null;
    originalPath?: string | null;
    currentLine?: number | null;
    originalLine?: number | null;
  }>;
}): CapFindingLine[] {
  const seen = new Set<string>();
  const remaining: CapFindingLine[] = [];
  const add = (finding: CapFindingLine, fingerprint?: string) => {
    const key = fingerprint || `${finding.summary}\0${finding.file ?? ""}\0${finding.line ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    remaining.push({
      severity: finding.severity,
      summary: finding.summary,
      file: finding.file,
      line: finding.line,
    });
  };
  for (const finding of input.publishable) add(finding, finding.fingerprint);
  for (const item of input.snapshotItems) {
    if (item.status === "resolved" || item.status === "dismissed") continue;
    add(
      {
        severity: item.severity,
        summary: item.summary,
        file: item.currentPath ?? item.originalPath,
        line: item.currentLine ?? item.originalLine,
      },
      item.fingerprint,
    );
  }
  return remaining;
}
