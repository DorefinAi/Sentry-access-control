"use client";

// Stories by hour of the day as plain SVG: one series, so one colour and no legend. Pointing at
// an hour names it; the list under the chart has every number, also for keyboard and screen reader.
import { Box, Typography, useTheme } from "@mui/material";
import { useState } from "react";
import type { Analytics } from "@/types/analytics";

const W = 720;
const H = 210;
const PAD = { top: 20, right: 8, bottom: 24, left: 40 };
const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;

function niceMax(n: number) {
  const step = Math.pow(10, Math.floor(Math.log10(Math.max(1, n))));
  return [1, 2, 4, 5, 10].map((k) => k * step).find((v) => v >= n && v >= 4) ?? 10 * step;
}

export function HoursChart({ hours }: { hours: Analytics["hours"] }) {
  const theme = useTheme();
  const [over, setOver] = useState<number | null>(null);
  const max = niceMax(Math.max(...hours.map((h) => h.stories)));
  const peak = hours.reduce((a, b) => (b.stories > a.stories ? b : a));
  const slot = (W - PAD.left - PAD.right) / 24;
  const base = H - PAD.bottom;
  const y = (v: number) => base - (v / max) * (base - PAD.top);
  const shown = hours[over ?? peak.hour];
  const bar = (h: { hour: number; stories: number }) => {
    const x = PAD.left + h.hour * slot + 3;
    const w = slot - 6;
    const top = y(h.stories);
    const r = Math.min(4, (base - top) / 2);
    return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${base}Z`;
  };
  return (
    <Box>
      <Typography variant="body2" color="text.secondary">
        {over === null ? "Busiest hour: " : ""}
        <Box component="span" sx={{ color: "text.primary", fontWeight: 600 }}>
          {hh(shown.hour)} to {hh((shown.hour + 1) % 24)}, {shown.stories.toLocaleString("en-IN")} {shown.stories === 1 ? "story" : "stories"}
        </Box>
      </Typography>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="group" aria-label={`Stories by hour. Busiest from ${hh(peak.hour)} with ${peak.stories} stories.`} style={{ display: "block", height: "auto" }} onMouseLeave={() => setOver(null)}>
        {[0, max / 2, max].map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(v)} y2={y(v)} stroke={theme.palette.divider} />
            <text x={PAD.left - 6} y={y(v) + 4} textAnchor="end" fontSize={11} fill={theme.palette.text.secondary}>
              {v}
            </text>
          </g>
        ))}
        {hours.map((h) => (
          <g key={h.hour}>
            {h.stories ? <path d={bar(h)} fill={theme.palette.primary.main} opacity={over === null || over === h.hour ? 1 : 0.45} /> : null}
            {h.hour % 3 === 0 ? (
              <text x={PAD.left + h.hour * slot + slot / 2} y={H - 6} textAnchor="middle" fontSize={11} fill={theme.palette.text.secondary}>
                {String(h.hour).padStart(2, "0")}
              </text>
            ) : null}
            {/* The whole column answers, not only the bar */}
            <rect x={PAD.left + h.hour * slot} y={PAD.top} width={slot} height={base - PAD.top} fill="transparent" onMouseEnter={() => setOver(h.hour)} />
          </g>
        ))}
      </svg>
      <Box component="details" sx={{ mt: 1, "& summary": { cursor: "pointer", fontSize: "0.8125rem", color: "text.secondary" } }}>
        <summary>Show the numbers</summary>
        <Box component="ul" sx={{ listStyle: "none", m: 0, mt: 1, p: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", gap: 0.5, fontSize: "0.8125rem", fontVariantNumeric: "tabular-nums" }}>
          {hours.map((h) => (
            <li key={h.hour}>
              <Box component="span" sx={{ color: "text.secondary", mr: 1 }}>{hh(h.hour)}</Box>
              {h.stories.toLocaleString("en-IN")}
            </li>
          ))}
        </Box>
      </Box>
    </Box>
  );
}
