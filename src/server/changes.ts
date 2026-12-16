// Code changes from either:
// 1. GitHub REST API (optional, when BOTH GITHUB_TOKEN and GITHUB_REPOS env are set), cached for
//    60 s with graceful rate-limit handling (never throws); or
// 2. Local git history (`git log`, read-only) from the codebase registry (src/config/registry.ts)
//    plus Sentry itself, resolved under SENTRY_REPOS_ROOT (default: the folder above this app).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { enabledRegistryEntries } from "@/config/registry";
import type { CodeChange, SystemId } from "@/types/control";
import { badRequest } from "./http";
import { nowMs } from "./time";
import { intParam, isRecord, isSystemId } from "./validate";

const PER_REPO = 60;
const STALE_MS = 300_000;
export const GITHUB_CACHE_MS = 60_000;
const GITHUB_TIMEOUT_MS = 10_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface RepoWatchSpec {
  dir: string;
  system: SystemId | "sentry";
}

export interface GithubRepoSpec {
  owner: string;
  repo: string;
  fullName: string;
  system: SystemId | "sentry";
  branch?: string;
}

function buildRepoList(): RepoWatchSpec[] {
  const seen = new Set<string>();
  const repos: RepoWatchSpec[] = [];
  for (const entry of enabledRegistryEntries()) {
    if (!entry.repoPath || seen.has(entry.repoPath)) continue;
    seen.add(entry.repoPath);
    repos.push({ dir: entry.repoPath, system: entry.id });
  }
  if (!seen.has("sentry")) repos.push({ dir: "sentry", system: "sentry" });
  return repos;
}

export const REPOS: RepoWatchSpec[] = buildRepoList();

const reposRoot = () => process.env.SENTRY_REPOS_ROOT?.trim() || path.resolve(process.cwd(), "..");

interface Cache {
  at: number;
  modeKey: string;
  rateLimitedUntil: number;
  changes: CodeChange[];
  refreshing: Promise<void> | null;
}
const g = globalThis as typeof globalThis & { __sentryChanges?: Cache };
const cache = () => (g.__sentryChanges ??= { at: 0, modeKey: "", rateLimitedUntil: 0, changes: [], refreshing: null });

export function resetChangesCache(): void {
  g.__sentryChanges = undefined;
}

function inferSystemForRepo(fullName: string): SystemId | "sentry" {
  const name = (fullName.split("/")[1] ?? fullName).toLowerCase();
  if (name === "sentry" || name.includes("sentry")) return "sentry";
  if (isSystemId(name)) return name;
  for (const entry of enabledRegistryEntries()) {
    if (!entry.repoPath) continue;
    const parts = entry.repoPath.toLowerCase().split("/");
    if (parts.includes(name) || parts[0] === name) return entry.id;
  }
  if (name.includes("samvadia")) return "samvadia-api";
  if (name.includes("socia") || name.includes("digital")) return "socia-api";
  if (name.includes("reporter")) return "reporter-portal";
  if (name.includes("website-push")) return "website-push";
  if (name.includes("xvideo") || name.includes("x-video")) return "x-videos";
  return "sentry";
}

function parseSystemTarget(raw: string): SystemId | "sentry" | null {
  if (raw === "sentry" || isSystemId(raw)) return raw;
  return null;
}

