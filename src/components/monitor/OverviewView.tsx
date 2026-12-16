"use client";

// Cloudflare-style Overview: KPI summary row, clean time-series area/bar charts
// (replacing knobs and jog wheel), a grid of one card per registry system
// (status pill, error rate, queue depth, last commit), and an active-alerts rail.
import Link from "next/link";
import { Box, Button, Chip, Typography, useTheme } from "@mui/material";
import { ArrowUpRight, CheckCircle2, ChevronRight, GitCommitHorizontal } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { GROUP_LABELS, GROUP_ORDER, systemName } from "@/lib/labels";
import { hmIst, relative } from "@/lib/time";
import { useNow } from "@/hooks/useNow";
import { useElementWidth } from "@/hooks/useElementWidth";
import { useBoards } from "@/providers/OverviewProvider";
import { MONO_STACK } from "@/providers/MuiProvider";
import type { Alert, Overview, OverviewRange, Pipeline, System, SystemGroup, TelemetryPoint } from "@/types/control";
import { HealthLabel, SeverityChip, StatusDot } from "@/components/common/Health";
import { Markdown } from "@/components/common/Markdown";
import { Panel } from "@/components/common/Panel";
import { EmptyNote } from "@/components/common/AsyncView";
import type { Mark } from "@/components/knob/JogWheel";
import { MonitorFrame, WallSkeleton } from "./MonitorFrame";

/** Outages today, as marks for TelemetryView's timeline. */
export function outageMarks(o: Overview): Mark[] {
  const day = o.asOf.slice(0, 10);
  const seen = new Set<string>();
  const out: Mark[] = [];
  const add = (name: string, from: string, to: string | null) => {
    if (!from.startsWith(day) || seen.has(from)) return;
    seen.add(from);
    out.push({ from: Date.parse(from), to: to ? Date.parse(to) : Date.parse(o.asOf), label: `${name} ${hmIst(from)}–${to ? hmIst(to) : "now"}` });
  };
  for (const s of o.streaks) if (s.lastOutage) add(s.name.toUpperCase(), s.lastOutage.from, s.lastOutage.to);
  if (o.uptime.lastOutage) add("STACK", o.uptime.lastOutage.from, o.uptime.lastOutage.to);
  return out;
}

function queueDepthOf(s: System): number | null {
  if (s.queues?.length) return s.queues.reduce((sum, q) => sum + q.pending, 0);
  const waiting = s.metrics.find((m) => m.label.toLowerCase().startsWith("waiting"));
  if (waiting && /^\d+$/.test(waiting.value)) return Number(waiting.value);
  return null;
}

function niceMax(n: number) {
  if (n <= 4) return 4;
  const step = Math.pow(10, Math.floor(Math.log10(n)));
  return Math.ceil(n / (step / 2)) * (step / 2);
}

