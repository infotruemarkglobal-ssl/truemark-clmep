/**
 * Truvera governs, CLMEP operates. Truvera pushes two things here and CLMEP enforces them:
 *
 *  1. SCHEME VERSIONS (`PUT /api/v1/body/schemes/{code}`). CLMEP keeps what Truvera sent and may run or offer a scheme only while at
 *     least one of its versions is `approved`. A scheme whose versions are all `retired`, or that Truvera has never sent, is not
 *     runnable. (CLMEP does not copy a version's `content` onto its own scheme settings: the version is kept as the record of what
 *     was approved, and changing a live scheme's pass mark or validity from outside stays a decision for CLMEP's own administrators.)
 *
 *  2. PERSONNEL (`PUT /api/v1/body/personnel/{clmepUserId}`). An examiner, invigilator or trainer may be assigned only while their
 *     status is `authorised`, for a scheme in their `schemeCodes`, and before `validTo`.
 *
 * ENFORCEMENT IS A SWITCH: `TRUVERA_ENFORCE=true`. Storing what Truvera sends is always on, but refusing is off until the owner turns
 * it on, because the moment it is on every scheme and every examiner needs a record from Truvera. Turn it on once Truvera has sent
 * the approved schemes and the authorised people; until then nothing in CLMEP changes.
 */
import { z } from "zod";
import { db } from "@/lib/db";
import { auditLog } from "@/lib/audit";
import { screenExaminer } from "@/lib/truvera-outbound";

export const truveraEnforcing = (env: NodeJS.ProcessEnv = process.env): boolean => env.TRUVERA_ENFORCE === "true";

// ─── What Truvera sends ───────────────────────────────────────────────────────

export const SCHEME_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/;
/** A scheme's content is a few kilobytes of text; anything near this is a mistake or an attack. */
export const MAX_BODY_BYTES = 256 * 1024;

const isDate = (s: string) => !Number.isNaN(Date.parse(s));

export const schemeVersionSchema = z.object({
  code: z.string().regex(SCHEME_CODE),
  version: z.union([z.string().min(1).max(40), z.number().int().nonnegative()]).transform(String),
  name: z.string().min(1).max(200),
  status: z.enum(["approved", "retired"]),
  approvalId: z.string().min(1).max(100),
  approvedAt: z.string().refine(isDate, "approvedAt must be a date").transform((s) => new Date(s)),
  content: z.record(z.string(), z.unknown()),
});
export type SchemeVersionInput = z.infer<typeof schemeVersionSchema>;

export const PERSONNEL_ROLES = ["examiner", "invigilator", "trainer"] as const;
export type PersonnelRole = (typeof PERSONNEL_ROLES)[number];

export const personnelSchema = z.object({
  clmepUserId: z.string().min(1).max(64),
  role: z.enum(PERSONNEL_ROLES),
  status: z.enum(["authorised", "suspended", "withdrawn", "proposed"]),
  schemeCodes: z.array(z.string().regex(SCHEME_CODE)).max(200),
  validTo: z.string().refine(isDate, "validTo must be a date").transform((s) => new Date(s)).nullable().optional(),
});
export type PersonnelInput = z.infer<typeof personnelSchema>;

/** Reads a request body as JSON, refusing anything over MAX_BODY_BYTES before parsing it. */
export async function readJsonBody(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return { ok: false, status: 413, error: "Body too large" };
  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return { ok: false, status: 413, error: "Body too large" };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "Body is not valid JSON" };
  }
}

// ─── Storing ──────────────────────────────────────────────────────────────────

/** Idempotent: the same (code, version) sent again replaces the earlier copy, so a retire after an approve is just a second PUT. */
export async function storeSchemeVersion(input: SchemeVersionInput) {
  const data = {
    name: input.name,
    status: input.status,
    approvalId: input.approvalId,
    approvedAt: input.approvedAt,
    content: JSON.stringify(input.content),
  };
  return db.truveraSchemeVersion.upsert({
    where: { code_version: { code: input.code, version: input.version } },
    create: { code: input.code, version: input.version, ...data },
    update: data,
    select: { id: true, code: true, version: true, status: true },
  });
}

export async function storePersonnel(input: PersonnelInput) {
  const data = {
    status: input.status,
    schemeCodes: JSON.stringify([...new Set(input.schemeCodes)]),
    validTo: input.validTo ?? null,
  };
  return db.truveraPersonnel.upsert({
    where: { userId_role: { userId: input.clmepUserId, role: input.role } },
    create: { userId: input.clmepUserId, role: input.role, ...data },
    update: data,
    select: { id: true, userId: true, role: true, status: true },
  });
}

