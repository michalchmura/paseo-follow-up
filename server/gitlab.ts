import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type { Pr, Snapshot } from "../shared/model";
import { cadence, dueForRead, SAFETY_READ_MS } from "../shared/poll";
import { cacheAge } from "../shared/cache-age";
import { gitlabMrApi, gitlabParts, gitlabProjectApi, repoUrl } from "../shared/forge";
import { GITLAB_USER } from "../shared/reviewers";
import { GITLAB_NO_PIPELINE } from "../shared/pr-actions";
import { GithubWriteError, ReviewRequestError, type Observation } from "./github";

/**
 * GitLab merge requests, read through `glab api` (invariant 315, `gitlab-reads-load-on-demand`). Loaded only by a
 * dynamic import from `Github.observe` when a tracked PR is a GitLab one, so a GitHub-only host never loads it. Each MR
 * maps onto the same Snapshot GitHub's reader fills, so every surface, repair and wait reads it unchanged:
 * state, head (sha), base (target_branch), draft, conflicts, approvals (reviewDecision), unresolved resolvable
 * discussions (threads), the head pipeline's jobs (failedChecks; an allow_failure job is optional, otherFailedChecks),
 * detailed_merge_status (mergeStateStatus) and `prWorkflow: "gitlab"`. Auth is glab's own, per host (`glab auth login`,
 * or GITLAB_TOKEN with GITLAB_HOST); `FOLLOW_UP_GLAB_BIN` names another glab (the tests' fake).
 *
 * Cost: the backoff is GitHub's (shared/poll.ts `dueForRead`). A due MR is read alone first (one call); when nothing
 * the full read decides on moved (`mrPrint`: updated_at, sha, state, target, draft, conflicts, merge status, the head
 * pipeline's id and status) its last snapshot stands, up to SAFETY_READ_MS. While its pipeline runs, the jobs are read
 * again (one more call); anything else that moved reads approvals, discussions and jobs too.
 *
 * Writes (the developer's Merge, When ready, a stacked MR's retarget, Add reviewers; never on its own, invariant 6) run
 * `glab mr merge` / `glab mr update` with `--repo <project URL>` (`glabRun`), and `glab api` for what glab has no flag
 * for (turning auto-merge off). Merge is pinned to the reviewed head (`--sha`).
 */
export type GlabApi = (host: string, path: string) => Promise<unknown>;
type Node = Record<string, any>;

export class GlabError extends Error {
  constructor(message: string, readonly status: number | null, readonly missing = false) { super(message); }
}
const TIMEOUT_MS = 25_000;
/**
 * The arguments and environment for `glab api` against `host` (checked against glab 1.132.0): `--hostname` names a host
 * explicitly, but glab refuses one with a port, so a `host:port` goes in `GITLAB_HOST` instead. glab's own update check
 * (a request to gitlab.com) is off, so is its usage telemetry (otherwise a POST to the host's /usage_data/track_event on
 * every call, outside the project), and the worker's directory is never glab's git context.
 */
export function glabArgs(host: string, path: string, env: NodeJS.ProcessEnv): { args: string[]; env: NodeJS.ProcessEnv } {
  const ported = host.includes(":");
  return {
    args: ["api", ...(ported ? [] : ["--hostname", host]), path],
    env: { ...env, ...(ported ? { GITLAB_HOST: host } : {}), GLAB_CHECK_UPDATE: "false", GLAB_SEND_TELEMETRY: "false", NO_COLOR: "1", NO_PROMPT: "1" },
  };
}
/** The HTTP status in glab's error line, `glab: 404 Project Not Found (HTTP 404)`. */
export const glabStatus = (stderr: string): number | null => { const m = /\(HTTP (\d{3})\)/.exec(stderr) ?? /\b([45]\d\d)\b/.exec(stderr); return m ? Number(m[1]) : null; };
/** `glab api`, parsed as JSON. An argument array, never a shell. Paging is ours: glab's `--paginate` prints one array per page back to back. */
export function glabApi(env: NodeJS.ProcessEnv = process.env): GlabApi {
  const bin = env.FOLLOW_UP_GLAB_BIN || "glab";
  return (host, path) => new Promise((resolve, reject) => {
    const run = glabArgs(host, path, env);
    execFile(bin, run.args, { env: run.env, cwd: tmpdir(), timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const text = String(stderr ?? "");
        reject(new GlabError(text.trim().split("\n")[0] || error.message, glabStatus(text), code === "ENOENT"));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new GlabError("glab returned something that isn't JSON", null)); }
    });
  });
}

