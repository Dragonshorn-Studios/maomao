import { createHmac } from "node:crypto";
import { serve } from "@hono/node-server";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "./db.js";
import { JobStore } from "./jobs/store.js";
import type { JobQueue } from "./jobs/queue.js";
import type { OpenCodePort } from "./opencode/parse.js";
import { ChatService } from "./chat/service.js";
import { ChatStore } from "./chat/store.js";
import { assetVersion, CHAT_BUNDLE_HREF } from "./ui/paths.js";
import { themePackAssets } from "./ui/icons.js";

type OpenCodeLike = OpenCodePort;
import { createApp } from "./server.js";
import { ForgeConnectionStore } from "./forge/connections.js";
import { ProviderCredentialStore } from "./opencode/credentials.js";
import { TelemetrySettingsStore } from "./telemetry/settings.js";
import { TrustedCheckSettingsStore } from "./checks/settings.js";
import { MergeModeSettingsStore } from "./merge/settings.js";
import { UiSettingsStore } from "./ui/settings.js";
import { ModelDiscovery } from "./opencode/models.js";
import { generateForgeKeyHex } from "./forge/secretbox.js";
import { computeSignature } from "./gitlab/signature.js";
import { fingerprintFinding } from "./findings/identity.js";
import { SESSION_COOKIE, CSRF_COOKIE, issueCsrfToken } from "./auth.js";
import type { GithubPort, ManualTriggerPort, ResolvedPull } from "./github/client.js";

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function testApp(
  env: Record<string, string> = {},
  github?: ManualTriggerPort,
  oauthFetch?: typeof fetch,
  contextExtras: Partial<Parameters<typeof createApp>[0]> = {},
) {
  const webhookSecret = "s3cret";
  const config = loadConfig({
    GITHUB_WEBHOOK_SECRET: webhookSecret,
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "k",
    REVIEWER_ROLES: "correctness",
    ...env,
  });
  const store = new JobStore(openDb(":memory:"));
  const enqueued: number[] = [];
  const queue = {
    enqueue(id: number) {
      enqueued.push(id);
    },
    abortMany() {},
  } as unknown as JobQueue;
  const app = createApp({ config, store, queue, github, startedAt: Date.now(), oauthFetch, env: { ...env }, ...contextExtras });
  return { app, store, enqueued, webhookSecret };
}

function mockOauthFetch(
  user: { id: number; login: string; avatar_url?: string },
  options: { tokenFail?: boolean } = {},
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      if (options.tokenFail) return new Response("nope", { status: 500 });
      const body = JSON.parse(String(init?.body)) as { code?: string };
      if (body.code !== "good-code") return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 });
      return new Response(JSON.stringify({ access_token: "human-access-token" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://api.github.com/user") {
      return new Response(JSON.stringify(user), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function cookieFrom(response: Response, name = SESSION_COOKIE): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const match = raw.match(new RegExp(`${name}=([^;]+)`));
  if (!match?.[1]) throw new Error(`missing ${name} cookie in ${raw}`);
  return `${name}=${match[1]}`;
}

function csrfArtifacts(response: Response): Promise<{ html: string; csrfCookie: string; csrfToken: string }> {
  const csrfCookie = cookieFrom(response, CSRF_COOKIE);
  return response.text().then((html) => {
    const tokenMatch = html.match(/name="csrf_token" value="([^"]+)"/);
    if (!tokenMatch?.[1]) throw new Error("missing csrf_token field in rendered form");
    return { html, csrfCookie, csrfToken: tokenMatch[1] };
  });
}

async function loginSession(
  app: ReturnType<typeof createApp>,
): Promise<{ session: string; csrfToken: string; cookies: string }> {
  const page = await app.request("/login");
  const { csrfCookie, csrfToken } = await csrfArtifacts(page);
  const login = await app.request("/login", {
    method: "POST",
    headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
    body: `password=hunter2&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
  });
  if (login.status !== 302) throw new Error(`login failed with status ${login.status}`);
  const session = cookieFrom(login);
  return { session, csrfToken, cookies: `${session}; ${csrfCookie}` };
}

function hiddenValue(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  if (match?.[1] === undefined) throw new Error(`missing hidden field ${name} in confirm page`);
  return match[1];
}

async function operatorSession(app: ReturnType<typeof createApp>): Promise<string> {
  const start = await app.request("/login/github");
  const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
  const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
  return cookieFrom(callback);
}

const openedPayload = JSON.stringify({
  action: "opened",
  installation: { id: 1, account: { id: 1001 } },
  repository: { id: 2002, full_name: "acme/widgets", name: "widgets", owner: { login: "acme", id: 1001 } },
  pull_request: {
    number: 8,
    title: "Hello",
    body: "",
    html_url: "https://example.test",
    draft: false,
    user: { login: "dev" },
    base: { sha: "b", ref: "main" },
    head: { sha: "h", ref: "f" },
  },
});

describe("HTTP app", () => {
  it("serves health, UI, and webhook enqueue when the UI gate is off", async () => {
    const { app, enqueued, webhookSecret } = testApp();

    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: "maomao" });

    const healthHtml = await app.request("/health", { headers: { accept: "text/html" } });
    expect(healthHtml.status).toBe(200);
    expect(healthHtml.headers.get("content-type")).toContain("text/html");
    expect(await healthHtml.text()).toContain("<h1>Health</h1>");
    expect(await (await app.request("/health?json=1", { headers: { accept: "text/html" } })).json()).toMatchObject({
      ok: true,
      service: "maomao",
    });

    const home = await app.request("/");
    expect(home.status).toBe(200);
    expect(home.headers.get("set-cookie") ?? "").not.toContain(CSRF_COOKIE);
    expect(await home.text()).toContain("Queue a GitHub pull request");

    const webhook = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "abc",
        "x-hub-signature-256": sign(webhookSecret, openedPayload),
        "content-type": "application/json",
      },
      body: openedPayload,
    });
    expect(webhook.status).toBe(202);
    expect(enqueued).toHaveLength(1);

    const api = await app.request("/api/jobs");
    const body = (await api.json()) as { jobs: { pr_number: number }[] };
    expect(body.jobs[0]?.pr_number).toBe(8);

    const detail = await app.request(`/jobs/${enqueued[0]}`);
    expect(detail.status).toBe(200);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain("acme/widgets #8");
    expect(detailHtml).toContain("Merge lifecycle");
    expect(detailHtml).toContain("reviewing");
  });

  it("shows merged lifecycle only for the exact forge-confirmed head", async () => {
    const { app, store } = testApp();
    const base = {
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 8,
      prTitle: "Hello",
      prBody: "",
      prHtmlUrl: "https://example.test",
      prAuthor: "dev",
      baseSha: "b",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    };
    const older = store.enqueue({ ...base, headSha: "older-head" });
    const current = store.enqueue({ ...base, headSha: "merged-head" });
    store.markPullMerged("acme/widgets", 8, "delivery-1", undefined, "merged-head");

    const olderHtml = await (await app.request(`/jobs/${older.job.id}`)).text();
    const currentHtml = await (await app.request(`/jobs/${current.job.id}`)).text();
    expect(olderHtml).toContain("if-badge if-badge--warning");
    expect(olderHtml).toContain(">stale</span>");
    expect(olderHtml).not.toContain(">merged</span>");
    expect(currentHtml).toContain("if-badge if-badge--success");
    expect(currentHtml).toContain(">merged</span>");
  });

  it("renders read-only merge capability diagnostics from the job forge", async () => {
    const forge = {
      forJob: () => ({
        provider: "github",
        probeMergeCapabilities: async () => ({
            nativeAutoMerge: "available",
          githubNativeQueue: "unavailable",
          requiredStatusContexts: ["maomao/merge-readiness"],
          requiredApprovals: 1,
          mergeMethods: ["squash"],
          baseRef: "main",
          draft: false,
          pullState: "OPEN",
          mergeable: "MERGEABLE",
          reasons: ["GitHub merge queue is not configured for main"],
          source: "test",
        }),
      }),
    };
    const mergeModeSettings = new MergeModeSettingsStore(openDb(":memory:"));
    mergeModeSettings.save({ provider: "github", providerInstance: "github.com", repoFullName: "acme/widgets", mergeMode: "native_auto_merge", actor: "octocat" });
    const { app, store } = testApp({}, undefined, undefined, { forge: forge as never, mergeModeSettings });
    const created = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 8,
      prTitle: "Hello",
      prBody: "",
      prHtmlUrl: "https://example.test",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    });

    const html = await (await app.request(`/jobs/${created.job.id}`)).text();
    expect(html).toContain("Merge capability diagnostics");
    expect(html).toContain("native_auto_merge");
    expect(html).toContain("GitHub merge queue is not configured for main");
    expect(html).toContain("squash");
    expect(html).toContain("OPEN · MERGEABLE");
  });

  it("protects UI/API/events with a session cookie and leaves webhook/health public", async () => {
    const { app, enqueued, webhookSecret } = testApp({
      UI_PASSWORD: "hunter2",
      UI_SESSION_SECRET: "session-secret-for-tests",
    });

    expect((await app.request("/")).status).toBe(302);
    expect((await app.request("/")).headers.get("location")).toContain("/login");
    expect((await app.request("/jobs/1")).status).toBe(302);

    const apiDenied = await app.request("/api/jobs");
    expect(apiDenied.status).toBe(401);
    expect(await apiDenied.json()).toEqual({ error: "unauthorized" });
    expect((await app.request("/events")).status).toBe(401);

    expect((await app.request("/health")).status).toBe(200);
    const anonymousHealthHtml = await app.request("/health", { headers: { accept: "text/html" } });
    expect(anonymousHealthHtml.status).toBe(200);
    expect(anonymousHealthHtml.headers.get("content-type")).toContain("text/html");
    expect(anonymousHealthHtml.headers.get("set-cookie") ?? "").not.toContain(CSRF_COOKIE);
    expect(await anonymousHealthHtml.text()).toContain("<h1>Health</h1>");
    expect((await app.request("/login")).status).toBe(200);
    expect((await app.request("/assets/maomao.css")).status).toBe(200);
    expect(await (await app.request("/assets/maomao.css")).text()).toContain("--jade:");
    const typeaheadJs = await app.request("/assets/typeahead.js");
    expect(typeaheadJs.status).toBe(200);
    expect(typeaheadJs.headers.get("content-type")).toContain("text/javascript");
    expect(await typeaheadJs.text()).toContain("__maomaoTypeahead");
    const modelPickerJs = await app.request("/assets/model-picker.js");
    expect(modelPickerJs.status).toBe(200);
    expect(modelPickerJs.headers.get("content-type")).toContain("text/javascript");
    expect(await modelPickerJs.text()).toContain("data-model-picker");
    const pierreJs = await app.request("/assets/vendor/pierre-diffs.js");
    expect(pierreJs.status).toBe(200);
    expect(pierreJs.headers.get("content-type")).toContain("text/javascript");
    expect(await pierreJs.text()).toContain("__maomaoPierre");
    expect((await app.request("/assets/other.css")).status).toBe(302);
    expect((await app.request("/assets/other.css")).headers.get("location")).toContain("/login");

    // Brand icons are public with stable content types; PNG bytes survive the base64 round-trip.
    const faviconSvg = await app.request("/assets/favicon.svg");
    expect(faviconSvg.status).toBe(200);
    expect(faviconSvg.headers.get("content-type")).toContain("image/svg+xml");
    expect(await faviconSvg.text()).toContain("<svg");
    const faviconPng = await app.request("/assets/favicon.png");
    expect(faviconPng.status).toBe(200);
    expect(faviconPng.headers.get("content-type")).toBe("image/png");
    const pngHead = Buffer.from(await faviconPng.arrayBuffer()).subarray(0, 4);
    expect(pngHead.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect((await app.request("/assets/icon.png")).headers.get("content-type")).toBe("image/png");
    expect((await app.request("/assets/icon.svg")).status).toBe(200);

    const webhook = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "abc",
        "x-hub-signature-256": sign(webhookSecret, openedPayload),
        "content-type": "application/json",
      },
      body: openedPayload,
    });
    expect(webhook.status).toBe(202);
    expect(enqueued).toHaveLength(1);

    const tokenless = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=hunter2&next=%2F",
    });
    expect(tokenless.status).toBe(403);
    expect(tokenless.headers.get("set-cookie") ?? "").not.toContain(SESSION_COOKIE);

    const loginPage = await app.request("/login");
    expect(loginPage.status).toBe(200);
    const { csrfCookie, csrfToken } = await csrfArtifacts(loginPage);

    const badLogin = await app.request("/login", {
      method: "POST",
      headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=wrong&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.headers.get("set-cookie") ?? "").not.toContain(SESSION_COOKIE);

    const login = await app.request("https://maomao.example/login", {
      method: "POST",
      headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=hunter2&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe("/");
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toMatch(/samesite=lax/i);
    expect(setCookie).toMatch(/secure/i);
    const cookie = cookieFrom(login);

    const home = await app.request("/", { headers: { cookie } });
    expect(home.status).toBe(200);
    const homeHtml = await home.text();
    expect(homeHtml).toContain("Review jobs");
    expect(homeHtml).toContain("Operator");
    expect(homeHtml).toContain('aria-label="Signed in as Operator"');

    const api = await app.request("/api/jobs", { headers: { cookie } });
    expect(api.status).toBe(200);
    const body = (await api.json()) as { jobs: { pr_number: number }[] };
    expect(body.jobs[0]?.pr_number).toBe(8);

    const detail = await app.request(`/jobs/${enqueued[0]}`, { headers: { cookie } });
    expect(detail.status).toBe(200);

    const tampered = await app.request("/api/jobs", {
      headers: { cookie: `${SESSION_COOKIE}=v1.9999999999999.not-a-real-sig` },
    });
    expect(tampered.status).toBe(401);
  });
});

describe("security headers", () => {
  function expectSecurityHeaders(response: Response) {
    expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("x-frame-options")).toBeNull();
  }

  it("sets framing, nosniff, and referrer headers on JSON, HTML, and asset responses", async () => {
    const { app } = testApp();
    expectSecurityHeaders(await app.request("/health"));
    expectSecurityHeaders(await app.request("/"));
    expectSecurityHeaders(await app.request("/assets/maomao.css"));
  });

  it("sets the headers on gate-issued redirects too", async () => {
    const { app } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });
    const response = await app.request("/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/login");
    expectSecurityHeaders(response);
  });
});

function fakePull(overrides: Partial<ResolvedPull> = {}): ResolvedPull {
  return {
    installationId: 42,
    accountId: 1001,
    repositoryId: 2002,
    repoOwner: "acme",
    repoName: "widgets",
    repoFullName: "acme/widgets",
    prNumber: 12,
    prTitle: "Add frob",
    prBody: "does a thing",
    prHtmlUrl: "https://github.com/acme/widgets/pull/12",
    prAuthor: "octocat",
    baseSha: "base111",
    headSha: "head222head222head222head222head222head222",
    baseRef: "main",
    headRef: "feature",
    draft: false,
    ...overrides,
  };
}

function mockGithub(pull: ResolvedPull = fakePull()): ManualTriggerPort & {
  calls: { installation: number; repository: number; pull: number };
} {
  const calls = { installation: 0, repository: 0, pull: 0 };
  return {
    calls,
    getRepoInstallation: async () => {
      calls.installation += 1;
      return { installationId: pull.installationId, accountId: pull.accountId };
    },
    getRepository: async () => {
      calls.repository += 1;
      return { id: pull.repositoryId };
    },
    getPull: async () => {
      calls.pull += 1;
      return pull;
    },
  };
}

describe("manual review trigger", () => {
  it("enqueues through the same job store path and reports an existing SHA", async () => {
    const { app, store, enqueued } = testApp({}, mockGithub());
    const first = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toMatch(/\/jobs\/1\?notice=queued/);
    expect(enqueued).toEqual([1]);
    expect(store.getJob(1)?.webhook_event).toBe("manual.ui");
    expect(store.getJob(1)?.head_sha).toBe("head222head222head222head222head222head222");
    expect(store.getJob(1)?.github_account_id).toBe(1001);
    expect(store.getJob(1)?.github_repository_id).toBe(2002);

    const again = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toMatch(/\/jobs\/1\?notice=exists/);
    expect(enqueued).toEqual([1]);

    const detail = await app.request("/jobs/1?notice=queued");
    expect(await detail.text()).toContain("Queued a review");
  });

  it("requests the bot reviewer on the paste-URL enqueue when the queue badge is on", async () => {
    interface BadgeCall {
      owner: string;
      repo: string;
      pullNumber: number;
      reviewers: string[];
    }
    const badgeGithub = (failWith?: Error) => {
      const requested: BadgeCall[] = [];
      const github = {
        ...mockGithub(),
        getAppSlug: async () => "maomao",
        requestReviewers: async (input: { owner: string; repo: string; pullNumber: number; reviewers: string[] }) => {
          if (failWith) throw failWith;
          requested.push({ ...input, reviewers: [...input.reviewers] });
        },
      } as unknown as ManualTriggerPort;
      return { github, requested };
    };
    const badgeEnv = { GITHUB_REQUEST_REVIEWER_ON_ENQUEUE: "true", GITHUB_APP_SLUG: "maomao" };

    const ok = badgeGithub();
    const first = testApp(badgeEnv, ok.github);
    const created = await first.app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(created.status).toBe(302);
    expect(first.enqueued).toEqual([1]);
    expect(ok.requested).toEqual([
      { installationId: 42, owner: "acme", repo: "widgets", pullNumber: 12, reviewers: ["maomao[bot]"] },
    ]);
    expect(first.store.listLogs(1).some((line) => line.message.includes("maomao[bot]"))).toBe(true);

    // A GitHub refusal must never fail the form or strand the job.
    const refused = badgeGithub(new Error("422 Validation Failed"));
    const second = testApp(badgeEnv, refused.github);
    const still = await second.app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(still.status).toBe(302);
    expect(second.enqueued).toEqual([1]);
    expect(second.store.listLogs(1).some((line) => line.level === "warn" && line.message.includes("422 Validation Failed"))).toBe(true);
  });

  it("rejects a non-GitHub URL without touching the queue", async () => {
    const github = mockGithub();
    const { app, enqueued } = testApp({}, github);
    const res = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgitlab.com%2Facme%2Fwidgets%2Fpull%2F1",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("github.com");
    expect(enqueued).toEqual([]);
  });

  it("requires session auth for the paste-URL form when the UI gate is on", async () => {
    const { app, enqueued } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      mockGithub(),
    );
    const denied = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("/login");
    expect(enqueued).toEqual([]);

    const session = await loginSession(app);
    const tokenless = await app.request("/reviews", {
      method: "POST",
      headers: { cookie: session.session, "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(tokenless.status).toBe(403);
    expect(enqueued).toEqual([]);

    const allowed = await app.request("/reviews", {
      method: "POST",
      headers: {
        cookie: session.cookies,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12&csrf_token=${encodeURIComponent(session.csrfToken)}`,
    });
    expect(allowed.status).toBe(302);
    expect(allowed.headers.get("location")).toMatch(/notice=queued/);
    expect(enqueued).toEqual([1]);
  });

  it("rejects tokenless, forged, mismatched, expired, and non-form form posts when the gate is on", async () => {
    const { app, webhookSecret } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      mockGithub(),
    );

    const tokenlessLogin = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=hunter2&next=%2F",
    });
    expect(tokenlessLogin.status).toBe(403);
    const retry = await csrfArtifacts(tokenlessLogin);
    expect(retry.html).toContain("was missing or expired");

    const forged = await app.request("/login", {
      method: "POST",
      headers: { cookie: retry.csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=hunter2&next=%2F&csrf_token=${encodeURIComponent("v1.tampered")}`,
    });
    expect(forged.status).toBe(403);

    const session = await loginSession(app);

    const tokenlessReviews = await app.request("/reviews", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(tokenlessReviews.status).toBe(403);
    expect(await tokenlessReviews.text()).toContain("missing a valid CSRF token");

    const mismatched = await app.request("/reviews", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: `url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12&csrf_token=${encodeURIComponent(
        issueCsrfToken("session-secret-for-tests"),
      )}`,
    });
    expect(mismatched.status).toBe(403);

    const expiredToken = issueCsrfToken("session-secret-for-tests", Date.now() - 1_000, 500);
    const expired = await app.request("/reviews", {
      method: "POST",
      headers: {
        cookie: `${CSRF_COOKIE}=${expiredToken}; ${session.session}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12&csrf_token=${encodeURIComponent(expiredToken)}`,
    });
    expect(expired.status).toBe(403);

    const jsonBody = await app.request("/reviews", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://github.com/acme/widgets/pull/12", csrf_token: session.csrfToken }),
    });
    expect(jsonBody.status).toBe(403);

    const tokenlessLogout = await app.request("/logout", { method: "POST", headers: { cookie: session.cookies } });
    expect(tokenlessLogout.status).toBe(403);

    const home = await app.request("/", { headers: { cookie: session.cookies } });
    const homeHtml = await home.text();
    const homeToken = homeHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1];
    expect(homeToken).toBeTruthy();
    expect(session.cookies).toContain(homeToken!);

    const webhook = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "abc",
        "x-hub-signature-256": sign(webhookSecret, openedPayload),
        "content-type": "application/json",
      },
      body: openedPayload,
    });
    expect(webhook.status).toBe(202);
  });

  it("issues the csrf cookie with the same protections as the session cookie", async () => {
    const { app } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });
    const page = await app.request("https://maomao.example/login");
    const raw = page.headers.get("set-cookie") ?? "";
    const csrfSegment = raw.split(",").find((part) => part.includes(CSRF_COOKIE)) ?? raw;
    expect(csrfSegment).toContain("HttpOnly");
    expect(csrfSegment).toMatch(/samesite=lax/i);
    expect(csrfSegment).toMatch(/secure/i);
    expect(csrfSegment).toContain("Path=/");
    expect(csrfSegment).toContain("Max-Age=");
  });

  it("logs out with a valid token and clears the session", async () => {
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      mockGithub(),
    );
    const session = await loginSession(app);
    const logout = await app.request("/logout", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(session.csrfToken)}`,
    });
    expect(logout.status).toBe(302);
    expect(logout.headers.get("location")).toBe("/login");
    expect(logout.headers.get("set-cookie") ?? "").toMatch(new RegExp(`${SESSION_COOKIE}=;`));
  });

  it("enforces the csrf token on reviewer retry posts when the gate is on", async () => {
    const { app, store, enqueued } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      mockGithub(),
    );
    const created = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 8,
      prTitle: "Hello",
      prBody: "",
      prHtmlUrl: "https://example.test",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    });
    const run = store.listReviewerRuns(created.job.id)[0];
    store.patchReviewer(run.id, { state: "failed", validation_error: "empty" });
    store.setJobState(created.job.id, "failed", { failure_reason: "all specialist reviewers failed" });
    const session = await loginSession(app);

    const tokenless = await app.request(`/jobs/${created.job.id}/reviewers/${run.id}/retry`, {
      method: "POST",
      headers: { cookie: session.cookies },
    });
    expect(tokenless.status).toBe(403);
    expect(store.getReviewerRun(run.id)?.state).toBe("failed");
    expect(enqueued).toEqual([]);

    const jobPage = await app.request(`/jobs/${created.job.id}`, { headers: { cookie: session.cookies } });
    const pageToken = (await jobPage.text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];
    expect(pageToken).toBeTruthy();

    const allowed = await app.request(`/jobs/${created.job.id}/reviewers/${run.id}/retry`, {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(pageToken!)}`,
    });
    expect(allowed.status).toBe(302);
    expect(allowed.headers.get("location")).toBe(`/jobs/${created.job.id}?notice=retry`);
    expect(enqueued).toEqual([created.job.id]);
    expect(store.getReviewerRun(run.id)?.state).toBe("queued");
  });

  it("filters and paginates the /reviewers board", async () => {
    const { app, store } = testApp();
    const enqueueReview = (prNumber: number, roles: string[]) =>
      store.enqueue({
        repoFullName: "acme/widgets",
        repoOwner: "acme",
        repoName: "widgets",
        installationId: 1,
        prNumber,
        prTitle: "Hello",
        prBody: "",
        prHtmlUrl: "https://example.test",
        prAuthor: "dev",
        baseSha: "b",
        headSha: "h",
        baseRef: "main",
        headRef: "f",
        reviewers: roles.map((role) => ({ role, title: role })),
      });
    const created = enqueueReview(8, ["correctness"]);
    const run = store.listReviewerRuns(created.job.id)[0]!;
    store.patchReviewer(run.id, { state: "running" });
    // 54 more queued runs so the board spans two 50-per-page pages.
    const roles = ["correctness", "security", "tests", "architecture", "api", "maintainer"];
    for (let i = 0; i < 9; i += 1) enqueueReview(9 + i, roles);

    const running = await app.request("/reviewers?state=running");
    expect(running.status).toBe(200);
    const runningHtml = await running.text();
    expect(runningHtml).toContain('value="running" selected');
    expect(runningHtml).toContain("run-row");

    const missing = await app.request("/reviewers?state=failed");
    expect(missing.status).toBe(200);
    expect(await missing.text()).toContain("No reviewer runs with status failed");
    const done = await app.request("/reviewers?state=done");
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("No reviewer runs with status done");
    const cancelled = await app.request("/reviewers?state=cancelled");
    expect(cancelled.status).toBe(200);
    const cancelledHtml = await cancelled.text();
    expect(cancelledHtml).toContain('value="cancelled" selected');
    expect(cancelledHtml).toContain("No reviewer runs with status cancelled");

    // Retiring the job turns its live run into a stale-filter hit.
    store.setJobState(created.job.id, "stale");
    const stale = await app.request("/reviewers?state=stale");
    expect(stale.status).toBe(200);
    const staleHtml = await stale.text();
    expect(staleHtml).toContain('value="stale" selected');
    expect(staleHtml).toContain("run-row");

    // State and page combine: 54 queued runs still span two pages when filtered.
    const queuedPage2 = await app.request("/reviewers?state=queued&page=2");
    expect(queuedPage2.status).toBe(200);
    const queuedPage2Html = await queuedPage2.text();
    expect(queuedPage2Html).toContain("Page 2 / 2");
    expect(queuedPage2Html).toContain('value="queued" selected');

    // Unknown states degrade to the unfiltered board.
    const bogus = await app.request("/reviewers?state=bogus");
    expect(bogus.status).toBe(200);
    const bogusHtml = await bogus.text();
    expect(bogusHtml).toContain('value="" selected');
    expect(bogusHtml).toContain("run-row");

    const first = await app.request("/reviewers");
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("Page 1 / 2");
    const second = await app.request("/reviewers?page=2");
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("Page 2 / 2");

    // Non-numeric, non-finite, and non-positive page values land on page 1.
    for (const bad of ["0", "-3", "abc", "Infinity", "1e999"]) {
      const res = await app.request(`/reviewers?page=${bad}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Page 1 / 2");
    }

    // A page beyond the total says so instead of claiming no runs exist.
    const beyond = await app.request("/reviewers?page=999");
    expect(beyond.status).toBe(200);
    const beyondHtml = await beyond.text();
    expect(beyondHtml).toContain("beyond the last page");
    expect(beyondHtml).toContain("/reviewers?page=2");

    // Huge finite pages clamp instead of overflowing the SQLite offset bind.
    const huge = await app.request("/reviewers?page=180143985094820");
    expect(huge.status).toBe(200);
    expect(await huge.text()).toContain("beyond the last page");
  });

  it("respects REVIEW_DRAFTS for manual triggers", async () => {
    const { app, enqueued } = testApp({}, mockGithub(fakePull({ draft: true })));
    const res = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("draft");
    expect(enqueued).toEqual([]);
  });

  it("rejects unauthorized accounts without pulling the PR, enqueueing, or fetching the repository", async () => {
    const github = mockGithub();
    const { app, store, enqueued } = testApp({ ALLOWED_GITHUB_ACCOUNT_IDS: "1" }, github);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Not authorized");
    expect(github.calls).toEqual({ installation: 1, repository: 0, pull: 0 });
    expect(enqueued).toEqual([]);
    expect(store.listJobs()).toEqual([]);
    const log = String(warn.mock.calls[0]?.[0]);
    expect(log).toContain("unauthorized account");
    expect(log).not.toContain("acme/widgets");
    warn.mockRestore();
  });

  it("rejects unauthorized repositories after the account check without pulling the PR", async () => {
    const github = mockGithub();
    const { app, store, enqueued } = testApp(
      { ALLOWED_GITHUB_ACCOUNT_IDS: "1001", ALLOWED_GITHUB_REPOSITORY_IDS: "1" },
      github,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Not authorized");
    expect(github.calls.installation).toBe(1);
    expect(github.calls.repository).toBe(1);
    expect(github.calls.pull).toBe(0);
    expect(enqueued).toEqual([]);
    expect(store.listJobs()).toEqual([]);
    warn.mockRestore();
  });

  it("does not enqueue webhook deliveries for unauthorized repository ids", async () => {
    const { app, store, enqueued, webhookSecret } = testApp({ ALLOWED_GITHUB_REPOSITORY_IDS: "9" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const webhook = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "abc",
        "x-hub-signature-256": sign(webhookSecret, openedPayload),
        "content-type": "application/json",
      },
      body: openedPayload,
    });
    expect(webhook.status).toBe(202);
    expect(await webhook.json()).toEqual({ ok: true, ignored: true, reason: "unauthorized repository" });
    expect(enqueued).toEqual([]);
    expect(store.listJobs()).toEqual([]);
    warn.mockRestore();
  });

  it("enqueues a manual review when numeric allowlists match", async () => {
    const github = mockGithub();
    const { app, enqueued } = testApp(
      { ALLOWED_GITHUB_ACCOUNT_IDS: "1001", ALLOWED_GITHUB_REPOSITORY_IDS: "2002" },
      github,
    );
    const res = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(res.status).toBe(302);
    expect(enqueued).toEqual([1]);
    expect(github.calls).toEqual({ installation: 1, repository: 1, pull: 1 });
  });

  it("does not spend a rate-limit slot when getPull fails", async () => {
    const github = mockGithub();
    const original = github.getPull;
    let pulls = 0;
    github.getPull = async (...args) => {
      pulls += 1;
      if (pulls === 1) throw new Error("GitHub unavailable");
      return original(...args);
    };
    const { app, enqueued } = testApp({ REPO_RATE_LIMIT_PER_WINDOW: "1", REPO_RATE_WINDOW_MS: "60000" }, github);
    const failed = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(failed.status).toBe(400);
    expect(enqueued).toEqual([]);

    const ok = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(ok.status).toBe(302);
    expect(enqueued).toEqual([1]);
  });

  it("retries failed reviewers and enqueues the job", async () => {
    const { app, store, enqueued } = testApp();
    const created = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 8,
      prTitle: "Hello",
      prBody: "",
      prHtmlUrl: "https://example.test",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    });
    const run = store.listReviewerRuns(created.job.id)[0];
    store.patchReviewer(run.id, { state: "failed", validation_error: "empty" });
    store.setJobState(created.job.id, "failed", { failure_reason: "all specialist reviewers failed" });

    const res = await app.request(`/jobs/${created.job.id}/reviewers/${run.id}/retry`, { method: "POST" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/jobs/${created.job.id}?notice=retry`);
    expect(enqueued).toEqual([created.job.id]);
    expect(store.getJob(created.job.id)?.state).toBe("queued");
    expect(store.getReviewerRun(run.id)?.state).toBe("queued");

    const again = await app.request(`/jobs/${created.job.id}/retry`, { method: "POST" });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("still running");
  });
});

describe("oauth operator login", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function stateFrom(location: string | null): string {
    const match = location?.match(/state=([^&]+)/);
    if (!match?.[1]) throw new Error(`missing state in ${location}`);
    return match[1];
  }

  it("logs in an allowlisted GitHub user and rotates the session", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));

    const loginPage = await app.request("/login");
    const pageHtml = await loginPage.text();
    expect(pageHtml).toContain("Sign in with GitHub");
    expect(pageHtml).not.toContain('name="password"');

    const start = await app.request("/login/github?next=%2Fjobs%2F9");
    expect(start.status).toBe(302);
    const authorize = start.headers.get("location") ?? "";
    expect(authorize).toContain("https://github.com/login/oauth/authorize");
    expect(authorize).toContain("client_id=cid");
    expect(decodeURIComponent(authorize)).toContain("https://maomao.example/login/github/callback");
    const state = stateFrom(authorize);

    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/jobs/9");
    const sessionCookie = cookieFrom(callback);
    const setCookie = callback.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toMatch(/samesite=lax/i);

    const home = await app.request("/", { headers: { cookie: sessionCookie } });
    const homeHtml = await home.text();
    expect(homeHtml).toContain("account-menu");
    expect(homeHtml).toContain("octocat");
    expect(homeHtml).toContain('href="/connections"');
    expect(homeHtml).toContain("/config#effective");
    expect(homeHtml).toContain('href="/health"');
    expect(homeHtml).not.toContain("human-access-token");
  });

  it("denies a valid GitHub user who is not on the admin id allowlist", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 4242, login: "outsider" }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("not authorized to operate this instance");
    // The deny path clears the stale session cookie instead of leaving it in place.
    expect(callback.headers.get("set-cookie") ?? "").toContain(`${SESSION_COOKIE}=;`);
    expect(String(warn.mock.calls.find(([msg]) => String(msg).includes("oauth login denied"))?.[0])).toContain("id=4242");
    warn.mockRestore();
  });

  it("rejects replayed, foreign, and failed states single-use", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));

    const first = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    expect(first.status).toBe(302);

    const replay = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    expect(replay.status).toBe(403);
    expect(await replay.text()).toContain("could not be verified");

    const foreign = await app.request(`/login/github/callback?code=good-code&state=bogus`);
    expect(foreign.status).toBe(403);
    warn.mockRestore();
  });

  it("renders a provider failure without leaking secrets", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }, { tokenFail: true }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    expect(callback.status).toBe(502);
    const html = await callback.text();
    expect(html).toContain("GitHub sign-in failed");
    expect(html).not.toContain("csecret");
    expect(html).not.toContain("human-access-token");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("rate limits repeated callback failures", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    for (let i = 0; i < 10; i += 1) {
      const res = await app.request(`/login/github/callback?code=good-code&state=bogus`);
      expect(res.status).toBe(403);
    }
    const blocked = await app.request(`/login/github/callback?code=good-code&state=bogus`);
    expect(blocked.status).toBe(429);
    warn.mockRestore();
  });

  it.each([
    ["/login/github", 30, 302],
    ["/login/github/callback?state=bogus", 10, 403],
  ])("ignores rotating forwarded headers by default on %s", async (path, limit, status) => {
    const { app } = testApp(oauthEnv);
    const env = { incoming: { socket: { remoteAddress: "192.0.2.10" } } };
    for (let i = 0; i < limit; i += 1) {
      expect((await app.request(path, { headers: { "x-forwarded-for": `198.51.100.${i}` } }, env)).status).toBe(status);
    }
    expect((await app.request(path, { headers: { "x-forwarded-for": "203.0.113.1" } }, env)).status).toBe(429);
    expect((await app.request(path, {}, { incoming: { socket: { remoteAddress: "192.0.2.11" } } })).status).toBe(status);
  });

  it.each([
    ["/login/github", 30, 302],
    ["/login/github/callback?state=bogus", 10, 403],
  ])("uses the rightmost forwarded client behind one trusted proxy on %s", async (path, limit, status) => {
    const { app } = testApp({ ...oauthEnv, TRUST_PROXY_HOPS: "1" });
    const env = { incoming: { socket: { remoteAddress: "192.0.2.10" } } };
    for (let i = 0; i < limit; i += 1) {
      expect((await app.request(path, { headers: { "x-forwarded-for": `198.51.100.${i}, 203.0.113.1` } }, env)).status).toBe(status);
    }
    expect((await app.request(path, { headers: { "x-forwarded-for": "198.51.100.99, 203.0.113.1" } }, env)).status).toBe(429);
    expect((await app.request(path, { headers: { "x-forwarded-for": "203.0.113.2" } }, env)).status).toBe(status);
  });

  it("uses real node-server socket bindings without trusting forwarded headers", async () => {
    const { app } = testApp(oauthEnv);
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing TCP address");
      const url = `http://127.0.0.1:${address.port}/login/github/callback?state=bogus`;
      for (let i = 0; i < 11; i += 1) {
        const response = await fetch(url, { headers: { "x-forwarded-for": `198.51.100.${i}` } });
        expect(response.status).toBe(i < 10 ? 403 : 429);
        await response.text();
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("falls back to the socket for missing, malformed, or short proxy chains", async () => {
    const { app } = testApp({ ...oauthEnv, TRUST_PROXY_HOPS: "2" });
    const env = { incoming: { socket: { remoteAddress: "192.0.2.10" } } };
    for (let i = 0; i < 30; i += 1) {
      const headers: Record<string, string> = i % 3 === 0 ? {} : { "x-forwarded-for": i % 3 === 1 ? `198.51.100.${i}` : `not-an-ip-${i}, 203.0.113.1` };
      expect((await app.request("/login/github", { headers }, env)).status).toBe(302);
    }
    expect((await app.request("/login/github", {}, env)).status).toBe(429);
  });

  it("revokes live sessions as soon as the id leaves the allowlist", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const cookie = cookieFrom(callback);

    const revoked = testApp(
      { ...oauthEnv, MAOMAO_ADMIN_GITHUB_IDS: "9999" },
      undefined,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const denied = await revoked.app.request("/", { headers: { cookie } });
    expect(denied.status).toBe(403);
    const api = await revoked.app.request("/api/jobs", { headers: { cookie } });
    expect(api.status).toBe(403);
  });

  it("keeps the emergency local login hidden unless explicitly enabled", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));

    const hidden = await app.request("/login");
    expect((await hidden.text())).not.toContain('name="password"');

    const forcedPost = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=hunter2&next=%2F",
    });
    // The csrf gate rejects the tokenless post before the password route is even reached.
    expect(forcedPost.status).toBe(403);
    expect(forcedPost.headers.get("set-cookie") ?? "").not.toContain(SESSION_COOKIE);

    const enabled = testApp({ ...oauthEnv, UI_LOCAL_LOGIN: "true", UI_PASSWORD: "hunter2" });
    const page = await enabled.app.request("/login");
    const html = await page.text();
    expect(html).toContain("Sign in with GitHub");
    expect(html).toContain('name="password"');
  });
});

