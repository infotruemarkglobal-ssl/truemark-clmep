import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { clampLimit, requireTruveraKey } from "@/lib/truvera-integration";

// GET /api/v1/body/training?updatedSince=<ISO date>&cursor=<id>&limit=<1..200> — Bearer <TRUVERA_INTEGRATION_KEY>
// The training CLMEP has given, so Truvera's trainer-impartiality rule (a trainer must not then assess the same candidate) does not
// depend on a manager typing it in. One row per enrolment in a taught course: the trainer is the course's own trainer (its creator),
// the candidate is the enrolled user. Ids and dates only: no names, no email, no progress or marks. Courses that are exam-only (no
// training given) and enrolments still awaiting approval are not training and are left out.
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireTruveraKey(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const url = new URL(req.url);
  const limit = clampLimit(url.searchParams.get("limit"));
  const cursor = url.searchParams.get("cursor");

  const sinceRaw = url.searchParams.get("updatedSince");
  let since: Date | null = null;
  if (sinceRaw) {
    since = new Date(sinceRaw);
    if (Number.isNaN(since.getTime())) return NextResponse.json({ error: "updatedSince must be an ISO date" }, { status: 400 });
  }

  const rows = await db.enrolment.findMany({
    where: {
      applicationStatus: "APPROVED",
      course: { examOnly: false },
      // An enrolment changes when it starts and when it completes: either counts as "updated".
      ...(since ? { OR: [{ enroledAt: { gte: since } }, { completedAt: { gte: since } }] } : {}),
    },
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: { id: "asc" },
    select: {
      id: true,
      userId: true,
      enroledAt: true,
      completedAt: true,
      course: { select: { id: true, creatorId: true, scheme: { select: { code: true } } } },
    },
  });

  const page = rows.slice(0, limit);
  return NextResponse.json(
    {
      data: page.map((e) => ({
        id: e.id,
        trainerUserId: e.course.creatorId,
        candidateId: e.userId,
        courseId: e.course.id,
        schemeCode: e.course.scheme?.code ?? null,
        startedAt: e.enroledAt.toISOString(),
        completedAt: e.completedAt?.toISOString() ?? null,
      })),
      nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
