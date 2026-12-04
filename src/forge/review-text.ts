/**
 * Forge-neutral publication helpers: review-body construction, inline-comment
 * selection against the diff, and the degrade-to-summary publish fallback.
 * Pure functions over neutral types — no provider API shapes.
 */
import { diffCommentAnchor } from "../findings/context.js";
import { findingMarker, fingerprintFinding, parseFindingMarker } from "../findings/identity.js";
import { reviewMarker } from "../prompts.js";
import type { ForgeInlineComment, ForgePublishResult, ForgeSummary } from "./types.js";
import { buildCapReviewSection, type CapFindingLine, type ReviewCapPath } from "../jobs/review-rounds.js";

/**
 * Post a review with inline comments, degrading instead of dying: if the forge
 * rejects the batch, retry once as a body-only review; if that retry also
 * fails, surface the original error (it explains why we degraded).
 * `forgeLabel` names the forge in the reader-visible degradation note.
 */
export async function createReviewWithFallback(input: {
  comments: ForgeInlineComment[];
  body: string;
  forgeLabel?: string;
  post: (comments: ForgeInlineComment[], body: string) => Promise<{ id: number | string; url?: string }>;
}): Promise<ForgePublishResult> {
  try {
    const review = await input.post(input.comments, input.body);
    return { id: String(review.id), url: review.url ?? "", postedComments: input.comments };
  } catch (error) {
    if (input.comments.length === 0) throw error;
    // Inline comments must land on diff lines; fall back to a body-only review.
    try {
      const label = input.forgeLabel ?? "the forge";
      const review = await input.post(
        [],
        `${input.body}\n\n_Inline comments were omitted because ${label} rejected one or more diff locations._`,
      );
      return { id: String(review.id), url: review.url ?? "", postedComments: [] };
    } catch {
      throw error;
    }
  }
}

export function findExistingReview(
  summaries: ForgeSummary[],
  headSha: string,
): (ForgePublishResult & { verdict?: ForgeSummary["verdict"] }) | undefined {
  const marker = reviewMarker(headSha);
  const matches = summaries.filter((summary) => summary.body.includes(marker));
  if (matches.length === 0) return undefined;
  // Review/note ids are monotonic for both GitHub reviews and GitLab notes.
  // When an escalation legitimately posts a newer review for the same SHA,
  // later reruns must compare against that newest review rather than the
  // original comment-only one.
  const match = matches.reduce((latest, summary) => {
    const id = Number(summary.id);
    const latestId = Number(latest.id);
    if (Number.isFinite(id) && Number.isFinite(latestId)) return id > latestId ? summary : latest;
    return summary;
  });
  return { id: match.id, url: match.htmlUrl ?? "", ...(match.verdict ? { verdict: match.verdict } : {}) };
}

export interface InlineCommentFinding {
  file?: string;
  line?: number;
  summary: string;
  body?: string;
  severity: string;
  category?: string;
  confidence?: number;
  fingerprint?: string;
}

/** A finding whose reported location cannot anchor in the diff, demoted to the review body. */
export interface DemotedFinding {
  finding: InlineCommentFinding;
  reason: string;
}

export const DEMOTED_BODY_LIMIT = 10;

