import { requireSession } from "@/server/session";
import { handle } from "@/server/http";
import { getOverview } from "@/server/overview";
import { optionalOneOf } from "@/server/validate";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return handle(req, async () => {
    await requireSession(req);
    const sp = new URL(req.url).searchParams;
    const range = optionalOneOf(sp.get("range"), ["1h", "24h", "7d"] as const, "range") ?? "24h";
    return Response.json(await getOverview(sp.get("at"), range));
  });
}