describe("oauth operator login hardening", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function stateFrom(location: string | null): string {
    const match = location?.match(/state=([^&]+)/);
    if (!match?.[1]) throw new Error(`missing state in ${location}`);
    return match[1];
  }

  it("treats a provider-side cancel as user action, not a failure", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    for (let i = 0; i < 12; i += 1) {
      const start = await app.request("/login/github");
      const state = stateFrom(start.headers.get("location"));
      const cancelled = await app.request(`/login/github/callback?error=access_denied&state=${state}`);
      expect(cancelled.status).toBe(400);
      expect(await cancelled.text()).toContain("was cancelled");
    }
    expect(log.mock.calls.some(([msg]) => String(msg).includes("not completed at provider"))).toBe(true);
    log.mockRestore();
  });

  it("refuses the disabled password route even with a valid csrf token and empty password", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);

    const page = await app.request("/", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const post = await app.request("/login", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `password=&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(post.status).toBe(302);
    expect(post.headers.get("location")).toBe("/login");
    expect(post.headers.get("set-cookie") ?? "").not.toMatch(new RegExp(`${SESSION_COOKIE}=v1`));
  });

  it("replaces a pre-existing (attacker-chosen) session cookie at login", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const attackerCookie = `${SESSION_COOKIE}=v2.attacker.9999999999999.1001.YXR0YWNrZXI..sig`;
    const start = await app.request("/login/github", { headers: { cookie: attackerCookie } });
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(
      `/login/github/callback?code=good-code&state=${state}`,
      { headers: { cookie: attackerCookie } },
    );
    expect(callback.status).toBe(302);
    const fresh = cookieFrom(callback);
    expect(fresh).not.toBe(attackerCookie);
    expect((callback.headers.get("set-cookie") ?? "").match(/maomao_session=([^;]+)/)?.[1]).toBeTruthy();
  });

  it("logs out an oauth session and clears its cookie", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);

    const page = await app.request("/", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const logout = await app.request("/logout", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(logout.status).toBe(302);
    expect(logout.headers.get("location")).toBe("/login");
    expect(logout.headers.get("set-cookie") ?? "").toContain(`${SESSION_COOKIE}=;`);
    expect(log.mock.calls.some(([msg]) => String(msg).includes("auth: logout"))).toBe(true);
    log.mockRestore();
  });

  it("keeps csrf enforcement active for oauth sessions", async () => {
    const { app } = testApp(oauthEnv, mockGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const start = await app.request("/login/github");
    const state = stateFrom(start.headers.get("location"));
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);

    const tokenless = await app.request("/reviews", {
      method: "POST",
      headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
      body: "url=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F12",
    });
    expect(tokenless.status).toBe(403);
  });
});

describe("review configuration routes", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };
  const definition = {
    name: "default",
    reviewers: [{ role: "correctness" }],
    minPublishableSeverity: "medium",
  };

  async function oauthSession(app: ReturnType<typeof createApp>): Promise<string> {
    const start = await app.request("/login/github");
    const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1];
    if (!state) throw new Error("missing oauth state");
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    return cookieFrom(callback);
  }

  it("denies config writes without an oauth identity and allows them for operators", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      { ...oauthEnv, UI_PASSWORD: "hunter2", UI_LOCAL_LOGIN: "true" },
      mockGithub(),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );

    // Password-only session: the config page reads fine, but writes are denied.
    const page = await app.request("/login");
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const login = await app.request("/login", {
      method: "POST",
      headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=hunter2&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    const passwordCookies = cookieFrom(login);

    const denied = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie: passwordCookies, "content-type": "application/x-www-form-urlencoded" },
      body: `definition=${encodeURIComponent(JSON.stringify(definition))}`,
    });
    expect(denied.status).toBe(403);
    expect(store.configs.listRevisions()).toEqual([]);

    // OAuth operator session: the same write succeeds.
    const start = await app.request("/login/github");
    const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);
    const configPage = await app.request("/config/profiles", { headers: { cookie: session } });
    const artifacts = await csrfArtifacts(configPage);

    const created = await app.request("/config/drafts", {
      method: "POST",
      headers: {
        cookie: `${session}; ${artifacts.csrfCookie}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `definition=${encodeURIComponent(JSON.stringify(definition))}&csrf_token=${encodeURIComponent(artifacts.csrfToken)}`,
    });
    expect(created.status).toBe(302);
    expect(created.headers.get("location")).toContain("draft-created");
    expect(store.configs.listRevisions()).toHaveLength(1);
    expect(store.configs.listRevisions()[0]?.created_by).toBe("octocat");
    warn.mockRestore();
    log.mockRestore();
  });

  it("conflicts on a stale draft save and exports without credentials", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const start = await app.request("/login/github");
    const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);

    store.configs.createDraft({ definition, createdBy: "octocat" });
    const draft = store.configs.listRevisions()[0];

    const configPage = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(configPage);

    const conflict = await app.request(`/config/drafts/${draft.id}`, {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `definition=${encodeURIComponent(JSON.stringify(definition))}&expected_edit_seq=999&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain("saved by someone else");

    const exportData = (await (await app.request("/config/export", { headers: { cookie: session } })).json()) as {
      schema_version: number;
      revisions: unknown[];
    };
    expect(exportData.schema_version).toBe(1);
    expect(JSON.stringify(exportData)).not.toContain("secret");
    log.mockRestore();
  });
});

describe("provider credential routes", () => {
  it("saves, displays, and deletes provider keys without exposing the secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const authPath = join(dir, "opencode", "auth.json");
    const providerCredentials = new ProviderCredentialStore(authPath, {});
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { providerCredentials },
    );
    const { session } = await loginSession(app);

    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain("Provider API keys");
    expect(html).toContain("no key");
    expect(html).toContain('id="provider-filter"');
    expect(html).toContain("console.anthropic.com/settings/keys");
    expect(html).toContain('data-provider="anthropic anthropic"');

    const saved = await app.request("/config/providers/anthropic", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `key=${encodeURIComponent("sk-ant-test-value-9")}&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    const onDisk = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, { type: string; key: string }>;
    expect(onDisk.anthropic).toEqual({ type: "api", key: "sk-ant-test-value-9" });

    const after = await app.request("/config/providers", { headers: { cookie: session } });
    const afterHtml = await after.text();
    expect(afterHtml).toContain("auth.json");
    expect(afterHtml).not.toContain("sk-ant-test-value-9");
    expect(afterHtml).toContain('formaction="/config/providers/anthropic/delete"');

    const page2 = await app.request("/config/providers", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    const deleted = await app.request("/config/providers/anthropic/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(deleted.status).toBe(303);
    const onDiskAfter = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    expect(onDiskAfter.anthropic).toBeUndefined();
    log.mockRestore();
  });

  it("rejects a whitespace-bearing key with a 400 and writes nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const authPath = join(dir, "opencode", "auth.json");
    const providerCredentials = new ProviderCredentialStore(authPath, {});
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { providerCredentials },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const rejected = await app.request("/config/providers/openai", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `key=${encodeURIComponent("has a space")}&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain("whitespace");
    expect(existsSync(authPath)).toBe(false);
    log.mockRestore();
  });

  it("spawns a real opencode run for the configured provider and reports success", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const calls: Parameters<OpenCodePort["run"]>[0][] = [];
    const opencode: OpenCodeLike = {
      async run(input) {
        calls.push(input);
        return { stdout: "ok", stderr: "", exitCode: 0, text: "ok", usage: undefined as never };
      },
    };
    const { app } = testApp(
      {
        UI_PASSWORD: "hunter2",
        UI_SESSION_SECRET: "session-secret-for-tests",
        MODEL_CATALOG: "anthropic/claude-4.5-sonnet",
        OPENCODE_EXTRA_ARGS: "--json",
      },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain('formaction="/config/providers/anthropic/test"');
    expect(html).not.toContain('formaction="/config/providers/openai/test"');

    const tested = await app.request("/config/providers/anthropic/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(303);
    expect(tested.headers.get("location")).toContain("verified");
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("anthropic/claude-4.5-sonnet");
    expect(calls[0].cwd).toContain("maomao-provider-test-");
    expect(calls[0].prompt).toContain("Reply with exactly the word: ok");
    expect(calls[0].timeoutMs).toBe(60_000);
    expect(calls[0].title).toBe("maomao-provider-test-anthropic");
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
    expect(calls[0].extraArgs).toEqual(["--json"]);
    log.mockRestore();
  });

  it("reports a failed provider test, falling back to stdout when stderr is empty", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-bad-key").ok).toBe(true);
    let lastCwd = "";
    const opencode: OpenCodeLike = {
      async run(input) {
        lastCwd = input.cwd;
        return { stdout: "401 Unauthorized: bad api key", stderr: "", exitCode: 1, text: "", usage: undefined as never };
      },
    };
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const tested = await app.request("/config/providers/anthropic/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    expect(await tested.text()).toContain("401 Unauthorized");
    // The workspace is cleaned up after failures too.
    expect(existsSync(lastCwd)).toBe(false);
    log.mockRestore();
  });

  it("reports a 400 when the provider test runner rejects", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const opencode: OpenCodeLike = {
      async run() {
        throw new Error("spawn opencode ENOENT");
      },
    };
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const tested = await app.request("/config/providers/anthropic/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    expect(await tested.text()).toContain("spawn opencode ENOENT");
    log.mockRestore();
  });

  it("prefers a discovered model over the catalog and accepts verbose exit-0 replies", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const modelsSpawned: string[] = [];
    const spawnFn = ((bin: string, args: string[]) => {
      modelsSpawned.push(args.join(" "));
      const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; stderr: PassThrough };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end("anthropic/claude-4.6-opus\n");
        child.emit("close", 0);
      });
      return child;
    }) as never;
    const modelDiscovery = new ModelDiscovery("opencode", {}, spawnFn, 1000);
    await modelDiscovery.refresh();
    let reply = "ok";
    const opencode: OpenCodeLike = {
      async run(input) {
        calls.push(input.model);
        return { stdout: reply, stderr: "", exitCode: 0, text: reply, usage: undefined as never };
      },
    };
    const calls: string[] = [];
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode, modelDiscovery },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const artifacts = await csrfArtifacts(page);
    const post = async (csrf: typeof artifacts) =>
      app.request("/config/providers/anthropic/test", {
        method: "POST",
        headers: { cookie: `${session}; ${csrf.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: `csrf_token=${encodeURIComponent(csrf.csrfToken)}`,
      });
    const first = await post(artifacts);
    expect(first.status).toBe(303);
    // Discovery's claude-4.6-opus wins over the catalog's claude-4.5-sonnet.
    expect(calls).toEqual(["anthropic/claude-4.6-opus"]);

    // A verbose-but-coherent reply still proves the key authenticated.
    reply = "OK, verified — the key works.";
    const second = await post(await csrfArtifacts(await app.request("/config/providers", { headers: { cookie: session } })));
    expect(second.status).toBe(303);

    // An empty reply is the only exit-0 failure left.
    reply = "";
    const third = await post(await csrfArtifacts(await app.request("/config/providers", { headers: { cookie: session } })));
    expect(third.status).toBe(400);
    expect(await third.text()).toContain("produced no reply");
    log.mockRestore();
  });

  it("renders the test button for an env-sourced provider key", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {
      ANTHROPIC_API_KEY: "sk-ant-env-value",
    });
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { providerCredentials },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const html = await page.text();
    expect(html).toContain('formaction="/config/providers/anthropic/test"');
    expect(html).not.toContain('formaction="/config/providers/openai/test"');
    log.mockRestore();
  });

  it("503s the provider test without a runner and refuses a pasted-but-unsaved key", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const post = async (app: ReturnType<typeof testApp>["app"], session: string, body = "") => {
      const { csrfCookie, csrfToken } = await csrfArtifacts(
        await app.request("/config/providers", { headers: { cookie: session } }),
      );
      return app.request("/config/providers/anthropic/test", {
        method: "POST",
        headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: `csrf_token=${encodeURIComponent(csrfToken)}${body}`,
      });
    };

    const noRunner = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials },
    );
    const { session: s1 } = await loginSession(noRunner.app);
    expect((await post(noRunner.app, s1)).status).toBe(503);

    const opencode: OpenCodeLike = {
      async run() {
        return { stdout: "ok", stderr: "", exitCode: 0, text: "ok", usage: undefined as never };
      },
    };
    const withRunner = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session: s2 } = await loginSession(withRunner.app);
    const pasted = await post(withRunner.app, s2, `&key=${encodeURIComponent("sk-ant-new-unsaved")}`);
    expect(pasted.status).toBe(400);
    expect(await pasted.text()).toContain("Save or clear the pasted key first");
    log.mockRestore();
  });

  it("serializes concurrent provider tests and removes the workspace afterwards", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    let release!: () => void;
    let call = 0;
    let lastCwd = "";
    const opencode: OpenCodeLike = {
      async run(input) {
        lastCwd = input.cwd;
        if (call++ === 0) await new Promise<void>((r) => (release = r));
        return { stdout: "ok", stderr: "", exitCode: 0, text: "ok", usage: undefined as never };
      },
    };
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const post = async () => {
      const { csrfCookie, csrfToken } = await csrfArtifacts(
        await app.request("/config/providers", { headers: { cookie: session } }),
      );
      return app.request("/config/providers/anthropic/test", {
        method: "POST",
        headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: `csrf_token=${encodeURIComponent(csrfToken)}`,
      });
    };
    const first = post();
    // Let the first request reach the blocking run() before firing the second.
    await new Promise((r) => setTimeout(r, 50));
    const second = await post();
    expect(second.status).toBe(429);
    expect(await second.text()).toContain("already running");
    release();
    expect((await first).status).toBe(303);
    // Only the first request reached the runner.
    expect(call).toBe(1);
    expect(existsSync(lastCwd)).toBe(false);
    log.mockRestore();
  });

  it("redacts key material echoed in the model's wrong reply", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const opencode: OpenCodeLike = {
      async run() {
        return {
          stdout: "Authorization: Bearer sk-ant-test-value-9",
          stderr: "401 Unauthorized: Bearer sk-ant-test-value-9",
          exitCode: 1,
          text: "Authorization: Bearer sk-ant-test-value-9",
          usage: undefined as never,
        };
      },
    };
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const { csrfCookie, csrfToken } = await csrfArtifacts(
      await app.request("/config/providers", { headers: { cookie: session } }),
    );
    const tested = await app.request("/config/providers/anthropic/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    const html = await tested.text();
    expect(html).not.toContain("sk-ant-test-value-9");
    expect(html).toContain("[redacted]");
    log.mockRestore();
  });

  it("refuses a provider test when no key is configured for it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    const opencode: OpenCodeLike = {
      async run() {
        throw new Error("must not be called");
      },
    };
    const { app } = testApp(
      {
        UI_PASSWORD: "hunter2",
        UI_SESSION_SECRET: "session-secret-for-tests",
        MODEL_CATALOG: "anthropic/claude-4.5-sonnet,openai/gpt-5",
      },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const { csrfCookie, csrfToken } = await csrfArtifacts(
      await app.request("/config/providers", { headers: { cookie: session } }),
    );
    const tested = await app.request("/config/providers/openai/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    expect(await tested.text()).toContain("No key configured for openai");
    log.mockRestore();
  });

  it("rate limits provider tests after five in a window", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const opencode: OpenCodeLike = {
      async run() {
        return { stdout: "ok", stderr: "", exitCode: 0, text: "ok", usage: undefined as never };
      },
    };
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "anthropic/claude-4.5-sonnet" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const post = async () => {
      const { csrfCookie, csrfToken } = await csrfArtifacts(
        await app.request("/config/providers", { headers: { cookie: session } }),
      );
      return app.request("/config/providers/anthropic/test", {
        method: "POST",
        headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: `csrf_token=${encodeURIComponent(csrfToken)}`,
      });
    };
    for (let i = 0; i < 5; i++) expect((await post()).status).toBe(303);
    const sixth = await post();
    expect(sixth.status).toBe(429);
    expect(await sixth.text()).toContain("Too many provider tests");
    log.mockRestore();
  });

  it("refuses the provider test when no model is known for it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-prov-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-test-value-9").ok).toBe(true);
    const opencode: OpenCodeLike = {
      async run() {
        throw new Error("should not run");
      },
    };
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { providerCredentials, opencode },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const tested = await app.request("/config/providers/anthropic/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    expect(await tested.text()).toContain("No model known for anthropic");
    log.mockRestore();
  });
});

