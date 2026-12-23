import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Other lockfiles exist higher up the tree; pin the workspace root to this app.
  turbopack: { root: __dirname },
  // NEXT_DIST_DIR=.next-alt lets a second dev server run beside the main one
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  // Browser safety: no other site may show this app in a frame, files keep their declared type, links tell only the site name
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      ],
    }];
  },
};

export default nextConfig;
