/**
 * The rest of the Truvera contract: scheme versions and personnel pushed IN, signed events and the examiner screen going OUT,
 * the training feed, and the rules CLMEP applies to what it was sent.
 * No database and no network: `@/lib/db`, the rate limiter, the audit log and Inngest are mocked, and `fetch` is injected.
 */
import { createHmac } from "crypto";
import { NextRequest } from "next/server";

const db = {
  truveraSchemeVersion: { upsert: jest.fn(), count: jest.fn(), findMany: jest.fn() },
  truveraPersonnel: { upsert: jest.fn(), findUnique: jest.fn() },
  truveraEvent: { create: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  user: { findUnique: jest.fn() },
  enrolment: { findMany: jest.fn() },
};
jest.mock("@/lib/db", () => ({ db }));
const rateLimit = jest.fn();
jest.mock("@/lib/rate-limit", () => ({ rateLimit: (...a: unknown[]) => rateLimit(...a), getClientIp: () => "203.0.113.9" }));
const auditLog = jest.fn();
jest.mock("@/lib/audit", () => ({ auditLog: (...a: unknown[]) => auditLog(...a) }));
const send = jest.fn();
jest.mock("@/inngest/client", () => ({
  inngest: { send: (...a: unknown[]) => send(...a) },
  EVENTS: { TRUVERA_EVENTS_FLUSH: "truvera/events.flush" },
}));

import { PUT as putScheme } from "@/app/api/v1/body/schemes/[code]/route";
import { PUT as putPersonnel } from "@/app/api/v1/body/personnel/[clmepUserId]/route";
import { GET as getTraining } from "@/app/api/v1/body/training/route";
import {
  examinerAssignable,
  offerableSchemeCodes,
  personAssignable,
  personAuthorised,
  schemeRunnable,
} from "@/lib/truvera-governance";
import {
  flushTruveraEvents,
  queueTruveraEvent,
  screenExaminer,
  signTruveraBody,
  truveraEventId,
  truveraOutboundConfig,
} from "@/lib/truvera-outbound";

const KEY = "k".repeat(40);
const AUTH = { authorization: `Bearer ${KEY}` };
const CFG_ENV = { TRUVERA_URL: "https://truvera.example", TRUVERA_WORKSPACE_SLUG: "truemark", TRUVERA_INTEGRATION_KEY: KEY };

const put = (url: string, body: unknown, headers: Record<string, string> = AUTH) =>
  new NextRequest(url, { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = (path: string, headers: Record<string, string> = AUTH) => new NextRequest(`http://localhost/api/v1/body/training${path}`, { headers });
const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

const scheme = (over: Record<string, unknown> = {}) => ({
  code: "CQMS-001",
  version: "2",
  name: "Certified Quality Management Systems Auditor",
  status: "approved",
  approvalId: "appr_1",
  approvedAt: "2026-11-01T09:00:00Z",
  content: { scope: "QMS audit", validityMonths: 36, passMarkPercent: 70 },
  ...over,
});
const person = (over: Record<string, unknown> = {}) => ({
  clmepUserId: "u1",
  role: "examiner",
  status: "authorised",
  schemeCodes: ["CQMS-001"],
  validTo: "2027-06-30T00:00:00Z",
  ...over,
});

const setEnv = (env: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

beforeEach(() => {
  jest.clearAllMocks();
  setEnv({ TRUVERA_INTEGRATION_KEY: KEY, TRUVERA_URL: undefined, TRUVERA_WORKSPACE_SLUG: undefined, TRUVERA_ENFORCE: undefined, TRUVERA_SCREEN_FAIL_CLOSED: undefined });
  rateLimit.mockResolvedValue({ success: true });
  send.mockResolvedValue(undefined);
  db.truveraSchemeVersion.upsert.mockResolvedValue({ id: "sv1", code: "CQMS-001", version: "2", status: "approved" });
  db.truveraPersonnel.upsert.mockResolvedValue({ id: "tp1", userId: "u1", role: "examiner", status: "authorised" });
});
afterAll(() => setEnv({ TRUVERA_INTEGRATION_KEY: undefined }));

// ─── Truvera pushes a scheme version ──────────────────────────────────────────
describe("PUT /api/v1/body/schemes/{code}", () => {
  const call = (body: unknown, code = "CQMS-001", headers?: Record<string, string>) =>
    putScheme(put(`http://localhost/api/v1/body/schemes/${code}`, body, headers), ctx({ code }));

  it("answers 503 until the key is set, 401 for a wrong or missing key, and writes nothing", async () => {
    setEnv({ TRUVERA_INTEGRATION_KEY: undefined });
    expect((await call(scheme())).status).toBe(503);
    setEnv({ TRUVERA_INTEGRATION_KEY: KEY });
    expect((await call(scheme(), "CQMS-001", {})).status).toBe(401);
    expect((await call(scheme(), "CQMS-001", { authorization: "Bearer nope" })).status).toBe(401);
    expect(db.truveraSchemeVersion.upsert).not.toHaveBeenCalled();
  });

  it("stores an approved version, content kept as sent, and audits it", async () => {
    const res = await call(scheme());
    expect(res.status).toBe(200);
    const arg = db.truveraSchemeVersion.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ code_version: { code: "CQMS-001", version: "2" } });
    expect(arg.create.status).toBe("approved");
    expect(arg.create.approvedAt).toEqual(new Date("2026-11-01T09:00:00Z"));
    expect(JSON.parse(arg.create.content)).toEqual({ scope: "QMS audit", validityMonths: 36, passMarkPercent: 70 });
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "TRUVERA_SCHEME_VERSION_RECEIVED" }));
  });

  it("accepts a numeric version and a retire, and replaces rather than duplicates (upsert)", async () => {
    await call(scheme({ version: 3, status: "retired" }));
    const arg = db.truveraSchemeVersion.upsert.mock.calls[0][0];
    expect(arg.where.code_version.version).toBe("3");
    expect(arg.update.status).toBe("retired");
  });

  it("refuses a code that differs from the address, a bad status, a missing field, bad JSON and an oversized body", async () => {
    expect((await call(scheme({ code: "OTHER" }))).status).toBe(400);
    expect((await call(scheme({ status: "draft" }))).status).toBe(400);
    expect((await call({ ...scheme(), approvalId: undefined })).status).toBe(400);
    expect((await call(scheme({ approvedAt: "not a date" }))).status).toBe(400);
    expect((await call(scheme({ code: "bad code!" }), "bad code!")).status).toBe(400);
    expect((await call("{not json")).status).toBe(400);
    expect((await call(scheme({ content: { blob: "x".repeat(300_000) } }))).status).toBe(413);
    expect(db.truveraSchemeVersion.upsert).not.toHaveBeenCalled();
  });
});