describe("model discovery routes", () => {
  function modelsSpawn(models: string[], failWith?: Error) {
    const calls: string[][] = [];
    const fn = (bin: string, args: string[], _opts: { env: NodeJS.ProcessEnv }): ChildProcess => {
      calls.push([bin, ...args]);
      const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; stderr: PassThrough };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        if (failWith) {
          child.emit("error", failWith);
        } else {
          child.stdout.end(`${models.join("\n")}\n`);
          child.emit("close", 0);
        }
      });
      return child;
    };
    return { fn, calls };
  }

  it("merges discovered models into the profile editor model picker with key hints", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-models-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    expect(providerCredentials.set("anthropic", "sk-ant-some-key-value").ok).toBe(true);
    const spawnFake = modelsSpawn(["anthropic/claude-4.5-sonnet", "openai/gpt-4o"]);
    const modelDiscovery = new ModelDiscovery("opencode", {}, spawnFake.fn, 1000);
    await modelDiscovery.refresh();
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { providerCredentials, modelDiscovery },
    );
    const { session } = await loginSession(app);

    const page = await app.request("/config/profiles/new", { headers: { cookie: session } });
    const html = await page.text();
    expect(html).toContain('<span class="model-picker-group" role="presentation">anthropic</span>');
    expect(html).toContain('data-value="anthropic/claude-4.5-sonnet"');
    expect(html).toContain('anthropic/claude-4.5-sonnet · key configured');
    expect(html).toContain('<span class="model-picker-group" role="presentation">openai</span>');
    expect(html).toContain('data-value="openai/gpt-4o"');
    expect(html).toContain("2 models discovered");
    log.mockRestore();
  });

  it("offers only the approved catalog when MODEL_CATALOG is set", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const spawnFake = modelsSpawn(["anthropic/claude-4.5-sonnet"]);
    const modelDiscovery = new ModelDiscovery("opencode", {}, spawnFake.fn, 1000);
    await modelDiscovery.refresh();
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests", MODEL_CATALOG: "catalog/curated" },
      undefined,
      undefined,
      { modelDiscovery },
    );
    const { session } = await loginSession(app);

    const page = await app.request("/config/profiles/new", { headers: { cookie: session } });
    const html = await page.text();
    expect(html).toContain('<span class="model-picker-group" role="presentation">catalog</span>');
    expect(html).toContain('data-value="catalog/curated"');
    // Discovered models are not savable when a catalog is configured, so
    // the picker does not offer them.
    expect(html).not.toContain('data-value="anthropic/claude-4.5-sonnet"');
    expect(html).toContain("the picker offers the approved catalog only");
    log.mockRestore();
  });

  it("re-runs discovery on key save and lists models with a refresh button on /config/providers", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "maomao-models-"));
    const providerCredentials = new ProviderCredentialStore(join(dir, "opencode", "auth.json"), {});
    const spawnFake = modelsSpawn(["zai-coding-plan/glm-4.6", "anthropic/claude-4.5-sonnet"]);
    const modelDiscovery = new ModelDiscovery("opencode", {}, spawnFake.fn, 1000);
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { providerCredentials, modelDiscovery },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/providers", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const saved = await app.request("/config/providers/zai-coding-plan", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}&key=${encodeURIComponent("zai-test-key-1")}`,
    });
    expect(saved.status).toBe(303);
    // Saving the key re-ran `opencode models` automatically.
    expect(spawnFake.calls.length).toBe(1);

    const after = await app.request("/config/providers", { headers: { cookie: session } });
    const html = await after.text();
    expect(html).toContain('action="/config/models/refresh?next=providers"');
    expect(html).toContain('id="model-filter"');
    expect(html).toContain("<code>zai-coding-plan/glm-4.6</code>");
    expect(html).toContain("<code>anthropic/claude-4.5-sonnet</code>");
    // The zai group is badge-marked now that a key is stored.
    expect(html).toContain("key set");
    log.mockRestore();
  });

  it("refresh re-runs opencode models and redirects back with a notice", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const models = ["openai/gpt-4o"];
    const spawnFake = modelsSpawn(models);
    const modelDiscovery = new ModelDiscovery("opencode", {}, spawnFake.fn, 1000);
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { modelDiscovery },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    models.push("anthropic/claude-4.5-sonnet");
    // modelsSpawn captured the array reference, so the refresh sees the push.
    const refreshed = await app.request("/config/models/refresh", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(refreshed.status).toBe(303);
    expect(refreshed.headers.get("location")).toBe("/config/profiles/new?notice=models-refreshed");
    expect(spawnFake.calls).toEqual([["opencode", "models"]]);
    expect(modelDiscovery.snapshot().models).toEqual(["openai/gpt-4o", "anthropic/claude-4.5-sonnet"]);
    log.mockRestore();
  });

  it("surfaces a refresh failure as a failed-notice redirect and an editor note", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const spawnFake = modelsSpawn([], new Error("spawn opencode ENOENT"));
    const modelDiscovery = new ModelDiscovery("opencode", {}, spawnFake.fn, 1000);
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { modelDiscovery },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const refreshed = await app.request("/config/models/refresh", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(refreshed.status).toBe(303);
    expect(refreshed.headers.get("location")).toBe("/config/profiles/new?notice=models-refresh-failed");
    const after = await app.request("/config/profiles/new?notice=models-refresh-failed", { headers: { cookie: session } });
    const afterHtml = await after.text();
    expect(afterHtml).toContain("Model list refresh failed");
    expect(afterHtml).toContain("Live model discovery is unavailable");
    log.mockRestore();
  });
});

describe("config page IA", () => {
  const gateEnv = { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" };

  it("splits config into landing, profiles, draft-edit, and audit pages under a shared nav", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(gateEnv);
    const { session } = await loginSession(app);
    store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "octocat",
    });
    const draft = store.configs.listRevisions()[0]!;

    const landing = await (await app.request("/config", { headers: { cookie: session } })).text();
    expect(landing).toContain("Effective configuration");
    expect(landing).toContain('href="/config/profiles"');
    expect(landing).toContain('href="/health"');
    // The landing page has no write forms — every edit lives on its own page.
    expect(landing).not.toContain('name="csrf_token"');

    const profiles = await (await app.request("/config/profiles", { headers: { cookie: session } })).text();
    expect(profiles).toContain("Review profiles");
    expect(profiles).toContain(`href="/config/profiles/drafts/${draft.id}/edit"`);
    expect(profiles).not.toContain(`action="/config/drafts/${draft.id}"`);

    const edit = await app.request(`/config/profiles/drafts/${draft.id}/edit`, { headers: { cookie: session } });
    expect(edit.status).toBe(200);
    const editHtml = await edit.text();
    expect(editHtml).toContain(`action="/config/drafts/${draft.id}"`);
    expect(editHtml).toContain('name="expected_edit_seq"');

    const missing = await app.request("/config/profiles/drafts/999/edit", { headers: { cookie: session } });
    expect(missing.status).toBe(404);

    const audit = await (await app.request("/config/audit", { headers: { cookie: session } })).text();
    expect(audit).toContain("Configuration audit");
    expect(audit).toContain("draft_created");
    log.mockRestore();
  });

  it("renders the webhook deliveries log with ignored results and context", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(gateEnv);
    const { session } = await loginSession(app);
    store.claimWebhookDelivery("del-ignored", "pull_request", "ignored: ignored action edited", undefined, {
      repoFullName: "acme/widgets",
      action: "edited",
      actor: "octocat",
    });
    store.claimWebhookDelivery("del-ping", "ping", "ok: ping", { provider: "gitlab", instance: "gitlab.example" });
    // Payload-derived context is untrusted: it must be HTML-escaped in the table.
    store.claimWebhookDelivery("del-evil", "pull_request", "enqueued", undefined, {
      repoFullName: `<img src=x onerror=alert(1)>`,
      actor: `<script>alert(1)</script>`,
    });

    // A malformed cursor falls back to the first page rather than 500ing.
    expect((await app.request("/config/deliveries?before=abc", { headers: { cookie: session } })).status).toBe(200);

    const html = await (await app.request("/config/deliveries", { headers: { cookie: session } })).text();
    expect(html).toContain("Webhook deliveries");
    expect(html).toContain("ignored: ignored action edited");
    expect(html).toContain("pull_request · edited");
    expect(html).toContain("acme/widgets");
    expect(html).toContain("octocat");
    expect(html).toContain("ok: ping");
    expect(html).toContain("gitlab · gitlab.example");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<img src=x onerror");
    // The active settings side-nav entry is aria-current; siblings stay links.
    expect(html).toContain('href="/config/deliveries" aria-current="page"');
    expect(html).toContain('href="/config/audit"');

    // Keyset link appears once a page fills up.
    for (let index = 0; index < 50; index += 1) {
      store.claimWebhookDelivery(`flood-${index}`, "ping", "ok: ping");
    }
    const paged = await (await app.request("/config/deliveries", { headers: { cookie: session } })).text();
    expect(paged).toContain("Older deliveries");
    log.mockRestore();
  });

  it("duplicates a revision (active included) into a new draft and lands on its editor", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      {
        UI_SESSION_SECRET: "session-secret-for-tests",
        GITHUB_OAUTH_CLIENT_ID: "cid",
        GITHUB_OAUTH_CLIENT_SECRET: "csecret",
        MAOMAO_ADMIN_GITHUB_IDS: "1001",
        MAOMAO_PUBLIC_URL: "https://maomao.example",
      },
      undefined,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "system",
    });
    if ("error" in created) throw new Error(created.issues.join("; "));
    const source = created.revision;
    expect(store.configs.activateRevision(source.id, "system")).not.toHaveProperty("error");

    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { html, csrfCookie, csrfToken } = await csrfArtifacts(page);
    expect(html).toContain(`action="/config/revisions/${source.id}/duplicate"`);

    const dup = await app.request(`/config/revisions/${source.id}/duplicate`, {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(dup.status).toBe(303);
    const copy = store.configs.listRevisions().find((r) => r.name === "default-copy");
    expect(copy?.status).toBe("draft");
    expect(copy?.note).toContain(`#${source.id}`);
    expect(dup.headers.get("location")).toBe(`/config/profiles/drafts/${copy?.id}/edit`);

    // Duplicating again dedupes the name rather than colliding.
    const page2 = await app.request("/config/profiles", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    const dup2 = await app.request(`/config/revisions/${source.id}/duplicate`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(dup2.status).toBe(303);
    expect(store.configs.listRevisions().map((r) => r.name)).toContain("default-copy-2");

    const missing = await app.request("/config/revisions/999/duplicate", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(missing.status).toBe(404);
    log.mockRestore();
  });

  it("deactivates the active revision and discards a draft via the profiles page forms", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      {
        UI_SESSION_SECRET: "session-secret-for-tests",
        GITHUB_OAUTH_CLIENT_ID: "cid",
        GITHUB_OAUTH_CLIENT_SECRET: "csecret",
        MAOMAO_ADMIN_GITHUB_IDS: "1001",
        MAOMAO_PUBLIC_URL: "https://maomao.example",
      },
      undefined,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "system",
    });
    if ("error" in created) throw new Error(created.issues.join("; "));
    const active = created.revision;
    expect(store.configs.activateRevision(active.id, "system")).not.toHaveProperty("error");

    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { html, csrfCookie, csrfToken } = await csrfArtifacts(page);
    expect(html).toContain(`action="/config/revisions/${active.id}/deactivate"`);
    expect(html).toContain("In effect");

    const off = await app.request(`/config/revisions/${active.id}/deactivate`, {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(off.status).toBe(302);
    expect(off.headers.get("location")).toBe("/config/profiles?notice=deactivated");
    expect(store.configs.getActiveRevision("default")).toBeUndefined();
    expect(store.configs.getRevision(active.id)?.status).toBe("retired");

    const stray = store.configs.createDraft({
      definition: { name: "stray", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "system",
    });
    if ("error" in stray) throw new Error(stray.issues.join("; "));
    const page2 = await app.request("/config/profiles", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    expect(artifacts2.html).toContain(`action="/config/revisions/${stray.revision.id}/discard"`);
    const discard = await app.request(`/config/revisions/${stray.revision.id}/discard`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(discard.status).toBe(302);
    expect(discard.headers.get("location")).toBe("/config/profiles?notice=draft-discarded");
    expect(store.configs.getRevision(stray.revision.id)).toBeUndefined();

    // Deactivating a non-active revision is rejected.
    const again = await app.request(`/config/revisions/${active.id}/deactivate`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(again.status).toBe(400);
    log.mockRestore();
  });

  it("deletes a retired revision through the card's Delete form and audits it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      {
        UI_SESSION_SECRET: "session-secret-for-tests",
        GITHUB_OAUTH_CLIENT_ID: "cid",
        GITHUB_OAUTH_CLIENT_SECRET: "csecret",
        MAOMAO_ADMIN_GITHUB_IDS: "1001",
        MAOMAO_PUBLIC_URL: "https://maomao.example",
      },
      undefined,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const created = store.configs.createDraft({
      definition: {
        name: "default",
        reviewers: [{ role: "correctness" }],
        verifier: { model: "test/verifier", timeoutMs: 45_000 },
        minPublishableSeverity: "info",
      },
      createdBy: "system",
    });
    if ("error" in created) throw new Error(created.issues.join("; "));
    const revision = created.revision;
    store.configs.activateRevision(revision.id, "system");
    store.configs.deactivateRevision(revision.id, "system");

    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { html, csrfCookie, csrfToken } = await csrfArtifacts(page);
    // Retired card: Delete form present, verifier segment in the summary line.
    expect(html).toContain(`action="/config/revisions/${revision.id}/delete"`);
    expect(html).toContain("verifier test/verifier ≤ 45s");

    // Status guards: a draft must be discarded, an active revision deactivated.
    const draft = store.configs.createDraft({
      definition: { name: "guarded", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "system",
    });
    if ("error" in draft) throw new Error(draft.issues.join("; "));
    const draftDenied = await app.request(`/config/revisions/${draft.revision.id}/delete`, {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(draftDenied.status).toBe(400);
    expect(await draftDenied.text()).toContain("Discard drafts instead of deleting them");

    const active = store.configs.createDraft({
      definition: { name: "guarded", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "system",
    });
    if ("error" in active) throw new Error(active.issues.join("; "));
    expect(store.configs.activateRevision(active.revision.id, "system")).not.toHaveProperty("error");
    const page2 = await app.request("/config/profiles", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    const activeDenied = await app.request(`/config/revisions/${active.revision.id}/delete`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(activeDenied.status).toBe(400);
    expect(await activeDenied.text()).toContain("Deactivate the revision before deleting it");

    const deleted = await app.request(`/config/revisions/${revision.id}/delete`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(deleted.status).toBe(302);
    expect(deleted.headers.get("location")).toBe("/config/profiles?notice=revision-deleted");
    expect(store.configs.getRevision(revision.id)).toBeUndefined();
    const audit = store.configs.listAudit().find((entry) => entry.action === "revision_deleted");
    expect(audit?.revision_id).toBe(revision.id);
    expect(audit?.actor).toBe("octocat");
    log.mockRestore();
  });

  it("adds and removes repo routing rules and forks an active revision for editing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      {
        UI_SESSION_SECRET: "session-secret-for-tests",
        GITHUB_OAUTH_CLIENT_ID: "cid",
        GITHUB_OAUTH_CLIENT_SECRET: "csecret",
        MAOMAO_ADMIN_GITHUB_IDS: "1001",
        MAOMAO_PUBLIC_URL: "https://maomao.example",
      },
      undefined,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "system",
    });
    if ("error" in created) throw new Error(created.issues.join("; "));
    const active = created.revision;
    expect(store.configs.activateRevision(active.id, "system")).not.toHaveProperty("error");

    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { html, csrfCookie, csrfToken } = await csrfArtifacts(page);
    expect(html).toContain("Repo routing");
    expect(html).toContain('action="/config/routes"');
    // Active revisions get an Edit action that forks a same-named draft.
    expect(html).toContain(`action="/config/revisions/${active.id}/edit"`);

    const addRoute = await app.request("/config/routes", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}&pattern=${encodeURIComponent("acme/*")}&profile_name=default`,
    });
    expect(addRoute.status).toBe(302);
    expect(store.configs.resolveProfileForRepo("acme/widgets")?.id).toBe(active.id);
    expect(store.configs.resolveProfileForRepo("other/repo")?.id).toBe(active.id);

    const routeId = store.configs.listProfileRoutes()[0]!.id;
    const page2 = await app.request("/config/profiles", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    expect(artifacts2.html).toContain(`action="/config/routes/${routeId}/delete"`);
    expect(artifacts2.html).toContain("acme/*");

    const remove = await app.request(`/config/routes/${routeId}/delete`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(remove.status).toBe(302);
    expect(store.configs.listProfileRoutes()).toEqual([]);

    // Edit forks the active revision into a same-named draft and lands on its editor.
    const page3 = await app.request("/config/profiles", { headers: { cookie: session } });
    const artifacts3 = await csrfArtifacts(page3);
    const edit = await app.request(`/config/revisions/${active.id}/edit`, {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts3.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts3.csrfToken)}`,
    });
    expect(edit.status).toBe(303);
    const fork = store.configs.listRevisions().find((r) => r.status === "draft");
    expect(fork?.name).toBe("default");
    expect(edit.headers.get("location")).toBe(`/config/profiles/drafts/${fork?.id}/edit`);
    log.mockRestore();
  });

  it("creates, edits, and deletes custom roles and lets profiles reference them", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      {
        UI_SESSION_SECRET: "session-secret-for-tests",
        GITHUB_OAUTH_CLIENT_ID: "cid",
        GITHUB_OAUTH_CLIENT_SECRET: "csecret",
        MAOMAO_ADMIN_GITHUB_IDS: "1001",
        MAOMAO_PUBLIC_URL: "https://maomao.example",
      },
      undefined,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const page = await app.request("/config/prompts", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const cookie = `${session}; ${csrfCookie}`;

    // Create via POST /config/roles.
    const create = await app.request("/config/roles", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        role_slug: "go-reviewer",
        role_title: "Go reviewer",
        role_description: "Reviews Go diffs",
        role_prompt: "Check Go error handling and idioms.",
        role_model: "acme/go-model",
        role_timeout: "90",
      }).toString(),
    });
    expect(create.status).toBe(302);
    expect(create.headers.get("location")).toContain("notice=role-saved");
    expect(store.configs.getCustomRole("go-reviewer")?.timeout_ms).toBe(90000);

    // The role appears in the Custom roles section on the reviewers page and in the reviewer select options.
    const listed = await app.request("/config/prompts", { headers: { cookie: session } });
    const listedHtml = await listed.text();
    expect(listedHtml).toContain("go-reviewer");
    expect(listedHtml).toContain("edit_role=go-reviewer");
    expect(listedHtml).toContain("duplicate_role=go-reviewer");
    expect(listedHtml).toContain("duplicate_role=correctness");
    const newDraft = await app.request("/config/profiles/new", { headers: { cookie: session } });
    expect(await newDraft.text()).toContain("Go reviewer (custom)");

    // ?edit_role prefills the form in edit mode.
    const editPage = await app.request("/config/prompts?edit_role=go-reviewer", { headers: { cookie: session } });
    const editHtml = await editPage.text();
    expect(editHtml).toMatch(/name="role_slug"[^>]*value="go-reviewer"[^>]*readonly/);
    expect(editHtml).toContain('value="Go reviewer"');
    expect(editHtml).toContain("Save role");

    // ?duplicate_role prefills a copy: custom roles clone stored fields, built-ins clone the live body.
    const dupCustom = await app.request("/config/prompts?duplicate_role=go-reviewer", { headers: { cookie: session } });
    const dupCustomHtml = await dupCustom.text();
    expect(dupCustomHtml).toContain('value="go-reviewer-copy"');
    expect(dupCustomHtml).toContain('value="Copy of Go reviewer"');
    expect(dupCustomHtml).toContain("Check Go error handling and idioms.");
    expect(dupCustomHtml).toContain("Create role");
    const dupBuiltin = await app.request("/config/prompts?duplicate_role=correctness", { headers: { cookie: session } });
    const dupBuiltinHtml = await dupBuiltin.text();
    expect(dupBuiltinHtml).toContain('value="correctness-copy"');
    expect(dupBuiltinHtml).toMatch(/name="role_slug"[^>]*value="correctness-copy"(?![^>]*readonly)/);

    // Rejections: a built-in slug and a bad slug re-render with an error.
    const artifacts2 = await csrfArtifacts(await app.request("/config/prompts", { headers: { cookie: session } }));
    const collision = await app.request("/config/roles", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf_token: artifacts2.csrfToken,
        role_slug: "correctness",
        role_title: "Nope",
        role_prompt: "body",
      }).toString(),
    });
    expect(collision.status).toBe(400);
    expect(await collision.text()).toContain("built-in role");

    // A profile draft can reference the custom role; deleting is refused while it does.
    const draft = store.configs.createDraft({
      definition: { name: "go-profile", reviewers: [{ role: "go-reviewer" }], minPublishableSeverity: "info" },
      createdBy: "octocat",
    });
    expect("revision" in draft).toBe(true);
    const artifacts3 = await csrfArtifacts(await app.request("/config/prompts", { headers: { cookie: session } }));
    const refused = await app.request("/config/roles/go-reviewer/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts3.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts3.csrfToken)}`,
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("used by");
    if (!("revision" in draft)) return;
    store.configs.discardDraft(draft.revision.id, "octocat");

    // The structured profile form accepts the custom role (membership check).
    const artifacts4 = await csrfArtifacts(await app.request("/config/prompts", { headers: { cookie: session } }));
    const saveProfile = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts4.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        editor: "structured",
        action: "save",
        csrf_token: artifacts4.csrfToken,
        name: "go-checks",
        reviewer_count: "1",
        reviewer_role_0: "go-reviewer",
        min_severity: "info",
      }).toString(),
    });
    expect(saveProfile.status).toBe(302);
    expect(store.configs.listRevisions().find((row) => row.name === "go-checks")?.definition.reviewers).toEqual([
      { role: "go-reviewer" },
    ]);
    store.configs.discardDraft(store.configs.listRevisions().find((row) => row.name === "go-checks")!.id, "octocat");

    // With nothing referencing it, delete succeeds.
    const artifacts5 = await csrfArtifacts(await app.request("/config/prompts", { headers: { cookie: session } }));
    const remove = await app.request("/config/roles/go-reviewer/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts5.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts5.csrfToken)}`,
    });
    expect(remove.status).toBe(302);
    expect(remove.headers.get("location")).toContain("notice=role-deleted");
    expect(store.configs.getCustomRole("go-reviewer")).toBeUndefined();
    log.mockRestore();
  });
});

