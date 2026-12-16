"use client";

// Clean Cloudflare-style card container: white surface, 1px #E5E7EB border, 8px radius.
import { Box, Typography } from "@mui/material";
import type { SxProps, Theme } from "@mui/material";
import type { ReactNode } from "react";
import { DISPLAY_STACK } from "@/providers/MuiProvider";

/** Kept as a no-op export for backwards compatibility with any callers. */
export function CornerMarks() {
  return null;
}

/** Subtle inset surface for charts and code/log previews. */
export const screenSx = {
  bgcolor: "var(--ops-screen)",
  border: 1,
  borderColor: "divider",
  borderRadius: "6px",
} as const;

export function Panel({
  title,
  id,
  action,
  children,
  sx,
  bodySx,
}: {
  n?: number;
  title: string;
  id?: string;
  action?: ReactNode;
  children: ReactNode;
  sx?: SxProps<Theme>;
  bodySx?: SxProps<Theme>;
}) {
  const headId = id ? `${id}-h` : undefined;
  return (
    <Box
      component="section"
      aria-labelledby={headId}
      sx={{
        position: "relative",
        border: 1,
        borderColor: "divider",
        borderRadius: "8px",
        bgcolor: "background.paper",
        boxShadow: "0 1px 2px rgba(17, 24, 39, 0.03)",
        minWidth: 0,
        ...sx,
      }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, px: { xs: 1.5, sm: 2 }, minHeight: 42, borderBottom: 1, borderColor: "divider", flexWrap: "wrap" }}>
        <Typography component="h2" id={headId} sx={{ fontFamily: DISPLAY_STACK, fontSize: "0.875rem", fontWeight: 600, color: "text.primary", flex: 1, minWidth: 0, py: 0.75 }}>
          {title}
        </Typography>
        {action}
      </Box>
      <Box sx={{ p: { xs: 1.5, sm: 2 }, ...bodySx }}>{children}</Box>
    </Box>
  );
}