function AreaBarTelemetryChart({ points, range }: { points: TelemetryPoint[]; range: OverviewRange }) {
  const theme = useTheme();
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const gradId = useId().replace(/:/g, "");

  const W = Math.max(300, width);
  const H = 220;
  const M = { left: 36, right: 12, top: 16, bottom: 26 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;

  const data = points.length ? points : [{ at: new Date().toISOString(), storiesIn: 0, errors: 0, feedPolls: 0 }];
  const maxVal = niceMax(Math.max(...data.map((p) => Math.max(p.storiesIn, p.errors)), 1));
  const bw = plotW / Math.max(1, data.length);
  const xAt = (i: number) => M.left + i * bw;
  const yAt = (v: number) => M.top + plotH - (v / maxVal) * plotH;

  let linePath = "";
  let areaPath = "";
  if (data.length === 1) {
    const y0 = yAt(data[0].storiesIn);
    linePath = `M ${M.left} ${y0} L ${W - M.right} ${y0}`;
    areaPath = `${linePath} L ${W - M.right} ${yAt(0)} L ${M.left} ${yAt(0)} Z`;
  } else {
    data.forEach((p, i) => {
      const cx = xAt(i) + bw / 2;
      const cy = yAt(p.storiesIn);
      linePath += `${i === 0 ? "M" : "L"} ${cx.toFixed(1)} ${cy.toFixed(1)} `;
    });
    const firstX = xAt(0) + bw / 2;
    const lastX = xAt(data.length - 1) + bw / 2;
    areaPath = `${linePath} L ${lastX.toFixed(1)} ${yAt(0)} L ${firstX.toFixed(1)} ${yAt(0)} Z`;
  }

  const brand = theme.palette.primary.main;
  const orange = "#F6821F";
  const line = theme.palette.divider;
  const dim = theme.palette.text.secondary;

  const tickIndexes = data.length <= 6 ? data.map((_, i) => i) : [0, Math.floor(data.length * 0.25), Math.floor(data.length * 0.5), Math.floor(data.length * 0.75), data.length - 1];
  const hoverPt = hover !== null ? data[hover] : null;

  return (
    <Box>
      <Box sx={{ display: "flex", alignItems: "center", gap: 2, flexWrap: "wrap", mb: 1, fontSize: "0.75rem", color: "text.secondary" }}>
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
          <Box component="span" sx={{ width: 10, height: 3, bgcolor: brand, borderRadius: 1 }} />
          Stories / Throughput
        </Box>
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
          <Box component="span" sx={{ width: 8, height: 8, bgcolor: orange, borderRadius: "2px" }} />
          Errors
        </Box>
        <Typography variant="caption" color="text.secondary" sx={{ ml: "auto" }}>
          Window: {range}
        </Typography>
      </Box>

      <Box ref={ref} sx={{ position: "relative", width: "100%" }}>
        <svg
          width={W}
          height={H}
          role="img"
          aria-label={`Time-series throughput and error chart over ${range}`}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const idx = Math.floor(((e.clientX - rect.left - M.left) / plotW) * data.length);
            setHover(idx >= 0 && idx < data.length ? idx : null);
          }}
          onPointerLeave={() => setHover(null)}
          style={{ display: "block", maxWidth: "100%" }}
        >
          <defs>
            <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={brand} stopOpacity="0.22" />
              <stop offset="100%" stopColor={brand} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {[0, 0.5, 1].map((frac) => {
            const val = Math.round(maxVal * frac);
            const yy = yAt(val);
            return (
              <g key={frac}>
                <line x1={M.left} x2={W - M.right} y1={yy} y2={yy} stroke={line} strokeDasharray={frac > 0 ? "3 3" : undefined} />
                <text x={M.left - 8} y={yy + 4} textAnchor="end" fill={dim} style={{ fontFamily: MONO_STACK, fontSize: 10 }}>
                  {val}
                </text>
              </g>
            );
          })}

          <path d={areaPath} fill={`url(#${gradId})`} />
          <path d={linePath} fill="none" stroke={brand} strokeWidth={2} strokeLinejoin="round" />

          {data.map((p, i) =>
            p.errors > 0 ? (
              <rect
                key={`${p.at}-${i}`}
                x={xAt(i) + Math.max(1, bw * 0.22)}
                y={yAt(p.errors)}
                width={Math.max(3, bw * 0.56)}
                height={Math.max(2, yAt(0) - yAt(p.errors))}
                rx={2}
                fill={orange}
              />
            ) : null,
          )}

          {tickIndexes.map((idx) => {
            const pt = data[idx];
            if (!pt) return null;
            const cx = xAt(idx) + bw / 2;
            const label = range === "7d" ? pt.at.slice(5, 10) : hmIst(pt.at);
            return (
              <text key={`${idx}-${pt.at}`} x={cx} y={H - 6} textAnchor="middle" fill={dim} style={{ fontFamily: MONO_STACK, fontSize: 10 }}>
                {label}
              </text>
            );
          })}

          {hover !== null ? (
            <line x1={xAt(hover) + bw / 2} x2={xAt(hover) + bw / 2} y1={M.top} y2={yAt(0)} stroke={theme.palette.text.secondary} strokeDasharray="2 2" />
          ) : null}
        </svg>

        {hoverPt && hover !== null ? (
          <Box
            aria-hidden
            sx={{
              position: "absolute",
              top: 6,
              left: Math.min(Math.max(8, xAt(hover) + 12), Math.max(8, W - 156)),
              width: 146,
              p: 1,
              bgcolor: "background.paper",
              border: 1,
              borderColor: "divider",
              borderRadius: "6px",
              boxShadow: "0 4px 12px rgba(17, 24, 39, 0.08)",
              fontFamily: MONO_STACK,
              fontSize: "0.75rem",
              pointerEvents: "none",
            }}
          >
            <Box sx={{ fontWeight: 600, mb: 0.25 }}>{range === "7d" ? `${hoverPt.at.slice(5, 10)} ${hmIst(hoverPt.at)}` : hmIst(hoverPt.at)}</Box>
            <Box sx={{ color: "primary.main" }}>{hoverPt.storiesIn} stories</Box>
            <Box sx={{ color: hoverPt.errors ? "#F6821F" : "text.secondary" }}>{hoverPt.errors} errors</Box>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

function SystemLoadBarChart({ systems, range }: { systems: System[]; range: OverviewRange }) {
  const ranked = useMemo(() => {
    const withSignal = systems
      .map((s) => ({ id: s.id, name: s.name, errors: s.errorsInRange ?? 0, queue: queueDepthOf(s) ?? 0, health: s.health }))
      .sort((a, b) => b.errors + b.queue - (a.errors + a.queue));
    return withSignal.slice(0, 6);
  }, [systems]);

  const maxBar = Math.max(1, ...ranked.map((r) => Math.max(r.errors, r.queue)));

  return (
    <Box sx={{ display: "grid", gap: 1.25 }}>
      <Box sx={{ display: "flex", alignItems: "center", gap: 2, fontSize: "0.75rem", color: "text.secondary" }}>
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
          <Box component="span" sx={{ width: 8, height: 8, bgcolor: "#F6821F", borderRadius: "2px" }} />
          Errors ({range})
        </Box>
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
          <Box component="span" sx={{ width: 8, height: 8, bgcolor: "primary.main", borderRadius: "2px" }} />
          Queue pending
        </Box>
      </Box>
      {ranked.map((r) => (
        <Box key={r.id} sx={{ display: "grid", gap: 0.4 }}>
          <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "0.75rem" }}>
            <Box component={Link} href={`/systems/${r.id}`} sx={{ color: "text.primary", fontWeight: 500, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 0.75, "&:hover": { color: "primary.main" } }}>
              <StatusDot health={r.health} size={7} />
              {r.name}
            </Box>
            <Box sx={{ fontFamily: MONO_STACK, color: "text.secondary", fontSize: "0.75rem" }}>
              {r.errors} err · {r.queue} q
            </Box>
          </Box>
          <Box sx={{ display: "grid", gap: "3px" }}>
            <Box sx={{ height: 5, borderRadius: "999px", bgcolor: "background.default", overflow: "hidden" }}>
              <Box sx={{ height: "100%", width: `${Math.min(100, (r.errors / maxBar) * 100)}%`, bgcolor: "#F6821F", borderRadius: "999px" }} />
            </Box>
            <Box sx={{ height: 5, borderRadius: "999px", bgcolor: "background.default", overflow: "hidden" }}>
              <Box sx={{ height: "100%", width: `${Math.min(100, (r.queue / maxBar) * 100)}%`, bgcolor: "primary.main", borderRadius: "999px" }} />
            </Box>
          </Box>
        </Box>
      ))}
    </Box>
  );
}

function SystemCard({ s, now, range }: { s: System; now: number; range: OverviewRange }) {
  const queue = queueDepthOf(s);
  const errors = s.errorsInRange ?? 0;
  const errDisplay = errors > 0 ? `${errors} (${s.errorRatePerHour ?? 0}/hr)` : `0 (${range})`;
  return (
    <Box
      component={Link}
      href={`/systems/${s.id}`}
      sx={{
        display: "flex",
        flexDirection: "column",
        gap: 1.25,
        p: 1.75,
        border: 1,
        borderColor: "divider",
        borderRadius: "8px",
        bgcolor: "background.paper",
        color: "text.primary",
        textDecoration: "none",
        boxShadow: "0 1px 2px rgba(17, 24, 39, 0.03)",
        transition: "border-color 140ms, box-shadow 140ms",
        "&:hover": { borderColor: "primary.main", boxShadow: "0 4px 12px rgba(0, 81, 195, 0.08)" },
      }}
    >
      <Box sx={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 1 }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography sx={{ fontWeight: 600, fontSize: "0.875rem", lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {s.name}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={s.where}>
            {s.group} · {s.where}
          </Typography>
        </Box>
        <HealthLabel health={s.health} size="caption" />
      </Box>

      <Typography variant="caption" color="text.secondary" sx={{ minHeight: 32, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }} title={s.summary}>
        {s.summary}
      </Typography>

      <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1, pt: 1, borderTop: 1, borderColor: "divider" }}>
        <Box>
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", fontSize: "0.6875rem" }}>
            Error rate
          </Typography>
          <Typography sx={{ fontFamily: MONO_STACK, fontSize: "0.8125rem", fontWeight: 600, color: errors > 0 ? "#F6821F" : "text.primary" }}>
            {errDisplay}
          </Typography>
        </Box>
        <Box>
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", fontSize: "0.6875rem" }}>
            Queue depth
          </Typography>
          <Typography sx={{ fontFamily: MONO_STACK, fontSize: "0.8125rem", fontWeight: 600 }}>
            {queue === null ? "—" : `${queue} pending`}
          </Typography>
        </Box>
      </Box>

      <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, pt: 1, borderTop: 1, borderColor: "divider", color: "text.secondary", minWidth: 0 }}>
        <GitCommitHorizontal size={14} aria-hidden style={{ flexShrink: 0 }} />
        {s.lastCommit ? (
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography variant="caption" sx={{ display: "block", color: "text.primary", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={s.lastCommit.summary}>
              {s.lastCommit.summary}
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ fontFamily: MONO_STACK, fontSize: "0.6875rem" }}>
              {s.lastCommit.ref ? s.lastCommit.ref.slice(0, 7) : "git"} · {relative(s.lastCommit.at, now)}
            </Typography>
          </Box>
        ) : (
          <Typography variant="caption" color="text.secondary" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            No recent commit
          </Typography>
        )}
      </Box>
    </Box>
  );
}