describe("prompt configuration routes", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  it("denies prompt writes to password-only sessions (no operator identity)", async () => {
    const { app, store } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });

    const page = await app.request("/login");
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const login = await app.request("/login", {
      method: "POST",
      headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=hunter2&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    const session = cookieFrom(login);
    const promptsPage = await app.request("/config/prompts", { headers: { cookie: session } });
    const pageArtifacts = await csrfArtifacts(promptsPage);
    expect(pageArtifacts.html).toContain("Composed built-in");
    expect(pageArtifacts.html).toContain("Composed template");

    const denied = await app.request("/config/prompts/drafts", {
      method: "POST",
      headers: { cookie: `${session}; ${pageArtifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `role_id=correctness&body=${encodeURIComponent("Focus: leaked secrets.")}&csrf_token=${encodeURIComponent(pageArtifacts.csrfToken)}`,
    });
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("operator GitHub OAuth identity");
    expect(store.prompts.listPromptRevisions()).toEqual([]);
  });

  it("requires an operator identity for prompt writes and records the actor", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));

    const start = await app.request("/login/github");
    const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);
    const promptsPage = await app.request("/config/prompts", { headers: { cookie: session } });
    const pageArtifacts = await csrfArtifacts(promptsPage);
    expect(pageArtifacts.html).toContain("Composed built-in");
    expect(pageArtifacts.html).toContain('data-stage="aggregator"');
    expect(pageArtifacts.html).toContain("You are Maomao&#39;s aggregator");

    const created = await app.request("/config/prompts/drafts", {
      method: "POST",
      headers: { cookie: `${session}; ${pageArtifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `role_id=correctness&body=${encodeURIComponent("Focus: leaked secrets.")}&csrf_token=${encodeURIComponent(pageArtifacts.csrfToken)}`,
    });
    expect(created.status).toBe(302);
    const revision = store.prompts.listPromptRevisions()[0];
    expect(revision?.created_by).toBe("octocat");
    if (!revision) throw new Error("prompt revision missing");
    store.prompts.activatePromptRevision(revision.id, "octocat");
    const activePage = await app.request("/config/prompts", { headers: { cookie: session } });
    const activeArtifacts = await csrfArtifacts(activePage);
    expect(activeArtifacts.html).toContain("Disable override");
    const disabled = await app.request(`/config/prompts/${revision.id}/deactivate`, {
      method: "POST",
      headers: {
        cookie: `${session}; ${activeArtifacts.csrfCookie}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `csrf_token=${encodeURIComponent(activeArtifacts.csrfToken)}`,
    });
    expect(disabled.status).toBe(302);
    expect(disabled.headers.get("location")).toContain("notice=deactivated");
    expect(store.prompts.getActivePrompt("correctness")).toBeUndefined();
    log.mockRestore();
  });

  it("evaluates a draft prompt against a fixture without any GitHub writes", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));

    const start = await app.request("/login/github");
    const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    const session = cookieFrom(callback);
    const promptsPage = await app.request("/config/prompts", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(promptsPage);

    const draft = store.prompts.createDraft({ roleId: "correctness", body: "Focus: leaked secrets.", createdBy: "octocat" });
    if (!("revision" in draft)) throw new Error("draft failed");
    const fixture = store.prompts.saveFixture({
      name: "leak",
      prMeta: { repo: "acme/widgets" },
      diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n x\n+console.log(secret);",
      expectations: [{ severity: "high" }],
      savedBy: "octocat",
      acknowledged: true,
    });
    if (!("fixture" in fixture)) throw new Error("fixture failed");

    const opencode: OpenCodeLike = {
      async run(input) {
        const text = JSON.stringify({
          schema_version: 1,
          reviewer: "correctness",
          verdict: "findings",
          findings: [
            { severity: "high", confidence: 0.9, category: "correctness", file: "a.ts", line: 2, summary: "secret logged", reason: "evidence" },
          ],
        });
        void input;
        return { stdout: text, stderr: "", exitCode: 0, text, usage: { cost: 0.01, totalTokens: 10, complete: true } };
      },
    };
    const evalApp = createApp({
      config: loadConfig(oauthEnv),
      store,
      queue: { enqueue() {}, abortMany() {} } as unknown as JobQueue,
      startedAt: Date.now(),
      oauthFetch: mockOauthFetch({ id: 1001, login: "octocat" }),
      opencode: opencode as unknown as OpenCodePort,
    });
    const evalStart = await evalApp.request("/login/github");
    const evalState = evalStart.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
    const evalCallback = await evalApp.request(`/login/github/callback?code=good-code&state=${evalState}`);
    const evalSession = cookieFrom(evalCallback);
    const evalPage = await evalApp.request("/config/prompts", { headers: { cookie: evalSession } });
    const evalArtifacts = await csrfArtifacts(evalPage);

    const evaluate = await evalApp.request("/config/prompts/evaluate", {
      method: "POST",
      headers: { cookie: `${evalSession}; ${evalArtifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `prompt_revision_id=${draft.revision.id}&fixture_id=${fixture.fixture.id}&model=test/model&csrf_token=${encodeURIComponent(evalArtifacts.csrfToken)}`,
    });
    expect(evaluate.status).toBe(302);
    const evaluation = store.prompts.listEvaluations()[0];
    expect(evaluation?.status).toBe("completed");
    log.mockRestore();
  });
});

describe("health scan routes", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function scanGithub(): ManualTriggerPort & Partial<GithubPort> {
    return {
      getRepoInstallation: async () => ({ installationId: 42, accountId: 1001 }),
      getRepository: async () => ({ id: 2002 }),
      getRepositoryHead: async () => ({ defaultBranch: "main", headSha: "head111head111head111head111head11111" }),
      getCommitDiff: async () => "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n x\n+console.log(secret);",
      listReviewThreads: async () => [],
      resolveReviewThread: async () => {},
      unresolveReviewThread: async () => {},
      getCollaboratorPermission: async () => "write",
      getInstallationToken: async () => "t",
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
  }

  async function operatorCsrf(app: ReturnType<typeof createApp>, session: string) {
    const scanPage = await app.request("/scan", { headers: { cookie: session } });
    expect(scanPage.status).toBe(200);
    const artifacts = await csrfArtifacts(scanPage);
    return { ...artifacts, html: artifacts.html };
  }

  /** Step 1 of the scan flow: POST the repo, returning the rendered confirmation page. */
  async function scanPreview(
    app: ReturnType<typeof createApp>,
    session: string,
    csrfCookie: string,
    csrfToken: string,
  ): Promise<string> {
    const preview = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(preview.status).toBe(200);
    return preview.text();
  }

  /** Step 2 of the scan flow: POST the confirmation fields shown on a preview page. */
  function confirmBody(html: string, csrfToken: string, overrides: Record<string, string> = {}): string {
    const fields = new URLSearchParams({
      repo: hiddenValue(html, "repo"),
      branch: hiddenValue(html, "branch"),
      sha: hiddenValue(html, "sha"),
      revision_id: hiddenValue(html, "revision_id"),
      csrf_token: csrfToken,
      ...overrides,
    });
    return fields.toString();
  }

  it("queues a scan only for operators, pinned to the confirmed head SHA", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));

    // Unauthenticated scan attempts are redirected to the login page by the session gate.
    const deniedGet = await app.request("/scan");
    expect(deniedGet.status).toBe(302);
    expect(deniedGet.headers.get("location")).toContain("/login");
    const denied = await app.request("/scan", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "repo=acme/widgets",
    });
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("/login");
    expect(store.listJobs()).toEqual([]);

    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    expect(page.html).toContain('href="/scan"'); // reachable from the operator menu

    // Step 1 shows the resolved branch + exact head SHA and enqueues nothing.
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);
    expect(previewHtml).toContain("Confirm repository health scan");
    expect(previewHtml).toContain("head111head111head111head111head11111");
    expect(hiddenValue(previewHtml, "branch")).toBe("main");
    expect(store.listJobs()).toEqual([]);

    // Step 2 (operator confirms the shown revision) enqueues one pinned scan. The
    // confirming fields are read back from the rendered form, not restated.
    const queued = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(queued.status).toBe(302);
    const job = store.listJobs()[0];
    expect(job.job_type).toBe("health_scan");
    expect(job.head_sha).toBe("head111head111head111head111head11111");
    expect(job.pr_number).toBe(0);
    log.mockRestore();
  });

  it("re-renders with a notice instead of enqueueing when the default branch moved after the operator confirmed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);

    // The operator sat on the confirmation page while the branch advanced: the
    // confirming POST still carries the SHA that was shown at preview time.
    const stale = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken, { sha: "oldsha" }),
    });
    expect(stale.status).toBe(200);
    const staleHtml = await stale.text();
    expect(staleHtml).toContain("moved since you confirmed");
    expect(staleHtml).toContain("oldsha");
    expect(hiddenValue(staleHtml, "sha")).toBe("head111head111head111head111head11111");
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
  });

  it("re-renders with a notice instead of enqueueing when only the confirmed branch name is stale", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);

    const stale = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken, { branch: "develop" }),
    });
    expect(stale.status).toBe(200);
    const staleHtml = await stale.text();
    expect(staleHtml).toContain("you confirmed (develop)");
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
  });

  it("shows the active revision's severity floor on the confirm page and snapshots the confirmed revision", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "high" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error("fixture draft rejected");
    const activated = store.configs.activateRevision(created.revision.id, "octocat");
    if ("error" in activated) throw new Error(`fixture activation failed: ${activated.error}`);
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);

    const preview = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(preview.status).toBe(200);
    const previewHtml = await preview.text();
    expect(previewHtml).toContain(">high<");
    expect(previewHtml).toContain(`<code>#${created.revision.id}</code>`);
    expect(hiddenValue(previewHtml, "revision_id")).toBe(String(created.revision.id));

    const queued = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(queued.status).toBe(302);
    expect(store.listJobs()[0]?.profile_revision_id).toBe(created.revision.id);
    log.mockRestore();
  });

  it("does not spend the scan rate budget when only rendering the confirmation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      { ...oauthEnv, REPO_RATE_LIMIT_PER_WINDOW: "1", REPO_RATE_WINDOW_MS: "3600000" },
      scanGithub(),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);

    // With a budget of 1, the confirm step can only succeed if the preview spent nothing.
    const preview = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(preview.status).toBe(200);
    const previewHtml = await preview.text();

    const queued = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(queued.status).toBe(302);
    expect(queued.headers.get("location")).toContain("scan-queued");
    expect(store.listJobs()).toHaveLength(1);
    log.mockRestore();
  });

  it("rescanning the same confirmed SHA reports exists without creating a second job", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);

    const first = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toContain("scan-queued");

    const duplicate = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(duplicate.status).toBe(302);
    expect(duplicate.headers.get("location")).toContain("notice=exists");
    expect(store.listJobs()).toHaveLength(1);
    log.mockRestore();
  });

  it("rate-limits scans with the same per-repository budget as manual reviews", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app, store } = testApp(
      { ...oauthEnv, REPO_RATE_LIMIT_PER_WINDOW: "1", REPO_RATE_WINDOW_MS: "3600000" },
      scanGithub(),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);

    const first = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(first.status).toBe(302);
    expect(store.listJobs()).toHaveLength(1);

    const second = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(second.status).toBe(429);
    expect(await second.text()).toContain("Rate limited");
    expect(store.listJobs()).toHaveLength(1);
    log.mockRestore();
    warn.mockRestore();
  });

  it("rejects a scan POST without a valid CSRF token before touching GitHub", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);

    const rejected = await app.request("/scan", {
      method: "POST",
      headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
      body: "repo=acme%2Fwidgets&branch=main&sha=head111head111head111head111head11111",
    });
    expect(rejected.status).toBe(403);
    expect(store.listJobs()).toEqual([]);
    warn.mockRestore();
  });

  it("rejects scans of repositories outside the account allowlist before any GitHub call but the installation lookup", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const github = scanGithub();
    let headCalls = 0;
    github.getRepositoryHead = async () => {
      headCalls += 1;
      return { defaultBranch: "main", headSha: "x" };
    };
    const { app, store } = testApp({ ...oauthEnv, ALLOWED_GITHUB_ACCOUNT_IDS: "999999" }, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);

    const denied = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(denied.status).toBe(403);
    expect(headCalls).toBe(0);
    expect(store.listJobs()).toEqual([]);
    warn.mockRestore();
  });

  it("rejects scans of repositories outside the repository allowlist before head resolution", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const github = scanGithub();
    let headCalls = 0;
    github.getRepositoryHead = async () => {
      headCalls += 1;
      return { defaultBranch: "main", headSha: "x" };
    };
    const { app, store } = testApp(
      { ...oauthEnv, ALLOWED_GITHUB_ACCOUNT_IDS: "1001", ALLOWED_GITHUB_REPOSITORY_IDS: "999999" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);

    const denied = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(denied.status).toBe(403);
    expect(headCalls).toBe(0);
    expect(store.listJobs()).toEqual([]);
    warn.mockRestore();
  });

  it("re-renders with a revision notice instead of enqueueing when the active revision changed after preview", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const activate = (definition: Record<string, unknown>) => {
      const created = store.configs.createDraft({ definition, createdBy: "octocat" });
      if ("error" in created) throw new Error("fixture draft rejected");
      const activated = store.configs.activateRevision(created.revision.id, "octocat");
      if ("error" in activated) throw new Error(`fixture activation failed: ${activated.error}`);
      return created.revision.id;
    };
    const oldRevisionId = activate({ name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "medium" });
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);
    expect(hiddenValue(previewHtml, "revision_id")).toBe(String(oldRevisionId));

    // The operator sat on the confirmation page while revision B was published.
    const newRevisionId = activate({ name: "default", reviewers: [{ role: "correctness" }, { role: "security" }], minPublishableSeverity: "high" });
    const stale = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken),
    });
    expect(stale.status).toBe(200);
    const staleHtml = await stale.text();
    expect(staleHtml).toContain("profile revision changed");
    expect(hiddenValue(staleHtml, "revision_id")).toBe(String(newRevisionId));
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
  });

  it("renders the incomplete-confirmation notice for a partially populated confirm POST", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, scanGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "medium" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error("fixture draft rejected");
    const activated = store.configs.activateRevision(created.revision.id, "octocat");
    if ("error" in activated) throw new Error(`fixture activation failed: ${activated.error}`);
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);

    // Correct revision id but no sha/branch: a confirmation attempt, not a preview.
    const partial = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&revision_id=${encodeURIComponent(hiddenValue(previewHtml, "revision_id"))}&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(partial.status).toBe(200);
    expect(await partial.text()).toContain("Confirmation incomplete");
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
  });

  it("returns 502 and enqueues nothing when GitHub yields a malformed repository id", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const github = scanGithub();
    github.getRepository = async () => ({ id: 0 });
    const { app, store } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);

    const preview = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(preview.status).toBe(502);
    expect(await preview.text()).toContain("Could not resolve a valid repository id");
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
    warn.mockRestore();
  });

  it("logs unexpected scan-start failures server-side and returns 400", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const github = scanGithub();
    github.getRepositoryHead = async () => {
      throw new Error("upstream exploded");
    };
    const { app, store } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);

    const failed = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(page.csrfToken)}`,
    });
    expect(failed.status).toBe(400);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("acme/widgets"));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("upstream exploded"));
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
    errorSpy.mockRestore();
  });

  it("does not spend the rate budget on a rejected (stale) confirmation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      { ...oauthEnv, REPO_RATE_LIMIT_PER_WINDOW: "1", REPO_RATE_WINDOW_MS: "3600000" },
      scanGithub(),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const session = await operatorSession(app);
    const page = await operatorCsrf(app, session);
    const previewHtml = await scanPreview(app, session, page.csrfCookie, page.csrfToken);

    // The stale confirm re-renders without recording a hit, so the operator's
    // corrective confirm still fits in the budget of 1.
    const stale = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(previewHtml, page.csrfToken, { sha: "oldsha" }),
    });
    expect(stale.status).toBe(200);

    const retryHtml = await stale.text();
    const corrective = await app.request("/scan", {
      method: "POST",
      headers: { cookie: `${session}; ${page.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: confirmBody(retryHtml, page.csrfToken),
    });
    expect(corrective.status).toBe(302);
    expect(corrective.headers.get("location")).toContain("scan-queued");
    expect(store.listJobs()).toHaveLength(1);
    log.mockRestore();
  });
});

describe("repo brief routes (issue #88)", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };
  const RESOLVED_SHA = "c0ffee00000000000000000000000000000bad";

  function briefGithub(): ManualTriggerPort & Partial<GithubPort> {
    return {
      getRepoInstallation: async () => ({ installationId: 42, accountId: 1001 }),
      getRepository: async () => ({ id: 2002 }),
      getRepositoryHead: async () => ({ defaultBranch: "main", headSha: RESOLVED_SHA }),
      getCommit: async (_installationId: number, _owner: string, _repo: string, ref: string) => {
        if (ref === "5f3aa1c" || ref === "main" || ref === RESOLVED_SHA) return { sha: RESOLVED_SHA, message: "commit msg" };
        throw Object.assign(new Error(`Not Found - ${ref}`), { status: 404 });
      },
      listReviewThreads: async () => [],
      resolveReviewThread: async () => {},
      unresolveReviewThread: async () => {},
      getCollaboratorPermission: async () => "write",
      getInstallationToken: async () => "t",
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
  }

  async function operatorBriefCsrf(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/brief", { headers: { cookie: session } });
    const artifacts = await csrfArtifacts(page);
    return { session, ...artifacts, html: artifacts.html };
  }

  function briefConfirmBody(html: string, csrfToken: string, overrides: Record<string, string> = {}): string {
    return new URLSearchParams({
      repo: hiddenValue(html, "repo"),
      ref: hiddenValue(html, "ref"),
      sha: hiddenValue(html, "sha"),
      model: hiddenValue(html, "model"),
      csrf_token: csrfToken,
      ...overrides,
    }).toString();
  }

  it("shows the start page only to operators and enqueues one job for the confirmed SHA", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));

    const deniedGet = await app.request("/brief");
    expect(deniedGet.status).toBe(302);
    expect(deniedGet.headers.get("location")).toContain("/login");
    const denied = await app.request("/brief", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "repo=acme/widgets&ref=5f3aa1c",
    });
    expect(denied.status).toBe(302);
    expect(store.listJobs()).toEqual([]);

    const { session, csrfCookie, csrfToken, html } = await operatorBriefCsrf(app);
    expect(html).toContain("What this SHA holds.");
    expect(html).toContain('href="/brief"'); // reachable from the operator menu

    // Step 1 resolves the typed ref to an exact SHA and shows the confirmation.
    const preview = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=5f3aa1c&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(preview.status).toBe(200);
    const previewHtml = await preview.text();
    expect(previewHtml).toContain("Confirm repo brief");
    expect(previewHtml).toContain(RESOLVED_SHA);
    expect(hiddenValue(previewHtml, "ref")).toBe("5f3aa1c");
    expect(store.listJobs()).toEqual([]);

    // Step 2 confirms and enqueues the job, pinned to the resolved SHA.
    const queued = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: briefConfirmBody(previewHtml, csrfToken),
    });
    expect(queued.status).toBe(302);
    expect(queued.headers.get("location")).toContain("brief-queued");
    const job = store.listJobs()[0]!;
    expect(job.job_type).toBe("repo_brief");
    expect(job.head_sha).toBe(RESOLVED_SHA);
    expect(job.pr_number).toBe(0);
    expect(store.listReviewerRuns(job.id)[0]?.role).toBe("repo_brief");
    log.mockRestore();
  });

  it("carries a model override from the picker through confirm into the run", async () => {
    const { app, store } = testApp(
      { ...oauthEnv, MODEL_CATALOG: "opencode/big-pickle,anthropic/claude-sonnet-4" },
      briefGithub(),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const { session, csrfCookie, csrfToken, html } = await operatorBriefCsrf(app);
    expect(html).toContain("data-model-picker");
    expect(html).toContain('name="model"');

    const preview = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=main&model=opencode%2Fbig-pickle&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    const previewHtml = await preview.text();
    expect(hiddenValue(previewHtml, "model")).toBe("opencode/big-pickle");
    expect(previewHtml).toContain("opencode/big-pickle"); // shown as the confirmed model

    const queued = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: briefConfirmBody(previewHtml, csrfToken),
    });
    expect(queued.status).toBe(302);
    const job = store.listJobs()[0]!;
    expect(store.listReviewerRuns(job.id)[0]?.model).toBe("opencode/big-pickle");
  });

  it("falls back to the default branch head when no ref is typed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);
    const preview = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    const previewHtml = await preview.text();
    expect(hiddenValue(previewHtml, "ref")).toBe("main");
    expect(hiddenValue(previewHtml, "sha")).toBe(RESOLVED_SHA);
    const queued = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: briefConfirmBody(previewHtml, csrfToken),
    });
    expect(queued.status).toBe(302);
    expect(store.listJobs()[0]?.job_type).toBe("repo_brief");
    log.mockRestore();
  });

  it("re-renders the confirmation with a notice when the ref moved since it was shown", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const github = briefGithub();
    github.getCommit = async () => ({ sha: "newsha".repeat(5), message: "moved" });
    const { app, store } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);
    const confirm = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=main&sha=${RESOLVED_SHA}&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(confirm.status).toBe(200);
    const confirmHtml = await confirm.text();
    expect(confirmHtml).toContain("changed since you confirmed");
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
  });

  it("shows no warning on the first confirm render for a typed ref, only for a partial confirm", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);

    // Step 1 with a typed ref submits no `sha` field — a preview, not a
    // confirmation attempt — so the page renders without the warn banner.
    const preview = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=main&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    const previewHtml = await preview.text();
    expect(previewHtml).toContain("Confirm repo brief");
    expect(previewHtml).not.toContain("Confirmation incomplete");

    // A confirm POST that carried a `sha` field but left it blank did attempt
    // a confirmation, so the warning applies.
    const partial = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=main&sha=&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(await partial.text()).toContain("Confirmation incomplete");
    expect(store.listJobs()).toEqual([]);
    log.mockRestore();
  });

  it("rejects an unresolvable ref with a plain-language error", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);
    const res = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=nosuchref&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("to a commit in acme/widgets");
    log.mockRestore();
  });

  it("surfaces a GitHub failure as itself instead of blaming the ref", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const github = briefGithub();
    github.getCommit = async () => {
      throw Object.assign(new Error("upstream boom"), { status: 500 });
    };
    const { app } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);
    const res = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&ref=main&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("upstream boom");
    expect(html).not.toContain("to a commit");
    log.mockRestore();
    err.mockRestore();
  });

  it("lets a brief coexist with a scan on the same repo and SHA", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 42,
      githubAccountId: 1001,
      githubRepositoryId: 2002,
      prNumber: 0,
      prTitle: "Repository health scan (main)",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: RESOLVED_SHA,
      headSha: RESOLVED_SHA,
      baseRef: "main",
      headRef: "main",
      jobType: "health_scan",
      reviewers: [],
    });
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);
    const preview = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    const previewHtml = await preview.text();
    const queued = await app.request("/brief", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: briefConfirmBody(previewHtml, csrfToken),
    });
    expect(queued.status).toBe(302);
    expect(queued.headers.get("location")).toContain("brief-queued"); // not "exists": the scan row must not collide
    expect(store.listJobs()).toHaveLength(2);
    log.mockRestore();
  });

  it("renders the in-job brief tab: TOC rows and a section fragment", async () => {
    const { app, store } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const created = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 42,
      githubAccountId: 1001,
      githubRepositoryId: 2002,
      prNumber: 0,
      prTitle: "Repo brief (main)",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: RESOLVED_SHA,
      headSha: RESOLVED_SHA,
      baseRef: "main",
      headRef: "main",
      jobType: "repo_brief",
      reviewers: [{ role: "repo_brief", title: "Repo brief" }],
    });
    const payload = {
      schema_version: 1,
      kind: "repo_brief",
      repo: "acme/widgets",
      sha: RESOLVED_SHA,
      generated_at: "2026-01-01T00:00:00.000Z",
      summary: "what this tree holds",
      served_from_cache: true,
      sections: [
        { title: "Entry", path: "src/a.ts", summary: "entry point", startLine: 1, endLine: 3, fragment: "line1\nline2\nline3" },
        { title: "Readme", path: "README.md", summary: "docs", startLine: null, endLine: null, fragment: "# widgets" },
      ],
    };
    store.patchJob(created.job.id, { brief_json: JSON.stringify(payload) });
    store.setJobState(created.job.id, "completed", { finished_at: new Date().toISOString() });

    const denied = await app.request(`/jobs/${created.job.id}/brief`);
    expect(denied.status).toBe(302);

    const { session } = await operatorBriefCsrf(app);
    const toc = await app.request(`/jobs/${created.job.id}/brief`, { headers: { cookie: session } });
    expect(toc.status).toBe(200);
    const tocHtml = await toc.text();
    expect(tocHtml).toContain(`Repo brief · acme/widgets @ ${RESOLVED_SHA.slice(0, 12)}`);
    expect(tocHtml).toContain(`href="/jobs/${created.job.id}/brief?section=0"`);
    expect(tocHtml).toContain("entry point");
    expect(tocHtml).toContain("Served from the repo brief cache");

    const section = await app.request(`/jobs/${created.job.id}/brief?section=0`, { headers: { cookie: session } });
    const sectionHtml = await section.text();
    expect(sectionHtml).toContain("src/a.ts");
    expect(sectionHtml).toContain("line1");

    // An out-of-range section index falls back to the TOC rather than crashing.
    const outOfRange = await app.request(`/jobs/${created.job.id}/brief?section=9`, { headers: { cookie: session } });
    expect(outOfRange.status).toBe(200);
    expect(await outOfRange.text()).toContain("Entry");

    // A non-brief job has no brief tab.
    const other = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 42,
      githubAccountId: 1001,
      githubRepositoryId: 2002,
      prNumber: 7,
      prTitle: "pr",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "f",
      reviewers: [],
    });
    const missing = await app.request(`/jobs/${other.job.id}/brief`, { headers: { cookie: session } });
    expect(missing.status).toBe(404);
  });

  it("gives every confirmed brief its own job — identical repeats are not deduped (issue #89)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, briefGithub(), mockOauthFetch({ id: 1001, login: "octocat" }));
    const { session, csrfCookie, csrfToken } = await operatorBriefCsrf(app);

    for (let i = 0; i < 2; i += 1) {
      const preview = await app.request("/brief", {
        method: "POST",
        headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: `repo=acme%2Fwidgets&csrf_token=${encodeURIComponent(csrfToken)}`,
      });
      const queued = await app.request("/brief", {
        method: "POST",
        headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: briefConfirmBody(await preview.text(), csrfToken),
      });
      expect(queued.status).toBe(302);
      expect(queued.headers.get("location")).toContain("brief-queued");
    }

    const jobs = store.listJobs();
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map((job) => job.id)).size).toBe(2);
    expect(jobs.every((job) => job.job_type === "repo_brief")).toBe(true);
    log.mockRestore();
  });
});

