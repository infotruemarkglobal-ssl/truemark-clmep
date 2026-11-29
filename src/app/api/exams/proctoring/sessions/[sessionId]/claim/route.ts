import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { can } from "@/lib/permissions";
import { auditLog } from "@/lib/audit";
import { personAssignable } from "@/lib/truvera-governance";

// POST /api/exams/proctoring/sessions/[sessionId]/claim — take a live session as its invigilator (proctor of record).
// Once TRUVERA_ENFORCE=true, only a person the certification body (Truvera) has authorised as an invigilator for the scheme,
// and still in date, may take it. A session already taken by someone else answers 409; taking your own again is a no-op.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await can(session, "exams:proctor"))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { sessionId } = await params;
  const live = await db.proctoringSession.findUnique({
    where: { id: sessionId },
    select: { id: true, status: true, proctorId: true, attempt: { select: { id: true, userId: true, examPaper: { select: { scheme: { select: { code: true } } } } } } },
  });
  if (!live) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  if (live.status !== "active") return NextResponse.json({ error: "This session is no longer live" }, { status: 409 });
  if (live.attempt.userId === session.user.id) return NextResponse.json({ error: "You cannot invigilate your own sitting" }, { status: 403 });

  if (live.proctorId === session.user.id) return NextResponse.json({ ok: true, proctorId: live.proctorId, unchanged: true });
  if (live.proctorId) return NextResponse.json({ error: "This session already has an invigilator" }, { status: 409 });

  const assignable = await personAssignable({
    userId: session.user.id,
    role: "invigilator",
    schemeCode: live.attempt.examPaper.scheme?.code ?? null,
  });
  if (!assignable.ok) return NextResponse.json({ error: assignable.error }, { status: 403 });

  // Only one of two simultaneous claims can match `proctorId: null`.
  const claimed = await db.proctoringSession.updateMany({ where: { id: live.id, proctorId: null }, data: { proctorId: session.user.id } });
  if (claimed.count === 0) return NextResponse.json({ error: "This session already has an invigilator" }, { status: 409 });

  await auditLog({
    userId: session.user.id,
    action: "PROCTOR_ASSIGNED",
    entityType: "ProctoringSession",
    entityId: live.id,
    metadata: { attemptId: live.attempt.id },
  });
  return NextResponse.json({ ok: true, proctorId: session.user.id });
}
