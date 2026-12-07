import { describe, expect, it } from "vitest";
import { jobFixture } from "../ui-workbench/fixtures.js";
import { jobMetricsFromRuns } from "./metrics.js";
import { renderMemberCard, renderQueueCard } from "./pages.js";
import {
  aggregateStackBadge,
  jobBadge,
  jobStateLabel,
  stackCardBadge,
  stackMemberDisplayBadge,
} from "./copy.js";

const delivered = {
  github_review_id: "rev-1",
  published_at: "2026-01-05T09:14:00.000Z",
} as const;

describe("jobBadge verdict mapping", () => {
  it("maps a delivered COMMENT to COMMENTED", () => {
    expect(jobBadge({ state: "completed", review_event: "COMMENT", ...delivered })).toMatchObject({
      stateClass: "commented",
      text: "Commented",
    });
  });

  it("maps a delivered APPROVE to APPROVED", () => {
    expect(jobBadge({ state: "completed", review_event: "APPROVE", github_review_id: "7" })).toMatchObject({
      stateClass: "approved",
      text: "Approved",
    });
  });

  it("maps a delivered REQUEST_CHANGES to REQUESTED CHANGES", () => {
    expect(jobBadge({ state: "completed", review_event: "REQUEST_CHANGES", github_review_id: "8" })).toMatchObject({
      stateClass: "changes-requested",
      text: "Requested changes",
    });
  });

  it("treats published_at without github_review_id as a delivered review", () => {
    expect(
      jobBadge({ state: "completed", review_event: "APPROVE", github_review_id: null, published_at: "2026-01-01T00:00:00Z" }),
    ).toMatchObject({ stateClass: "approved" });
  });

  it("keeps COMPLETED when the review was never posted", () => {
    expect(jobBadge({ state: "completed", review_event: "COMMENT" })).toMatchObject({
      stateClass: "completed",
      text: "Completed",
    });
  });

  it("keeps COMPLETED when there is no review_event", () => {
    expect(jobBadge({ state: "completed", github_review_id: "9" })).toMatchObject({
      stateClass: "completed",
      text: "Completed",
    });
  });

  it("never replaces failed, cancelled, or stale with a verdict", () => {
    for (const state of ["failed", "cancelled", "stale"] as const) {
      expect(
        jobBadge({ state, review_event: "APPROVE", github_review_id: "1" }),
      ).toEqual({ ...jobStateLabel(state), stateClass: state });
    }
  });

  it("leaves in-progress states on the job-state class", () => {
    expect(jobBadge({ state: "reviewing" })).toEqual({ ...jobStateLabel("reviewing"), stateClass: "reviewing" });
  });
});

describe("aggregateStackBadge", () => {
  const approve = { state: "completed", review_event: "APPROVE" as const, github_review_id: "a" };
  const comment = { state: "completed", review_event: "COMMENT" as const, github_review_id: "c" };
  const changes = { state: "completed", review_event: "REQUEST_CHANGES" as const, github_review_id: "r" };

  it("lets REQUEST_CHANGES beat COMMENTED beat APPROVED", () => {
    expect(aggregateStackBadge([approve, comment]).stateClass).toBe("commented");
    expect(aggregateStackBadge([approve, comment, changes]).stateClass).toBe("changes-requested");
    expect(aggregateStackBadge([approve, approve]).stateClass).toBe("approved");
  });

  it("shows FAILED when any member failed, even if others have verdicts", () => {
    expect(aggregateStackBadge([approve, { state: "failed", review_event: "APPROVE", github_review_id: "x" }])).toMatchObject({
      stateClass: "failed",
      text: "Failed",
    });
    expect(aggregateStackBadge([approve], ["failed"]).stateClass).toBe("failed");
  });

  it("shows CANCELLED when a member was cancelled, unless one failed", () => {
    expect(aggregateStackBadge([approve, { state: "cancelled" }]).stateClass).toBe("cancelled");
    expect(aggregateStackBadge([approve], ["skipped"]).stateClass).toBe("cancelled");
    expect(aggregateStackBadge([{ state: "cancelled" }], ["failed"]).stateClass).toBe("failed");
  });

  it("keeps a neutral COMPLETED when no member delivered a verdict", () => {
    expect(aggregateStackBadge([{ state: "completed", review_event: "COMMENT" }])).toMatchObject({
      stateClass: "completed",
      text: "Completed",
    });
    expect(aggregateStackBadge([]).stateClass).toBe("completed");
  });

  it("only aggregates a completed stack_review parent", () => {
    const parent = { state: "completed", job_type: "stack_review" };
    expect(stackCardBadge(parent, [changes]).stateClass).toBe("changes-requested");
    expect(stackCardBadge({ state: "reviewing", job_type: "stack_review" }, [changes]).stateClass).toBe("reviewing");
    expect(stackCardBadge({ ...changes, job_type: "pr_review" }, []).stateClass).toBe("changes-requested");
  });
});

describe("stackMemberDisplayBadge", () => {
  it("colors a done member with the delivered verdict", () => {
    expect(
      stackMemberDisplayBadge("done", { state: "completed", review_event: "COMMENT", github_review_id: "1" }).stateClass,
    ).toBe("commented");
  });

  it("keeps reviewing and failed member states", () => {
    expect(stackMemberDisplayBadge("reviewing").stateClass).toBe("reviewing");
    expect(stackMemberDisplayBadge("failed").stateClass).toBe("failed");
  });
});

describe("queue badges in HTML", () => {
  it("renders verdict classes on a completed PR card and member row", () => {
    const commented = jobFixture({
      state: "completed",
      review_event: "COMMENT",
      github_review_id: "11",
    });
    const html = renderQueueCard(commented, jobMetricsFromRuns(commented, []));
    expect(html).toContain("state-commented");
    expect(html).toContain("Commented");
    expect(html).not.toContain("state-completed");

    const approved = jobFixture({
      id: 413,
      state: "completed",
      review_event: "APPROVE",
      github_review_id: "12",
    });
    expect(renderMemberCard(approved, 2)).toContain("state-approved");
  });

  it("aggregates the worst member verdict onto a completed stack card", () => {
    const stack = jobFixture({ id: 500, job_type: "stack_review", state: "completed", pr_number: 500 });
    const members = [
      { job: jobFixture({ id: 501, state: "completed", review_event: "APPROVE", github_review_id: "a" }), position: 1 },
      { job: jobFixture({ id: 502, state: "completed", review_event: "REQUEST_CHANGES", github_review_id: "b" }), position: 2 },
    ];
    const html = renderQueueCard(
      stack,
      jobMetricsFromRuns(stack, []),
      "apothecary",
      undefined,
      [
        { position: 1, prNumber: 501, memberJobId: 501, state: "done" },
        { position: 2, prNumber: 502, memberJobId: 502, state: "done" },
      ],
      members,
    );
    expect(html).toContain("state-changes-requested");
    expect(html).toContain("st-approved");
    expect(html).toContain("st-changes-requested");
  });
});
