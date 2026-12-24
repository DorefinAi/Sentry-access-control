import type { Metadata } from "next";
import { Suspense } from "react";
import AnalyticsView from "@/components/analytics/AnalyticsView";
import { LoadingRows } from "@/components/common/AsyncView";

export const metadata: Metadata = { title: "Analytics" };

export default function AnalyticsPage() {
  // The chosen days live in the URL
  return (
    <Suspense fallback={<LoadingRows rows={4} height={120} />}>
      <AnalyticsView />
    </Suspense>
  );
}
