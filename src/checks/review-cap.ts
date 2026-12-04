import { createHash } from "node:crypto";
import type { ReviewCheckInput } from "./review-check.js";
import {
  REVIEW_CAP_CHECK_NAME,
  type ReviewCapPath,
  type ReviewRoundState,
} from "../jobs/review-rounds.js";

export { REVIEW_CAP_CHECK_NAME } from "../jobs/review-rounds.js";

export const REVIEW_CAP_CHECK_LABEL = "Maomao review cap";
export const REVIEW_CAP_EXTERNAL_PREFIX = "maomao-review-cap";

export function reviewCapExternalId(input: {
  provider: string;
  providerInstance: string;
  repoFullName: string;
  prNumber: number;
  headSha: string;
}): string {
  const digest = createHash("sha256")
    .update(
      [
        input.provider,
        input.providerInstance,
        input.repoFullName,
        String(input.prNumber),
        input.headSha,
        REVIEW_CAP_CHECK_NAME,
      ].join("\0"),
    )
    .digest("hex")
    .slice(0, 32);
  return `${REVIEW_CAP_EXTERNAL_PREFIX}-${digest}`;
}

/**
 * Native-check payload for `maomao/review-cap`.
 *
 * Before the cap, and on the approve-at-cap path, this is `success` so a
 * required-check setup is not blocked on early rounds. The check is omitted
 * entirely when the operator disables the cap (`GITHUB_REVIEW_ROUND_CAP=0`).
 */
export function reviewCapCheckInput(input: {
  round: ReviewRoundState;
  path?: ReviewCapPath;
  reset?: boolean;
  terminal?: "failed" | "cancelled" | "stale";
}): ReviewCheckInput | undefined {
  if (!input.round.capEnabled) return undefined;
  if (input.reset) {
    return {
      status: "completed",
      conclusion: "success",
      title: "Review-round cap reset",
      summary:
        "A human reset the review-round cap. Counting starts over on the next published review. This check is not failing.",
    };
  }
  if (input.terminal === "cancelled" || input.terminal === "stale") {
    return {
      status: "completed",
      conclusion: "cancelled",
      title: "Review-round cap check cancelled",
      summary: "The review job was cancelled or superseded before a cap verdict. This check is not a cap failure.",
    };
  }
  if (input.terminal === "failed") {
    if (input.round.capReached) {
      return {
        status: "completed",
        conclusion: "failure",
        title: "Review-round cap reached; a human must decide",
        summary: `The review job failed after the cap (${input.round.cap}) was already reached. Agents must stop and hand off to a human. Reset with @maomao reset-rounds or /maomao reset-rounds.`,
      };
    }
    return {
      status: "completed",
      conclusion: "success",
      title: "Review-round cap not reached",
      summary: `The review job failed before the cap. Completed ${input.round.roundCount} of ${input.round.cap} review round(s) in this cycle. This check is not failing.`,
    };
  }
  if (!input.round.capReached || !input.path) {
    return {
      status: "completed",
      conclusion: "success",
      title: "Review-round cap not reached",
      summary: `Completed ${input.round.roundCount} of ${input.round.cap} review round(s) in this cycle. This check stays non-failing until the cap is reached with unresolved medium/high/blocker findings.`,
    };
  }
  if (input.path === "request_changes") {
    return {
      status: "completed",
      conclusion: "failure",
      title: "Review-round cap reached; a human must decide",
      summary: `Maomao finished ${input.round.roundCount} review round(s) (cap ${input.round.cap}). Remaining findings include medium or higher severity. Agents must stop and hand off to a human. Reset with @maomao reset-rounds or /maomao reset-rounds.`,
    };
  }
  return {
    status: "completed",
    conclusion: "success",
    title: "Review-round cap reached; remaining findings are low/info",
    summary: `Maomao finished ${input.round.roundCount} review round(s) (cap ${input.round.cap}). Remaining findings are low/info and should become follow-up tickets. This check is not failing.`,
  };
}
