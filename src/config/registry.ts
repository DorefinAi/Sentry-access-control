// Single codebase registry: every monitored system's id, name, group, health URL/port,
// repo path, and toggle flag. Safe to import on both client and server (no Node fs/process secrets).
import type { SystemGroup, SystemId } from "@/types/control";

export interface SystemRegistryEntry {
  id: SystemId;
  name: string;
  group: SystemGroup;
  /** Default local port when applicable, or null. */
  port: number | null;
  /** Env var that overrides or supplies the health URL, or null when not HTTP-probed. */
  urlEnv: string | null;
  /** Default health URL when urlEnv is unset, or null if it must come from env / is non-HTTP. */
  defaultUrl: string | null;
  /** Path appended to the base URL for health checks (e.g. "/health", "/healthz"), or "". */
  healthPath: string;
  /** Repo path relative to SENTRY_REPOS_ROOT, or null for external/non-repo systems. */
  repoPath: string | null;
  /** Toggle flag: set false to exclude a system from probing and dashboard cards. */
  enabled: boolean;
  /** Human-readable description of where this system runs (fallback if no URL). */
  whereHint: string;
}

export const SYSTEM_REGISTRY: readonly SystemRegistryEntry[] = [
  {
    id: "samvadia-api",
    name: "Samvadia API",
    group: "samvadia",
    port: 8000,
    urlEnv: "SAMVADIA_API_URL",
    defaultUrl: null,
    healthPath: "/health",
    repoPath: "samvadia/backend",
    enabled: true,
    whereHint: "FastAPI, GET /health",
  },
  {
    id: "samvadia-worker",
    name: "Samvadia worker",
    group: "samvadia",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: "samvadia/backend",
    enabled: true,
    whereHint: "Samvadia job worker (heartbeat in ops summary)",
  },
  {
    id: "socia-api",
    name: "Socia API",
    group: "socia",
    port: 8200,
    urlEnv: "SOCIA_API_URL",
    defaultUrl: null,
    healthPath: "/healthz",
    repoPath: "digital/backend",
    enabled: true,
    whereHint: "Fastify, GET /healthz",
  },
  {
    id: "socia-ingest",
    name: "Socia ingest",
    group: "socia",
    port: null,
    urlEnv: "SOCIA_API_URL",
    defaultUrl: null,
    healthPath: "/healthz/worker",
    repoPath: "digital/backend",
    enabled: true,
    whereHint: "Socia worker: ingest (GET /healthz/worker)",
  },
  {
    id: "socia-render",
    name: "Socia render",
    group: "socia",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: "digital/backend",
    enabled: true,
    whereHint: "Socia worker: render",
  },
  {
    id: "socia-publish",
    name: "Socia publish",
    group: "socia",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: "digital/backend",
    enabled: true,
    whereHint: "Socia worker: publish",
  },
  {
    id: "socia-crons",
    name: "Socia crons",
    group: "socia",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: "digital/backend",
    enabled: true,
    whereHint: "Socia worker: maintenance and trends",
  },
  {
    id: "website-push",
    name: "Website Push",
    group: "socia",
    port: null,
    urlEnv: "WEBSITE_PUSH_URL",
    defaultUrl: null,
    healthPath: "/health",
    repoPath: "digital/backend/apps/website-push",
    enabled: true,
    whereHint: "digital/backend/apps/website-push",
  },
  {
    id: "x-videos",
    name: "X Videos",
    group: "socia",
    port: 8300,
    urlEnv: "XVIDEOS_URL",
    defaultUrl: "http://127.0.0.1:8300",
    healthPath: "/health",
    repoPath: "digital/backend",
    enabled: true,
    whereHint: "127.0.0.1:8300 + xvworker (XVIDEOS flag in digital/.env)",
  },
  {
    id: "server",
    name: "This PC (server)",
    group: "infra",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Processor, memory, disks, graphics card and the Windows logs",
  },
  {
    id: "postgres",
    name: "Postgres",
    group: "infra",
    port: 5432,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Each backend's database check, and SELECT 1 in their health pages",
  },
  {
    id: "backups",
    name: "Nightly backups",
    group: "infra",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Nightly dumps of both databases",
  },
  {
    id: "ftp",
    name: "FTP",
    group: "infra",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Samvadia's last upload result",
  },
  {
    id: "ollama",
    name: "Ollama (Qwen)",
    group: "infra",
    port: 11434,
    urlEnv: "OLLAMA_URL",
    defaultUrl: "http://127.0.0.1:11434",
    healthPath: "/api/tags",
    repoPath: null,
    enabled: true,
    whereHint: "GET /api/tags",
  },
  {
    id: "assignment-desk",
    name: "Assignment desk",
    group: "frontend",
    port: 3000,
    urlEnv: "ASSIGNMENT_DESK_URL",
    defaultUrl: "http://127.0.0.1:3000",
    healthPath: "",
    repoPath: "samvadia/frontend",
    enabled: true,
    whereHint: "127.0.0.1:3000",
  },
  {
    id: "reporter-portal",
    name: "Reporter portal",
    group: "frontend",
    port: 3002,
    urlEnv: "REPORTER_PORTAL_URL",
    defaultUrl: "http://127.0.0.1:3002",
    healthPath: "",
    repoPath: "samvadia/reporterportal",
    enabled: true,
    whereHint: "127.0.0.1:3002",
  },
  {
    id: "reporter-portal-cloud",
    name: "Reporter Portal cloud",
    group: "frontend",
    port: null,
    urlEnv: "REPORTER_PORTAL_CLOUD_URL",
    defaultUrl: "https://finreporter.vartamaanai.com",
    healthPath: "",
    repoPath: "samvadia/reporterportal",
    enabled: true,
    whereHint: "finreporter.vartamaanai.com + Supabase queue lag",
  },
  {
    id: "digital-desk",
    name: "Digital desk",
    group: "frontend",
    port: 3006,
    urlEnv: "DIGITAL_DESK_URL",
    defaultUrl: "http://127.0.0.1:3006",
    healthPath: "",
    repoPath: "digital/frontend",
    enabled: true,
    whereHint: "127.0.0.1:3006, Cloudflare tunnel",
  },
  {
    id: "socia-site",
    name: "Socia site",
    group: "frontend",
    port: null,
    urlEnv: "SOCIA_SITE_URL",
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Static site HTTPS uptime (SOCIA_SITE_URL)",
  },
  {
    id: "product-site",
    name: "Product site",
    group: "frontend",
    port: null,
    urlEnv: "PRODUCT_SITE_URL",
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Static site HTTPS uptime (PRODUCT_SITE_URL)",
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    group: "external",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Samvadia's last message / webhook",
  },
  {
    id: "outlook",
    name: "Outlook",
    group: "external",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Samvadia's last mailbox poll",
  },
  {
    id: "octopus",
    name: "Octopus",
    group: "external",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Last time Octopus fetched Samvadia's feed",
  },
  {
    id: "x",
    name: "X",
    group: "external",
    port: null,
    urlEnv: null,
    defaultUrl: null,
    healthPath: "",
    repoPath: null,
    enabled: true,
    whereHint: "Socia (posts marked by hand in phase 1)",
  },
] as const;

