import { NextRequest } from "next/server";
import { handleCertificateStatusRoute } from "@/lib/certificate-status";

// PATCH /api/certificates/[id]/reinstate — body { reason } — reinstate a SUSPENDED certificate.
// A revoked (withdrawn) certificate cannot be reinstated here: only an appeal the certification body upholds can restore it.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return handleCertificateStatusRoute(req, params, "ACTIVE");
}
