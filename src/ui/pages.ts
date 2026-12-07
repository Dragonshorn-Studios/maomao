import type { JobRow, JobStore, ReviewerRunRow, WebhookDeliveryRow } from "../jobs/store.js";
import { forgeBadgeTitle, forgeBadgeTitleHtml, forgeChipLabel, providerLabel } from "./forge-badge.js";
import { MODEL_PICKER_URL, modelPicker, type ModelPickerEntry } from "./model-picker.js";
import type { FindingRow } from "../findings/types.js";
import { fingerprintFinding, stripHtmlComments } from "../findings/identity.js";
import { POLICIES_WITH_EXTERNAL, POLICIES_WITH_INTERNAL } from "../routing/types.js";
import { LIVE_JOB_STATES } from "../config.js";
import type { ProfileFieldErrors, ProfileFormValues } from "../config-form.js";
import type { CustomRoleRow, ProfileDefinition, ProfileRouteRow } from "../config-revisions.js";
import { initialProfileFormValues, profileFormValuesFromDefinition } from "../config-form.js";
import type { EffectiveConfigEntry } from "../config-effective.js";
import type { Severity } from "../schema.js";
import { parseBriefPayload, type BriefPayload } from "../jobs/brief.js";
import type { MergeLifecycle } from "../merge/lifecycle.js";
import type { MergeCapabilityReport } from "../forge/types.js";
import { elapsedMs, escapeHtml, formatDuration, shortSha } from "../util.js";
import { KNOWN_REVIEWER_ROLES, composeReviewerPrompt, promptBodyFromRolePrompt } from "../prompts.js";
import { composedPipelineStages } from "../prompt-previews.js";
import {
  cancelledBannerCopy,
  diffUnavailableCopy,
  emptyQueueCopy,
  huntersReturnedCopy,
  type JobBadge,
  type UiFlavor,
  externalDispatchBadge,
  findingOverrideNote,
  findingStatusLabel,
  flavorForJob,
  internalEscalationBadge,
  deliveredReviewEvent,
  jobBadge,
  observationsCopy,
  reviewerFlavor,
  roleFlavorHint,
  routingProfileLabel,
  runStateLabel,
  severityLabel,
  settledFindingsCopy,
  stackCardBadge,
  stackMemberDisplayBadge,
  staleBanner,
  unconfirmedFindingsBanner,
  usageIncompleteCopy,
  usageReportedCopy,
} from "./copy.js";
import { externalLinkGlyph, pancakeMark, roleGlyph, stackMark } from "./glyphs.js";
import { TYPEAHEAD_URL } from "./typeahead.js";
import { csrfInput, layout, pageBranding, type PageOptions, type QueueView, type UiIdentity } from "./layout.js";
import {
  findingLocation,
  formatCost,
  formatTokens,
  formatUsageBreakdown,
  githubFileLink,
  jobMetrics,
  jobMetricsFromRuns,
  parseReviewerResult,
  type JobMetrics,
  type SeverityCounts,
} from "./metrics.js";

export type { PageOptions };

export type LoginError = "invalid" | "csrf" | "oauth-state" | "oauth-denied" | "oauth-failed" | "oauth-cancelled";

const LOGIN_ERRORS: Record<LoginError, string> = {
  invalid: "Invalid password.",
  csrf: "This form's security token was missing or expired. Go back and try again.",
  "oauth-state": "Sign-in could not be verified (the state was missing, expired, or replayed). Start again.",
  "oauth-denied":
    "Your GitHub account is not authorized to operate this instance. Ask an operator to add your GitHub user id, or sign out of GitHub and retry with a different account.",
  "oauth-failed": "GitHub sign-in failed. Try again shortly.",
  "oauth-cancelled": "GitHub sign-in was cancelled. You can try again.",
};

export interface LoginOptions {
  error?: LoginError;
  nextPath?: string;
  csrfToken?: string;
  showGithub?: boolean;
  showPassword?: boolean;
  /** Operator-facing instance identity for standalone login pages. */
  branding?: PageOptions["branding"];
}

export function renderLogin(options: LoginOptions = {}): string {
  const { error, nextPath = "/", csrfToken, showGithub = false, showPassword = false } = options;
  const errorCopy = error ? LOGIN_ERRORS[error] : "";
  const githubButton = showGithub
    ? `<a class="button github-login" href="/login/github${
        nextPath !== "/" ? `?next=${encodeURIComponent(nextPath)}` : ""
      }">Sign in with GitHub</a>`
    : "";
  const passwordForm = showPassword
    ? `<form class="login" method="post" action="/login">
      ${csrfInput(csrfToken)}
      <input type="hidden" name="next" value="${escapeHtml(nextPath)}"/>
      <label>
        Password
        <input type="password" name="password" autocomplete="current-password" autofocus required/>
      </label>
      <button class="if-button if-button--primary" type="submit">Sign in</button>
    </form>`
    : "";
  const branding = pageBranding(options);
  const body = `
    <h1>Sign in</h1>
    <p class="lede">Sign in to ${escapeHtml(branding.name)} to view jobs, logs, and APIs.</p>
    ${errorCopy ? `<p class="error" role="alert">${escapeHtml(errorCopy)}</p>` : ""}
    ${githubButton}
    ${githubButton && passwordForm ? `<p class="muted">or</p>` : ""}
    ${passwordForm}`;
  return layout(`${branding.name} sign in`, body, { live: false, accountMenu: false, rail: false, branding });
}

const JOB_TYPE_FILTERS: { value: JobRow["job_type"]; label: string }[] = [
  { value: "pr_review", label: "PR reviews" },
  { value: "stack_review", label: "Stack reviews" },
  { value: "repo_brief", label: "Repo briefs" },
  { value: "health_scan", label: "Health scans" },
  { value: "merge_group_check", label: "Merge groups" },
];

/**
 * The home queue's family split. The merge queue — reviews and merge-group
 * checks that gate merging — is the product's default surface; operations
 * collects the operator-triggered maintenance jobs; `all` is the undivided
 * history. `types` undefined means no family restriction.
 */
export const QUEUE_VIEWS: Array<{
  id: QueueView,
  label: string,
  h1: string,
  lede: string,
  types?: Array<JobRow["job_type"]>,
}> = [
  {
    id: "merge",
    label: "Merge queue",
    h1: "Merge queue",
    lede: "Reviews and merge-group checks gating the merge. Each job is anchored to an exact head SHA.",
    types: ["pr_review", "stack_review", "merge_group_check"],
  },
  {
    id: "ops",
    label: "Operations",
    h1: "Operations",
    lede: "Health scans and repo briefs — operator-triggered maintenance work, newest first.",
    types: ["health_scan", "repo_brief"],
  },
  {
    id: "all",
    label: "All jobs",
    h1: "All jobs",
    lede: "The undivided job history, newest first. Each job is anchored to an exact head SHA.",
  },
];

/** Query string carrying the queue-view state that is *not* the job-type
 * refinement: the family view, forge scope, superseded history and repo
 * filter. Type is deliberately dropped across views — it may not exist in
 * the target family. The default merge view keeps clean URLs. */