// ─── Truvera pushes a person's authorisation ──────────────────────────────────
describe("PUT /api/v1/body/personnel/{clmepUserId}", () => {
  const call = (body: unknown, id = "u1", headers?: Record<string, string>) =>
    putPersonnel(put(`http://localhost/api/v1/body/personnel/${id}`, body, headers), ctx({ clmepUserId: id }));

  it("needs the key", async () => {
    expect((await call(person(), "u1", {})).status).toBe(401);
    expect(db.truveraPersonnel.upsert).not.toHaveBeenCalled();
  });

  it("stores role, status, schemes (de-duplicated) and validTo for a CLMEP user, and audits it", async () => {
    db.user.findUnique.mockResolvedValue({ id: "u1" });
    const res = await call(person({ schemeCodes: ["CQMS-001", "CQMS-001", "ISMS-002"] }));
    expect(res.status).toBe(200);
    const arg = db.truveraPersonnel.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ userId_role: { userId: "u1", role: "examiner" } });
    expect(JSON.parse(arg.create.schemeCodes)).toEqual(["CQMS-001", "ISMS-002"]);
    expect(arg.create.validTo).toEqual(new Date("2027-06-30T00:00:00Z"));
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "TRUVERA_PERSONNEL_RECEIVED" }));
  });

  it("accepts no validTo (null) and each of the three roles and four statuses", async () => {
    db.user.findUnique.mockResolvedValue({ id: "u1" });
    expect((await call(person({ validTo: null, role: "trainer", status: "proposed" }))).status).toBe(200);
    expect(db.truveraPersonnel.upsert.mock.calls[0][0].create.validTo).toBeNull();
    expect((await call(person({ role: "invigilator", status: "withdrawn" }))).status).toBe(200);
  });

  it("answers 422 (not 404, which Truvera reads as 'not supported') for a user CLMEP does not have", async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect((await call(person())).status).toBe(422);
    expect(db.truveraPersonnel.upsert).not.toHaveBeenCalled();
  });

  it("refuses an id that differs from the address, an unknown role or status, and a bad date", async () => {
    db.user.findUnique.mockResolvedValue({ id: "u1" });
    expect((await call(person({ clmepUserId: "u2" }))).status).toBe(400);
    expect((await call(person({ role: "auditor" }))).status).toBe(400);
    expect((await call(person({ status: "active" }))).status).toBe(400);
    expect((await call(person({ validTo: "soon" }))).status).toBe(400);
    expect(db.truveraPersonnel.upsert).not.toHaveBeenCalled();
  });
});

