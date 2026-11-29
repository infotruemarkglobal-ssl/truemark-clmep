import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/truvera-governance";
import { requireTruveraKey } from "@/lib/truvera-integration";
import { overturnDecision, overturnSchema } from "@/lib/truvera-overturn";

// POST /api/v1/body/decisions/{id}/overturn — Bearer <TRUVERA_INTEGRATION_KEY>
// body { outcome: "upheld" | "partly_upheld", reasonRef, decidedAt, newStatus?: "active" | "suspended" | "withdrawn" }
// Applies an appeal the certification body has decided: marks the decision overturned (kept, never deleted) and, only if newStatus
// is given, moves the certificate to it. Idempotent on {id} + reasonRef; 409 if the decision does not exist or was already
// overturned under another reference. See src/lib/truvera-overturn.ts.
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireTruveraKey(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { id } = await params;
  const raw = await readJsonBody(req);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  const body = overturnSchema.safeParse(raw.value);
  if (!body.success) return NextResponse.json({ error: "Invalid appeal outcome", details: body.error.flatten() }, { status: 400 });

  const result = await overturnDecision(id, body.data);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, duplicate: result.duplicate, decisionId: result.decisionId, certificateStatus: result.certificateStatus });
}