/** Addresses the newsroom uses from outside: through a Cloudflare tunnel, or a Cloudflare Worker's own health page. */
export interface PublicCheck {
  id: string;
  label: string;
  url: string;
  systems: SystemId[];
}

export const PUBLIC_CHECKS: PublicCheck[] = [
  { id: "samvadia-desk", label: "Samvadia desk on the internet", url: "https://samvadia.vartamaanai.com/", systems: ["assignment-desk"] },
  { id: "samvadia-api", label: "Samvadia API on the internet", url: "https://samvadia-api.vartamaanai.com/health", systems: ["samvadia-api"] },
  { id: "socia-desk", label: "Socia desk on the internet", url: "https://fin.sociaai.in/", systems: ["digital-desk"] },
  { id: "socia-api", label: "Socia API on the internet", url: "https://api.sociaai.in/healthz", systems: ["socia-api"] },
  { id: "whatsapp-worker", label: "WhatsApp Worker at Cloudflare", url: "https://wa.vartamaanai.com/health", systems: ["whatsapp"] },
  { id: "media-worker", label: "Media Worker at Cloudflare", url: "https://media.vartamaanai.com/health", systems: ["reporter-portal-cloud"] },
];

export const REGISTRY_BY_ID: Record<SystemId, SystemRegistryEntry> = Object.fromEntries(
  SYSTEM_REGISTRY.map((entry) => [entry.id, entry]),
) as Record<SystemId, SystemRegistryEntry>;

export function enabledRegistryEntries(): SystemRegistryEntry[] {
  return SYSTEM_REGISTRY.filter((entry) => entry.enabled);
}
