"use client";

// Cloudflare-inspired console shell: slim left sidebar (Overview, Logs & Reports,
// Pipelines, Incidents & Alerts, Trace, Changes, Access & People, Settings),
// light-first top bar (breadcrumb, search, 1h/24h/7d time range, Refresh,
// notifications, theme toggle, Ask), and footer event ticker.
import { storyName } from "@/lib/storyRef";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Box, Button, Drawer, IconButton, InputAdornment, OutlinedInput, Tooltip, Typography } from "@mui/material";
import {
  Activity,
  ChartColumn,
  Bell,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  GitBranch,
  LayoutDashboard,
  LayoutGrid,
  Menu,
  MessageCircle,
  Moon,
  RefreshCw,
  Route,
  Search,
  Settings,
  ShieldAlert,
  Sun,
  UsersRound,
  Waypoints,
  X,
} from "lucide-react";
import { ComponentType, FormEvent, ReactNode, Suspense, useEffect, useState } from "react";
import { MONO_STACK, useThemeMode } from "@/providers/MuiProvider";
import { useAsk } from "@/providers/AskProvider";
import { useBoards } from "@/providers/OverviewProvider";
import { useSession } from "@/providers/SessionProvider";
import { useApi } from "@/hooks/useApi";
import { getLauncher } from "@/lib/api";
import { AsyncView } from "@/components/common/AsyncView";
import { LauncherGrid } from "@/components/launcher/LauncherGrid";
import SettingsModal, { useOpenSettings } from "@/components/settings/SettingsModal";
import type { OverviewRange } from "@/types/control";
import AskPanel, { ASK_WIDTH } from "./AskPanel";
import { NotificationFeed } from "./NotificationFeed";
import { ProfileMenu } from "./ProfileMenu";
import { Ticker } from "./Ticker";
import { CriticalToasts, ShortcutsDialog } from "./Extras";

const WIDE = 208;
const RAIL = 60;
const RAIL_KEY = "sentry.navRail";

interface NavItem {
  id: string;
  href?: string;
  label: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean }>;
  match: (p: string) => boolean;
  badge?: "alerts";
  action?: "settings";
}

const iconBtnSx = {
  border: 1,
  borderColor: "divider",
  borderRadius: "6px",
  width: 34,
  height: 34,
  color: "text.secondary",
  bgcolor: "background.paper",
  "&:hover": { borderColor: "primary.main", color: "text.primary", bgcolor: "action.hover" },
} as const;