export function parseGithubRepos(raw: string): GithubRepoSpec[] {
  const specs: GithubRepoSpec[] = [];
  const seen = new Set<string>();
  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;

    let system: SystemId | "sentry" | null = null;
    let repoPart = trimmed;

    // Support "system:owner/repo" or "owner/repo=system"
    const colonIdx = trimmed.indexOf(":");
    const eqIdx = trimmed.indexOf("=");
    if (colonIdx > 0 && trimmed.slice(colonIdx + 1).includes("/")) {
      const maybeSys = parseSystemTarget(trimmed.slice(0, colonIdx).trim());
      if (maybeSys) {
        system = maybeSys;
        repoPart = trimmed.slice(colonIdx + 1).trim();
      }
    } else if (eqIdx > 0) {
      const maybeSys = parseSystemTarget(trimmed.slice(eqIdx + 1).trim());
      if (maybeSys) {
        system = maybeSys;
        repoPart = trimmed.slice(0, eqIdx).trim();
      }
    }

    let branch: string | undefined;
    const atIdx = repoPart.indexOf("@");
    if (atIdx > 0) {
      branch = repoPart.slice(atIdx + 1).trim() || undefined;
      repoPart = repoPart.slice(0, atIdx).trim();
    }

    if (!REPO_SLUG_RE.test(repoPart)) continue;
    const [owner, repo] = repoPart.split("/");
    if (owner === "." || owner === ".." || repo === "." || repo === "..") continue;
    const fullName = `${owner}/${repo}`;
    if (seen.has(fullName)) continue;
    seen.add(fullName);
    specs.push({
      owner,
      repo,
      fullName,
      system: system ?? inferSystemForRepo(fullName),
      ...(branch ? { branch } : {}),
    });
  }
  return specs;
}

export function githubChangesConfig(): { token: string; repos: GithubRepoSpec[] } | null {
  const token = process.env.GITHUB_TOKEN?.trim();
  const rawRepos = process.env.GITHUB_REPOS?.trim();
  if (!token || !rawRepos) return null;
  const repos = parseGithubRepos(rawRepos);
  return repos.length ? { token, repos } : null;
}

function currentModeKey(cfg: ReturnType<typeof githubChangesConfig>): string {
  if (cfg) return `github:${cfg.repos.map((r) => `${r.fullName}@${r.branch ?? ""}:${r.system}`).join(",")}`;
  return `local:${reposRoot()}`;
}

/** Parses `git log --name-only` output in the format gitLog() asks for. */
export function parseGitLog(out: string, repo: string, system: SystemId | "sentry"): CodeChange[] {
  return out
    .split("\x1e")
    .map((rec) => rec.trim())
    .filter(Boolean)
    .map((rec) => {
      const [head, ...rest] = rec.split("\n");
      const [sha, author, at, ...subject] = head.split("\x1f");
      const files = rest.map((l) => l.trim()).filter(Boolean);
      return {
        id: `${repo}@${sha.slice(0, 12)}`,
        system,
        repo,
        at,
        author,
        summary: subject.join("\x1f").slice(0, 200),
        ref: sha,
        files: files.slice(0, 10),
        source: "git" as const,
      };
    })
    .filter((c) => /^[0-9a-f]{7,40}$/.test(c.ref ?? "") && !Number.isNaN(Date.parse(c.at)));
}