function queueParams(input: { view?: QueueView; forge?: string; superseded?: boolean; repo?: string }): string {
  const params = new URLSearchParams();
  if (input.view && input.view !== "merge") params.set("view", input.view);
  if (input.forge) params.set("forge", input.forge);
  if (input.superseded) params.set("superseded", "1");
  if (input.repo) params.set("repo", input.repo);
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function renderHome(jobs: JobRow[], store: JobStore, options: PageOptions = {}): string {
  const empty = emptyQueueCopy();
  const view = options.queueView?.active ?? "merge";
  const viewDef = QUEUE_VIEWS.find((entry) => entry.id === view) ?? QUEUE_VIEWS[0];
  const viewTypes = viewDef.types as readonly string[] | undefined;
  // The job-type select refines inside the active family: a type the view
  // cannot contain would only render an empty list.
  const typeFilters = JOB_TYPE_FILTERS.filter((entry) => !viewTypes || viewTypes.includes(entry.value));
  const stackSummaries = store.stackMemberSummaries(
    jobs.filter((job) => job.job_type === "stack_review").map((job) => job.id),
  );
  // Stack member jobs nest under their stack card as smaller offset cards
  // instead of listing standalone — fetched by stack id so a repo/type
  // filter can't strip them away. A member job whose stack job is on
  // another page stays in the main list so paging can never hide a job.
  const pageIds = new Set(jobs.map((job) => job.id));
  const membership = store.stackMembershipForJobs(jobs.map((job) => job.id));
  const nestedIds = new Set<number>();
  for (const job of jobs) {
    const member = membership.get(job.id);
    if (member && pageIds.has(member.stackJobId)) nestedIds.add(job.id);
  }
  const memberJobsByStack = store.memberJobsForStacks(
    jobs.filter((job) => job.job_type === "stack_review").map((job) => job.id),
  );
  const cards = jobs
    .filter((job) => !nestedIds.has(job.id))
    .map((job) =>
      renderQueueCard(
        job,
        jobMetrics(job, store),
        options.uiFlavor,
        options.csrfToken,
        stackSummaries.get(job.id),
        memberJobsByStack.get(job.id),
      ),
    )
    .join("");
  const paginationNav = renderJobsPagination(jobs, options.pagination, {
    forge: options.activeForge,
    superseded: options.superseded?.active === true,
    repo: options.jobFilters?.repo,
    jobType: options.jobFilters?.type,
    view,
  });
  const pancakeChip = pancakeChipFor(store, options.uiFlavor);
  // data-forge is scaffolding for future client-side filtering; nothing
  // consumes it yet. An explicit All chip clears the active filter.
  const chipBase = { view, repo: options.jobFilters?.repo };
  const allChip = options.activeForge
    ? `<a class="top-link" href="/${queueParams({ ...chipBase, superseded: options.superseded?.active === true })}">All forges</a>`
    : "";
  const forgeChips = (options.forgeScopes ?? [])
    .map((scope) => {
      const key = `${scope.provider}:${scope.instance}`;
      const active = options.activeForge === key;
      const href = `/${queueParams({ ...chipBase, forge: key, superseded: options.superseded?.active === true })}`;
      return `<a class="top-link" data-forge="${escapeHtml(key)}" href="${href}" ${active ? 'aria-current="true"' : ""}>${escapeHtml(forgeChipLabel({ provider: scope.provider, provider_instance: scope.instance }))}</a>`;
    })
    .join("\n      ");
  const forgeNav = options.forgeScopes && options.forgeScopes.length > 1 ? `${allChip}${forgeChips}` : "";
  // Superseded rows are filtered server-side; the chip toggles the full
  // history back on and reports how many cards the default view hides.
  const superseded = options.superseded;
  const supersededChip = superseded?.active
    ? `<a class="top-link" href="/${queueParams({ ...chipBase, forge: options.activeForge })}" aria-current="true">Hide superseded</a>`
    : superseded && superseded.hidden > 0
      ? `<a class="top-link" href="/${queueParams({ ...chipBase, forge: options.activeForge, superseded: true })}">Show superseded (${superseded.hidden})</a>`
      : "";
  const filterNav = [forgeNav, supersededChip].filter(Boolean).join("\n      ");

  // Repo + job-type selects (server-side filters); hidden inputs keep the
  // forge/superseded state across the GET submit.
  const jobFilters = options.jobFilters;
  const filterForm = jobFilters
    ? `<form class="trigger job-filters" method="get" action="/">
      ${view !== "merge" ? `<input type="hidden" name="view" value="${view}"/>` : ""}
      ${options.activeForge ? `<input type="hidden" name="forge" value="${escapeHtml(options.activeForge)}"/>` : ""}
      ${superseded?.active ? `<input type="hidden" name="superseded" value="1"/>` : ""}
      <label>
        Repository
        <select name="repo">
          <option value="">All repositories</option>
          ${jobFilters.repos
            .map(
              (repo) =>
                `<option value="${escapeHtml(repo)}"${jobFilters.repo === repo ? " selected" : ""}>${escapeHtml(repo)}</option>`,
            )
            .join("")}
        </select>
      </label>
      <label>
        Job type
        <select name="type">
          <option value="">All types</option>
          ${typeFilters.map(
            (entry) =>
              `<option value="${entry.value}"${jobFilters.type === entry.value ? " selected" : ""}>${escapeHtml(entry.label)}</option>`,
          ).join("")}
        </select>
      </label>
      <button class="if-button if-button--sm" type="submit">Filter</button>
      ${jobFilters.repo || jobFilters.type ? `<a class="top-link" href="/${queueParams({ view, forge: options.activeForge, superseded: superseded?.active === true })}">Clear filters</a>` : ""}
    </form>`
    : "";

  // The rail is the family switcher now — merge and operations are its
  // areas. "All jobs" survives as a quiet escape hatch for undivided
  // history, tucked next to the filters rather than competing as a tab.
  const allJobsLink =
    view === "all"
      ? ""
      : `<a class="top-link" href="/${queueParams({ view: "all" })}">All jobs</a>`;
  // Each surface leads with its own primary action: the merge queue queues
  // reviews; the operations surface launches scans and briefs. The "all"
  // view is a debugging surface and gets neither.
  const primaryAction =
    view === "ops"
      ? `<div class="ops-actions">
          <a class="if-button if-button--primary" href="/scan">New health scan</a>
          <a class="if-button" href="/brief">New repo brief</a>
        </div>`
      : view === "merge"
        ? `<form class="trigger" method="post" action="/reviews">
      ${csrfInput(options.csrfToken)}
      <label>
        Queue a GitHub pull request
        <input type="url" name="url" placeholder="https://github.com/owner/repo/pull/123" value="${escapeHtml(options.reviewUrl ?? "")}" required/>
      </label>
      <button class="if-button if-button--primary" type="submit">Queue review</button>
    </form>`
        : "";
  const body = `
    <h1>${escapeHtml(viewDef.h1)}</h1>
    <p class="lede">${escapeHtml(viewDef.lede)}${pancakeChip ? ` ${pancakeChip}` : ""}</p>
    ${allJobsLink}
    ${filterNav ? `<div class="meta-row" role="navigation" aria-label="Filter jobs">${filterNav}</div>` : ""}
    ${filterForm}
    ${options.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(options.notice)}</p>` : ""}
    ${options.error ? `<p class="error if-banner if-banner--danger" role="alert">${escapeHtml(options.error)}</p>` : ""}
    ${primaryAction}
    ${
      cards
        ? `<ol class="queue">${cards}</ol>`
        : `<div class="empty" role="status">
            <p><strong>${escapeHtml(view === "ops" ? "No operations have run yet." : empty.title)}</strong></p>
            <p class="muted">${escapeHtml(view === "ops" ? "Health scans and repo briefs land here once the operator runs them." : empty.body)}</p>
          </div>`
    }
    ${paginationNav}`;
  return layout(pageBranding(options).name, body, { nav: view === "ops" ? "operations" : "queue", ...options });
}

/**
 * Pancake easter egg chip for the home page: one pancake per completed
 * review job, apothecary flavor only. Empty at zero completions so the
 * page stays quiet until maomao has actually earned a treat. The chip
 * carries `data-pancake-latest` for the client-side animation trigger.
 */
function pancakeChipFor(store: JobStore, flavor?: UiFlavor): string {
  if ((flavor ?? "apothecary") !== "apothecary") return "";
  const { count, latestId } = store.pancakeStats();
  if (count === 0) return "";
  const label = count === 1 ? "1 pancake earned" : `${count} pancakes earned`;
  return `<span class="pancake-chip" data-pancake-latest="${latestId}" title="Maomao earns a pancake for every completed review">${pancakeMark()} ${label}</span>`;
}

/**
 * Keyset navigation over the home queue. Cursors come from the page's
 * boundary job ids, so links stay stable while new jobs are queued.
 * rel=next/prev follow reading order down the newest-first list, so "next"
 * is older. Renders nothing when the caller did not opt into pagination.
 */
function renderJobsPagination(
  jobs: JobRow[],
  pagination?: { hasOlder: boolean; hasNewer: boolean },
  filters?: { forge?: string; superseded?: boolean; repo?: string; jobType?: string; view?: QueueView },
): string {
  const viewParam = filters?.view && filters.view !== "merge" ? `&view=${filters.view}` : "";
  const forgeParam = `${viewParam}${filters?.forge ? `&forge=${encodeURIComponent(filters.forge)}` : ""}`;
  const supersededParam = filters?.superseded ? `&superseded=1` : "";
  const repoParam = filters?.repo ? `&repo=${encodeURIComponent(filters.repo)}` : "";
  const typeParam = filters?.jobType ? `&type=${encodeURIComponent(filters.jobType)}` : "";
  const filterParams = `${forgeParam}${supersededParam}${repoParam}${typeParam}`;
  if (!pagination) return "";
  const oldest = jobs[jobs.length - 1];
  const newest = jobs[0];
  const nextLink =
    pagination.hasOlder && oldest
      ? `<a rel="next" href="/?before=${oldest.id}${filterParams}">Older jobs</a>`
      : `<span class="muted" aria-disabled="true">Older jobs</span>`;
  const prevLink =
    pagination.hasNewer && newest
      ? `<a rel="prev" href="/?after=${newest.id}${filterParams}">Newer jobs</a>`
      : `<span class="muted" aria-disabled="true">Newer jobs</span>`;
  const firstPageUrl = `/${filterParams ? `?${filterParams.slice(1)}` : ""}`;
  const olderNote = pagination.hasNewer
    ? `<p class="jobs-pagination-note" role="status">Viewing older jobs — <a href="${firstPageUrl}">newest reviews are on the first page</a>.</p>`
    : "";
  return `<nav class="jobs-pagination" aria-label="Review jobs pages">
      ${olderNote}
      ${prevLink}
      ${nextLink}
    </nav>`;
}

export type JobPageOptions = PageOptions & {
  chatEnabled?: boolean;
  mergeLifecycle?: MergeLifecycle;
  mergeCapabilities?: MergeCapabilityReport;
  scanIssueCreation?: ScanIssueCreationData;
  /** Provenance rows for a health-scan job (fingerprints → GitHub issues). */
  scanIssues?: Array<{ fingerprint: string; issue_number: number; issue_url: string; title: string }>;
  /** Ordered, SHA-pinned members of a stack_review job. */
  stackMembers?: Array<{
    position: number;
    pr_number: number;
    base_ref: string;
    head_ref: string;
    base_sha: string;
    head_sha: string;
    member_job_id: number | null;
    state: string;
  }>;
  /** Member job rows for a stack_review — used to color the rail by delivered verdict. */
  memberJobs?: { job: JobRow; position: number }[];
};


/** Lifecycle states map onto infernal badge variants: success for terminal
 * good states, running accent for in-flight ones, warning/danger for the
 * states an operator should look at. */
function lifecycleBadge(state: MergeLifecycle["state"], label: string): string {
  const variant =
    state === "merged" || state === "ready"
      ? "success"
      : state === "blocked" || state === "failed"
        ? "danger"
        : state === "stale"
          ? "warning"
          : state === "scheduled_auto_merge"
            ? "info"
            : "running";
  const pulse = variant === "running" ? '<span class="if-dot if-dot--pulse" aria-hidden="true"></span>' : "";
  return `<span class="if-badge if-badge--${variant}">${pulse}${escapeHtml(label)}</span>`;
}

/** One fact row in the lifecycle panel: quiet label left, value right, in
 * the infernal inspector-row pattern. */
function lifecycleFact(label: string, valueHtml: string): string {
  return `<div class="if-row if-row--between merge-fact"><span class="if-label">${escapeHtml(label)}</span><span class="merge-fact-value">${valueHtml}</span></div>`;
}

function renderMergeLifecycle(lifecycle: MergeLifecycle, job: JobRow, capabilities?: MergeCapabilityReport): string {
  const labels: Record<MergeLifecycle["state"], string> = {
    reviewing: "reviewing",
    waiting_checks: "waiting checks",
    ready: "ready",
    scheduled_auto_merge: "scheduled auto-merge",
    github_queued: "GitHub queued",
    merge_group_testing: "merge-group testing",
    blocked: "blocked",
    stale: "stale",
    merged: "merged",
    failed: "failed",
  };
  const readiness = lifecycle.readiness;
  const nativeUrl = lifecycle.nativeUrl && /^https?:\/\//i.test(lifecycle.nativeUrl) ? lifecycle.nativeUrl : undefined;
  const readinessBadge = readiness
    ? `<span class="if-badge if-badge--${readiness.conclusion === "success" ? "success" : readiness.conclusion === "failure" ? "danger" : "running"}">${escapeHtml(readiness.status)}${readiness.conclusion ? ` · ${escapeHtml(readiness.conclusion)}` : ""}</span>`
    : `<span class="muted">not published</span>`;
  const capabilityFacts = capabilities
    ? [
        lifecycleFact("Merge mode", `<code>${escapeHtml(capabilities.mergeMode)}</code> <span class="muted">read-only</span>`),
        lifecycleFact(
          "Native auto-merge",
          `<code>${escapeHtml(capabilities.nativeAutoMerge)}</code>${capabilities.nativeMergeScheduled != null ? ` <span class="muted">· ${capabilities.nativeMergeScheduled ? "scheduled after latest head push" : "not scheduled for current head"}</span>` : ""}`,
        ),
        lifecycleFact("GitHub native queue", `<code>${escapeHtml(capabilities.githubNativeQueue)}</code>`),
        lifecycleFact(
          "Merge methods",
          capabilities.mergeMethods.length
            ? capabilities.mergeMethods.map((method) => `<span class="if-badge">${escapeHtml(method)}</span>`).join(" ")
            : `<span class="muted">none detected</span>`,
        ),
        capabilities.baseRef
          ? lifecycleFact("Base branch", `<code>${escapeHtml(capabilities.baseRef)}</code>${capabilities.draft ? ' <span class="if-badge if-badge--warning">draft PR</span>' : ""}`)
          : "",
        capabilities.pullState || capabilities.mergeable
          ? lifecycleFact("Pull state", escapeHtml([capabilities.pullState, capabilities.mergeable].filter(Boolean).join(" · ")))
          : "",
        lifecycleFact(
          "Forge",
          `<code>${escapeHtml(job.provider ?? "github")}</code>${job.provider_instance ? ` · <code>${escapeHtml(job.provider_instance)}</code>` : ""}${capabilities.forgeVersion ? ` <span class="muted">· <code>${escapeHtml(capabilities.forgeVersion)}</code></span>` : ""}`,
        ),
        lifecycleFact(
          "Protected branch",
          capabilities.protectedBranch == null
            ? `<span class="muted">unknown</span>`
            : `<span class="if-badge if-badge--${capabilities.protectedBranch ? "info" : ""}">${capabilities.protectedBranch ? "yes" : "no"}</span>`,
        ),
        lifecycleFact(
          "Branch protection",
          capabilities.requiredStatusContexts.length
            ? `${escapeHtml(capabilities.requiredStatusContexts.join(", "))}${capabilities.requiredApprovals ? `; ${capabilities.requiredApprovals} approval(s)` : ""}`
            : `<span class="muted">none detected</span>${capabilities.requiredApprovals ? `; ${capabilities.requiredApprovals} approval(s)` : ""}`,
        ),
      ]
        .filter(Boolean)
        .join("")
    : "";
  return `<h2>Merge lifecycle</h2>
    <section class="if-panel merge-lifecycle">
      <div class="if-panel__head">
        <span class="if-row"><span class="if-eyebrow">Exact head</span><code class="sha">${escapeHtml(shortSha(job.head_sha, 12))}</code></span>
        ${lifecycleBadge(lifecycle.state, labels[lifecycle.state])}
      </div>
      <div class="if-panel__body if-stack if-stack--sm">
        ${lifecycleFact("Readiness check", readinessBadge)}
        ${lifecycleFact("Native merge", job.pr_html_url ? `<a href="${escapeHtml(job.pr_html_url)}">open the forge pull request</a>` : "—")}
        ${nativeUrl ? lifecycleFact("Native check", `<a href="${escapeHtml(nativeUrl)}" target="_blank" rel="noopener noreferrer">open forge check/status</a>`) : ""}
        ${capabilities ? `<hr class="if-divider"/>${capabilityFacts}` : ""}
        ${capabilities?.reasons.length ? `<details class="merge-diagnostics"><summary>Merge capability diagnostics</summary><ul>${capabilities.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}</ul></details>` : ""}
        <p class="if-caption merge-lifecycle-note">${escapeHtml(lifecycle.detail)} Maomao reports native merge state only; it does not merge or bypass branch protection.</p>
        ${readiness?.summary ? `<details class="merge-diagnostics"><summary>Readiness policy details</summary><pre>${escapeHtml(readiness.summary)}</pre></details>` : ""}
        ${readiness?.publish_error ? `<p class="error if-banner if-banner--danger" role="alert">Publication error: ${escapeHtml(readiness.publish_error)}</p>` : ""}
      </div>
    </section>`;
}

/** Ordered member rail with pinned SHAs, per-member state badges, and links
 * to each member's review job. The numbered node column reads bottom-up,
 * matching the order the stack runner reviews members in. */
function renderStackMembers(
  members: NonNullable<JobPageOptions["stackMembers"]>,
  memberJobs?: { job: JobRow; position: number }[],
): string {
  const jobsById = new Map((memberJobs ?? []).map((entry) => [entry.job.id, entry.job]));
  const doneCount = members.filter((member) => member.state === "done").length;
  const multi = members.length > 1;
  const rows = members
    .map((member, index) => {
      const memberJob = member.member_job_id != null ? jobsById.get(member.member_job_id) : undefined;
      const badge = stackMemberDisplayBadge(member.state, memberJob);
      const edge =
        multi && index === 0
          ? `<span class="stack-edge">base</span>`
          : multi && index === members.length - 1
            ? `<span class="stack-edge">tip</span>`
            : "";
      const jobLink =
        member.member_job_id != null
          ? `<a href="/jobs/${member.member_job_id}">job ${member.member_job_id}</a>`
          : `<span class="muted">no job yet</span>`;
      return `<li class="stack-member${member.state === "reviewing" ? " is-current" : ""}">
        <span class="stack-node" aria-hidden="true">${member.position}</span>
        <div class="stack-member-body">
          <div class="stack-member-head">
            <span class="stack-member-pr">#${member.pr_number}${edge}</span>
            ${renderState(badge.stateClass, badge.text, badge.hint, badge.mark, badge.href)}
          </div>
          <div class="stack-member-meta">
            <code>${escapeHtml(member.base_ref || "—")}</code> → <code>${escapeHtml(member.head_ref || "—")}</code>
            <span class="muted">·</span> head <code class="sha">${escapeHtml(shortSha(member.head_sha, 12))}</code>
            <span class="muted">·</span> ${jobLink}
          </div>
        </div>
      </li>`;
    })
    .join("");
  const pct = members.length ? Math.round((doneCount / members.length) * 100) : 0;
  return `<h2>Stack members</h2>
    <ol class="stack-rail" aria-label="Pull requests in stack review order">${rows}</ol>
    <div class="stack-progress">
      <div class="if-progress${pct === 100 ? " if-progress--success" : ""}" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="${doneCount} of ${members.length} member reviews done"><span style="width:${pct}%"></span></div>
      <p class="muted">Reviewed bottom-up; each member is pinned to the head SHA shown. ${doneCount} / ${members.length} done.</p>
    </div>`;
}

function renderScanIssuesAudit(rows: NonNullable<JobPageOptions["scanIssues"]>): string {
  const items = rows
    .map(
      (row) => `<li>${
        row.issue_number === 0
          ? `<span class="muted">pending claim</span>`
          : `<a href="${escapeHtml(row.issue_url)}">#${row.issue_number}</a>`
      } — <code>${escapeHtml(row.fingerprint)}</code> ${escapeHtml(row.title)}</li>`,
    )
    .join("");
  return `<h2>GitHub issues from this scan</h2>
    <ul class="logs" aria-label="GitHub issues created from this scan">${items}</ul>
    <p class="muted">Fingerprints are stable per finding, so rescans and retries reuse these links instead of creating duplicates.</p>`;
}

export function renderJob(
  job: JobRow,
  runs: ReviewerRunRow[],
  logs: { created_at: string; level: string; message: string }[],
  options: JobPageOptions = {},
): string {
  const metrics = jobMetricsFromRuns(job, runs);
  const state = stackCardBadge(
    job,
    (options.memberJobs ?? []).map((entry) => entry.job),
    (options.stackMembers ?? []).map((member) => member.state),
  );
  const flavor = flavorForJob(job.state, job.pr_number, options.uiFlavor);
  const elapsed = formatDuration(elapsedMs(job.started_at, job.finished_at) ?? elapsedMs(job.created_at));
  const stale = job.state === "stale";
  const failedToRetry = retryableFailedCount(job, runs);
  const isScan = job.job_type === "health_scan";
  const isBrief = job.job_type === "repo_brief";
  const isStack = job.job_type === "stack_review";
  const isMergeGroup = job.job_type === "merge_group_check";
  const hidesReviewDetails = isBrief || isMergeGroup;
  const heading = isBrief
    ? `Repo brief · ${escapeHtml(job.repo_full_name)} @ ${escapeHtml(shortSha(job.head_sha, 12))}`
    : isScan
      ? `Health scan · ${escapeHtml(job.repo_full_name)} @ ${escapeHtml(shortSha(job.head_sha, 12))}`
      : isMergeGroup
        ? `Merge group · ${escapeHtml(job.repo_full_name)} @ ${escapeHtml(shortSha(job.head_sha, 12))}`
        : isStack
          ? `Stack · ${forgeBadgeTitleHtml(job, job.repo_full_name, job.pr_number)}`
          : `${forgeBadgeTitleHtml(job, job.repo_full_name, job.pr_number)}${job.review_mode === "verify" ? " · verify" : job.review_mode === "carried" ? " · carried" : ""}`;
  const cancelledBanner =
    job.state === "cancelled"
      ? renderCancelledBanner(job)
      : "";
  const jobActions = renderJobActions(job, options.csrfToken);
  const body = `
    <p class="crumb"><a href="/">Jobs</a> / job ${job.id}</p>
    ${options.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(options.notice)}</p>` : ""}
    ${options.error ? `<p class="error if-banner if-banner--danger" role="alert">${escapeHtml(options.error)}</p>` : ""}
    ${cancelledBanner}
    ${stale ? `<p class="warn" role="status">${escapeHtml(staleBanner())}</p>` : ""}
    <h1>${heading}${prExternalLinkHtml(job)}</h1>
    <p class="lede">${escapeHtml(job.pr_title || "")}${flavor ? ` · ${escapeHtml(flavor)}` : ""}</p>
    ${options.chatEnabled ? `<p><a href="/jobs/${job.id}/chat">Ask ${escapeHtml(pageBranding(options).name)} about this change →</a></p>` : ""}
    ${isBrief ? `<p><a href="/jobs/${job.id}/brief">Repo brief →</a></p>` : ""}
    ${jobActions}
    ${
      job.state === "completed" && !isMergeGroup
        ? `<p class="muted">${escapeHtml(huntersReturnedCopy(metrics.reviewersDone, metrics.findings.total, options.uiFlavor))}</p>`
        : ""
    }
    <dl class="meta-grid">
      <div class="sha-block">
        <dt>Reviewed head SHA</dt>
        <dd><code class="sha">${escapeHtml(job.head_sha)}</code></dd>
      </div>
      <div>
        <dt>State</dt>
        <dd>${renderState(state.stateClass, state.text, state.hint, state.mark, state.href)}</dd>
      </div>
      <div>
        <dt>Base SHA</dt>
        <dd><code class="sha">${escapeHtml(job.base_sha)}</code></dd>
      </div>
      <div>
        <dt>Refs</dt>
        <dd><code>${escapeHtml(job.base_ref || "—")}</code> → <code>${escapeHtml(job.head_ref || "—")}</code></dd>
      </div>
      <div>
        <dt>Elapsed</dt>
        <dd class="metric">${escapeHtml(elapsed)}</dd>
      </div>
      ${hidesReviewDetails ? "" : `<div>
        <dt>Aggregator</dt>
        <dd>${renderState(job.aggregator_state, runStateLabel(job.aggregator_state).text, runStateLabel(job.aggregator_state).hint, runStateLabel(job.aggregator_state).mark)}
          ${job.aggregator_model ? `<div><code class="metric">${escapeHtml(job.aggregator_model)}</code>${job.aggregator_provider ? `<span class="muted"> · <code class="metric">${escapeHtml(job.aggregator_provider)}</code></span>` : ""}</div>` : ""}
          <div class="metric">${escapeHtml(aggregatorUsageCopy(job))}</div>
        </dd>
      </div>
      <div>
        <dt>Reconciliation</dt>
        <dd>${escapeHtml(reconciliationSummary(job))}</dd>
      </div>`}
      <div>
        <dt>Tokens / cost</dt>
        <dd class="metric">${escapeHtml(formatTokens(metrics.tokens))} · ${escapeHtml(formatCost(metrics.cost))}${
          metrics.usageComplete ? "" : " · incomplete"
        }
          ${usageBreakdownHtml(metrics)}
          ${metrics.usageComplete ? "" : `<div class="usage-incomplete">${escapeHtml(metrics.usageWarning || usageIncompleteCopy())}</div>`}
          ${job.budget_exceeded_warning ? `<div class="usage-incomplete" role="alert">Profile budget exceeded — ${escapeHtml(job.budget_exceeded_warning)}</div>` : ""}
          <div class="muted usage-note">${escapeHtml(usageReportedCopy())}</div>
        </dd>
      </div>
      ${hidesReviewDetails ? "" : `<div>
        <dt>GitHub review</dt>
        <dd>${
          job.github_review_url
            ? `<a href="${escapeHtml(job.github_review_url)}">${escapeHtml(job.github_review_id || "view review")}</a>`
            : job.state === "completed"
              ? "not published"
              : "—"
        }
          ${
            job.review_event
              ? `<div class="muted" title="${escapeHtml(job.review_event_reason || "")}">Event: <code class="metric">${escapeHtml(job.review_event)}</code>${job.review_event_reason ? ` — ${escapeHtml(job.review_event_reason)}` : ""}</div>`
              : ""
          }
        </dd>
      </div>`}
    </dl>
    ${job.job_type === "pr_review" && options.mergeLifecycle ? renderMergeLifecycle(options.mergeLifecycle, job, options.mergeCapabilities) : ""}
    ${hidesReviewDetails ? "" : renderRouting(job)}
    ${hidesReviewDetails ? "" : renderEscalation(job, options.mentionName)}
    ${options.stackMembers?.length ? renderStackMembers(options.stackMembers, options.memberJobs) : ""}
    ${job.failure_reason ? `<p class="error" role="alert"><strong>Failure:</strong> ${escapeHtml(job.failure_reason)}</p>` : ""}
    ${hidesReviewDetails ? "" : `<div class="section-head">
      <h2>Reviewers</h2>
      ${failedToRetry > 0 ? renderJobRetry(job.id, failedToRetry, options.csrfToken) : ""}
    </div>
    <p class="muted">${escapeHtml(progressCopy(metrics))}</p>
    <div class="cards">
      ${runs.map((run) => renderRun(run, canRetryRun(job, run), options.csrfToken, options.uiFlavor)).join("")}
    </div>`}
    ${isBrief ? renderJobBriefSection(job) : isMergeGroup ? `<h2>Merge group</h2><p class="muted">This job runs deterministic trusted checks against the immutable synthetic merge commit. It has no LLM reviewers or aggregator.</p>` : `<h2>Aggregator</h2>
    ${renderAggregator(job, metrics)}
    <h2 id="findings">Findings</h2>
    ${renderFindings(metrics, options.prFindings ?? [], {
      prHeadSha: options.prHeadSha,
      mentionName: options.mentionName,
      prHtmlUrl: job.pr_html_url,
    })}
    ${options.scanIssueCreation ? renderScanIssueCreation(options.scanIssueCreation, options.csrfToken) : ""}
    ${options.scanIssues?.length ? renderScanIssuesAudit(options.scanIssues) : ""}`}
    <h2>Logs</h2>
    <ol class="logs" aria-label="Job logs">
      ${
        logs
          .map(
            (log) =>
              `<li><span class="muted">${escapeHtml(log.created_at)}</span> <strong class="lvl">${escapeHtml(log.level)}</strong> ${escapeHtml(log.message)}</li>`,
          )
          .join("") || "<li class='muted'>No logs</li>"
      }
    </ol>
  `;
  return layout(
    isBrief
      ? `Repo brief · ${job.repo_full_name}`
      : isScan
        ? `Health scan · ${job.repo_full_name}`
        : isMergeGroup
          ? `Merge group · ${job.repo_full_name}`
          : forgeBadgeTitle(job, job.repo_full_name, job.pr_number),
    body,
    {
      nav: job.job_type === "health_scan" || job.job_type === "repo_brief" ? "operations" : "queue",
      ...options,
    },
  );
}

/** Inline TOC on the job page; each path opens the in-job brief tab. */
function renderJobBriefSection(job: JobRow): string {
  const payload = parseBriefPayload(job.brief_json);
  if (!payload) {
    return `<h2>Repo brief</h2><p class="muted">No repo brief stored for this job yet — the run writes it when the job completes.</p>`;
  }
  return `<h2>Repo brief</h2>
    ${payload.summary ? `<p class="muted">${escapeHtml(payload.summary)}</p>` : ""}
    ${renderBriefToc(job.id, payload)}`;
}

function renderBriefToc(jobId: number, payload: BriefPayload): string {
  const rows = payload.sections
    .map(
      (section, index) => `<tr>
        <td class="metric">${index + 1}</td>
        <td>${escapeHtml(section.title)}</td>
        <td><a href="/jobs/${jobId}/brief?section=${index}"><code>${escapeHtml(section.path)}</code></a></td>
        <td>${escapeHtml(section.summary)}</td>
      </tr>`,
    )
    .join("");
  const cacheNote = payload.served_from_cache
    ? `<p class="muted">Served from the repo brief cache — this run skipped the OpenCode pass.</p>`
    : "";
  return `${cacheNote}<table class="config-audit"><thead><tr><th>#</th><th>Section</th><th>File</th><th>Why it matters</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderCancelledBanner(job: JobRow): string {
  const banner = cancelledBannerCopy(job);
  const link = banner.link
    ? ` <a href="${escapeHtml(banner.link.href)}">${escapeHtml(banner.link.label)}</a>`
    : "";
  return `<p class="warn" role="status">${escapeHtml(banner.text)}${link}</p>`;
}

/** Single home for the dequeue form markup (job page + queue card).
 * The `dequeue` class carries the small-outline button styling (theme.ts). */
function dequeueForm(jobId: number, csrfToken?: string, hint?: string): string {
  return `<form class="dequeue" method="post" action="/jobs/${jobId}/dequeue">
      ${csrfInput(csrfToken)}
      <button class="if-button if-button--sm" type="submit">Dequeue</button>
      ${hint ? `<span class="muted">${escapeHtml(hint)}</span>` : ""}
    </form>`;
}

/** Single home for the cancel entry point. Deliberately an anchor, not a
 * form: it leads to the confirmation page, so the destructive POST stays
 * gated behind it. The `cancel-review` class carries the button styling. */
function cancelReviewLink(jobId: number): string {
  return `<a class="cancel-review" href="/jobs/${jobId}/cancel">Cancel review</a>`;
}

function renderJobActions(job: JobRow, csrfToken?: string): string {
  if (job.state === "queued") {
    // Health scans are started from /scan, not the queue form; the generic dequeue still applies.
    const hint =
      job.job_type === "pr_review"
        ? "Removes this review from the queue. History is kept; nothing is posted to GitHub."
        : undefined;
    return dequeueForm(job.id, csrfToken, hint);
  }
  if (LIVE_JOB_STATES.includes(job.state)) {
    return `<p>${cancelReviewLink(job.id)} <span class="muted">Opens a confirmation; confirming stops this review — it will not be completed. Logs and partial output stay on the job page.</span></p>`;
  }
  return "";
}

/**
 * Quiet "View on <Provider>" link right of a change title (job page h1, queue
 * cards). Only rendered when the job carries the change's HTML URL — scans and
 * jobs enqueued before the URL was captured have nothing to link to.
 */
function prExternalLinkHtml(job: JobRow): string {
  // A merge-group job can span multiple pull requests; linking only the
  // participant would misrepresent the check subject.
  if (job.job_type === "merge_group_check" || !job.pr_html_url || !job.pr_number) return "";
  const label = `View on ${providerLabel(job.provider)}`;
  return `<a class="pr-external" href="${escapeHtml(job.pr_html_url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${externalLinkGlyph()}</a>`;
}

