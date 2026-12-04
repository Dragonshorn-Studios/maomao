import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { openDb } from "../db.js";
import type { ForgePort } from "../forge/port.js";
import type { ForgeCheckPublishInput } from "../forge/types.js";
import type { ForgeRegistry } from "../forge/registry.js";
import { JobStore } from "../jobs/store.js";
import { REVIEW_CAP_CHECK_NAME, reviewRoundStateFromCount } from "../jobs/review-rounds.js";
import { ReviewCheckPublisher } from "./review-check.js";
import {
  REVIEW_CAP_CHECK_LABEL,
  REVIEW_CAP_EXTERNAL_PREFIX,
  reviewCapCheckInput,
  reviewCapExternalId,
} from "./review-cap.js";

function enqueueJob(store: JobStore, headSha = "abc123456789") {
  return store.enqueue({
    repoFullName: "acme/widgets",
    repoOwner: "acme",
    repoName: "widgets",
    installationId: 7,
    prNumber: 12,
    prTitle: "Change",
    prBody: "",
    prHtmlUrl: "https://github.com/acme/widgets/pull/12",
    prAuthor: "dev",
    baseSha: "base",
    headSha,
    baseRef: "main",
    headRef: "feature",
    reviewers: [],
  }).job;
}

function publisherFor(store: JobStore, provider: ForgePort, config = loadConfig({})) {
  const forge = { forJob: () => provider } as unknown as ForgeRegistry;
  return new ReviewCheckPublisher(
    { store, forge, config, publicUrl: "https://maomao.example" },
    { name: REVIEW_CAP_CHECK_NAME, label: REVIEW_CAP_CHECK_LABEL, externalPrefix: REVIEW_CAP_EXTERNAL_PREFIX },
  );
}

function fakePort(publish: (check: ForgeCheckPublishInput) => Promise<{ id: string; url?: string }>, headSha = "abc123456789"): ForgePort {
  return {
    provider: "github",
    instance: "github.com",
    getChange: async () => ({
      repoOwner: "acme",
      repoName: "widgets",
      repoFullName: "acme/widgets",
      changeNumber: 12,
      title: "Change",
      body: "",
      htmlUrl: "",
      author: "dev",
      baseSha: "base",
      headSha,
      baseRef: "main",
      headRef: "feature",
      draft: false,
    }),
    getChangeDiff: async () => "",
    listSummaries: async () => [],
    publishReview: async () => ({ id: "review", url: "" }),
    listDiscussions: async () => [],
    resolveDiscussion: async () => {},
    unresolveDiscussion: async () => {},
    getActorPermission: async () => "none",
    cloneSpec: async () => ({ cloneUrl: "", gitAuthArgs: [], remoteRef: "", secrets: [] }),
    isBotLogin: () => false,
    publishCheck: publish,
  };
}

describe("reviewCapCheckInput", () => {
  it("omits the check when the cap is disabled", () => {
    expect(reviewCapCheckInput({ round: reviewRoundStateFromCount({ shas: ["a"], cap: 0, persistedReached: false }) })).toBeUndefined();
  });

  it("is success before the cap so required checks are not blocked", () => {
    const input = reviewCapCheckInput({
      round: reviewRoundStateFromCount({ shas: ["a"], cap: 3, persistedReached: false }),
    });
    expect(input).toMatchObject({ status: "completed", conclusion: "success" });
    expect(input?.title).toMatch(/not reached/i);
  });

  it("stays success on the approve-at-cap path", () => {
    const input = reviewCapCheckInput({
      round: reviewRoundStateFromCount({ shas: ["a", "b", "c"], cap: 3, persistedReached: true }),
      path: "approve",
    });
    expect(input).toMatchObject({ status: "completed", conclusion: "success" });
    expect(input?.summary).toMatch(/low\/info/i);
  });

  it("fails on the request-changes-at-cap path", () => {
    const input = reviewCapCheckInput({
      round: reviewRoundStateFromCount({ shas: ["a", "b", "c"], cap: 3, persistedReached: true }),
      path: "request_changes",
    });
    expect(input).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(input?.title).toMatch(/human must decide/i);
  });

  it("does not claim leftover low/info when the cap count is full but no cap path was taken", () => {
    const input = reviewCapCheckInput({
      round: reviewRoundStateFromCount({ shas: ["a", "b", "c"], cap: 3, persistedReached: false }),
    });
    expect(input).toMatchObject({ status: "completed", conclusion: "success" });
    expect(input?.title).toMatch(/not reached/i);
  });

  it("publishes cancelled or fail-closed conclusions on non-success terminals", () => {
    const pre = reviewRoundStateFromCount({ shas: ["a"], cap: 3, persistedReached: false });
    expect(reviewCapCheckInput({ round: pre, terminal: "cancelled" })?.conclusion).toBe("cancelled");
    expect(reviewCapCheckInput({ round: pre, terminal: "failed" })?.conclusion).toBe("success");
    expect(reviewCapCheckInput({ round: pre, terminal: "failed" })?.summary).toMatch(/Completed 1 of 3/);
    const at = reviewRoundStateFromCount({ shas: ["a", "b", "c"], cap: 3, persistedReached: true });
    expect(reviewCapCheckInput({ round: at, terminal: "failed" })?.conclusion).toBe("failure");
  });
});

describe("ReviewCheckPublisher for maomao/review-cap", () => {
  it("publishes the stable check name and matching external id", async () => {
    const store = new JobStore(openDb(":memory:"));
    const job = enqueueJob(store);
    const sent: ForgeCheckPublishInput[] = [];
    const publisher = publisherFor(
      store,
      fakePort(async (check) => {
        sent.push(check);
        return { id: "cap-1", url: "https://github.example/check/cap" };
      }, job.head_sha),
    );

    await publisher.publish(job, {
      status: "completed",
      conclusion: "failure",
      title: "Review-round cap reached; a human must decide",
      summary: "cap",
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.name).toBe(REVIEW_CAP_CHECK_NAME);
    expect(sent[0]?.externalId).toBe(
      reviewCapExternalId({
        provider: job.provider,
        providerInstance: job.provider_instance,
        repoFullName: job.repo_full_name,
        prNumber: job.pr_number,
        headSha: job.head_sha,
      }),
    );
    expect(sent[0]?.conclusion).toBe("failure");
  });
});
