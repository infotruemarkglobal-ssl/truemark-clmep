/**
 * Changing a certificate's status (suspend, reinstate, withdraw) in one place, so the rules, the audit entry and the event for
 * Truvera are the same whether a Certification Officer does it or an upheld appeal (Truvera's overturn call) does.
 *
 * Normal rules:   ACTIVE -> SUSPENDED      SUSPENDED -> ACTIVE      ACTIVE or SUSPENDED -> REVOKED (withdrawn)
 * After an appeal (viaAppeal) a withdrawn certificate can also be restored (REVOKED -> ACTIVE) or reduced (REVOKED -> SUSPENDED).
 * An expired or lapsed certificate can only be withdrawn: reinstating it would not make it valid again.
 *
 * Nothing here deletes anything. Restoring clears the live fields (revokedAt, suspendedAt, their reasons); what they were, who
 * changed them and why stays in the audit log entry written in the same transaction.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { can } from "@/lib/permissions";
import { rateLimit } from "@/lib/rate-limit";
import { prepareAuditEntry } from "@/lib/audit";
import { queueTruveraEvent, type TruveraEventType } from "@/lib/truvera-outbound";

export type CertificateTarget = "ACTIVE" | "SUSPENDED" | "REVOKED";

export interface CertificateForChange {
  id: string;
  status: string;
  certificateNumber: string;
  userId: string;
  schemeId: string;
}

const PLAN: Record<CertificateTarget, { audit: string; event: TruveraEventType; word: string }> = {
  SUSPENDED: { audit: "CERTIFICATE_SUSPENDED", event: "certificate.suspended", word: "suspended" },
  ACTIVE: { audit: "CERTIFICATE_REINSTATED", event: "certificate.reinstated", word: "active" },
  REVOKED: { audit: "CERTIFICATE_REVOKED", event: "certificate.withdrawn", word: "revoked" },
};

export function checkCertificateTransition(
  from: string,
  to: CertificateTarget,
  opts: { viaAppeal?: boolean } = {},
): { ok: true } | { ok: false; error: string } {
  if (from === to) return { ok: false, error: `Certificate is already ${PLAN[to].word}` };
  const viaAppeal = opts.viaAppeal === true;

  const allowed =
    to === "SUSPENDED" ? from === "ACTIVE" || (viaAppeal && from === "REVOKED")
    : to === "ACTIVE" ? from === "SUSPENDED" || (viaAppeal && from === "REVOKED")
    : /* REVOKED */ from !== "REVOKED";
  if (allowed) return { ok: true };

  if (to === "SUSPENDED") return { ok: false, error: `Only an active certificate can be suspended (this one is ${from.toLowerCase()})` };
  if (to === "ACTIVE") return { ok: false, error: `Only a suspended certificate can be reinstated (this one is ${from.toLowerCase()})` };
  return { ok: false, error: "Certificate is already revoked" };
}

/**
 * The database operations for one status change, ready for an array `db.$transaction([...])` (the form this codebase uses for
 * certificates, which is PgBouncer-safe). The audit row's hash and chain fields are prepared first so it is correctly chained.
 */
export async function prepareCertificateStatusChange(
  cert: CertificateForChange,
  to: CertificateTarget,
  opts: { actorId: string | null; reason: string; now?: Date; viaAppeal?: boolean; extraMetadata?: Record<string, unknown> },
) {
  const now = opts.now ?? new Date();
  const plan = PLAN[to];

  const data =
    to === "SUSPENDED"
      ? { status: "SUSPENDED", suspendedAt: now, suspensionReason: opts.reason, revokedAt: null, revocationReason: null }
      : to === "ACTIVE"
        ? { status: "ACTIVE", suspendedAt: null, suspensionReason: null, revokedAt: null, revocationReason: null }
        : { status: "REVOKED", revokedAt: now, revocationReason: opts.reason };

  const auditEntry = await prepareAuditEntry({
    userId: opts.actorId,
    action: plan.audit,
    entityType: "Certificate",
    entityId: cert.id,
    metadata: {
      certificateNumber: cert.certificateNumber,
      candidateId: cert.userId,
      schemeId: cert.schemeId,
      from: cert.status,
      to,
      reason: opts.reason,
      ...(opts.viaAppeal ? { viaAppeal: true } : {}),
      ...opts.extraMetadata,
    },
  });

  return {
    ops: [db.certificate.update({ where: { id: cert.id }, data }), db.auditLog.create({ data: auditEntry })] as const,
    event: plan.event,
    // A certificate can be suspended and reinstated again and again: each transition is its own event.
    eventSuffix: String(now.getTime()),
  };
}

// ─── The two routes that suspend and reinstate (PATCH, like revoke) ───────────

const reasonSchema = z.object({ reason: z.string().min(10).max(1000) });

/** Shared handler for PATCH /api/certificates/[id]/suspend and /reinstate. Same permission and throttle as revoke. */
export async function handleCertificateStatusRoute(
  req: NextRequest,
  params: Promise<{ id: string }>,
  to: "SUSPENDED" | "ACTIVE",
) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await can(session, "certifications:revoke"))) {
    return NextResponse.json({ error: "Forbidden — Certification Officer role required" }, { status: 403 });
  }

  const rl = await rateLimit(session.user.id, "cert-status", { limit: 30, windowMs: 60 * 60_000 });
  if (!rl.success) {
    return NextResponse.json(
      { error: "Too many certificate status changes. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSecs) } },
    );
  }

  const { id } = await params;
  const body = reasonSchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: body.error.flatten() }, { status: 400 });

  const cert = await db.certificate.findUnique({
    where: { id },
    select: { id: true, status: true, certificateNumber: true, userId: true, schemeId: true, deletedAt: true },
  });
  if (!cert || cert.deletedAt) return NextResponse.json({ error: "Certificate not found" }, { status: 404 });

  const check = checkCertificateTransition(cert.status, to);
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: 409 });

  const change = await prepareCertificateStatusChange(cert, to, { actorId: session.user.id, reason: body.data.reason });
  const [certificate] = await db.$transaction([...change.ops]);

  // Tell Truvera (id only; the reason never leaves CLMEP). Best effort: never undoes the change.
  await queueTruveraEvent(change.event, certificate.id, { suffix: change.eventSuffix });

  // Notify the holder: best effort, must not undo the change.
  await db.notification
    .create({
      data: {
        userId: certificate.userId,
        type: "SYSTEM_ALERT",
        title: to === "SUSPENDED" ? "Certificate Suspended" : "Certificate Reinstated",
        message:
          to === "SUSPENDED"
            ? `Your certificate ${certificate.certificateNumber} has been suspended. It is not valid while suspended. If you believe this is an error, please contact certifications@truemarkglobal.com.`
            : `Your certificate ${certificate.certificateNumber} has been reinstated and is valid again.`,
        link: `/verify/${certificate.certificateNumber}`,
      },
    })
    .catch(() => {});

  return NextResponse.json({ certificate });
}