export type StackMemberSummary = { position: number; prNumber: number; memberJobId: number | null; state: string };

/** Miniature of the job-page member rail for the queue card: numbered nodes
 * chained left to right, tinted by member state, linking to each member job.
 * Exported so the dev-only UI workbench can frame the real component. */
export function renderStackStrip(
  members: StackMemberSummary[],
  memberJobs?: { job: JobRow; position: number }[],
): string {
  const jobsById = new Map((memberJobs ?? []).map((entry) => [entry.job.id, entry.job]));
  const done = members.filter((member) => member.state === "done").length;
  const items = members
    .map((member) => {
      const memberJob = member.memberJobId != null ? jobsById.get(member.memberJobId) : undefined;
      const badge = stackMemberDisplayBadge(member.state, memberJob);
      const pr =
        member.memberJobId != null
          ? `<a href="/jobs/${member.memberJobId}" title="${escapeHtml(badge.text)} — member job ${member.memberJobId}">#${member.prNumber}</a>`
          : `<span title="${escapeHtml(badge.hint)}">#${member.prNumber}</span>`;
      return `<li class="stack-mini-member st-${escapeHtml(badge.stateClass)}"><span class="stack-mini-node" aria-hidden="true">${member.position}</span>${pr}</li>`;
    })
    .join("");
  return `<div class="stack-strip" aria-label="Stack members: ${done} of ${members.length} done">
    <ol class="stack-mini">${items}</ol>
    <span class="stack-strip-count">${done} / ${members.length} done</span>
  </div>`;
}

/**
 * One queue card: the job summary shown on the dashboard. Exported so the
 * dev-only UI workbench can frame the real component instead of a copy of it.
 */
export function renderQueueCard(
  job: JobRow,
  metrics: JobMetrics,
  uiFlavor?: UiFlavor,
  csrfToken?: string,
  stackMembers?: StackMemberSummary[],
  memberJobs?: { job: JobRow; position: number }[],
): string {
  const state = stackCardBadge(
    job,
    (memberJobs ?? []).map((entry) => entry.job),
    (stackMembers ?? []).map((member) => member.state),
  );
  const elapsed = formatDuration(elapsedMs(job.started_at, job.finished_at) ?? elapsedMs(job.created_at));
  const isLive = LIVE_JOB_STATES.includes(job.state);
  const isStack = job.job_type === "stack_review";
  const isMergeGroup = job.job_type === "merge_group_check";
  const flavor = flavorForJob(job.state, job.pr_number, uiFlavor);
  const memberCount = stackMembers?.length;
  const stackChip = isStack
    ? `<span class="kind-chip" title="Stack review over ${memberCount != null ? `${memberCount} pull request${memberCount === 1 ? "" : "s"}` : "multiple pull requests"}">${stackMark()} Stack${memberCount != null ? ` ×${memberCount}` : ""}</span> `
    : "";
  let cardAction = "";
  if (job.state === "queued") {
    cardAction = dequeueForm(job.id, csrfToken);
  } else if (isLive) {
    cardAction = cancelReviewLink(job.id);
  }
  return `<li>
    <article class="specimen${isLive ? " is-live" : ""}${isStack ? " specimen-stack" : ""}">
      <div class="specimen-head">
        <span class="specimen-id">${isStack ? "Stack" : isMergeGroup ? "Merge group" : "Specimen"} · job ${job.id}</span>
        ${renderState(state.stateClass, state.text, state.hint, state.mark, state.href)}
      </div>
      <p class="specimen-title">${stackChip}<a href="/jobs/${job.id}">${isMergeGroup ? escapeHtml(job.repo_full_name) : forgeBadgeTitleHtml(job, job.repo_full_name, job.pr_number)} · ${escapeHtml(job.pr_title || "(no title)")}</a>${prExternalLinkHtml(job)}</p>
      ${flavor ? `<p class="muted">${escapeHtml(flavor)}</p>` : ""}
      ${isStack && stackMembers?.length ? renderStackStrip(stackMembers, memberJobs) : ""}
      <div class="meta-row">
        <span class="pair">SHA <strong><code class="sha">${escapeHtml(shortSha(job.head_sha, 10))}</code></strong></span>
        <span class="pair">Elapsed <strong class="metric">${escapeHtml(elapsed)}</strong></span>
        ${isMergeGroup ? "" : `<span class="pair">Model <strong><code class="metric">${escapeHtml(metrics.model || "—")}</code></strong></span>
        ${metrics.provider ? `<span class="pair">Provider <strong><code class="metric">${escapeHtml(metrics.provider)}</code></strong></span>` : ""}
        <span class="pair">Tokens <strong class="metric">${escapeHtml(formatTokens(metrics.tokens))}${metrics.usageComplete ? "" : "+"}</strong></span>
        <span class="pair">Cost <strong class="metric">${escapeHtml(formatCost(metrics.cost))}</strong></span>`}
        ${cardAction}
      </div>
      ${renderDiagnosis(metrics, job.aggregator_state)}
      ${renderSeverityChips(metrics.findings, !metrics.findingsConfirmed)}
    </article>
    ${
      memberJobs?.length
        ? `<ol class="member-cards">${memberJobs.map((member) => renderMemberCard(member.job, member.position)).join("")}</ol>`
        : ""
    }
  </li>`;
}

/**
 * The compact two-line row a stack member job renders as under its stack
 * card: position + linked PR title + state on line one, head SHA, elapsed
 * and the verify-first marker on line two. Exported so the dev-only UI
 * workbench can frame the real component.
 */
export function renderMemberCard(job: JobRow, position: number): string {
  const state = jobBadge(job);
  const elapsed = formatDuration(elapsedMs(job.started_at, job.finished_at) ?? elapsedMs(job.created_at));
  const isLive = LIVE_JOB_STATES.includes(job.state);
  return `<li class="member-card${isLive ? " is-live" : ""}">
    <div class="member-row">
      <span class="member-pos">Member ${position} · job ${job.id}</span>
      <a class="member-title" href="/jobs/${job.id}">${forgeBadgeTitleHtml(job, job.repo_full_name, job.pr_number)} · ${escapeHtml(job.pr_title || "(no title)")}</a>${prExternalLinkHtml(job)}
      ${renderState(state.stateClass, state.text, state.hint, state.mark, state.href)}
    </div>
    <div class="meta-row member-meta">
      <span class="pair">SHA <strong><code class="sha">${escapeHtml(shortSha(job.head_sha, 10))}</code></strong></span>
      <span class="pair">Elapsed <strong class="metric">${escapeHtml(elapsed)}</strong></span>
      ${job.review_mode === "verify" ? `<span class="pair muted" title="Verify-first pass — specialists skipped">verify-first</span>` : job.review_mode === "carried" ? `<span class="pair muted" title="Tree-equivalent carry-forward — analysis skipped">carry-forward</span>` : ""}
    </div>
  </li>`;
}

/** The /reviewers board: every specialist run with the review (or stack)
 * job that owns it, active runs first. */
const RUN_STATE_FILTERS = [
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "done", label: "Done" },
  { value: "failed", label: "Failed" },
  { value: "stale", label: "Stale" },
  { value: "cancelled", label: "Cancelled" },
];

export function renderReviewerBoard(
  rows: ReturnType<JobStore["listReviewerRunBoard"]>["rows"],
  options: PageOptions = {},
): string {
  const stateFilter = options.runFilters?.state;
  const pagination = options.runPagination;
  const items = rows
    .map((row) => {
      const run = runStateLabel(row.state);
      const job = {
        state: row.job_state,
        review_event: row.review_event,
        github_review_id: row.github_review_id,
        github_review_url: row.github_review_url,
      };
      const verdict = jobBadge(job);
      const state: JobBadge =
        row.state === "done" && job.state === "completed" && deliveredReviewEvent(job)
          ? verdict
          : { ...run, stateClass: row.state };
      const owner =
        row.job_type === "stack_review"
          ? `stack job ${row.job_id}`
          : row.stack_job_id != null
            ? `job ${row.job_id} · member of stack ${row.stack_job_id}`
            : `job ${row.job_id}`;
      return `<tr class="run-row">
        <td class="run-role"><span class="role">${roleGlyph(row.role)}<strong>${escapeHtml(row.role)}</strong></span></td>
        <td class="run-title"><a href="/jobs/${row.job_id}">${forgeBadgeTitleHtml({ provider: row.forge_provider, provider_instance: row.provider_instance }, row.repo_full_name, row.pr_number)} · ${escapeHtml(row.pr_title || "(no title)")}</a></td>
        <td class="run-owner muted">${escapeHtml(owner)}</td>
        <td class="muted">${escapeHtml(row.job_type === "stack_review" ? "stack" : row.review_mode === "verify" ? "verify-first" : row.review_mode === "carried" ? "carry-forward" : "full")}</td>
        <td><code class="sha">${escapeHtml(shortSha(row.head_sha, 10))}</code></td>
        <td class="run-elapsed muted">${escapeHtml(formatDuration(elapsedMs(row.started_at, row.finished_at)))}</td>
        <td class="run-state">${renderState(state.stateClass, state.text, state.hint, state.mark, state.href)}</td>
      </tr>`;
    })
    .join("");
  const stateParam = stateFilter ? `&amp;state=${encodeURIComponent(stateFilter)}` : "";
  const totalPages = pagination ? Math.max(1, Math.ceil(pagination.total / pagination.pageSize)) : 1;
  const pagerNav =
    pagination && totalPages > 1
      ? `<nav class="pager" aria-label="Reviewer runs pages">${
          pagination.page > 1
            ? `<a href="/reviewers?page=${pagination.page - 1}${stateParam}">Newer runs</a>`
            : `<span aria-hidden="true"></span>`
        }<span class="muted">Page ${pagination.page} / ${totalPages} · ${pagination.total} runs</span>${
          pagination.page < totalPages
            ? `<a href="/reviewers?page=${pagination.page + 1}${stateParam}">Older runs</a>`
            : `<span aria-hidden="true"></span>`
        }</nav>`
      : "";
  const body = `
    <h1>Reviewer runs</h1>
    <p class="lede">Every specialist run, newest first — active runs lead — with the review or stack job each belongs to.</p>
    <form class="trigger job-filters" method="get" action="/reviewers">
      <label>Status
        <select name="state">
          <option value=""${stateFilter ? "" : " selected"}>All statuses</option>
          ${RUN_STATE_FILTERS.map((filter) => `<option value="${filter.value}"${stateFilter === filter.value ? " selected" : ""}>${filter.label}</option>`).join("")}
        </select>
      </label>
      <button class="if-button if-button--sm" type="submit">Filter</button>
      ${stateFilter ? `<a class="top-link" href="/reviewers">Clear filters</a>` : ""}
    </form>
    ${
      items
        ? `<div class="if-table-wrap run-board"><table class="if-table">
          <colgroup><col class="col-role"/><col class="col-title"/><col class="col-owner"/><col class="col-mode"/><col class="col-sha"/><col class="col-elapsed"/><col class="col-state"/></colgroup>
          <thead><tr><th>Specialist</th><th>Change</th><th>Owner</th><th>Mode</th><th>Head</th><th>Elapsed</th><th>State</th></tr></thead>
          <tbody>${items}</tbody>
        </table></div>${pagerNav}`
        : pagination && pagination.total > 0
          ? `<div class="empty" role="status"><p><strong>Page ${pagination.page} is beyond the last page (${totalPages}).</strong></p><p class="muted">${pagination.total} runs${stateFilter ? ` with status ${escapeHtml(stateFilter)}` : ""} — <a href="/reviewers?page=${totalPages}${stateParam}">back to page ${totalPages}</a>.</p></div>`
          : `<div class="empty" role="status"><p><strong>No reviewer runs${stateFilter ? ` with status ${escapeHtml(stateFilter)}` : ""}.</strong></p><p class="muted">Runs appear here as soon as a review job picks specialists.</p></div>`
    }`;
  return layout(`${pageBranding(options).name} reviewers`, body, { nav: "reviewers", ...options });
}

function renderRouting(job: JobRow): string {
  if (!job.routing_profile && job.routing_state !== "running") return "";
  const signals = safeParseSignals(job.routing_signals);
  const reviewers = safeParseStringArray(job.routing_reviewers);
  const families = signals?.hardRiskFamilies?.length
    ? signals.hardRiskFamilies.join(", ")
    : signals?.families?.length
      ? signals.families.join(", ")
      : "none";
  return `<h2>Routing</h2>
    <article class="card">
      <header>
        <span class="role"><strong>Profile</strong> ${escapeHtml(routingProfileLabel(job.routing_profile))}</span>
        ${job.routing_source ? `<span class="muted">source ${escapeHtml(job.routing_source)}</span>` : ""}
      </header>
      <p>${escapeHtml(job.routing_reason || "Selecting specialists for this SHA.")}</p>
      <p class="muted">
        confidence ${job.routing_confidence != null ? escapeHtml(String(job.routing_confidence)) : "—"}
        · reviewers ${escapeHtml(reviewers.join(", ") || "pending")}
        · signals ${escapeHtml(families)}
        ${job.routing_model ? ` · router <code class="metric">${escapeHtml(job.routing_model)}</code>` : ""}
        ${job.routing_cost != null ? ` · router cost ${escapeHtml(formatCost(job.routing_cost))}` : ""}
        ${job.routing_total_tokens != null ? ` · router tokens ${escapeHtml(formatTokens(job.routing_total_tokens))}` : ""}
      </p>
    </article>`;
}

function renderEscalation(job: JobRow, mentionName = "maomao"): string {
  // The pipeline persists poison_alert_policy only once work starts, so an absent policy is
  // rendered as "pending" (a live poison-alert job has not reached its escalation plan yet).
  const policy = job.poison_alert_policy || "";
  const manual = Boolean(job.manual_escalate_requested);
  const internalState = job.internal_escalation_state;
  const externalStatus = job.external_dispatch_status;
  const internalObserved = Boolean(internalState && internalState !== "not_requested");
  const externalObserved = Boolean(externalStatus && externalStatus !== "not_requested");
  const show =
    Boolean(policy) || job.routing_profile === "poison-alert" || manual || internalObserved || externalObserved;
  if (!show) return "";

  const internalRequested =
    (POLICIES_WITH_INTERNAL as readonly string[]).includes(policy) || internalObserved;
  const externalRequested =
    (POLICIES_WITH_EXTERNAL as readonly string[]).includes(policy) ||
    (policy === "manual" && manual) ||
    (!policy && manual) ||
    externalObserved;

  const plan = internalRequested && externalRequested
    ? "laboratory re-check, then external dispatch"
    : internalRequested
      ? "laboratory re-check only"
      : externalRequested
        ? "external dispatch only"
        : policy === "manual" || (!policy && !internalObserved && !externalObserved)
          ? `waiting for a manual @${mentionName} escalate`
          : "escalation pending";

  const channels: string[] = [];
  if (internalRequested) {
    const badge = internalEscalationBadge(internalState);
    const ran = internalState === "done" || internalState === "failed";
    channels.push(`<h3>Internal model</h3>
      <p>${renderState(badge.stateClass, badge.text, badge.hint, badge.mark)}
        ${job.internal_escalation_model ? ` <code class="metric">${escapeHtml(job.internal_escalation_model)}</code>` : ""}
        ${job.internal_escalation_provider ? `<span class="muted"> · <code class="metric">${escapeHtml(job.internal_escalation_provider)}</code></span>` : ""}
      </p>
      ${
        ran
          ? `<p class="muted">${escapeHtml(formatTokens(job.internal_escalation_total_tokens))} tokens · ${escapeHtml(formatCost(job.internal_escalation_cost))}</p>`
          : ""
      }
      ${job.internal_escalation_reason ? `<p>${escapeHtml(job.internal_escalation_reason)}</p>` : ""}`);
  }
  if (externalRequested) {
    const decided = Boolean(job.external_dispatch_reason);
    const badge = externalDispatchBadge(externalStatus, decided);
    const targets = safeParseTargets(job.external_dispatch_targets);
    const targetText = targets
      .map((target) => {
        if (target.type === "mention") return `mention ${target.recipient}`;
        if (target.type === "command") return `command ${target.recipient} ${target.command}`;
        return `webhook ${target.urlSecretRef}`;
      })
      .join("; ");
    channels.push(`<h3>External dispatch</h3>
      <p>${renderState(badge.stateClass, badge.text, badge.hint, badge.mark)}
        ${externalObserved ? `<span class="muted">${targetText ? ` · ${escapeHtml(targetText)}` : ""}</span>` : ""}
      </p>
      ${job.external_dispatch_reason ? `<p>${escapeHtml(job.external_dispatch_reason)}</p>` : ""}
      ${job.external_dispatch_error ? `<p class="error">${escapeHtml(job.external_dispatch_error)}</p>` : ""}
      <p class="muted">Fire-and-forget: Maomao records only the immediate notification outcome, not whether an external reviewer finished.</p>`);
  }

  const policyLabel = policy || "pending";
  return `<h2>Poison alert</h2>
    <article class="card">
      <p><strong>Policy</strong> ${escapeHtml(policyLabel)} — ${escapeHtml(plan)}${manual ? " · <strong>manual escalate requested</strong>" : ""}</p>
      ${channels.join("\n")}
    </article>`;
}

function safeParseSignals(raw: string | null): { families?: string[]; hardRiskFamilies?: string[] } | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as { families?: string[]; hardRiskFamilies?: string[] };
  } catch {
    return undefined;
  }
}

function reconciliationSummary(job: JobRow): string {
  if (job.state === "reconciling") return "Checking prior findings against this SHA";
  if (!job.reconciliation_json) return "—";
  try {
    const snapshot = JSON.parse(job.reconciliation_json) as { items?: Array<{ status?: string }> };
    const items = Array.isArray(snapshot.items) ? snapshot.items : [];
    if (items.length === 0) return "No prior findings";
    const buried = items.filter((item) => item.status === "dismissed").length;
    const resolved = items.filter((item) => item.status === "resolved").length;
    const remaining = items.length - buried - resolved;
    const parts = [`${items.length} prior`];
    if (resolved) parts.push(`${resolved} resolved`);
    if (buried) parts.push(`${buried} buried`);
    if (remaining) parts.push(`${remaining} still current`);
    return parts.join(" · ");
  } catch {
    return "—";
  }
}

function safeParseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function safeParseTargets(raw: string | null): Array<{
  type: string;
  recipient?: string;
  command?: string;
  urlSecretRef?: string;
}> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as Array<{ type: string; recipient?: string; command?: string; urlSecretRef?: string }>) : [];
  } catch {
    return [];
  }
}

function renderDiagnosis(metrics: JobMetrics, aggregatorState: string): string {
  const ticks = metrics.reviewerStates
    .map((state) => {
      const label = runStateLabel(state);
      return `<span class="tick ${escapeHtml(state)}" title="${escapeHtml(label.text)}"></span>`;
    })
    .join("");
  const agg = runStateLabel(aggregatorState);
  return `<div class="diagnosis" aria-label="${escapeHtml(progressCopy(metrics))}; aggregator ${agg.text}">
    <span class="ticks" aria-hidden="true">${ticks}</span>
    <span>Reviewers <strong>${metrics.reviewersDone} / ${metrics.reviewersTotal}</strong></span>
    <span class="join" aria-hidden="true">→</span>
    <span>Aggregator ${renderState(aggregatorState, agg.text, agg.hint, agg.mark)}</span>
    <span class="muted">${escapeHtml(observationsCopy(metrics.findings.total, !metrics.findingsConfirmed))}</span>
  </div>`;
}

/** The severity chips a job card counts its findings with. Exported so the
 * dev-only UI workbench can frame the real component. */
export function renderSeverityChips(counts: SeverityCounts, unconfirmed = false): string {
  if (counts.total === 0) return `<div class="meta-row"><span class="muted">No suspicious findings</span></div>`;
  const keys = ["blocker", "high", "medium", "low", "info"] as const;
  const chips = keys
    .filter((key) => counts[key] > 0)
    .map((key) => {
      const label = severityLabel(key);
      return `<span class="sev sev-${key}"><span class="mark" aria-hidden="true">${label.mark}</span> ${label.text} ${counts[key]}</span>`;
    })
    .join(" ");
  const mark = unconfirmed
    ? `<span class="unconfirmed" title="Specialist observations not yet validated by the aggregator">Unconfirmed</span> `
    : "";
  return `<div class="meta-row${unconfirmed ? " is-unconfirmed" : ""}" aria-label="${unconfirmed ? "Unconfirmed findings by severity" : "Findings by severity"}">${mark}${chips}</div>`;
}

function renderState(stateClass: string, text: string, hint: string, mark: string, href?: string): string {
  const inner = `<span class="mark" aria-hidden="true">${escapeHtml(mark)}</span> ${escapeHtml(text)}`;
  const cls = `state state-${escapeHtml(stateClass)}`;
  const title = escapeHtml(hint);
  if (href) {
    return `<a class="${cls}" href="${escapeHtml(href)}" title="${title}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
  }
  return `<span class="${cls}" title="${title}">${inner}</span>`;
}

function aggregatorUsageCopy(job: JobRow): string {
  const tokens = tokenTotalFromAggregator(job);
  const incomplete = job.aggregator_usage_complete === 0 ? " · incomplete" : "";
  return `${formatTokens(tokens)} tokens · ${formatCost(job.aggregator_cost)}${incomplete}`;
}

function tokenTotalFromAggregator(job: JobRow): number {
  if (job.aggregator_total_tokens != null) return job.aggregator_total_tokens;
  return (job.aggregator_prompt_tokens ?? 0) + (job.aggregator_completion_tokens ?? 0);
}

function usageBreakdownHtml(metrics: JobMetrics): string {
  const breakdown = formatUsageBreakdown(metrics);
  return breakdown ? `<div class="usage-breakdown">${escapeHtml(breakdown)}</div>` : "";
}

function progressCopy(metrics: JobMetrics): string {
  const failed = metrics.reviewersFailed ? `, ${metrics.reviewersFailed} failed` : "";
  return `${metrics.reviewersDone} / ${metrics.reviewersTotal} reviewers done${failed}`;
}

function retryableFailedCount(job: JobRow, runs: ReviewerRunRow[]): number {
  if (!["failed", "completed"].includes(job.state)) return 0;
  return runs.filter((run) => run.state === "failed").length;
}

function canRetryRun(job: JobRow, run: ReviewerRunRow): boolean {
  return ["failed", "completed"].includes(job.state) && run.state === "failed";
}

function renderJobRetry(jobId: number, count: number, csrfToken?: string): string {
  const label = count === 1 ? "Retry failed reviewer" : `Retry ${count} failed reviewers`;
  return `<form class="retry-job" method="post" action="/jobs/${jobId}/retry">
    ${csrfInput(csrfToken)}
    <button type="submit">${escapeHtml(label)}</button>
  </form>`;
}

/** One specialist run card — the model, the usage, and the findings the
 * reviewer reported. Exported so the dev-only UI workbench can frame the
 * real component. */
export function renderRun(
  run: ReviewerRunRow,
  showRetry = false,
  csrfToken?: string,
  uiFlavor?: UiFlavor,
): string {
  const parsed = parseReviewerResult(run.normalized_json);
  const findingCount = parsed?.findings.length ?? 0;
  const state = runStateLabel(run.state);
  const hunt = reviewerFlavor(run.state, findingCount, uiFlavor);
  const hint = roleFlavorHint(run.role, uiFlavor);
  const tokenCount =
    run.total_tokens ??
    (run.prompt_tokens ?? 0) +
      (run.completion_tokens ?? 0) +
      (run.reasoning_tokens ?? 0) +
      (run.cache_read_tokens ?? 0) +
      (run.cache_write_tokens ?? 0);
  const tokens = tokenCount > 0 ? `${formatTokens(tokenCount)} tokens${run.usage_complete === 0 ? "+" : ""}` : null;
  const breakdown = formatUsageBreakdown({
    promptTokens: run.prompt_tokens ?? 0,
    completionTokens: run.completion_tokens ?? 0,
    reasoningTokens: run.reasoning_tokens ?? 0,
    cacheReadTokens: run.cache_read_tokens ?? 0,
    cacheWriteTokens: run.cache_write_tokens ?? 0,
  });
  const metric = (label: string, value: string) => `<div><small>${label}</small><strong>${escapeHtml(value)}</strong></div>`;
  return `<article class="if-reviewer-card run-card">
    <div class="if-row if-row--between">
      <span class="if-row"><span class="if-reviewer-card__icon" aria-hidden="true">${roleGlyph(run.role)}</span><span class="role"${hint ? ` title="${escapeHtml(hint)}"` : ""}><strong>${escapeHtml(run.title || run.role)}</strong> <span class="muted">(${escapeHtml(run.role)})</span></span></span>
      ${renderState(run.state, state.text, state.hint, state.mark)}
    </div>
    ${hunt ? `<p class="muted">${escapeHtml(hunt)}</p>` : ""}
    <div class="if-metric-strip">
      ${metric("Model", run.model || "default model")}
      ${run.provider ? metric("Provider", run.provider) : ""}
      ${metric("Attempt", String(run.attempt))}
      ${metric("Duration", formatDuration(run.duration_ms))}
      ${tokens ? metric("Tokens", tokens) : ""}
      ${run.cost != null ? metric("Cost", formatCost(run.cost)) : ""}
      ${metric("Findings", `${findingCount} finding(s)`)}
    </div>
    ${breakdown ? `<p class="muted usage-breakdown">${escapeHtml(breakdown)}</p>` : ""}
    ${run.usage_complete === 0 ? `<p class="usage-incomplete">${escapeHtml(run.usage_warning || usageIncompleteCopy())}</p>` : ""}
    ${run.validation_error ? `<p class="error if-banner if-banner--danger" role="alert"><strong>Validation error:</strong> ${escapeHtml(run.validation_error)}</p>` : ""}
    ${
      showRetry
        ? `<form class="retry" method="post" action="/jobs/${run.job_id}/reviewers/${run.id}/retry">
             ${csrfInput(csrfToken)}
             <button class="if-button if-button--sm" type="submit">Retry</button>
           </form>`
        : ""
    }
    ${parsed?.summary ? `<p>${escapeHtml(parsed.summary)}</p>` : ""}
    ${run.normalized_json ? `<details><summary>Normalized JSON</summary><pre class="log-panel if-log">${escapeHtml(run.normalized_json)}</pre></details>` : ""}
    ${run.raw_output && run.raw_output !== run.normalized_json ? `<details><summary>Raw output</summary><pre class="log-panel if-log">${escapeHtml(run.raw_output)}</pre></details>` : ""}
    ${run.stdout ? `<details><summary>stdout</summary><pre class="log-panel if-log">${escapeHtml(run.stdout)}</pre></details>` : ""}
    ${run.stderr ? `<details><summary>stderr</summary><pre class="log-panel if-log">${escapeHtml(run.stderr)}</pre></details>` : ""}
  </article>`;
}

function renderAggregator(job: JobRow, metrics: JobMetrics): string {
  const agg = metrics.aggregator;
  const state = runStateLabel(job.aggregator_state);
  const heading =
    agg?.verdict === "clean"
      ? "No suspicious findings"
      : agg?.findings?.length
        ? observationsCopy(agg.findings.length)
        : "Aggregator result";
  return `<article class="if-reviewer-card run-card">
    <div class="if-row if-row--between">
      <span class="if-row"><span class="if-reviewer-card__icon" aria-hidden="true">${roleGlyph("aggregator")}</span><span class="role role-agg"><strong>Aggregator</strong></span></span>
      ${renderState(job.aggregator_state, state.text, state.hint, state.mark)}
    </div>
    <div class="if-metric-strip">
      <div><small>Model</small><strong>${escapeHtml(job.aggregator_model || "pending")}</strong></div>
      ${job.aggregator_provider ? `<div><small>Provider</small><strong>${escapeHtml(job.aggregator_provider)}</strong></div>` : ""}
      <div><small>Duration</small><strong>${escapeHtml(formatDuration(job.aggregator_duration_ms))}</strong></div>
      <div><small>Usage</small><strong>${escapeHtml(aggregatorUsageCopy(job))}</strong></div>
    </div>
    <p><strong>${escapeHtml(heading)}</strong></p>
    ${agg?.summary ? `<pre class="log-panel if-log">${escapeHtml(agg.summary)}</pre>` : job.aggregator_normalized || job.aggregator_raw ? "" : `<p class="muted">(pending)</p>`}
    ${job.aggregator_normalized ? `<details><summary>Normalized JSON</summary><pre class="log-panel if-log">${escapeHtml(job.aggregator_normalized)}</pre></details>` : ""}
    ${job.aggregator_raw ? `<details><summary>Raw output</summary><pre class="log-panel if-log">${escapeHtml(job.aggregator_raw)}</pre></details>` : ""}
  </article>`;
}

function renderFindings(
  metrics: JobMetrics,
  persisted: FindingRow[] = [],
  context: { prHeadSha?: string; prHtmlUrl?: string; mentionName?: string } = {},
): string {
  const unconfirmed = !metrics.findingsConfirmed;
  const items = metrics.findingsConfirmed
    ? (metrics.aggregator?.findings ?? []).map((finding) => ({
        ...finding,
        role: finding.category,
        reason: finding.body ?? "",
      }))
    : metrics.specialistFindings.map((finding) => ({ ...finding, reason: finding.reason }));

  const byFingerprint = new Map(persisted.map((row) => [row.fingerprint, row]));
  const seen = new Set<string>();
  const active: string[] = [];
  const settled: string[] = [];

  const pushCard = (
    cardInput: Parameters<typeof renderFindingCard>[0],
  ) => {
    const settledRow = cardInput.record?.status === "dismissed" || cardInput.record?.status === "resolved";
    (settledRow ? settled : active).push(renderFindingCard(cardInput, context, settledRow));
  };

  for (const finding of items) {
    const fingerprint = fingerprintFinding(finding);
    const record = byFingerprint.get(fingerprint);
    if (record) seen.add(fingerprint);
    pushCard({
      severity: finding.severity,
      category: finding.category || finding.role,
      file: finding.file,
      line: finding.line,
      summary: finding.summary,
      reason: "reason" in finding ? finding.reason : "",
      suggested: "suggested_check" in finding ? finding.suggested_check : undefined,
      agreed:
        "reviewers_agreed" in finding && Array.isArray(finding.reviewers_agreed) ? finding.reviewers_agreed : [],
      unconfirmed,
      record,
    });
  }

  for (const row of persisted) {
    if (seen.has(row.fingerprint)) continue;
    pushCard({
      severity: row.severity || "info",
      category: row.category || "",
      file: row.current_path ?? row.original_path ?? undefined,
      line: row.current_line ?? row.original_line ?? undefined,
      summary: row.summary || row.fingerprint,
      reason: row.body ?? "",
      unconfirmed: false,
      record: row,
    });
  }

  if (active.length === 0 && settled.length === 0) {
    return `<p class="muted">${metrics.aggregator?.verdict === "clean" ? "No suspicious findings" : "No normalized findings yet."}</p>`;
  }

  const banner = unconfirmed
    ? `<p class="findings-provisional" role="status">${escapeHtml(unconfirmedFindingsBanner())}</p>`
    : "";
  const buriedCount = persisted.filter((row) => row.status === "dismissed").length;
  const resolvedCount = persisted.filter((row) => row.status === "resolved").length;
  const settledBlock =
    settled.length === 0
      ? ""
      : `<p class="muted settled-findings-label">${escapeHtml(settledFindingsCopy(buriedCount, resolvedCount))}</p>${settled.join("")}`;
  return banner + active.join("") + settledBlock;
}

/** One finding as the job page renders it: severity, location, reason, and
 * the diff panel the persisted record carries. Exported so the dev-only UI
 * workbench can frame the real component. */
export function renderFindingCard(
  input: {
    severity: string;
    category: string;
    file?: string;
    line?: number | null;
    summary: string;
    reason: string;
    suggested?: string;
    agreed?: string[];
    unconfirmed: boolean;
    record?: FindingRow;
  },
  context: { prHeadSha?: string; prHtmlUrl?: string; mentionName?: string } = {},
  collapsed = false,
): string {
  const sev = severityLabel(input.severity);
  const loc = findingLocation({ file: input.file, line: input.line ?? undefined });
  const record = input.record;
  const status = record && record.status !== "open" ? findingStatusLabel(record.status) : undefined;
  const override = record ? findingOverrideNote(record, context.mentionName) : undefined;
  const buried = record?.status === "dismissed";
  const resolved = record?.status === "resolved";
  const stale = Boolean(
    record?.reviewed_sha && context.prHeadSha && record.reviewed_sha !== context.prHeadSha,
  );
  const permalink = githubFileLink(
    context.prHtmlUrl,
    record?.reviewed_sha,
    input.file ?? "",
    input.line ?? null,
  );
  const attention =
    !buried && !resolved && (input.severity === "blocker" || input.severity === "high")
      ? "Finding requires attention"
      : "";
  const classes = [
    "finding",
    input.unconfirmed ? "is-unconfirmed" : "",
    buried ? "is-buried" : "",
    resolved ? "is-resolved" : "",
    collapsed ? "is-collapsed" : "",
    stale ? "is-stale-sha" : "",
    record && record.status !== "open" ? `finding-status-${escapeHtml(record.status)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const statusBadge = status
    ? `<span class="finding-status finding-status-${escapeHtml(record!.status)}" title="${escapeHtml(status.hint)}">${escapeHtml(status.text)}</span>`
    : "";
  const staleBadge = stale
    ? `<span class="stale-sha" title="Reviewed at ${escapeHtml(record!.reviewed_sha)}; a newer head SHA exists for this pull request.">Older SHA</span>`
    : "";
  const locLink = permalink
    ? ` <a class="loc-link" href="${escapeHtml(permalink)}" title="Open this file at the exact reviewed revision on GitHub">view at this SHA</a>`
    : "";
  const diffBlock = renderFindingDiff(record);
  // Hidden `<!-- maomao-finding … -->` markers (and any other HTML comments) are
  // provenance, never content — strip them (plus the `**sev**:` prefix that old
  // thread-derived summaries carried) and surface the marker info as a small
  // note at the bottom of the card instead.
  const displaySummary =
    stripHtmlComments(input.summary)
      .replace(/\*\*[^*]+\*\*:\s*/g, "")
      .trim() ||
    input.summary.trim() ||
    "Prior finding";
  const displayReason = input.reason ? stripHtmlComments(input.reason) : "";
  const markerNote = record
    ? `<p class="muted finding-marker">Maomao finding <code>${escapeHtml(record.fingerprint)}</code> · reported at <code>${escapeHtml(shortSha(record.reviewed_sha, 12))}</code></p>`
    : "";
  const body = `
        ${override ? `<p class="finding-override" role="status"><strong>${escapeHtml(override)}</strong></p>` : ""}
        ${attention ? `<p><strong>${attention}</strong></p>` : ""}
        ${displayReason ? `<p>${escapeHtml(displayReason)}</p>` : ""}
        ${input.suggested ? `<p class="muted">Suggested check: ${escapeHtml(input.suggested)}</p>` : ""}
        ${record?.confidence != null ? `<p class="muted">Aggregator confidence: ${Math.round(record.confidence * 100)}%</p>` : ""}
        ${diffBlock}
        ${markerNote}`;
  // Unified infernal if-finding disclosure: active findings render open,
  // settled (buried/resolved) ones collapsed — the library's finding
  // lifecycle pattern. All semantic classes stay as hooks for tests and the
  // status-driven styling in theme.ts.
  const captionBits = [
    loc ? escapeHtml(loc) : "",
    input.category ? escapeHtml(input.category) : "",
    input.agreed?.length ? `reviewers: ${escapeHtml(input.agreed.join(", "))}` : "",
  ].filter(Boolean);
  return `<details class="${classes} if-finding"${collapsed ? "" : " open"}>
        <summary>
          <span class="finding-summary-text">
            <strong class="finding-title">${escapeHtml(displaySummary)}</strong>
            ${captionBits.length ? `<br><span class="if-caption if-mono loc">${captionBits.join(" · ")}</span>` : ""}
          </span>
          <span class="finding-summary-badges">
            ${input.unconfirmed ? `<span class="unconfirmed">Unconfirmed</span>` : ""}
            ${statusBadge}
            ${staleBadge}
            <span class="sev sev-${escapeHtml(input.severity)}"><span class="mark" aria-hidden="true">${sev.mark}</span> ${sev.text}</span>
          </span>
        </summary>
        <div class="if-finding__body">
          ${locLink ? `<p class="loc">${locLink}</p>` : ""}
          ${body}
        </div>
      </details>`;
}

function renderFindingDiff(record?: FindingRow): string {
  if (!record) return "";
  const note = diffUnavailableCopy(record.diff_note);
  if (!record.diff_hunk) {
    return note ? `<p class="muted diff-note">${escapeHtml(note)}</p>` : "";
  }
  // Two layers: the server-rendered spans are the no-JS fallback;
  // /assets/vendor/pierre-diffs.js upgrades the container to a @pierre/diffs
  // viewer (syntax highlighting, unified/split toggle, line annotation) using
  // the raw hunk embedded in the non-executing script tag below.
  const lines = record.diff_hunk
    .split("\n")
    .map((line) => {
      const cls = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
      return `<span class="diff-${cls}">${escapeHtml(line)}</span>`;
    })
    .join("\n");
  // Only new-file numbering can anchor a line annotation; original_line is
  // old-file numbering and would mark an unrelated row.
  const line = record.current_line;
  return `<details class="finding-diff">
      <summary>Show diff</summary>
      <div class="pierre-diff" data-pierre-diff data-path="${escapeHtml(record.current_path ?? record.original_path ?? "")}" data-line="${line ?? ""}" data-severity="${escapeHtml(record.severity ?? "info")}" data-summary="${escapeHtml((record.summary ?? "").slice(0, 160))}">
        <pre class="diff-panel" aria-label="Diff hunk from the reviewed revision">${lines}</pre>
        <script type="text/plain" class="diff-raw">${escapeHtml(record.diff_hunk)}</script>
      </div>
      ${note ? `<p class="muted diff-note">${escapeHtml(note)}</p>` : ""}
    </details>`;
}

export interface ConfigRevisionView {
  id: number;
  name: string;
  status: string;
  definition: unknown;
  note: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
  editSeq: number;
}

export interface ConfigPageData {
  revisions: ConfigRevisionView[];
  profileRoutes?: ProfileRouteRow[];
  audit: Array<{ id: number; action: string; actor: string; revision_id: number | null; detail: string | null; created_at: string }>;
  csrfToken?: string;
  canWrite: boolean;
  notice?: string;
  error?: string;
  effectiveConfig?: EffectiveConfigEntry[];
  /** Structured-editor inputs; required for the create/edit forms when canWrite. */
  profileEditor?: {
    knownRoles: Array<{ id: string; title: string }>;
    /** Picker entries: MODEL_CATALOG, or models discovered via `opencode models` when the catalog is unset. */
    modelCatalog: Array<{ id: string; hint?: string }>;
    /** Live-discovery status for the refresh control; undefined when discovery is not wired. */
    discovery?: ModelDiscoveryStatus;
    /** Env MODEL_CATALOG is set — the picker offers only approved entries. */
    catalogEnforced?: boolean;
    /** A failed create save re-renders submitted values with field errors in place. */
    form?: { values: ProfileFormValues; errors?: ProfileFieldErrors };
  };
  /** Inbound webhook deliveries for /config/deliveries. */
  deliveries?: WebhookDeliveryRow[];
  /** Keyset cursor for the "Older deliveries" link; null when exhausted. */
  deliveriesBefore?: string | null;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
}

/** Env-derived values are operator-controlled but unbounded: clamp length and
 * strip control characters so a giant or binary-laden variable cannot bloat or
 * visually spoof the page. */
function clampConfigValue(value: string): string {
  const clean = value.replace(/[\u0000-\u001F\u007F]/g, " ");
  return clean.length > 300 ? `${clean.slice(0, 300)}… (+${clean.length - 300} chars)` : clean;
}

/** Renders the /config "Effective configuration" section: entries grouped by
 * `group`, each with a source badge and a "how to change this" hint. Escapes
 * and clamps all entry text. Returns "" when entries is empty. */
function renderEffectiveConfigSection(entries: EffectiveConfigEntry[]): string {
  if (entries.length === 0) return "";
  const groups = new Map<string, EffectiveConfigEntry[]>();
  for (const entry of entries) {
    const list = groups.get(entry.group) ?? [];
    list.push(entry);
    groups.set(entry.group, list);
  }
  const sourceBadge = (entry: EffectiveConfigEntry): string => {
    const detail = entry.sourceDetail ? ` ${escapeHtml(entry.sourceDetail)}` : "";
    if (entry.source === "profile") return `<span class="config-source config-source-profile">Profile ${detail}</span>`;
    // The detail belongs on every source's badge — "inherited from
    // OPENCODE_REVIEWER_MODEL", "not in effect — overridden by profile #N",
    // telemetry's stored note all explain a non-profile row's real origin.
    if (entry.source === "environment") return `<span class="config-source">Environment${detail}</span>`;
    if (entry.source === "stored") return `<span class="config-source">Stored${detail}</span>`;
    return `<span class="config-source">Default${detail}</span>`;
  };
  /** Where an operator goes to change this value, derived from its source. */
  const changeHint = (entry: EffectiveConfigEntry): string => {
    if (entry.source === "profile") {
      return `Comes from the active profile — change it under <a href="/config/profiles">Profiles</a>.`;
    }
    if (entry.source === "environment") {
      return `Set by environment — change ${entry.envKey ? `<code>${escapeHtml(entry.envKey)}</code>` : "the variable"} in .env / service config and restart.`;
    }
    if (entry.source === "stored") {
      return `Saved on the Telemetry page — change it at <a href="/config/telemetry">/config/telemetry</a>${entry.envKey ? ` or set <code>${escapeHtml(entry.envKey)}</code> (environment wins)` : ""}.`;
    }
    return `Built-in default — override via ${entry.envKey ? `<code>${escapeHtml(entry.envKey)}</code> or a ` : "an env var or a "}<a href="/config/profiles">profile</a>.`;
  };
  const sections = [...groups.entries()]
    .map(([group, groupEntries]) => {
      const rows = groupEntries
        .map(
          (entry) => `<div>
            <dt>${escapeHtml(entry.label)} ${sourceBadge(entry)}${entry.notEnforced ? ` <span class="config-source" title="Stored in the profile schema but not yet consumed by the pipeline">not enforced at runtime</span>` : ""}</dt>
            <dd><code class="metric">${escapeHtml(clampConfigValue(entry.value))}</code></dd>
            <dd class="config-hint muted">${changeHint(entry)}</dd>
          </div>`,
        )
        .join("");
      return `<h3>${escapeHtml(group)}</h3><dl class="meta-grid config-effective">${rows}</dl>`;
    })
    .join("");
  return `<h2 id="effective">Effective configuration</h2>
    <p class="lede">What this process is actually running, with the source of every value. Credential values are never shown — only whether they are configured.</p>
    ${sections}`;
}

/** One-line summary of what a profile definition configures. */
function profileSummary(definition: ProfileDefinition): string {
  const reviewers = definition.reviewers
    .map((reviewer) => `${reviewer.role}${reviewer.model ? ` (${reviewer.model})` : ""}`)
    .join(", ");
  const parts: string[] = [];
  parts.push(`${definition.reviewers.length} reviewer${definition.reviewers.length === 1 ? "" : "s"}: ${reviewers || "none"}`);
  if (definition.routerModel) parts.push(`router ${definition.routerModel}`);
  if (definition.verifier?.model || definition.verifier?.timeoutMs) {
    parts.push(
      `verifier ${definition.verifier.model ?? "default model"}${definition.verifier.timeoutMs ? ` ≤ ${Math.round(definition.verifier.timeoutMs / 1000)}s` : ""}`,
    );
  }
  parts.push(`publish ≥ ${definition.minPublishableSeverity}`);
  if (definition.maxTotalCostUsd) parts.push(`≤ $${definition.maxTotalCostUsd}`);
  if (definition.maxTotalTokens) parts.push(`≤ ${definition.maxTotalTokens.toLocaleString("en-US")} tokens`);
  const alertParts = (
    [
      ["observation", definition.alerts?.observation],
      ["diagnosis", definition.alerts?.diagnosis],
      ["poison-alert", definition.alerts?.poisonAlert],
    ] as const
  )
    .filter((pair) => (pair[1]?.length ?? 0) > 0)
    .map(([level, roles]) => `${level} → ${(roles ?? []).join(", ")}`);
  if (alertParts.length > 0) parts.push(`alerts: ${alertParts.join(" · ")}`);
  return parts.join(" · ");
}

function revisionCard(revision: ConfigRevisionView, data: ConfigPageData): string {
  const csrf = csrfInput(data.csrfToken);
  const actions: string[] = [];
  if (data.canWrite && revision.status === "draft") {
    actions.push(`<a href="/config/profiles/drafts/${revision.id}/edit" class="btn-secondary if-button if-button--sm">Edit draft</a>`);
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/activate" class="inline-form">
      ${csrf}
      <button type="submit" class="btn if-button if-button--primary if-button--sm">Activate</button>
    </form>`);
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/discard" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Discard</button>
    </form>`);
  }
  if (data.canWrite && (revision.status === "active" || revision.status === "retired")) {
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/edit" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Edit</button>
    </form>`);
  }
  if (data.canWrite && revision.status === "active") {
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/deactivate" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Deactivate</button>
    </form>`);
  }
  if (data.canWrite && revision.status === "retired") {
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/rollback" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Roll back to this revision</button>
    </form>`);
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/delete" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Delete</button>
    </form>`);
  }
  if (data.canWrite) {
    actions.push(`<form method="post" action="/config/revisions/${revision.id}/duplicate" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Duplicate</button>
    </form>`);
  }
  const routedPatterns = (data.profileRoutes ?? []).filter((route) => route.profile_name === revision.name);
  const effectNote =
    revision.status === "active"
      ? revision.name === "default"
        ? `<p class="notice if-banner if-banner--success" role="status">In effect — drives every new job whose repo matches no route rule.</p>`
        : routedPatterns.length > 0
          ? `<p class="notice if-banner if-banner--success" role="status">In effect — drives new jobs for repos matching ${routedPatterns
              .map((route) => `<code>${escapeHtml(route.pattern)}</code>`)
              .join(", ")}.</p>`
          : `<p class="error" role="alert">Active, but no repo route targets it — nothing uses this profile until a rule below points at <code>${escapeHtml(revision.name)}</code>.</p>`
      : "";
  const definitionJson = JSON.stringify(revision.definition, null, 2);
  return `<article class="card config-revision">
    <header>
      <span class="role"><strong>#${revision.id}</strong> ${escapeHtml(revision.name)} · ${escapeHtml(revision.status)}</span>
      <span class="muted">by ${escapeHtml(revision.created_by)} · updated ${escapeHtml(revision.updated_at)}</span>
    </header>
    ${revision.note ? `<p class="muted">${escapeHtml(revision.note)}</p>` : ""}
    <p class="muted">${escapeHtml(profileSummary(revision.definition as ProfileDefinition))}</p>
    ${effectNote}
    <details>
      <summary>Definition</summary>
      <pre class="log-panel if-log">${escapeHtml(definitionJson)}</pre>
    </details>
    <div class="config-actions">${actions.join("")}</div>
  </article>`;
}

