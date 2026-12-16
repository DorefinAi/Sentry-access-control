import { handle } from "@/server/http";
import { ingestHeartbeat } from "@/server/ingest";

export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return handle(req, async () => Response.json(await ingestHeartbeat(req)), { allowIngest: true });
}