// ─── CLMEP refuses an unapproved scheme ───────────────────────────────────────
describe("a scheme may be run or offered only while a version is approved", () => {
  it("changes nothing until TRUVERA_ENFORCE=true (and never touches the database)", async () => {
    expect(await schemeRunnable("CQMS-001")).toEqual({ ok: true });
    expect(await offerableSchemeCodes()).toBeNull();
    expect(db.truveraSchemeVersion.count).not.toHaveBeenCalled();
  });

  it("allows a scheme with an approved version", async () => {
    setEnv({ TRUVERA_ENFORCE: "true" });
    db.truveraSchemeVersion.count.mockResolvedValue(1);
    expect(await schemeRunnable("CQMS-001")).toEqual({ ok: true });
    expect(db.truveraSchemeVersion.count).toHaveBeenCalledWith({ where: { code: "CQMS-001", status: "approved" } });
  });

  it("refuses a scheme with no approved version: retired only, or never sent", async () => {
    setEnv({ TRUVERA_ENFORCE: "true" });
    db.truveraSchemeVersion.count.mockResolvedValue(0);
    const gate = await schemeRunnable("CQMS-001");
    expect(gate.ok).toBe(false);
    expect(!gate.ok && gate.error).toMatch(/CQMS-001.*approved/);
  });

  it("offers only the approved schemes in a listing", async () => {
    setEnv({ TRUVERA_ENFORCE: "true" });
    db.truveraSchemeVersion.findMany.mockResolvedValue([{ code: "CQMS-001" }, { code: "ISMS-002" }]);
    expect(await offerableSchemeCodes()).toEqual(new Set(["CQMS-001", "ISMS-002"]));
    expect(db.truveraSchemeVersion.findMany.mock.calls[0][0].where).toEqual({ status: "approved" });
  });

  it("a course or exam with no scheme is not held to it", async () => {
    setEnv({ TRUVERA_ENFORCE: "true" });
    expect(await schemeRunnable(null)).toEqual({ ok: true });
  });
});

// ─── CLMEP assigns only authorised people ─────────────────────────────────────
describe("a person may be assigned only while authorised, in date, for the scheme", () => {
  const now = new Date("2026-12-01T00:00:00Z");
  const rec = (over: Partial<{ status: string; schemeCodes: string; validTo: Date | null }> = {}) => ({
    status: "authorised",
    schemeCodes: JSON.stringify(["CQMS-001"]),
    validTo: new Date("2027-06-30T00:00:00Z"),
    ...over,
  });

  it.each([
    ["authorised, listed, in date", rec(), "CQMS-001", true],
    ["authorised with no end date", rec({ validTo: null }), "CQMS-001", true],
    ["suspended", rec({ status: "suspended" }), "CQMS-001", false],
    ["withdrawn", rec({ status: "withdrawn" }), "CQMS-001", false],
    ["only proposed", rec({ status: "proposed" }), "CQMS-001", false],
    ["past validTo", rec({ validTo: new Date("2026-11-30T00:00:00Z") }), "CQMS-001", false],
    ["a scheme not on their list", rec(), "ISMS-002", false],
    ["no schemes listed at all", rec({ schemeCodes: "[]" }), "CQMS-001", false],
    ["an unreadable scheme list", rec({ schemeCodes: "{oops" }), "CQMS-001", false],
    ["authorised, and the assignment has no scheme", rec(), null, true],
  ])("%s", (_name, r, code, expected) => {
    expect(personAuthorised(r, code, now)).toBe(expected);
  });

  it("nobody Truvera has not told us about", () => {
    expect(personAuthorised(null, "CQMS-001", now)).toBe(false);
  });

  it("is not enforced until TRUVERA_ENFORCE=true, then reads the person's record for that role", async () => {
    expect(await personAssignable({ userId: "u1", role: "examiner", schemeCode: "CQMS-001" })).toEqual({ ok: true });
    expect(db.truveraPersonnel.findUnique).not.toHaveBeenCalled();

    setEnv({ TRUVERA_ENFORCE: "true" });
    db.truveraPersonnel.findUnique.mockResolvedValue(null);
    const gate = await personAssignable({ userId: "u1", role: "trainer", schemeCode: "CQMS-001" });
    expect(gate.ok).toBe(false);
    expect(db.truveraPersonnel.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId_role: { userId: "u1", role: "trainer" } } }));
  });
});