/** Live model-discovery status shown under the profile editor. */
export interface ModelDiscoveryStatus {
  count: number;
  fetchedAt: number;
  error?: string;
}

export interface ProfileFormOptions {
  csrfToken: string;
  /** Present when editing an existing draft; absent when creating. */
  revision?: { id: number; editSeq: number };
  knownRoles: Array<{ id: string; title: string }>;
  modelCatalog: Array<{ id: string; hint?: string }>;
  discovery?: ModelDiscoveryStatus;
  /** Env MODEL_CATALOG is set — the picker offers only approved entries. */
  catalogEnforced?: boolean;
}

const SEVERITIES: readonly Severity[] = ["blocker", "high", "medium", "low", "info"];

function fieldError(errors: ProfileFieldErrors | undefined, key: string): string {
  const message = errors?.[key];
  if (!message) return "";
  return `<p class="error" role="alert" aria-live="polite" id="${escapeHtml(key)}-error">${escapeHtml(message)}</p>`;
}

/**
 * The structured profile editor: labeled controls for the full versioned
 * profile schema, replacing raw JSON as the primary create/edit path. Fully
 * server-rendered — add/remove/reorder are submit buttons the route applies
 * and re-renders, so nothing requires JavaScript. Invalid zod fields are
 * shown next to their control with the submitted values retained.
 */
