"use client";

// Newsroom figures from the Assignment desk (Samvadia): stories per day, district and reporter, senders we
// cannot name, busy hours, approvals, and how fast the system answers. Owners and admins only.
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Box, InputAdornment, TextField, Typography } from "@mui/material";
import { Search } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { getAnalytics } from "@/lib/api";
import { dayLabel } from "@/lib/time";
import { useApi } from "@/hooks/useApi";
import type { Analytics, AnalyticsDay, AnalyticsDistrict, AnalyticsReporter, AnalyticsSpeed } from "@/types/analytics";
import { useSession } from "@/providers/SessionProvider";
import { PageHeader, RelTime, Section, Stat } from "@/components/common/Bits";
import { AsyncView, EmptyNote, LoadingRows } from "@/components/common/AsyncView";
import { DataTable, type Column } from "./DataTable";
import { HoursChart } from "./HoursChart";

const REFRESH_MS = 5 * 60_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE: Record<string, string> = { whatsapp: "WhatsApp", outlook: "Outlook", portal: "Portal" };
const num = (n: number) => n.toLocaleString("en-IN");
const pct = (part: number, all: number) => (all ? `${Math.round((part / all) * 100)}%` : "–");
const total = <T,>(rows: T[], f: (r: T) => number) => rows.reduce((n, r) => n + f(r), 0);
const size = (b: number | null) => (b === null ? "not known" : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

function PerDay({ a, portal }: { a: Analytics; portal: boolean }) {
  const columns: Column<AnalyticsDay>[] = [
    { key: "date", label: "Day", text: true, value: (d) => d.date, show: (d) => `${dayLabel(d.date)}${d.date === a.today ? " (so far)" : ""}` },
    { key: "stories", label: "Stories", value: (d) => d.stories },
    { key: "whatsapp", label: "WhatsApp", value: (d) => d.whatsapp },
    { key: "outlook", label: "Outlook", value: (d) => d.outlook },
    ...(portal ? [{ key: "portal", label: "Portal", value: (d: AnalyticsDay) => d.portal }] : []),
    { key: "reporters", label: "Reporters who sent", value: (d) => d.reporters },
    { key: "unmatched", label: "Sender not matched", value: (d) => d.unmatched },
    { key: "known", label: "District known", value: (d) => d.districtKnown, show: (d) => `${num(d.districtKnown)} (${pct(d.districtKnown, d.stories)})` },
    { key: "approved", label: "Approved that day", value: (d) => d.approved },
  ];
  return <DataTable label="Stories per day" columns={columns} rows={a.days} rowKey={(d) => d.date} maxHeight={420} />;
}

function PerDistrict({ a, today }: { a: Analytics; today: boolean }) {
  const columns: Column<AnalyticsDistrict>[] = [
    { key: "name", label: "District", text: true, value: (d) => d.name ?? "District not known yet" },
    { key: "stories", label: "Stories", value: (d) => d.stories },
    ...(today ? [{ key: "today", label: "Today", value: (d: AnalyticsDistrict) => d.today }] : []),
    { key: "reporters", label: "Reporters", value: (d) => d.reporters },
    { key: "approved", label: "Approved", value: (d) => d.approved },
  ];
  return (
    <>
      {a.districts.length ? <DataTable label="Stories per district" columns={columns} rows={a.districts} rowKey={(d) => d.name ?? "-"} maxHeight={690} last={(d) => d.name === null} /> : <EmptyNote>No stories on these days.</EmptyNote>}
      {a.emptyDistricts.length ? (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
          <Box component="span" sx={{ color: "text.primary", fontWeight: 600 }}>No story: </Box>
          {a.emptyDistricts.join(", ")}.
        </Typography>
      ) : null}
    </>
  );
}

function PerReporter({ a, today, portal }: { a: Analytics; today: boolean; portal: boolean }) {
  const [q, setQ] = useState("");
  const find = useDeferredValue(q).trim().toLowerCase();
  const rows = find ? a.reporters.filter((r) => [r.name, r.code, r.mostlyFrom ?? ""].some((s) => s.toLowerCase().includes(find))) : a.reporters;
  const columns: Column<AnalyticsReporter>[] = [
    { key: "name", label: "Reporter", text: true, value: (r) => r.name },
    { key: "code", label: "Code", text: true, value: (r) => r.code },
    { key: "stories", label: "Stories", value: (r) => r.stories },
    ...(today ? [{ key: "today", label: "Today", value: (r: AnalyticsReporter) => r.today }] : []),
    { key: "days", label: "Days active", value: (r) => r.daysActive },
    { key: "whatsapp", label: "WhatsApp", value: (r) => r.whatsapp },
    { key: "outlook", label: "Outlook", value: (r) => r.outlook },
    ...(portal ? [{ key: "portal", label: "Portal", value: (r: AnalyticsReporter) => r.portal }] : []),
    { key: "files", label: "With files", value: (r) => r.withFiles },
    { key: "from", label: "Mostly from", text: true, value: (r) => r.mostlyFrom, show: (r) => r.mostlyFrom ?? "not known" },
  ];
  return (
    <>
      <Box sx={{ display: "flex", gap: 1.5, alignItems: "center", flexWrap: "wrap", mb: 1.5 }}>
        <TextField
          size="small"
          type="search"
          label="Find a reporter"
          placeholder="Name, code or district"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          sx={{ width: { xs: "100%", sm: 280 } }}
          slotProps={{ htmlInput: { spellCheck: false }, input: { startAdornment: <InputAdornment position="start"><Search size={16} aria-hidden /></InputAdornment> } }}
        />
        <Typography variant="body2" color="text.secondary" role="status">
          {find ? `${rows.length} of ${a.reporters.length} reporters` : `${a.reporters.length} reporters sent something`}
        </Typography>
      </Box>
      {rows.length ? <DataTable label="Stories per reporter" columns={columns} rows={rows} rowKey={(r, i) => `${r.name}|${r.code}|${i}`} maxHeight={560} /> : <EmptyNote>{find ? "No reporter matches." : "No stories on these days."}</EmptyNote>}
      {a.silentReporters.length ? (
        <Box component="details" sx={{ mt: 1.5, "& summary": { cursor: "pointer", fontSize: "0.8125rem", fontWeight: 600 } }}>
          <summary>{a.silentReporters.length} active reporters with no matched story</summary>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            Some may have written from a number or address that is not linked to them yet.
          </Typography>
          <Typography variant="body2" sx={{ mt: 0.5 }}>{a.silentReporters.join(", ")}</Typography>
        </Box>
      ) : null}
    </>
  );
}

function Speed({ a }: { a: Analytics }) {
  const ms = (v: number | null) => (v === null ? null : `${num(v)} ms`);
  const columns: Column<AnalyticsSpeed>[] = [
    { key: "label", label: "What", text: true, value: (s) => s.label },
    { key: "middle", label: "Usual", value: (s) => s.middleMs, show: (s) => ms(s.middleMs) },
    { key: "slowest", label: "Slowest", value: (s) => s.slowestMs, show: (s) => ms(s.slowestMs) },
    { key: "failed", label: "No answer", value: (s) => s.failed, show: (s) => `${s.failed} of ${s.checks + s.failed}` },
  ];
  return (
    <>
      <DataTable label="Response times" columns={columns} rows={a.speed} rowKey={(s) => s.id} />
      <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
        From Sentry&apos;s own checks in about the last 10 minutes.
      </Typography>
      <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 2, mt: 2 }}>
        <Stat label="Jobs more than 5 minutes late" value={num(a.load.lateJobs)} />
        <Stat label="Database size" value={size(a.load.databaseBytes)} />
      </Box>
    </>
  );
}

