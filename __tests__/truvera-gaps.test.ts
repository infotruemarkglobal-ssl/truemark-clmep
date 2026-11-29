/**
 * Certificate suspend / reinstate, the appeal overturn Truvera calls, the exam statistics Truvera reads, invigilator assignment, and
 * the events these send. No database and no network: `@/lib/db`, auth, permissions, the rate limiter, the audit log and the outbound
 * event queue are mocked.
 */
import { NextRequest } from "next/server";

const db = {
  certificate: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn() },
  certificationDecision: { findUnique: jest.fn(), updateMany: jest.fn() },
  auditLog: { create: jest.fn(), findMany: jest.fn() },
  notification: { create: jest.fn() },
  examAttempt: { findMany: jest.fn() },
  appeal: { findMany: jest.fn() },
  proctoringSession: { findUnique: jest.fn(), updateMany: jest.fn() },
  proctoringIncident: { findUnique: jest.fn(), update: jest.fn() },
  truveraPersonnel: { findUnique: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock("@/lib/db", () => ({ db }));
const authMock = jest.fn();
jest.mock("@/lib/auth", () => ({ auth: (...a: unknown[]) => authMock(...a) }));
const can = jest.fn();
jest.mock("@/lib/permissions", () => ({ can: (...a: unknown[]) => can(...a) }));
const rateLimit = jest.fn();
jest.mock("@/lib/rate-limit", () => ({ rateLimit: (...a: unknown[]) => rateLimit(...a), getClientIp: () => "203.0.113.9" }));
const auditLog = jest.fn();
const prepareAuditEntry = jest.fn();
jest.mock("@/lib/audit", () => ({ auditLog: (...a: unknown[]) => auditLog(...a), prepareAuditEntry: (...a: unknown[]) => prepareAuditEntry(...a) }));
const queueTruveraEvent = jest.fn();
jest.mock("@/lib/truvera-outbound", () => ({
  ...jest.requireActual("@/lib/truvera-outbound"),
  queueTruveraEvent: (...a: unknown[]) => queueTruveraEvent(...a),
}));

import { PATCH as suspendRoute } from "@/app/api/certificates/[id]/suspend/route";
import { PATCH as reinstateRoute } from "@/app/api/certificates/[id]/reinstate/route";
import { PATCH as revokeRoute } from "@/app/api/certificates/[id]/revoke/route";
import { POST as overturnRoute } from "@/app/api/v1/body/decisions/[id]/overturn/route";
import { GET as statsRoute } from "@/app/api/v1/body/exam-statistics/route";
import { POST as claimRoute } from "@/app/api/exams/proctoring/sessions/[sessionId]/claim/route";
import { PATCH as reviewIncidentRoute } from "@/app/api/exams/proctoring/incident/[incidentId]/route";
import { checkCertificateTransition, prepareCertificateStatusChange } from "@/lib/certificate-status";
import { overturnDecision } from "@/lib/truvera-overturn";
import { aggregateStatistics, buildExamStatistics, parsePeriod, StatisticsError } from "@/lib/truvera-statistics";

const KEY = "k".repeat(40);
const BEARER = { authorization: `Bearer ${KEY}` };
const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const json = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(url, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });

const setEnv = (env: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

const cert = (over: Record<string, unknown> = {}) => ({
  id: "cert1",
  status: "ACTIVE",
  certificateNumber: "TG-2026-AAAA",
  userId: "cand1",
  schemeId: "scheme1",
  deletedAt: null,
  ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  setEnv({ TRUVERA_INTEGRATION_KEY: KEY, TRUVERA_ENFORCE: undefined });
  authMock.mockResolvedValue({ user: { id: "officer1", role: "CERTIFICATION_OFFICER" } });
  can.mockResolvedValue(true);
  rateLimit.mockResolvedValue({ success: true });
  prepareAuditEntry.mockImplementation(async (o: { action: string }) => ({ audit: o.action, ...o }));
  db.certificate.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...cert(), ...data }));
  db.auditLog.create.mockImplementation(async ({ data }: { data: unknown }) => data);
  db.notification.create.mockResolvedValue({});
  db.$transaction.mockImplementation(async (ops: Promise<unknown>[]) => Promise.all(ops));
});
afterAll(() => setEnv({ TRUVERA_INTEGRATION_KEY: undefined }));