export function renderProfileForm(
  values: ProfileFormValues,
  errors: ProfileFieldErrors | undefined,
  options: ProfileFormOptions,
): string {
  const err = (key: string) => fieldError(errors, key);
  const invalidAttr = (key: string) => (errors?.[key] ? 'aria-invalid="true"' : "");
  const describedBy = (key: string) => (errors?.[key] ? `aria-describedby="${key}-error"` : "");

  const reviewerRoles = [...new Set(values.reviewers.map((row) => row.role).filter((role) => role !== ""))];
  const alertRoleGroup = (label: string, field: string, value: string) => {
    const checked = new Set(value.split(",").map((role) => role.trim()).filter((role) => role !== ""));
    const pills =
      reviewerRoles.length === 0
        ? `<span class="hint">Add reviewers above to pick alert sets.</span>`
        : reviewerRoles
            .map(
              (role) =>
                `<label class="role-check"><input type="checkbox" name="${field}[]" value="${escapeHtml(role)}"${checked.has(role) ? " checked" : ""}/><span>${escapeHtml(role)}</span></label>`,
            )
            .join("");
    return `<div class="alert-level" role="group" aria-label="${escapeHtml(label)}"${errors?.[field] ? ` aria-invalid="true" aria-describedby="${field}-error"` : ""}>
      <span class="alert-level-name">${escapeHtml(label)}</span>
      ${pills}
    </div>
    ${err(field)}`;
  };

  const roleOptions = (selected: string) =>
    [`<option value="">— pick a role —</option>`]
      .concat(
        options.knownRoles.map(
          (role) =>
            `<option value="${escapeHtml(role.id)}"${role.id === selected ? " selected" : ""}>${escapeHtml(role.title || role.id)}</option>`,
        ),
      )
      .join("");

  const reviewerRows = values.reviewers
    .map((row, index) => {
      const key = (leaf: string) => `reviewer_${leaf}_${index}`;
      const roleError = errors?.[`reviewer_role_${index}`];
      const modelError = errors?.[`reviewer_model_${index}`];
      const timeoutError = errors?.[`reviewer_timeout_${index}`];
      // Every present row error renders; all three controls point their
      // aria-describedby at this one paragraph's id.
      const rowErrors = [roleError, modelError, timeoutError].filter(
        (message): message is string => Boolean(message),
      );
      // up:0 / down:last decode to noop actions; rendering them invites a
      // click that does nothing. Boundary rows simply have fewer buttons.
      const upButton =
        index > 0
          ? `<button class="if-button if-button--sm" type="submit" name="action" value="up:${index}" aria-label="Move reviewer ${index + 1} up">↑</button>`
          : "";
      const downButton =
        index < values.reviewers.length - 1
          ? `<button class="if-button if-button--sm" type="submit" name="action" value="down:${index}" aria-label="Move reviewer ${index + 1} down">↓</button>`
          : "";
      return `<fieldset class="profile-reviewer">
        <legend>Reviewer ${index + 1}</legend>
        ${rowErrors.length > 0 ? `<p class="error" role="alert" id="${escapeHtml(`reviewer_row_${index}`)}-error">${rowErrors.map((message) => escapeHtml(message)).join("<br/>")}</p>` : ""}
        <label class="if-field"><span class="if-label">Role</span>
<select name="${key("role")}" ${roleError ? `aria-invalid="true" aria-describedby="reviewer_row_${index}-error"` : ""}>${roleOptions(row.role)}</select>
        </label>
        <label class="if-field"><span class="if-label">Model override (optional; provider/model)</span>
${modelPicker({
            name: key("model"),
            value: row.model,
            models: options.modelCatalog,
            emptyLabel: "— default —",
            allowCustom: !options.catalogEnforced,
            attrs: modelError ? `aria-invalid="true" aria-describedby="reviewer_row_${index}-error"` : "",
            buttonAttrs: modelError ? `aria-invalid="true"` : "",
          })}
        </label>
        <label class="if-field"><span class="if-label">Timeout in seconds (optional, decimals allowed — caps this reviewer's run time; falls back to OPENCODE_TIMEOUT_MS)</span>
<input type="number" step="any" min="0" name="${key("timeout")}" value="${escapeHtml(row.timeoutSeconds)}"
            ${timeoutError ? `aria-invalid="true" aria-describedby="reviewer_row_${index}-error"` : ""}/>
        </label>
        <div class="config-actions">
          ${upButton}
          ${downButton}
          <button class="if-button if-button--sm" type="submit" name="action" value="remove:${index}" aria-label="Remove reviewer ${index + 1}">Remove</button>
        </div>
      </fieldset>`;
    })
    .join("");

  const discoveryStatus = options.discovery
    ? (() => {
        const d = options.discovery;
        const line = d.error
          ? `Live model discovery is unavailable — the list above is MODEL_CATALOG only. (${d.error})`
          : d.fetchedAt
            ? `${d.count} model${d.count === 1 ? "" : "s"} discovered via \`opencode models\`, last refreshed ${new Date(d.fetchedAt).toUTCString()}. Entries marked “key configured” have a provider key set.${options.catalogEnforced ? " MODEL_CATALOG is set — the picker offers the approved catalog only." : ""}`
            : "Model discovery has not run yet — the list above is MODEL_CATALOG only.";
        return `<div class="model-discovery">
          <p class="muted">${escapeHtml(line)}</p>
          <form method="post" action="/config/models/refresh" class="inline-form">
            ${csrfInput(options.csrfToken)}
            <button type="submit" class="btn-secondary if-button if-button--sm">Refresh model list</button>
          </form>
        </div>`;
      })()
    : "";

  const target = options.revision
    ? `/config/drafts/${options.revision.id}`
    : "/config/drafts";
  const editSeq = options.revision
    ? `<input type="hidden" name="expected_edit_seq" value="${options.revision.editSeq}"/>`
    : "";

  return `<section class="profile-editor">
    <h3>${options.revision ? `Edit draft #${options.revision.id}` : "Create a draft"}</h3>
    ${errors?.form ? `<p class="error" role="alert">${escapeHtml(errors.form)}</p>` : ""}
    <form method="post" action="${target}">
      ${csrfInput(options.csrfToken)}
      ${editSeq}
      <input type="hidden" name="editor" value="structured"/>
      <input type="hidden" name="reviewer_count" value="${values.reviewers.length}"/>
      <fieldset>
        <legend>Profile</legend>
        <label class="if-field"><span class="if-label">Name (lowercase letters, digits, dashes)</span>
<input name="name" value="${escapeHtml(values.name)}" pattern="[a-z0-9][a-z0-9-]{0,48}" required
            ${invalidAttr("name")} ${describedBy("name")}/>
        </label>
        <p class="muted">Jobs use the active profile whose name a repo route targets; <code>default</code> is the fallback when no route matches.</p>
        ${err("name")}
        <label class="if-field"><span class="if-label">Revision note (optional)</span>
<input name="note" value="${escapeHtml(values.note)}"/>
        </label>
      </fieldset>
      <fieldset>
        <legend>Reviewers (in order; roles not listed are disabled)</legend>
        ${reviewerRows}
        <button class="if-button if-button--sm" type="submit" name="action" value="add">Add reviewer</button>
      </fieldset>
      <fieldset>
        <legend>Alert overrides (optional)</legend>
        <p class="hint">Pick roles from the reviewer list above. When the router lands on that alert level, the checked set runs instead of the router's picks — check nothing to keep routed reviewers.</p>
        ${alertRoleGroup("Observation", "alert_observation", values.alertObservation)}
        ${alertRoleGroup("Diagnosis", "alert_diagnosis", values.alertDiagnosis)}
        ${alertRoleGroup("Poison alert", "alert_poison", values.alertPoison)}
      </fieldset>
      <fieldset>
        <legend>Verifier (reconciliation pass — optional)</legend>
        <p class="hint">Re-checks prior findings against the new head before specialists run. Blank fields fall back to <code>OPENCODE_VERIFIER_MODEL</code> / <code>OPENCODE_VERIFIER_TIMEOUT_MS</code>.</p>
        <label class="if-field"><span class="if-label">Verifier model override (optional; provider/model)</span>
${modelPicker({
            name: "verifier_model",
            value: values.verifierModel,
            models: options.modelCatalog,
            emptyLabel: "— default —",
            allowCustom: !options.catalogEnforced,
            attrs: `${invalidAttr("verifier_model")} ${describedBy("verifier_model")}`.trim(),
            buttonAttrs: invalidAttr("verifier_model"),
          })}
        </label>
        ${err("verifier_model")}
        <label class="if-field"><span class="if-label">Verifier timeout in seconds (optional, decimals allowed)</span>
<input type="number" step="any" min="0" name="verifier_timeout" value="${escapeHtml(values.verifierTimeoutSeconds)}" ${invalidAttr("verifier_timeout")} ${describedBy("verifier_timeout")}/>
        </label>
        ${err("verifier_timeout")}
      </fieldset>
      <fieldset>
        <legend>Guided Review (optional)</legend>
        <p class="hint">Controls the independent guided-review explainer for repositories using this profile. Blank fields fall back to the instance explainer settings.</p>
        <label class="if-field"><span class="if-label">Guided Review model override (optional; provider/model)</span>
${modelPicker({
            name: "guided_model",
            value: values.guidedModel,
            models: options.modelCatalog,
            emptyLabel: "— default —",
            allowCustom: !options.catalogEnforced,
            attrs: `${invalidAttr("guided_model")} ${describedBy("guided_model")}`.trim(),
            buttonAttrs: invalidAttr("guided_model"),
          })}
        </label>
        ${err("guided_model")}
        <label class="if-field"><span class="if-label">Guided Review timeout in seconds (optional, decimals allowed)</span>
<input type="number" step="any" min="0" name="guided_timeout" value="${escapeHtml(values.guidedTimeoutSeconds)}" ${invalidAttr("guided_timeout")} ${describedBy("guided_timeout")}/>
        </label>
        ${err("guided_timeout")}
        <label class="if-field"><span class="if-label">Guided Review cost ceiling in USD (optional)</span>
<input type="number" step="0.01" min="0" name="guided_max_cost_usd" value="${escapeHtml(values.guidedMaxCostUsd)}" ${invalidAttr("guided_max_cost_usd")} ${describedBy("guided_max_cost_usd")}/>
        </label>
        ${err("guided_max_cost_usd")}
        <label class="if-field"><span class="if-label">Poison-alert human attention</span>
<select name="guided_poison_attention">
            <option value="required"${values.guidedPoisonAttention === "required" ? " selected" : ""}>Required — merge readiness waits for an exact-SHA human decision</option>
            <option value="optional"${values.guidedPoisonAttention === "optional" ? " selected" : ""}>Optional — offer Guided Review, but do not block merge readiness</option>
          </select>
        </label>
        ${err("guided_poison_attention")}
      </fieldset>
      <fieldset>
        <legend>Publishing</legend>
        <label class="if-field"><span class="if-label">Minimum publishable severity</span>
<select name="min_severity">
            ${SEVERITIES.map((severity) => `<option value="${severity}"${severity === values.minSeverity ? " selected" : ""}>${severity}</option>`).join("")}
          </select>
        </label>
        <label class="if-field"><span class="if-label">Router model override (optional; provider/model)</span>
${modelPicker({
            name: "router_model",
            value: values.routerModel,
            models: options.modelCatalog,
            emptyLabel: "— default —",
            allowCustom: !options.catalogEnforced,
            attrs: `${invalidAttr("router_model")} ${describedBy("router_model")}`.trim(),
            buttonAttrs: invalidAttr("router_model"),
          })}
        </label>
        ${err("router_model")}
        <label class="if-field"><span class="if-label">Total cost ceiling in USD (optional — enforced per job across reviewer, aggregation, and verification spend)</span>
<input type="number" step="0.01" min="0" name="max_cost_usd" value="${escapeHtml(values.maxCostUsd)}" ${invalidAttr("max_cost_usd")} ${describedBy("max_cost_usd")}/>
        </label>
        ${err("max_cost_usd")}
        <label class="if-field"><span class="if-label">Total token ceiling (optional — enforced per job across reviewer, aggregation, and verification spend)</span>
<input type="number" min="0" name="max_tokens" value="${escapeHtml(values.maxTokens)}" ${invalidAttr("max_tokens")} ${describedBy("max_tokens")}/>
        </label>
        ${err("max_tokens")}
        <label class="if-field"><span class="if-label">When a budget ceiling is hit</span>
<select name="budget_behavior">
            <option value="degrade"${values.budgetBehavior === "degrade" ? " selected" : ""}>Degrade — skip remaining paid stages, publish partial results</option>
            <option value="fail"${values.budgetBehavior === "fail" ? " selected" : ""}>Fail — abort the job</option>
          </select>
        </label>
      </fieldset>
      <button type="submit" name="action" value="save" class="btn">Save draft</button>
      <button type="submit" name="action" value="test" class="btn-secondary if-button if-button--sm"
        title="Probe every non-empty provider/model field sequentially (60s each) — does not save the draft">Test models</button>
      <a href="/config/profiles">Cancel</a>
    </form>
    ${discoveryStatus}
    <script src="${MODEL_PICKER_URL}" defer></script>
  </section>`;
}

/**
 * /config landing: the effective configuration with per-row provenance and a
 * "how to change this" pointer. Profiles, provider keys, prompts, and the audit
 * trail each live on their own page (see the settings side nav) so no single render can
 * derail an unrelated flow.
 */
export function renderConfigPage(data: ConfigPageData): string {
  const body = `
    <h1>Review configuration</h1>
    <p class="lede">What this process is actually running, with the source of every value and where to change it.</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${data.effectiveConfig ? renderEffectiveConfigSection(data.effectiveConfig) : ""}
    <p class="muted">Service status and uptime live on the <a href="/health">health page</a>.</p>`;
  return layout("Review configuration", body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "effective",
  });
}

/** Repo → profile routing rules: the longest matching pattern wins. */
function repoRoutingSection(data: ConfigPageData): string {
  const csrf = csrfInput(data.csrfToken);
  const routes = data.profileRoutes ?? [];
  const activeNames = new Set(data.revisions.filter((revision) => revision.status === "active").map((revision) => revision.name));
  const allNames = [...new Set(data.revisions.map((revision) => revision.name))].sort();
  const rows = routes
    .map(
      (route) => `<p class="muted"><code>${escapeHtml(route.pattern)}</code> &rarr; <strong>${escapeHtml(route.profile_name)}</strong>${
        activeNames.has(route.profile_name) ? "" : ` <span class="muted">(no active revision — falls back to default)</span>`
      }
        ${
          data.canWrite
            ? `<form method="post" action="/config/routes/${route.id}/delete" class="inline-form">
          ${csrf}
          <button type="submit" class="btn-secondary if-button if-button--sm">Remove</button>
        </form>`
            : ""
        }</p>`,
    )
    .join("");
  const addForm =
    data.canWrite && allNames.length > 0
      ? `<form method="post" action="/config/routes" class="operator-form">
        ${csrf}
        <label>Repo pattern
          <input name="pattern" placeholder="acme/widgets or acme/*" maxlength="200" required/>
        </label>
        <label>Profile
          <select name="profile_name">
            ${allNames
              .map(
                (name) =>
                  `<option value="${escapeHtml(name)}">${escapeHtml(name)}${activeNames.has(name) ? "" : " (no active)"}</option>`,
              )
              .join("")}
          </select>
        </label>
        <p><button type="submit" class="btn">Add route</button></p>
      </form>`
      : "";
  return `<h2>Repo routing</h2>
    <p class="muted">Each new job runs with the active revision of the profile its repo routes to. A pattern ending in <code>*</code> matches by prefix (<code>acme/*</code>); the longest matching pattern wins; repos matching nothing use the active <code>default</code>.</p>
    ${rows || `<p class="muted">No routes — every repo uses the active <code>default</code> profile.</p>`}
    ${addForm}`;
}

/** The custom-role create/edit form's decoded values (seconds stay strings — exactness like reviewer timeouts). */
export interface RoleFormValues {
  slug: string;
  title: string;
  description: string;
  prompt: string;
  model: string;
  timeoutSeconds: string;
}

export function roleFormValuesFromRole(role: CustomRoleRow): RoleFormValues {
  return {
    slug: role.slug,
    title: role.title,
    description: role.description,
    prompt: role.prompt,
    model: role.model ?? "",
    timeoutSeconds: role.timeout_ms != null ? String(role.timeout_ms / 1000) : "",
  };
}

function readOnlyPromptDetails(summary: string, text: string, extraClass = ""): string {
  return `<details${extraClass ? ` class="${escapeHtml(extraClass)}"` : ""}>
      <summary>${escapeHtml(summary)}</summary>
      <pre class="log-panel if-log">${escapeHtml(text)}</pre>
    </details>`;
}

function customRolesSection(data: PromptConfigPageData): string {
  const roles = data.customRoles ?? [];
  const csrf = csrfInput(data.csrfToken);
  const rows = roles
    .map(
      (role) => `<article class="card prompt-role" data-custom-role="${escapeHtml(role.slug)}">
        <p class="muted"><code>${escapeHtml(role.slug)}</code> — <strong>${escapeHtml(role.title)}</strong>${
        role.model ? ` (${escapeHtml(role.model)})` : ""
      }${role.description ? ` — ${escapeHtml(role.description)}` : ""}
        ${
          data.canWrite
            ? `<a href="/config/prompts?edit_role=${encodeURIComponent(role.slug)}">Edit</a>
        <a href="/config/prompts?duplicate_role=${encodeURIComponent(role.slug)}">Duplicate</a>
        <form method="post" action="/config/roles/${encodeURIComponent(role.slug)}/delete" class="inline-form">
          ${csrf}
          <button type="submit" class="btn-secondary if-button if-button--sm">Delete</button>
        </form>`
            : ""
        }</p>
        ${readOnlyPromptDetails("Composed prompt", composeReviewerPrompt(role.prompt), "prompt-composed")}
      </article>`,
    )
    .join("");
  const values = data.roleForm?.values;
  const editing = data.roleForm?.editing === true;
  const form = data.canWrite
    ? `<form method="post" action="/config/roles" class="operator-form">
        ${csrf}
        ${data.roleForm?.errors ? `<p class="error" role="alert">${escapeHtml(data.roleForm.errors)}</p>` : ""}
        <label>Role id (slug — used in profile reviewer lists)
          <input name="role_slug" value="${escapeHtml(values?.slug ?? "")}" placeholder="go-reviewer" maxlength="49" ${editing ? "readonly" : ""} required/>
        </label>
        <label>Title
          <input name="role_title" value="${escapeHtml(values?.title ?? "")}" placeholder="Go reviewer" required/>
        </label>
        <label>Description (optional — shown to the router when it picks reviewers)
          <input name="role_description" value="${escapeHtml(values?.description ?? "")}" placeholder="Reviews Go diffs for idioms, error handling, race hazards"/>
        </label>
        <label>Prompt body (what this specialist checks; guardrails are added at run time)
          <textarea name="role_prompt" rows="8" required>${escapeHtml(values?.prompt ?? "")}</textarea>
        </label>
        <label>Model override (optional; provider/model)
          ${modelPicker({
            name: "role_model",
            value: values?.model ?? "",
            models: data.roleModelCatalog ?? [],
            emptyLabel: "— default —",
            allowCustom: data.roleCatalogEnforced !== true,
          })}
        </label>
        <label>Timeout in seconds (optional, decimals allowed)
          <input type="number" step="any" min="0" name="role_timeout" value="${escapeHtml(values?.timeoutSeconds ?? "")}"/>
        </label>
        <p><button type="submit" class="btn">${editing ? "Save role" : "Create role"}</button>${editing || data.roleForm ? ` <a href="/config/prompts">Cancel</a>` : ""}</p>
      </form>`
    : "";
  return `<h2>Custom roles</h2>
    <p class="muted">Operator-defined specialists usable anywhere a built-in role works — profile reviewer lists, alert overrides, and router picks. Deleting a role still referenced by a profile is refused.</p>
    ${rows || `<p class="muted">No custom roles yet.</p>`}
    ${form}`;
}

/** /config/profiles: versioned review profiles — drafts are created here but
 * edited on their own page (/config/profiles/drafts/:id/edit) so list-page
 * re-renders cannot lose in-progress form state. */
export function renderProfilesPage(data: ConfigPageData): string {
  const active = data.revisions.filter((revision) => revision.status === "active");
  const drafts = data.revisions.filter((revision) => revision.status === "draft");
  const retired = data.revisions.filter((revision) => revision.status === "retired");
  const csrf = csrfInput(data.csrfToken);
  const createLink = data.canWrite
    ? `<p><a href="/config/profiles/new" class="btn">New draft</a></p>`
    : `<p class="muted">Writing configuration requires an operator OAuth identity.</p>`;
  const importForm = data.canWrite
    ? `<details class="config-import">
        <summary>Import exported configuration</summary>
        <form method="post" action="/config/import" class="operator-form">
          ${csrf}
          <textarea name="payload" rows="8" cols="72"></textarea>
          <p><button type="submit" class="btn">Import as drafts</button></p>
        </form>
      </details>`
    : "";
  const body = `
    <h1>Review profiles</h1>
    <p class="lede">A profile bundles reviewer roles, models, publish floor, and budgets. New jobs run with the active revision of the profile their repo routes to below; unmatched repos use the active <code>default</code>, and with nothing active the env configuration applies. Credentials are never part of a profile.</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${createLink}
    <h2>Active</h2>
    ${active.map((revision) => revisionCard(revision, data)).join("") || `<p class="muted">No active revision — env configuration applies.</p>`}
    ${repoRoutingSection(data)}
    <h2>Drafts</h2>
    ${drafts.map((revision) => revisionCard(revision, data)).join("") || `<p class="muted">No open drafts.</p>`}
    <h2>Retired</h2>
    ${retired.map((revision) => revisionCard(revision, data)).join("") || `<p class="muted">No retired revisions.</p>`}
    ${importForm}
    <p><a href="/config/export">Export configuration (JSON)</a></p>`;
  return layout("Review profiles", body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "profiles",
  });
}

export interface DraftEditPageData {
  revision: ConfigRevisionView;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken?: string;
  canWrite: boolean;
  notice?: string;
  error?: string;
  profileEditor: {
    knownRoles: Array<{ id: string; title: string }>;
    modelCatalog: Array<{ id: string; hint?: string }>;
    discovery?: ModelDiscoveryStatus;
    /** Env MODEL_CATALOG is set — the picker offers only approved entries. */
    catalogEnforced?: boolean;
  };
  /** A failed save re-renders the submitted values with errors in place. */
  form?: { values: ProfileFormValues; errors?: ProfileFieldErrors };
}

/** /config/profiles/drafts/:id/edit — the dedicated draft editor. */
export function renderDraftEditPage(data: DraftEditPageData): string {
  const editor = data.canWrite
    ? renderProfileForm(
        data.form?.values ?? profileFormValuesFromDefinition(data.revision.definition, data.revision.note),
        data.form?.errors,
        {
          csrfToken: data.csrfToken ?? "",
          revision: { id: data.revision.id, editSeq: data.revision.editSeq },
          knownRoles: data.profileEditor.knownRoles,
          modelCatalog: data.profileEditor.modelCatalog,
          discovery: data.profileEditor.discovery,
          catalogEnforced: data.profileEditor.catalogEnforced,
        },
      )
    : `<p class="muted">Writing configuration requires an operator OAuth identity.</p>`;
  const body = `
    <p class="crumb"><a href="/config/profiles">Profiles</a> / Draft #${data.revision.id}</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${editor}`;
  return layout(`Edit draft #${data.revision.id}`, body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "profiles",
  });
}

/** The configuration audit trail — who changed which profile revision, and
 * when. Exported so the dev-only UI workbench can frame the real component. */
export function configAuditTable(audit: ConfigPageData["audit"]): string {
  const rows = audit
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry.created_at)}</td><td>${escapeHtml(entry.action)}</td><td>${escapeHtml(entry.actor)}</td><td>${entry.revision_id ?? "—"}</td><td>${escapeHtml(entry.detail ?? "")}</td></tr>`,
    )
    .join("");
  return `<table class="config-audit">
    <thead><tr><th>When</th><th>Action</th><th>Actor</th><th>Revision</th><th>Detail</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="5">No entries</td></tr>`}</tbody>
  </table>`;
}

/** /config/profiles/new — the create-draft editor on its own page so the
 * profiles list stays a list as it grows. */
export function renderNewProfilePage(data: ConfigPageData): string {
  const editor = data.canWrite && data.profileEditor
    ? renderProfileForm(
        data.profileEditor.form?.values ?? initialProfileFormValues(),
        data.profileEditor.form?.errors,
        {
          csrfToken: data.csrfToken ?? "",
          knownRoles: data.profileEditor.knownRoles,
          modelCatalog: data.profileEditor.modelCatalog,
          discovery: data.profileEditor.discovery,
          catalogEnforced: data.profileEditor.catalogEnforced,
        },
      )
    : `<p class="muted">Writing configuration requires an operator OAuth identity.</p>`;
  const body = `
    <p class="crumb"><a href="/config/profiles">Profiles</a> / New draft</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${editor}`;
  return layout("New draft", body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "profiles",
  });
}

/** The webhook delivery log — what maomao saw, what it did with it, and what
 * it ignored. Exported so the dev-only UI workbench can frame the real
 * component. */