function Figures({ a }: { a: Analytics }) {
  const stories = total(a.days, (d) => d.stories);
  const known = total(a.days, (d) => d.districtKnown);
  const unmatched = total(a.unmatched, (u) => u.stories);
  const today = a.to === a.today;
  const portal = a.days.some((d) => d.portal > 0);
  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <Section title="In short" id="short">
        <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 2 }}>
          <Stat label="Stories received" value={num(stories)} />
          <Stat label="Reporters who sent" value={num(a.reporters.length)} />
          <Stat label={`District known (${pct(known, stories)})`} value={num(known)} />
          <Stat label={`Sender not matched (${pct(unmatched, stories)})`} value={num(unmatched)} />
          <Stat label="Approvals" value={num(total(a.days, (d) => d.approved))} />
        </Box>
      </Section>
      <Section title="Per day" id="days">
        <PerDay a={a} portal={portal} />
      </Section>
      <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "minmax(0, 1fr)", lg: "minmax(0, 1fr) minmax(0, 1fr)" }, alignItems: "start" }}>
        <Section title="Per district" id="districts">
          <PerDistrict a={a} today={today} />
        </Section>
        <Box sx={{ display: "grid", gap: 2, minWidth: 0 }}>
          <Section title="By hour of the day" id="hours">
            {a.fullDays ? (
              <>
                <HoursChart hours={a.hours} />
                <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                  All stories of {a.fullDays} full {a.fullDays === 1 ? "day" : "days"} together. Today is left out.
                </Typography>
              </>
            ) : (
              <EmptyNote>No full day in this range yet.</EmptyNote>
            )}
          </Section>
          <Section title="Senders not matched to a reporter" id="unmatched">
            {a.unmatched.length ? (
              <DataTable label="Senders not matched" columns={[{ key: "source", label: "Came by", text: true, value: (u) => SOURCE[u.source] ?? u.source }, { key: "stories", label: "Stories", value: (u) => u.stories }, { key: "senders", label: "Senders", value: (u) => u.senders }]} rows={a.unmatched} rowKey={(u) => u.source} />
            ) : (
              <EmptyNote>Every sender is matched.</EmptyNote>
            )}
          </Section>
          <Section title="Speed and load now" id="speed">
            <Speed a={a} />
          </Section>
        </Box>
      </Box>
      <Section title="Per reporter" id="reporters">
        <PerReporter a={a} today={today} portal={portal} />
      </Section>
      <Typography variant="body2" color="text.secondary">
        A story is what a reporter sent by WhatsApp, Outlook or the portal. Bounced mail, press releases, day plans and stories typed in by the desk are not counted. Figures start on {dayLabel(a.firstDay)}.
      </Typography>
    </Box>
  );
}

