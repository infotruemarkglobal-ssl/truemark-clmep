import { NextRequest, NextResponse } from "next/server";
import { auditLog } from "@/lib/audit";
import { readJsonBody, schemeVersionSchema, storeSchemeVersion } from "@/lib/truvera-governance";
import { requireTruveraKey } from "@/lib/truvera-integration";

// PUT /api/v1/body/schemes/{code} — Bearer <TRUVERA_INTEGRATION_KEY>
// Truvera sends one scheme version, approved or retired. CLMEP keeps it and, once TRUVERA_ENFORCE=true, refuses to run or offer
// any scheme that has no approved version. Idempotent: the same (code, version) sent again replaces the earlier copy.
export const dynamic = "force-dynamic";

export async function PUT(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const auth = await requireTruveraKey(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { code } = await params;
  const raw = await readJsonBody(req);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  const body = schemeVersionSchema.safeParse(raw.value);
  if (!body.success) return NextResponse.json({ error: "Invalid scheme version", details: body.error.flatten() }, { status: 400 });
  if (body.data.code !== code) return NextResponse.json({ error: "The code in the address and in the body differ" }, { status: 400 });

  const stored = await storeSchemeVersion(body.data);
  await auditLog({
    action: "TRUVERA_SCHEME_VERSION_RECEIVED",
    entityType: "TruveraSchemeVersion",
    entityId: stored.id,
    metadata: { code: stored.code, version: stored.version, status: stored.status, approvalId: body.data.approvalId },
  });
  return NextResponse.json({ ok: true, code: stored.code, version: stored.version, status: stored.status });
}