export function deliveriesTable(deliveries: WebhookDeliveryRow[]): string {
  const rows = deliveries
    .map((delivery) => {
      const ignored = delivery.ignored === 1;
      const scope = delivery.provider_instance
        ? `${delivery.provider} · ${delivery.provider_instance}`
        : delivery.provider;
      const eventLabel = delivery.action ? `${delivery.event} · ${delivery.action}` : delivery.event;
      return `<tr${ignored ? ' class="muted"' : ""}>
        <td>${escapeHtml(delivery.created_at)}</td>
        <td>${escapeHtml(scope)}</td>
        <td title="delivery ${escapeHtml(delivery.delivery_id)}">${escapeHtml(eventLabel)}</td>
        <td>${delivery.repo_full_name ? escapeHtml(delivery.repo_full_name) : "—"}</td>
        <td>${delivery.actor ? escapeHtml(delivery.actor) : "—"}</td>
        <td>${escapeHtml(delivery.result)}</td>
      </tr>`;
    })
    .join("");
  return `<table class="config-audit">
    <thead><tr><th>When</th><th>Forge</th><th>Event</th><th>Repo</th><th>Actor</th><th>Result</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="6">No deliveries recorded yet</td></tr>`}</tbody>
  </table>`;
}

/** /config/deliveries: the webhook delivery log — what maomao saw, what it
 * did with it, and what it ignored (with the reason). */
export function renderConfigDeliveriesPage(data: ConfigPageData): string {
  const deliveries = data.deliveries ?? [];
  const older =
    data.deliveriesBefore != null
      ? `<nav class="jobs-pagination" aria-label="Webhook delivery pages"><a rel="next" href="/config/deliveries?before=${encodeURIComponent(data.deliveriesBefore)}">Older deliveries</a></nav>`
      : "";
  const body = `
    <h1>Webhook deliveries</h1>
    <p class="lede">Every verified webhook delivery maomao answered — most recent first. <span class="muted">Dimmed rows were ignored</span>; the result column carries the reason (stack chatter, unsupported events, non-command comments) alongside handled outcomes.</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${deliveriesTable(deliveries)}
    ${older}`;
  return layout("Webhook deliveries", body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "deliveries",
  });
}

/** /config/audit: profile lifecycle transitions, most recent first. */
export function renderConfigAuditPage(data: ConfigPageData): string {
  const body = `
    <h1>Configuration audit</h1>
    <p class="lede">The most recent configuration changes — who did what, and when.</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${configAuditTable(data.audit)}`;
  return layout("Configuration audit", body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "audit",
  });
}

export interface PromptRevisionView {
  id: number;
  role_id: string;
  status: string;
  body: string;
  note: string | null;
  created_by: string;
  editSeq: number;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
}

export interface PromptFixtureView {
  id: number;
  name: string;
  prMeta: Record<string, unknown>;
  diffChars: number;
  expectations: Array<{ severity: string; category?: string; pathContains?: string }>;
  saved_by: string;
  created_at: string;
}

export interface PromptEvaluationView {
  id: number;
  prompt_revision_id: number;
  fixture_id: number;
  model: string;
  status: string;
  findings: Array<{ severity?: string; category?: string; file?: string; summary?: string }>;
  usage: { cost?: number; totalTokens?: number } | null;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
}

export interface PromptConfigPageData {
  revisions: PromptRevisionView[];
  fixtures: PromptFixtureView[];
  evaluations: PromptEvaluationView[];
  customRoles?: CustomRoleRow[];
  /** Prefilled custom-role form (?edit_role= / ?duplicate_role= or a failed save re-render). */
  roleForm?: { values: RoleFormValues; errors?: string; editing?: boolean };
  /** Catalog-filtered models for the role model picker (MODEL_CATALOG applies to role specs). */
  roleModelCatalog?: Array<{ id: string; hint?: string }>;
  roleCatalogEnforced?: boolean;
  /**
   * Model catalog + discovered models for the evaluation model picker —
   * intentionally unfiltered (evaluatePrompt accepts any model and the eval
   * path never runs validateModelCatalog, so unlike the profile editor this
   * picker keeps discovered entries and the custom option under
   * MODEL_CATALOG).
   */
  modelCatalog?: Array<{ id: string; hint?: string }>;
  canWrite: boolean;
  csrfToken?: string;
  notice?: string;
  error?: string;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
}

function promptCatalog(): Array<{ id: string; title: string; defaultBody: string }> {
  return KNOWN_REVIEWER_ROLES.map((role) => ({
    id: role.id,
    title: role.title,
    defaultBody: promptBodyFromRolePrompt(role.prompt),
  }));
}

function previewPromptBody(body: string): string {
  const compact = body.replace(/\s+/g, " ").trim();
  return compact.length > 180 ? `${compact.slice(0, 180)}…` : compact;
}

function promptRevisionCard(revision: PromptRevisionView, data: PromptConfigPageData): string {
  const csrf = csrfInput(data.csrfToken);
  const actions: string[] = [];
  if (data.canWrite && revision.status === "draft") {
    actions.push(`<form method="post" action="/config/prompts/${revision.id}/activate" class="inline-form">
      ${csrf}
      <button type="submit" class="btn">Activate override</button>
    </form>`);
  }
  if (data.canWrite && revision.status === "retired") {
    actions.push(`<form method="post" action="/config/prompts/${revision.id}/rollback" class="inline-form">
      ${csrf}
      <button type="submit" class="btn-secondary if-button if-button--sm">Roll back to this revision</button>
    </form>`);
  }
  return `<article class="card config-revision" data-prompt-revision="${revision.id}">
    <header>
      <span class="role"><strong>#${revision.id}</strong> ${escapeHtml(revision.status)}</span>
      <span class="muted">by ${escapeHtml(revision.created_by)} · updated ${escapeHtml(revision.updated_at)}</span>
    </header>
    ${revision.note ? `<p class="muted">${escapeHtml(revision.note)}</p>` : ""}
    <details>
      <summary>Editable instructions</summary>
      <pre class="log-panel if-log">${escapeHtml(revision.body)}</pre>
    </details>
    ${readOnlyPromptDetails("Composed built-in", composeReviewerPrompt(revision.body), "prompt-composed")}
    ${revision.status === "draft" && data.canWrite ? `<details>
      <summary>Edit draft</summary>
      <form method="post" action="/config/prompts/drafts/${revision.id}" class="operator-form">
        ${csrf}
        <input type="hidden" name="expected_edit_seq" value="${revision.editSeq}"/>
        <textarea name="body" rows="10" cols="72">${escapeHtml(revision.body)}</textarea>
        <p><button type="submit" class="btn">Save draft</button></p>
      </form>
    </details>` : ""}
    <div class="config-actions">${actions.join("")}</div>
  </article>`;
}

/** One reviewer role on the prompt page: the built-in instructions or the
 * active override, plus its revision history. Exported so the dev-only UI
 * workbench can frame the real component. */
export function promptRoleCard(
  role: { id: string; title: string; defaultBody: string },
  revisions: PromptRevisionView[],
  data: PromptConfigPageData,
): string {
  const active = revisions.find((revision) => revision.status === "active");
  const drafts = revisions.filter((revision) => revision.status === "draft");
  const retired = revisions.filter((revision) => revision.status === "retired");
  const currentBody = active?.body ?? role.defaultBody;
  const source = active
    ? `<span class="state state-completed">Override #${active.id}</span>`
    : `<span class="state state-queued">Built-in</span>`;
  const csrf = csrfInput(data.csrfToken);
  const disableOverride =
    active && data.canWrite
      ? `<form method="post" action="/config/prompts/${active.id}/deactivate" class="inline-form">
          ${csrf}
          <button type="submit" class="btn-secondary if-button if-button--sm">Disable override</button>
        </form>`
      : "";
  const overrideForm =
    data.canWrite && drafts.length === 0
      ? `<details class="prompt-override">
          <summary>${active ? "Draft a replacement" : "Override this built-in"}</summary>
          <form method="post" action="/config/prompts/drafts" class="operator-form">
            ${csrf}
            <input type="hidden" name="role_id" value="${escapeHtml(role.id)}"/>
            <p class="muted">Guardrails are composed at runtime and are not stored here. Activate the draft to make it the live override.</p>
            <textarea name="body" rows="10" cols="72">${escapeHtml(currentBody)}</textarea>
            <p><button type="submit" class="btn">Save as draft</button></p>
          </form>
        </details>`
      : "";
  const history =
    retired.length > 0
      ? `<details class="prompt-history">
          <summary>Retired revisions (${retired.length})</summary>
          ${retired.map((revision) => promptRevisionCard(revision, data)).join("")}
        </details>`
      : "";
  return `<article class="card prompt-role" data-role="${escapeHtml(role.id)}">
    <header class="prompt-role-head">
      <div>
        <p class="label">${escapeHtml(role.id)}</p>
        <h3 class="specimen-title">${roleGlyph(role.id)} ${escapeHtml(role.title)}</h3>
      </div>
      <div class="connection-chips">${source}</div>
    </header>
    <p class="prompt-preview muted">${escapeHtml(previewPromptBody(currentBody))}</p>
    <details>
      <summary>${active ? "Current override" : "Built-in instructions"}</summary>
      <pre class="log-panel if-log">${escapeHtml(currentBody)}</pre>
    </details>
    ${readOnlyPromptDetails("Composed built-in", composeReviewerPrompt(currentBody), "prompt-composed")}
    ${disableOverride}
    ${overrideForm}
    ${
      data.canWrite
        ? `<p class="muted"><a href="/config/prompts?duplicate_role=${encodeURIComponent(role.id)}">Duplicate into a custom role</a></p>`
        : ""
    }
    ${drafts.map((revision) => promptRevisionCard(revision, data)).join("")}
    ${history}
  </article>`;
}

export function renderPromptConfigPage(data: PromptConfigPageData): string {
  const csrf = csrfInput(data.csrfToken);
  const catalog = promptCatalog();
  const byRole = new Map<string, PromptRevisionView[]>();
  for (const revision of data.revisions) {
    const list = byRole.get(revision.role_id) ?? [];
    list.push(revision);
    byRole.set(revision.role_id, list);
  }
  const roleCards = catalog
    .map((role) => `<li>${promptRoleCard(role, byRole.get(role.id) ?? [], data)}</li>`)
    .join("");
  const unknown = [...byRole.entries()]
    .filter(([roleId]) => !catalog.some((role) => role.id === roleId))
    .map(
      ([roleId, revisions]) =>
        `<li>${promptRoleCard({ id: roleId, title: roleId, defaultBody: "" }, revisions, data)}</li>`,
    )
    .join("");
  const fixtureForm = data.canWrite
    ? `<details class="config-import">
        <summary>Save an evaluation fixture (explicit sanitize/provenance acknowledgement required)</summary>
        <form method="post" action="/config/prompts/fixtures" class="operator-form">
          ${csrf}
          <p><label>Name <input name="name" required/></label></p>
          <p><label>PR metadata (JSON) <input name="pr_meta" value="{}"/></label></p>
          <p><label>Sanitized unified diff <textarea name="diff" rows="8" cols="72" placeholder="Sanitized unified diff"></textarea></label></p>
          <p><label><input type="checkbox" name="acknowledged"/> I confirm this fixture is sanitized and safe to store</label></p>
          <p><button type="submit" class="btn">Save fixture</button></p>
        </form>
      </details>`
    : "";
  const evalForm = data.canWrite
    ? `<details class="config-import">
        <summary>Evaluate a draft prompt against a fixture (offline, never publishes)</summary>
        <form method="post" action="/config/prompts/evaluate" class="operator-form">
          ${csrf}
          <p><label>Prompt revision <input name="prompt_revision_id" required/></label></p>
          <p><label>Fixture <input name="fixture_id" required/></label></p>
          <p><label>Model ${modelPicker({
            name: "model",
            value: "",
            models: data.modelCatalog ?? [],
            emptyLabel: "— default —",
          })}</label></p>
          <p><label>Max cost (USD) <input name="max_cost_usd"/></label></p>
          <p><button type="submit" class="btn">Evaluate</button></p>
        </form>
      </details>`
    : "";
  const writeGate = data.canWrite
    ? ""
    : `<p class="muted">Writing prompt configuration requires an operator OAuth identity.</p>`;
  const fixtureRows = data.fixtures
    .map(
      (fixture) =>
        `<tr><td>${fixture.id}</td><td>${escapeHtml(fixture.name)}</td><td>${fixture.diffChars}</td><td>${fixture.expectations.length}</td><td>${escapeHtml(fixture.saved_by)}</td></tr>`,
    )
    .join("");
  const evaluationRows = data.evaluations
    .map((evaluation) => {
      const detail = evaluation.status === "failed" ? escapeHtml(evaluation.error ?? "failed") : `${evaluation.findings.length} finding(s)`;
      return `<tr><td>${evaluation.id}</td><td>#${evaluation.prompt_revision_id}</td><td>#${evaluation.fixture_id}</td><td>${escapeHtml(evaluation.model)}</td><td>${escapeHtml(evaluation.status)}</td><td>${detail}</td></tr>`;
    })
    .join("");
  const pipelineStages = composedPipelineStages()
    .map(
      (stage) => `<li><article class="card prompt-role" data-stage="${escapeHtml(stage.id)}">
      <header class="prompt-role-head">
        <div><p class="label">${escapeHtml(stage.id)}</p><h3 class="specimen-title">${escapeHtml(stage.title)}</h3></div>
        <div class="connection-chips"><span class="state state-queued">Built-in runtime guardrail</span></div>
      </header>
      <p class="muted">${escapeHtml(stage.purpose)}</p>
      ${readOnlyPromptDetails("Composed template", stage.text, "prompt-composed")}
    </article></li>`,
    )
    .join("");
  const body = `
    <h1>Specialist prompts</h1>
    <p class="lede">Each specialist ships with built-in instructions. Override a role when you need different focus; the live override is the active revision, drafts stay private until you activate them. Security guardrails are composed at runtime and are not editable — expand <strong>Composed built-in</strong> to read guardrails plus the current body. Evaluation never publishes to GitHub.</p>
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${writeGate}
    <h2>Roles</h2>
    <ul class="prompt-role-list">${roleCards}${unknown}</ul>
    ${customRolesSection(data)}
    <h2>Pipeline stage prompts</h2>
    <p class="muted">These prompts are centralized built-in runtime templates. Expand a stage to read the full builder text with <code>{{placeholders}}</code> where a job would interpolate repository, diff, and evidence — not a live dump of a running review. Model and execution settings live in profiles/providers; instruction text is not silently overridden by environment or role revisions.</p>
    <ul class="prompt-role-list">${pipelineStages}</ul>
    <h2>Evaluation fixtures</h2>
    ${fixtureForm}
    ${data.fixtures.length > 0 ? `<table class="config-audit"><thead><tr><th>ID</th><th>Name</th><th>Diff chars</th><th>Expectations</th><th>Saved by</th></tr></thead><tbody>${fixtureRows}</tbody></table>` : `<p class="muted">No fixtures saved.</p>`}
    <h2>Evaluations</h2>
    ${evalForm}
    ${data.evaluations.length > 0 ? `<table class="config-audit"><thead><tr><th>ID</th><th>Prompt</th><th>Fixture</th><th>Model</th><th>Status</th><th>Result</th></tr></thead><tbody>${evaluationRows}</tbody></table>` : `<p class="muted">No evaluations recorded.</p>`}
    <script src="${MODEL_PICKER_URL}" defer></script>`;
  return layout("Specialist prompts", body, {
    showLogout: data.canWrite || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "settings",
    settingsSection: "prompts",
  });
}

export interface ScanPageData {
  canScan: boolean;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken?: string;
  issueCreationEnabled: boolean;
  profileRevision: { id: number; name: string } | null;
  recentScans: Array<{ id: number; repoFullName: string; headSha: string }>;
  error?: string;
}

/** Why a confirming POST was rejected; the page re-renders fresh values alongside it. */
export type ScanConfirmNotice =
  | { kind: "sha"; fromSha: string }
  | { kind: "branch"; fromBranch: string }
  | { kind: "revision" }
  | { kind: "incomplete" };

