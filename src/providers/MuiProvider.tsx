"use client";

// Light-first Cloudflare-inspired theme with optional dark mode.
// White cards (#FFFFFF) on #F9FAFB canvas, 1px #E5E7EB borders, Inter/system font,
// tabular numbers, Cloudflare Blue (#0051C3) and Orange (#F6821F) accents,
// and green/amber/red status dots.
import React, { createContext, ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { CssBaseline, ThemeProvider, createTheme } from "@mui/material";

type ThemeMode = "light" | "dark";
export type ThemeChoice = ThemeMode | "system";
export type Density = "comfortable" | "compact";

interface Appearance {
  mode: ThemeMode; // what is on screen
  theme: ThemeChoice; // what the person chose
  density: Density;
  setTheme: (t: ThemeChoice) => void;
  setDensity: (d: Density) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<Appearance>({
  mode: "light",
  theme: "light",
  density: "comfortable",
  setTheme: () => {},
  setDensity: () => {},
  toggleTheme: () => {},
});

export const useThemeMode = () => useContext(ThemeContext);

const CACHE_KEY = "sentry.appearance";

export const FONT_STACK = 'var(--font-ui), "Inter", var(--font-devanagari), system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
export const DISPLAY_STACK = FONT_STACK;
export const MONO_STACK = 'var(--font-mono), ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export const TOKENS = {
  light: {
    ground: "#F9FAFB",
    panel: "#FFFFFF",
    raised: "#F3F4F6",
    screen: "#F9FAFB",
    bezel: "#D1D5DB",
    line: "#E5E7EB",
    grid: "transparent",
    ink: "#111827",
    dim: "#6B7280",
    brand: "#0051C3",
    accent: "#F6821F",
    ok: "#16A34A",
    warn: "#D97706",
    red: "#DC2626",
    onState: "#FFFFFF",
  },
  dark: {
    ground: "#0F172A",
    panel: "#1E293B",
    raised: "#273549",
    screen: "#0F172A",
    bezel: "#334155",
    line: "#334155",
    grid: "transparent",
    ink: "#F8FAFC",
    dim: "#94A3B8",
    brand: "#3B82F6",
    accent: "#F6821F",
    ok: "#22C55E",
    warn: "#F59E0B",
    red: "#EF4444",
    onState: "#FFFFFF",
  },
} as const;

export type Tokens = (typeof TOKENS)[ThemeMode];

export default function MuiProvider({ children }: { children: ReactNode }) {
  // Light-first default; saved local preference or user preference overrides once loaded
  const [theme, setThemeState] = useState<ThemeChoice>("light");
  const [density, setDensityState] = useState<Density>("comfortable");
  const [systemDark, setSystemDark] = useState(false);

  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- restore the cached appearance after hydration */
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as { theme?: ThemeChoice; density?: Density } | null;
      if (saved?.theme === "light" || saved?.theme === "dark" || saved?.theme === "system") setThemeState(saved.theme);
      if (saved?.density === "compact" || saved?.density === "comfortable") setDensityState(saved.density);
    } catch {
      // Storage blocked; stay on light-first defaults
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(mq.matches);
    /* eslint-enable react-hooks/set-state-in-effect */
    const on = () => setSystemDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  const cache = (next: { theme: ThemeChoice; density: Density }) => {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(next));
    } catch {
      // Storage blocked; the choice lasts for this visit only
    }
  };
  const setTheme = (t: ThemeChoice) => {
    setThemeState(t);
    cache({ theme: t, density });
  };
  const setDensity = (d: Density) => {
    setDensityState(d);
    cache({ theme, density: d });
  };
  const mode: ThemeMode = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const toggleTheme = () => setTheme(mode === "light" ? "dark" : "light");

  const muiTheme = useMemo(() => {
    const t = TOKENS[mode];
    return createTheme({
      palette: {
        mode,
        primary: { main: t.brand, contrastText: t.onState },
        secondary: { main: t.accent, contrastText: "#FFFFFF" },
        background: { default: t.ground, paper: t.panel },
        text: { primary: t.ink, secondary: t.dim },
        divider: t.line,
        warning: { main: t.warn, contrastText: t.onState },
        success: { main: t.ok, contrastText: t.onState },
        error: { main: t.red, contrastText: t.onState },
        action: {
          selected: mode === "light" ? "#EFF6FF" : "rgba(59, 130, 246, 0.16)",
          hover: mode === "light" ? "#F3F4F6" : "rgba(148, 163, 184, 0.08)",
        },
      },
      shape: { borderRadius: 8 },
      spacing: density === "compact" ? 6 : 8,
      typography: {
        fontFamily: FONT_STACK,
        fontSize: 13,
        h1: { fontWeight: 600, letterSpacing: "-0.015em" },
        h2: { fontWeight: 600, letterSpacing: "-0.01em" },
        body1: { fontSize: "0.875rem", lineHeight: 1.5 },
        body2: { fontSize: "0.8125rem", lineHeight: 1.5 },
        button: { fontSize: "0.8125rem", fontWeight: 600 },
      },
      components: {
        MuiCssBaseline: {
          styleOverrides: {
            ":root": {
              "--focus-ring": t.brand,
              "--ops-ground": t.ground,
              "--ops-panel": t.panel,
              "--ops-raised": t.raised,
              "--ops-screen": t.screen,
              "--ops-bezel": t.bezel,
              "--ops-scan": "none",
              "--ops-line": t.line,
              "--ops-grid": t.grid,
              "--ops-ink": t.ink,
              "--ops-dim": t.dim,
              "--ops-brand": t.brand,
              "--ops-accent": t.accent,
              "--ops-ok": t.ok,
              "--ops-warn": t.warn,
              "--ops-red": t.red,
              colorScheme: mode,
            },
            body: {
              backgroundColor: t.ground,
              color: t.ink,
              fontVariantNumeric: "tabular-nums",
            },
          },
        },
        MuiTypography: { styleOverrides: { root: { marginBottom: 0 } } },
        MuiButton: {
          defaultProps: { disableElevation: true },
          styleOverrides: {
            root: { borderRadius: 6, textTransform: "none", minHeight: 34, fontSize: "0.8125rem", fontWeight: 600 },
            outlined: { borderColor: t.line, color: t.ink, backgroundColor: t.panel, "&:hover": { borderColor: t.brand, backgroundColor: t.raised } },
            text: { color: t.ink },
          },
        },
        MuiIconButton: { styleOverrides: { root: { color: t.ink } } },
        MuiInputBase: { styleOverrides: { root: { fontSize: "0.875rem" } } },
        MuiOutlinedInput: { styleOverrides: { root: { borderRadius: 6, backgroundColor: t.panel }, notchedOutline: { borderColor: t.line } } },
        MuiPaper: { styleOverrides: { root: { borderRadius: 8, backgroundImage: "none" } } },
        MuiDrawer: { styleOverrides: { paper: { borderRadius: 0, backgroundColor: t.panel } } },
        MuiPopover: { styleOverrides: { paper: { boxShadow: "0 10px 25px rgba(17, 24, 39, 0.08)", border: `1px solid ${t.line}` } } },
        MuiMenu: { styleOverrides: { paper: { boxShadow: "0 10px 25px rgba(17, 24, 39, 0.08)", borderRadius: 8, border: `1px solid ${t.line}` } } },
        MuiDialog: { styleOverrides: { paper: { boxShadow: "0 16px 40px rgba(17, 24, 39, 0.14)", border: `1px solid ${t.line}` } } },
        MuiTooltip: { styleOverrides: { tooltip: { fontSize: "0.75rem", backgroundColor: mode === "light" ? "#111827" : t.raised, color: "#FFFFFF", border: `1px solid ${t.line}` } } },
        MuiTab: { styleOverrides: { root: { textTransform: "none", fontWeight: 600, minHeight: 42, color: t.dim, "&.Mui-selected": { color: t.brand } } } },
        MuiTabs: { styleOverrides: { root: { minHeight: 42 }, indicator: { backgroundColor: t.brand, height: 2 } } },
        MuiChip: { styleOverrides: { root: { borderRadius: 6, fontWeight: 500 }, outlined: { borderColor: t.line } } },
        MuiTableCell: { styleOverrides: { root: { borderColor: t.line, fontVariantNumeric: "tabular-nums" }, head: { color: t.dim, fontWeight: 600, fontSize: "0.75rem", textTransform: "uppercase", letterSpacing: "0.04em" } } },
        MuiSkeleton: { styleOverrides: { root: { backgroundColor: t.raised } } },
      },
    });
  }, [mode, density]);

  return (
    <ThemeContext.Provider value={{ mode, theme, density, setTheme, setDensity, toggleTheme }}>
      <ThemeProvider theme={muiTheme}>
        <CssBaseline />
        {children}
      </ThemeProvider>
    </ThemeContext.Provider>
  );
}