describe("scan issue creation", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };
  const HEAD = "head111head111head111head111head11111";

  function seedScan(
    store: JobStore,
    options: { confidence?: number; agreed?: string[]; body?: string; diffHunk?: string; currentPath?: string; second?: boolean } = {},
  ): { jobId: number; fingerprints: string[] } {
    const findings = [
      {
        severity: "high",
        confidence: options.confidence ?? 0.9,
        category: "correctness",
        file: "a.ts",
        line: 2,
        summary: "secret logged",
        body: options.body ?? "evidence here",
        reviewers_agreed: options.agreed ?? ["correctness", "security"],
      },
    ];
    if (options.second) {
      findings.push({
        severity: "medium",
        confidence: 0.85,
        category: "correctness",
        file: "b.ts",
        line: 5,
        summary: "unbounded retry loop",
        body: "can spin forever",
        reviewers_agreed: ["correctness", "security"],
      });
    }
    const fingerprints = findings.map((finding) => fingerprintFinding(finding));
    const created = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 42,
      githubAccountId: 1001,
      githubRepositoryId: 2002,
      prNumber: 0,
      prTitle: "Repository health scan (main)",
      prBody: "",
      prHtmlUrl: "https://github.com/acme/widgets",
      prAuthor: "dev",
      baseSha: "s",
      headSha: HEAD,
      baseRef: "main",
      headRef: "main",
      jobType: "health_scan",
      reviewers: [],
    });
    store.patchJob(created.job.id, {
      aggregator_normalized: JSON.stringify({ schema_version: 1, verdict: "comment", summary: "scan aggregation", findings }),
    });
    store.setJobState(created.job.id, "completed", { finished_at: new Date().toISOString() });
    findings.forEach((finding, index) => {
      store.upsertFinding({
        repoFullName: "acme/widgets",
        prNumber: 0,
        fingerprint: fingerprints[index],
        status: "open",
        reviewedSha: HEAD,
        currentSha: HEAD,
        originalPath: index === 0 ? options.currentPath ?? finding.file : finding.file,
        originalLine: finding.line,
        currentPath: index === 0 ? options.currentPath ?? finding.file : finding.file,
        currentLine: finding.line,
        category: finding.category,
        summary: finding.summary,
        body: finding.body,
        severity: finding.severity,
        confidence: finding.confidence,
        diffHunk: index === 0 ? options.diffHunk : undefined,
        lastJobId: created.job.id,
      });
    });
    return { jobId: created.job.id, fingerprints };
  }

  function issueGithub(created: Array<{ title: string; body: string }>): ManualTriggerPort & Partial<GithubPort> {
    return {
      getRepoInstallation: async () => ({ installationId: 42, accountId: 1001 }),
      getRepository: async () => ({ id: 2002 }),
      listReviewThreads: async () => [],
      resolveReviewThread: async () => {},
      unresolveReviewThread: async () => {},
      getCollaboratorPermission: async () => "write",
      listOpenIssuesByMarker: async () => [],
      searchOpenIssues: async () => [],
      createIssue: async (_installationId: number, _owner: string, _repo: string, title: string, body: string) => {
        created.push({ title, body });
        return { number: 100 + created.length, url: `https://github.com/acme/widgets/issues/${100 + created.length}` };
      },
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
  }

  function issuePostBody(jobId: number, fingerprints: string[], csrfToken: string): string {
    const params = new URLSearchParams({ job_id: String(jobId), csrf_token: csrfToken });
    for (const fingerprint of fingerprints) params.append("fp[]", fingerprint);
    return params.toString();
  }

  async function operatorWithCsrf(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const scanPage = await app.request("/scan", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(scanPage);
    return { session, csrfCookie, csrfToken };
  }

  it("blocks issue creation entirely while the capability is disabled", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);
    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `job_id=${seeded.jobId}&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("GITHUB_ISSUE_CREATION_ENABLED=false");
    log.mockRestore();
  });

  it("previews the proposed issue with the exact body, dedup state, and likely human duplicates", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    github.searchOpenIssues = async () => [
      { number: 7, title: "secret logged in handler", url: "https://github.com/acme/widgets/issues/7" },
    ];
    const { app, store } = testApp({ ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" }, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const preview = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(preview.status).toBe(200);
    const html = await preview.text();
    expect(html).toContain("Preview GitHub issues");
    expect(html).toContain("[maomao] HIGH: secret logged");
    expect(html).toContain("maomao-scan-issue");
    expect(html).toContain("Reviewed SHA");
    expect(html).toContain("Issues: write");
    expect(html).toContain("secret logged in handler"); // surfaced, never modified
    expect(created).toHaveLength(0); // preview never publishes
    log.mockRestore();
  });

  it("creates deduplicated issues with the hidden marker and records provenance", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { diffHunk: "+console.log(secret);" });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    if (res.status !== 302) {
      throw new Error(`unexpected status ${res.status}; alert=${(await res.text()).match(/role="alert">([^<]*)/)?.[1]}`);
    }
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("issues-created");
    expect(created).toHaveLength(1);
    expect(created[0].title).toContain("[maomao] HIGH:");
    expect(created[0].body).toContain(`maomao-scan-issue ${seeded.fingerprints[0]} @ ${HEAD}`);
    expect(created[0].body).toContain(HEAD);
    expect(created[0].body).toContain("```diff");
    const recorded = store.listScanIssues(seeded.jobId)[0];
    expect(recorded?.issue_number).toBe(101);

    // Retry skips the already-created issue entirely.
    const retry = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(retry.status).toBe(302);
    expect(created).toHaveLength(1);
    log.mockRestore();
  });

  it("refuses to publish findings below the confidence and consensus publication bar", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { confidence: 0.4, agreed: ["correctness"] });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("publication bar");
    expect(created).toHaveLength(0);
    log.mockRestore();
    warn.mockRestore();
  });

  it("rejects selected fingerprints that do not belong to the scan", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, ["bogusfingerprint1"], csrfToken),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("do not belong to this scan");
    expect(created).toHaveLength(0);
    log.mockRestore();
  });

  it("denies issue creation when every selected finding references a path outside the checkout", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { currentPath: "/etc/hostname" });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("withheld");
    expect(created).toHaveLength(0);
    expect(store.listLogs(seeded.jobId).map((row) => row.message).join("\n")).toContain(
      "Withholding finding",
    );
    log.mockRestore();
  });

  it("creates the path-safe finding's issue while withholding the out-of-checkout one", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { currentPath: "/etc/hostname", second: true });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, seeded.fingerprints, csrfToken),
    });
    expect(res.status).toBe(302);
    // Only the in-repo finding ("unbounded retry loop", b.ts) becomes an issue.
    expect(created).toHaveLength(1);
    expect(created[0].title).toContain("unbounded retry loop");
    expect(created[0].body).not.toContain("/etc/hostname");
    expect(store.listLogs(seeded.jobId).map((row) => row.message).join("\n")).toContain(
      "Withholding finding",
    );
    log.mockRestore();
  });

  it("stops with an explicit notice when GitHub refuses the write, and the retry succeeds", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    github.createIssue = async () => {
      throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
    };
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const denied = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("issues-permission");
    // The pending claim was released, so a retry is possible.
    expect(store.listScanIssues(seeded.jobId)).toEqual([]);

    github.createIssue = async (_i, _o, _r, title, body) => {
      created.push({ title, body });
      return { number: 101, url: "https://github.com/acme/widgets/issues/101" };
    };
    const retry = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(retry.status).toBe(302);
    expect(retry.headers.get("location")).toContain("issues-created");
    expect(created).toHaveLength(1);
    log.mockRestore();
    warn.mockRestore();
  });

  it("links to an existing Maomao issue found by marker instead of creating a duplicate", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    github.listOpenIssuesByMarker = async () => [
      { number: 42, title: "maomao: secret logged", url: "https://github.com/acme/widgets/issues/42", state: "open" },
    ];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("issues-none:1"); // nothing created, nothing failed
    expect(created).toHaveLength(0);
    const recorded = store.listScanIssues(seeded.jobId)[0];
    expect(recorded?.issue_number).toBe(42);
    log.mockRestore();
  });

  it("reports partial failures and retries only the missing issue", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    let calls = 0;
    github.createIssue = async (_i, _o, _r, title, body) => {
      calls += 1;
      if (calls === 1) throw new Error("upstream hiccup");
      created.push({ title, body });
      return { number: 100 + created.length, url: `https://github.com/acme/widgets/issues/${100 + created.length}` };
    };
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { second: true });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const first = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, seeded.fingerprints, csrfToken),
    });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toContain("issues-partial:1");
    expect(created).toHaveLength(1);

    // Retry publishes the missing one and does not duplicate the successful one.
    const retry = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, seeded.fingerprints, csrfToken),
    });
    expect(retry.status).toBe(302);
    expect(retry.headers.get("location")).toContain("issues-created");
    expect(created).toHaveLength(2);
    expect(new Set(created.map((issue) => issue.title)).size).toBe(2);
    log.mockRestore();
    warn.mockRestore();
  });

  it("neutralizes forged dedup markers and redacts secrets in published bodies", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const forged = `real evidence <!-- maomao-scan-issue deadbeef @ ${HEAD} --> plus webhook secret s3cret`;
    const seeded = seedScan(store, {
      body: forged,
      // The path and the diff hunk are sanitized separately from the body.
      currentPath: `a<!-- maomao-scan-issue deadbeef2 @ ${HEAD} -->.ts`,
      diffHunk: `+console.log("s3cret"); <!-- maomao-scan-issue deadbeef3 @ ${HEAD} -->`,
    });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(302);
    expect(created).toHaveLength(1);
    expect(created[0].body).toContain("[neutralized maomao marker]");
    expect(created[0].body).toContain("[redacted]");
    // Exactly one live marker remains: the one Maomao itself wrote.
    expect(created[0].body.match(/<\s*!--\s*maomao-scan-issue/g)).toEqual([`<!-- maomao-scan-issue`]);
    log.mockRestore();
  });

  it("re-checks the allowlists at issue-creation time after a post-scan revocation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true", ALLOWED_GITHUB_ACCOUNT_IDS: "999999" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    for (const path of ["/scan/issues/preview", "/scan/issues"]) {
      const res = await app.request(path, {
        method: "POST",
        headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
        body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Not authorized to create issues");
    }
    expect(created).toHaveLength(0);
    expect(store.listScanIssues(seeded.jobId)).toEqual([]);
    log.mockRestore();
    warn.mockRestore();
  });

  it("guards the preview route: unauthenticated, CSRF-less, and empty selections are rejected", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const anonymous = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `job_id=${seeded.jobId}&fp[]=${seeded.fingerprints[0]}`,
    });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toContain("/login");

    const csrfLess = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
      body: `job_id=${seeded.jobId}&fp[]=${seeded.fingerprints[0]}`,
    });
    expect(csrfLess.status).toBe(403);

    const empty = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `job_id=${seeded.jobId}&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(empty.status).toBe(403);
    expect(await empty.text()).toContain("Select at least one finding to preview");
    expect(created).toHaveLength(0);
    log.mockRestore();
    warn.mockRestore();
  });

  it("still renders the preview when the best-effort GitHub checks fail", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    github.listOpenIssuesByMarker = async () => {
      throw new Error("installation suspended");
    };
    github.searchOpenIssues = async () => {
      throw new Error("secondary rate limit");
    };
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const preview = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(preview.status).toBe(200);
    const html = await preview.text();
    expect(html).toContain("[maomao] HIGH: secret logged");
    expect(html).toContain("Remote dedup check failed");
    // The failures are visible in the job log, not just swallowed.
    expect(store.listLogs(seeded.jobId).some((entry) => entry.message.includes("Remote dedup check failed"))).toBe(true);
    log.mockRestore();
    warn.mockRestore();
  });

  it("renders the finding-selection form on a completed scan's job page", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub([]),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { confidence: 0.4, agreed: ["correctness"], second: true });
    const session = await operatorSession(app);

    const jobPage = await app.request(`/jobs/${seeded.jobId}`, { headers: { cookie: session } });
    expect(jobPage.status).toBe(200);
    const html = await jobPage.text();
    expect(html).toContain('action="/scan/issues/preview"');
    // The speculative first finding is visible but not offerable; the second is preselected.
    expect(html).toContain(`value="${seeded.fingerprints[0]}" disabled`);
    expect(html).toContain(`value="${seeded.fingerprints[1]}" checked`);
    expect(html).toContain("Not offered:");
    log.mockRestore();
  });

  it("logs dropped findings when a crafted POST mixes worthy and unworthy selections", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store, { confidence: 0.4, agreed: ["correctness"], second: true });
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, seeded.fingerprints, csrfToken),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("issues-created");
    expect(created).toHaveLength(1); // only the worthy one
    const dropLog = store.listLogs(seeded.jobId).find((entry) => entry.message.includes("below the publication bar"));
    expect(dropLog).toBeDefined();
    log.mockRestore();
    warn.mockRestore();
  });

  it("treats an in-flight pending claim as skipped without fake success", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    // Simulate a claim left behind by a crashed run: pending, issue_number 0.
    expect(store.claimScanIssue({ jobId: seeded.jobId, repoFullName: "acme/widgets", fingerprint: seeded.fingerprints[0], title: "pending" })).toBe(true);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const preview = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain("claim for this finding is already in flight");

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("issues-none:1"); // not "created"
    expect(created).toHaveLength(0);
    log.mockRestore();
  });

  it("submits the rendered job-page form end-to-end (job_id included)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const jobPage = await app.request(`/jobs/${seeded.jobId}`, { headers: { cookie: session } });
    const html = await jobPage.text();
    // Submit exactly what the rendered form carries: job_id, checked fingerprints, CSRF.
    const params = new URLSearchParams({
      job_id: hiddenValue(html, "job_id"),
      csrf_token: csrfToken,
    });
    params.append("fp[]", seeded.fingerprints[0]);
    const preview = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain("[maomao] HIGH: secret logged");
    expect(created).toHaveLength(0);
    log.mockRestore();
  });

  it("preview shows a remote marker hit as skipped and excludes it from the confirm form", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    github.listOpenIssuesByMarker = async () => [
      { number: 42, title: "maomao: secret logged", url: "https://github.com/acme/widgets/issues/42", state: "open" },
    ];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const preview = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(preview.status).toBe(200);
    const html = await preview.text();
    expect(html).toContain("an existing Maomao issue already tracks this finding");
    expect(html).toContain("Nothing left to publish");
    expect(html).not.toContain(`name="fp[]" value="${seeded.fingerprints[0]}"`);
    expect(created).toHaveLength(0);
    log.mockRestore();
  });

  it("preview rejects fingerprints that do not belong to the scan", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const preview = await app.request("/scan/issues/preview", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, ["bogusfingerprint1"], csrfToken),
    });
    expect(preview.status).toBe(403);
    expect(await preview.text()).toContain("do not belong to this scan");
    expect(created).toHaveLength(0);
    log.mockRestore();
  });

  it("never counts a provenance-recording failure as a failed creation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);
    const recordSpy = vi.spyOn(store, "recordScanIssue").mockImplementationOnce(() => {
      throw new Error("db busy");
    });

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("issues-created"); // the issue exists on GitHub
    expect(created).toHaveLength(1);
    expect(store.listLogs(seeded.jobId).some((entry) => entry.message.includes("provenance recording failed"))).toBe(true);
    recordSpy.mockRestore();
    log.mockRestore();
    warn.mockRestore();
  });

  it("treats primary rate-limit 403s as transient failures, not permission denials", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const github = issueGithub(created);
    github.createIssue = async () => {
      throw Object.assign(new Error("API rate limit exceeded for installation"), { status: 403 });
    };
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      github,
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(302);
    // Retryable partial failure, not the permission-stop notice.
    expect(res.headers.get("location")).toContain("issues-partial:1");
    expect(res.headers.get("location")).not.toContain("issues-permission");
    expect(store.listScanIssues(seeded.jobId)).toEqual([]); // claim released for the retry
    log.mockRestore();
    warn.mockRestore();
  });

  it("keeps a credential-free audit trail of every resulting issue", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const created: Array<{ title: string; body: string }> = [];
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub(created),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const { session, csrfCookie, csrfToken } = await operatorWithCsrf(app);

    const res = await app.request("/scan/issues", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: issuePostBody(seeded.jobId, [seeded.fingerprints[0]], csrfToken),
    });
    expect(res.status).toBe(302);

    // Per-issue log line ties the issue to the finding fingerprint; the summary
    // line names the actor. Neither contains credentials.
    const messages = store.listLogs(seeded.jobId).map((entry) => entry.message);
    expect(messages.some((message) => message.includes("Created issue #101") && message.includes(seeded.fingerprints[0]))).toBe(true);
    expect(messages.some((message) => message.includes("Issue creation by octocat"))).toBe(true);

    // The job page shows the resulting issues with their fingerprints.
    const jobPage = await app.request(`/jobs/${seeded.jobId}`, { headers: { cookie: session } });
    expect(jobPage.status).toBe(200);
    const html = await jobPage.text();
    expect(html).toContain("GitHub issues from this scan");
    expect(html).toContain('href="https://github.com/acme/widgets/issues/101"');
    expect(html).toContain(seeded.fingerprints[0]);
    log.mockRestore();
  });

  it("renders the permission-denied notice on the job page", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(
      { ...oauthEnv, GITHUB_ISSUE_CREATION_ENABLED: "true" },
      issueGithub([]),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    const seeded = seedScan(store);
    const session = await operatorSession(app);
    const page = await app.request(`/jobs/${seeded.jobId}?notice=issues-permission`, { headers: { cookie: session } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Issues: write permission");
    log.mockRestore();
  });
});

describe("pierre diffs vendor asset", () => {
  it("404s when the bundle has not been built, leaving the no-JS fallback", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const emptyDir = mkdtempSync(join(tmpdir(), "maomao-vendor-"));
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { vendorAssetsDir: emptyDir },
    );
    const missing = await app.request("/assets/vendor/pierre-diffs.js");
    expect(missing.status).toBe(404);
    const guided = await app.request("/assets/guided.js");
    expect(guided.status).toBe(404);
  });

  it("serves a bundle placed into the vendor directory (fixture, not cwd dist)", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const vendorDir = mkdtempSync(join(tmpdir(), "maomao-vendor-"));
    writeFileSync(join(vendorDir, "pierre-diffs.js"), "globalThis.__maomaoPierre = { enhance() {} };");
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { vendorAssetsDir: vendorDir },
    );
    const res = await app.request("/assets/vendor/pierre-diffs.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(await res.text()).toContain("__maomaoPierre");
  });
});

describe("scan repository typeahead", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function typeaheadGithub(calls: { installations: number; repositories: number }): ManualTriggerPort & Partial<GithubPort> {
    return {
      getRepoInstallation: async () => ({ installationId: 42, accountId: 1001 }),
      getRepository: async () => ({ id: 2002 }),
      listAppInstallations: async () => {
        calls.installations += 1;
        return [
          { id: 42, accountId: 1001 },
          { id: 43, accountId: 1001 },
        ];
      },
      listInstallationRepositories: async (installationId: number) => {
        calls.repositories += 1;
        if (installationId === 43) throw new Error("installation suspended");
        return [
          { id: 2002, fullName: "acme/widgets" },
          { id: 3003, fullName: "acme/other" },
          { id: 4004, fullName: "acme/zebra" },
        ];
      },
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
  }

  async function operatorSession(app: ReturnType<typeof createApp>): Promise<string> {
    const start = await app.request("/login/github");
    const state = start.headers.get("location")?.match(/state=([^&]+)/)?.[1] ?? "";
    const callback = await app.request(`/login/github/callback?code=good-code&state=${state}`);
    return cookieFrom(callback);
  }

  it("is operator-only and gated like the rest of /api", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const anonymous = await app.request("/api/scan/repositories");
    expect(anonymous.status).toBe(401);
  });

  it("refuses non-OAuth (password) sessions", async () => {
    const { app } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });
    const { cookies } = await loginSession(app);
    const res = await app.request("/api/scan/repositories", { headers: { cookie: cookies } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringContaining("operator GitHub OAuth identity") });
  });

  it("does not render a dead combobox for password-only sessions", async () => {
    const { app } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });
    const { cookies } = await loginSession(app);
    const page = await app.request("/scan", { headers: { cookie: cookies } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Scanning requires an operator GitHub OAuth identity");
    expect(html).not.toContain("data-repo-typeahead");
    expect(html).not.toContain("/assets/typeahead.js");
  });

  it("returns allowlisted repositories sorted by name, skipping failing installations", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = { installations: 0, repositories: 0 };
    const { app, store } = testApp(
      { ...oauthEnv, ALLOWED_GITHUB_REPOSITORY_IDS: "2002,4004" },
      typeaheadGithub(calls),
      mockOauthFetch({ id: 1001, login: "octocat" }),
    );
    void store;
    const session = await operatorSession(app);
    const res = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(res.status).toBe(200);
    const body = await res.json() as { repositories: Array<{ fullName: string }> };
    // acme/other (id 3003) is filtered by the repository allowlist; installation 43
    // failed and was skipped without killing the rest.
    expect(body.repositories.map((repo) => repo.fullName)).toEqual(["acme/widgets", "acme/zebra"]);
    expect(calls.installations).toBe(1);
    expect(calls.repositories).toBe(2);

    // Cached for the TTL: no additional GitHub enumeration on the second call.
    const again = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(again.status).toBe(200);
    expect(calls.installations).toBe(1);
    expect(calls.repositories).toBe(2);
    warn.mockRestore();
  });

  it("reports 502 when enumeration fails entirely so the UI can fall back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const github = {
      listAppInstallations: async () => {
        throw new Error("bad credentials");
      },
      listInstallationRepositories: async () => [],
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
    const { app } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const res = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(res.status).toBe(502);
    warn.mockRestore();
  });

  it("reports 503 when a present client lacks the optional enumeration methods", async () => {
    const github = {
      getRepoInstallation: async () => ({ installationId: 42, accountId: 1001 }),
      getRepository: async () => ({ id: 2002 }),
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
    const { app } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const res = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(res.status).toBe(503);
  });

  it("skips installations outside the account allowlist entirely", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = { installations: 0, repositories: 0 };
    const github = typeaheadGithub(calls);
    github.listAppInstallations = async () => {
      calls.installations += 1;
      return [
        { id: 42, accountId: 1001 },
        { id: 43, accountId: 9001 },
      ];
    };
    const { app } = testApp({ ...oauthEnv, ALLOWED_GITHUB_ACCOUNT_IDS: "1001" }, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const res = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    const body = await res.json() as { repositories: Array<{ fullName: string }> };
    expect(body.repositories.map((repo) => repo.fullName)).toEqual(["acme/other", "acme/widgets", "acme/zebra"]);
    expect(calls.repositories).toBe(1); // installation 43's repos were never listed
    warn.mockRestore();
  });

  it("caps the suggestion list at 500 repositories", async () => {
    const github = {
      listAppInstallations: async () => [{ id: 42, accountId: 1001 }],
      listInstallationRepositories: async () =>
        Array.from({ length: 600 }, (_, i) => ({ id: i + 1, fullName: `acme/repo${String(i).padStart(3, "0")}` })),
    } as unknown as ManualTriggerPort & Partial<GithubPort>;
    const { app } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const res = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    const body = await res.json() as { repositories: unknown[] };
    expect(body.repositories).toHaveLength(500);
  });

  it("re-enumerates after the cache TTL lapses", async () => {
    const calls = { installations: 0, repositories: 0 };
    const { app } = testApp(oauthEnv, typeaheadGithub(calls), mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(calls.installations).toBe(1);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);
    try {
      await app.request("/api/scan/repositories", { headers: { cookie: session } });
      expect(calls.installations).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not cache empty enumeration results", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = { installations: 0, repositories: 0 };
    const github = typeaheadGithub(calls);
    github.listAppInstallations = async () => {
      calls.installations += 1;
      return [];
    };
    const { app } = testApp(oauthEnv, github, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const first = await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ repositories: [] });
    await app.request("/api/scan/repositories", { headers: { cookie: session } });
    expect(calls.installations).toBe(2); // empty result must not pin the list for the TTL
    warn.mockRestore();
  });
});

describe("webhook merge cancellation wiring", () => {
  it("aborts queue jobs cancelled by a merged pull_request.closed delivery", async () => {
    const aborted: number[][] = [];
    const { app, store, enqueued, webhookSecret } = testApp({}, undefined, undefined, {
      queue: {
        enqueue(id: number) {
          enqueued.push(id);
        },
        abortMany(ids: number[]) {
          aborted.push([...ids]);
        },
      } as unknown as JobQueue,
    });

    const opened = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "open-1",
        "x-hub-signature-256": sign(webhookSecret, openedPayload),
        "content-type": "application/json",
      },
      body: openedPayload,
    });
    expect(opened.status).toBe(202);
    expect(enqueued).toHaveLength(1);
    const jobId = enqueued[0];

    const closedPayload = JSON.stringify({
      action: "closed",
      installation: { id: 1, account: { id: 1001 } },
      repository: { id: 2002, full_name: "acme/widgets", name: "widgets", owner: { login: "acme", id: 1001 } },
      pull_request: { number: 8, merged: true },
    });
    const closed = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "close-1",
        "x-hub-signature-256": sign(webhookSecret, closedPayload),
        "content-type": "application/json",
      },
      body: closedPayload,
    });
    expect(closed.status).toBe(200);
    const body = (await closed.json()) as { cancelled?: number; cancelledJobIds?: number[] };
    expect(body.cancelled).toBe(1);
    expect(body.cancelledJobIds).toEqual([jobId]);
    expect(aborted).toEqual([[jobId]]);
    const job = store.getJob(jobId);
    expect(job?.state).toBe("cancelled");
    expect(job?.cancelled_reason).toBe("pr_merged");
  });
});

describe("manual dequeue and cancel review", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function seedJobs(store: JobStore): { queued: number; reviewing: number; completed: number } {
    const seed = (prNumber: number, headSha: string) =>
      store.enqueue({
        repoFullName: "acme/widgets",
        repoOwner: "acme",
        repoName: "widgets",
        installationId: 1,
        prNumber,
        prTitle: "t",
        prBody: "",
        prHtmlUrl: "https://github.com/acme/widgets/pull/x",
        prAuthor: "dev",
        baseSha: "b",
        headSha,
        baseRef: "main",
        headRef: "f",
        reviewers: [{ role: "correctness", title: "Correctness" }],
      }).job.id;
    const queued = seed(1, "q1");
    const reviewing = seed(2, "r1");
    store.setJobState(reviewing, "reviewing");
    const completed = seed(3, "c1");
    store.setJobState(completed, "completed");
    return { queued, reviewing, completed };
  }

  /** Session cookie alone is not enough: grab the CSRF cookie+field pair from a page render. */
  async function csrfFor(app: ReturnType<typeof createApp>, session: string) {
    const page = await app.request("/", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken };
  }

  async function post(
    app: ReturnType<typeof createApp>,
    jobId: number,
    path: string,
    cookie: string,
    csrfToken: string,
  ) {
    return app.request(`/jobs/${jobId}${path}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
  }

  it("dequeues a queued job with actor and reason and aborts the queue", async () => {
    const aborted: number[][] = [];
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }), {
      queue: {
        enqueue() {},
        abortMany(ids: number[]) {
          aborted.push([...ids]);
        },
      } as unknown as JobQueue,
    });
    const jobs = seedJobs(store);
    const { cookie, csrfToken } = await csrfFor(app, await operatorSession(app));

    const response = await post(app, jobs.queued, "/dequeue", cookie, csrfToken);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=dequeued");
    const job = store.getJob(jobs.queued);
    expect(job?.state).toBe("cancelled");
    expect(job?.cancelled_reason).toBe("manual_dequeue");
    expect(job?.cancelled_by).toBe("octocat");
    expect(aborted).toEqual([[jobs.queued]]);
    expect(store.getJob(jobs.reviewing)?.state).toBe("reviewing");
  });

  it("is idempotent when the dequeue is repeated", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const jobs = seedJobs(store);
    const { cookie, csrfToken } = await csrfFor(app, await operatorSession(app));
    await post(app, jobs.queued, "/dequeue", cookie, csrfToken);
    const second = await post(app, jobs.queued, "/dequeue", cookie, csrfToken);
    expect(second.status).toBe(302);
    expect(second.headers.get("location")).toContain("notice=dequeue-already");
    expect(store.listLogs(jobs.queued).filter((line) => line.message.includes("Cancelled"))).toHaveLength(1);
  });

  it("refuses to dequeue a running job and a completed job", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const jobs = seedJobs(store);
    const { cookie, csrfToken } = await csrfFor(app, await operatorSession(app));
    const running = await post(app, jobs.reviewing, "/dequeue", cookie, csrfToken);
    expect(running.status).toBe(400);
    expect(await running.text()).toContain("Only queued jobs can be dequeued");
    const done = await post(app, jobs.completed, "/dequeue", cookie, csrfToken);
    expect(done.status).toBe(400);
    expect(store.getJob(jobs.reviewing)?.state).toBe("reviewing");
    expect(store.getJob(jobs.completed)?.state).toBe("completed");
  });

  it("requires a session for dequeue posts", async () => {
    const { app, store } = testApp(oauthEnv);
    const jobs = seedJobs(store);
    const response = await app.request(`/jobs/${jobs.queued}/dequeue`, { method: "POST" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/login");
    expect(store.getJob(jobs.queued)?.state).toBe("queued");
  });

  it("cancels a running review through the confirmation page", async () => {
    const aborted: number[][] = [];
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }), {
      queue: {
        enqueue() {},
        abortMany(ids: number[]) {
          aborted.push([...ids]);
        },
      } as unknown as JobQueue,
    });
    const jobs = seedJobs(store);
    const { cookie, csrfToken } = await csrfFor(app, await operatorSession(app));

    // Queued jobs redirect to the job page (no confirmation to see).
    const queuedConfirm = await app.request(`/jobs/${jobs.queued}/cancel`, { headers: { cookie } });
    expect(queuedConfirm.status).toBe(302);

    const confirmPage = await app.request(`/jobs/${jobs.reviewing}/cancel`, { headers: { cookie } });
    expect(confirmPage.status).toBe(200);
    const html = await confirmPage.text();
    expect(html).toContain("Cancel this review?");
    const tokenMatch = html.match(/name="csrf_token" value="([^"]+)"/);
    expect(tokenMatch?.[1]).toBeTruthy();

    const response = await app.request(`/jobs/${jobs.reviewing}/cancel`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(tokenMatch![1])}`,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=cancelled-review");
    const job = store.getJob(jobs.reviewing);
    expect(job?.state).toBe("cancelled");
    expect(job?.cancelled_reason).toBe("manual_cancel");
    expect(job?.cancelled_by).toBe("octocat");
    expect(aborted).toEqual([[jobs.reviewing]]);
  });

  it("refuses the cancel POST for a terminal job", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const jobs = seedJobs(store);
    const { cookie, csrfToken } = await csrfFor(app, await operatorSession(app));
    const response = await post(app, jobs.completed, "/cancel", cookie, csrfToken);
    expect(response.status).toBe(400);
    expect(store.getJob(jobs.completed)?.state).toBe("completed");
  });
});

describe("manual cancel and dequeue hardening", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function seedReviewing(store: JobStore) {
    return store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 5,
      prTitle: "t",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h5",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    }).job.id;
  }

  it("treats a repeated cancel POST on an already-cancelled job as idempotent", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const jobId = seedReviewing(store);
    store.setJobState(jobId, "reviewing");
    const { cookie, csrfToken } = await csrfForInner(app);
    await cancelPost(app, jobId, cookie, csrfToken);
    const second = await cancelPost(app, jobId, cookie, csrfToken);
    expect(second.status).toBe(302);
    expect(second.headers.get("location")).toContain("notice=cancel-already");
    expect(store.getJob(jobId)?.state).toBe("cancelled");
  });

  it("treats a cancel POST on a merge-cancelled job as idempotent, not an error", async () => {
    // The confirm page was open when the merge webhook cancelled the job.
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const jobId = seedReviewing(store);
    store.setJobState(jobId, "reviewing");
    store.cancelJobs({ jobId }, "pr_merged", null);
    const { cookie, csrfToken } = await csrfForInner(app);
    const response = await cancelPost(app, jobId, cookie, csrfToken);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=cancel-already");
    expect(store.getJob(jobId)?.cancelled_reason).toBe("pr_merged");
  });

  it("attributes manual dequeue to a password-gate session without inventing a login", async () => {
    const { app, store } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });
    const jobId = seedReviewing(store);
    const { session } = await loginSession(app);
    const page = await app.request("/", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const response = await app.request(`/jobs/${jobId}/dequeue`, {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(response.status).toBe(302);
    const job = store.getJob(jobId);
    expect(job?.state).toBe("cancelled");
    expect(job?.cancelled_reason).toBe("manual_dequeue");
    // No fabricated login in the audit trail: the copy layer renders "an operator".
    expect(job?.cancelled_by).toBeNull();
  });

  async function csrfForInner(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken };
  }

  async function cancelPost(
    app: ReturnType<typeof createApp>,
    jobId: number,
    cookie: string,
    csrfToken: string,
  ) {
    return app.request(`/jobs/${jobId}/cancel`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
  }
});

describe("home queue family views", () => {
  function seededFamilies() {
    const { app, store } = testApp();
    const seed = (prNumber: number, jobType?: "pr_review" | "stack_review" | "repo_brief" | "health_scan" | "merge_group_check") => {
      store.enqueue({
        repoFullName: "acme/widgets",
        repoOwner: "acme",
        repoName: "widgets",
        installationId: 1,
        prNumber,
        prTitle: `${jobType ?? "pr_review"} ${prNumber}`,
        prBody: "",
        prHtmlUrl: "",
        prAuthor: "dev",
        baseSha: "b",
        headSha: `sha-${jobType ?? "pr_review"}-${prNumber}`,
        baseRef: "main",
        headRef: "f",
        reviewers: [],
        jobType,
        dedupKey: jobType === "stack_review" ? `stack:${prNumber}` : jobType ? `${jobType}:${prNumber}` : undefined,
      });
    };
    seed(1, "pr_review");
    seed(2, "health_scan");
    seed(3, "repo_brief");
    seed(4, "merge_group_check");
    return { app, store };
  }

  it("splits merge, operations, and all jobs across the family views", async () => {
    const { app } = seededFamilies();
    const merge = await (await app.request("/")).text();
    expect(merge).toContain("pr_review 1");
    expect(merge).toContain("merge_group_check 4");
    expect(merge).not.toContain("health_scan 2");
    expect(merge).not.toContain("repo_brief 3");

    const ops = await (await app.request("/?view=ops")).text();
    expect(ops).toContain("health_scan 2");
    expect(ops).toContain("repo_brief 3");
    expect(ops).not.toContain("pr_review 1");
    expect(ops).not.toContain("merge_group_check 4");

    const all = await (await app.request("/?view=all")).text();
    for (const title of ["pr_review 1", "health_scan 2", "repo_brief 3", "merge_group_check 4"]) {
      expect(all).toContain(title);
    }

    // An unknown view degrades to the merge queue rather than rendering empty.
    const unknown = await (await app.request("/?view=bogus")).text();
    expect(unknown).toContain("pr_review 1");
    expect(unknown).not.toContain("health_scan 2");
  });

  it("drops type refinements outside the active view family", async () => {
    const { app } = seededFamilies();
    const valid = await (await app.request("/?view=ops&type=health_scan")).text();
    expect(valid).toContain("health_scan 2");
    expect(valid).not.toContain("repo_brief 3");
    // pr_review cannot exist in the operations family: the refinement is
    // dropped and the family list renders instead of a dead empty page.
    const impossible = await (await app.request("/?view=ops&type=pr_review")).text();
    expect(impossible).toContain("health_scan 2");
    expect(impossible).toContain("repo_brief 3");
    expect(impossible).not.toContain('type" value="pr_review" selected');
  });
});

describe("instance branding integration", () => {
  it("serves the Maomao/apothecary identity by default", async () => {
    const { app } = testApp();
    const html = await (await app.request("/")).text();
    expect(html).toContain('data-if-brand="apothecary"');
    expect(html).toContain('<span class="brand-name">Maomao</span>');
    expect(html).not.toContain('data-if-brand="mergehenna"');
    const icon = await app.request("/assets/favicon.svg");
    expect(icon.status).toBe(200);
    expect(await icon.text()).toContain("#1f6a4e");
    const png = Buffer.from(await (await app.request("/assets/favicon.png")).arrayBuffer());
    expect(png.equals(Buffer.from(themePackAssets("apothecary").faviconPngBase64, "base64"))).toBe(true);
  });

  it("serves configured mergehenna identity and pack assets", async () => {
    const { app } = testApp({ UI_THEME_PACK: "mergehenna" });
    const html = await (await app.request("/")).text();
    expect(html).toContain('data-if-brand="mergehenna"');
    expect(html).toContain('<span class="brand-name">Mergehenna</span>');
    expect(html).toContain("powered by Maomao");
    const icon = await app.request("/assets/favicon.svg");
    expect(icon.status).toBe(200);
    expect(await icon.text()).toContain("#f4a86d");
    const png = Buffer.from(await (await app.request("/assets/favicon.png")).arrayBuffer());
    expect(png.equals(Buffer.from(themePackAssets("mergehenna").faviconPngBase64, "base64"))).toBe(true);
    expect(png.equals(Buffer.from(themePackAssets("apothecary").faviconPngBase64, "base64"))).toBe(false);
  });
});

describe("static asset caching", () => {
  it("serves assets immutable for a year — the fingerprinted embedding URL is the cache key", async () => {
    const { app } = testApp();
    for (const path of ["/assets/maomao.css", "/assets/infernal.css", "/assets/favicon.svg", "/assets/typeahead.js", "/assets/model-picker.js"]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      // Pages reference assets at content-fingerprinted URLs (?v=<hash>), so a
      // deploy that changes any byte produces new URLs and no cache layer —
      // browser, Cloudflare edge, proxy — can ever serve a stale copy. That
      // makes immutable year-long caching safe and eliminates revalidation
      // round-trips. (The hour-long unversioned caching this replaces once
      // stranded a pre-rebrand stylesheet under mergehenna HTML at the edge.)
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    }
  });

  it("embeds asset URLs whose fingerprint is the hash of the served content", async () => {
    const { app } = testApp();
    const page = await app.request("/");
    expect(page.status).toBe(200);
    const html = await page.text();
    const references = html.match(/\/assets\/[a-z0-9./-]+\?v=[0-9a-f]{10}/g) ?? [];
    // infernal.css, maomao.css, favicon.svg/png, icon.png at minimum.
    expect(references.length).toBeGreaterThanOrEqual(4);
    for (const reference of new Set(references)) {
      const res = await app.request(reference);
      expect(res.status).toBe(200);
      const fingerprint = reference.match(/\?v=([0-9a-f]{10})/)![1];
      expect(assetVersion(new Uint8Array(await res.arrayBuffer()))).toBe(fingerprint);
    }
  });

  it("varies the fingerprint with the content, so a deploy invalidates every cache layer", async () => {
    const { app } = testApp();
    const page = await app.request("/");
    const html = await page.text();
    const css = html.match(/\/assets\/maomao\.css\?v=([0-9a-f]{10})/)![1];
    const infernal = html.match(/\/assets\/infernal\.css\?v=([0-9a-f]{10})/)![1];
    expect(css).not.toBe(infernal);
  });
});

describe("navigation reorganization", () => {
  function seededOne() {
    const { app, store } = testApp();
    store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 1,
      prTitle: "job one",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "sha-1",
      baseRef: "main",
      headRef: "f",
      reviewers: [],
    });
    return { app, store };
  }

  it("exposes monitoring areas in the rail and per-surface primary actions", async () => {
    const { app } = seededOne();
    const merge = await (await app.request("/")).text();
    // The rail is the family switcher: merge queue, operations, runs.
    expect(merge).toContain('title="Merge queue"');
    expect(merge).toContain('href="/?view=ops"');
    expect(merge).toContain('title="Operations"');
    expect(merge).toContain('title="Reviewer runs"');
    // Trigger forms are actions, not areas: no scan/brief rail items.
    expect(merge).not.toContain('title="Health scan"');
    expect(merge).not.toContain('title="Repo brief"');
    // The merge queue leads with its review trigger; operations leads with
    // scan/brief launch actions instead.
    expect(merge).toContain('action="/reviews"');
    const ops = await (await app.request("/?view=ops")).text();
    expect(ops).toContain('href="/scan"');
    expect(ops).toContain('href="/brief"');
    expect(ops).not.toContain('action="/reviews"');
    expect(ops).toContain("New health scan");
  });

  it("tracks recently viewed jobs into the monitoring context panel", async () => {
    const { app } = seededOne();
    const anon = await app.request("/");
    expect(await anon.text()).not.toContain("Recently viewed");
    const detail = await app.request("/jobs/1");
    expect(detail.status).toBe(200);
    const cookie = detail.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("mh_recent=1");
    const home = await app.request("/", { headers: { cookie: cookie.split(";")[0]! } });
    const html = await home.text();
    expect(html).toContain("Recently viewed");
    expect(html).toContain("job one");
    expect(html).toContain("shell has-context");
    // Reviewers board carries the same jump-back panel.
    const board = await app.request("/reviewers", { headers: { cookie: cookie.split(";")[0]! } });
    expect(await board.text()).toContain("Recently viewed");
    // Garbage cookie content degrades to no panel, never an error.
    const junk = await app.request("/", { headers: { cookie: "mh_recent=abc..x9" } });
    expect(junk.status).toBe(200);
    expect(await junk.text()).not.toContain("Recently viewed");
  });
});

describe("home queue pagination", () => {
  function seededApp(count: number) {
    const { app, store } = testApp();
    for (let index = 0; index < count; index += 1) {
      store.enqueue({
        repoFullName: "acme/widgets",
        repoOwner: "acme",
        repoName: "widgets",
        installationId: 1,
        prNumber: index + 1,
        prTitle: `job ${index + 1}`,
        prBody: "",
        prHtmlUrl: "",
        prAuthor: "dev",
        baseSha: "b",
        headSha: `sha-${index + 1}`,
        baseRef: "main",
        headRef: "f",
        reviewers: [],
      });
    }
    return { app, store };
  }

  it("serves the newest page first and paginates through the whole history", async () => {
    const { app } = seededApp(60);
    const first = await app.request("/");
    const firstHtml = await first.text();
    expect(first.status).toBe(200);
    expect(firstHtml).toContain('rel="next"');
    expect(firstHtml).not.toContain('rel="prev"');
    expect(firstHtml).not.toContain("Viewing older jobs");
    // Default page size 25: the 61st... the 26th-newest job must not be on page 1.
    expect(firstHtml).toContain("job 60");
    expect(firstHtml).not.toContain("job 35");
    expect(firstHtml).not.toContain("job 34");

    const beforeMatch = firstHtml.match(/href="\/\?before=(\d+)"/);
    expect(beforeMatch?.[1]).toBeTruthy();
    const second = await app.request(`/?before=${beforeMatch![1]}`);
    const secondHtml = await second.text();
    expect(secondHtml).toContain("job 34");
    expect(secondHtml).not.toContain("job 60");
    expect(secondHtml).toContain('rel="prev"');
    expect(secondHtml).toContain("Viewing older jobs");
  });

  it("falls back to the first page for invalid cursors instead of erroring", async () => {
    const { app } = seededApp(3);
    for (const bad of ["abc", "-5", "1e9", "0", "12.5", "999999999999999999999999"]) {
      const response = await app.request(`/?before=${encodeURIComponent(bad)}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("job 3");
      expect(html).not.toContain("Older jobs</a>");
    }
    // A before cursor beyond the newest id serves the newest page too.
    const beyond = await app.request("/?before=999999");
    expect(beyond.status).toBe(200);
    expect((await beyond.text()).replace(/<[^>]+>/g, "")).toContain("job 3");
  });

  it("no longer renders an unbounded 75-job list: only the page is loaded", async () => {
    const { app, store } = seededApp(90);
    const html = await (await app.request("/")).text();
    expect(html).toContain("job 90");
    expect(html).not.toContain("job 65");
    // The full history stays reachable through pagination.
    let cursor: { before?: number } = {};
    let oldest = Number.POSITIVE_INFINITY;
    for (;;) {
      const page = store.listJobsPage(cursor);
      oldest = Math.min(oldest, ...page.jobs.map((job) => job.pr_number));
      if (!page.hasOlder) break;
      cursor = { before: page.jobs[page.jobs.length - 1]!.id };
    }
    expect(oldest).toBe(1);
  });

  it("renders an empty first page without navigation dead ends", async () => {
    const { app } = seededApp(0);
    const response = await app.request("/");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Nothing is under examination");
    expect(html).toContain("aria-disabled=\"true\"");
  });

  it("hides superseded jobs by default and toggles them back with ?superseded=1", async () => {
    const { app, store } = seededApp(4);
    const jobs = store.listJobsPage({ includeStale: true }).jobs;
    const staleId = jobs[1]!.id;
    const stalePr = jobs[1]!.pr_number;
    store.setJobState(staleId, "stale");

    const home = await app.request("/");
    const homeHtml = await home.text();
    expect(homeHtml).not.toContain(`job ${stalePr}<`);
    expect(homeHtml).toContain("Show superseded (1)");
    // Non-stale states stay visible — queued and completed cards are untouched.
    for (const job of jobs.filter((j) => j.id !== staleId)) {
      expect(homeHtml).toContain(`job ${job.pr_number}<`);
    }

    const withStale = await app.request("/?superseded=1");
    const withStaleHtml = await withStale.text();
    expect(withStaleHtml).toContain(`job ${stalePr}<`);
    expect(withStaleHtml).toContain("Hide superseded");
    expect(withStaleHtml).not.toContain("Show superseded");

    // A superseded job's direct link still opens it regardless of the filter.
    const detail = await app.request(`/jobs/${staleId}`);
    expect(detail.status).toBe(200);
    expect((await detail.text()).toLowerCase()).toContain("stale");
  });
});

