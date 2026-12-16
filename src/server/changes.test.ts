// Tests for Phase 5: GitHub changes feed (optional via GITHUB_TOKEN + GITHUB_REPOS,
// 60 s caching, rate-limit resilience without throwing, and local git fallback).
// Run: node --no-warnings --import ./scripts/test-resolve.mjs src/server/changes.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "sentry-changes-test-"));
process.chdir(dir);

const load = async <T>(rel: string): Promise<T> => (await import(new URL(rel, import.meta.url).href)) as T;
const changes = await load<typeof import("./changes")>("./changes.ts");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const prevToken = process.env.GITHUB_TOKEN;
const prevRepos = process.env.GITHUB_REPOS;
const prevRoot = process.env.SENTRY_REPOS_ROOT;

function githubCommit(sha: string, message: string, date: string, author = "dev") {
  return {
    sha,
    commit: {
      author: { name: author, date },
      message: `${message}\n\nextended body`,
    },
    author: { login: author },
  };
}

try {
  await test("GITHUB_TOKEN and GITHUB_REPOS both required; otherwise falls back to local git log", async () => {
    changes.resetChangesCache();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_REPOS;
    assert.equal(changes.githubChangesConfig(), null);

    // Only GITHUB_TOKEN set -> still null (local git mode)
    process.env.GITHUB_TOKEN = "ghp_fake_token_123";
    assert.equal(changes.githubChangesConfig(), null);

    // Create a tiny local git repo under SENTRY_REPOS_ROOT/sentry
    const rootDir = path.join(dir, "repos");
    const sentryDir = path.join(rootDir, "sentry");
    mkdirSync(sentryDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: sentryDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Local Tester"], { cwd: sentryDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: sentryDir, stdio: "ignore" });
    writeFileSync(path.join(sentryDir, "README.md"), "hi\n");
    execFileSync("git", ["add", "README.md"], { cwd: sentryDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "Local test commit"], { cwd: sentryDir, stdio: "ignore" });

    process.env.SENTRY_REPOS_ROOT = rootDir;
    const localList = await changes.listChanges(new URLSearchParams("limit=10"), {
      fetchImpl: (async () => {
        throw new Error("fetch must not be called when GITHUB_REPOS is unset");
      }) as typeof fetch,
    });
    assert.equal(localList.length, 1);
    assert.equal(localList[0].summary, "Local test commit");
    assert.equal(localList[0].system, "sentry");
  });

  await test("GitHub API source fetches commits, maps systems, and caches results for 60 seconds", async () => {
    changes.resetChangesCache();
    process.env.GITHUB_TOKEN = "ghp_fake_token_123";
    process.env.GITHUB_REPOS = "samvadia-api:acme/samvadia-be,acme/sentry@main";

    let fetchCalls = 0;
    const seenUrls: string[] = [];
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls++;
      const url = String(input);
      seenUrls.push(url);
      const auth = new Headers(init?.headers).get("authorization");
      assert.equal(auth, "Bearer ghp_fake_token_123");
      if (url.includes("/repos/acme/samvadia-be/commits")) {
        return new Response(
          JSON.stringify([githubCommit("1111111111111111111111111111111111111111", "Fix intake timeout", "2026-12-16T08:00:00Z", "alice")]),
          { status: 200 },
        );
      }
      if (url.includes("/repos/acme/sentry/commits")) {
        assert.match(url, /sha=main/);
        return new Response(
          JSON.stringify([githubCommit("2222222222222222222222222222222222222222", "Add Phase 5 feed", "2026-12-16T08:30:00Z", "bob")]),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const t0 = Date.parse("2026-12-16T09:00:00Z");
    const first = await changes.listChanges(new URLSearchParams(), { fetchImpl: fakeFetch, now: t0 });
    assert.equal(fetchCalls, 2);
    assert.equal(first.length, 2);
    assert.equal(first[0].system, "sentry");
    assert.equal(first[0].summary, "Add Phase 5 feed");
    assert.equal(first[1].system, "samvadia-api");
    assert.equal(first[1].summary, "Fix intake timeout");
    assert.equal(changes.latestChange(t0)?.ref, "2222222222222222222222222222222222222222");

    // Within 60 s (at +30 s): served from cache, 0 extra fetch calls
    const cached = await changes.listChanges(new URLSearchParams("system=samvadia-api"), { fetchImpl: fakeFetch, now: t0 + 30_000 });
    assert.equal(fetchCalls, 2);
    assert.equal(cached.length, 1);
    assert.equal(cached[0].repo, "acme/samvadia-be");

    // After 60 s (at +61 s): cache expires and fetches again
    const refreshed = await changes.listChanges(new URLSearchParams(), { fetchImpl: fakeFetch, now: t0 + 61_000 });
    assert.equal(fetchCalls, 4);
    assert.equal(refreshed.length, 2);
    assert.equal(seenUrls.length, 4);
  });

  await test("GitHub rate limits (403 / 429) and errors never throw and preserve cached entries", async () => {
    changes.resetChangesCache();
    process.env.GITHUB_TOKEN = "ghp_fake_token_123";
    process.env.GITHUB_REPOS = "acme/samvadia,acme/sentry";

    const t0 = Date.parse("2026-12-16T10:00:00Z");
    let phase: "ok" | "ratelimit" | "recovered" = "ok";
    let calls = 0;

    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      calls++;
      const url = String(input);
      if (phase === "ratelimit") {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor((t0 + 180_000) / 1000)),
          },
        });
      }
      if (url.includes("/repos/acme/samvadia/commits")) {
        return new Response(
          JSON.stringify([githubCommit("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", phase === "recovered" ? "Recovered commit" : "Initial commit", "2026-12-16T09:50:00Z")]),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([githubCommit("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "Sentry commit", "2026-12-16T09:40:00Z")]),
        { status: 200 },
      );
    }) as typeof fetch;

    const initial = await changes.listChanges(new URLSearchParams(), { fetchImpl: fakeFetch, now: t0 });
    assert.equal(initial.length, 2);
    assert.equal(calls, 2);

    // Cache expired (+65 s), GitHub returns 403 rate limit -> does NOT throw, preserves initial entries, stops after 1st repo
    phase = "ratelimit";
    const duringLimit = await changes.listChanges(new URLSearchParams(), { fetchImpl: fakeFetch, now: t0 + 65_000 });
    assert.equal(duringLimit.length, 2);
    assert.equal(duringLimit[0].summary, "Initial commit");
    assert.equal(calls, 3);

    // Still inside rate-limit reset window (+130 s, reset is +180 s) -> does NOT hit GitHub again, returns cached
    const stillLimited = await changes.listChanges(new URLSearchParams(), { fetchImpl: fakeFetch, now: t0 + 130_000 });
    assert.equal(stillLimited.length, 2);
    assert.equal(calls, 3);

    // Past rate-limit reset window (+200 s) -> fetches again and gets new commit
    phase = "recovered";
    const afterReset = await changes.listChanges(new URLSearchParams(), { fetchImpl: fakeFetch, now: t0 + 200_000 });
    assert.equal(calls, 5);
    assert.equal(afterReset[0].summary, "Recovered commit");
  });

  await test("GitHub source rejects . and .. repo segments, requires https GITHUB_API_URL, and sets redirect: error", async () => {
    changes.resetChangesCache();
    assert.deepEqual(changes.parseGithubRepos("acme/.,../evil,acme/..,./repo,acme/good"), [
      { owner: "acme", repo: "good", fullName: "acme/good", system: "sentry" },
    ]);

    process.env.GITHUB_TOKEN = "ghp_fake_token_123";
    process.env.GITHUB_REPOS = "acme/sentry";
    const prevApiUrl = process.env.GITHUB_API_URL;
    try {
      // Non-HTTPS GITHUB_API_URL is rejected without calling fetch
      process.env.GITHUB_API_URL = "http://api.github.com";
      let fetched = false;
      const listHttp = await changes.listChanges(new URLSearchParams(), {
        fetchImpl: (async () => {
          fetched = true;
          return new Response("[]", { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(fetched, false);
      assert.equal(listHttp.length, 0);

      // Valid HTTPS sets redirect: "error"
      changes.resetChangesCache();
      process.env.GITHUB_API_URL = "https://api.github.com";
      let seenRedirect: RequestRedirect | undefined;
      await changes.listChanges(new URLSearchParams(), {
        fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenRedirect = init?.redirect;
          return new Response("[]", { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(seenRedirect, "error");
    } finally {
      if (prevApiUrl === undefined) delete process.env.GITHUB_API_URL;
      else process.env.GITHUB_API_URL = prevApiUrl;
    }
  });
} finally {
  changes.resetChangesCache();
  if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = prevToken;
  if (prevRepos === undefined) delete process.env.GITHUB_REPOS;
  else process.env.GITHUB_REPOS = prevRepos;
  if (prevRoot === undefined) delete process.env.SENTRY_REPOS_ROOT;
  else process.env.SENTRY_REPOS_ROOT = prevRoot;
  process.chdir(tmpdir());
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // cleanup
  }
}

console.log(`changes.test: ${passed} passed`);
