"use client";

// A plain table whose headings sort. Numbers sit right, text left; on a narrow screen it scrolls sideways
// inside its own box with the first column kept in view.
import { Box, ButtonBase } from "@mui/material";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useState, type ReactNode } from "react";

export interface Column<T> {
  key: string;
  label: string;
  value: (row: T) => number | string | null; // what the column sorts by, and shows unless `show` is given
  show?: (row: T) => ReactNode;
  text?: boolean; // left aligned, first click sorts A to Z
}

const EMPTY = "–";

export function DataTable<T>({ label, columns, rows, rowKey, maxHeight, last }: { label: string; columns: Column<T>[]; rows: T[]; rowKey: (row: T, i: number) => string; maxHeight?: number; last?: (row: T) => boolean }) {
  const [sort, setSort] = useState<{ key: string; up: boolean } | null>(null);
  const col = columns.find((c) => c.key === sort?.key);
  const sorted =
    col && sort
      ? rows.toSorted((a, b) => {
          // Some rows ("District not known yet") stay last whatever the order
          const pin = Number(last?.(a) ?? false) - Number(last?.(b) ?? false);
          if (pin) return pin;
          const [x, y] = [col.value(a), col.value(b)];
          if (x === null || y === null) return Number(x === null) - Number(y === null);
          const d = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
          return sort.up ? d : -d;
        })
      : rows;
  const click = (c: Column<T>) => setSort((s) => (s?.key === c.key ? { key: c.key, up: !s.up } : { key: c.key, up: !!c.text }));
  return (
    <Box tabIndex={0} role="region" aria-label={label} sx={{ overflow: "auto", maxHeight, "&:focus-visible": { outline: "2px solid var(--focus-ring)" } }}>
      <Box
        component="table"
        sx={{
          width: "100%",
          borderCollapse: "separate",
          borderSpacing: 0,
          fontSize: "0.8125rem",
          fontVariantNumeric: "tabular-nums",
          "& th, & td": { px: 1, py: 0.75, borderBottom: 1, borderColor: "divider", whiteSpace: "nowrap", bgcolor: "background.paper" },
          "& tbody tr:last-of-type > *": { borderBottom: 0 },
          "& thead th": { position: "sticky", top: 0, zIndex: 2 },
          "& tr > :first-of-type": { position: "sticky", left: 0, zIndex: 1 },
          "& thead tr > :first-of-type": { zIndex: 3 },
        }}
      >
        <thead>
          <tr>
            {columns.map((c) => {
              const on = sort?.key === c.key;
              return (
                <Box component="th" key={c.key} scope="col" aria-sort={on ? (sort.up ? "ascending" : "descending") : undefined} sx={{ textAlign: c.text ? "left" : "right" }}>
                  <ButtonBase onClick={() => click(c)} sx={{ font: "inherit", fontWeight: 600, color: on ? "text.primary" : "text.secondary", gap: 0.5, borderRadius: "2px", "&.Mui-focusVisible": { outline: "2px solid var(--focus-ring)" } }}>
                    {c.label}
                    {on ? sort.up ? <ArrowUp size={12} aria-hidden /> : <ArrowDown size={12} aria-hidden /> : null}
                  </ButtonBase>
                </Box>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr key={rowKey(r, i)}>
              {columns.map((c, n) => {
                const v = c.show ? c.show(r) : c.value(r);
                return (
                  <Box component={n === 0 ? "th" : "td"} scope={n === 0 ? "row" : undefined} key={c.key} sx={{ textAlign: c.text ? "left" : "right", fontWeight: n === 0 ? 600 : 400 }}>
                    {v === null ? EMPTY : typeof v === "number" ? v.toLocaleString("en-IN") : v}
                  </Box>
                );
              })}
            </tr>
          ))}
        </tbody>
      </Box>
    </Box>
  );
}