// ─── Gap 1: suspend and reinstate ─────────────────────────────────────────────
describe("certificate status rules", () => {
  it.each([
    ["ACTIVE", "SUSPENDED", {}, true],
    ["SUSPENDED", "ACTIVE", {}, true],
    ["ACTIVE", "REVOKED", {}, true],
    ["SUSPENDED", "REVOKED", {}, true],
    ["EXPIRED", "REVOKED", {}, true],
    ["SUSPENDED", "SUSPENDED", {}, false],
    ["REVOKED", "REVOKED", {}, false],
    ["ACTIVE", "ACTIVE", {}, false],
    ["REVOKED", "ACTIVE", {}, false], // a withdrawn certificate is restored only by an appeal
    ["REVOKED", "SUSPENDED", {}, false],
    ["EXPIRED", "SUSPENDED", {}, false],
    ["EXPIRED", "ACTIVE", {}, false],
    ["LAPSED", "ACTIVE", {}, false],
    ["REVOKED", "ACTIVE", { viaAppeal: true }, true],
    ["REVOKED", "SUSPENDED", { viaAppeal: true }, true],
    ["EXPIRED", "ACTIVE", { viaAppeal: true }, false], // even an appeal cannot make an expired certificate valid
  ])("%s -> %s %j allowed: %s", (from, to, opts, allowed) => {
    expect(checkCertificateTransition(from, to as "ACTIVE" | "SUSPENDED" | "REVOKED", opts).ok).toBe(allowed);
  });

  it("writes the right fields, and keeps the history in the audit entry, not the live row", async () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const sus = await prepareCertificateStatusChange(cert(), "SUSPENDED", { actorId: "officer1", reason: "Complaint under review", now });
    expect(db.certificate.update).toHaveBeenLastCalledWith({
      where: { id: "cert1" },
      data: { status: "SUSPENDED", suspendedAt: now, suspensionReason: "Complaint under review", revokedAt: null, revocationReason: null },
    });
    expect(sus.event).toBe("certificate.suspended");
    expect(sus.eventSuffix).toBe(String(now.getTime()));

    await prepareCertificateStatusChange(cert({ status: "SUSPENDED" }), "ACTIVE", { actorId: "officer1", reason: "Cleared after review", now });
    expect(db.certificate.update).toHaveBeenLastCalledWith({
      where: { id: "cert1" },
      data: { status: "ACTIVE", suspendedAt: null, suspensionReason: null, revokedAt: null, revocationReason: null },
    });
    expect(prepareAuditEntry).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "CERTIFICATE_REINSTATED", metadata: expect.objectContaining({ from: "SUSPENDED", to: "ACTIVE", reason: "Cleared after review" }) }),
    );

    const rev = await prepareCertificateStatusChange(cert(), "REVOKED", { actorId: null, reason: "Appeal outcome (case APL-1)", now, viaAppeal: true });
    expect(db.certificate.update).toHaveBeenLastCalledWith({
      where: { id: "cert1" },
      data: { status: "REVOKED", revokedAt: now, revocationReason: "Appeal outcome (case APL-1)" },
    });
    expect(rev.event).toBe("certificate.withdrawn");
  });
});