export interface ScanConfirmData {
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken: string;
  repo: string;
  branch: string;
  sha: string;
  profileRevision: { id: number; name: string } | null;
  /** Minimum persisted severity from the active profile revision ("info" when no revision is active). */
  severityFloor: Severity;
  /** Max diff size in bytes; null when the cap is disabled (`MAX_DIFF_BYTES=0`). */
  limits: { diffCapBytes: number | null; reviewerTimeoutMs: number; maxRetries: number };
  notice?: ScanConfirmNotice;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

function scanConfirmNoticeText(notice: ScanConfirmNotice): string {
  switch (notice.kind) {
    case "sha":
      return `The default branch moved since you confirmed: ${notice.fromSha} is no longer the head. Review the new SHA and confirm again.`;
    case "branch":
      return `The default branch is different from the one you confirmed (${notice.fromBranch}). Review and confirm again.`;
    case "revision":
      return "The active profile revision changed since you confirmed. Review the revision below and confirm again.";
    case "incomplete":
      return "Confirmation incomplete — the revision shown here is the one that will be scanned. Confirm again.";
  }
}

export function renderScanConfirmPage(data: ScanConfirmData): string {
  const notice = data.notice
    ? `<p class="warn" role="alert">${escapeHtml(scanConfirmNoticeText(data.notice))}</p>`
    : "";
  const lede = data.notice
    ? ""
    : `<p class="lede">The scan reviews this exact revision, read-only. Nothing is created on GitHub by scanning.</p>`;
  const body = `
    <h1>Confirm repository health scan</h1>
    ${notice}
    ${lede}
    <dl class="meta-grid">
      <div>
        <dt>Repository</dt>
        <dd><code>${escapeHtml(data.repo)}</code></dd>
      </div>
      <div>
        <dt>Default branch</dt>
        <dd><code>${escapeHtml(data.branch)}</code></dd>
      </div>
      <div class="sha-block">
        <dt>Head SHA</dt>
        <dd><code class="sha">${escapeHtml(data.sha)}</code></dd>
      </div>
      <div>
        <dt>Profile revision</dt>
        <dd>${
          data.profileRevision
            ? `<code>#${data.profileRevision.id}</code> · ${escapeHtml(data.profileRevision.name)} (snapshotted onto the job)`
            : "No active revision — env configuration applies"
        }</dd>
      </div>
      <div>
        <dt>Severity floor</dt>
        <dd><code>${escapeHtml(data.severityFloor)}</code> — lower-severity findings are not persisted</dd>
      </div>
      <div>
        <dt>Limits</dt>
        <dd class="metric">diff cap ${escapeHtml(data.limits.diffCapBytes == null ? "no cap" : formatBytes(data.limits.diffCapBytes))} · reviewer timeout ${escapeHtml(formatDuration(data.limits.reviewerTimeoutMs))} · max retries ${data.limits.maxRetries}</dd>
      </div>
    </dl>
    <form class="trigger" method="post" action="/scan">
      ${csrfInput(data.csrfToken)}
      <input type="hidden" name="repo" value="${escapeHtml(data.repo)}"/>
      <input type="hidden" name="branch" value="${escapeHtml(data.branch)}"/>
      <input type="hidden" name="sha" value="${escapeHtml(data.sha)}"/>
      <input type="hidden" name="revision_id" value="${data.profileRevision ? String(data.profileRevision.id) : ""}"/>
      <button type="submit" aria-label="Run repository health scan">Sniff sniff</button>
      <a href="/scan">Cancel</a>
    </form>`;
  return layout("Confirm repository health scan", body, {
    showLogout: Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "operations",
  });
}

export function renderScanPage(data: ScanPageData): string {
  const csrf = csrfInput(data.csrfToken);
  const recentScans = data.recentScans.length
    ? `<ul class="queue">${data.recentScans
        .map(
          (scan) =>
            `<li><article class="specimen"><p class="specimen-title"><a href="/jobs/${scan.id}">Job ${scan.id} · ${escapeHtml(scan.repoFullName)}</a></p><div class="meta-row"><span class="pair">SHA <strong><code class="sha">${escapeHtml(shortSha(scan.headSha, 12))}</code></strong></span></div></article></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No completed scans yet.</p>`;
  const body = `
    <h1>Repository health scan</h1>
    <p class="lede">Run a manual, read-only specialist scan of a repository's default branch. Issue creation is a separate, explicit step on a completed scan's job page. Nothing is created automatically.</p>
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${data.canScan ? `
    <form class="trigger" method="post" action="/scan">
      ${csrf}
      <label for="scan-repo-input">Repository (owner/repo — must be an allowlisted installation)
        <span class="typeahead-wrap">
          <input id="scan-repo-input" name="repo" placeholder="owner/repo — start typing to search" required autocomplete="off"
            role="combobox" aria-expanded="false" aria-controls="repo-listbox" aria-autocomplete="list"
            data-repo-typeahead/>
          <ul id="repo-listbox" role="listbox" aria-label="Allowlisted repositories" class="typeahead-listbox" hidden></ul>
        </span>
      </label>
      <button type="submit" aria-label="Run repository health scan">Sniff sniff</button>
    </form>
    <p class="muted">${data.profileRevision ? `Active profile revision: #${data.profileRevision.id} (${escapeHtml(data.profileRevision.name)}) — snapshotted onto the scan job.` : "No active profile revision — env configuration applies."}</p>
    <h2>Recent completed scans</h2>
    ${recentScans}
    ${
      data.issueCreationEnabled
        ? `<p class="muted">Open a completed scan to select findings, preview the proposed issues, and publish them. Findings are deduplicated per repository + fingerprint; already-linked GitHub issues are skipped, and partial failures can be retried safely.</p>`
        : `<p class="muted">Issue creation is disabled (GITHUB_ISSUE_CREATION_ENABLED=false).</p>`
    }
    <script src="${TYPEAHEAD_URL}" defer></script>`
    : `<p class="muted">Scanning requires an operator GitHub OAuth identity.</p>`}`;
  return layout("Repository health scan", body, {
    showLogout: data.canScan || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "operations",
  });
}

export interface ScanIssueCreationData {
  enabled: boolean;
  /** The completed health-scan job this form posts against. */
  jobId: number;
  findings: Array<{
    fingerprint: string;
    summary: string;
    severity: string;
    confidence: number | null;
    agreed: string[];
    worthy: boolean;
    unworthyReason?: string;
  }>;
}

function renderScanIssueCreation(data: ScanIssueCreationData, csrfToken: string | undefined): string {
  if (!data.enabled) {
    return `<h2>Create GitHub issues</h2><p class="muted">Issue creation is disabled (GITHUB_ISSUE_CREATION_ENABLED=false).</p>`;
  }
  if (data.findings.length === 0) {
    return `<h2>Create GitHub issues</h2><p class="muted">No open findings in this scan.</p>`;
  }
  const rows = data.findings
    .map((finding) => {
      const meta = [
        finding.severity.toUpperCase(),
        finding.confidence != null ? `${Math.round(finding.confidence * 100)}%` : null,
        finding.agreed.length ? `reviewers: ${finding.agreed.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      const checkbox = finding.worthy
        ? `<input type="checkbox" name="fp[]" value="${escapeHtml(finding.fingerprint)}" checked/>`
        : `<input type="checkbox" name="fp[]" value="${escapeHtml(finding.fingerprint)}" disabled/>`;
      const note = finding.worthy
        ? ""
        : `<div class="muted">Not offered: ${escapeHtml(finding.unworthyReason ?? "speculative")}</div>`;
      return `<div class="finding">
        <label>${checkbox} <span class="sev sev-${escapeHtml(finding.severity)}">${escapeHtml(meta)}</span> ${escapeHtml(finding.summary)}</label>
        ${note}
      </div>`;
    })
    .join("");
  return `<h2>Create GitHub issues</h2>
    <p class="muted">Select concrete, validated findings to publish. Speculative observations (below the confidence and consensus bar) cannot be turned into issues.</p>
    <form class="trigger" method="post" action="/scan/issues/preview">
      ${csrfInput(csrfToken)}
      <input type="hidden" name="job_id" value="${data.jobId}"/>
      ${rows}
      <button type="submit">Preview issues for selected findings</button>
    </form>`;
}

export interface ScanIssuePreviewItem {
  fingerprint: string;
  severity: string;
  title: string;
  /** The exact Markdown body that will be published (marker included, secrets redacted). */
  body: string;
  agreed: string[];
  /** Present when publication will skip this finding, with the reason and existing issue link if known. */
  skip?: { reason: string; url?: string };
  /** Set when the remote dedup check could not run; the skip state is then unverified. */
  dedupCheckFailed?: boolean;
  /** Likely human-authored open issues about the same problem, for review only. */
  duplicates: Array<{ title: string; url: string }>;
}

export interface ScanIssuePreviewData {
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken: string;
  job: { id: number; repoFullName: string; headSha: string };
  items: ScanIssuePreviewItem[];
  rejected: string[];
}

export function renderScanIssuePreviewPage(data: ScanIssuePreviewData): string {
  const creatable = data.items.filter((item) => !item.skip);
  const cards = data.items
    .map((item) => {
      const skip = item.skip
        ? `<p class="muted" role="status">Will be skipped: ${escapeHtml(item.skip.reason)}${
            item.skip.url ? ` (<a href="${escapeHtml(item.skip.url)}">#${escapeHtml(String(item.skip.url.split("/").pop() ?? ""))}</a>)` : ""
          }</p>`
        : "";
      const dedupCheck = item.dedupCheckFailed && !item.skip
        ? `<p class="warn" role="alert">Remote dedup check failed for this finding — it may already be tracked; publication may duplicate or fail.</p>`
        : "";
      const duplicates = item.duplicates.length
        ? `<p class="muted">Possibly related open issues (review before publishing; Maomao will not modify them):</p><ul>${item.duplicates
            .map((d) => `<li><a href="${escapeHtml(d.url)}">${escapeHtml(d.title)}</a></li>`)
            .join("")}</ul>`
        : "";
      return `<article class="finding">
        <div class="finding-head"><span class="sev sev-${escapeHtml(item.severity)}">${escapeHtml(item.severity.toUpperCase())}</span>${
          item.agreed.length ? `<span class="muted">reviewers: ${escapeHtml(item.agreed.join(", "))}</span>` : ""
        }</div>
        <h3>${escapeHtml(item.title)}</h3>
        <pre class="diff-panel" aria-label="Proposed issue body">${escapeHtml(item.body)}</pre>
        ${skip}
        ${dedupCheck}
        ${duplicates}
      </article>`;
    })
    .join("");
  const rejected = data.rejected.length
    ? `<p class="warn" role="alert">${data.rejected.length} selected finding(s) could not be published: ${escapeHtml(data.rejected.join("; "))}</p>`
    : "";
  const confirmForm =
    creatable.length === 0
      ? `<p class="muted">Nothing left to publish — every selected finding is already tracked. Retrying is safe.</p>`
      : `<form class="trigger" method="post" action="/scan/issues">
          ${csrfInput(data.csrfToken)}
          <input type="hidden" name="job_id" value="${data.job.id}"/>
          ${creatable.map((item) => `<input type="hidden" name="fp[]" value="${escapeHtml(item.fingerprint)}"/>`).join("")}
          <button type="submit" aria-label="Create GitHub issues for selected findings">Create ${creatable.length} issue${creatable.length === 1 ? "" : "s"}</button>
          <a href="/jobs/${data.job.id}">Cancel</a>
        </form>`;
  const body = `
    <p class="crumb"><a href="/jobs/${data.job.id}">Job ${data.job.id}</a> / preview issues</p>
    <h1>Preview GitHub issues</h1>
    <p class="lede">Target: <code>${escapeHtml(data.job.repoFullName)}</code> at <code class="sha">${escapeHtml(shortSha(data.job.headSha, 12))}</code>. Publication uses the GitHub App installation identity (never the operator's OAuth token) and requires the App permission <strong>Issues: write</strong>. Selected: ${data.items.length} finding(s), ${creatable.length} to be created.</p>
    ${rejected}
    ${cards}
    ${confirmForm}`;
  return layout("Preview GitHub issues", body, {
    showLogout: Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "operations",
  });
}

export interface BriefPageData {
  canBrief: boolean;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken?: string;
  recentBriefs: Array<{ id: number; repoFullName: string; headSha: string }>;
  /** Resolved model shown as the run's limits; empty string means the server default. */
  model: string;
  timeoutMs: number;
  /** Catalog for the optional model-override picker. */
  modelCatalog: ModelPickerEntry[];
  error?: string;
}

/** Why a confirming brief POST was rejected; fresh values re-render alongside. */
export type BriefConfirmNotice =
  | { kind: "sha"; fromSha: string }
  | { kind: "ref"; fromRef: string }
  | { kind: "incomplete" };

export interface BriefConfirmData {
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken: string;
  repo: string;
  ref: string;
  sha: string;
  model: string;
  /** Operator's model override carried between the two confirm steps; empty = default. */
  modelOverride?: string;
  timeoutMs: number;
  notice?: BriefConfirmNotice;
}

function briefConfirmNoticeText(notice: BriefConfirmNotice): string {
  switch (notice.kind) {
    case "sha":
      return `The commit changed since you confirmed: ${notice.fromSha} no longer resolves. Review the resolved SHA and confirm again.`;
    case "ref":
      return `The ref is different from the one you confirmed (${notice.fromRef}). Review and confirm again.`;
    case "incomplete":
      return "Confirmation incomplete — the commit shown here is the one that will be briefed. Confirm again.";
  }
}

export function renderBriefConfirmPage(data: BriefConfirmData): string {
  const notice = data.notice
    ? `<p class="warn" role="alert">${escapeHtml(briefConfirmNoticeText(data.notice))}</p>`
    : "";
  const lede = data.notice
    ? ""
    : `<p class="lede">What this SHA holds. The brief reads this exact commit, read-only. Nothing is created on GitHub.</p>`;
  const body = `
    <h1>Confirm repo brief</h1>
    ${notice}
    ${lede}
    <dl class="meta-grid">
      <div>
        <dt>Repository</dt>
        <dd><code>${escapeHtml(data.repo)}</code></dd>
      </div>
      <div>
        <dt>Ref</dt>
        <dd><code>${escapeHtml(data.ref)}</code></dd>
      </div>
      <div class="sha-block">
        <dt>Commit SHA</dt>
        <dd><code class="sha">${escapeHtml(data.sha)}</code></dd>
      </div>
      <div>
        <dt>Model</dt>
        <dd><code class="metric">${escapeHtml(data.modelOverride || data.model || "(server default)")}</code></dd>
      </div>
      <div>
        <dt>Limits</dt>
        <dd class="metric">run timeout ${escapeHtml(formatDuration(data.timeoutMs))} · read-only tools only</dd>
      </div>
    </dl>
    <form class="trigger" method="post" action="/brief">
      ${csrfInput(data.csrfToken)}
      <input type="hidden" name="repo" value="${escapeHtml(data.repo)}"/>
      <input type="hidden" name="ref" value="${escapeHtml(data.ref)}"/>
      <input type="hidden" name="sha" value="${escapeHtml(data.sha)}"/>
      <input type="hidden" name="model" value="${escapeHtml(data.modelOverride ?? "")}"/>
      <button type="submit" aria-label="Run repo brief">Repo brief</button>
      <a href="/brief">Cancel</a>
    </form>`;
  return layout("Confirm repo brief", body, {
    showLogout: Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "operations",
  });
}

export function renderBriefPage(data: BriefPageData): string {
  const csrf = csrfInput(data.csrfToken);
  const recentBriefs = data.recentBriefs.length
    ? `<ul class="queue">${data.recentBriefs
        .map(
          (brief) =>
            `<li><article class="specimen"><p class="specimen-title"><a href="/jobs/${brief.id}/brief">Job ${brief.id} · ${escapeHtml(brief.repoFullName)}</a></p><div class="meta-row"><span class="pair">SHA <strong><code class="sha">${escapeHtml(shortSha(brief.headSha, 12))}</code></strong></span></div></article></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No repo briefs yet.</p>`;
  const body = `
    <h1>Repo brief</h1>
    <p class="lede">What this SHA holds. Pick a repository and a commit — Maomao reads the tree at that exact SHA and hands back a table of contents you can open file by file, read-only.</p>
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${data.canBrief ? `
    <form class="trigger" method="post" action="/brief">
      ${csrf}
      <label for="brief-repo-input">Repository (owner/repo — must be an allowlisted installation)

        <span class="typeahead-wrap">
          <input id="brief-repo-input" name="repo" placeholder="owner/repo — start typing to search" required autocomplete="off"
            role="combobox" aria-expanded="false" aria-controls="repo-listbox" aria-autocomplete="list"
            data-repo-typeahead/>
          <ul id="repo-listbox" role="listbox" aria-label="Allowlisted repositories" class="typeahead-listbox" hidden></ul>
        </span>
      </label>
      <label for="brief-ref-input">Commit (SHA, branch, or tag — leave empty for the default branch head)
        <input id="brief-ref-input" name="ref" placeholder="e.g. 5f3aa1c, main, v1.2.0" autocomplete="off"/>
      </label>
      <label>Model (optional — overrides the default for this run only)
        ${modelPicker({ name: "model", value: "", models: data.modelCatalog, emptyLabel: "— default —" })}
      </label>
      <button type="submit" aria-label="Run repo brief">Repo brief</button>
    </form>
    <p class="muted">Default model: ${escapeHtml(data.model || "(server default)")} · timeout ${escapeHtml(formatDuration(data.timeoutMs))}. An override brief is never read from or written to the shared brief cache.</p>
    <h2>Recent repo briefs</h2>
    ${recentBriefs}
    <script src="${TYPEAHEAD_URL}" defer></script>
    <script src="${MODEL_PICKER_URL}" defer></script>`
    : `<p class="muted">Repo briefs require an operator GitHub OAuth identity.</p>`}`;
  return layout("Repo brief", body, {
    showLogout: data.canBrief || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "operations",
  });
}

export interface PausePageData {
  canOperate: boolean;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken?: string;
  pauses: Array<{ id: number; repoFullName: string; expiresAt: string; actor: string }>;
  /** Active instance-wide pause, when the operator switch is on. */
  globalPause?: { actor: string; since: string };
  error?: string;
  notice?: string;
}

/** Duration choices for a timed review pause — a fixed menu keeps the bound explicit. */
export const PAUSE_DURATIONS: { hours: number; label: string }[] = [
  { hours: 2, label: "2 hours" },
  { hours: 8, label: "8 hours" },
  { hours: 24, label: "24 hours" },
  { hours: 72, label: "72 hours" },
];

export function renderPausePage(data: PausePageData): string {
  const csrf = csrfInput(data.csrfToken);
  const pauseRows = data.pauses.length
    ? `<ul class="queue">${data.pauses
        .map(
          (pause) => `
          <li><article class="specimen">
            <p class="specimen-title">${escapeHtml(pause.repoFullName)}</p>
            <div class="meta-row">
              <span class="pair">expires <strong>${escapeHtml(pause.expiresAt)}</strong></span>
              <span class="pair">by <strong>${escapeHtml(pause.actor)}</strong></span>
            </div>
            <form class="trigger" method="post" action="/pause/${pause.id}/end">
              ${csrf}
              <button type="submit" aria-label="End pause for ${escapeHtml(pause.repoFullName)}">End now</button>
            </form>
          </article></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No repositories are paused.</p>`;
  const globalCard = data.globalPause
    ? `<section class="global-pause is-paused">
        <h2>All reviews paused</h2>
        <p>Maomao is not enqueuing or running any reviews — set by <strong>${escapeHtml(data.globalPause.actor)}</strong> at ${escapeHtml(data.globalPause.since)}. Scans, briefs, and chat still work.</p>
        ${data.canOperate ? `<form class="trigger" method="post" action="/pause/global/end">${csrf}<button type="submit" aria-label="Resume reviews">Resume reviews</button></form>` : ""}
      </section>`
    : data.canOperate
      ? `<section class="global-pause">
          <h2>Pause all reviews</h2>
          <p class="muted">Stop every review enqueue and run — webhooks, the manual form, and stack triggers — until resumed. Cancels queued and in-flight reviews. Scans, briefs, and chat keep working.</p>
          <form class="trigger" method="post" action="/pause/global">${csrf}<button type="submit" aria-label="Pause all reviews">Pause all reviews</button></form>
        </section>`
      : "";
  const body = `
    <h1>Review pause</h1>
    <p class="lede">Pause automatic pull-request reviews for one repository while a stack is being built. Expiring a pause resumes normal handling of future webhooks — it does not backfill intermediate states. A repository pause still allows manual reviews, scans, briefs, and explicit stack triggers; the global switch above stops every kind of review.</p>
    ${globalCard}
    ${data.error ? `<p class="error" role="alert">${escapeHtml(data.error)}</p>` : ""}
    ${data.notice ? `<p class="notice if-banner if-banner--success" role="status">${escapeHtml(data.notice)}</p>` : ""}
    ${data.canOperate ? `
    <form class="trigger" method="post" action="/pause">
      ${csrf}
      <label for="pause-repo-input">Repository (owner/repo — must be an allowlisted installation)
        <span class="typeahead-wrap">
          <input id="pause-repo-input" name="repo" placeholder="owner/repo — start typing to search" required autocomplete="off"
            role="combobox" aria-expanded="false" aria-controls="repo-listbox" aria-autocomplete="list"
            data-repo-typeahead/>
          <ul id="repo-listbox" role="listbox" aria-label="Allowlisted repositories" class="typeahead-listbox" hidden></ul>
        </span>
      </label>
      <label for="pause-duration">Pause duration
        <select id="pause-duration" name="duration_hours">
          ${PAUSE_DURATIONS.map((d) => `<option value="${d.hours}"${d.hours === 24 ? " selected" : ""}>${d.label}</option>`).join("")}
        </select>
      </label>
      <button type="submit" aria-label="Pause automatic reviews">Pause reviews</button>
    </form>
    <p class="muted">Pausing now cancels queued and in-flight automatic reviews for the repository; starting a new pause for a paused repository extends it. Stack declarations and the stack trigger are posted as PR comments, not here.</p>
    <h2>Active pauses</h2>
    ${pauseRows}
    <script src="${TYPEAHEAD_URL}" defer></script>`
    : `<p class="muted">Managing review pauses requires an operator GitHub OAuth identity.</p>`}`;
  return layout("Review pause", body, {
    showLogout: data.canOperate || Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "queue",
  });
}

export interface BriefTabData {
  job: JobRow;
  payload?: BriefPayload;
  /** Zero-based index into payload.sections; undefined renders the TOC. */
  sectionIndex?: number;
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken?: string;
}

/** The in-job "Repo brief" tab: TOC by default, one section's fragment with ?section=N. */
export function renderBriefTabPage(data: BriefTabData): string {
  const { job, payload } = data;
  const sha = escapeHtml(shortSha(job.head_sha, 12));
  const crumb = `<p class="crumb"><a href="/jobs/${job.id}">Job ${job.id}</a> / repo brief</p>`;
  let content: string;
  if (!payload) {
    content = `<p class="muted">No repo brief stored for this job.</p>`;
  } else if (data.sectionIndex !== undefined && payload.sections[data.sectionIndex]) {
    const section = payload.sections[data.sectionIndex]!;
    const range =
      section.startLine != null
        ? `:${section.startLine}${section.endLine != null && section.endLine !== section.startLine ? `-${section.endLine}` : ""}`
        : "";
    const fragment =
      section.fragment != null
        ? `<pre class="diff-panel" aria-label="File fragment">${escapeHtml(section.fragment)}</pre>`
        : `<p class="muted">No fragment attached${section.fragmentNote ? ` (${escapeHtml(section.fragmentNote)})` : ""}.</p>`;
    content = `
      <p><a href="/jobs/${job.id}/brief">← Table of contents</a></p>
      <h2>${escapeHtml(section.title)}</h2>
      <p><code>${escapeHtml(section.path)}${escapeHtml(range)}</code></p>
      <p class="muted">${escapeHtml(section.summary)}</p>
      ${fragment}`;
  } else {
    content = `
      ${payload.summary ? `<p class="lede">${escapeHtml(payload.summary)}</p>` : ""}
      <p class="muted">${payload.sections.length} section(s) captured at run time — open a file to read its fragment.</p>
      ${renderBriefToc(job.id, payload)}`;
  }
  const body = `
    ${crumb}
    <h1>Repo brief · ${escapeHtml(job.repo_full_name)} @ ${sha}</h1>
    ${content}`;
  return layout(`Repo brief · ${job.repo_full_name}`, body, {
    showLogout: Boolean(data.csrfToken),
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
    nav: "operations",
  });
}

export interface CancelConfirmData {
  identity?: UiIdentity;
  branding?: PageOptions["branding"];
  csrfToken?: string;
  showLogout?: boolean;
  job: { id: number; repoFullName: string; prNumber: number; prTitle: string; headSha: string; jobType: string };
}

/**
 * Confirmation gate for stopping live work: the POST is bound to this job id
 * and re-validated against the live states server-side, so a job that reached
 * a terminal state in the meantime is refused rather than cancelled.
 */
export function renderCancelConfirmPage(data: CancelConfirmData): string {
  const isScan = data.job.jobType === "health_scan";
  const heading = isScan ? "Cancel this scan?" : "Cancel this review?";
  const subject = isScan
    ? `the health scan of ${escapeHtml(data.job.repoFullName)}`
    : `${escapeHtml(data.job.repoFullName)}#${data.job.prNumber}${data.job.prTitle ? ` — ${escapeHtml(data.job.prTitle)}` : ""}`;
  const body = `
    <p class="crumb"><a href="/jobs/${data.job.id}">Job ${data.job.id}</a> / cancel</p>
    <h1>${heading}</h1>
    <p class="lede">You are about to stop the running review of ${subject} at <code class="sha">${escapeHtml(shortSha(data.job.headSha, 12))}</code>.</p>
    <p class="warn" role="alert">This review will not be completed, and its work cannot be resumed. This cannot be undone — queue the review again if you change your mind.</p>
    <form class="trigger" method="post" action="/jobs/${data.job.id}/cancel">
      ${csrfInput(data.csrfToken)}
      <button type="submit" aria-label="Confirm cancelling this review">Cancel review</button>
      <a href="/jobs/${data.job.id}">Keep it running</a>
    </form>`;
  return layout(heading, body, {
    showLogout: data.showLogout ?? false,
    csrfToken: data.csrfToken,
    identity: data.identity,
    branding: data.branding,
    surface: "operator",
  });
}
