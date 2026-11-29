import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { auditLog } from "@/lib/audit";
import { personnelSchema, readJsonBody, storePersonnel } from "@/lib/truvera-governance";
import { requireTruveraKey } from "@/lib/truvera-integration";

// PUT /api/v1/body/personnel/{clmepUserId} — Bearer <TRUVERA_INTEGRATION_KEY>
// Truvera sends an examiner's, invigilator's or trainer's authorisation: role, status, the schemes, and until when. CLMEP keeps it
// and, once TRUVERA_ENFORCE=true, assigns only people whose status is `authorised`, for a listed scheme, before `validTo`.
// One record per (person, role); the same call again replaces it.
export const dynamic = "force-dynamic";

export async function PUT(req: NextRequest, { params }: { params: Promise<{ clmepUserId: string }> }) {
  const auth = await requireTruveraKey(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { clmepUserId } = await params;
  const raw = await readJsonBody(req);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  const body = personnelSchema.safeParse(raw.value);
  if (!body.success) return NextResponse.json({ error: "Invalid personnel record", details: body.error.flatten() }, { status: 400 });
  if (body.data.clmepUserId !== clmepUserId) return NextResponse.json({ error: "The user id in the address and in the body differ" }, { status: 400 });

  // A 422, not a 404: Truvera reads 404 as "CLMEP does not support this yet", and this endpoint does.
  const user = await db.user.findUnique({ where: { id: clmepUserId }, select: { id: true } });
  if (!user) return NextResponse.json({ error: "No such CLMEP user" }, { status: 422 });

  const stored = await storePersonnel(body.data);
  await auditLog({
    action: "TRUVERA_PERSONNEL_RECEIVED",
    entityType: "TruveraPersonnel",
    entityId: stored.id,
    metadata: { userId: stored.userId, role: stored.role, status: stored.status, schemeCodes: body.data.schemeCodes, validTo: body.data.validTo ?? null },
  });
  return NextResponse.json({ ok: true, role: stored.role, status: stored.status });
}
