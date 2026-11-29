import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { auditLog } from "@/lib/audit";
import { generateCertificateNumber, generateOpenBadgeJwt, generateQrCode } from "@/lib/certificates";
import { addMonths } from "date-fns";
import { z } from "zod";
import { USER_ROLES } from "@/lib/constants";
import { can } from "@/lib/permissions";
import { CACHE_TAGS } from "@/lib/cache";
import { queueTruveraEvent } from "@/lib/truvera-outbound";

const schema = z.object({
  attemptId: z.string(),
  decision: z.enum(["approved", "rejected", "referred"]),
  justification: z.string().min(10),
});

// POST /api/certificates/generate — Certification Officer approves and issues certificate
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // ISO 17024 Cl.7.4 — only Certification Officers can make this decision
  if (!(await can(session, "decisions:manage"))) {
    return NextResponse.json({ error: "Forbidden — Certification Officer role required" }, { status: 403 });
  }

  const body = schema.safeParse(await req.json());
  if (!body.success) return NextResponse.json({ error: body.error.flatten() }, { status: 400 });

  const { attemptId, decision, justification } = body.data;

  // ── Fetch attempt data (outside transaction — read-only pre-checks) ─────────
  const attempt = await db.examAttempt.findFirst({
    where: { id: attemptId, status: "COMPLETED" },
    include: {
      user: {
        include: {
          profile: {
            select: {
              employer: true,
              sponsoringOrg: { select: { name: true } },
            },
          },
        },
      },
      examPaper: {
        include: { scheme: true },
      },
      certificationDecision: true,
    },
  });
  if (!attempt) return NextResponse.json({ error: "Attempt not found or not completed" }, { status: 404 });

  // Practice attempts are explicitly excluded from certification eligibility —
  // they exist purely so a candidate can try the real question format at no
  // stakes, and must never be able to reach a real certificate.
  if (attempt.examPaper.isPractice) {
    return NextResponse.json({ error: "Practice exam attempts are not eligible for certification." }, { status: 422 });
  }

  // ── ISO 17024 Cl.7.4 — duty separation: actual DB check ───────────────────
  // A Certification Officer must not have been the Trainer or Examiner for this
  // candidate. Only SUPER_ADMIN bypasses this rule (fully audit-logged).
  if (session.user.role !== USER_ROLES.SUPER_ADMIN) {
    // Check 1: officer created (and thus trained) any course this candidate is enrolled in
    const trainerConflict = await db.course.findFirst({
      where: {
        creatorId: session.user.id,
        enrolments: { some: { userId: attempt.userId } },
      },
    });
    if (trainerConflict) {
      return NextResponse.json(
        { error: "Forbidden — ISO 17024 separation of duties: you have a trainer relationship with this candidate." },
        { status: 403 },
      );
    }

    // Check 2: officer graded this attempt (acted as examiner)
    const examinerConflict = await db.examGrade.findFirst({
      where: { attemptId, examinerId: session.user.id },
    });
    if (examinerConflict) {
      return NextResponse.json(
        { error: "Forbidden — ISO 17024 separation of duties: you acted as an examiner (graded questions) in this attempt and cannot issue the certificate." },
        { status: 403 },
      );
    }

    // Check 3: officer has a declared, active conflict of interest with this candidate.
    // ISO 17024 Cl.4.3 — impartiality obligations require that a declared COI
    // blocks certification decisions regardless of role separation.
    // Only non-expired declarations where hasConflict is true are blocking.
    // Prefer a subject-specific match (this declaration names THIS candidate)
    // over a blanket block — a structured impartiality-risk process, not just
    // "any active COI blocks everything regardless of who it's actually about".
    // A blanket declaration (subjectUserId: null) still blocks every case,
    // matching the original conservative behaviour.
    const coiConflict = await db.cOIDeclaration.findFirst({
      where: {
        userId: session.user.id,
        hasConflict: true,
        expiresAt: { gt: new Date() }, // only active declarations
        OR: [{ subjectUserId: attempt.userId }, { subjectUserId: null }],
      },
    });
    if (coiConflict) {
      return NextResponse.json(
        {
          error:
            "Forbidden — ISO 17024 Cl.4.3: you have an active conflict-of-interest declaration. " +
            "A colleague without a declared conflict must process this certification decision.",
        },
        { status: 403 },
      );
    }
  }

  // ── Idempotent decision creation ───────────────────────────────────────────
  // If a prior request wrote the decision record but failed before issuing the
  // certificate (network error, generation failure, etc.), allow a retry by
  // reusing the existing record. Only treat it as truly "done" once a certificate
  // row also exists, since that is the terminal state.
  let certDecision: Awaited<ReturnType<typeof db.certificationDecision.create>>;
  // Track whether we created the decision in THIS request so we only clean it up on failure
  // if we own it — reused decisions already have their own audit trail.
  let decisionCreatedHere = false;

  const existingDecision = await db.certificationDecision.findUnique({ where: { attemptId } });
  if (existingDecision) {
    const existingCert = await db.certificate.findUnique({ where: { decisionId: existingDecision.id } });
    if (existingCert) {
      // Bug 4 — a certificate can exist without an audit log if a prior request created it
      // but the compensating certificate.delete silently failed. Detect this by checking for
      // the CERTIFICATE_ISSUED audit entry. If absent the cert is untracked; delete it and retry.
      const certAuditEntry = await db.auditLog.findFirst({
        where: { entityType: "Certificate", entityId: existingCert.id, action: "CERTIFICATE_ISSUED" },
      });
      if (certAuditEntry) {
        return NextResponse.json({ error: "Decision already made for this attempt" }, { status: 409 });
      }
      // Stranded certificate (no audit trail) — clean it up so this request can proceed.
      await db.certificate.delete({ where: { id: existingCert.id } }).catch(() => {});
    }
    // Decision exists but no valid certificate — reuse and retry.
    certDecision = existingDecision;
  } else {
    try {
      certDecision = await db.certificationDecision.create({
        data: { attemptId, certificationOfficerId: session.user.id, decision, justification },
      });
      decisionCreatedHere = true;
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") {
        return NextResponse.json({ error: "Decision already made for this attempt" }, { status: 409 });
      }
      throw err;
    }
    await auditLog({
      userId: session.user.id,
      action: "CERTIFICATION_DECISION",
      entityType: "CertificationDecision",
      entityId: certDecision.id,
      metadata: { decision, attemptId, candidateId: attempt.userId, justification },
    });
    // Tell Truvera a certification decision was taken (id only). Best effort: never blocks or undoes the decision.
    await queueTruveraEvent("decision.taken", certDecision.id);
  }

  // C3: Guard — an "approved" decision must only proceed to certificate issuance
  // when the candidate actually passed. Checked AFTER the decision record is
  // committed (TOCTOU-safe): a concurrent duplicate "approve" request is now
  // caught by the existingDecision/idempotency path above instead of racing
  // this check against a `passed` value that could change between the two
  // requests' reads. The decision record is intentionally kept, not deleted —
  // it's a legitimate audit trail entry that an officer attempted to approve
  // an attempt that wasn't actually passed.
  if (decision === "approved" && attempt.passed !== true) {
    return NextResponse.json(
      {
        error:
          `Cannot approve: the candidate's attempt has not been marked as passed ` +
          `(passed=${attempt.passed ?? "null"}). Grade the attempt first.`,
      },
      { status: 422 },
    );
  }

  if (decision !== "approved") {
    await db.notification.create({
      data: {
        userId: attempt.userId,
        type: "SYSTEM_ALERT",
        title: `Certification ${decision === "rejected" ? "Not Awarded" : "Referred for Review"}`,
        message:
          decision === "rejected"
            ? "Your certification application was not successful. You may appeal this decision."
            : "Your application has been referred for further review. You will be contacted shortly.",
        link: "/appeals/new",
      },
    });
    return NextResponse.json({ decision, certDecisionId: certDecision.id });
  }

  // ── Issue certificate ──────────────────────────────────────────────────────
  const scheme = attempt.examPaper.scheme;
  if (!scheme) return NextResponse.json({ error: "No scheme linked to this exam" }, { status: 400 });

  // M: cert date edge case — validityMonths must be positive so expiresAt > issuedAt.
  if (scheme.validityMonths <= 0) {
    return NextResponse.json(
      { error: "Scheme has an invalid validity period (must be at least 1 month). Update the scheme before issuing certificates." },
      { status: 422 },
    );
  }

  const certNumber = await generateCertificateNumber();
  const issuedAt = new Date();
  const expiresAt = addMonths(issuedAt, scheme.validityMonths);

  let openBadgeJson: Awaited<ReturnType<typeof generateOpenBadgeJwt>>["json"];
  let openBadgeJwt: string;
  let qrCodeUrl: string;
  try {
    const badge = await generateOpenBadgeJwt({
      certificateId: certDecision.id,
      certificateNumber: certNumber,
      candidateId: attempt.userId,
      candidateName: `${attempt.user.firstName} ${attempt.user.lastName}`,
      candidateEmail: attempt.user.email,
      schemeName: scheme.name,
      schemeCode: scheme.code,
      issuedAt,
      expiresAt,
    });
    openBadgeJson = badge.json;
    openBadgeJwt = badge.jwt;
    qrCodeUrl = await generateQrCode(certNumber);
  } catch (err) {
    console.error("[certificates/generate] badge/qr generation failed", err);
    // Only delete the decision if we created it in this request — reused decisions
    // belong to a prior request and already have their own audit trail entry.
    if (decisionCreatedHere) {
      await db.certificationDecision.delete({ where: { id: certDecision.id } }).catch(() => {});
    }
    return NextResponse.json({ error: "Certificate generation failed. Please try again." }, { status: 500 });
  }

  // Certificate create + audit log written sequentially with a compensating
  // delete if the follow-up writes fail. The interactive $transaction callback
  // form is incompatible with PgBouncer transaction-pooling mode (Supabase).
  // The compensating delete preserves the invariant: a certificate row must
  // always have a corresponding audit trail entry (ISO 17024 Cl.9.5).
  const certificate = await db.certificate.create({
    data: {
      userId: attempt.userId,
      schemeId: scheme.id,
      decisionId: certDecision.id,
      certificateNumber: certNumber,
      status: "ACTIVE",
      issuedAt,
      expiresAt,
      openBadgeJson: openBadgeJson,
      openBadgeJwt,
      qrCodeUrl,
      // Cl.7.1 ISO 17024 — immutable snapshots of the scheme at issuance.
      // If the scheme is renamed or the standard version updated, the cert
      // record still reflects exactly what the candidate was certified against.
      schemeNameSnapshot: scheme.name,
      schemeCodeSnapshot: scheme.code,
      standardVersion: scheme.standardVersion ?? "ISO/IEC 17024:2012",
      examPaperTitleSnapshot: attempt.examPaper.title,
      candidateEmployerSnapshot: attempt.user.profile?.employer ?? null,
      sponsoringOrgNameSnapshot: attempt.user.profile?.sponsoringOrg?.name ?? null,
    },
  });

  try {
    if (scheme.cpdHoursRequired > 0) {
      await db.cPDRecord.create({
        data: {
          userId: attempt.userId,
          schemeId: scheme.id,
          title: `${scheme.name} — Certification Examination`,
          type: "course_completion",
          hoursLogged: scheme.cpdHoursRequired,
          activityDate: issuedAt,
          status: "approved",
          reviewNote: "Auto-credited on certification",
        },
      });
    }

    await auditLog({
      userId: session.user.id,
      action: "CERTIFICATE_ISSUED",
      entityType: "Certificate",
      entityId: certificate.id,
      metadata: { certNumber, schemeCode: scheme.code, candidateId: attempt.userId, expiresAt },
    });
  } catch (err) {
    // Compensate: delete the certificate row so the issuance is not untracked.
    await db.certificate.delete({ where: { id: certificate.id } }).catch(() => {});
    throw err;
  }

  revalidateTag(CACHE_TAGS.certificate, {});

  // Tell Truvera a certificate was issued (id only) so its register refreshes now, not at the next scheduled read.
  await queueTruveraEvent("certificate.issued", certificate.id);

  // Notification is best-effort — failure must not roll back the certificate.
  await db.notification.create({
    data: {
      userId: attempt.userId,
      type: "SYSTEM_ALERT",
      title: `Certificate Issued — ${scheme.name}`,
      message: `Congratulations! Your ${scheme.name} certificate (${certNumber}) has been issued. Valid until ${expiresAt.toLocaleDateString()}.`,
      link: `/verify/${certNumber}`,
    },
  }).catch(() => {});

  return NextResponse.json({ certificate }, { status: 201 });
}