function ActiveAlertsRail({ o, now }: { o: Overview; now: number }) {
  const alerts: Alert[] = o.activeAlerts ?? [];
  return (
    <Box sx={{ display: "grid", gap: 2, alignContent: "start" }}>
      <Panel
        title={`Active Alerts (${alerts.length})`}
        id="active-alerts"
        action={
          <Button component={Link} href="/alerts" size="small" endIcon={<ArrowUpRight size={14} />} sx={{ minHeight: 28 }}>
            View all
          </Button>
        }
      >
        {alerts.length ? (
          <Box component="ul" sx={{ listStyle: "none", m: 0, p: 0, display: "grid", gap: 1.25 }}>
            {alerts.slice(0, 8).map((a) => (
              <Box
                component="li"
                key={a.id}
                sx={{
                  p: 1.25,
                  border: 1,
                  borderColor: "divider",
                  borderRadius: "6px",
                  bgcolor: "background.default",
                }}
              >
                <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1, mb: 0.5 }}>
                  <SeverityChip severity={a.severity} />
                  <Typography variant="caption" color="text.secondary" sx={{ fontFamily: MONO_STACK }}>
                    {relative(a.firedAt, now)}
                  </Typography>
                </Box>
                <Box component={Link} href={`/alerts?id=${encodeURIComponent(a.id)}`} sx={{ display: "block", color: "text.primary", fontWeight: 600, fontSize: "0.8125rem", textDecoration: "none", "&:hover": { color: "primary.main" } }}>
                  {a.title}
                </Box>
                <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, mt: 0.75 }}>
                  {a.systems.map((sysId) => (
                    <Chip key={sysId} label={systemName(sysId)} size="small" variant="outlined" sx={{ height: 20, fontSize: "0.6875rem" }} />
                  ))}
                  {a.state === "acked" ? <Chip label="Acked" size="small" sx={{ height: 20, fontSize: "0.6875rem" }} /> : null}
                </Box>
              </Box>
            ))}
          </Box>
        ) : (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, py: 2, color: "success.main" }}>
            <CheckCircle2 size={18} aria-hidden />
            <Typography variant="body2" sx={{ fontWeight: 500, color: "text.primary" }}>
              No active alerts. All watched rules are clear.
            </Typography>
          </Box>
        )}
      </Panel>

      <Panel
        title="Pipelines"
        id="rail-pipelines"
        action={
          <Button component={Link} href="/pipelines" size="small" endIcon={<ChevronRight size={14} />} sx={{ minHeight: 28 }}>
            Details
          </Button>
        }
      >
        <Box sx={{ display: "grid", gap: 1.25 }}>
          {o.pipelines.map((p: Pipeline) => (
            <Box key={p.id} sx={{ pb: 1, "& + &": { borderTop: 1, borderColor: "divider", pt: 1 } }}>
              <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1, mb: 0.5 }}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {p.name}
                </Typography>
                <HealthLabel health={p.health} size="caption" />
              </Box>
              <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                {p.stages.map((st) => (
                  <Box key={st.id} sx={{ display: "inline-flex", alignItems: "center", gap: 0.5, fontSize: "0.75rem", color: "text.secondary" }}>
                    <StatusDot health={st.health} size={6} />
                    <span>{st.label}</span>
                    <Box component="span" sx={{ fontFamily: MONO_STACK, fontWeight: 600, color: "text.primary" }}>
                      {st.count}
                    </Box>
                  </Box>
                ))}
              </Box>
            </Box>
          ))}
        </Box>
      </Panel>

      {o.fixes.length ? (
        <Panel title="Priority Fixes" id="rail-fixes">
          <Box component="ol" sx={{ listStyle: "none", m: 0, p: 0, display: "grid", gap: 1 }}>
            {o.fixes.slice(0, 4).map((f) => (
              <Box component="li" key={f.id} sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
                <Box sx={{ width: 20, height: 20, borderRadius: "4px", bgcolor: "#EFF6FF", color: "primary.main", fontFamily: MONO_STACK, fontSize: "0.75rem", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, mt: 0.25 }}>
                  {f.rank}
                </Box>
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {f.title}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {f.impact}
                  </Typography>
                </Box>
              </Box>
            ))}
          </Box>
        </Panel>
      ) : null}
    </Box>
  );
}

