import { NextRequest } from "next/server";
import { handleCertificateStatusRoute } from "@/lib/certificate-status";

// PATCH /api/certificates/[id]/suspend — body { reason } — suspend an ACTIVE certificate.
// ISO 17024 Cl.9: a suspended certificate is not valid (the verification page and Truvera's register both show it as such)
// until it is reinstated or withdrawn. Same permission and throttle as revoke; the reason stays in CLMEP's audit log.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return handleCertificateStatusRoute(req, params, "SUSPENDED");
}