// ─── Schemes: may this one be run or offered? ─────────────────────────────────

export type Gate = { ok: true } | { ok: false; error: string };

export async function schemeRunnable(code: string | null | undefined): Promise<Gate> {
  if (!truveraEnforcing() || !code) return { ok: true };
  const approved = await db.truveraSchemeVersion.count({ where: { code, status: "approved" } });
  return approved > 0
    ? { ok: true }
    : { ok: false, error: `The scheme ${code} has no version approved by the certification body, so it cannot be run or offered.` };
}

/** For listings: the scheme codes that may be offered, or null when nothing is being enforced (offer everything as before). */
export async function offerableSchemeCodes(): Promise<Set<string> | null> {
  if (!truveraEnforcing()) return null;
  const rows = await db.truveraSchemeVersion.findMany({ where: { status: "approved" }, select: { code: true }, distinct: ["code"] });
  return new Set(rows.map((r) => r.code));
}

// ─── People: may this one be assigned? ────────────────────────────────────────

interface PersonnelRecord {
  status: string;
  schemeCodes: string;
  validTo: Date | null;
}

/** Pure rule: authorised, not past `validTo`, and the scheme (when there is one) is in their list. */
export function personAuthorised(rec: PersonnelRecord | null, schemeCode: string | null | undefined, on: Date): boolean {
  if (!rec || rec.status !== "authorised") return false;
  if (rec.validTo && rec.validTo.getTime() < on.getTime()) return false;
  if (!schemeCode) return true;
  let codes: unknown;
  try {
    codes = JSON.parse(rec.schemeCodes);
  } catch {
    return false;
  }
  return Array.isArray(codes) && codes.includes(schemeCode);
}

export async function personAssignable(
  input: { userId: string; role: PersonnelRole; schemeCode?: string | null; on?: Date },
): Promise<Gate> {
  if (!truveraEnforcing()) return { ok: true };
  const rec = await db.truveraPersonnel.findUnique({
    where: { userId_role: { userId: input.userId, role: input.role } },
    select: { status: true, schemeCodes: true, validTo: true },
  });
  if (personAuthorised(rec, input.schemeCode, input.on ?? new Date())) return { ok: true };
  const forScheme = input.schemeCode ? ` for ${input.schemeCode}` : "";
  return { ok: false, error: `You are not currently authorised by the certification body to act as ${input.role}${forScheme}.` };
}

/**
 * Before an examiner is assigned to an attempt: (1) CLMEP's own record of the authorisation Truvera pushed, then (2) Truvera's live
 * answer on whether this examiner may assess this candidate (impartiality). Refuses on either. If Truvera cannot be reached, the
 * assignment goes ahead and the gap is written to the audit log, unless TRUVERA_SCREEN_FAIL_CLOSED=true.
 */
export async function examinerAssignable(input: {
  examinerId: string;
  candidateId: string;
  schemeCode: string | null | undefined;
  attemptId: string;
}): Promise<Gate> {
  const own = await personAssignable({ userId: input.examinerId, role: "examiner", schemeCode: input.schemeCode });
  if (!own.ok) return own;

  const screen = await screenExaminer({ examinerId: input.examinerId, candidateRef: input.candidateId, schemeCode: input.schemeCode });
  if (screen.outcome === "blocked") {
    await auditLog({
      userId: input.examinerId,
      action: "TRUVERA_SCREEN_BLOCKED",
      entityType: "ExamAttempt",
      entityId: input.attemptId,
      metadata: { reason: screen.reason, schemeCode: input.schemeCode ?? null },
    });
    return { ok: false, error: `The certification body does not allow you to assess this candidate: ${screen.reason}` };
  }
  if (screen.outcome === "unavailable") {
    await auditLog({
      userId: input.examinerId,
      action: "TRUVERA_SCREEN_UNAVAILABLE",
      entityType: "ExamAttempt",
      entityId: input.attemptId,
      metadata: { detail: screen.detail, failClosed: process.env.TRUVERA_SCREEN_FAIL_CLOSED === "true" },
    });
    if (process.env.TRUVERA_SCREEN_FAIL_CLOSED === "true") {
      return { ok: false, error: "The certification body's check could not be completed. Please try again shortly." };
    }
  }
  return { ok: true };
}