/**
 * Any other glab command (`mr merge`, `mr update`, a POST through `glab api`) against `host`, its stdout: the same
 * environment as glabArgs (no update check, `GITLAB_HOST` for a host with a port, run outside any git checkout). An
 * argument array, never a shell.
 */
export type GlabRun = (args: string[], host: string) => Promise<string>;
export function glabRun(env: NodeJS.ProcessEnv = process.env): GlabRun {
  const bin = env.FOLLOW_UP_GLAB_BIN || "glab";
  return (args, host) => new Promise((resolve, reject) => {
    const { env: runEnv } = glabArgs(host, "", env);
    execFile(bin, args, { env: runEnv, cwd: tmpdir(), timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) { reject(Object.assign(error, { stderr: String(stderr ?? "") })); return; }
      resolve(String(stdout));
    });
  });
}
type Method = "squash" | "merge" | "rebase";
/** The merge strategy flag: none for "merge" or no saved method, so the project's own squash setting applies. */
const strategy = (method: Method | null | undefined) => method === "squash" ? ["--squash"] : method === "rebase" ? ["--rebase"] : [];
/** `glab mr merge` for one MR, pinned to the reviewed head: at once (`--auto-merge=false`) or when its pipeline succeeds. */
export function glabMergeArgs(repo: string, iid: number, o: { method?: Method | null; head: string; auto: boolean }): string[] {
  return ["mr", "merge", String(iid), "--repo", repoUrl(repo), "--yes", o.auto ? "--auto-merge" : "--auto-merge=false", ...strategy(o.method), "--sha", o.head];
}
/** `glab mr update` to point a stacked MR at a new target branch. */
export const glabRetargetArgs = (repo: string, iid: number, base: string) => ["mr", "update", String(iid), "--repo", repoUrl(repo), "--yes", "--target-branch", base];
/** `glab mr update` adding reviewers (`+login` adds, never replaces who is already asked). */
export const glabReviewerArgs = (repo: string, iid: number, logins: string[]) => ["mr", "update", String(iid), "--repo", repoUrl(repo), "--yes", ...logins.flatMap(l => ["--reviewer", `+${l}`])];
/** A failed glab write: GitLab's own refusal (certain), or a timeout or lost connection (uncertain: check before retrying). */
function writeError(error: unknown, fallback: string): GithubWriteError {
  const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
  const timedOut = (error as { killed?: boolean }).killed || /timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|connection/i.test(stderr);
  const line = stderr.split("\n").map(l => l.trim()).find(l => l && !/^ERROR$/i.test(l))?.replace(/^(?:glab:|ERROR|X|!)\s*:?\s*/i, "").slice(0, 300);
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return new GithubWriteError("glab isn't installed on this machine, so Follow-up can't act on GitLab merge requests.", false);
  if (!timedOut && line) return new GithubWriteError(`GitLab refused it: ${line}`, false);
  return new GithubWriteError(fallback, true);
}

