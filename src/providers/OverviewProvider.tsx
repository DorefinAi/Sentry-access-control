"use client";

// One overview poll for the whole app, plus the replay moment, global time range (1h/24h/7d),
// and search filter. Every monitor screen reads `board`: live or replayed.
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { getOverview } from "@/lib/api";
import { syncClock } from "@/lib/clock";
import { invalidate } from "@/lib/invalidate";
import { ApiState, useApi } from "@/hooks/useApi";
import type { Overview, OverviewRange } from "@/types/control";

interface Boards {
  live: ApiState<Overview>;
  /** What monitor screens show: the replayed board when replaying (once loaded), else live. */
  board: Overview | undefined;
  replayAt: string | null;
  replay: ApiState<Overview> | null;
  setReplay: (iso: string | null) => void;
  timeRange: OverviewRange;
  setTimeRange: (r: OverviewRange) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  refreshAll: () => void;
}

const OverviewContext = createContext<Boards | null>(null);

export function useBoards() {
  const ctx = useContext(OverviewContext);
  if (!ctx) throw new Error("useBoards must be used inside OverviewProvider");
  return ctx;
}

/** The live overview, for things that must never show a replay (badge, Ask context). */
export function useOverview() {
  return useBoards().live;
}

export default function OverviewProvider({ children }: { children: ReactNode }) {
  const [timeRange, setTimeRange] = useState<OverviewRange>("24h");
  const [searchQuery, setSearchQuery] = useState("");
  const live = useApi(`overview:${timeRange}`, (s) => getOverview(s, undefined, timeRange), { refreshMs: 30_000, keepPrevious: true });
  const [replayAt, setReplay] = useState<string | null>(null);
  const past = useApi(replayAt ? `overview@${replayAt}:${timeRange}` : null, (s) => getOverview(s, replayAt!, timeRange), { keepPrevious: true });

  const generatedAt = live.data?.generatedAt;
  const failed = !!live.error;
  useEffect(() => {
    if (generatedAt) syncClock(generatedAt);
    else if (failed) syncClock(null);
  }, [generatedAt, failed]);

  const refreshAll = useCallback(() => {
    live.reload();
    if (replayAt) past.reload();
    invalidate("overview", "alerts", "notifications", "changes", "systems");
  }, [live, past, replayAt]);

  const value = useMemo<Boards>(
    () => ({
      live,
      board: replayAt && past.data ? past.data : live.data,
      replayAt,
      replay: replayAt ? past : null,
      setReplay,
      timeRange,
      setTimeRange,
      searchQuery,
      setSearchQuery,
      refreshAll,
    }),
    [live, past, replayAt, timeRange, searchQuery, refreshAll],
  );
  return <OverviewContext.Provider value={value}>{children}</OverviewContext.Provider>;
}
