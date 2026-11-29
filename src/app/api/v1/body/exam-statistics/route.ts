import { NextRequest, NextResponse } from "next/server";
import { requireTruveraKey } from "@/lib/truvera-integration";
import { buildExamStatistics, parsePeriod, StatisticsError } from "@/lib/truvera-statistics";

// GET /api/v1/body/exam-statistics?period=YYYY-MM-DD..YYYY-MM-DD — Bearer <TRUVERA_INTEGRATION_KEY>
// Counts only, for Truvera's management review: per scheme code the sittings (sat, passed, failed, retakes), appeals, incidents,
// certificates suspended or withdrawn, and per examiner id the candidates examined and pass rate. No names and no candidate ids.
// Both days of the period are included (UTC), at most 366 days. See src/lib/truvera-statistics.ts.
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireTruveraKey(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const period = parsePeriod(new URL(req.url).searchParams.get("period"));
    return NextResponse.json(await buildExamStatistics(period), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof StatisticsError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