function BrandMark({ collapsed = false }: { collapsed?: boolean }) {
  return (
    <Box component={Link} href="/" aria-label="Sentry, overview" sx={{ display: "flex", alignItems: "center", gap: 1, color: "text.primary", textDecoration: "none", flexShrink: 0 }}>
      <Box
        aria-hidden
        sx={{
          width: 26,
          height: 26,
          borderRadius: "6px",
          bgcolor: "#F6821F",
          color: "#FFFFFF",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <Box component="svg" viewBox="0 0 24 24" sx={{ width: 16, height: 16 }}>
          <path d="M3 13h4l2.5-6 4 10 2.5-4h5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </Box>
      </Box>
      {collapsed ? null : (
        <Box sx={{ display: "flex", alignItems: "baseline", gap: 0.75 }}>
          <Typography component="span" sx={{ fontWeight: 700, fontSize: "0.9375rem", letterSpacing: "-0.01em", color: "text.primary" }}>
            Sentry
          </Typography>
          <Typography component="span" sx={{ fontSize: "0.6875rem", fontWeight: 600, color: "#F6821F", letterSpacing: "0.02em" }}>
            OPS
          </Typography>
        </Box>
      )}
    </Box>
  );
}

function breadcrumbParts(pathname: string): { label: string; href?: string }[] {
  if (pathname === "/") return [{ label: "Overview" }];
  if (pathname.startsWith("/analytics")) return [{ label: "Analytics" }];
  if (pathname.startsWith("/logs")) return [{ label: "Logs & Reports" }];
  if (pathname.startsWith("/telemetry")) return [{ label: "Logs & Reports", href: "/logs" }, { label: "Telemetry" }];
  if (pathname.startsWith("/reports/incidents/")) {
    const id = decodeURIComponent(pathname.slice("/reports/incidents/".length));
    return [{ label: "Incidents & Alerts", href: "/alerts" }, { label: id }];
  }
  if (pathname.startsWith("/reports")) return [{ label: "Logs & Reports", href: "/logs" }, { label: "Reports" }];
  if (pathname.startsWith("/pipelines")) return [{ label: "Pipelines" }];
  if (pathname.startsWith("/alerts")) return [{ label: "Incidents & Alerts" }];
  if (pathname.startsWith("/notifications")) return [{ label: "Incidents & Alerts", href: "/alerts" }, { label: "Notifications" }];
  if (pathname.startsWith("/trace/")) {
    const slug = decodeURIComponent(pathname.slice("/trace/".length));
    return [{ label: "Trace", href: "/trace" }, { label: storyName(slug) }];
  }
  if (pathname.startsWith("/trace")) return [{ label: "Trace" }];
  if (pathname.startsWith("/changes")) return [{ label: "Changes" }];
  if (pathname.startsWith("/people")) return [{ label: "Access & People" }];
  if (pathname.startsWith("/systems/")) {
    const id = decodeURIComponent(pathname.slice("/systems/".length));
    return [{ label: "Overview", href: "/" }, { label: id }];
  }
  if (pathname.startsWith("/systems")) return [{ label: "Overview", href: "/" }, { label: "Systems" }];
  return [{ label: pathname.replace(/^\//, "") || "Overview" }];
}

function Breadcrumb({ pathname }: { pathname: string }) {
  const parts = breadcrumbParts(pathname);
  return (
    <Box component="nav" aria-label="Breadcrumb" sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 0, overflow: "hidden" }}>
      <Box component={Link} href="/" sx={{ color: "text.secondary", fontSize: "0.8125rem", fontWeight: 500, textDecoration: "none", whiteSpace: "nowrap", "&:hover": { color: "primary.main" } }}>
        Sentry
      </Box>
      {parts.map((part, i) => (
        <Box key={`${part.label}-${i}`} sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 0 }}>
          <ChevronRight size={14} aria-hidden style={{ opacity: 0.5, flexShrink: 0 }} />
          {part.href ? (
            <Box component={Link} href={part.href} sx={{ color: "text.secondary", fontSize: "0.8125rem", fontWeight: 500, textDecoration: "none", whiteSpace: "nowrap", "&:hover": { color: "primary.main" } }}>
              {part.label}
            </Box>
          ) : (
            <Typography component="span" sx={{ color: "text.primary", fontSize: "0.8125rem", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {part.label}
            </Typography>
          )}
        </Box>
      ))}
    </Box>
  );
}

function Nav({
  rail,
  openAlerts,
  onNavigate,
  onOpenSettings,
}: {
  rail: boolean;
  openAlerts: number;
  onNavigate?: () => void;
  onOpenSettings: () => void;
}) {
  const pathname = usePathname();
  const role = useSession().role;
  const peopleHref = role === "owner" ? "/people" : "/?settings=team";

  const items: NavItem[] = [
    { id: "overview", href: "/", label: "Overview", icon: LayoutDashboard, match: (p) => p === "/" || p.startsWith("/systems") },
    // Compares reporters by name: owners and admins only (the API refuses everyone else too)
    ...(role === "owner" || role === "admin" ? [{ id: "analytics", href: "/analytics", label: "Analytics", icon: ChartColumn, match: (p: string) => p.startsWith("/analytics") }] : []),
    { id: "logs", href: "/logs", label: "Logs & Reports", icon: Activity, match: (p) => p.startsWith("/logs") || p.startsWith("/telemetry") || (p.startsWith("/reports") && !p.startsWith("/reports/incidents")) },
    { id: "pipelines", href: "/pipelines", label: "Pipelines", icon: Waypoints, match: (p) => p.startsWith("/pipelines") },
    { id: "alerts", href: "/alerts", label: "Incidents & Alerts", icon: ShieldAlert, match: (p) => p.startsWith("/alerts") || p.startsWith("/reports/incidents") || p.startsWith("/notifications"), badge: "alerts" },
    { id: "trace", href: "/trace", label: "Trace", icon: Route, match: (p) => p.startsWith("/trace") },
    { id: "changes", href: "/changes", label: "Changes", icon: GitBranch, match: (p) => p.startsWith("/changes") },
    { id: "people", href: peopleHref, label: "Access & People", icon: UsersRound, match: (p) => p.startsWith("/people") },
    { id: "settings", label: "Settings", icon: Settings, match: () => false, action: "settings" },
  ];

  return (
    <Box component="nav" aria-label="Main" sx={{ px: 1, py: 1.5 }}>
      <Box component="ul" sx={{ listStyle: "none", m: 0, p: 0, display: "grid", gap: 0.5 }}>
        {items.map(({ id, href, label, icon: Icon, match, badge, action }) => {
          const active = match(pathname);
          const count = badge === "alerts" ? openAlerts : 0;
          const commonSx = {
            position: "relative",
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: rail ? "center" : "flex-start",
            gap: 1.25,
            px: rail ? 0 : 1.25,
            minHeight: 36,
            borderRadius: "6px",
            border: "none",
            cursor: "pointer",
            textAlign: "left",
            color: active ? "primary.main" : "text.secondary",
            textDecoration: "none",
            fontFamily: "inherit",
            fontWeight: active ? 600 : 500,
            fontSize: "0.8125rem",
            bgcolor: active ? "action.selected" : "transparent",
            "&:hover": { color: active ? "primary.main" : "text.primary", bgcolor: active ? "action.selected" : "action.hover" },
            "&:focus-visible": { outline: "2px solid var(--focus-ring)", outlineOffset: -2 },
          } as const;

          const inner = (
            <>
              <Icon size={17} aria-hidden strokeWidth={active ? 2.2 : 1.85} />
              {rail ? null : <span style={{ flex: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>}
              {count > 0 ? (
                <Box
                  component="span"
                  aria-label={rail ? undefined : `${count} open`}
                  sx={{
                    position: rail ? "absolute" : "static",
                    top: 3,
                    right: 4,
                    minWidth: rail ? 16 : 20,
                    height: rail ? 16 : 18,
                    px: 0.5,
                    borderRadius: "999px",
                    bgcolor: "error.main",
                    color: "error.contrastText",
                    fontFamily: MONO_STACK,
                    fontSize: "0.6875rem",
                    fontWeight: 600,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {count}
                </Box>
              ) : null}
            </>
          );

          const node =
            action === "settings" ? (
              <Box
                component="button"
                type="button"
                onClick={() => {
                  onOpenSettings();
                  onNavigate?.();
                }}
                aria-label={rail ? label : undefined}
                sx={commonSx}
              >
                {inner}
              </Box>
            ) : (
              <Box
                component={Link}
                href={href!}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                aria-label={rail ? `${label}${count ? `, ${count} open` : ""}` : undefined}
                sx={commonSx}
              >
                {inner}
              </Box>
            );

          return (
            <li key={id}>
              {rail ? (
                <Tooltip title={label} placement="right">
                  {node}
                </Tooltip>
              ) : (
                node
              )}
            </li>
          );
        })}
      </Box>
    </Box>
  );
}

function SidebarShell({
  rail,
  openAlerts,
  onNavigate,
  onToggleRail,
  onOpenPanel,
  onShortcuts,
}: {
  rail: boolean;
  openAlerts: number;
  onNavigate?: () => void;
  onToggleRail?: () => void;
  onOpenPanel: (p: Panel) => void;
  onShortcuts: () => void;
}) {
  const openSettings = useOpenSettings();
  return (
    <>
      <Box sx={{ flex: 1, overflowY: "auto" }}>
        <Nav rail={rail} openAlerts={openAlerts} onNavigate={onNavigate} onOpenSettings={() => openSettings("profile")} />
      </Box>
      <Box sx={{ p: 1, display: "grid", gap: 0.75, borderTop: 1, borderColor: "divider" }}>
        {onToggleRail ? (
          <Tooltip title={rail ? "Expand sidebar" : ""} placement="right">
            <Button
              size="small"
              onClick={onToggleRail}
              aria-label={rail ? "Expand sidebar" : "Collapse sidebar"}
              sx={{ justifyContent: rail ? "center" : "flex-start", color: "text.secondary", minWidth: 0, px: rail ? 0 : 1.25 }}
            >
              {rail ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}
              {rail ? null : <Box component="span" sx={{ ml: 1 }}>Collapse</Box>}
            </Button>
          </Tooltip>
        ) : null}
        <ProfileMenu collapsed={rail} onLauncher={() => onOpenPanel("apps")} onShortcuts={onShortcuts} />
      </Box>
    </>
  );
}

function AppsPanel() {
  const apps = useApi("launcher", getLauncher, { refreshMs: 30_000 });
  return (
    <AsyncView state={apps} what="the apps" isEmpty={(d) => d.length === 0} empty="No apps listed.">
      {(d) => <LauncherGrid apps={d} />}
    </AsyncView>
  );
}

type Panel = "notifications" | "apps" | null;
const PANEL_TITLES: Record<Exclude<Panel, null>, string> = { notifications: "Notifications", apps: "Launcher" };

/** Ctrl/⌘+, opens Settings; "?" opens the shortcuts. Lives inside Suspense with Settings. */
function GlobalKeys({ onShortcuts }: { onShortcuts: () => void }) {
  const openSettings = useOpenSettings();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName));
      if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        openSettings("profile");
      } else if (e.key === "?" && !typing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        onShortcuts();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openSettings, onShortcuts]);
  return null;
}

const TIME_RANGES: OverviewRange[] = ["1h", "24h", "7d"];

export default function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { mode, toggleTheme } = useThemeMode();
  const [navOpen, setNavOpen] = useState(false);
  const [rail, setRail] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const ask = useAsk();
  const { live, timeRange, setTimeRange, searchQuery, setSearchQuery, refreshAll } = useBoards();
  const openAlerts = live.data?.counts.openAlerts ?? 0;
  const { notifications } = useSession();
  const unread = notifications.data?.unread ?? 0;

  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- restore the remembered rail after hydration
      setRail(localStorage.getItem(RAIL_KEY) === "1");
    } catch {
      // Storage blocked; start expanded
    }
  }, []);

  const toggleRail = () => {
    setRail((r) => {
      try {
        localStorage.setItem(RAIL_KEY, r ? "0" : "1");
      } catch {
        // Storage blocked; the choice lasts for this visit only
      }
      return !r;
    });
  };

  const onSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;
    if (pathname !== "/") {
      router.push(`/logs?q=${encodeURIComponent(q)}`);
    }
  };

  const sideW = rail ? RAIL : WIDE;

  return (
    <Box sx={{ minHeight: "100dvh", display: "flex", flexDirection: "column", bgcolor: "background.default" }}>
      <Box component="a" href="#main" sx={{ position: "absolute", left: -9999, top: 8, zIndex: 2000, bgcolor: "background.paper", px: 2, py: 1, borderRadius: "6px", "&:focus": { left: 8 } }}>
        Skip to content
      </Box>

      {/* Top bar */}
      <Box
        component="header"
        sx={{
          position: "sticky",
          top: 0,
          zIndex: (t) => t.zIndex.appBar,
          height: 56,
          display: "flex",
          alignItems: "center",
          gap: { xs: 1, sm: 1.5 },
          px: { xs: 1.5, md: 2 },
          bgcolor: "background.paper",
          borderBottom: 1,
          borderColor: "divider",
        }}
      >
        <IconButton aria-label="Open menu" onClick={() => setNavOpen(true)} sx={{ ...iconBtnSx, display: { md: "none" } }}>
          <Menu size={18} />
        </IconButton>

        <Box sx={{ display: { xs: "none", md: "flex" }, alignItems: "center", width: sideW - 16, transition: "width 160ms", flexShrink: 0 }}>
          <BrandMark collapsed={rail} />
        </Box>

        <Box sx={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 2 }}>
          <Breadcrumb pathname={pathname} />
        </Box>

        {/* Search */}
        <Box component="form" onSubmit={onSearchSubmit} sx={{ display: { xs: "none", sm: "block" }, width: { sm: 200, lg: 260 } }}>
          <OutlinedInput
            size="small"
            fullWidth
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search systems or logs…"
            inputProps={{ "aria-label": "Search systems or logs" }}
            startAdornment={
              <InputAdornment position="start">
                <Search size={14} style={{ opacity: 0.6 }} />
              </InputAdornment>
            }
            endAdornment={
              searchQuery ? (
                <InputAdornment position="end">
                  <IconButton size="small" aria-label="Clear search" onClick={() => setSearchQuery("")}>
                    <X size={13} />
                  </IconButton>
                </InputAdornment>
              ) : null
            }
            sx={{
              height: 34,
              fontSize: "0.8125rem",
              bgcolor: "background.default",
              "& .MuiOutlinedInput-input": { py: 0.5 },
            }}
          />
        </Box>

        {/* Time range (1h / 24h / 7d) */}
        <Box
          role="group"
          aria-label="Time range"
          sx={{
            display: { xs: "none", sm: "inline-flex" },
            alignItems: "center",
            border: 1,
            borderColor: "divider",
            borderRadius: "6px",
            bgcolor: "background.default",
            p: "2px",
            gap: "2px",
          }}
        >
          {TIME_RANGES.map((r) => {
            const active = timeRange === r;
            return (
              <Box
                key={r}
                component="button"
                type="button"
                onClick={() => setTimeRange(r)}
                aria-pressed={active}
                sx={{
                  border: "none",
                  cursor: "pointer",
                  px: 1,
                  height: 28,
                  borderRadius: "4px",
                  fontSize: "0.75rem",
                  fontWeight: 600,
                  fontFamily: "inherit",
                  bgcolor: active ? "background.paper" : "transparent",
                  color: active ? "primary.main" : "text.secondary",
                  boxShadow: active ? "0 1px 2px rgba(17, 24, 39, 0.06)" : "none",
                  "&:hover": { color: active ? "primary.main" : "text.primary" },
                }}
              >
                {r}
              </Box>
            );
          })}
        </Box>

        {/* Refresh */}
        <Tooltip title="Refresh data">
          <Button
            variant="outlined"
            size="small"
            onClick={refreshAll}
            startIcon={<RefreshCw size={14} />}
            sx={{ height: 34, minWidth: { xs: 34, md: "auto" }, px: { xs: 0.75, md: 1.25 }, "& .MuiButton-startIcon": { mr: { xs: 0, md: 0.75 } } }}
          >
            <Box component="span" sx={{ display: { xs: "none", md: "inline" } }}>
              Refresh
            </Box>
          </Button>
        </Tooltip>

        <Tooltip title={mode === "light" ? "Switch to dark mode" : "Switch to light mode"}>
          <IconButton aria-label={mode === "light" ? "Switch to dark mode" : "Switch to light mode"} onClick={toggleTheme} sx={iconBtnSx}>
            {mode === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </IconButton>
        </Tooltip>

        <Tooltip title="Notifications">
          <IconButton aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"} onClick={() => setPanel("notifications")} sx={{ ...iconBtnSx, position: "relative" }}>
            <Bell size={16} />
            {unread ? (
              <Box component="span" aria-hidden sx={{ position: "absolute", top: -5, right: -5, minWidth: 17, height: 17, px: 0.5, borderRadius: "999px", bgcolor: "#F6821F", color: "#FFFFFF", fontFamily: MONO_STACK, fontSize: "0.625rem", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>
                {unread > 99 ? "99+" : unread}
              </Box>
            ) : null}
          </IconButton>
        </Tooltip>

        <Tooltip title="Launcher">
          <IconButton aria-label="Launcher" onClick={() => setPanel("apps")} sx={iconBtnSx}>
            <LayoutGrid size={16} />
          </IconButton>
        </Tooltip>

        <Button
          variant="contained"
          onClick={() => ask.setOpen(!ask.open)}
          aria-expanded={ask.open}
          aria-label="Ask"
          sx={{ height: 34, minWidth: { xs: 34, sm: 68 }, px: { xs: 0, sm: 1.5 } }}
        >
          <MessageCircle size={15} aria-hidden />
          <Box component="span" sx={{ display: { xs: "none", sm: "inline" }, ml: 0.75 }}>
            Ask
          </Box>
        </Button>
      </Box>

      <Box sx={{ display: "flex", flex: 1 }}>
        {/* Slim left sidebar (desktop) */}
        <Box
          sx={{
            display: { xs: "none", md: "flex" },
            flexDirection: "column",
            width: sideW,
            flexShrink: 0,
            borderRight: 1,
            borderColor: "divider",
            bgcolor: "background.paper",
            position: "sticky",
            top: 56,
            height: "calc(100dvh - 56px)",
            transition: "width 160ms",
            overflowX: "hidden",
          }}
        >
          <Suspense fallback={null}>
            <SidebarShell
              rail={rail}
              openAlerts={openAlerts}
              onToggleRail={toggleRail}
              onOpenPanel={setPanel}
              onShortcuts={() => setShortcuts(true)}
            />
          </Suspense>
        </Box>

        {/* Mobile drawer */}
        <Drawer open={navOpen} onClose={() => setNavOpen(false)} sx={{ display: { md: "none" } }} slotProps={{ paper: { sx: { width: 256, display: "flex", flexDirection: "column" } } }}>
          <Box sx={{ height: 56, display: "flex", alignItems: "center", px: 2, borderBottom: 1, borderColor: "divider" }}>
            <BrandMark />
          </Box>
          <Suspense fallback={null}>
            <SidebarShell
              rail={false}
              openAlerts={openAlerts}
              onNavigate={() => setNavOpen(false)}
              onOpenPanel={setPanel}
              onShortcuts={() => setShortcuts(true)}
            />
          </Suspense>
        </Drawer>

        <Box sx={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", mr: { md: ask.open ? `${ASK_WIDTH}px` : 0 } }}>
          <Box component="main" id="main" tabIndex={-1} sx={{ flex: 1, minWidth: 0, px: { xs: 2, sm: 3 }, pt: { xs: 2, sm: 2.5 }, pb: { xs: 2, sm: 2.5 }, outline: "none" }}>
            <Box sx={{ maxWidth: 1440, mx: "auto" }}>{children}</Box>
          </Box>
          <Ticker />
        </Box>
      </Box>

      <Drawer anchor="right" open={panel !== null} onClose={() => setPanel(null)} slotProps={{ paper: { sx: { width: { xs: "100%", sm: panel === "apps" ? 640 : 440 }, p: { xs: 2, sm: 2.5 }, borderLeft: 1, borderColor: "divider" } } }}>
        <Box sx={{ display: "flex", alignItems: "center", mb: 2 }}>
          <Typography component="h2" sx={{ fontWeight: 600, fontSize: "1.0625rem", flex: 1 }}>
            {panel ? PANEL_TITLES[panel] : ""}
          </Typography>
          <IconButton aria-label="Close" onClick={() => setPanel(null)} sx={iconBtnSx}>
            <X size={18} />
          </IconButton>
        </Box>
        {panel === "notifications" ? <NotificationFeed limit={20} onNavigate={() => setPanel(null)} /> : panel === "apps" ? <AppsPanel /> : null}
      </Drawer>
      <AskPanel />
      <CriticalToasts />
      <ShortcutsDialog open={shortcuts} onClose={() => setShortcuts(false)} />
      {/* Settings and the global keys read the URL, which needs a Suspense boundary */}
      <Suspense fallback={null}>
        <SettingsModal />
        <GlobalKeys onShortcuts={() => setShortcuts(true)} />
      </Suspense>
    </Box>
  );
}
