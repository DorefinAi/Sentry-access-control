"use client";

// Health and severity indicators: status dots + accessible labels/pills.
import { Box, Chip, Theme, useTheme } from "@mui/material";
import { CircleCheck, CircleQuestionMark, CircleX, Info, TriangleAlert } from "lucide-react";
import type { Health, Severity } from "@/types/control";
import { HEALTH_LABELS, SEVERITY_LABELS } from "@/lib/labels";

export function healthColor(theme: Theme, h: Health): string {
  switch (h) {
    case "ok":
      return theme.palette.success.main;
    case "warn":
      return theme.palette.warning.main;
    case "down":
      return theme.palette.error.main;
    default:
      return theme.palette.text.secondary;
  }
}

const ICONS = { ok: CircleCheck, warn: TriangleAlert, down: CircleX, unknown: CircleQuestionMark } as const;

export function StatusDot({ health, size = 8 }: { health: Health; size?: number }) {
  const theme = useTheme();
  const color = healthColor(theme, health);
  return (
    <Box
      component="span"
      aria-hidden
      sx={{
        display: "inline-block",
        width: size,
        height: size,
        borderRadius: "50%",
        bgcolor: color,
        flexShrink: 0,
      }}
    />
  );
}

export function HealthIcon({ health, size = 16, title }: { health: Health; size?: number; title?: string }) {
  const theme = useTheme();
  const Icon = ICONS[health];
  return (
    <Box component="span" role="img" aria-label={title ?? HEALTH_LABELS[health]} sx={{ display: "inline-flex", color: healthColor(theme, health), flexShrink: 0 }}>
      <Icon size={size} aria-hidden strokeWidth={2.2} />
    </Box>
  );
}

export function HealthLabel({ health, label, size = "body2" }: { health: Health; label?: string; size?: "body2" | "caption" }) {
  const theme = useTheme();
  const color = healthColor(theme, health);
  const bg =
    health === "ok"
      ? "rgba(22, 163, 74, 0.1)"
      : health === "warn"
        ? "rgba(217, 119, 6, 0.12)"
        : health === "down"
          ? "rgba(220, 38, 38, 0.1)"
          : "rgba(107, 114, 128, 0.1)";
  return (
    <Box
      component="span"
      sx={{
        display: "inline-flex",
        alignItems: "center",
        gap: 0.75,
        px: 1,
        py: 0.25,
        borderRadius: "999px",
        bgcolor: bg,
        color,
        fontWeight: 600,
        fontSize: size === "caption" ? "0.75rem" : "0.75rem",
        lineHeight: 1.4,
        whiteSpace: "nowrap",
      }}
    >
      <StatusDot health={health} size={7} />
      {label ?? HEALTH_LABELS[health]}
    </Box>
  );
}

const SEV_HEALTH: Record<Severity, Health> = { critical: "down", warning: "warn", info: "unknown" };

export function SeverityChip({ severity }: { severity: Severity }) {
  const theme = useTheme();
  const Icon = severity === "info" ? Info : ICONS[SEV_HEALTH[severity]];
  const color = healthColor(theme, SEV_HEALTH[severity]);
  const solid = severity === "critical";
  return (
    <Chip
      size="small"
      icon={<Icon size={13} aria-hidden />}
      label={SEVERITY_LABELS[severity]}
      variant={solid ? "filled" : "outlined"}
      sx={{
        height: 22,
        fontSize: "0.75rem",
        fontWeight: 600,
        borderRadius: "999px",
        color: solid ? theme.palette.error.contrastText : color,
        bgcolor: solid ? color : "transparent",
        borderColor: color,
        "& .MuiChip-icon": { color: "inherit", ml: "6px" },
      }}
    />
  );
}