/** Jobs that still run (or wait to): their pipeline isn't done. */
const RUNNING_JOB = new Set(["created", "pending", "running", "preparing", "waiting_for_resource", "waiting_for_callback", "scheduled", "canceling"]);
/** Jobs that never ran and won't on their own: they count as nothing reported, like a skipped GitHub check. */
const NOT_RUN = new Set(["skipped", "manual"]);
const FAILED_JOB = new Set(["failed", "canceled"]);
const RUNNING_PIPELINE = new Set(["created", "pending", "running", "preparing", "waiting_for_resource", "scheduled", "canceling"]);
/** GitLab's detailed_merge_status in GitHub's mergeStateStatus words (shared/poll.ts and the merge blockers read those). */
const MERGE_STATE: Record<string, string> = {
  mergeable: "CLEAN", conflict: "DIRTY", broken_status: "DIRTY", need_rebase: "BEHIND", draft_status: "DRAFT",
  checking: "UNKNOWN", unchecked: "UNKNOWN", preparing: "UNKNOWN", approvals_syncing: "UNKNOWN",
};
const MERGE_STATUS: Record<string, string> = { can_be_merged: "CLEAN", cannot_be_merged: "DIRTY", cannot_be_merged_recheck: "UNKNOWN", checking: "UNKNOWN", unchecked: "UNKNOWN", cannot_be_merged_rechecking: "UNKNOWN" };
export function mergeState(mr: Node): string {
  const detailed = typeof mr.detailed_merge_status === "string" ? mr.detailed_merge_status : null;
  if (detailed) return MERGE_STATE[detailed] ?? "BLOCKED";
  return MERGE_STATUS[mr.merge_status] ?? "UNKNOWN";
}
const STATE: Record<string, Snapshot["state"]> = { opened: "OPEN", locked: "OPEN", merged: "MERGED", closed: "CLOSED" };
/** Approvals in GitHub's reviewDecision words: approved, review required, changes requested, or nothing asked. */
export function reviewDecision(mr: Node, approvals: Node | null): string {
  if (mr.detailed_merge_status === "requested_changes") return "CHANGES_REQUESTED";
  if (!approvals) return "";
  if (approvals.approved === true && (approvals.approved_by ?? []).length > 0) return "APPROVED";
  if (Number(approvals.approvals_left) > 0) return "REVIEW_REQUIRED";
  return "";
}
/** Unresolved resolvable discussions, as threads (id, when their last note changed). */
export function threadsOf(discussions: Node[], observedAt: string): Snapshot["threads"] {
  return discussions.flatMap(d => {
    const notes: Node[] = Array.isArray(d.notes) ? d.notes : [];
    const resolvable = notes.filter(n => n.resolvable);
    if (!resolvable.length || resolvable.every(n => n.resolved)) return [];
    const at = notes.map(n => n.updated_at ?? n.created_at).filter((t): t is string => typeof t === "string").sort().at(-1);
    return [{ id: String(d.id), updatedAt: at ?? observedAt }];
  });
}
/** The head pipeline's jobs as checks. Results for a pipeline on another commit count as nothing reported on the head yet. */
export function checksOf(mr: Node, jobs: Node[]): Pick<Snapshot, "failedChecks" | "otherFailedChecks" | "checksPending" | "checksRunning" | "checksSeen"> & { checksHead?: string } {
  const pipeline = mr.head_pipeline;
  if (!pipeline) return { failedChecks: [], otherFailedChecks: [], checksPending: false, checksRunning: false, checksSeen: 0 };
  const checksHead: string | undefined = typeof pipeline.sha === "string" ? pipeline.sha : undefined;
  if (checksHead && checksHead !== mr.sha) return { failedChecks: [], otherFailedChecks: [], checksPending: true, checksRunning: true, checksSeen: 0, checksHead };
  const failedChecks: string[] = []; const otherFailedChecks: string[] = [];
  let checksPending = false, checksRunning = false, checksSeen = 0;
  for (const job of jobs) {
    const name = String(job.name ?? job.id);
    if (NOT_RUN.has(job.status)) continue;
    checksSeen++;
    if (RUNNING_JOB.has(job.status)) { checksRunning = true; if (!job.allow_failure) checksPending = true; continue; }
    if (FAILED_JOB.has(job.status)) (job.allow_failure ? otherFailedChecks : failedChecks).push(name);
  }
  // A pipeline that started but has no job listed yet is running, like a push before CI has created its runs.
  if (!jobs.length && RUNNING_PIPELINE.has(pipeline.status)) { checksRunning = true; checksPending = true; }
  return { failedChecks: [...new Set(failedChecks)], otherFailedChecks: [...new Set(otherFailedChecks)], checksPending, checksRunning, checksSeen, ...(checksHead ? { checksHead } : {}) };
}
/** Who is asked to review and who approved, in the Snapshot's reviewers shape (GitLab has no team reviewers). */
export function reviewersOf(mr: Node, approvals: Node | null): Snapshot["reviewers"] {
  const name = (u: Node) => typeof u?.username === "string" ? u.username : null;
  const reviewed = (approvals?.approved_by ?? []).map((a: Node) => name(a?.user)).filter((u: string | null): u is string => !!u);
  const asked = (Array.isArray(mr.reviewers) ? mr.reviewers : []).map(name).filter((u: string | null): u is string => !!u);
  return { author: name(mr.author), requested: asked.filter((u: string) => !reviewed.some((r: string) => r.toLowerCase() === u.toLowerCase())), teams: [], reviewed, complete: Array.isArray(mr.reviewers) && !!approvals };
}
/** One merge request as a Snapshot. `complete`: every list came back whole, and GitLab knew whether it can merge. */
export function parseMr(mr: Node, parts: { trunk: string; approvals: Node | null; threads: Snapshot["threads"]; jobs: Node[]; whole: boolean; observedAt: string }): Snapshot {
  const state = STATE[mr.state] ?? "OPEN";
  const mergeStateStatus = mergeState(mr);
  const open = state === "OPEN";
  return {
    title: String(mr.title ?? ""), url: String(mr.web_url ?? ""), state, head: String(mr.sha ?? ""), base: String(mr.target_branch ?? ""), headBranch: String(mr.source_branch ?? ""),
    trunk: parts.trunk, draft: !!(mr.draft ?? mr.work_in_progress), conflict: mr.has_conflicts === true || mergeStateStatus === "DIRTY",
    graphiteMergeStatus: null, reviewDecision: reviewDecision(mr, parts.approvals), changesRequested: null,
    mergeWhenReady: open ? (mr.merge_when_pipeline_succeeds || mr.auto_merge_enabled ? "on" : "off") : "unknown",
    threads: parts.threads, ...checksOf(mr, parts.jobs), reviewers: reviewersOf(mr, parts.approvals),
    mergeCommit: mr.merge_commit_sha ?? mr.squash_commit_sha ?? null, mergedAt: mr.merged_at ?? null, closedAt: mr.closed_at ?? mr.merged_at ?? null,
    complete: parts.whole && (!open || mergeStateStatus !== "UNKNOWN"), observedAt: parts.observedAt,
    prWorkflow: "gitlab", mergeStateStatus,
  };
}
/** What a lone MR read says about everything the full read decides on: unchanged means the last snapshot stands. */
export function mrPrint(mr: Node): string {
  const p = mr.head_pipeline;
  return JSON.stringify([mr.updated_at ?? null, mr.state, mr.sha, mr.target_branch, !!(mr.draft ?? mr.work_in_progress), mr.has_conflicts ?? null, mr.detailed_merge_status ?? mr.merge_status ?? null, !!(mr.merge_when_pipeline_succeeds || mr.auto_merge_enabled), p?.id ?? null, p?.status ?? null, p?.sha ?? null]);
}
const pipelineRunning = (mr: Node) => !!mr.head_pipeline && RUNNING_PIPELINE.has(mr.head_pipeline.status);

