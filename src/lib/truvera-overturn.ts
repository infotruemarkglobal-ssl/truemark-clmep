/**
 * Applying an appeal outcome Truvera has decided (`POST /api/v1/body/decisions/{id}/overturn`).
 *
 * An appeal about a person's certification is decided by one independent decider in Truvera (ISO/IEC 17024 9.8.4). When it succeeds,
 * Truvera tells CLMEP, and CLMEP applies it to its own records:
 *
 *  - the original DECISION is marked overturned (date, outcome, Truvera's case reference). It is kept, with its history; never deleted.
 *  - the CERTIFICATE changes status only if `newStatus` is given (active, suspended or withdrawn); otherwise it is left as it is.
 *  - IDEMPOTENT on {decision id} + reasonRef: the same call again answers 200 and changes nothing.
 *  - REFUSED with 409 if the decision does not exist, or was already overturned under a different case reference. (Not 404: Truvera
 *    reads a 404 as "CLMEP does not support this yet".)
 *  - Truvera is told, with ids only: `decision.taken`, plus `certificate.reinstated` / `.suspended` / `.withdrawn` when the status moved.
 *
 * `reasonRef` is Truvera's case reference. It carries no appellant name and no reasons, and CLMEP stores it as given.
 */
import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { prepareAuditEntry } from "@/lib/audit";
import { checkCertificateTransition, prepareCertificateStatusChange, type CertificateTarget } from "@/lib/certificate-status";
import { queueTruveraEvent } from "@/lib/truvera-outbound";

const isDate = (s: string) => !Number.isNaN(Date.parse(s));

export const overturnSchema = z.object({
  outcome: z.enum(["upheld", "partly_upheld"]),
  // A reference, not prose: a short token, so a name or the appellant's reasons cannot be passed in it by accident.
  reasonRef: z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]*$/, "reasonRef must be a case reference, not free text"),
  decidedAt: z.string().refine(isDate, "decidedAt must be a date").transform((s) => new Date(s)),
  newStatus: z.enum(["active", "suspended", "withdrawn"]).optional(),
});
export type OverturnInput = z.infer<typeof overturnSchema>;

const TARGET: Record<NonNullable<OverturnInput["newStatus"]>, CertificateTarget> = {
  active: "ACTIVE",
  suspended: "SUSPENDED",
  withdrawn: "REVOKED",
};

export type OverturnResult =
  | { ok: true; duplicate: boolean; decisionId: string; certificateStatus: string | null }
  | { ok: false; status: 409 | 422 | 500; error: string };

/** A short stable token for an event id (Truvera's reasonRef can be up to 100 characters; an event id is at most 120). */
const refToken = (reasonRef: string) => createHash("sha256").update(reasonRef).digest("hex").slice(0, 12);

export async function overturnDecision(decisionId: string, input: OverturnInput): Promise<OverturnResult> {
  const decision = await db.certificationDecision.findUnique({
    where: { id: decisionId },
    select: {
      id: true,
      overturnedAt: true,
      overturnReasonRef: true,
      certificate: { select: { id: true, status: true, certificateNumber: true, userId: true, schemeId: true, deletedAt: true } },
    },
  });
  if (!decision) return { ok: false, status: 409, error: "There is no such decision" };

  if (decision.overturnedAt) {
    // The same case again (a retry): accepted, nothing changes.
    if (decision.overturnReasonRef === input.reasonRef) {
      return { ok: true, duplicate: true, decisionId: decision.id, certificateStatus: decision.certificate?.status ?? null };
    }
    return { ok: false, status: 409, error: "This decision was already overturned" };
  }

  // Work out the certificate change BEFORE writing anything, so a refusal leaves everything as it was.
  const cert = decision.certificate && !decision.certificate.deletedAt ? decision.certificate : null;
  let target: CertificateTarget | null = null;
  if (input.newStatus) {
    if (!cert) return { ok: false, status: 422, error: "This decision has no certificate to change" };
    const wanted = TARGET[input.newStatus];
    // Already in the wanted state is fine: the decision is still marked, the certificate is left alone.
    if (wanted !== cert.status) {
      const check = checkCertificateTransition(cert.status, wanted, { viaAppeal: true });
      if (!check.ok) return { ok: false, status: 422, error: check.error };
      target = wanted;
    }
  }

  // Claim the decision first. Only one of two concurrent calls can match `overturnedAt: null`; the loser re-reads and answers 200 or 409.
  const claim = await db.certificationDecision.updateMany({
    where: { id: decision.id, overturnedAt: null },
    data: { overturnedAt: input.decidedAt, overturnOutcome: input.outcome, overturnReasonRef: input.reasonRef },
  });
  if (claim.count === 0) {
    const now = await db.certificationDecision.findUnique({
      where: { id: decision.id },
      select: { overturnReasonRef: true, certificate: { select: { status: true } } },
    });
    if (now?.overturnReasonRef === input.reasonRef) {
      return { ok: true, duplicate: true, decisionId: decision.id, certificateStatus: now.certificate?.status ?? null };
    }
    return { ok: false, status: 409, error: "This decision was already overturned" };
  }

  try {
    const decisionAudit = await prepareAuditEntry({
      userId: null, // done by the certification body's system, not by a CLMEP user
      action: "DECISION_OVERTURNED",
      entityType: "CertificationDecision",
      entityId: decision.id,
      metadata: {
        outcome: input.outcome,
        reasonRef: input.reasonRef,
        decidedAt: input.decidedAt.toISOString(),
        newStatus: input.newStatus ?? null,
        certificateId: cert?.id ?? null,
      },
    });
    const ops: Prisma.PrismaPromise<unknown>[] = [db.auditLog.create({ data: decisionAudit })];
    let change: Awaited<ReturnType<typeof prepareCertificateStatusChange>> | null = null;
    if (cert && target) {
      change = await prepareCertificateStatusChange(cert, target, {
        actorId: null,
        reason: `Appeal outcome (case ${input.reasonRef})`,
        viaAppeal: true,
        extraMetadata: { reasonRef: input.reasonRef, decisionId: decision.id },
      });
    }
    // Array form, like the rest of the certificate code (PgBouncer-safe): the certificate change and its audit rows land together.
    await db.$transaction([...(change?.ops ?? []), ...ops]);

    await queueTruveraEvent("decision.taken", decision.id, { suffix: `overturn-${refToken(input.reasonRef)}` });
    if (change && cert) await queueTruveraEvent(change.event, cert.id, { suffix: change.eventSuffix });

    return { ok: true, duplicate: false, decisionId: decision.id, certificateStatus: target ? ({ ACTIVE: "ACTIVE", SUSPENDED: "SUSPENDED", REVOKED: "REVOKED" } as const)[target] : (cert?.status ?? null) };
  } catch (err) {
    // The decision was claimed but the rest did not land: release the claim so Truvera can retry, and say so.
    await db.certificationDecision
      .updateMany({ where: { id: decision.id, overturnReasonRef: input.reasonRef }, data: { overturnedAt: null, overturnOutcome: null, overturnReasonRef: null } })
      .catch(() => {});
    console.error("[truvera] overturn failed after claiming the decision; claim released", err);
    return { ok: false, status: 500, error: "Could not apply the appeal outcome; nothing was changed. Please retry." };
  }
}
