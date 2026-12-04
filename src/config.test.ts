import { describe, expect, it } from "vitest";
import { assertRuntimeConfig, loadConfig } from "./config.js";
import { parseBoolean, parseCsv, parseIdList, parseNumber } from "./util.js";
import { generateForgeKeyHex } from "./forge/secretbox.js";

describe("forge boot validation", () => {
  const githubEnv = {
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----",
    GITHUB_WEBHOOK_SECRET: "secret",
  };
  const forgeKeyEnv = { MAOMAO_FORGE_KEY: generateForgeKeyHex() };

  it("still requires the GitHub App when no forge path exists", () => {
    expect(() => assertRuntimeConfig(loadConfig({}))).toThrow(/GITHUB_APP_ID/);
    expect(() => assertRuntimeConfig(loadConfig({ ...forgeKeyEnv }))).toThrow(/GITHUB_APP_ID/);
    expect(() =>
      assertRuntimeConfig(loadConfig(githubEnv), { forgeConnections: 0, gitlabBootstrap: false }),
    ).not.toThrow();
  });

  it("lets a GitLab-only deployment boot without GitHub App credentials", () => {
    expect(() =>
      assertRuntimeConfig(loadConfig(forgeKeyEnv), { forgeConnections: 1, gitlabBootstrap: false }),
    ).not.toThrow();
    expect(() =>
      assertRuntimeConfig(loadConfig(forgeKeyEnv), { forgeConnections: 0, gitlabBootstrap: true }),
    ).not.toThrow();
  });

  it("requires MAOMAO_FORGE_KEY whenever a GitLab forge path exists", () => {
    expect(() =>
      assertRuntimeConfig(loadConfig({}), { forgeConnections: 2, gitlabBootstrap: false }),
    ).toThrow(/MAOMAO_FORGE_KEY/);
    expect(() => assertRuntimeConfig(loadConfig({}), { forgeConnections: 0, gitlabBootstrap: true })).toThrow(
      /MAOMAO_FORGE_KEY/,
    );
  });

  it("rejects a partial GitLab bootstrap", () => {
    expect(() => loadConfig({ GITLAB_BASE_URL: "https://gitlab.com" })).toThrow(/must be set together/);
    expect(() => loadConfig({ GITLAB_BASE_URL: "https://gitlab.com", GITLAB_TOKEN: "t" })).toThrow(
      /must be set together/,
    );
    const config = loadConfig({
      ...githubEnv,
      ...forgeKeyEnv,
      GITLAB_BASE_URL: "https://gitlab.com",
      GITLAB_TOKEN: "glpat-t",
      GITLAB_WEBHOOK_SECRET: "s",
    });
    expect(config.gitlabBootstrap).toEqual({
      baseUrl: "https://gitlab.com",
      token: "glpat-t",
      webhookSecret: "s",
    });
  });
});