describe("PATCH /api/certificates/[id]/suspend and /reinstate", () => {
  const call = (route: typeof suspendRoute, body: unknown = { reason: "Pending investigation of a complaint" }) =>
    route(json("http://localhost/api/certificates/cert1/x", "PATCH", body), ctx({ id: "cert1" }));

  it("needs a session, the revoke permission, and is throttled", async () => {
    authMock.mockResolvedValue(null);
    expect((await call(suspendRoute)).status).toBe(401);
    authMock.mockResolvedValue({ user: { id: "u", role: "CANDIDATE" } });
    can.mockResolvedValue(false);
    expect((await call(suspendRoute)).status).toBe(403);
    can.mockResolvedValue(true);
    rateLimit.mockResolvedValue({ success: false, retryAfterSecs: 60 });
    expect((await call(suspendRoute)).status).toBe(429);
    expect(db.certificate.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a missing certificate, a short reason, and a wrong state", async () => {
    db.certificate.findUnique.mockResolvedValue(null);
    expect((await call(suspendRoute)).status).toBe(404);
    db.certificate.findUnique.mockResolvedValue(cert());
    expect((await call(suspendRoute, { reason: "short" })).status).toBe(400);
    db.certificate.findUnique.mockResolvedValue(cert({ status: "SUSPENDED" }));
    expect((await call(suspendRoute)).status).toBe(409);
    db.certificate.findUnique.mockResolvedValue(cert({ status: "ACTIVE" }));
    expect((await call(reinstateRoute)).status).toBe(409);
    db.certificate.findUnique.mockResolvedValue(cert({ status: "REVOKED" }));
    expect((await call(reinstateRoute)).status).toBe(409);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("suspends an active certificate, audits it, tells Truvera (id only) and notifies the holder", async () => {
    db.certificate.findUnique.mockResolvedValue(cert());
    const res = await call(suspendRoute);
    expect(res.status).toBe(200);
    expect((await res.json()).certificate.status).toBe("SUSPENDED");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(prepareAuditEntry).toHaveBeenCalledWith(expect.objectContaining({ action: "CERTIFICATE_SUSPENDED", userId: "officer1" }));
    expect(queueTruveraEvent).toHaveBeenCalledWith("certificate.suspended", "cert1", { suffix: expect.stringMatching(/^\d+$/) });
    expect(JSON.stringify(queueTruveraEvent.mock.calls)).not.toMatch(/investigation|complaint/i); // the reason never leaves CLMEP
    expect(db.notification.create).toHaveBeenCalled();
  });

  it("reinstates a suspended certificate and reports certificate.reinstated", async () => {
    db.certificate.findUnique.mockResolvedValue(cert({ status: "SUSPENDED" }));
    const res = await call(reinstateRoute, { reason: "Investigation closed: no case to answer" });
    expect(res.status).toBe(200);
    expect(queueTruveraEvent).toHaveBeenCalledWith("certificate.reinstated", "cert1", { suffix: expect.any(String) });
  });
});

// ─── Revoke: a second withdrawal must be a new event ──────────────────────────
describe("PATCH /api/certificates/[id]/revoke event", () => {
  it("reports certificate.withdrawn with a suffix from the revocation time, so a later withdrawal is not swallowed as a duplicate", async () => {
    const revokedAt = new Date("2026-12-03T09:00:00Z");
    db.certificate.findUnique.mockResolvedValue(cert());
    db.certificate.update.mockResolvedValue({ ...cert(), status: "REVOKED", revokedAt });
    const res = await revokeRoute(json("http://localhost/x", "PATCH", { reason: "Misconduct established after review" }), ctx({ id: "cert1" }));
    expect(res.status).toBe(200);
    expect(queueTruveraEvent).toHaveBeenCalledWith("certificate.withdrawn", "cert1", { suffix: String(revokedAt.getTime()) });
  });
});

// ─── Truvera overturns a decision ─────────────────────────────────────────────
describe("POST /api/v1/body/decisions/{id}/overturn", () => {
  const body = (over: Record<string, unknown> = {}) => ({ outcome: "upheld", reasonRef: "APL-2026-014", decidedAt: "2026-12-01T12:00:00Z", ...over });
  const call = (b: unknown, headers: Record<string, string> = BEARER, id = "dec1") =>
    overturnRoute(json(`http://localhost/api/v1/body/decisions/${id}/overturn`, "POST", b, headers), ctx({ id }));
  const decision = (over: Record<string, unknown> = {}) => ({ id: "dec1", overturnedAt: null, overturnReasonRef: null, certificate: cert({ status: "REVOKED" }), ...over });

  beforeEach(() => {
    db.certificationDecision.findUnique.mockResolvedValue(decision());
    db.certificationDecision.updateMany.mockResolvedValue({ count: 1 });
  });

  it("needs the shared key: 503 unset, 401 wrong or missing", async () => {
    setEnv({ TRUVERA_INTEGRATION_KEY: undefined });
    expect((await call(body())).status).toBe(503);
    setEnv({ TRUVERA_INTEGRATION_KEY: KEY });
    expect((await call(body(), {})).status).toBe(401);
    expect((await call(body(), { authorization: "Bearer nope" })).status).toBe(401);
    expect(db.certificationDecision.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a malformed body: outcome, free-text reasonRef, bad date, bad newStatus, bad JSON", async () => {
    expect((await call(body({ outcome: "dismissed" }))).status).toBe(400);
    expect((await call(body({ reasonRef: "Jane Doe says the exam was unfair" }))).status).toBe(400);
    expect((await call(body({ reasonRef: "" }))).status).toBe(400);
    expect((await call(body({ decidedAt: "soon" }))).status).toBe(400);
    expect((await call(body({ newStatus: "expired" }))).status).toBe(400);
    expect((await call("{not json")).status).toBe(400);
    expect(db.certificationDecision.updateMany).not.toHaveBeenCalled();
  });

  it("marks the decision overturned (kept, never deleted), records the case reference and date, and moves the certificate", async () => {
    const res = await call(body({ newStatus: "active" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: false, decisionId: "dec1", certificateStatus: "ACTIVE" });
    expect(db.certificationDecision.updateMany).toHaveBeenCalledWith({
      where: { id: "dec1", overturnedAt: null },
      data: { overturnedAt: new Date("2026-12-01T12:00:00Z"), overturnOutcome: "upheld", overturnReasonRef: "APL-2026-014" },
    });
    expect(db.certificate.update).toHaveBeenCalledWith({
      where: { id: "cert1" },
      data: { status: "ACTIVE", suspendedAt: null, suspensionReason: null, revokedAt: null, revocationReason: null },
    });
    // two audit rows: the decision overturn and the certificate status change, written with the update in one transaction
    expect(prepareAuditEntry).toHaveBeenCalledWith(expect.objectContaining({ action: "DECISION_OVERTURNED", userId: null }));
    expect(prepareAuditEntry).toHaveBeenCalledWith(expect.objectContaining({ action: "CERTIFICATE_REINSTATED", userId: null }));
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // reported back, ids only: decision.taken, plus certificate.reinstated because the status moved
    expect(queueTruveraEvent).toHaveBeenCalledWith("decision.taken", "dec1", { suffix: expect.stringMatching(/^overturn-[0-9a-f]{12}$/) });
    expect(queueTruveraEvent).toHaveBeenCalledWith("certificate.reinstated", "cert1", { suffix: expect.any(String) });
  });

  it.each([
    ["withdrawn", "ACTIVE", "REVOKED", "certificate.withdrawn"],
    ["suspended", "ACTIVE", "SUSPENDED", "certificate.suspended"],
    ["suspended", "REVOKED", "SUSPENDED", "certificate.suspended"],
    ["active", "SUSPENDED", "ACTIVE", "certificate.reinstated"],
  ])("newStatus %s on a %s certificate -> %s, reports %s", async (newStatus, from, to, event) => {
    db.certificationDecision.findUnique.mockResolvedValue(decision({ certificate: cert({ status: from }) }));
    const res = await call(body({ newStatus }));
    expect(res.status).toBe(200);
    expect((await res.json()).certificateStatus).toBe(to);
    expect(queueTruveraEvent).toHaveBeenCalledWith(event, "cert1", expect.anything());
  });

  it("leaves the certificate alone when newStatus is not given: only the decision is marked, only decision.taken is sent", async () => {
    const res = await call(body({ outcome: "partly_upheld" }));
    expect(res.status).toBe(200);
    expect(db.certificate.update).not.toHaveBeenCalled();
    expect(queueTruveraEvent).toHaveBeenCalledTimes(1);
    expect(queueTruveraEvent).toHaveBeenCalledWith("decision.taken", "dec1", expect.anything());
  });

  it("marks the decision but leaves the certificate when it is already in the wanted status", async () => {
    db.certificationDecision.findUnique.mockResolvedValue(decision({ certificate: cert({ status: "ACTIVE" }) }));
    expect((await call(body({ newStatus: "active" }))).status).toBe(200);
    expect(db.certificate.update).not.toHaveBeenCalled();
    expect(queueTruveraEvent).toHaveBeenCalledTimes(1);
  });

  it("is idempotent on decision + reasonRef: the same call again answers 200 and changes nothing", async () => {
    db.certificationDecision.findUnique.mockResolvedValue(decision({ overturnedAt: new Date(), overturnReasonRef: "APL-2026-014", certificate: cert({ status: "ACTIVE" }) }));
    const res = await call(body({ newStatus: "active" }));
    expect(res.status).toBe(200);
    expect((await res.json()).duplicate).toBe(true);
    expect(db.certificationDecision.updateMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queueTruveraEvent).not.toHaveBeenCalled();
  });

  it("refuses with 409 a decision that does not exist, or that was already overturned under another reference", async () => {
    db.certificationDecision.findUnique.mockResolvedValue(null);
    expect((await call(body())).status).toBe(409);
    db.certificationDecision.findUnique.mockResolvedValue(decision({ overturnedAt: new Date(), overturnReasonRef: "APL-OTHER" }));
    expect((await call(body())).status).toBe(409);
    expect(db.certificationDecision.updateMany).not.toHaveBeenCalled();
  });

  it("refuses with 422, before writing anything, a newStatus the decision cannot take: no certificate, or an expired one", async () => {
    db.certificationDecision.findUnique.mockResolvedValue(decision({ certificate: null }));
    expect((await call(body({ newStatus: "active" }))).status).toBe(422);
    db.certificationDecision.findUnique.mockResolvedValue(decision({ certificate: cert({ status: "EXPIRED" }) }));
    expect((await call(body({ newStatus: "active" }))).status).toBe(422);
    expect(db.certificationDecision.updateMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("two simultaneous calls: the one that loses the claim answers 200 for the same reference, 409 for another", async () => {
    db.certificationDecision.updateMany.mockResolvedValue({ count: 0 });
    db.certificationDecision.findUnique
      .mockResolvedValueOnce(decision())
      .mockResolvedValueOnce({ overturnReasonRef: "APL-2026-014", certificate: { status: "ACTIVE" } });
    const same = await overturnDecision("dec1", { outcome: "upheld", reasonRef: "APL-2026-014", decidedAt: new Date(), newStatus: "active" });
    expect(same).toMatchObject({ ok: true, duplicate: true });

    db.certificationDecision.findUnique
      .mockResolvedValueOnce(decision())
      .mockResolvedValueOnce({ overturnReasonRef: "APL-OTHER", certificate: { status: "ACTIVE" } });
    const other = await overturnDecision("dec1", { outcome: "upheld", reasonRef: "APL-2026-014", decidedAt: new Date() });
    expect(other).toMatchObject({ ok: false, status: 409 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("if the certificate change fails after the decision was claimed, the claim is released so Truvera can retry", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    db.$transaction.mockRejectedValue(new Error("database down"));
    const res = await call(body({ newStatus: "active" }));
    expect(res.status).toBe(500);
    expect(db.certificationDecision.updateMany).toHaveBeenLastCalledWith({
      where: { id: "dec1", overturnReasonRef: "APL-2026-014" },
      data: { overturnedAt: null, overturnOutcome: null, overturnReasonRef: null },
    });
    expect(queueTruveraEvent).not.toHaveBeenCalled();
  });
});

// ─── Exam statistics ──────────────────────────────────────────────────────────
describe("exam statistics", () => {
  describe("parsePeriod", () => {
    it("reads YYYY-MM-DD..YYYY-MM-DD, both days included, in UTC", () => {
      const p = parsePeriod("2026-11-01..2026-11-30");
      expect(p.start).toEqual(new Date("2026-11-01T00:00:00Z"));
      expect(p.end).toEqual(new Date("2026-12-01T00:00:00Z"));
      expect(parsePeriod("2026-11-05..2026-11-05").end).toEqual(new Date("2026-11-06T00:00:00Z"));
    });

    it.each([[null], [""], ["2026-11-01"], ["2026-11-01..soon"], ["2026-02-31..2026-03-01"], ["2026-11-30..2026-11-01"], ["2025-01-01..2026-11-30"]])(
      "refuses %p",
      (raw) => {
        expect(() => parsePeriod(raw)).toThrow(StatisticsError);
      },
    );
  });

  const attempt = (over: Record<string, unknown> = {}) => ({ userId: "c1", passed: true, attemptNumber: 1, schemeCode: "CQMS-001", examinerId: null as string | null, ...over });

  it("counts sittings, retakes, appeals, incidents and unplanned changes per scheme, and totals them", () => {
    const out = aggregateStatistics(
      {
        attempts: [
          attempt(),
          attempt({ userId: "c2", passed: false }),
          attempt({ userId: "c2", passed: true, attemptNumber: 2 }),
          attempt({ userId: "c3", passed: null }), // awaiting manual grading: sat, neither passed nor failed
          attempt({ schemeCode: "ISMS-002" }),
          attempt({ schemeCode: null }),
        ],
        appealSchemeCodes: ["CQMS-001", "CQMS-001", null],
        incidentSchemeCodes: ["ISMS-002"],
        suspendedSchemeCodes: ["CQMS-001"],
        withdrawnSchemeCodes: ["CQMS-001", "ISMS-002"],
      },
      { from: "2026-11-01", to: "2026-11-30" },
      new Date("2026-12-01T00:00:00Z"),
    );
    const cqms = out.schemes.find((s) => s.schemeCode === "CQMS-001")!;
    expect(cqms.sittings).toEqual({ sat: 4, passed: 2, failed: 1, retakes: 1 });
    expect(cqms.appeals).toBe(2);
    expect(cqms.unplannedChanges).toEqual({ suspended: 1, withdrawn: 1 });
    expect(out.schemes.find((s) => s.schemeCode === "ISMS-002")).toMatchObject({ incidents: 1, unplannedChanges: { suspended: 0, withdrawn: 1 } });
    expect(out.schemes.map((s) => s.schemeCode)).toEqual(["CQMS-001", "ISMS-002", null]); // the unattributable row last
    expect(out.totals).toEqual({ sat: 6, passed: 4, failed: 1, retakes: 1, appeals: 3, incidents: 1, certificatesSuspended: 1, certificatesWithdrawn: 2 });
    expect(out.period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(out.generatedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reports each examiner's candidates examined and pass rate, by opaque examiner id only", () => {
    const out = aggregateStatistics(
      {
        attempts: [
          attempt({ userId: "c1", examinerId: "exA", passed: true }),
          attempt({ userId: "c1", examinerId: "exA", passed: false, attemptNumber: 2 }), // same candidate twice: one candidate, two sittings
          attempt({ userId: "c2", examinerId: "exA", passed: true }),
          attempt({ userId: "c3", examinerId: "exB", passed: false }),
          attempt({ userId: "c4", examinerId: null }), // auto-graded: no examiner
        ],
        appealSchemeCodes: [], incidentSchemeCodes: [], suspendedSchemeCodes: [], withdrawnSchemeCodes: [],
      },
      { from: "2026-11-01", to: "2026-11-30" },
    );
    expect(out.schemes[0].examiners).toEqual([
      { examinerId: "exA", examined: 3, candidates: 2, passed: 2, failed: 1, passRate: 0.6667 },
      { examinerId: "exB", examined: 1, candidates: 1, passed: 0, failed: 1, passRate: 0 },
    ]);
  });

  it("never names or identifies a candidate: only counts, scheme codes and examiner ids appear", () => {
    const out = aggregateStatistics(
      { attempts: [attempt({ userId: "candidate-secret-id", examinerId: "exA" })], appealSchemeCodes: [], incidentSchemeCodes: [], suspendedSchemeCodes: [], withdrawnSchemeCodes: [] },
      { from: "2026-11-01", to: "2026-11-30" },
    );
    expect(JSON.stringify(out)).not.toContain("candidate-secret-id");
  });

  it("reads the period's real, completed sittings and resolves appeals, incidents and changes to their scheme codes", async () => {
    db.examAttempt.findMany
      .mockResolvedValueOnce([
        { userId: "c1", passed: true, attemptNumber: 1, examPaper: { scheme: { code: "CQMS-001" } }, grade: { examinerId: "exA" } },
        { userId: "c2", passed: false, attemptNumber: 2, examPaper: { scheme: null }, grade: null },
      ])
      .mockResolvedValueOnce([{ id: "att9", examPaper: { scheme: { code: "CQMS-001" } } }]);
    db.appeal.findMany.mockResolvedValue([{ subjectId: "att9" }, { subjectId: null }]);
    db.auditLog.findMany
      .mockResolvedValueOnce([{ entityId: "att9" }])
      .mockResolvedValueOnce([{ action: "CERTIFICATE_SUSPENDED", entityId: "cert1" }, { action: "CERTIFICATE_REVOKED", entityId: "cert2" }]);
    db.certificate.findMany.mockResolvedValue([
      { id: "cert1", scheme: { code: "CQMS-001" } },
      { id: "cert2", scheme: { code: "ISMS-002" } },
    ]);

    const period = parsePeriod("2026-11-01..2026-11-30");
    const out = await buildExamStatistics(period);

    const attemptsQuery = db.examAttempt.findMany.mock.calls[0][0];
    expect(attemptsQuery.where).toEqual({ status: "COMPLETED", submittedAt: { gte: period.start, lt: period.end }, examPaper: { isPractice: false } });
    expect(db.appeal.findMany.mock.calls[0][0].where).toEqual({ type: "exam_result", submittedAt: { gte: period.start, lt: period.end } });
    expect(db.auditLog.findMany.mock.calls[0][0].where.action).toBe("EXAM_VOIDED_VIOLATIONS");
    expect(db.auditLog.findMany.mock.calls[1][0].where.action).toEqual({ in: ["CERTIFICATE_SUSPENDED", "CERTIFICATE_REVOKED"] });

    const cqms = out.schemes.find((s) => s.schemeCode === "CQMS-001")!;
    expect(cqms).toMatchObject({ appeals: 1, incidents: 1, unplannedChanges: { suspended: 1, withdrawn: 0 } });
    expect(out.schemes.find((s) => s.schemeCode === "ISMS-002")!.unplannedChanges.withdrawn).toBe(1);
    expect(out.totals).toMatchObject({ sat: 2, passed: 1, failed: 1, retakes: 1, appeals: 2 }); // the appeal with no attempt is still counted
  });

  it("refuses a period with more sittings than it can answer exactly, rather than silently undercounting", async () => {
    db.examAttempt.findMany.mockResolvedValueOnce(new Array(100_001).fill({ userId: "c", passed: true, attemptNumber: 1, examPaper: { scheme: null }, grade: null }));
    await expect(buildExamStatistics(parsePeriod("2026-01-01..2026-12-31"))).rejects.toMatchObject({ status: 422 });
  });

  describe("GET /api/v1/body/exam-statistics", () => {
    const get = (q: string, headers: Record<string, string> = BEARER) => statsRoute(json(`http://localhost/api/v1/body/exam-statistics${q}`, "GET", undefined, headers));

    it("needs the shared key", async () => {
      expect((await get("?period=2026-11-01..2026-11-30", {})).status).toBe(401);
      setEnv({ TRUVERA_INTEGRATION_KEY: undefined });
      expect((await get("?period=2026-11-01..2026-11-30")).status).toBe(503);
      expect(db.examAttempt.findMany).not.toHaveBeenCalled();
    });

    it("answers 400 for a missing or bad period, and 200 with the counts for a good one", async () => {
      expect((await get("")).status).toBe(400);
      expect((await get("?period=2026-13-01..2026-13-31")).status).toBe(400);
      db.examAttempt.findMany.mockResolvedValue([]);
      db.appeal.findMany.mockResolvedValue([]);
      db.auditLog.findMany.mockResolvedValue([]);
      const res = await get("?period=2026-11-01..2026-11-30");
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const out = await res.json();
      expect(out.period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
      expect(out.totals.sat).toBe(0);
      expect(out.generatedAt).toEqual(expect.any(String));
    });
  });
});

// ─── Gap 2: invigilators ──────────────────────────────────────────────────────
describe("invigilator assignment", () => {
  const live = (over: Record<string, unknown> = {}) => ({
    id: "ps1",
    status: "active",
    proctorId: null,
    attempt: { id: "att1", userId: "cand1", examPaper: { scheme: { code: "CQMS-001" } } },
    ...over,
  });
  const claim = () => claimRoute(json("http://localhost/x", "POST"), ctx({ sessionId: "ps1" }));
  const authorised = (over: Record<string, unknown> = {}) =>
    db.truveraPersonnel.findUnique.mockResolvedValue({ status: "authorised", schemeCodes: '["CQMS-001"]', validTo: null, ...over });

  beforeEach(() => {
    authMock.mockResolvedValue({ user: { id: "proctor1", role: "PROCTOR" } });
    db.proctoringSession.findUnique.mockResolvedValue(live());
    db.proctoringSession.updateMany.mockResolvedValue({ count: 1 });
  });

  describe("POST .../sessions/[sessionId]/claim", () => {
    it("needs a session and the proctor permission", async () => {
      authMock.mockResolvedValue(null);
      expect((await claim()).status).toBe(401);
      authMock.mockResolvedValue({ user: { id: "u", role: "CANDIDATE" } });
      can.mockResolvedValue(false);
      expect((await claim()).status).toBe(403);
    });

    it("refuses an unknown session, one that is over, your own sitting, and one someone else already has", async () => {
      db.proctoringSession.findUnique.mockResolvedValue(null);
      expect((await claim()).status).toBe(404);
      db.proctoringSession.findUnique.mockResolvedValue(live({ status: "terminated" }));
      expect((await claim()).status).toBe(409);
      db.proctoringSession.findUnique.mockResolvedValue(live({ attempt: { id: "a", userId: "proctor1", examPaper: { scheme: null } } }));
      expect((await claim()).status).toBe(403);
      db.proctoringSession.findUnique.mockResolvedValue(live({ proctorId: "someone-else" }));
      expect((await claim()).status).toBe(409);
      expect(db.proctoringSession.updateMany).not.toHaveBeenCalled();
    });

    it("takes the session as proctor of record and audits it (nothing enforced until TRUVERA_ENFORCE=true)", async () => {
      const res = await claim();
      expect(res.status).toBe(200);
      expect(db.proctoringSession.updateMany).toHaveBeenCalledWith({ where: { id: "ps1", proctorId: null }, data: { proctorId: "proctor1" } });
      expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "PROCTOR_ASSIGNED", entityId: "ps1", userId: "proctor1" }));
      expect(db.truveraPersonnel.findUnique).not.toHaveBeenCalled();
    });

    it("taking your own session again changes nothing", async () => {
      db.proctoringSession.findUnique.mockResolvedValue(live({ proctorId: "proctor1" }));
      const res = await claim();
      expect((await res.json()).unchanged).toBe(true);
      expect(db.proctoringSession.updateMany).not.toHaveBeenCalled();
    });

    it("of two simultaneous claims, the loser gets 409", async () => {
      db.proctoringSession.updateMany.mockResolvedValue({ count: 0 });
      expect((await claim()).status).toBe(409);
      expect(auditLog).not.toHaveBeenCalled();
    });

    it("with TRUVERA_ENFORCE=true, only an invigilator Truvera has authorised for the scheme, in date, may take it", async () => {
      setEnv({ TRUVERA_ENFORCE: "true" });
      db.truveraPersonnel.findUnique.mockResolvedValue(null);
      expect((await claim()).status).toBe(403);
      authorised({ status: "suspended" });
      expect((await claim()).status).toBe(403);
      authorised({ schemeCodes: '["ISMS-002"]' });
      expect((await claim()).status).toBe(403);
      authorised({ validTo: new Date("2020-01-01") });
      expect((await claim()).status).toBe(403);
      expect(db.proctoringSession.updateMany).not.toHaveBeenCalled();

      authorised();
      expect((await claim()).status).toBe(200);
      expect(db.truveraPersonnel.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ where: { userId_role: { userId: "proctor1", role: "invigilator" } } }));
    });
  });

  describe("PATCH .../incident/[incidentId] (reviewing an incident is invigilating)", () => {
    const incident = (proctorId: string | null = null) => ({
      id: "inc1",
      type: "tab_switch",
      severity: "high",
      session: { id: "ps1", proctorId, attempt: { examPaper: { scheme: { code: "CQMS-001" } } } },
    });
    const review = () => reviewIncidentRoute(json("http://localhost/x", "PATCH", { reviewNote: "Checked the recording" }), ctx({ incidentId: "inc1" }));

    beforeEach(() => {
      db.proctoringIncident.findUnique.mockResolvedValue(incident());
      db.proctoringIncident.update.mockResolvedValue({ id: "inc1", reviewed: true });
    });

    it("the first reviewer becomes the session's proctor of record; a later one does not displace them", async () => {
      expect((await review()).status).toBe(200);
      expect(db.proctoringSession.updateMany).toHaveBeenCalledWith({ where: { id: "ps1", proctorId: null }, data: { proctorId: "proctor1" } });

      db.proctoringSession.updateMany.mockClear();
      db.proctoringIncident.findUnique.mockResolvedValue(incident("someone-else"));
      expect((await review()).status).toBe(200);
      expect(db.proctoringSession.updateMany).not.toHaveBeenCalled();
    });

    it("with TRUVERA_ENFORCE=true, an unauthorised reviewer is refused and nothing is written", async () => {
      setEnv({ TRUVERA_ENFORCE: "true" });
      db.truveraPersonnel.findUnique.mockResolvedValue(null);
      expect((await review()).status).toBe(403);
      expect(db.proctoringIncident.update).not.toHaveBeenCalled();
      expect(db.proctoringSession.updateMany).not.toHaveBeenCalled();

      authorised();
      expect((await review()).status).toBe(200);
    });
  });
});