describe("home queue pagination review fixes", () => {
  function seededApp2(count: number) {
    const { app, store } = testApp();
    for (let index = 0; index < count; index += 1) {
      store.enqueue({
        repoFullName: "acme/widgets",
        repoOwner: "acme",
        repoName: "widgets",
        installationId: 1,
        prNumber: index + 1,
        prTitle: `job ${index + 1}`,
        prBody: "",
        prHtmlUrl: "",
        prAuthor: "dev",
        baseSha: "b",
        headSha: `sha-${index + 1}`,
        baseRef: "main",
        headRef: "f",
        reviewers: [],
      });
    }
    return { app, store };
  }

  it("follows the Newer jobs link back up and treats a stale after cursor as the first page", async () => {
    const { app } = seededApp2(60);
    const firstHtml = await (await app.request("/")).text();
    const beforeMatch = firstHtml.match(/href="\/\?before=(\d+)"/);
    const secondHtml = await (await app.request(`/?before=${beforeMatch![1]}`)).text();
    const afterMatch = secondHtml.match(/href="\/\?after=(\d+)"/);
    expect(afterMatch?.[1]).toBeTruthy();
    const up = await (await app.request(`/?after=${afterMatch![1]}`)).text();
    expect(up).toContain("job 60");
    expect(up).toContain('rel="next"');
    expect(up).not.toContain('rel="prev"');
    // A stale after bookmark beyond the newest id falls back to the first page.
    const stale = await app.request("/?after=999999");
    expect(stale.status).toBe(200);
    expect((await stale.text()).replace(/<[^>]+>/g, "")).toContain("That page no longer exists");
  });

  it("renders the final partial page with a disabled Older link and live Newer link", async () => {
    const { app } = seededApp2(30);
    const firstHtml = await (await app.request("/")).text();
    const beforeMatch = firstHtml.match(/href="\/\?before=(\d+)"/);
    const lastHtml = await (await app.request(`/?before=${beforeMatch![1]}`)).text();
    expect(lastHtml).toContain("job 5");
    expect(lastHtml).toContain("job 1");
    expect(lastHtml).toContain('aria-disabled="true"');
    expect(lastHtml).toContain('rel="prev"');
    expect(lastHtml).toContain("Viewing older jobs");
    expect(lastHtml).not.toContain('rel="next"');
  });

  it("keeps the pagination nav on the POST /reviews error re-render", async () => {
    const { app } = seededApp2(40);
    const response = await app.request("/reviews", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "url=not-a-url",
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('class="jobs-pagination"');
    expect(html).toContain('rel="next"');
    expect(html).not.toContain("job 15");
  });
});

describe("effective configuration summary", () => {
  const gateEnv = { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" };
  const canaryEnv = {
    UI_PASSWORD: "PASSWORD-CANARY",
    UI_SESSION_SECRET: "SESSION-SECRET-CANARY",
    GITHUB_APP_PRIVATE_KEY: "PRIVATE-KEY-CANARY-VALUE",
    GITHUB_WEBHOOK_SECRET: "WEBHOOK-SECRET-CANARY",
    GITHUB_OAUTH_CLIENT_SECRET: "OAUTH-SECRET-CANARY",
    OPENCODE_REVIEWER_MODEL: "test/reviewer-env",
    POST_EMPTY_REVIEW: "true",
  };

  async function configPage(app: ReturnType<typeof createApp>): Promise<string> {
    const { session } = await loginSession(app);
    const response = await app.request("/config", { headers: { cookie: session } });
    expect(response.status).toBe(200);
    return response.text();
  }

  function sectionFor(html: string, label: string): string {
    const match = html.match(new RegExp(`<dt>[^<]*${label}[\\s\\S]{0,200}?</dd>`));
    expect(match, `row for ${label}`).toBeTruthy();
    return match![0];
  }

  it("renders the effective-config section with source badges", async () => {
    const { app } = testApp(gateEnv);
    const html = await configPage(app);
    expect(html).toContain("Effective configuration");
    expect(sectionFor(html, "Reviewer model")).toContain(">Default</span>");
    expect(sectionFor(html, "Allow APPROVE verdicts")).toContain(">Default</span>");
  });

  it("labels environment-backed values as Environment", async () => {
    const env = {
      ...gateEnv,
      OPENCODE_REVIEWER_MODEL: "test/reviewer-env",
      POST_EMPTY_REVIEW: "true",
    };
    const { app } = testApp(env);
    const html = await configPage(app);
    // The source badge sits on the <dt> (label) row, above the value row.
    expect(sectionFor(html, "Reviewer model")).toContain(">Environment</span>");
  });

  it("shows the active profile revision as the source for profile-backed values", async () => {
    const { app, store } = testApp(gateEnv);
    // The active revision must be named "default" — that is the name the
    // resolution point queries.
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "low" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error(created.issues.join("; "));
    const activated = store.configs.activateRevision(created.revision.id, "octocat");
    if ("error" in activated) throw new Error(activated.error);
    const html = await configPage(app);
    expect(html).toContain("config-source-profile");
    expect(html).toContain("Profile reviewer set");
    expect(html).toContain("Profile minimum publishable severity");
  });

  async function canaryConfigPage(app: ReturnType<typeof createApp>): Promise<string> {
    // The canary password is not hunter2, so log in manually.
    const page = await app.request("/login");
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const login = await app.request("/login", {
      method: "POST",
      headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent("PASSWORD-CANARY")}&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(login.status).toBe(302);
    const session = cookieFrom(login);
    const response = await app.request("/config", { headers: { cookie: `${session}; ${csrfCookie}` } });
    expect(response.status).toBe(200);
    return response.text();
  }

  it("never leaks credential values into the rendered page", async () => {
    const { app } = testApp(canaryEnv);
    const html = await canaryConfigPage(app);
    for (const canary of [
      "PRIVATE-KEY-CANARY-VALUE",
      "WEBHOOK-SECRET-CANARY",
      "OAUTH-SECRET-CANARY",
      "PASSWORD-CANARY",
      "SESSION-SECRET-CANARY",
    ]) {
      expect(html, `credential canary ${canary} leaked into /config`).not.toContain(canary);
    }
    // Anchor the assertion to the credential row, not page prose.
    expect(sectionFor(html, "GitHub webhook secret")).toContain('>configured</code>');
  });

  it("renders stored telemetry config without leaking the stored secrets", async () => {
    const settingsPath = join(mkdtempSync(join(tmpdir(), "maomao-eff-telemetry-")), "telemetry.json");
    const settings = new TelemetrySettingsStore(settingsPath);
    settings.setShared({
      baseUrl: "https://oo.example.com/api/default",
      stream: "maomao",
      email: "ops@example.com",
      token: "o2oi_STORED-CANARY",
    });
    const { app } = testApp(gateEnv, undefined, undefined, { telemetrySettings: settings });
    const html = await configPage(app);
    for (const canary of ["o2oi_STORED-CANARY", "ops@example.com"]) {
      expect(html, `telemetry canary ${canary} leaked into /config`).not.toContain(canary);
    }
    // The badge carries the row's source detail ("saved on /config/telemetry").
    expect(sectionFor(html, "OpenObserve base URL")).toContain(">Stored saved on /config/telemetry</span>");
    expect(sectionFor(html, "OpenObserve traces endpoint")).toContain(
      "https://oo.example.com/api/default/v1/traces",
    );
  });

  it("keeps credentials out of the 403 denied page too", async () => {
    // Password-gate sessions carry no identity, so POST /config renders the
    // 403 denial page even while logged in.
    const { app } = testApp({
      UI_PASSWORD: "PASSWORD-CANARY",
      UI_SESSION_SECRET: "SESSION-SECRET-CANARY",
      GITHUB_APP_PRIVATE_KEY: "PRIVATE-KEY-CANARY-VALUE",
      GITHUB_WEBHOOK_SECRET: "WEBHOOK-SECRET-CANARY",
    });
    const page = await app.request("/login");
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const login = await app.request("/login", {
      method: "POST",
      headers: { cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent("PASSWORD-CANARY")}&next=%2F&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(login.status).toBe(302);
    const session = cookieFrom(login);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}&definition={}`,
    });
    expect(response.status).toBe(403);
    const html = await response.text();
    for (const canary of ["PRIVATE-KEY-CANARY-VALUE", "WEBHOOK-SECRET-CANARY", "PASSWORD-CANARY", "SESSION-SECRET-CANARY"]) {
      expect(html, `credential canary ${canary} leaked into the 403 page`).not.toContain(canary);
    }
  });

  it("re-renders the profiles page with the error on config write failures (400 validation failure)", async () => {
    const oauthEnv = {
      UI_SESSION_SECRET: "session-secret-for-tests",
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
      MAOMAO_ADMIN_GITHUB_IDS: "1001",
      MAOMAO_PUBLIC_URL: "https://maomao.example",
    };
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}&definition=not-json`,
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    // The error re-render returns the page the form lives on.
    expect(html).toContain("Review profiles");
    expect(html).toContain("Definition must be valid JSON");
  });
});

describe("structured profile editor", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  async function operatorCsrf(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken, session };
  }

  function structuredBody(fields: Record<string, string>): string {
    return new URLSearchParams({ editor: "structured", action: "save", ...fields }).toString();
  }

  it("creates a draft through the structured form and stores the validated definition", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf(app);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody({
        csrf_token: csrfToken,
        name: "structured-made",
        note: "from the editor",
        reviewer_count: "2",
        reviewer_role_0: "correctness",
        reviewer_model_0: "test/model",
        reviewer_timeout_0: "120",
        reviewer_role_1: "security",
        min_severity: "low",
        router_model: "test/router",
        max_cost_usd: "1.5",
        max_tokens: "500000",
      }),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=draft-created");
    const revision = store.configs.listRevisions().find((row) => row.name === "structured-made");
    expect(revision?.definition).toEqual({
      name: "structured-made",
      reviewers: [
        { role: "correctness", model: "test/model", timeoutMs: 120000 },
        { role: "security" },
      ],
      minPublishableSeverity: "low",
      routerModel: "test/router",
      maxTotalCostUsd: 1.5,
      maxTotalTokens: 500000,
      onBudgetExceeded: "degrade",
    });
    expect(revision?.note).toBe("from the editor");
  });

  it("re-renders the form with field errors and the submitted values retained", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf(app);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody({
        csrf_token: csrfToken,
        name: "Bad Name",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
        reviewer_model_0: "no slash model",
      }),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("Some fields need attention");
    expect(html).toContain("lowercase");
    expect(html).toContain("provider/model");
    // Submitted values retained.
    expect(html).toContain('value="Bad Name"');
    expect(html).toContain('value="no slash model"');
    // A11y wiring: the failing control points at its error.
    expect(html).toContain('aria-invalid="true"');
  });

  it("applies structural actions without saving", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf(app);
    const before = store.configs.listRevisions().length;
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody({
        csrf_token: csrfToken,
        name: "never-saved",
        reviewer_count: "2",
        reviewer_role_0: "correctness",
        reviewer_role_1: "security",
        action: "remove:0",
      }),
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Reviewer 1");
    // Row 0 (correctness) was removed; security remains as the row's selection.
    expect(html).toContain('value="security" selected');
    expect(html).not.toContain('value="correctness" selected');
    expect(store.configs.listRevisions().length).toBe(before);
  });

  it("edits an existing draft with optimistic concurrency, JSON submissions still working", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf(app);
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error("draft failed");
    const draftId = created.revision.id;
    const editSeq = created.revision.editSeq;

    const response = await app.request(`/config/drafts/${draftId}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody({
        csrf_token: csrfToken,
        expected_edit_seq: String(editSeq),
        name: "default",
        reviewer_count: "2",
        reviewer_role_0: "correctness",
        reviewer_role_1: "security",
        min_severity: "low",
      }),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=draft-saved");
    expect(store.configs.getRevision(draftId)?.definition.reviewers.map((r) => r.role)).toEqual(["correctness", "security"]);

    // Stale edit_seq → 409 conflict, and the raw-JSON path still works.
    const stale = await app.request(`/config/drafts/${draftId}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}&expected_edit_seq=${editSeq}&definition=${encodeURIComponent(
        JSON.stringify({ name: "default", reviewers: [{ role: "tests" }], minPublishableSeverity: "info" }),
      )}`,
    });
    expect(stale.status).toBe(409);
    expect(store.configs.getRevision(draftId)?.definition.reviewers.map((r) => r.role)).toEqual(["correctness", "security"]);
  });

  it("renders the structured create form on GET /config/profiles/new when the gate allows writes", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const html = await (await app.request("/config/profiles/new", { headers: { cookie: session } })).text();
    expect(html).toContain('name="editor" value="structured"');
    expect(html).toContain("Minimum publishable severity");
    expect(html).toContain('name="budget_behavior"');
    expect(html).toContain("Verifier (reconciliation pass — optional)");
    expect(html).toContain('name="verifier_model"');
    expect(html).toContain('name="verifier_timeout"');
    expect(html).toContain("Create a draft");
  });

  it("keeps the profiles list form-free and links to the create page", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);
    const html = await (await app.request("/config/profiles", { headers: { cookie: session } })).text();
    expect(html).toContain('href="/config/profiles/new"');
    expect(html).not.toContain('name="editor" value="structured"');
  });
});

describe("profile model test", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  async function operatorCsrf(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken, session };
  }

  function testBody(fields: Record<string, string>): string {
    return new URLSearchParams({ editor: "structured", action: "test", ...fields }).toString();
  }

  function stubOpencode(result: (model: string) => { exitCode: number; stderr?: string; text?: string }) {
    const calls: Parameters<OpenCodePort["run"]>[0][] = [];
    const opencode: OpenCodeLike = {
      async run(input) {
        calls.push(input);
        const outcome = result(input.model);
        return {
          stdout: outcome.stderr ?? "ok",
          stderr: outcome.stderr ?? "",
          exitCode: outcome.exitCode,
          text: outcome.text ?? "ok",
          usage: undefined as never,
        };
      },
    };
    return { calls, opencode };
  }

  it("probes deduped non-empty models sequentially, shows the pass notice, and saves nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { calls, opencode } = stubOpencode(() => ({ exitCode: 0 }));
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }), { opencode });
    const { cookie, csrfToken } = await operatorCsrf(app);
    const before = store.configs.listRevisions().length;

    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: testBody({
        csrf_token: csrfToken,
        name: "probe-me",
        reviewer_count: "3",
        reviewer_role_0: "correctness",
        reviewer_model_0: "anthropic/claude-4.5-sonnet",
        reviewer_role_1: "security",
        reviewer_model_1: "anthropic/claude-4.5-sonnet",
        reviewer_role_2: "maintainability",
        reviewer_model_2: "",
        router_model: "openai/gpt-5",
        verifier_model: "google/gemini-3-pro",
      }),
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("3 models reachable");
    expect(html).toContain("anthropic/claude-4.5-sonnet");
    expect(html).toContain("openai/gpt-5");
    expect(html).toContain("google/gemini-3-pro");
    // Dedupe by provider/model; sequential order router-then-reviewers isn't
    // guaranteed — only dedupe and full coverage are.
    expect(calls.map((call) => call.model).sort()).toEqual([
      "anthropic/claude-4.5-sonnet",
      "google/gemini-3-pro",
      "openai/gpt-5",
    ]);
    expect(calls[0].prompt).toContain("Reply with exactly the word: ok");
    expect(calls[0].timeoutMs).toBe(60_000);
    expect(calls[0].cwd).toContain("maomao-profile-test-");
    // The submitted values stay in the re-rendered form; nothing persisted.
    expect(html).toContain('value="probe-me"');
    expect(store.configs.listRevisions()).toHaveLength(before);
    log.mockRestore();
  });

  it("reports the failing model with its redacted detail and keeps values", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { opencode } = stubOpencode((model) =>
      model === "bad/model" ? { exitCode: 1, stderr: "boom no such provider", text: "" }
      : model === "mute/model" ? { exitCode: 0, text: "" }
      : { exitCode: 0 },
    );
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }), { opencode });
    const { cookie, csrfToken } = await operatorCsrf(app);

    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: testBody({
        csrf_token: csrfToken,
        name: "fails",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
        reviewer_model_0: "bad/model",
        router_model: "mute/model",
      }),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("2/2 models unreachable");
    expect(html).toContain("bad/model exited 1 (boom no such provider)");
    expect(html).toContain("mute/model produced no reply");
    expect(html).toContain('value="fails"');
    log.mockRestore();
  });

  it("probes from the draft edit path too, rendering on the edit page", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { calls, opencode } = stubOpencode(() => ({ exitCode: 0 }));
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }), { opencode });
    const { cookie, csrfToken } = await operatorCsrf(app);
    store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "medium" },
      createdBy: "octocat",
    });
    const draft = store.configs.listRevisions()[0];

    const response = await app.request(`/config/drafts/${draft.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: testBody({ csrf_token: csrfToken, name: "edited", router_model: "test/model" }),
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("1 model reachable");
    expect(html).toContain(`Edit draft #${draft.id}`);
    expect(calls.map((call) => call.model)).toEqual(["test/model"]);
    log.mockRestore();
  });

  it("short-circuits to a notice when every model field is empty", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { calls, opencode } = stubOpencode(() => ({ exitCode: 0 }));
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }), { opencode });
    const { cookie, csrfToken } = await operatorCsrf(app);

    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: testBody({ csrf_token: csrfToken, name: "nothing", reviewer_count: "1", reviewer_role_0: "correctness" }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Nothing to test");
    expect(calls).toHaveLength(0);
    log.mockRestore();
  });

  it("reports unavailable when there is no OpenCode runner", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf(app);

    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: testBody({ csrf_token: csrfToken, name: "no-runner", router_model: "test/model" }),
    });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("no OpenCode runner");
    log.mockRestore();
  });
});