// ─── CLMEP signs what it sends ────────────────────────────────────────────────
describe("signing and configuration", () => {
  it("Truvera-Signature is t=<seconds>,v1=<hex HMAC-SHA256 of '<t>.<raw body>'>", () => {
    const raw = '{"id":"certificate.issued:c1","type":"certificate.issued"}';
    const expected = createHmac("sha256", KEY).update(`1790000000.${raw}`).digest("hex");
    expect(signTruveraBody(raw, KEY, 1790000000)).toBe(`t=1790000000,v1=${expected}`);
    expect(signTruveraBody(raw + " ", KEY, 1790000000)).not.toBe(`t=1790000000,v1=${expected}`);
  });

  it("is configured only with an address, a workspace slug and a 32+ character key", () => {
    expect(truveraOutboundConfig(CFG_ENV as unknown as NodeJS.ProcessEnv)).toEqual({ baseUrl: "https://truvera.example", slug: "truemark", key: KEY });
    expect(truveraOutboundConfig({ ...CFG_ENV, TRUVERA_URL: "https://truvera.example/" } as unknown as NodeJS.ProcessEnv)?.baseUrl).toBe("https://truvera.example");
    expect(truveraOutboundConfig({ ...CFG_ENV, TRUVERA_URL: "" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(truveraOutboundConfig({ ...CFG_ENV, TRUVERA_WORKSPACE_SLUG: "" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(truveraOutboundConfig({ ...CFG_ENV, TRUVERA_WORKSPACE_SLUG: "has space/../x" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(truveraOutboundConfig({ ...CFG_ENV, TRUVERA_INTEGRATION_KEY: "short" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(truveraOutboundConfig({ ...CFG_ENV, TRUVERA_URL: "not a url" } as unknown as NodeJS.ProcessEnv)).toBeNull();
  });

  it("never sends the key's signature over plain http in production", () => {
    const http = { ...CFG_ENV, TRUVERA_URL: "http://truvera.example" };
    expect(truveraOutboundConfig({ ...http, NODE_ENV: "production" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(truveraOutboundConfig({ ...http, NODE_ENV: "development" } as unknown as NodeJS.ProcessEnv)).not.toBeNull();
  });

  it("event ids are deterministic and carry an entity id, never a name", () => {
    expect(truveraEventId("certificate.issued", "c1")).toBe("certificate.issued:c1");
    expect(truveraEventId("certificate.suspended", "c1", "1790000000")).toBe("certificate.suspended:c1:1790000000");
  });
});

// ─── Events out ───────────────────────────────────────────────────────────────
describe("events to Truvera", () => {
  it("queues an event once, then asks the job to deliver it", async () => {
    setEnv(CFG_ENV);
    db.truveraEvent.create.mockResolvedValue({});
    await queueTruveraEvent("certificate.issued", "c1", { occurredAt: new Date("2026-12-01T10:00:00Z") });
    expect(db.truveraEvent.create).toHaveBeenCalledWith({
      data: { id: "certificate.issued:c1", type: "certificate.issued", occurredAt: new Date("2026-12-01T10:00:00Z") },
    });
    expect(send).toHaveBeenCalledWith({ name: "truvera/events.flush", data: {} });
  });

  it("sends each id only once: queuing the same transition again is swallowed and does not re-trigger delivery", async () => {
    setEnv(CFG_ENV);
    db.truveraEvent.create.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    await expect(queueTruveraEvent("certificate.issued", "c1")).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("does nothing while the link is not configured, so nothing piles up unsent", async () => {
    await queueTruveraEvent("decision.taken", "d1");
    expect(db.truveraEvent.create).not.toHaveBeenCalled();
  });

  it("never throws, so a problem with the link cannot undo a certificate or a decision", async () => {
    setEnv(CFG_ENV);
    jest.spyOn(console, "error").mockImplementation(() => {});
    db.truveraEvent.create.mockRejectedValue(new Error("database down"));
    await expect(queueTruveraEvent("decision.taken", "d1")).resolves.toBeUndefined();
    db.truveraEvent.create.mockResolvedValue({});
    send.mockRejectedValue(new Error("inngest down"));
    await expect(queueTruveraEvent("decision.taken", "d2")).resolves.toBeUndefined();
  });

  const row = (id: string, type = "certificate.issued") => ({ id, type, occurredAt: new Date("2026-12-01T10:00:00Z") });
  const reply = (status: number) => jest.fn().mockResolvedValue({ status, json: async () => ({}) });

  it("POSTs {id, type, occurredAt} to the workspace's events address with a valid signature, and marks it sent on 202", async () => {
    setEnv(CFG_ENV);
    db.truveraEvent.findMany.mockResolvedValue([row("certificate.issued:c1")]);
    const fetchMock = reply(202);
    const out = await flushTruveraEvents(50, fetchMock as unknown as typeof fetch);

    expect(out).toEqual({ configured: true, sent: 1, failed: 0 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://truvera.example/api/v1/integrations/clmep/truemark/events");
    expect(JSON.parse(init.body)).toEqual({ id: "certificate.issued:c1", type: "certificate.issued", occurredAt: "2026-12-01T10:00:00.000Z" });
    const header = init.headers["Truvera-Signature"] as string;
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
    expect(v1).toBe(createHmac("sha256", KEY).update(`${t}.${init.body}`).digest("hex"));
    expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(5);
    expect(db.truveraEvent.update.mock.calls[0][0].data.sentAt).toBeInstanceOf(Date);
  });

  it("treats 200 (a duplicate Truvera already had) as delivered", async () => {
    setEnv(CFG_ENV);
    db.truveraEvent.findMany.mockResolvedValue([row("decision.taken:d1", "decision.taken")]);
    expect((await flushTruveraEvents(50, reply(200) as unknown as typeof fetch)).sent).toBe(1);
  });

  it("keeps an event Truvera refuses (404, 500) or cannot receive, counts the attempt, and retries next run", async () => {
    setEnv(CFG_ENV);
    db.truveraEvent.findMany.mockResolvedValue([row("a"), row("b"), row("c")]);
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ status: 404, json: async () => ({}) })
      .mockResolvedValueOnce({ status: 500, json: async () => ({}) })
      .mockRejectedValueOnce(new Error("timeout"));
    const out = await flushTruveraEvents(50, fetchMock as unknown as typeof fetch);
    expect(out).toEqual({ configured: true, sent: 0, failed: 3 });
    for (const call of db.truveraEvent.update.mock.calls) {
      expect(call[0].data.sentAt).toBeUndefined();
      expect(call[0].data.attempts).toEqual({ increment: 1 });
    }
    expect(db.truveraEvent.update.mock.calls[2][0].data.lastError).toBe("timeout");
  });

  it("selects only unsent events under the attempt cap, oldest first", async () => {
    setEnv(CFG_ENV);
    db.truveraEvent.findMany.mockResolvedValue([]);
    await flushTruveraEvents(10);
    expect(db.truveraEvent.findMany).toHaveBeenCalledWith({ where: { sentAt: null, attempts: { lt: 50 } }, orderBy: { occurredAt: "asc" }, take: 10 });
  });

  it("does nothing and calls nothing while not configured", async () => {
    const fetchMock = jest.fn();
    expect(await flushTruveraEvents(50, fetchMock as unknown as typeof fetch)).toEqual({ configured: false, sent: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── The screen before assigning an examiner ──────────────────────────────────
describe("screening an examiner before assignment", () => {
  const answer = (verdict: string, authorised: boolean, reason: string | null = null) =>
    jest.fn().mockResolvedValue({ status: 200, json: async () => ({ data: { verdict, authorised, reason, trainedUntil: null, schemeCode: "CQMS-001" } }) });
  const input = { examinerId: "u1", candidateRef: "cand1", schemeCode: "CQMS-001", onDate: new Date("2026-12-01T15:30:00Z") };

  it("asks Truvera with CLMEP's own ids and the date, signed", async () => {
    setEnv(CFG_ENV);
    const fetchMock = answer("allowed", true);
    expect(await screenExaminer(input, fetchMock as unknown as typeof fetch)).toEqual({ outcome: "allowed" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://truvera.example/api/v1/integrations/clmep/truemark/screen");
    expect(JSON.parse(init.body)).toEqual({ examinerId: "u1", candidateRef: "cand1", schemeCode: "CQMS-001", onDate: "2026-12-01" });
    expect(init.headers["Truvera-Signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  it("refuses when the verdict is blocked, or authorised is false; allows an exception", async () => {
    setEnv(CFG_ENV);
    expect(await screenExaminer(input, answer("blocked", true, "Trained this candidate") as unknown as typeof fetch)).toEqual({ outcome: "blocked", reason: "Trained this candidate" });
    expect((await screenExaminer(input, answer("allowed", false) as unknown as typeof fetch)).outcome).toBe("blocked");
    expect((await screenExaminer(input, answer("exception", true) as unknown as typeof fetch)).outcome).toBe("allowed");
  });

  it("reports 'unavailable' (not 'blocked') when Truvera does not answer usefully", async () => {
    setEnv(CFG_ENV);
    expect((await screenExaminer(input, jest.fn().mockResolvedValue({ status: 404, json: async () => ({}) }) as unknown as typeof fetch)).outcome).toBe("unavailable");
    expect((await screenExaminer(input, jest.fn().mockRejectedValue(new Error("down")) as unknown as typeof fetch)).outcome).toBe("unavailable");
    expect((await screenExaminer(input, jest.fn().mockResolvedValue({ status: 200, json: async () => ({ nope: 1 }) }) as unknown as typeof fetch)).outcome).toBe("unavailable");
  });

  it("is skipped while the link is not configured", async () => {
    expect(await screenExaminer(input)).toEqual({ outcome: "skipped" });
  });

  describe("examinerAssignable (the rule the grading route applies)", () => {
    const args = { examinerId: "u1", candidateId: "cand1", schemeCode: "CQMS-001", attemptId: "att1" };
    const stubFetch = (impl: jest.Mock) => jest.spyOn(globalThis, "fetch").mockImplementation(impl as unknown as typeof fetch);
    afterEach(() => jest.restoreAllMocks());

    it("allows when nothing is enforced and the link is off", async () => {
      expect(await examinerAssignable(args)).toEqual({ ok: true });
    });

    it("refuses an examiner CLMEP has no authorisation for, before asking Truvera", async () => {
      setEnv({ ...CFG_ENV, TRUVERA_ENFORCE: "true" });
      db.truveraPersonnel.findUnique.mockResolvedValue(null);
      const fetchSpy = stubFetch(answer("allowed", true));
      const gate = await examinerAssignable(args);
      expect(gate.ok).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refuses when Truvera blocks the pair, and writes it to the audit log", async () => {
      setEnv({ ...CFG_ENV, TRUVERA_ENFORCE: "true" });
      db.truveraPersonnel.findUnique.mockResolvedValue({ status: "authorised", schemeCodes: '["CQMS-001"]', validTo: null });
      stubFetch(answer("blocked", false, "Trainer of this candidate"));
      const gate = await examinerAssignable(args);
      expect(gate.ok).toBe(false);
      expect(!gate.ok && gate.error).toMatch(/Trainer of this candidate/);
      expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "TRUVERA_SCREEN_BLOCKED", entityId: "att1" }));
    });

    it("goes ahead when Truvera cannot be reached, and records the gap, unless failing closed", async () => {
      setEnv({ ...CFG_ENV, TRUVERA_ENFORCE: "true" });
      db.truveraPersonnel.findUnique.mockResolvedValue({ status: "authorised", schemeCodes: '["CQMS-001"]', validTo: null });
      stubFetch(jest.fn().mockRejectedValue(new Error("down")));
      expect(await examinerAssignable(args)).toEqual({ ok: true });
      expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "TRUVERA_SCREEN_UNAVAILABLE" }));

      setEnv({ TRUVERA_SCREEN_FAIL_CLOSED: "true" });
      expect((await examinerAssignable(args)).ok).toBe(false);
    });

    it("asks Truvera even with enforcement off, once the link is configured", async () => {
      setEnv(CFG_ENV);
      const fetchSpy = stubFetch(answer("blocked", false, "Conflict"));
      expect((await examinerAssignable(args)).ok).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});

// ─── Training given ───────────────────────────────────────────────────────────
describe("GET /api/v1/body/training", () => {
  const enrolment = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    userId: "cand1",
    enroledAt: new Date("2026-10-01T08:00:00Z"),
    completedAt: new Date("2026-10-20T08:00:00Z"),
    course: { id: "course1", creatorId: "trainer1", scheme: { code: "CQMS-001" } },
    ...over,
  });

  it("needs the key", async () => {
    expect((await getTraining(get("", {}))).status).toBe(401);
    setEnv({ TRUVERA_INTEGRATION_KEY: undefined });
    expect((await getTraining(get(""))).status).toBe(503);
    expect(db.enrolment.findMany).not.toHaveBeenCalled();
  });

  it("returns trainer, candidate and dates only: no names, email, progress or marks", async () => {
    db.enrolment.findMany.mockResolvedValue([enrolment("e1"), enrolment("e2", { completedAt: null, course: { id: "c2", creatorId: "t2", scheme: null } })]);
    const body = await (await getTraining(get(""))).json();
    expect(body.data[0]).toEqual({
      id: "e1",
      trainerUserId: "trainer1",
      candidateId: "cand1",
      courseId: "course1",
      schemeCode: "CQMS-001",
      startedAt: "2026-10-01T08:00:00.000Z",
      completedAt: "2026-10-20T08:00:00.000Z",
    });
    expect(body.data[1]).toMatchObject({ completedAt: null, schemeCode: null });
    expect(Object.keys(body.data[0])).not.toEqual(expect.arrayContaining(["email", "firstName", "progress"]));
    expect(body.nextCursor).toBeNull();
  });

  it("leaves out exam-only courses and enrolments awaiting approval, and filters by updatedSince on start or completion", async () => {
    db.enrolment.findMany.mockResolvedValue([]);
    await getTraining(get("?updatedSince=2026-11-01T00:00:00Z"));
    const where = db.enrolment.findMany.mock.calls[0][0].where;
    expect(where.applicationStatus).toBe("APPROVED");
    expect(where.course).toEqual({ examOnly: false });
    expect(where.OR).toEqual([{ enroledAt: { gte: new Date("2026-11-01T00:00:00Z") } }, { completedAt: { gte: new Date("2026-11-01T00:00:00Z") } }]);
  });

  it("reads everything when updatedSince is not given, and refuses one that is not a date", async () => {
    db.enrolment.findMany.mockResolvedValue([]);
    await getTraining(get(""));
    expect(db.enrolment.findMany.mock.calls[0][0].where.OR).toBeUndefined();
    expect((await getTraining(get("?updatedSince=yesterday"))).status).toBe(400);
  });

  it("pages by cursor: asks for one more than the page, returns the cursor, and continues after it", async () => {
    db.enrolment.findMany.mockResolvedValue([enrolment("e1"), enrolment("e2"), enrolment("e3")]);
    const body = await (await getTraining(get("?limit=2"))).json();
    expect(db.enrolment.findMany.mock.calls[0][0].take).toBe(3);
    expect(body.data).toHaveLength(2);
    expect(body.nextCursor).toBe("e2");

    db.enrolment.findMany.mockClear();
    db.enrolment.findMany.mockResolvedValue([enrolment("e3")]);
    await getTraining(get("?limit=2&cursor=e2"));
    expect(db.enrolment.findMany.mock.calls[0][0]).toMatchObject({ cursor: { id: "e2" }, skip: 1 });
  });
});