const PAGE = 100;
const MAX_PAGES = 10;
/** MRs read at once; each runs up to four glab calls. */
const PARALLEL = 4;
/** How long a project's default branch is trusted. */
export const TRUNK_TTL_MS = 60 * 60_000;
const UNAVAILABLE = "GitLab status unavailable; check glab authentication and project access";
const MISSING = "GitLab status unavailable: glab isn't installed on this machine";
const GONE = "Merge request unavailable; check access and its number";
const finalMerged = (p: Pr) => (p.snapshot?.state === "MERGED" || p.snapshot?.state === "CLOSED") && !!p.snapshot.complete;

export class Gitlab {
  private last = new Map<string, Observation>();
  private readAt = new Map<string, number>();
  private changedAt = new Map<string, number>();
  private seenAt = new Map<string, number>();
  private prints = new Map<string, string>();
  /** The last full read of each MR: its print, when, and the parts a lone MR read can't see. */
  private full = new Map<string, { print: string; at: number; approvals: Node | null; threads: Snapshot["threads"]; whole: boolean }>();
  private trunks = new Map<string, { until: number; branch: Promise<string> }>();
  /** glab calls made, for tests and the poll-cost harness. `reused`: MRs whose lone read settled them. */
  readonly stats = { calls: 0, skipped: 0, reused: 0 };
  constructor(private api: GlabApi = glabApi(), private now = Date.now, private run: GlabRun = glabRun()) {}