export function buildReviewBody(input: {
  headSha: string;
  summary: string;
  findingsCount: number;
  reviewerCount: number;
  demoted?: DemotedFinding[];
  /** Maximum body-listed findings; defaults to the legacy demoted-inline cap. */
  demotedLimit?: number;
  /** Count of findings withheld by the out-of-checkout path gate (issue #176). */
  withheldCount?: number;
  /** The offending path refs — published so a legitimately suppressed finding is investigable. Paths name files; they cannot carry file contents. */
  withheldRefs?: string[];
  /** Issue #261: terminal review-round cap preamble and remaining-finding list. */
  cap?: {
    path: ReviewCapPath;
    roundCount: number;
    cap: number;
    findings: CapFindingLine[];
    limit?: number;
  };
}): string {
  const marker = reviewMarker(input.headSha);
  const header = [
    marker,
    `Maomao reviewed commit \`${input.headSha}\` with ${input.reviewerCount} specialist run(s).`,
    "",
  ].join("\n");
  let body = `${header}${input.summary.trim()}\n`;
  if (input.cap) {
    body += `\n${buildCapReviewSection(input.cap)}`;
  }
  const demoted = input.demoted ?? [];
  if (demoted.length > 0) {
    const shown = demoted.slice(0, input.demotedLimit ?? DEMOTED_BODY_LIMIT);
    const lines = shown.map((entry) => {
      const fingerprint = entry.finding.fingerprint ?? fingerprintFinding(entry.finding);
      const location = entry.finding.file && entry.finding.line ? ` — \`${entry.finding.file}:${entry.finding.line}\`` : "";
      return `- **${entry.finding.severity}**: ${entry.finding.summary}${location}\n  ${findingMarker(fingerprint, input.headSha)}`;
    });
    if (demoted.length > shown.length) lines.push(`- … and ${demoted.length - shown.length} more`);
    body += `\n#### Findings not shown inline\n\nThese findings are listed here instead of as inline comments:\n\n${lines.join("\n")}\n`;
  }
  if (input.withheldCount) {
    const refs = input.withheldRefs ?? [];
    const shown = refs.slice(0, 5).map((ref) => `\`${ref}\``);
    const more = refs.length > shown.length ? `, +${refs.length - shown.length} more` : "";
    const refList = shown.length > 0 ? `: ${shown.join(", ")}${more}` : "";
    body += `\n> [!WARNING]\n> ${input.withheldCount} finding(s) were withheld because they reference paths outside the checked-out repository${refList}. See the Maomao job log.\n`;
  }
  return body;
}

function inlineComment(
  finding: InlineCommentFinding,
  headSha: string,
  side: "LEFT" | "RIGHT",
): ForgeInlineComment {
  const fingerprint = finding.fingerprint ?? fingerprintFinding(finding);
  return {
    path: finding.file ?? "",
    line: finding.line ?? 1,
    side,
    body: `${findingMarker(fingerprint, headSha)}\n**${finding.severity}**: ${finding.summary}${finding.body ? `\n\n${finding.body}` : ""}`,
  };
}

/**
 * Split publishable findings into inline comments the forge will accept and
 * findings whose reported location is not in the diff (demoted to the review
 * body by the caller). Without a diff to validate against, every located
 * finding is treated as anchorable on the RIGHT side.
 */
export function selectInlineComments(
  findings: InlineCommentFinding[],
  opts: { limit: number; headSha: string; diff?: string },
): { comments: ForgeInlineComment[]; demoted: DemotedFinding[] } {
  const comments: ForgeInlineComment[] = [];
  const demoted: DemotedFinding[] = [];
  for (const finding of findings) {
    if (!finding.file || !finding.line) continue;
    const anchor = opts.diff
      ? diffCommentAnchor(opts.diff, finding.file, finding.line)
      : ({ ok: true, side: "RIGHT" } as const);
    if (!anchor.ok) {
      demoted.push({ finding, reason: anchor.reason });
      continue;
    }
    // The cap applies only to the inline set: findings beyond it stay
    // summary-only, while unanchorable ones always reach the body and never
    // consume cap slots.
    if (comments.length >= opts.limit) continue;
    comments.push(inlineComment(finding, opts.headSha, anchor.side));
  }
  return { comments, demoted };
}

export function toInlineComments(
  findings: InlineCommentFinding[],
  limit: number,
  headSha: string,
): ForgeInlineComment[] {
  return selectInlineComments(findings, { limit, headSha }).comments;
}

export function inlineCommentFingerprints(comments: ForgeInlineComment[]): string[] {
  const ids: string[] = [];
  for (const comment of comments) {
    const marker = parseFindingMarker(comment.body);
    if (marker?.id) ids.push(marker.id);
  }
  return ids;
}
