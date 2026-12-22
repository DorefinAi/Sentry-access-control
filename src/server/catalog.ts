// What Sentry watches: derived from the single codebase registry (src/config/registry.ts).
// This is configuration, not live data; health, metrics and uptime are measured live (probes/, ops/, systems.ts).
import { enabledRegistryEntries, REGISTRY_BY_ID, SYSTEM_REGISTRY, type SystemRegistryEntry } from "@/config/registry";
import type { SystemGroup, SystemId } from "@/types/control";

export interface SystemInfo {
  id: SystemId;
  name: string;
  group: SystemGroup;
  where: string;
  healthUrl: string | null;
  port: number | null;
  repoPath: string | null;
  enabled: boolean;
}

const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;

/** Local ports of the front ends (testing/local-dev/start.ps1, digital/start-socia.ps1). */
export const FRONTEND_URLS = {
  "assignment-desk": () => env("ASSIGNMENT_DESK_URL", "http://127.0.0.1:3000"),
  "reporter-portal": () => env("REPORTER_PORTAL_URL", "http://127.0.0.1:3002"),
  "digital-desk": () => env("DIGITAL_DESK_URL", "http://127.0.0.1:3006"),
} as const;

export const OLLAMA_URL = () => env("OLLAMA_URL", "http://127.0.0.1:11434");
export const BACKUP_DIR = () => env("SENTRY_BACKUP_DIR", "D:/pg-backups/nightly");
// The Cloudflare tunnel "socia" (sociaai.in -> :3006) runs inside the Windows service "Cloudflared"
export const TUNNEL_SERVICE = () => env("SENTRY_TUNNEL_SERVICE", "Cloudflared");

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "not configured";
  }
};
const host = (name: string) => hostOf(process.env[name] ?? "");

/** Resolves a registry entry's effective health URL (env override -> defaultUrl + healthPath), or null. */
export function resolvedSystemUrl(id: SystemId): string | null {
  const entry = REGISTRY_BY_ID[id];
  if (!entry || !entry.enabled) return null;
  const raw = (entry.urlEnv ? process.env[entry.urlEnv]?.trim() : undefined) || entry.defaultUrl;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const base = u.href.replace(/\/+$/, "");
    return entry.healthPath ? `${base}${entry.healthPath}` : base;
  } catch {
    return null;
  }
}

function formatWhere(entry: SystemRegistryEntry): string {
  switch (entry.id) {
    case "samvadia-api":
      return `${host("SAMVADIA_API_URL")} (FastAPI, GET /health)`;
    case "socia-api":
      return `${host("SOCIA_API_URL")} (Fastify, GET /healthz)`;
    case "backups":
      return `${BACKUP_DIR()} (both databases, nightly 03:15)`;
    case "ollama":
      return `${hostOf(OLLAMA_URL())} (GET /api/tags)`;
    case "assignment-desk":
      return hostOf(FRONTEND_URLS["assignment-desk"]());
    case "reporter-portal":
      return hostOf(FRONTEND_URLS["reporter-portal"]());
    case "digital-desk":
      return `${hostOf(FRONTEND_URLS["digital-desk"]())}, Cloudflare tunnel (service ${TUNNEL_SERVICE()})`;
    case "reporter-portal-cloud": {
      const u = resolvedSystemUrl("reporter-portal-cloud");
      return u ? `${hostOf(u)} + Supabase queue lag` : entry.whereHint;
    }
    case "website-push": {
      const u = resolvedSystemUrl("website-push");
      return u ? `${hostOf(u)} (${entry.repoPath})` : entry.whereHint;
    }
    case "x-videos": {
      const u = resolvedSystemUrl("x-videos");
      return u ? `${hostOf(u)} + xvworker (XVIDEOS flag in digital/.env)` : entry.whereHint;
    }
    case "socia-site":
    case "product-site": {
      const u = resolvedSystemUrl(entry.id);
      return u ? hostOf(u) : `${entry.urlEnv} not configured`;
    }
    default:
      return entry.whereHint;
  }
}

function toSystemInfo(entry: SystemRegistryEntry): SystemInfo {
  return {
    id: entry.id,
    name: entry.name,
    group: entry.group,
    where: formatWhere(entry),
    healthUrl: resolvedSystemUrl(entry.id),
    port: entry.port,
    repoPath: entry.repoPath,
    enabled: entry.enabled,
  };
}

export const SYSTEM_CATALOG: (() => SystemInfo)[] = SYSTEM_REGISTRY.map((entry) => () => toSystemInfo(entry));

export const SYSTEM_IDS: SystemId[] = SYSTEM_REGISTRY.map((entry) => entry.id);

export function systemInfo(id: SystemId): SystemInfo {
  const entry = REGISTRY_BY_ID[id];
  return toSystemInfo(entry);
}

export function allSystemInfo(includeDisabled = false): SystemInfo[] {
  const list = includeDisabled ? SYSTEM_REGISTRY : enabledRegistryEntries();
  return list.map(toSystemInfo);
}

export function isSystemEnabled(id: SystemId): boolean {
  return REGISTRY_BY_ID[id]?.enabled ?? false;
}

export const systemName = (id: string): string => {
  try {
    return systemInfo(id as SystemId)?.name ?? id;
  } catch {
    return id;
  }
};
