import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { JobStore } from "./store.js";
import { mentionsResetRoundsCommand } from "../routing/escalation.js";
import {
  buildCapReviewSection,
  countDistinctPublishedShas,
  displayedReviewRoundCount,
  isBlockingCapReview,
  latestPublishedHeadSha,
  onlyLowOrInfoFindings,
  remainingFindingsForCap,
  REVIEW_CAP_MARKER,
  resolveReviewCapPath,
  reviewRoundCapFor,
  reviewRoundStateFromCount,
  type PublishedReviewRound,
} from "./review-rounds.js";

function round(overrides: Partial<PublishedReviewRound> & { id: number; headSha: string }): PublishedReviewRound {
  return {
    state: "completed",
    githubReviewId: `rev-${overrides.id}`,
    finishedAt: `2026-01-01T00:00:0${overrides.id}Z`,
    ...overrides,
  };
}

function enqueuePublished(store: JobStore, headSha: string, opts: { prNumber?: number; reviewId?: string | null; state?: "completed" | "failed" | "cancelled" | "stale" } = {}) {
  const created = store.enqueue({
    repoFullName: "acme/widgets",
    repoOwner: "acme",
    repoName: "widgets",
    installationId: 1,
    prNumber: opts.prNumber ?? 12,
    prTitle: "Change",
    prBody: "",
    prHtmlUrl: "",
    prAuthor: "dev",
    baseSha: "base",
    headSha,
    baseRef: "main",
    headRef: "feat",
    reviewers: [],
  });
  if (opts.reviewId !== null) {
    store.patchJob(created.job.id, { github_review_id: opts.reviewId ?? `rev-${headSha}`, github_review_url: "https://r" });
  }
  store.setJobState(created.job.id, opts.state ?? "completed");
  return created.job;
}

describe("countDistinctPublishedShas", () => {
  it("increments on a new SHA and not on a same-SHA rerun", () => {
    const rounds = [
      round({ id: 1, headSha: "aaa" }),
      round({ id: 2, headSha: "bbb" }),
      round({ id: 3, headSha: "bbb" }),
    ];
    expect(countDistinctPublishedShas(rounds).count).toBe(2);
    expect(countDistinctPublishedShas(rounds, { excludeJobId: 3 }).shas).toEqual(["aaa", "bbb"]);
    expect(countDistinctPublishedShas(rounds, { excludeHeadSha: "bbb" }).shas).toEqual(["aaa"]);
  });

  it("ignores failed, cancelled, and unpublished jobs", () => {
    const rounds = [
      round({ id: 1, headSha: "aaa" }),
      round({ id: 2, headSha: "bbb", state: "failed" }),
      round({ id: 3, headSha: "ccc", state: "cancelled" }),
      round({ id: 4, headSha: "ddd", githubReviewId: null }),
      round({ id: 5, headSha: "eee", state: "stale" }),
    ];
    expect(countDistinctPublishedShas(rounds).shas.sort()).toEqual(["aaa", "eee"]);
  });

  it("isolates per-list input (callers scope by PR)", () => {
    expect(countDistinctPublishedShas([round({ id: 1, headSha: "aaa" })]).count).toBe(1);
    expect(countDistinctPublishedShas([round({ id: 2, headSha: "zzz" })]).count).toBe(1);
  });

  it("does not count rounds finished before a human reset", () => {
    const rounds = [
      round({ id: 1, headSha: "aaa", finishedAt: "2026-01-01T00:00:00Z" }),
      round({ id: 2, headSha: "bbb", finishedAt: "2026-01-02T00:00:00Z" }),
      round({ id: 3, headSha: "ccc", finishedAt: "2026-01-03T00:00:00Z" }),
    ];
    expect(countDistinctPublishedShas(rounds, { since: "2026-01-02T12:00:00Z" }).shas).toEqual(["ccc"]);
  });

  it("identifies the latest published head so only that SHA is treated as a rerun", () => {
    const rounds = [
      round({ id: 1, headSha: "aaa", finishedAt: "2026-01-01T00:00:01Z" }),
      round({ id: 2, headSha: "bbb", finishedAt: "2026-01-01T00:00:02Z" }),
      round({ id: 3, headSha: "ccc", finishedAt: "2026-01-01T00:00:03Z" }),
    ];
    expect(latestPublishedHeadSha(rounds)).toBe("ccc");
    expect(latestPublishedHeadSha(rounds, { excludeJobId: 3 })).toBe("bbb");
  });

  it("applies the reset since filter and breaks finishedAt ties by job id", () => {
    const rounds = [
      round({ id: 1, headSha: "aaa", finishedAt: "2026-01-01T00:00:01Z" }),
      round({ id: 2, headSha: "bbb", finishedAt: "2026-01-01T00:00:02Z" }),
      round({ id: 3, headSha: "ccc", finishedAt: "2026-01-01T00:00:02Z" }),
    ];
    expect(latestPublishedHeadSha(rounds)).toBe("ccc");
    expect(latestPublishedHeadSha(rounds, { since: "2026-01-01T00:00:01Z" })).toBe("ccc");
    expect(latestPublishedHeadSha(rounds, { since: "2026-01-01T00:00:03Z" })).toBeUndefined();
    expect(countDistinctPublishedShas(rounds, { since: "2026-01-01T00:00:02Z" }).shas).toEqual([]);
    expect(latestPublishedHeadSha(rounds, { since: "2026-01-01T00:00:02Z" })).toBeUndefined();
  });
});