function resolveGitTarget(root: string, relDir: string): { gitDir: string; pathspec: string | null } | null {
  const target = path.resolve(root, relDir);
  if (!existsSync(target)) return null;
  if (existsSync(path.join(target, ".git"))) return { gitDir: target, pathspec: null };

  // Walk upward within root to support monorepo subfolder entries like digital/backend/apps/website-push
  const resolvedRoot = path.resolve(root);
  let cur = path.dirname(target);
  while (cur.startsWith(resolvedRoot) && cur.length >= resolvedRoot.length) {
    if (existsSync(path.join(cur, ".git"))) {
      const rel = path.relative(cur, target).replace(/\\/g, "/");
      return { gitDir: cur, pathspec: rel || null };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function gitLog(gitDir: string, pathspec: string | null): Promise<string | null> {
  return new Promise((resolve) => {
    const args = ["-C", gitDir, "log", `-n${PER_REPO}`, "--date=iso-strict", "--pretty=format:%x1e%H%x1f%an%x1f%aI%x1f%s", "--name-only"];
    if (pathspec) args.push("--", pathspec);
    execFile(
      "git",
      args,
      { timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

function mapGithubCommits(items: unknown, spec: GithubRepoSpec): CodeChange[] {
  if (!Array.isArray(items)) return [];
  const out: CodeChange[] = [];
  for (const item of items) {
    if (!isRecord(item) || typeof item.sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(item.sha)) continue;
    const commit = isRecord(item.commit) ? item.commit : null;
    if (!commit) continue;
    const authorMeta = isRecord(commit.author) ? commit.author : null;
    const committerMeta = isRecord(commit.committer) ? commit.committer : null;
    const ghAuthor = isRecord(item.author) ? item.author : null;

    const atRaw =
      typeof authorMeta?.date === "string"
        ? authorMeta.date
        : typeof committerMeta?.date === "string"
          ? committerMeta.date
          : "";
    if (!atRaw || Number.isNaN(Date.parse(atRaw))) continue;

    const author =
      (typeof authorMeta?.name === "string" && authorMeta.name.trim()) ||
      (typeof ghAuthor?.login === "string" && ghAuthor.login.trim()) ||
      "unknown";

    const msg = typeof commit.message === "string" ? commit.message : "";
    const firstLine = msg.split(/\r?\n/)[0]?.trim() ?? "";
    const files = Array.isArray(item.files)
      ? item.files
          .filter((f): f is { filename: string } => isRecord(f) && typeof f.filename === "string" && Boolean(f.filename))
          .map((f) => f.filename)
          .slice(0, 10)
      : [];

    out.push({
      id: `${spec.fullName}@${item.sha.slice(0, 12)}`,
      system: spec.system,
      repo: spec.fullName,
      at: atRaw,
      author,
      summary: firstLine.slice(0, 200),
      ref: item.sha,
      files,
      source: "git",
    });
  }
  return out;
}

function parseRateLimitUntil(res: Response, now: number): number {
  const retryAfter = Number(res.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return now + Math.min(3_600_000, retryAfter * 1000);
  }
  const resetSec = Number(res.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(resetSec) && resetSec * 1000 > now) {
    return Math.min(now + 3_600_000, resetSec * 1000);
  }
  return now + GITHUB_CACHE_MS;
}

function validatedGithubApiBase(): string | null {
  const raw = process.env.GITHUB_API_URL?.trim() || "https://api.github.com";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    return parsed.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

async function fetchGithubRepoCommits(
  spec: GithubRepoSpec,
  token: string,
  fetchImpl: typeof fetch,
  now: number,
): Promise<{ ok: boolean; rateLimitedUntil: number; changes: CodeChange[] }> {
  const base = validatedGithubApiBase();
  if (!base) {
    console.error("[changes] GITHUB_API_URL must be a valid https:// URL; keeping cached entries");
    return { ok: false, rateLimitedUntil: 0, changes: [] };
  }
  const qs = new URLSearchParams({ per_page: String(PER_REPO) });
  if (spec.branch) qs.set("sha", spec.branch);
  const url = `${base}/repos/${spec.owner}/${spec.repo}/commits?${qs.toString()}`;

  try {
    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "vartmaan-sentry",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });

    if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
      await res.body?.cancel().catch(() => undefined);
      const until = parseRateLimitUntil(res, now);
      console.warn(`[changes] GitHub rate limit hit for ${spec.fullName} (HTTP ${res.status}); pausing until ${new Date(until).toISOString()}`);
      return { ok: false, rateLimitedUntil: until, changes: [] };
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      if (res.status === 403 && /rate limit/i.test(bodyText)) {
        const until = parseRateLimitUntil(res, now);
        console.warn(`[changes] GitHub rate limit hit for ${spec.fullName} (HTTP 403); keeping cached entries`);
        return { ok: false, rateLimitedUntil: until, changes: [] };
      }
      console.error(`[changes] GitHub API returned HTTP ${res.status} for ${spec.fullName}; keeping cached entries`);
      return { ok: false, rateLimitedUntil: 0, changes: [] };
    }

    const body = (await res.json()) as unknown;
    return { ok: true, rateLimitedUntil: 0, changes: mapGithubCommits(body, spec) };
  } catch (err) {
    console.error(`[changes] GitHub fetch failed for ${spec.fullName}: ${err instanceof Error ? err.message : err}`);
    return { ok: false, rateLimitedUntil: 0, changes: [] };
  }
}

export async function refreshChanges(opts?: { fetchImpl?: typeof fetch; now?: number; force?: boolean }): Promise<void> {
  const c = cache();
  if (c.refreshing) return c.refreshing;

  const now = opts?.now ?? nowMs();
  const cfg = githubChangesConfig();
  const modeKey = currentModeKey(cfg);

  if (c.modeKey === modeKey && !opts?.force) {
    if (cfg && now < c.rateLimitedUntil) return;
    if (cfg && c.at > 0 && now - c.at < GITHUB_CACHE_MS) return;
  }

  c.refreshing = (async () => {
    if (cfg) {
      const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
      const prevForMode = c.modeKey === modeKey ? c.changes : [];
      const all: CodeChange[] = [];
      let rateLimitedUntil = 0;

      for (let i = 0; i < cfg.repos.length; i++) {
        const spec = cfg.repos[i];
        const res = await fetchGithubRepoCommits(spec, cfg.token, fetchImpl, now);
        if (res.ok) {
          all.push(...res.changes);
        } else {
          all.push(...prevForMode.filter((x) => x.repo === spec.fullName));
          if (res.rateLimitedUntil > 0) {
            rateLimitedUntil = res.rateLimitedUntil;
            // Preserve previously cached entries for remaining repos without hitting GitHub further
            for (const rest of cfg.repos.slice(i + 1)) {
              all.push(...prevForMode.filter((x) => x.repo === rest.fullName));
            }
            break;
          }
        }
      }

      c.changes = all.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      c.at = now;
      c.modeKey = modeKey;
      c.rateLimitedUntil = rateLimitedUntil;
      return;
    }

    const root = reposRoot();
    const prevForMode = c.modeKey === modeKey ? c.changes : [];
    const all: CodeChange[] = [];
    for (const r of buildRepoList()) {
      const resolved = resolveGitTarget(root, r.dir);
      if (!resolved) continue;
      const out = await gitLog(resolved.gitDir, resolved.pathspec);
      if (out !== null) all.push(...parseGitLog(out, r.dir, r.system));
      else {
        // Keep what this repo had last time rather than dropping it from the list
        console.error(`[changes] git log failed in ${r.dir}; keeping its previous entries`);
        all.push(...prevForMode.filter((x) => x.repo === r.dir));
      }
    }
    c.changes = all.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    c.at = now;
    c.modeKey = modeKey;
    c.rateLimitedUntil = 0;
  })().finally(() => {
    c.refreshing = null;
  });
  return c.refreshing;
}

export async function listChanges(
  params: URLSearchParams,
  opts?: { fetchImpl?: typeof fetch; now?: number },
): Promise<CodeChange[]> {
  const system = params.get("system") || undefined;
  if (system && system !== "sentry" && !isSystemId(system)) {
    throw badRequest(`Unknown system: ${system}. Use a system id or "sentry".`);
  }
  const limit = intParam(params.get("limit"), "limit", 1, 200, 50);
  const now = opts?.now ?? nowMs();
  const cfg = githubChangesConfig();
  const modeKey = currentModeKey(cfg);
  const staleMs = cfg ? GITHUB_CACHE_MS : STALE_MS;
  const c = cache();
  if (c.modeKey !== modeKey || c.at === 0 || now - c.at > staleMs) {
    await refreshChanges({ ...opts, now });
  }
  return cache()
    .changes.filter((ch) => !system || ch.system === system)
    .slice(0, limit);
}

/** The newest change made at or before this time (from the last refresh). */
export function latestChange(atMs: number): CodeChange | null {
  return cache().changes.find((c) => Date.parse(c.at) <= atMs) ?? null;
}

/** The newest change for a system (or its shared repoPath), made at or before atMs. */
export function latestChangeForSystem(id: SystemId, repoPath: string | null, atMs = nowMs()): CodeChange | null {
  const list = cache().changes;
  return (
    list.find((c) => Date.parse(c.at) <= atMs && (c.system === id || (repoPath !== null && c.repo === repoPath))) ?? null
  );
}