describe("structured profile editor review fixes", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  async function operatorCsrf2(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken };
  }

  function structuredBody2(fields: Record<string, string>): string {
    return new URLSearchParams({ editor: "structured", action: "save", ...fields }).toString();
  }

  it("never persists from a boundary action click (up:0 on the first row)", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf2(app);
    const before = store.configs.listRevisions().length;
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody2({
        csrf_token: csrfToken,
        name: "never-saved",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
        action: "up:0",
      }),
    });
    expect(response.status).toBe(200);
    expect(store.configs.listRevisions().length).toBe(before);
    const html = await response.text();
    // Full-page render with an explanation, not a bare fragment.
    expect(html).toContain("New draft");
    expect(html).toContain("does not apply");
  });

  it("rejects a duplicate-role save at draft time, flagging the later row", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf2(app);
    const before = store.configs.listRevisions().length;
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody2({
        csrf_token: csrfToken,
        name: "dupes",
        reviewer_count: "2",
        reviewer_role_0: "correctness",
        reviewer_role_1: "correctness",
      }),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("role already used in reviewer 1");
    expect(store.configs.listRevisions().length).toBe(before);
  });

  it("rejects a zero-reviewer save with an explicit form error", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf2(app);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody2({
        csrf_token: csrfToken,
        name: "empty",
        reviewer_count: "0",
      }),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("At least one reviewer row is required");
    expect(store.configs.listRevisions().length).toBe(0);
  });

  it("flags invalid cost/token values instead of silently dropping them", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf2(app);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody2({
        csrf_token: csrfToken,
        name: "budgets",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
        max_cost_usd: "abc",
        max_tokens: "1.5",
      }),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("must be a positive number");
    expect(html).toContain("must be a positive whole number");
    expect(store.configs.listRevisions().length).toBe(0);
  });

  it("retains submitted values when a draft edit fails validation", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error("draft failed");
    const { cookie, csrfToken } = await operatorCsrf2(app);
    const response = await app.request(`/config/drafts/${created.revision.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody2({
        csrf_token: csrfToken,
        expected_edit_seq: String(created.revision.editSeq),
        name: "default",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
        reviewer_timeout_0: "abc",
        note: "my in-progress note",
      }),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    // The operator's in-progress edit survives; the stored definition is not
    // silently substituted.
    expect(html).toContain('value="abc"');
    expect(html).toContain('value="my in-progress note"');
    expect(html).toContain("timeout must be a positive number of seconds");
  });

  it("structural actions on the edit path target the draft, not a new draft", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error("draft failed");
    const { cookie, csrfToken } = await operatorCsrf2(app);
    const response = await app.request(`/config/drafts/${created.revision.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: structuredBody2({
        csrf_token: csrfToken,
        expected_edit_seq: String(created.revision.editSeq),
        name: "default",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
        action: "add",
      }),
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    // The re-rendered form keeps posting to the draft with the current edit_seq.
    expect(html).toContain(`action="/config/drafts/${created.revision.id}"`);
    expect(html).toContain(`value="${created.revision.editSeq}"`);
    expect(html).toContain("Reviewer 2");
    expect(store.configs.listRevisions().length).toBe(1);
  });
});

describe("structured editor review-bot round-2 fixes", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  async function operatorCsrf3(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken };
  }

  it("does not persist a reviewers: [] draft from a single blank row", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf3(app);
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        editor: "structured",
        action: "save",
        csrf_token: csrfToken,
        name: "blank-row",
        reviewer_count: "1",
        reviewer_role_0: "",
        reviewer_model_0: "",
        reviewer_timeout_0: "",
      }).toString(),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("At least one reviewer row is required");
    expect(store.configs.listRevisions().length).toBe(0);
  });

  it("answers an out-of-range move with a 200 re-render, not a 500", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf3(app);
    const before = store.configs.listRevisions().length;
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        editor: "structured",
        action: "up:1",
        csrf_token: csrfToken,
        name: "one-row",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
      }).toString(),
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    // The row is intact and still selected — no undefined blew up the render.
    expect(html).toContain('value="correctness" selected');
    expect(store.configs.listRevisions().length).toBe(before);
  });
});

describe("structured editor review-bot low fixes", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  async function operatorCsrf4(app: ReturnType<typeof createApp>) {
    const session = await operatorSession(app);
    const page = await app.request("/config/profiles", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    return { cookie: `${session}; ${csrfCookie}`, csrfToken };
  }

  it("associates every row error with the real paragraph id and shows all messages", async () => {
    const { app } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const { cookie, csrfToken } = await operatorCsrf4(app);
    // Both a bad model and a bad timeout on the same row.
    const response = await app.request("/config/drafts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        editor: "structured",
        action: "save",
        csrf_token: csrfToken,
        name: "row-errors",
        reviewer_count: "2",
        reviewer_role_0: "correctness",
        reviewer_role_1: "nobody",
        reviewer_model_0: "no slash model",
        reviewer_timeout_0: "-5",
      }).toString(),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    // Both messages render (previously only the first per-row error showed).
    expect(html).toContain("provider/model");
    expect(html).toContain("positive number of seconds");
    // The rendered id every control points at actually exists…
    expect(html).toMatch(/id="reviewer_row_0-error"[^]*aria-describedby="reviewer_row_0-error"/);
    // …and the never-rendered reviewer_role_N-error ids are gone from the DOM.
    expect(html).not.toContain('aria-describedby="reviewer_role_1-error"');
    expect(html).not.toContain('aria-describedby="reviewer_role_0-error"');
  });

  it("treats a malformed expected_edit_seq as the rendered sequence, not a conflict", async () => {
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const created = store.configs.createDraft({
      definition: { name: "default", reviewers: [{ role: "correctness" }], minPublishableSeverity: "info" },
      createdBy: "octocat",
    });
    if ("error" in created) throw new Error("draft failed");
    const { cookie, csrfToken } = await operatorCsrf4(app);
    const response = await app.request(`/config/drafts/${created.revision.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        editor: "structured",
        action: "save",
        csrf_token: csrfToken,
        expected_edit_seq: "abc",
        name: "default",
        reviewer_count: "2",
        reviewer_role_0: "correctness",
        reviewer_role_1: "security",
      }).toString(),
    });
    // The malformed hidden field falls back to the sequence the form was
    // rendered with — the save succeeds instead of a misleading 409.
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=draft-saved");
    expect(store.configs.getRevision(created.revision.id)?.definition.reviewers.map((r) => r.role)).toEqual([
      "correctness",
      "security",
    ]);
    // A genuinely stale numeric seq still conflicts.
    const stale = await app.request(`/config/drafts/${created.revision.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        editor: "structured",
        action: "save",
        csrf_token: csrfToken,
        expected_edit_seq: "0",
        name: "default",
        reviewer_count: "1",
        reviewer_role_0: "correctness",
      }).toString(),
    });
    expect(stale.status).toBe(409);
  });
});