describe("isBlockingCapReview", () => {
  it("matches only standing cap-path REQUEST_CHANGES reviews", () => {
    expect(isBlockingCapReview({ verdict: "REQUEST_CHANGES", body: `${REVIEW_CAP_MARKER}\ncap` })).toBe(true);
    expect(isBlockingCapReview({ verdict: "APPROVE", body: `${REVIEW_CAP_MARKER}\ncap` })).toBe(false);
    expect(isBlockingCapReview({ verdict: "REQUEST_CHANGES", body: "no marker" })).toBe(false);
    expect(isBlockingCapReview({ dismissed: true, verdict: "REQUEST_CHANGES", body: REVIEW_CAP_MARKER })).toBe(false);
  });
});

describe("displayedReviewRoundCount", () => {
  it("does not count a failed job as a completed round", () => {
    const round = reviewRoundStateFromCount({ shas: [], cap: 3, persistedReached: false });
    expect(displayedReviewRoundCount({ round, headSha: "failed", terminal: "failed" })).toBe(0);
    expect(displayedReviewRoundCount({ round: { ...round, shas: ["a"], roundCount: 1 }, headSha: "next" })).toBe(2);
  });

  it("does not increment past the cap for a new SHA once capReached is set", () => {
    const round = reviewRoundStateFromCount({ shas: ["a", "b", "c"], cap: 3, persistedReached: true });
    expect(round.capReached).toBe(true);
    expect(displayedReviewRoundCount({ round, headSha: "d" })).toBe(3);
  });

  it("still counts a completed round when a rerun of that latest head fails", () => {
    const round = reviewRoundStateFromCount({
      shas: [],
      cap: 3,
      persistedReached: false,
      latestSha: "aaa",
    });
    expect(displayedReviewRoundCount({ round, headSha: "aaa", terminal: "failed" })).toBe(1);
  });
});

describe("reviewRoundStateFromCount", () => {
  it("reaches the cap after the configured number of distinct SHAs", () => {
    const pre = reviewRoundStateFromCount({ shas: ["a", "b"], cap: 3, persistedReached: false });
    expect(pre.capReached).toBe(false);
    const at = reviewRoundStateFromCount({ shas: ["a", "b", "c"], cap: 3, persistedReached: false });
    expect(at.capReached).toBe(true);
    const disabled = reviewRoundStateFromCount({ shas: ["a", "b", "c", "d"], cap: 0, persistedReached: true });
    expect(disabled.capEnabled).toBe(false);
    expect(disabled.capReached).toBe(false);
  });
});