  private async write(repo: string, args: string[], uncertain: string): Promise<void> {
    try { await this.run(args, gitlabParts(repo).host); } catch (error) { throw writeError(error, uncertain); }
  }
  /** Merge one MR now, at the head the developer saw. */
  merge(pr: Pick<Pr, "repo" | "number">, o: { method?: Method | null; head: string }): Promise<void> {
    return this.write(pr.repo, glabMergeArgs(pr.repo, pr.number, { ...o, auto: false }), "GitLab did not confirm the merge. Check state before trying again.");
  }
  /** When ready: GitLab's auto-merge (merge when the pipeline succeeds) on, pinned to the head, or off. */
  async autoMerge(pr: Pick<Pr, "repo" | "number">, o: { enable: true; method?: Method | null; head: string } | { enable: false }): Promise<void> {
    const fallback = "GitLab did not confirm the auto-merge change. Check state before trying again.";
    if (o.enable) {
      // glab 1.132.0 asks for auto-merge only while the MR's pipeline runs; otherwise it merges at once. Read it fresh first.
      const mr = await this.call(pr.repo, gitlabMrApi(pr.repo, pr.number)).catch(() => null) as Node | null;
      if (!mr) throw new GithubWriteError("Couldn't read the merge request from GitLab, so When ready wasn't turned on. Try again.", false);
      if (!pipelineRunning(mr)) throw new GithubWriteError(GITLAB_NO_PIPELINE, false);
    }
    if (o.enable) return this.write(pr.repo, glabMergeArgs(pr.repo, pr.number, { method: o.method, head: o.head, auto: true }), fallback);
    // glab has no flag to cancel it: the REST call GitLab's own button makes.
    const call = glabArgs(gitlabParts(pr.repo).host, gitlabMrApi(pr.repo, pr.number, "/cancel_merge_when_pipeline_succeeds"), {});
    return this.write(pr.repo, ["api", "--method", "POST", ...call.args.slice(1)], fallback);
  }
  /** Point a stacked MR at a new target branch after its parent merged, when GitLab didn't already. */
  retarget(pr: Pick<Pr, "repo" | "number">, base: string): Promise<void> {
    return this.write(pr.repo, glabRetargetArgs(pr.repo, pr.number, base), "GitLab did not confirm the new target branch. Check state before trying again.");
  }
  /** Add reviewers by GitLab username. */
  async requestReviewers(pr: Pick<Pr, "repo" | "number">, logins: string[]): Promise<void> {
    if (!logins.length || logins.some(l => !GITLAB_USER.test(l))) throw new ReviewRequestError("GitLab asks people by username; it has no team reviewers. Pick GitLab usernames.", false);
    try { await this.run(glabReviewerArgs(pr.repo, pr.number, logins), gitlabParts(pr.repo).host); }
    catch (error) {
      const e = writeError(error, "GitLab did not confirm the review request. Check state before retrying.");
      throw new ReviewRequestError(e.uncertain ? e.message : `${e.message.replace(/^GitLab refused it: /, "GitLab refused the review request: ")}`, e.uncertain);
    }
  }