describe("forge connection routes", () => {
  const gateEnv = { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" };

  function forgeExtras() {
    return {
      forgeConnections: new ForgeConnectionStore(openDb(":memory:"), Buffer.from(generateForgeKeyHex(), "hex")),
    };
  }

  it("redirects to home when the UI gate is off", async () => {
    const { app } = testApp();
    const response = await app.request("/connections");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
  });

  it("serves 503 when the gate is on but the forge key is not configured", async () => {
    const { app } = testApp(gateEnv);
    const session = await loginSession(app);
    const response = await app.request("/connections", { headers: { cookie: session.cookies } });
    expect(response.status).toBe(503);
  });

  it("renders the page when the store is configured", async () => {
    const extras = forgeExtras();
    const { app } = testApp(gateEnv, undefined, undefined, extras);
    const session = await loginSession(app);
    const response = await app.request("/connections", { headers: { cookie: session.cookies } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Forge connections");
    expect(html).toContain("Add a forge connection");
    expect(html).toContain("option value=\"forgejo\"");
  });

  it("rejects a connection whose URL violates the policy, without persisting", async () => {
    const extras = forgeExtras();
    const { app } = testApp(gateEnv, undefined, undefined, extras);
    const session = await loginSession(app);
    const response = await app.request("/connections", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        label: "acme",
        instanceUrl: "https://user:pass@gitlab.com",
        token: "glpat-token-value-1",
        webhookSecret: "whsec-value-1",
        csrf_token: session.csrfToken,
      }).toString(),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("error=");
    expect(extras.forgeConnections!.list("gitlab")).toHaveLength(0);
  });

  it("creates a connection and reports a failed probe while keeping the row", async () => {
    const extras = forgeExtras();
    const { app } = testApp(gateEnv, undefined, undefined, extras);
    const session = await loginSession(app);
    // Port 9 (discard) is unreachable in the test environment.
    const response = await app.request("/connections", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        label: "acme",
        instanceUrl: "http://127.0.0.1:9",
        token: "glpat-token-value-1",
        webhookSecret: "whsec-value-1",
        allowPrivateNetwork: "1",
        allowInsecureHttp: "1",
        csrf_token: session.csrfToken,
      }).toString(),
    });
    expect(response.status).toBe(303);
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain("validation failed");
    expect(extras.forgeConnections!.list("gitlab")).toHaveLength(1);
  });

  it("creates Forgejo connections with the v1 API base and GitLab-only policy fields disabled", async () => {
    const extras = forgeExtras();
    const { app } = testApp(gateEnv, undefined, undefined, extras);
    const session = await loginSession(app);
    const response = await app.request("/connections", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        provider: "forgejo",
        label: "forgejo-acme",
        instanceUrl: "http://127.0.0.1:9",
        token: "forgejo-token-value-1",
        tokenType: "project",
        webhookSecret: "whsec-value-1",
        allowPrivateNetwork: "1",
        allowInsecureHttp: "1",
        allowApprove: "1",
        csrf_token: session.csrfToken,
      }).toString(),
    });
    expect(response.status).toBe(303);
    const rows = extras.forgeConnections!.list("forgejo");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "forgejo", token_type: "pat", allow_approve: 0 });
    expect(rows[0]?.api_base_url).toBe("http://127.0.0.1:9/api/v1");
  });

  it("refuses duplicate label + origin connections", async () => {
    const extras = forgeExtras();
    const { app } = testApp(gateEnv, undefined, undefined, extras);
    const session = await loginSession(app);
    const post = (body: URLSearchParams) => {
      body.append("csrf_token", session.csrfToken);
      return app.request("/connections", {
        method: "POST",
        headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
    };
    await post(
      new URLSearchParams({
        label: "acme",
        instanceUrl: "https://gitlab.corp.example",
        token: "glpat-token-value-1",
        webhookSecret: "whsec-value-1",
      }),
    );
    const second = await post(
      new URLSearchParams({
        label: "acme",
        instanceUrl: "https://gitlab.corp.example",
        token: "glpat-token-value-2",
        webhookSecret: "whsec-value-2",
      }),
    );
    expect(decodeURIComponent(second.headers.get("location") ?? "")).toContain("already exists");
    expect(extras.forgeConnections!.list("gitlab")).toHaveLength(1);
  });

  it("404s deletion of an unknown connection", async () => {
    const extras = forgeExtras();
    const { app } = testApp(gateEnv, undefined, undefined, extras);
    const session = await loginSession(app);
    const response = await app.request("/connections/nope/delete", {
      method: "POST",
      headers: { cookie: session.cookies, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(session.csrfToken)}`,
    });
    expect(response.status).toBe(404);
  });
});
describe("gitlab webhook route", () => {
  function signedHeaders(secret: string, rawBody: string, webhookId: string) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = computeSignature(
      Buffer.from(secret.replace(/^whsec_/, ""), "base64"),
      webhookId,
      timestamp,
      rawBody,
    );
    return {
      "content-type": "application/json",
      "x-gitlab-event": "merge_request",
      "webhook-id": webhookId,
      "webhook-timestamp": timestamp,
      "webhook-signature": signature,
    };
  }

  it("verifies per-connection secrets and enqueues through the route", async () => {
    const forgeConnections = new ForgeConnectionStore(openDb(":memory:"), Buffer.from(generateForgeKeyHex(), "hex"));
    const { app } = testApp(
      {
        GITHUB_WEBHOOK_SECRET: "s3cret",
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: "k",
        REVIEWER_ROLES: "correctness,security",
      },
      undefined,
      undefined,
      { forgeConnections },
    );
    const secret = `whsec_${Buffer.from("unit-test-signing-secret-0000000000").toString("base64")}`;
    const { id } = forgeConnections.create({
      provider: "gitlab",
      label: "acme",
      instanceUrl: "https://gitlab.com",
      token: "glpat-connection-token",
      tokenType: "group",
      scopeType: "group",
      scopePath: "acme",
      webhookSecret: secret,
      allowPrivateNetwork: false,
      allowInsecureHttp: false,
      allowApprove: false,
    });
    const payload = JSON.stringify({
      object_kind: "merge_request",
      user: { id: 111, username: "octocat" },
      project: { id: 42, path_with_namespace: "acme/widgets" },
      object_attributes: {
        iid: 7,
        action: "open",
        state: "opened",
        title: "t",
        url: "https://gitlab.com/acme/widgets/-/merge_requests/7",
        source_branch: "feature",
        target_branch: "main",
        last_commit: { id: "headroute1" },
      },
    });
    const response = await app.request(`/webhooks/gitlab/${id}`, {
      method: "POST",
      headers: signedHeaders(secret, payload, "whid-route-1"),
      body: payload,
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { ok: boolean; jobId: number };
    expect(body.ok).toBe(true);
  });

  it("rejects bad secrets with 401 without leaking verification detail shape", async () => {
    const forgeConnections = new ForgeConnectionStore(openDb(":memory:"), Buffer.from(generateForgeKeyHex(), "hex"));
    const { app } = testApp(
      { GITHUB_WEBHOOK_SECRET: "s3cret", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "k", REVIEWER_ROLES: "correctness" },
      undefined,
      undefined,
      { forgeConnections },
    );
    const secret = `whsec_${Buffer.from("unit-test-signing-secret-0000000000").toString("base64")}`;
    const { id } = forgeConnections.create({
      provider: "gitlab",
      label: "acme",
      instanceUrl: "https://gitlab.com",
      token: "glpat-connection-token",
      tokenType: "group",
      scopeType: "group",
      scopePath: "acme",
      webhookSecret: secret,
      allowPrivateNetwork: false,
      allowInsecureHttp: false,
      allowApprove: false,
    });
    const response = await app.request(`/webhooks/gitlab/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gitlab-event": "merge_request" },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });
});
describe("home forge filter", () => {
  function enqueueForge(store: JobStore, overrides: Record<string, unknown> = {}) {
    return store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 42,
      prNumber: 7,
      prTitle: "t",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "a",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "feature",
      reviewers: [],
      ...overrides,
    }).job;
  }

  it("filters the home page by forge and marks the active chip", async () => {
    const { app, store } = testApp(
      {
        GITHUB_WEBHOOK_SECRET: "s3cret",
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: "k",
        REVIEWER_ROLES: "correctness,security",
      },
      undefined,
      undefined,
      {},
    );
    enqueueForge(store);
    enqueueForge(store, { provider: "gitlab", providerInstance: "gitlab.com", headSha: "gl-head" });
    const filtered = await app.request("/?forge=gitlab:gitlab.com");
    const html = await filtered.text();
    expect(html).toContain('data-forge="gitlab:gitlab.com"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain("All forges");
    // Only the GitLab job card renders under the filter.
    expect(html).toContain("acme/widgets !7");
    expect(html).toContain('aria-label="GitLab"');
    expect(html).not.toContain('aria-label="GitHub"');
    expect(html).not.toContain("[GitLab]");
    expect(html).not.toContain("[GitHub]");
  });

  it("keeps the filter when the filtered page is exhausted", async () => {
    const { app, store } = testApp(
      {
        GITHUB_WEBHOOK_SECRET: "s3cret",
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: "k",
        REVIEWER_ROLES: "correctness,security",
      },
      undefined,
      undefined,
      {},
    );
    enqueueForge(store);
    const gitlab = enqueueForge(store, { provider: "gitlab", providerInstance: "gitlab.com", headSha: "gl-head" });
    const exhausted = await app.request(`/?forge=gitlab:gitlab.com&before=${gitlab.id}`);
    const html = await exhausted.text();
    // Refill respects the filter: still exactly the GitLab job.
    expect(html).toContain("acme/widgets !7");
    expect(html).toContain('aria-label="GitLab"');
    expect(html).not.toContain('aria-label="GitHub"');
    expect(html).toContain('aria-current="true"');
  });

  it("hides the chips on single-forge stores and ignores stale forge params", async () => {
    const { app, store } = testApp(
      {
        GITHUB_WEBHOOK_SECRET: "s3cret",
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: "k",
        REVIEWER_ROLES: "correctness,security",
      },
      undefined,
      undefined,
      {},
    );
    enqueueForge(store);
    const home = await app.request("/?forge=gitlab:gitlab.com");
    const html = await home.text();
    expect(html).not.toContain('role="navigation" aria-label="Filter by forge"');
    // The single job renders unfiltered despite the bogus forge param.
    expect(html).toContain("acme/widgets #7");
    expect(html).toContain('aria-label="GitHub"');
    expect(html).not.toContain("[GitHub]");
  });
});

describe("ask-maomao chat routes", () => {
  const chatEnv = {
    GITHUB_WEBHOOK_SECRET: "s3cret",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "k",
    REVIEWER_ROLES: "correctness",
    MAOMAO_EXPLAIN_ENABLED: "true",
    MAOMAO_EXPLAIN_MAX_MESSAGES: "2",
  };

  function chatContextExtras(options: { fail?: boolean } = {}) {
    const store = new ChatStore(openDb(":memory:"));
    const service = new ChatService({
      config: loadConfig(chatEnv),
      chatStore: store,
      jobStore: new JobStore(openDb(":memory:")),
      forge: {
        forJob: () => ({
          cloneSpec: async () => ({
            cloneUrl: "https://example.test/acme/widgets.git",
            gitAuthArgs: [],
            remoteRef: "refs/pull/4/head",
            secrets: [],
          }),
        }),
      },
      checkout: {
        async prepare(input) {
          const dir = join("/tmp", `chat-route-${input.jobId}-${Date.now()}`, "repo");
          mkdirSync(dir, { recursive: true });
          return { dir: join(dir, ".."), repoDir: dir, diffPath: join(dir, "d"), metaPath: join(dir, "m") };
        },
        async cleanup() {},
      },
      opencode: {
        async run(input) {
          if (options.fail) {
            return { stdout: "", stderr: "model exploded: provider-key-in-stderr", exitCode: 1, text: "", usage: {} };
          }
          const text = `answer to: ${input.prompt.slice(-20)}`;
          input.onStdout?.(`{"type":"step_start","sessionID":"ses_route","part":{}}\n`);
          input.onStdout?.(`{"type":"reasoning","part":{"id":"r1","type":"reasoning","text":"checking the diff"}}\n`);
          input.onStdout?.(`{"type":"tool","part":{"id":"t1","type":"tool","tool":"read","state":{"status":"completed","output":"secret-should-not-stream"}}}\n`);
          input.onStdout?.(`{"type":"text","part":{"id":"p1","text":${JSON.stringify(text)}}}\n`);
          return { stdout: "s", stderr: "", exitCode: 0, text, usage: { totalTokens: 5, cost: 0.001, complete: true } };
        },
      },
    });
    return { chat: { service, store }, chatStore: store };
  }

  function seedJob(store: JobStore): number {
    return store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 9,
      prNumber: 4,
      prTitle: "Change example",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "dev",
      baseSha: "base111",
      headSha: "head999",
      baseRef: "main",
      headRef: "feat",
      reviewers: [],
    }).job.id;
  }

  it("404s when the explainer is disabled", async () => {
    const { app, store } = testApp();
    const jobId = seedJob(store);
    expect((await app.request(`/jobs/${jobId}/chat`)).status).toBe(404);
    expect((await app.request(`/jobs/${jobId}/chat/messages`, { method: "POST", body: "question=x", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(404);
  });

  it("answers a message and renders the transcript", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    const post = await app.request(`/jobs/${jobId}/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=What+does+this+change+do%3F",
    });
    expect(post.status).toBe(303);
    const page = await app.request(`/jobs/${jobId}/chat`);
    const html = await page.text();
    expect(html).toContain("What does this change do?");
    expect(html).toContain("answer to:");
    expect(html).toContain("Messages left");
    expect(html).toContain('id="maomao-chat-config"');
    expect(html).toContain('/jobs/' + jobId + '/chat/stream');
    expect(html).toContain(CHAT_BUNDLE_HREF);
    // The island's suggestion chips carry the job's findings.
    const configMatch = html.match(/<script id="maomao-chat-config" type="application\/json">([\s\S]*?)<\/script>/);
    expect(configMatch).toBeTruthy();
    const config = JSON.parse(configMatch![1]) as { suggestions?: string[] };
    expect(Array.isArray(config.suggestions)).toBe(true);
    expect(config.suggestions?.some((suggestion) => suggestion.startsWith("What does this change do"))).toBe(true);
    // Session bound for follow-ups.
    const conversation = extras.chatStore.activeConversationForJob(jobId);
    expect(conversation?.opencode_session_id).toBe("ses_route");
  });

  it("starts a new conversation on reset", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    await app.request(`/jobs/${jobId}/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=hi",
    });
    const before = extras.chatStore.activeConversationForJob(jobId);
    const reset = await app.request(`/jobs/${jobId}/chat/reset`, { method: "POST" });
    expect(reset.status).toBe(303);
    const after = extras.chatStore.activeConversationForJob(jobId);
    expect(after?.id).not.toBe(before?.id);
    expect(extras.chatStore.listMessages(after!.id)).toHaveLength(0);
  });

  it("surfaces budget exhaustion as a notice", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    for (let index = 0; index < 2; index += 1) {
      await app.request(`/jobs/${jobId}/chat/messages`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "question=again",
      });
    }
    const refused = await app.request(`/jobs/${jobId}/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=one more",
    });
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toBe(`/jobs/${jobId}/chat?error=budget-messages`);
    const page = await app.request(refused.headers.get("location")!);
    const html = await page.text();
    expect(html).toContain("Message limit reached");
    expect(html).toContain("This conversation reached its message limit (2); reset it to start a new one.");
  });

  it("redirects a blank question with a code, not the notice text", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    const blank = await app.request(`/jobs/${jobId}/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=",
    });
    expect(blank.status).toBe(303);
    expect(blank.headers.get("location")).toBe(`/jobs/${jobId}/chat?notice=empty`);
    const html = await (await app.request(blank.headers.get("location")!)).text();
    expect(html).toContain("Write a question first.");
  });

  it("does not put raw explainer errors in the redirect URL", async () => {
    const extras = chatContextExtras({ fail: true });
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    const failed = await app.request(`/jobs/${jobId}/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=why",
    });
    expect(failed.status).toBe(303);
    expect(failed.headers.get("location")).toBe(`/jobs/${jobId}/chat`);
    expect(failed.headers.get("location")).not.toContain("provider-key-in-stderr");
    expect(failed.headers.get("location")).not.toContain("error=");
    const html = await (await app.request(`/jobs/${jobId}/chat`)).text();
    expect(html).toContain("Last message failed");
    const crafted = await (await app.request(`/jobs/${jobId}/chat?error=${encodeURIComponent("sk-ant-secret-should-not-reach-url")}`)).text();
    expect(crafted).not.toContain("sk-ant-secret-should-not-reach-url");
  });

  async function readSse(response: Response): Promise<Array<Record<string, unknown>>> {
    const text = await response.text();
    const events: Array<Record<string, unknown>> = [];
    for (const frame of text.split("\n\n")) {
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          events.push(JSON.parse(line.slice(6)));
        } catch {
          // ignore malformed frames
        }
      }
    }
    return events;
  }

  it("streams deltas and done over SSE for a question", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    const response = await app.request(`/jobs/${jobId}/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=What+does+this+change+do%3F",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const events = await readSse(response);
    const deltas = events.filter((event) => "delta" in event);
    expect(deltas.length).toBeGreaterThan(0);
    expect(events.some((event) => event.reasoning === "checking the diff")).toBe(true);
    expect(events.some((event) => (event.tool as { name?: string } | undefined)?.name === "read")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("secret-should-not-stream");
    expect(events.at(-1)).toEqual({ done: true });
    const transcript = extras.chatStore.listMessages(extras.chatStore.activeConversationForJob(jobId)!.id);
    expect(transcript.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("reports budget exhaustion as an error event without a done frame", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp({ ...chatEnv, MAOMAO_EXPLAIN_MAX_MESSAGES: "1" }, undefined, undefined, extras);
    const jobId = seedJob(store);
    await app.request(`/jobs/${jobId}/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=first",
    });
    const response = await app.request(`/jobs/${jobId}/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=second",
    });
    expect(response.status).toBe(200);
    const events = await readSse(response);
    expect(events).toHaveLength(1);
    expect(String(events[0]?.error)).toContain("message limit");
  });

  it("answers an empty question with 400 before streaming", async () => {
    const extras = chatContextExtras();
    const { app, store } = testApp(chatEnv, undefined, undefined, extras);
    const jobId = seedJob(store);
    const response = await app.request(`/jobs/${jobId}/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "question=",
    });
    expect(response.status).toBe(400);
    expect((await response.json())).toEqual({ error: "Write a question first." });
  });

  it("404s the stream when the explainer is disabled", async () => {
    const { app, store } = testApp();
    const jobId = seedJob(store);
    expect(
      (await app.request(`/jobs/${jobId}/chat/stream`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "question=x",
      })).status,
    ).toBe(404);
  });

  it("serves the chat bundle from the build output", async () => {
    const { app } = testApp(chatEnv, undefined, undefined, chatContextExtras());
    const response = await app.request(CHAT_BUNDLE_HREF);
    expect([200, 404]).toContain(response.status); // 404 pre-build is the documented fallback
    if (response.status === 404) {
      expect(await response.text()).toContain("not built");
    }
  });

  it("shows the Ask Maomao link on the job page only when enabled", async () => {
    const enabled = testApp(chatEnv, undefined, undefined, chatContextExtras());
    const jobId = seedJob(enabled.store);
    const on = await (await enabled.app.request(`/jobs/${jobId}`)).text();
    expect(on).toContain("/jobs/" + jobId + "/chat");

    const off = testApp();
    const offJob = seedJob(off.store);
    const page = await (await off.app.request(`/jobs/${offJob}`)).text();
    expect(page).not.toContain("/jobs/" + offJob + "/chat");
  });
});

describe("global review pause", () => {
  const oauthEnv = {
    UI_SESSION_SECRET: "session-secret-for-tests",
    GITHUB_OAUTH_CLIENT_ID: "cid",
    GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    MAOMAO_ADMIN_GITHUB_IDS: "1001",
    MAOMAO_PUBLIC_URL: "https://maomao.example",
  };

  function enqueueReview(store: JobStore, jobType: "pr_review" | "stack_review" = "pr_review") {
    return store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 8,
      prTitle: "Hello",
      prBody: "",
      prHtmlUrl: "https://example.test",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
      jobType,
    });
  }

  it("toggles the switch, shows the banner everywhere, and blocks manual reviews", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp(oauthEnv, undefined, mockOauthFetch({ id: 1001, login: "octocat" }));
    const session = await operatorSession(app);

    const page = await app.request("/pause", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain("Pause all reviews");
    expect(html).not.toContain("pause-banner");

    // Enabling cancels every non-terminal review of both review job types,
    // across forge scopes (the GitLab-scoped job must die too).
    const prJob = enqueueReview(store);
    const stackJob = enqueueReview(store, "stack_review");
    const gitlabJob = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      provider: "gitlab",
      providerInstance: "gitlab.com",
      prNumber: 9,
      prTitle: "GL",
      prBody: "",
      prHtmlUrl: "https://gitlab.example/mr/9",
      prAuthor: "dev",
      baseSha: "b",
      headSha: "h",
      baseRef: "main",
      headRef: "f",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    });
    const paused = await app.request("/pause/global", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(paused.status).toBe(302);
    expect(paused.headers.get("location")).toContain("/pause?notice=");
    expect(store.getGlobalPause()?.actor).toBe("octocat");
    expect(store.getJob(prJob.job.id)?.state).toBe("cancelled");
    expect(store.getJob(prJob.job.id)?.cancelled_reason).toBe("reviews_paused");
    expect(store.getJob(stackJob.job.id)?.state).toBe("cancelled");
    expect(store.getJob(gitlabJob.job.id)?.state).toBe("cancelled");
    expect(store.getJob(gitlabJob.job.id)?.cancelled_reason).toBe("reviews_paused");

    // The banner renders on every page, including the home queue.
    const home = await app.request("/", { headers: { cookie: session } });
    expect(await home.text()).toContain("pause-banner");
    const pausePage = await app.request("/pause", { headers: { cookie: session } });
    const pauseHtml = await pausePage.text();
    expect(pauseHtml).toContain("pause-banner");
    expect(pauseHtml).toContain("All reviews paused");
    expect(pauseHtml).toContain("octocat");

    // The manual review form is blocked while paused.
    const blocked = await app.request("/reviews", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `url=${encodeURIComponent("https://github.com/acme/widgets/pull/8")}&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(blocked.status).toBe(400);
    expect(await blocked.text()).toContain("paused globally");

    // Resuming clears the row and the banner.
    const resumed = await app.request("/pause/global/end", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(resumed.status).toBe(302);
    expect(store.getGlobalPause()).toBeUndefined();
    const after = await app.request("/", { headers: { cookie: session } });
    expect(await after.text()).not.toContain("pause-banner");
    log.mockRestore();
  });

  it("rejects the global pause routes for password-only sessions", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, store } = testApp({ UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" });
    const { session } = await loginSession(app);
    const page = await app.request("/", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const denied = await app.request("/pause/global", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(denied.status).toBe(403);
    expect(store.getGlobalPause()).toBeUndefined();
    log.mockRestore();
  });
});

describe("appearance config routes", () => {
  it("saves instance-wide branding, applies it immediately, and clears it", async () => {
    const uiSettings = new UiSettingsStore(openDb(":memory:"));
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { uiSettings },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/appearance", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain("Appearance");
    expect(html).toContain('name="themePack"');
    expect(html).toContain('name="description"');

    const saved = await app.request("/config/appearance", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `themePack=mergehenna&copyFlavor=plain` +
        `&name=${encodeURIComponent("Review Desk")}` +
        `&tagline=${encodeURIComponent("Operator console")}` +
        `&description=${encodeURIComponent("Instance-local review frontend")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    expect(uiSettings.stored()).toMatchObject({
      themePack: "mergehenna",
      copyFlavor: "plain",
      name: "Review Desk",
    });

    const home = await app.request("/", { headers: { cookie: session } });
    const homeHtml = await home.text();
    expect(homeHtml).toContain('data-if-brand="mergehenna"');
    expect(homeHtml).toContain("Review Desk");

    const config = await app.request("/config", { headers: { cookie: session } });
    const configHtml = await config.text();
    expect(configHtml).toContain('data-if-brand="mergehenna"');
    expect(configHtml).toContain("Review Desk");

    const favicon = await app.request("/assets/favicon.svg");
    expect(await favicon.text()).toBe(themePackAssets("mergehenna").faviconSvg);

    const artifacts = await csrfArtifacts(await app.request("/config/appearance", { headers: { cookie: session } }));
    const cleared = await app.request("/config/appearance/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts.csrfToken)}`,
    });
    expect(cleared.status).toBe(303);
    const reset = await app.request("/", { headers: { cookie: session } });
    expect(await reset.text()).toContain('data-if-brand="apothecary"');
  });

  it("honors stored branding as soon as the app is created", async () => {
    const uiSettings = new UiSettingsStore(openDb(":memory:"));
    expect(uiSettings.save({ themePack: "mergehenna", name: "Boot Console" })).toEqual({ ok: true });
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { uiSettings },
    );
    const { session } = await loginSession(app);
    const home = await app.request("/", { headers: { cookie: session } });
    const html = await home.text();
    expect(html).toContain('data-if-brand="mergehenna"');
    expect(html).toContain("Boot Console");
  });

  it("keeps environment branding authoritative over stored values", async () => {
    const uiSettings = new UiSettingsStore(openDb(":memory:"));
    const { app } = testApp(
      {
        UI_PASSWORD: "hunter2",
        UI_SESSION_SECRET: "session-secret-for-tests",
        UI_INSTANCE_NAME: "Environment Console",
      },
      undefined,
      undefined,
      { uiSettings },
    );
    const { session } = await loginSession(app);
    const artifacts = await csrfArtifacts(await app.request("/config/appearance", { headers: { cookie: session } }));
    const saved = await app.request("/config/appearance", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `themePack=mergehenna&copyFlavor=&name=${encodeURIComponent("Stored Console")}&csrf_token=${encodeURIComponent(artifacts.csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    const home = await app.request("/", { headers: { cookie: session } });
    const html = await home.text();
    expect(html).toContain("Environment Console");
    expect(html).not.toContain("Stored Console");
    expect(html).toContain('data-if-brand="mergehenna"');
  });
});

describe("merge mode config routes", () => {
  it("renders, saves, validates, and clears operator merge-mode rules", async () => {
    const mergeModeSettings = new MergeModeSettingsStore(openDb(":memory:"));
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { mergeModeSettings },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/merge-modes", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain("Merge modes");
    expect(html).toContain("The default mode is");
    expect(html).toContain('name="providerInstance"');

    const invalid = await app.request("/config/merge-modes", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `provider=github&mergeMode=manual&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(invalid.status).toBe(400);
    expect(mergeModeSettings.list()).toEqual([]);

    const artifacts = await csrfArtifacts(await app.request("/config/merge-modes", { headers: { cookie: session } }));
    const saved = await app.request("/config/merge-modes", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `provider=github&providerInstance=github.com&repoFullName=${encodeURIComponent("acme/widgets")}&mergeMode=github_native_queue&csrf_token=${encodeURIComponent(artifacts.csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    expect(mergeModeSettings.effective({ provider: "github", instance: "github.com", repoFullName: "acme/widgets" })).toBe("github_native_queue");

    const rule = mergeModeSettings.list()[0]!;
    const deleteArtifacts = await csrfArtifacts(await app.request("/config/merge-modes", { headers: { cookie: session } }));
    const cleared = await app.request("/config/merge-modes/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${deleteArtifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `id=${rule.id}&csrf_token=${encodeURIComponent(deleteArtifacts.csrfToken)}`,
    });
    expect(cleared.status).toBe(303);
    expect(mergeModeSettings.list()).toEqual([]);
  });
});

describe("trusted checks config routes", () => {
  it("renders, saves, and clears operator-managed pinning", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const trustedCheckSettings = new TrustedCheckSettingsStore(openDb(":memory:"), loadConfig({}).trustedChecks);
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { trustedCheckSettings },
    );
    const { session } = await loginSession(app);
    const revision = "0123456789abcdef0123456789abcdef01234567";

    const page = await app.request("/config/trusted-checks", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain("Trusted checks");
    expect(html).toContain("not configured");
    expect(html).toContain('name="repoUrl"');
    expect(html).toContain('name="secrets"');

    const saved = await app.request("/config/trusted-checks", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `repoUrl=${encodeURIComponent("https://git.example.com/security/checks.git")}` +
        `&revision=${revision}` +
        `&secrets=1` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    expect(trustedCheckSettings.effective()).toMatchObject({
      repoUrl: "https://git.example.com/security/checks.git",
      revision,
      enabledChecks: ["secrets"],
    });

    const after = await app.request("/config/trusted-checks", { headers: { cookie: session } });
    const afterHtml = await after.text();
    expect(afterHtml).toContain("stored operator settings");
    expect(afterHtml).toContain("https://git.example.com/security/checks.git");
    expect(afterHtml).toContain("maomao/secrets");

    const artifacts = await csrfArtifacts(await app.request("/config/trusted-checks", { headers: { cookie: session } }));
    const cleared = await app.request("/config/trusted-checks/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts.csrfToken)}`,
    });
    expect(cleared.status).toBe(303);
    expect(trustedCheckSettings.status().source).toBe("none");
    log.mockRestore();
  });
  it("is read-only when environment variables pin trusted checks", async () => {
    const revision = "0123456789abcdef0123456789abcdef01234567";
    const env = loadConfig({
      MAOMAO_TRUSTED_CHECKS_PATH: "/opt/env-checks",
      MAOMAO_TRUSTED_CHECKS_REVISION: revision,
    }).trustedChecks;
    const trustedCheckSettings = new TrustedCheckSettingsStore(openDb(":memory:"), env);
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { trustedCheckSettings },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/trusted-checks", { headers: { cookie: session } });
    const html = await page.text();
    expect(html).toContain("environment variables (read-only here)");
    expect(html).toContain("/opt/env-checks");
    expect(html).not.toContain('action="/config/trusted-checks"');
  });
});

describe("telemetry config routes", () => {
  const telemetryCtx = () => {
    const dir = mkdtempSync(join(tmpdir(), "maomao-telemetry-"));
    const settingsPath = join(dir, "telemetry.json");
    return { telemetrySettings: new TelemetrySettingsStore(settingsPath), settingsPath };
  };

  it("renders the page, saves and clears per-channel settings without exposing secrets", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings, settingsPath } = telemetryCtx();
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings },
    );
    const { session } = await loginSession(app);

    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken, html } = await csrfArtifacts(page);
    expect(html).toContain("Telemetry");
    expect(html).toContain('data-channel="traces"');
    expect(html).toContain('data-channel="metrics"');
    expect(html).toContain('data-channel="logs"');
    expect(html).toContain("not configured");

    const saved = await app.request("/config/telemetry/traces", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `url-traces=${encodeURIComponent("https://oo.test/api/default/v1/traces")}` +
        `&traces-token=${encodeURIComponent("tok-abcdef-secret")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      traces: { url: "https://oo.test/api/default/v1/traces", token: "tok-abcdef-secret" },
    });
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);

    const after = await app.request("/config/telemetry", { headers: { cookie: session } });
    const afterHtml = await after.text();
    expect(afterHtml).toContain("custom override (stored)");
    expect(afterHtml).toContain("channel-specific credentials (stored)");
    expect(afterHtml).not.toContain("tok-abcdef-secret");
    expect(afterHtml).toContain('action="/config/telemetry/traces/test"');

    // Blank secret fields keep the stored auth.
    const page2 = await app.request("/config/telemetry", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    const saved2 = await app.request("/config/telemetry/traces", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `url-traces=${encodeURIComponent("https://oo2.test/api/default/v1/traces")}&csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(saved2.status).toBe(303);
    expect(telemetrySettings.get("traces")).toEqual({
      url: "https://oo2.test/api/default/v1/traces",
      token: "tok-abcdef-secret",
    });

    const page3 = await app.request("/config/telemetry", { headers: { cookie: session } });
    const artifacts3 = await csrfArtifacts(page3);
    const cleared = await app.request("/config/telemetry/traces/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts3.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts3.csrfToken)}`,
    });
    expect(cleared.status).toBe(303);
    expect(telemetrySettings.get("traces")).toBeUndefined();
    log.mockRestore();
  });

  it("shows env-derived status badges when env vars win, and still offers clear for shadowed stored config", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    telemetrySettings.set("metrics", { url: "https://stored.test/m", token: "storedtok-1234" });
    const { app } = testApp(
      {
        UI_PASSWORD: "hunter2",
        UI_SESSION_SECRET: "session-secret-for-tests",
        OPENOBSERVE_METRICS_URL: "https://env.test/api/default/v1/metrics",
        OPENOBSERVE_METRICS_TOKEN: "envtoken",
      },
      undefined,
      undefined,
      { telemetrySettings },
    );
    const { session } = await loginSession(app);
    const html = await (await app.request("/config/telemetry", { headers: { cookie: session } })).text();
    expect(html).toContain("OPENOBSERVE_METRICS_URL");
    expect(html).toContain("OPENOBSERVE_METRICS_TOKEN");
    expect(html).not.toContain("envtoken");
    // Stored entry is fully shadowed by env badges, but Clear must still render.
    expect(html).toContain('formaction="/config/telemetry/metrics/delete"');
    log.mockRestore();
  });

  it("saves a shared connection, derives channel endpoints, and probes the derived config", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings, settingsPath } = telemetryCtx();
    const calls: Array<{ url: string; auth?: string; body: string }> = [];
    const telemetryFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get("authorization") ?? undefined, body: String(init?.body) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const saved = await app.request("/config/telemetry/shared", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `baseUrl=${encodeURIComponent("https://oo.test/api/default")}` +
        `&stream=${encodeURIComponent("job_summaries")}` +
        `&email=${encodeURIComponent("ops@oo.test")}` +
        `&token=${encodeURIComponent("shared-token-1234")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      shared: {
        baseUrl: "https://oo.test/api/default",
        stream: "job_summaries",
        email: "ops@oo.test",
        token: "shared-token-1234",
      },
    });

    const after = await (await app.request("/config/telemetry", { headers: { cookie: session } })).text();
    expect(after).toContain("https://oo.test/api/default/v1/traces");
    expect(after).toContain("https://oo.test/api/default/job_summaries/_json");
    expect(after).toContain("derived from the shared connection");
    expect(after).toContain("using the shared credentials");
    expect(after).not.toContain("shared-token-1234");

    // A channel probe uses the derived endpoint and the shared credential.
    const page2 = await app.request("/config/telemetry", { headers: { cookie: session } });
    const artifacts2 = await csrfArtifacts(page2);
    const tested = await app.request("/config/telemetry/metrics/test", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts2.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts2.csrfToken)}`,
    });
    expect(tested.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://oo.test/api/default/v1/metrics");
    expect(calls[0].auth).toBe(`Basic ${Buffer.from("ops@oo.test:shared-token-1234").toString("base64")}`);
    expect(calls[0].body).toContain("maomao.telemetry_test");

    const page3 = await app.request("/config/telemetry", { headers: { cookie: session } });
    const artifacts3 = await csrfArtifacts(page3);
    const cleared = await app.request("/config/telemetry/shared/delete", {
      method: "POST",
      headers: { cookie: `${session}; ${artifacts3.csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(artifacts3.csrfToken)}`,
    });
    expect(cleared.status).toBe(303);
    expect(telemetrySettings.shared()).toBeUndefined();
    log.mockRestore();
  });

  it("probes the effective config on POST test and reports HTTP status", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings, settingsPath } = telemetryCtx();
    telemetrySettings.set("logs", {
      url: "https://oo.test/api/default/stream/_json",
      email: "logs@oo.test",
      token: "stored-token-xyz",
    });
    expect(existsSync(settingsPath)).toBe(true);
    const calls: Array<{ url: string; auth?: string; body: string }> = [];
    const telemetryFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get("authorization") ?? undefined, body: String(init?.body) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const tested = await app.request("/config/telemetry/logs/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(200);
    const testedHtml = await tested.text();
    expect(testedHtml).toContain("probe accepted");
    expect(testedHtml).toContain("HTTP 200");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://oo.test/api/default/stream/_json");
    expect(calls[0].auth).toBe(`Basic ${Buffer.from("logs@oo.test:stored-token-xyz").toString("base64")}`);
    expect(calls[0].body).toContain("maomao.telemetry_test");
    expect(testedHtml).not.toContain("stored-token-xyz");
    log.mockRestore();
  });

  it("env config wins over stored on the test route", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    telemetrySettings.set("metrics", { url: "https://stored.test/m", token: "storedtok" });
    const calls: Array<{ url: string; auth?: string; body: string }> = [];
    const telemetryFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get("authorization") ?? undefined, body: String(init?.body) });
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    const { app } = testApp(
      {
        UI_PASSWORD: "hunter2",
        UI_SESSION_SECRET: "session-secret-for-tests",
        OPENOBSERVE_METRICS_URL: "https://env.test/api/default/v1/metrics",
        OPENOBSERVE_METRICS_TOKEN: "envtoken",
        OPENOBSERVE_METRICS_EMAIL: "env@oo.test",
      },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const tested = await app.request("/config/telemetry/metrics/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://env.test/api/default/v1/metrics");
    expect(calls[0].auth).toBe(`Basic ${Buffer.from("env@oo.test:envtoken").toString("base64")}`);
    expect(calls[0].body).toContain("maomao.telemetry_test");
    const testedHtml = await tested.text();
    expect(testedHtml).toContain("HTTP 401");
    expect(testedHtml).not.toContain("envtoken");
    log.mockRestore();
  });

  it("ad-hoc test probes submitted values without persisting them", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings, settingsPath } = telemetryCtx();
    const calls: Array<{ url: string; auth?: string; body: string }> = [];
    const telemetryFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get("authorization") ?? undefined, body: String(init?.body) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const tested = await app.request("/config/telemetry/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `channel=traces` +
        `&url=${encodeURIComponent("https://adhoc.test/api/default/v1/traces")}` +
        `&user=${encodeURIComponent("probe-user")}&password=${encodeURIComponent("probe-pw")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(200);
    expect(await tested.text()).toContain("probe accepted");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://adhoc.test/api/default/v1/traces");
    expect(calls[0].auth).toBe(`Basic ${Buffer.from("probe-user:probe-pw").toString("base64")}`);
    expect(calls[0].body).toContain("maomao.telemetry_test");
    expect(existsSync(settingsPath)).toBe(false);
    log.mockRestore();
  });

  it("test route without any configured url reports the gap instead of probing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    let called = 0;
    const telemetryFetch = (async () => {
      called += 1;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);
    const tested = await app.request("/config/telemetry/traces/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    expect(await tested.text()).toContain("No traces endpoint configured");
    expect(called).toBe(0);
    log.mockRestore();
  });

  it("Test all probes every channel's effective config and renders a compact summary", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    telemetrySettings.setShared({
      baseUrl: "https://oo.test/api/default",
      stream: "maomao",
      token: "shared-token-1234",
    });
    const calls: string[] = [];
    const telemetryFetch = (async (input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const tested = await app.request("/config/telemetry/test-all", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(200);
    const html = await tested.text();
    expect(html).toContain("All three channels connected.");
    expect(calls).toEqual([
      "https://oo.test/api/default/v1/traces",
      "https://oo.test/api/default/v1/metrics",
      "https://oo.test/api/default/maomao/_json",
    ]);
    for (const row of ["traces", "metrics", "logs"]) {
      expect(html).toMatch(new RegExp(`<strong>${row}</strong> — Connected — HTTP 200`));
    }
    expect(html).not.toContain("shared-token-1234");
    log.mockRestore();
  });

  it("Test all reports a failing channel with status and effective URL", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    telemetrySettings.setShared({ baseUrl: "https://oo.test/api/default", stream: "maomao" });
    const telemetryFetch = (async (input: Parameters<typeof fetch>[0]) => {
      return String(input).includes("v1/metrics")
        ? new Response("unauthorized", { status: 401 })
        : new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const tested = await app.request("/config/telemetry/test-all", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    const html = await tested.text();
    expect(html).toContain("1 of 3 channel probes failed.");
    expect(html).toContain("metrics</strong> — HTTP 401");
    expect(html).toContain("https://oo.test/api/default/v1/metrics");
    log.mockRestore();
  });

  it("shared/delete-auth clears the credential but keeps base URL and stream", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    telemetrySettings.setShared({
      baseUrl: "https://oo.test/api/default",
      stream: "maomao",
      token: "shared-token-1234",
    });
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const cleared = await app.request("/config/telemetry/shared/delete-auth", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(cleared.status).toBe(303);
    expect(telemetrySettings.shared()).toEqual({ baseUrl: "https://oo.test/api/default", stream: "maomao" });
    log.mockRestore();
  });

  it("rejects a Base URL that already has a channel suffix, and a stream that is a URL", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings, settingsPath } = telemetryCtx();
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const badBase = await app.request("/config/telemetry/shared", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `baseUrl=${encodeURIComponent("https://oo.test/api/default/v1/traces")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(badBase.status).toBe(400);
    expect(await badBase.text()).toContain("Enter the OpenObserve organization API base URL instead");

    const badStream = await app.request("/config/telemetry/shared", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `baseUrl=${encodeURIComponent("https://oo.test/api/default")}` +
        `&stream=${encodeURIComponent("https://oo.test/api/default/maomao/_json")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(badStream.status).toBe(400);
    expect(await badStream.text()).toContain("Enter only the stream name");
    expect(existsSync(settingsPath)).toBe(false);
    log.mockRestore();
  });

  it("reports HTML responses from the probe as a wrong-endpoint hint instead of dumping markup", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    telemetrySettings.setShared({ baseUrl: "https://oo.test/api/default", stream: "maomao" });
    const telemetryFetch = (async () =>
      new Response("<html><body>login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch;
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings, telemetryFetch },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const tested = await app.request("/config/telemetry/traces/test", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(tested.status).toBe(400);
    const html = await tested.text();
    expect(html).toContain("Received an HTML response instead of an OpenObserve telemetry response");
    expect(html).not.toContain("<body>login</body>");
    log.mockRestore();
  });

  it("warns when both a token and user/password are saved on the shared connection", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { telemetrySettings } = telemetryCtx();
    const { app } = testApp(
      { UI_PASSWORD: "hunter2", UI_SESSION_SECRET: "session-secret-for-tests" },
      undefined,
      undefined,
      { telemetrySettings },
    );
    const { session } = await loginSession(app);
    const page = await app.request("/config/telemetry", { headers: { cookie: session } });
    const { csrfCookie, csrfToken } = await csrfArtifacts(page);

    const saved = await app.request("/config/telemetry/shared", {
      method: "POST",
      headers: { cookie: `${session}; ${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
      body:
        `baseUrl=${encodeURIComponent("https://oo.test/api/default")}` +
        `&token=${encodeURIComponent("o2oi-token-1234")}` +
        `&user=${encodeURIComponent("some-user")}&password=${encodeURIComponent("some-pw")}` +
        `&csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(saved.status).toBe(303);
    const location = saved.headers.get("location") ?? "";
    expect(decodeURIComponent(location)).toContain("the ingestion token will be used");
    log.mockRestore();
  });
});

describe("merge-group job UI", () => {
  it("labels merge-group jobs and omits LLM review sections", async () => {
    const { app, store } = testApp();
    const created = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 1,
      prNumber: 8,
      prTitle: "GitHub merge group for main",
      prBody: "",
      prHtmlUrl: "https://github.com/acme/widgets/pull/8",
      prAuthor: "github-merge-queue",
      baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      baseRef: "main",
      headRef: "refs/heads/gh-readonly-queue/main/pr-8",
      reviewers: [],
      jobType: "merge_group_check",
      dedupKey: "merge-group:refs/heads/gh-readonly-queue/main/pr-8",
      mergeGroupJson: JSON.stringify({ pullRequests: [] }),
    });
    store.setJobState(created.job.id, "completed");

    const detail = await app.request(`/jobs/${created.job.id}`);
    expect(detail.status).toBe(200);
    const html = await detail.text();
    expect(html).toContain("Merge group · acme/widgets");
    expect(html).toContain("deterministic trusted checks");
    expect(html).not.toContain("<h2>Reviewers</h2>");
    expect(html).not.toContain("<h2>Aggregator</h2>");
    expect(html).not.toContain("<dt>GitHub review</dt>");
    expect(html).not.toContain("View on GitHub");

    const home = await app.request("/");
    const homeHtml = await home.text();
    expect(homeHtml).toContain('value="merge_group_check"');
    expect(homeHtml).toContain('Merge group · job');
    expect(homeHtml).not.toContain('acme/widgets #8 · GitHub merge group');
  });
});

describe("stack review verdict badges", () => {
  it("renders aggregated verdicts on GET /jobs/:id and the home queue", async () => {
    const { app, store } = testApp();
    const stack = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 9,
      prNumber: 42,
      prTitle: "top of stack",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "alice",
      baseSha: "b41",
      headSha: "h42",
      baseRef: "main",
      headRef: "feat-b",
      reviewers: [{ role: "stack_cumulative", title: "Stack cumulative" }],
      jobType: "stack_review",
      dedupKey: "stack:s1",
    }).job;
    store.insertStackMembers(stack.id, [
      { position: 1, prNumber: 41, baseRef: "main", headRef: "feat-a", baseSha: "b41", headSha: "h41" },
      { position: 2, prNumber: 42, baseRef: "feat-a", headRef: "feat-b", baseSha: "h41", headSha: "h42" },
    ]);
    const members = store.listStackMembers(stack.id);
    const first = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 9,
      prNumber: 41,
      prTitle: "member 1",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "alice",
      baseSha: "b41",
      headSha: "h41",
      baseRef: "main",
      headRef: "feat-a",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    }).job;
    const second = store.enqueue({
      repoFullName: "acme/widgets",
      repoOwner: "acme",
      repoName: "widgets",
      installationId: 9,
      prNumber: 42,
      prTitle: "member 2",
      prBody: "",
      prHtmlUrl: "",
      prAuthor: "alice",
      baseSha: "h41",
      headSha: "h42",
      baseRef: "feat-a",
      headRef: "feat-b",
      reviewers: [{ role: "correctness", title: "Correctness" }],
    }).job;
    store.patchStackMember(members[0]!.id, { memberJobId: first.id, state: "done" });
    store.patchStackMember(members[1]!.id, { memberJobId: second.id, state: "done" });
    store.setJobState(first.id, "completed");
    store.setJobState(second.id, "completed");
    store.patchJob(first.id, { review_event: "APPROVE", github_review_id: "r-approve" });
    store.patchJob(second.id, { review_event: "REQUEST_CHANGES", github_review_id: "r-changes" });
    store.setJobState(stack.id, "completed");

    const detail = await app.request(`/jobs/${stack.id}`);
    expect(detail.status).toBe(200);
    const html = await detail.text();
    expect(html).toMatch(/<dt>State<\/dt>\s*<dd>[\s\S]*?state-changes-requested/);
    expect(html).toContain("state-approved");
    expect(html).toContain("Requested changes");
    expect(html).toContain("Approved");
    expect(html).toContain("stack-member");

    const homeHtml = await (await app.request("/")).text();
    expect(homeHtml).toContain("state-changes-requested");
    expect(homeHtml).toContain("st-approved");
    expect(homeHtml).toContain("st-changes-requested");
  });
});