describe("reviewRoundCapFor", () => {
  it("applies the cap on GitHub and disables it on other forges", () => {
    expect(reviewRoundCapFor({ provider: "github" }, 3)).toBe(3);
    expect(reviewRoundCapFor({ provider: "gitlab" }, 3)).toBe(0);
    expect(reviewRoundCapFor({ provider: "forgejo" }, 3)).toBe(0);
  });
});

describe("cap path selection", () => {
  it("approves when only low/info findings remain", () => {
    expect(onlyLowOrInfoFindings([{ severity: "low" }, { severity: "info" }])).toBe(true);
    expect(resolveReviewCapPath({ findings: [{ severity: "low" }], trustworthy: true })).toBe("approve");
    expect(resolveReviewCapPath({ findings: [], trustworthy: true })).toBe("approve");
  });

  it("requests changes when higher-severity findings remain or the run is untrustworthy", () => {
    expect(onlyLowOrInfoFindings([{ severity: "medium" }])).toBe(false);
    expect(resolveReviewCapPath({ findings: [{ severity: "high" }], trustworthy: true })).toBe("request_changes");
    expect(resolveReviewCapPath({ findings: [{ severity: "low" }], trustworthy: false })).toBe("request_changes");
  });

  it("treats empty remaining findings as approve-at-cap when trustworthy", () => {
    expect(resolveReviewCapPath({ findings: remainingFindingsForCap({ publishable: [], snapshotItems: [] }), trustworthy: true })).toBe(
      "approve",
    );
  });

  it("includes still-open snapshot findings that verify-mode does not republish", () => {
    const remaining = remainingFindingsForCap({
      publishable: [],
      snapshotItems: [
        { fingerprint: "open-high", status: "still_valid", severity: "high", summary: "still broken", currentPath: "a.ts", currentLine: 3 },
        { fingerprint: "gone", status: "resolved", severity: "high", summary: "fixed", currentPath: "b.ts", currentLine: 1 },
      ],
    });
    expect(remaining).toEqual([{ severity: "high", summary: "still broken", file: "a.ts", line: 3 }]);
    expect(resolveReviewCapPath({ findings: remaining, trustworthy: true })).toBe("request_changes");
  });

  it("lists remaining findings without bodies and includes the stable marker", () => {
    const approve = buildCapReviewSection({
      path: "approve",
      roundCount: 3,
      cap: 3,
      findings: [{ severity: "low", summary: "nit", file: "a.ts", line: 4 }],
    });
    expect(approve).toContain(REVIEW_CAP_MARKER);
    expect(approve).toContain("follow-up tickets");
    expect(approve).toContain("**low**: nit — `a.ts:4`");
    expect(approve).not.toContain("ghp_");

    const request = buildCapReviewSection({
      path: "request_changes",
      roundCount: 3,
      cap: 3,
      findings: [{ severity: "blocker", summary: "auth bypass", file: "auth.ts", line: 9 }],
    });
    expect(request).toContain(REVIEW_CAP_MARKER);
    expect(request).toContain("human must decide");
    expect(request).toContain("**blocker**: auth bypass");
  });
});

describe("mentionsResetRoundsCommand", () => {
  it("recognizes @mention and /maomao reset-rounds", () => {
    expect(mentionsResetRoundsCommand("@maomao reset-rounds", "maomao")).toBe(true);
    expect(mentionsResetRoundsCommand("/maomao reset-rounds please", "maomao")).toBe(true);
    expect(mentionsResetRoundsCommand("/maomao reset-rounds", "mergehenna")).toBe(true);
    expect(mentionsResetRoundsCommand("@maomao reset-rounds", "mergehenna")).toBe(false);
    expect(mentionsResetRoundsCommand("@mergehenna reset-rounds", ["mergehenna", "maomao"])).toBe(true);
    expect(mentionsResetRoundsCommand("@maomao review", "maomao")).toBe(false);
    expect(mentionsResetRoundsCommand("reset-rounds", "maomao")).toBe(false);
  });
});

