import { analyticsRange, getAnalytics } from "@/server/analytics";
import { HttpError, handle } from "@/server/http";
import { atLeast, requireSession } from "@/server/session";

export const dynamic = "force-dynamic";

// Newsroom figures, reporters by name. Owners and admins only.
export function GET(req: Request) {
  return handle(req, async () => {
    const session = await requireSession(req);
    if (!atLeast(session.r, "admin")) throw new HttpError(403, "forbidden", "Only owners and admins can see Analytics.");
    const params = new URL(req.url).searchParams;
    return Response.json(await getAnalytics(analyticsRange(params.get("from"), params.get("to"))), { headers: { "Cache-Control": "no-store" } });
  });
}