  private call(repo: string, path: string): Promise<unknown> { this.stats.calls++; return this.api(gitlabParts(repo).host, path); }
  private async pages(repo: string, path: string): Promise<{ items: Node[]; whole: boolean }> {
    const items: Node[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const got = await this.call(repo, `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(got)) throw new GlabError("GitLab returned an unexpected list", null);
      items.push(...got);
      if (got.length < PAGE) return { items, whole: true };
    }
    return { items, whole: false };
  }
  private trunk(repo: string): Promise<string> {
    const hit = this.trunks.get(repo);
    if (hit && hit.until > this.now()) return hit.branch;
    const branch = this.call(repo, gitlabProjectApi(repo)).then(p => { const b = (p as Node)?.default_branch; if (typeof b !== "string" || !b) throw new GlabError("Project unavailable", null); return b; });
    this.trunks.set(repo, { until: this.now() + TRUNK_TTL_MS, branch });
    void branch.catch(() => this.trunks.delete(repo));
    return branch;
  }

  /** Whether a PR must be read every tick (shared/poll.ts cadence), from this reader's last observation. */
  hot(p: Pr): boolean {
    const last = this.last.get(p.key);
    return cadence(last?.snapshot, p.error || last?.error, this.changedAt.get(p.key) ?? null, this.now()) !== "idle";
  }

  /** The same contract as `Github.observe`: every PR gets an observation; a failed read never blanks a known one. */
  async observe(prs: Pr[], o: { background?: boolean; fresh?: Set<string>; hot?: Set<string>; watched?: ReadonlyMap<string, number> } = {}): Promise<Map<string, Observation>> {
    const result = new Map<string, Observation>();
    const targets = [...new Map(prs.map(p => [p.key, p])).values()];
    const due: Pr[] = [];
    for (const repo of new Set(targets.map(p => p.repo))) {
      const inRepo = targets.filter(p => p.repo === repo);
      const repoUrgent = inRepo.some(p => o.hot?.has(p.key) || o.fresh?.has(p.key) || this.hot(p));
      for (const p of inRepo) {
        const isDue = finalMerged(p) ? !!o.fresh?.has(p.key)
          : !o.background || !this.last.has(p.key) || !!o.fresh?.has(p.key) || !!o.hot?.has(p.key)
            || dueForRead({ snapshot: this.last.get(p.key)!.snapshot, error: p.error || this.last.get(p.key)!.error, changedAt: this.changedAt.get(p.key) ?? null, readAt: this.readAt.get(p.key) ?? 0, now: this.now(), tier: "normal", repoUrgent, since: this.changedAt.get(p.key) ?? this.seenAt.get(p.key) ?? null, watchedSince: o.watched?.get(p.key) ?? null });
        if (isDue) due.push(p);
        else { this.stats.skipped++; result.set(p.key, finalMerged(p) ? { snapshot: { ...p.snapshot! }, error: null } : this.standIn(p)); }
      }
    }
    for (let i = 0; i < due.length; i += PARALLEL) {
      const read = await Promise.all(due.slice(i, i + PARALLEL).map(async p => [p, await this.read(p, !o.background || !!o.fresh?.has(p.key))] as const));
      for (const [p, value] of read) result.set(p.key, value);
    }
    for (const [key, value] of result) this.remember(key, value);
    return result;
  }

  private async read(p: Pr, fresh: boolean): Promise<Observation> {
    // A read counts from when it was asked, never answered (checks-belong-to-the-current-head).
    const askedAt = new Date(this.now()).toISOString();
    try {
      const mr = await this.call(p.repo, gitlabMrApi(p.repo, p.number)) as Node;
      if (!mr || typeof mr !== "object" || typeof mr.sha !== "string") throw new GlabError("Merge request unavailable", 404);
      this.readAt.set(p.key, this.now());
      const print = mrPrint(mr);
      const before = this.full.get(p.key);
      const last = this.last.get(p.key);
      const settled = !fresh && !!before && before.print === print && cacheAge(this.now(), before.at) < SAFETY_READ_MS && !!last?.snapshot && !last.error;
      if (settled && !pipelineRunning(mr)) { this.stats.reused++; return { snapshot: { ...last!.snapshot!, observedAt: askedAt }, error: null }; }
      const pipelineId = mr.head_pipeline?.sha === mr.sha ? mr.head_pipeline?.id : null;
      const jobsRead = pipelineId ? this.pages(p.repo, gitlabProjectApi(p.repo, `/pipelines/${pipelineId}/jobs`)) : Promise.resolve({ items: [], whole: true });
      if (settled) {
        // Only the pipeline moves: its jobs again, the rest as the last full read saw it.
        const jobs = await jobsRead;
        return { snapshot: parseMr(mr, { trunk: last!.snapshot!.trunk, approvals: before!.approvals, threads: before!.threads, jobs: jobs.items, whole: before!.whole && jobs.whole, observedAt: askedAt }), error: null };
      }
      const [trunk, approvals, discussions, jobs] = await Promise.all([
        this.trunk(p.repo), this.call(p.repo, gitlabMrApi(p.repo, p.number, "/approvals")) as Promise<Node>,
        this.pages(p.repo, gitlabMrApi(p.repo, p.number, "/discussions")), jobsRead,
      ]);
      const threads = threadsOf(discussions.items, askedAt);
      const whole = discussions.whole && jobs.whole;
      this.full.set(p.key, { print, at: this.now(), approvals, threads, whole });
      return { snapshot: parseMr(mr, { trunk, approvals, threads, jobs: jobs.items, whole, observedAt: askedAt }), error: null };
    } catch (error) {
      const e = error as GlabError;
      if (e?.missing) return this.standIn(p, MISSING);
      if (e?.status === 404) return { snapshot: null, error: GONE };
      return this.standIn(p, UNAVAILABLE);
    }
  }

  /** What is known without a read: the last observation, else the stored snapshot, else `why`. */
  private standIn(p: Pr, why?: string): Observation {
    const last = this.last.get(p.key);
    if (last?.snapshot) return { snapshot: { ...last.snapshot }, error: why ?? last.error };
    if (p.snapshot?.complete) return { snapshot: { ...p.snapshot }, error: why ?? null };
    return { snapshot: null, error: why ?? last?.error ?? UNAVAILABLE };
  }
  private remember(key: string, value: Observation): void {
    const { observedAt: _, ...content } = value.snapshot ?? ({} as Partial<Snapshot>);
    const print = JSON.stringify([value.error, value.snapshot ? content : null]);
    const previous = this.prints.get(key);
    if (previous !== print) { if (previous !== undefined) this.changedAt.set(key, this.now()); this.prints.set(key, print); }
    this.last.set(key, value);
    if (!this.seenAt.has(key)) this.seenAt.set(key, this.now());
  }
}