describe("loadConfig", () => {
  it("trusts no proxy hops by default and accepts explicit nonnegative counts", () => {
    expect(loadConfig({}).trustProxyHops).toBe(0);
    expect(loadConfig({ TRUST_PROXY_HOPS: "0" }).trustProxyHops).toBe(0);
    expect(loadConfig({ TRUST_PROXY_HOPS: "2" }).trustProxyHops).toBe(2);
  });

  it.each(["-1", "1.5", "1oops", "true", "9007199254740992"])("rejects invalid TRUST_PROXY_HOPS=%s", (value) => {
    expect(() => loadConfig({ TRUST_PROXY_HOPS: value })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it("loads defaults and reviewer roles from env", () => {
    const config = loadConfig({
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----\\nABC\\n-----END KEY-----",
      GITHUB_WEBHOOK_SECRET: "secret",
      REVIEWER_ROLES: "correctness,security",
      REVIEW_DRAFTS: "true",
      POST_EMPTY_REVIEW: "0",
      OPENCODE_REVIEWER_CONCURRENCY: "3",
    });
    expect(config.github.appId).toBe("1");
    expect(config.github.privateKey).toContain("BEGIN KEY");
    expect(config.reviewers.map((r) => r.id)).toEqual(["correctness", "security"]);
    expect(config.reviewDrafts).toBe(true);
    expect(config.postEmptyReview).toBe(false);
    expect(config.opencode.reviewerConcurrency).toBe(3);
    expect(config.pullRequestActions).toContain("ready_for_review");
    expect(config.allowedGithubAccountIds).toEqual([]);
    expect(config.allowedGithubRepositoryIds).toEqual([]);
    expect(config.overrideAuthors).toEqual([]);
    expect(config.maxDiffBytes).toBe(1_048_576);
    expect(config.repoRateLimitPerWindow).toBe(6);
    expect(config.stackTokenCap).toBe(10_000_000);
    expect(config.opencode.maxRetries).toBe(1);
    expect(config.issueCreationEnabled).toBe(false);
    expect(config.jobSummaries).toBe(true);
    expect(config.reviewRoundCap).toBe(3);
  });

  it("parses GITHUB_REVIEW_ROUND_CAP and treats 0 as disabled", () => {
    expect(loadConfig({ GITHUB_REVIEW_ROUND_CAP: "5" }).reviewRoundCap).toBe(5);
    expect(loadConfig({ GITHUB_REVIEW_ROUND_CAP: "0" }).reviewRoundCap).toBe(0);
    expect(loadConfig({ GITHUB_REVIEW_ROUND_CAP: "-2" }).reviewRoundCap).toBe(0);
  });

  it("enables terminal job summaries by default and honors JOB_SUMMARIES=false", () => {
    expect(loadConfig({}).jobSummaries).toBe(true);
    expect(loadConfig({ JOB_SUMMARIES: "false" }).jobSummaries).toBe(false);
    expect(loadConfig({ JOB_SUMMARIES: "0" }).jobSummaries).toBe(false);
  });

  it("enables scan issue creation only when explicitly configured", () => {
    expect(loadConfig({ GITHUB_ISSUE_CREATION_ENABLED: "true" }).issueCreationEnabled).toBe(true);
    expect(loadConfig({ GITHUB_ISSUE_CREATION_ENABLED: "false" }).issueCreationEnabled).toBe(false);
  });

  it("registers the queue-badge reviewer only when explicitly configured", () => {
    expect(loadConfig({ GITHUB_REQUEST_REVIEWER_ON_ENQUEUE: "true" }).requestReviewerOnEnqueue).toBe(true);
    expect(loadConfig({ GITHUB_REQUEST_REVIEWER_ON_ENQUEUE: "false" }).requestReviewerOnEnqueue).toBe(false);
    expect(loadConfig({}).requestReviewerOnEnqueue).toBe(false);
  });

  it("parses numeric GitHub allowlists and defense-in-depth limits", () => {
    const config = loadConfig({
      ALLOWED_GITHUB_ACCOUNT_IDS: "1001, 2002, 1001",
      ALLOWED_GITHUB_REPOSITORY_IDS: " 555 777 ",
      MAX_DIFF_BYTES: "2048",
      REPO_RATE_LIMIT_PER_WINDOW: "3",
      REPO_RATE_WINDOW_MS: "1000",
      STACK_TOKEN_CAP: "2500000",
      OPENCODE_MAX_RETRIES: "99",
    });
    expect(config.allowedGithubAccountIds).toEqual([1001, 2002]);
    expect(config.allowedGithubRepositoryIds).toEqual([555, 777]);
    expect(config.maxDiffBytes).toBe(2048);
    expect(config.repoRateLimitPerWindow).toBe(3);
    expect(config.repoRateWindowMs).toBe(1000);
    expect(config.stackTokenCap).toBe(2_500_000);
    expect(config.opencode.maxRetries).toBe(5);
  });

  it("clamps STACK_TOKEN_CAP at 0 (disabled) and falls back to 10M when unparsable (issue #136)", () => {
    expect(loadConfig({ STACK_TOKEN_CAP: "0" }).stackTokenCap).toBe(0);
    expect(loadConfig({ STACK_TOKEN_CAP: "-5" }).stackTokenCap).toBe(0);
    expect(loadConfig({ STACK_TOKEN_CAP: "abc" }).stackTokenCap).toBe(10_000_000);
  });

  it("parses maintainer override logins case-insensitively", () => {
    const config = loadConfig({ MAOMAO_OVERRIDE_AUTHORS: "Szefowo, octocat" });
    expect(config.overrideAuthors).toEqual(["szefowo", "octocat"]);
  });

  it("fails fast when an allowlist contains non-numeric tokens", () => {
    expect(() =>
      loadConfig({
        ALLOWED_GITHUB_ACCOUNT_IDS: "1001, not-an-id, 2002",
      }),
    ).toThrow(/ALLOWED_GITHUB_ACCOUNT_IDS/);
    expect(() =>
      loadConfig({
        ALLOWED_GITHUB_REPOSITORY_IDS: "R_kgDOabc",
      }),
    ).toThrow(/REST numeric IDs/);
  });

  it("fails fast when OPENCODE_TIMEOUT_MS is not positive", () => {
    const base = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "k", GITHUB_WEBHOOK_SECRET: "s" };
    expect(() => assertRuntimeConfig(loadConfig({ ...base, OPENCODE_TIMEOUT_MS: "0" }))).toThrow(/OPENCODE_TIMEOUT_MS/);
    expect(() => assertRuntimeConfig(loadConfig({ ...base, OPENCODE_TIMEOUT_MS: "-5" }))).toThrow(/OPENCODE_TIMEOUT_MS/);
  });

  it("reads UI password aliases and rejects a half-configured gate", () => {
    const config = loadConfig({
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "k",
      GITHUB_WEBHOOK_SECRET: "s",
      MAOMAO_UI_PASSWORD: "pw",
      UI_SESSION_SECRET: "session-secret",
    });
    expect(config.uiPassword).toBe("pw");
    expect(config.uiSessionSecret).toBe("session-secret");
    expect(() =>
      assertRuntimeConfig(
        loadConfig({
          GITHUB_APP_ID: "1",
          GITHUB_APP_PRIVATE_KEY: "k",
          GITHUB_WEBHOOK_SECRET: "s",
          UI_PASSWORD: "pw",
        }),
      ),
    ).toThrow(/UI_PASSWORD requires UI_SESSION_SECRET/);
  });

  it("rejects half-configured GitHub OAuth", () => {
    const base = {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "k",
      GITHUB_WEBHOOK_SECRET: "s",
      UI_SESSION_SECRET: "session-secret",
      MAOMAO_ADMIN_GITHUB_IDS: "1001",
      MAOMAO_PUBLIC_URL: "https://maomao.example",
    };
    expect(() =>
      assertRuntimeConfig(loadConfig({ ...base, GITHUB_OAUTH_CLIENT_ID: "cid" })),
    ).toThrow(/GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET/);
    expect(() =>
      assertRuntimeConfig(loadConfig({ ...base, GITHUB_OAUTH_CLIENT_SECRET: "csecret" })),
    ).toThrow(/GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET/);
    expect(() =>
      assertRuntimeConfig(
        loadConfig({ ...base, GITHUB_OAUTH_CLIENT_ID: "cid", GITHUB_OAUTH_CLIENT_SECRET: "csecret", MAOMAO_ADMIN_GITHUB_IDS: "" }),
      ),
    ).toThrow(/MAOMAO_ADMIN_GITHUB_IDS/);
    expect(() =>
      assertRuntimeConfig(
        loadConfig({ ...base, GITHUB_OAUTH_CLIENT_ID: "cid", GITHUB_OAUTH_CLIENT_SECRET: "csecret", UI_SESSION_SECRET: "" }),
      ),
    ).toThrow(/UI_SESSION_SECRET/);
    expect(() =>
      assertRuntimeConfig(
        loadConfig({ ...base, GITHUB_OAUTH_CLIENT_ID: "cid", GITHUB_OAUTH_CLIENT_SECRET: "csecret", MAOMAO_PUBLIC_URL: "" }),
      ),
    ).toThrow(/MAOMAO_PUBLIC_URL/);
    expect(() =>
      assertRuntimeConfig(
        loadConfig({ ...base, GITHUB_OAUTH_CLIENT_ID: "cid", GITHUB_OAUTH_CLIENT_SECRET: "csecret" }),
      ),
    ).not.toThrow();
  });

  it("rejects UI_LOCAL_LOGIN without a password gate", () => {
    expect(() =>
      assertRuntimeConfig(
        loadConfig({
          GITHUB_APP_ID: "1",
          GITHUB_APP_PRIVATE_KEY: "k",
          GITHUB_WEBHOOK_SECRET: "s",
          UI_LOCAL_LOGIN: "true",
        }),
      ),
    ).toThrow(/UI_LOCAL_LOGIN requires both UI_PASSWORD and UI_SESSION_SECRET/);
  });

  it("supports unknown reviewer ids", () => {
    const config = loadConfig({
      REVIEWER_ROLES: "perf",
      REVIEWER_PROMPT_PERF: "Look for hot loops.",
    });
    expect(config.reviewers).toEqual([
      expect.objectContaining({ id: "perf", prompt: "Look for hot loops." }),
    ]);
  });

  it("loads routing and poison-alert defaults without hardcoded models", () => {
    const config = loadConfig({
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "k",
      GITHUB_WEBHOOK_SECRET: "s",
    });
    expect(config.routing.mode).toBe("hybrid");
    expect(config.poisonAlert.policy).toBe("internal_and_external");
    expect(config.poisonAlert.internal.enabled).toBe(false);
    expect(config.poisonAlert.internal.model).toBe("");
    expect(config.poisonAlert.external.targets).toEqual([]);
    expect(JSON.stringify(config)).not.toMatch(/glm-5\.3/i);
    expect(JSON.stringify(config)).not.toMatch(/marller/i);
  });

  it("loads optional data-integrity roles from the known catalog", () => {
    const config = loadConfig({ REVIEWER_ROLES: "correctness,data-integrity" });
    expect(config.reviewers.map((role) => role.id)).toEqual(["correctness", "data-integrity"]);
  });
});

describe("instance branding", () => {
  it("defaults to Maomao with the apothecary visual and copy packs", () => {
    const config = loadConfig({});
    expect(config.branding).toEqual({
      name: "Maomao",
      tagline: "PR examination console",
      description: "Self-hosted multi-agent pull request review powered by OpenCode.",
      themePack: "apothecary",
      copyFlavor: "apothecary",
    });
    expect(config.uiFlavor).toBe("apothecary");
  });

  it("loads mergehenna defaults and keeps visual and copy selection independent", () => {
    const config = loadConfig({
      UI_THEME_PACK: "mergehenna",
      UI_FLAVOR: "plain",
      UI_INSTANCE_NAME: "Henhouse",
      UI_INSTANCE_TAGLINE: "Reviews with feathers",
      UI_INSTANCE_DESCRIPTION: "A custom review instance.",
    });
    expect(config.branding).toEqual({
      name: "Henhouse",
      tagline: "Reviews with feathers",
      description: "A custom review instance.",
      themePack: "mergehenna",
      copyFlavor: "plain",
    });
    expect(config.uiFlavor).toBe("plain");
  });

  it("loads a primary mention with legacy and configured aliases", () => {
    expect(loadConfig({}).poisonAlert.mentionName).toBe("maomao");
    expect(loadConfig({}).poisonAlert.mentionAliases).toEqual([]);
    expect(loadConfig({ MAOMAO_MENTION: "@mergehenna" }).poisonAlert).toMatchObject({
      mentionName: "mergehenna",
      mentionAliases: ["maomao"],
    });
    expect(loadConfig({ MAOMAO_MENTION: "mergehenna", MAOMAO_MENTION_ALIASES: "maomao, staging_bot" }).poisonAlert.mentionAliases).toEqual(["maomao", "staging_bot"]);
    expect(loadConfig({ MAOMAO_MENTION: "mergehenna", MAOMAO_MENTION_ALIASES: "none" }).poisonAlert.mentionAliases).toEqual([]);
    expect(loadConfig({ MAOMAO_MENTION: "mergehenna", MAOMAO_MENTION_ALIASES: "" }).poisonAlert.mentionAliases).toEqual([]);
    expect(() => loadConfig({ MAOMAO_MENTION: "two words" })).toThrow(/MAOMAO_MENTION/);
  });

  it("uses a selected theme pack's copy flavor by default and rejects invalid choices", () => {
    expect(loadConfig({ UI_THEME_PACK: "mergehenna" }).uiFlavor).toBe("mergehenna");
    expect(() => loadConfig({ UI_THEME_PACK: "copper" })).toThrow(/UI_THEME_PACK/);
    expect(() => loadConfig({ UI_FLAVOR: "cat" })).toThrow(/UI_FLAVOR/);
    expect(() => loadConfig({ UI_INSTANCE_NAME: "two\nlines" })).toThrow(/UI_INSTANCE_NAME/);
  });
});

describe("env parsers", () => {
  it("parses booleans, csv, and numbers", () => {
    expect(parseBoolean("yes", false)).toBe(true);
    expect(parseBoolean("off", true)).toBe(false);
    expect(parseCsv("a, b,,c")).toEqual(["a", "b", "c"]);
    expect(parseNumber("0.30", 0)).toBe(0.3);
  });

  it("parses positive numeric GitHub ids and fails fast on junk", () => {
    expect(parseIdList("")).toEqual([]);
    expect(parseIdList("1, 02, 1")).toEqual([1, 2]);
    expect(parseIdList(" 9\n10 ")).toEqual([9, 10]);
    expect(() => parseIdList("1, -3, foo", "ALLOWED_GITHUB_ACCOUNT_IDS")).toThrow(
      /ALLOWED_GITHUB_ACCOUNT_IDS contains non-numeric/,
    );
    expect(() => parseIdList(",", "ALLOWED_GITHUB_REPOSITORY_IDS")).toThrow(
      /ALLOWED_GITHUB_REPOSITORY_IDS is set but contains no positive/,
    );
  });
});

describe("trusted checks boot validation", () => {
  it("requires one immutable source and a full pinned revision", () => {
    expect(() => assertRuntimeConfig(loadConfig({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----", GITHUB_WEBHOOK_SECRET: "secret", MAOMAO_TRUSTED_CHECKS_PATH: "/trusted" }))).toThrow(/TRUSTED_CHECKS_REVISION/);
    expect(() =>
      assertRuntimeConfig(
        loadConfig({
          GITHUB_APP_ID: "1",
          GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----",
          GITHUB_WEBHOOK_SECRET: "secret",
          MAOMAO_TRUSTED_CHECKS_PATH: "/trusted",
          MAOMAO_TRUSTED_CHECKS_REPO_URL: "https://example.com/trusted.git",
          MAOMAO_TRUSTED_CHECKS_REVISION: "0123456789abcdef0123456789abcdef01234567",
        }),
      ),
    ).toThrow(/not both/);
    expect(() =>
      assertRuntimeConfig(
        loadConfig({
          MAOMAO_TRUSTED_CHECKS_PATH: "/trusted",
          MAOMAO_TRUSTED_CHECKS_REVISION: "0123456789abcdef0123456789abcdef01234567",
        }),
      ),
    ).toThrow(/GITHUB_APP_ID/);
  });
});