describe("JobStore review-round cycle", () => {
  it("counts new SHAs, ignores reruns and incomplete jobs, and isolates PRs", () => {
    const store = new JobStore(openDb(":memory:"));
    const first = enqueuePublished(store, "sha1");
    enqueuePublished(store, "sha2");
    const rerunSlot = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha2",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    });
    expect(rerunSlot.created).toBe(false);

    const failed = enqueuePublished(store, "failedsha", { state: "failed", reviewId: null });
    expect(store.getJob(failed.id)?.state).toBe("failed");
    enqueuePublished(store, "unpublished", { reviewId: null });
    enqueuePublished(store, "other-pr", { prNumber: 99 });

    const current = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha3",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    const state = store.reviewRoundState(current, 3);
    expect(state.shas.sort()).toEqual(["sha1", "sha2"]);
    expect(state.capReached).toBe(false);
    expect(store.getJob(failed.id)?.github_review_id).toBeNull();
    expect(store.getJob(first.id)?.github_review_id).toBeTruthy();
  });

  it("does not reset on a later push; a human reset starts a new cycle", () => {
    const store = new JobStore(openDb(":memory:"));
    enqueuePublished(store, "sha1");
    enqueuePublished(store, "sha2");
    enqueuePublished(store, "sha3");
    const fourth = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha4",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    expect(store.reviewRoundState(fourth, 3).capReached).toBe(true);
    store.markReviewCapReached(fourth);

    const fifth = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha5",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    expect(store.reviewRoundState(fifth, 3).capReached).toBe(true);

    store.resetReviewCycle(fifth, "alice");
    expect(store.reviewRoundState(fifth, 3).capReached).toBe(false);
    expect(store.reviewRoundState(fifth, 3).roundCount).toBe(0);
  });

  it("does not treat a same-SHA rerun of the cap-th round as reaching the cap", () => {
    const store = new JobStore(openDb(":memory:"));
    enqueuePublished(store, "sha1");
    enqueuePublished(store, "sha2");
    const third = enqueuePublished(store, "sha3");
    expect(store.retireJobDedupKey(third.id, `rereview:${third.id}`)).toBe(true);
    const rerun = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha3",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    const state = store.reviewRoundState(rerun, 3);
    expect(rerun.id).not.toBe(third.id);
    expect(state.shas.sort()).toEqual(["sha1", "sha2"]);
    expect(state.capReached).toBe(false);
  });

  it("treats force-pushing an older already-reviewed SHA after N rounds as cap-reached", () => {
    const store = new JobStore(openDb(":memory:"));
    const first = enqueuePublished(store, "sha1");
    enqueuePublished(store, "sha2");
    enqueuePublished(store, "sha3");
    expect(store.retireJobDedupKey(first.id, `rereview:${first.id}`)).toBe(true);
    const recycled = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha1",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    expect(recycled.id).not.toBe(first.id);
    const state = store.reviewRoundState(recycled, 3);
    expect(state.shas.sort()).toEqual(["sha1", "sha2", "sha3"]);
    expect(state.capReached).toBe(true);
  });

  it("does not count a rerun of the post-reset latest head toward the cap", () => {
    const store = new JobStore(openDb(":memory:"));
    const first = enqueuePublished(store, "sha1");
    store.resetReviewCycle(first, "alice");
    const afterReset = enqueuePublished(store, "sha2");
    expect(store.retireJobDedupKey(afterReset.id, `rereview:${afterReset.id}`)).toBe(true);
    const rerun = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha2",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    const state = store.reviewRoundState(rerun, 3);
    expect(state.shas).toEqual([]);
    expect(state.roundCount).toBe(0);
    expect(state.capReached).toBe(false);
  });

  it("does not re-arm cap_reached_at after a reset when the write still has a stale reset token", () => {
    const store = new JobStore(openDb(":memory:"));
    enqueuePublished(store, "sha1");
    enqueuePublished(store, "sha2");
    enqueuePublished(store, "sha3");
    const fourth = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 12,
      prTitle: "Change",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base",
      headSha: "sha4",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job;
    store.markReviewCapReached(fourth);
    store.resetReviewCycle(fourth, "alice");
    store.markReviewCapReached(fourth, null);
    expect(store.getReviewCycle("acme/widgets", 12)?.cap_reached_at).toBeNull();
  });
});
