import { describe, expect, it } from "vitest";
import { jobFixture } from "../ui-workbench/fixtures.js";
import { jobMetricsFromRuns } from "./metrics.js";
import { renderJob, renderMemberCard, renderQueueCard } from "./pages.js";
import {
  aggregateStackBadge,
  jobBadge,
  jobStateLabel,
  stackCardBadge,
  stackMemberDisplayBadge,
} from "./copy.js";

const delivered = {
  github_review_id: "rev-1",
} as const;

describe("jobBadge verdict mapping", () => {
  it("maps a delivered COMMENT to COMMENTED", () => {
    expect(jobBadge({ state: "completed", review_event: "COMMENT", ...delivered })).toMatchObject({
      stateClass: "commented",
      text: "Commented",
      mark: "●",
    });
  });

  it("maps a delivered APPROVE to APPROVED", () => {
    expect(jobBadge({ state: "completed", review_event: "APPROVE", github_review_id: "7" })).toMatchObject({
      stateClass: "approved",
      text: "Approved",
      mark: "✓",
    });
  });

  it("maps a delivered REQUEST_CHANGES to REQUESTED CHANGES", () => {
    expect(jobBadge({ state: "completed", review_event: "REQUEST_CHANGES", github_review_id: "8" })).toMatchObject({
      stateClass: "changes-requested",
      text: "Requested changes",
      mark: "✕",
    });
  });

  it("links a delivered verdict to the posted review URL", () => {
    expect(
      jobBadge({
        state: "completed",
        review_event: "APPROVE",
        github_review_id: "7",
        github_review_url: "https://github.com/acme/ledger/pull/1#pullrequestreview-7",
      }),
    ).toMatchObject({
      href: "https://github.com/acme/ledger/pull/1#pullrequestreview-7",
      mark: "✓",
    });
  });

  it("treats github_review_url without github_review_id as a delivered review", () => {
    expect(
      jobBadge({
        state: "completed",
        review_event: "APPROVE",
        github_review_id: null,
        github_review_url: "https://github.com/acme/ledger/pull/1#pullrequestreview-9",
      }),
    ).toMatchObject({ stateClass: "approved" });
  });

  it("keeps a neutral COMPLETED when the review was never posted", () => {
    expect(jobBadge({ state: "completed", review_event: "COMMENT" })).toMatchObject({
      stateClass: "completed-neutral",
      text: "Completed",
    });
  });

  it("keeps a neutral COMPLETED when there is no review_event", () => {
    expect(jobBadge({ state: "completed", github_review_id: "9" })).toMatchObject({
      stateClass: "completed-neutral",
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

  it("shows CANCELLED when a member job was cancelled, unless one failed", () => {
    expect(aggregateStackBadge([approve, { state: "cancelled" }]).stateClass).toBe("cancelled");
    expect(aggregateStackBadge([{ state: "cancelled" }], ["failed"]).stateClass).toBe("failed");
  });

  it("does not treat a skipped stack member as a cancelled job", () => {
    expect(aggregateStackBadge([approve], ["skipped"]).stateClass).toBe("approved");
  });

  it("keeps a neutral COMPLETED when no member delivered a verdict", () => {
    expect(aggregateStackBadge([{ state: "completed", review_event: "COMMENT" }])).toMatchObject({
      stateClass: "completed-neutral",
      text: "Completed",
    });
    expect(aggregateStackBadge([]).stateClass).toBe("completed-neutral");
  });

  it("only aggregates a completed stack_review parent", () => {
    const parent = { state: "completed", job_type: "stack_review" };
    expect(stackCardBadge(parent, [changes]).stateClass).toBe("changes-requested");
    expect(stackCardBadge({ state: "reviewing", job_type: "stack_review" }, [changes]).stateClass).toBe("reviewing");
    expect(stackCardBadge({ ...changes, job_type: "pr_review" }, []).stateClass).toBe("changes-requested");
  });

  it("links the stack badge to the worst member's posted review", () => {
    const approveUrl = "https://github.com/acme/ledger/pull/1#pullrequestreview-a";
    const changesUrl = "https://github.com/acme/ledger/pull/2#pullrequestreview-r";
    expect(
      aggregateStackBadge([
        { ...approve, github_review_url: approveUrl },
        { ...changes, github_review_url: changesUrl },
      ]),
    ).toMatchObject({
      stateClass: "changes-requested",
      href: changesUrl,
      hint: expect.stringContaining("open the posted review"),
    });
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
      github_review_url: "https://github.com/acme/ledger/pull/413#pullrequestreview-12",
    });
    const approvedHtml = renderMemberCard(approved, 2);
    expect(approvedHtml).toContain("state-approved");
    expect(approvedHtml).toContain("✓");
    expect(approvedHtml).toContain('href="https://github.com/acme/ledger/pull/413#pullrequestreview-12"');

    const changes = jobFixture({
      id: 414,
      state: "completed",
      review_event: "REQUEST_CHANGES",
      github_review_id: "13",
      github_review_url: "https://github.com/acme/ledger/pull/414#pullrequestreview-13",
    });
    const changesHtml = renderQueueCard(changes, jobMetricsFromRuns(changes, []));
    expect(changesHtml).toContain("state-changes-requested");
    expect(changesHtml).toContain("✕");
    expect(changesHtml).toContain('href="https://github.com/acme/ledger/pull/414#pullrequestreview-13"');
  });

  it("aggregates the worst member verdict onto a completed stack card", () => {
    const stack = jobFixture({ id: 500, job_type: "stack_review", state: "completed", pr_number: 500 });
    const members = [
      {
        job: jobFixture({
          id: 501,
          state: "completed",
          review_event: "APPROVE",
          github_review_id: "a",
          github_review_url: "https://github.com/acme/ledger/pull/501#pullrequestreview-a",
        }),
        position: 1,
      },
      {
        job: jobFixture({
          id: 502,
          state: "completed",
          review_event: "REQUEST_CHANGES",
          github_review_id: "b",
          github_review_url: "https://github.com/acme/ledger/pull/502#pullrequestreview-b",
        }),
        position: 2,
      },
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
    const head = html.slice(html.indexOf('class="specimen-head"'), html.indexOf("specimen-title"));
    expect(head).toContain('href="https://github.com/acme/ledger/pull/502#pullrequestreview-b"');
    expect(head).not.toContain('href="https://github.com/acme/ledger/pull/501#pullrequestreview-a"');
  });
});

describe("job-detail badges", () => {
  it("renders the delivered verdict on the job-detail state chip", () => {
    const job = jobFixture({
      state: "completed",
      review_event: "APPROVE",
      github_review_id: "99",
      github_review_url: "https://github.com/acme/ledger/pull/412#pullrequestreview-99",
    });
    const html = renderJob(job, [], []);
    expect(html).toMatch(/<dt>State<\/dt>\s*<dd>[\s\S]*?state-approved/);
    expect(html).toContain("Approved");
    expect(html).toContain("✓");
    const stateCell = html.slice(html.indexOf("<dt>State</dt>"), html.indexOf("<dt>Base SHA</dt>"));
    expect(stateCell).toContain('href="https://github.com/acme/ledger/pull/412#pullrequestreview-99"');
    expect(stateCell).toContain('target="_blank"');
  });

  it("aggregates member verdicts on the stack detail chip and rail", () => {
    const stack = jobFixture({ id: 500, job_type: "stack_review", state: "completed", pr_number: 500 });
    const html = renderJob(stack, [], [], {
      stackMembers: [
        {
          position: 1,
          pr_number: 501,
          base_ref: "main",
          head_ref: "a",
          base_sha: "aa",
          head_sha: "bb",
          member_job_id: 501,
          state: "done",
        },
        {
          position: 2,
          pr_number: 502,
          base_ref: "a",
          head_ref: "b",
          base_sha: "bb",
          head_sha: "cc",
          member_job_id: 502,
          state: "done",
        },
      ],
      memberJobs: [
        {
          job: jobFixture({
            id: 501,
            pr_number: 501,
            state: "completed",
            review_event: "APPROVE",
            github_review_id: "a",
            github_review_url: "https://github.com/acme/ledger/pull/501#pullrequestreview-a",
          }),
          position: 1,
        },
        {
          job: jobFixture({
            id: 502,
            pr_number: 502,
            state: "completed",
            review_event: "COMMENT",
            github_review_id: "b",
            github_review_url: "https://github.com/acme/ledger/pull/502#pullrequestreview-b",
          }),
          position: 2,
        },
      ],
    });
    expect(html).toMatch(/<dt>State<\/dt>\s*<dd>[\s\S]*?state-commented/);
    expect(html).toContain("state-approved");
    expect(html).toContain("stack-member");
    expect(html).toContain('href="https://github.com/acme/ledger/pull/501#pullrequestreview-a"');
    expect(html).toContain('href="https://github.com/acme/ledger/pull/502#pullrequestreview-b"');
    expect(html).toContain('target="_blank"');
  });
});