/** A day picker that asks for figures only once the typed day is complete and allowed; a half-typed one stays in the field. */
function DayField({ label, value, min, max, onPick }: { label: string; value: string; min?: string; max?: string; onPick: (day: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <TextField
      type="date"
      size="small"
      label={label}
      value={draft ?? value}
      onChange={(e) => {
        const v = e.target.value;
        setDraft(v);
        if (v >= (min ?? "2000") && (!max || v <= max)) onPick(v);
      }}
      onBlur={() => {
        if (draft === "") onPick("");
        setDraft(null);
      }}
      slotProps={{ inputLabel: { shrink: true }, htmlInput: { min, max } }}
    />
  );
}

export default function AnalyticsView() {
  const { role, me } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const allowed = role === "owner" || role === "admin";
  const day = (k: "from" | "to") => (DATE_RE.test(params.get(k) ?? "") ? params.get(k)! : "");
  const [from, to] = [day("from"), day("to")];
  const state = useApi(allowed ? `analytics:${from}|${to}` : null, (s) => getAnalytics(from, to, s), { refreshMs: REFRESH_MS, keepPrevious: true });
  const a = state.data;
  const set = (k: "from" | "to", v: string) => {
    const p = new URLSearchParams(params.toString());
    if (v) p.set(k, v);
    else p.delete(k);
    router.replace(p.size ? `${pathname}?${p}` : pathname, { scroll: false });
  };
  if (!allowed) return me.data ? <EmptyNote>Only owners and admins can see Analytics.</EmptyNote> : <LoadingRows rows={4} height={120} />;
  return (
    <>
      <PageHeader title="Analytics" subtitle={a ? <>Stories from reporters, Assignment desk. Updated <RelTime iso={a.generatedAt} />.</> : "Stories from reporters, Assignment desk."} />
      <Box sx={{ display: "flex", gap: 1.5, mb: 2, flexWrap: "wrap" }}>
        <DayField label="From" value={from || a?.from || ""} min={a?.firstDay} max={to || a?.today} onPick={(v) => set("from", v)} />
        <DayField label="To" value={to || a?.to || ""} min={from || a?.firstDay} max={a?.today} onPick={(v) => set("to", v)} />
      </Box>
      <Box sx={{ opacity: state.loading && a ? 0.6 : 1 }}>
        <AsyncView state={state} what="the figures" loading={<LoadingRows rows={4} height={120} />}>
          {(d) => <Figures a={d} />}
        </AsyncView>
      </Box>
    </>
  );
}