export default function OverviewView() {
  const { live, timeRange, searchQuery } = useBoards();
  const { reload } = live;
  const now = useNow();
  const [groupFilter, setGroupFilter] = useState<"all" | SystemGroup>("all");

  // Keep Overview fresh every 10s while visible
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, 10_000);
    return () => window.clearInterval(id);
  }, [reload]);

  return (
    <MonitorFrame title="Overview" header={false} skeleton={<WallSkeleton />}>
      {(o) => {
        const range = o.range ?? timeRange;
        const q = searchQuery.trim().toLowerCase();
        const filteredSystems = o.systems.filter((s) => {
          if (groupFilter !== "all" && s.group !== groupFilter) return false;
          if (!q) return true;
          return s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q) || s.where.toLowerCase().includes(q) || s.summary.toLowerCase().includes(q);
        });
        const totalErrors = o.systems.reduce((sum, s) => sum + (s.errorsInRange ?? 0), 0);
        const totalQueue = o.systems.reduce((sum, s) => sum + (queueDepthOf(s) ?? 0), 0);
        const upCount = o.systems.filter((s) => s.health === "ok").length;

        return (
          <Box sx={{ display: "grid", gap: 2 }}>
            {/* Top summary header & KPI cards */}
            <Box sx={{ display: "flex", alignItems: { xs: "flex-start", sm: "center" }, justifyContent: "space-between", flexWrap: "wrap", gap: 1.5 }}>
              <Box>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1.25, flexWrap: "wrap" }}>
                  <Typography component="h1" sx={{ fontSize: "1.375rem", fontWeight: 700, letterSpacing: "-0.015em" }}>
                    {o.headline}
                  </Typography>
                  <HealthLabel health={o.health} />
                </Box>
                <Box sx={{ mt: 0.25, color: "text.secondary" }}>
                  <Markdown text={o.aiSummary.text} />
                </Box>
              </Box>
            </Box>

            <Box sx={{ display: "grid", gap: 1.5, gridTemplateColumns: { xs: "repeat(2, minmax(0, 1fr))", sm: "repeat(4, minmax(0, 1fr))" } }}>
              {[
                { label: "Systems Healthy", value: `${upCount} / ${o.systems.length}`, accent: "success.main" },
                { label: `Errors (${range})`, value: String(totalErrors), accent: totalErrors > 0 ? "#F6821F" : "text.primary" },
                { label: "Queue Depth", value: `${totalQueue} pending`, accent: totalQueue > 0 ? "primary.main" : "text.primary" },
                { label: "Open Alerts", value: `${o.counts.openAlerts} open · ${o.counts.openIncidents} inc`, accent: o.counts.openAlerts > 0 ? "error.main" : "text.primary" },
              ].map((kpi) => (
                <Box
                  key={kpi.label}
                  sx={{
                    p: 1.75,
                    border: 1,
                    borderColor: "divider",
                    borderRadius: "8px",
                    bgcolor: "background.paper",
                    boxShadow: "0 1px 2px rgba(17, 24, 39, 0.03)",
                  }}
                >
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600, display: "block" }}>
                    {kpi.label}
                  </Typography>
                  <Typography sx={{ fontFamily: MONO_STACK, fontSize: "1.375rem", fontWeight: 600, color: kpi.accent, mt: 0.25 }}>
                    {kpi.value}
                  </Typography>
                </Box>
              ))}
            </Box>

            {/* Main 2-column workspace: left charts + system cards, right active-alerts rail */}
            <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", xl: "minmax(0, 1fr) 340px" }, alignItems: "start" }}>
              <Box sx={{ display: "grid", gap: 2, minWidth: 0 }}>
                {/* Clean time-series area/bar charts */}
                <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", lg: "minmax(0, 1.5fr) minmax(0, 1fr)" } }}>
                  <Panel
                    title="Throughput & Errors"
                    id="overview-telemetry"
                    action={
                      <Button component={Link} href="/telemetry" size="small" endIcon={<ArrowUpRight size={14} />} sx={{ minHeight: 28 }}>
                        Telemetry
                      </Button>
                    }
                  >
                    <AreaBarTelemetryChart points={o.telemetry} range={range} />
                  </Panel>
                  <Panel
                    title="Errors & Queue Load"
                    id="overview-load"
                    action={
                      <Button component={Link} href="/logs" size="small" endIcon={<ArrowUpRight size={14} />} sx={{ minHeight: 28 }}>
                        Logs
                      </Button>
                    }
                  >
                    <SystemLoadBarChart systems={o.systems} range={range} />
                  </Panel>
                </Box>

                {/* Registry System Cards */}
                <Box sx={{ display: "grid", gap: 1.5 }}>
                  <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 1 }}>
                    <Typography component="h2" sx={{ fontSize: "1rem", fontWeight: 600 }}>
                      Monitored Systems ({filteredSystems.length})
                    </Typography>
                    <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                      <Chip
                        label={`All (${o.systems.length})`}
                        size="small"
                        onClick={() => setGroupFilter("all")}
                        color={groupFilter === "all" ? "primary" : "default"}
                        variant={groupFilter === "all" ? "filled" : "outlined"}
                      />
                      {GROUP_ORDER.map((g) => (
                        <Chip
                          key={g}
                          label={GROUP_LABELS[g].split(" (")[0]}
                          size="small"
                          onClick={() => setGroupFilter(g)}
                          color={groupFilter === g ? "primary" : "default"}
                          variant={groupFilter === g ? "filled" : "outlined"}
                        />
                      ))}
                    </Box>
                  </Box>

                  {filteredSystems.length ? (
                    <Box sx={{ display: "grid", gap: 1.5, gridTemplateColumns: { xs: "1fr", sm: "repeat(2, minmax(0, 1fr))", lg: "repeat(3, minmax(0, 1fr))" } }}>
                      {filteredSystems.map((s) => (
                        <SystemCard key={s.id} s={s} now={now} range={range} />
                      ))}
                    </Box>
                  ) : (
                    <EmptyNote>No systems match &ldquo;{searchQuery}&rdquo;.</EmptyNote>
                  )}
                </Box>
              </Box>

              {/* Active-alerts rail */}
              <ActiveAlertsRail o={o} now={now} />
            </Box>
          </Box>
        );
      }}
    </MonitorFrame>
  );
}
