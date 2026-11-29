/**
 * Exam statistics for Truvera's management review (`GET /api/v1/body/exam-statistics?period=YYYY-MM-DD..YYYY-MM-DD`).
 *
 * COUNTS ONLY. No names, no candidate ids. The only identifiers that leave are CLMEP's own opaque examiner ids, because Truvera
 * monitors examiners by id; a candidate appears nowhere (they are counted, never listed). Truvera computes pass rates from the counts;
 * the one rate sent is each examiner's own, as asked.
 *
 * For each scheme code:
 *   sittings   exams sat (completed, real exams only: practice papers are left out), passed, failed, and how many were retakes
 *              (attempt number above 1). A sitting still waiting for manual grading is counted in `sat` but not yet passed or failed.
 *   appeals    appeals against exam results submitted in the period
 *   incidents  attempts voided for exam-integrity violations in the period (the same incident the `incident.raised` event reports)
 *   unplannedChanges  certificates suspended or withdrawn in the period
 *   examiners  per examiner id: attempts examined, distinct candidates, passed, failed, their pass rate
 *              (examiners are recorded only for manually graded sittings: an auto-graded sitting has no examiner)
 *
 * A row with `schemeCode: null` collects anything that cannot be tied to a scheme. `totals` covers everything, tied or not.
 * The period is inclusive of both days, in UTC.
 */
import { db } from "@/lib/db";

export const MAX_PERIOD_DAYS = 366;
export const MAX_ATTEMPTS = 100_000;

export class StatisticsError extends Error {
  constructor(message: string, readonly status: 400 | 422) {
    super(message);
  }
}

const DAY = 24 * 60 * 60 * 1000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDay(s: string): Date | null {
  const m = DATE.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  // Reject 2026-02-31 and the like: the date must read back the same.
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? d : null;
}

export interface Period {
  from: string;
  to: string;
  start: Date; // inclusive
  end: Date; // exclusive: midnight after `to`
}

export function parsePeriod(raw: string | null): Period {
  const parts = /^([\d-]+)\.\.([\d-]+)$/.exec(raw ?? "");
  const start = parts ? parseDay(parts[1]) : null;
  const last = parts ? parseDay(parts[2]) : null;
  if (!parts || !start || !last) throw new StatisticsError("period must be YYYY-MM-DD..YYYY-MM-DD", 400);
  if (last < start) throw new StatisticsError("period ends before it starts", 400);
  const end = new Date(last.getTime() + DAY);
  if ((end.getTime() - start.getTime()) / DAY > MAX_PERIOD_DAYS) {
    throw new StatisticsError(`period is longer than ${MAX_PERIOD_DAYS} days`, 400);
  }
  return { from: parts[1], to: parts[2], start, end };
}

// ─── The aggregation (pure: rows in, counts out) ──────────────────────────────

export interface AttemptRow {
  userId: string;
  passed: boolean | null;
  attemptNumber: number;
  schemeCode: string | null;
  examinerId: string | null;
}

export interface StatisticsInput {
  attempts: AttemptRow[];
  appealSchemeCodes: (string | null)[]; // one entry per appeal
  incidentSchemeCodes: (string | null)[]; // one entry per voided attempt
  suspendedSchemeCodes: (string | null)[]; // one entry per certificate suspension
  withdrawnSchemeCodes: (string | null)[]; // one entry per certificate withdrawal
}

export interface ExaminerStats {
  examinerId: string;
  examined: number;
  candidates: number;
  passed: number;
  failed: number;
  passRate: number | null;
}

export interface SchemeStats {
  schemeCode: string | null;
  sittings: { sat: number; passed: number; failed: number; retakes: number };
  appeals: number;
  incidents: number;
  unplannedChanges: { suspended: number; withdrawn: number };
  examiners: ExaminerStats[];
}

export interface ExamStatistics {
  period: { from: string; to: string };
  generatedAt: string;
  totals: {
    sat: number; passed: number; failed: number; retakes: number;
    appeals: number; incidents: number; certificatesSuspended: number; certificatesWithdrawn: number;
  };
  schemes: SchemeStats[];
}

const blank = (schemeCode: string | null): SchemeStats => ({
  schemeCode,
  sittings: { sat: 0, passed: 0, failed: 0, retakes: 0 },
  appeals: 0,
  incidents: 0,
  unplannedChanges: { suspended: 0, withdrawn: 0 },
  examiners: [],
});

export function aggregateStatistics(input: StatisticsInput, period: Pick<Period, "from" | "to">, now: Date = new Date()): ExamStatistics {
  const schemes = new Map<string | null, SchemeStats>();
  const row = (code: string | null) => {
    let s = schemes.get(code);
    if (!s) schemes.set(code, (s = blank(code)));
    return s;
  };
  // examinerId -> { examined, candidates, passed, failed } per scheme (candidates kept as a set, never output)
  const examiners = new Map<string | null, Map<string, { examined: number; people: Set<string>; passed: number; failed: number }>>();

  for (const a of input.attempts) {
    const s = row(a.schemeCode);
    s.sittings.sat++;
    if (a.passed === true) s.sittings.passed++;
    if (a.passed === false) s.sittings.failed++;
    if (a.attemptNumber > 1) s.sittings.retakes++;

    if (a.examinerId) {
      let byExaminer = examiners.get(a.schemeCode);
      if (!byExaminer) examiners.set(a.schemeCode, (byExaminer = new Map()));
      let e = byExaminer.get(a.examinerId);
      if (!e) byExaminer.set(a.examinerId, (e = { examined: 0, people: new Set(), passed: 0, failed: 0 }));
      e.examined++;
      e.people.add(a.userId);
      if (a.passed === true) e.passed++;
      if (a.passed === false) e.failed++;
    }
  }
  for (const code of input.appealSchemeCodes) row(code).appeals++;
  for (const code of input.incidentSchemeCodes) row(code).incidents++;
  for (const code of input.suspendedSchemeCodes) row(code).unplannedChanges.suspended++;
  for (const code of input.withdrawnSchemeCodes) row(code).unplannedChanges.withdrawn++;

  for (const [code, byExaminer] of examiners) {
    row(code).examiners = [...byExaminer.entries()]
      .map(([examinerId, e]) => ({
        examinerId,
        examined: e.examined,
        candidates: e.people.size,
        passed: e.passed,
        failed: e.failed,
        passRate: e.passed + e.failed > 0 ? Math.round((e.passed / (e.passed + e.failed)) * 10_000) / 10_000 : null,
      }))
      .sort((x, y) => x.examinerId.localeCompare(y.examinerId));
  }

  const list = [...schemes.values()].sort((x, y) => (x.schemeCode ?? "￿").localeCompare(y.schemeCode ?? "￿"));
  const totals = list.reduce(
    (t, s) => ({
      sat: t.sat + s.sittings.sat,
      passed: t.passed + s.sittings.passed,
      failed: t.failed + s.sittings.failed,
      retakes: t.retakes + s.sittings.retakes,
      appeals: t.appeals + s.appeals,
      incidents: t.incidents + s.incidents,
      certificatesSuspended: t.certificatesSuspended + s.unplannedChanges.suspended,
      certificatesWithdrawn: t.certificatesWithdrawn + s.unplannedChanges.withdrawn,
    }),
    { sat: 0, passed: 0, failed: 0, retakes: 0, appeals: 0, incidents: 0, certificatesSuspended: 0, certificatesWithdrawn: 0 },
  );

  return { period: { from: period.from, to: period.to }, generatedAt: now.toISOString(), totals, schemes: list };
}

// ─── Reading the rows ─────────────────────────────────────────────────────────

export async function buildExamStatistics(period: Period): Promise<ExamStatistics> {
  const inPeriod = { gte: period.start, lt: period.end };

  const attemptRows = await db.examAttempt.findMany({
    where: { status: "COMPLETED", submittedAt: inPeriod, examPaper: { isPractice: false } },
    take: MAX_ATTEMPTS + 1,
    select: {
      userId: true,
      passed: true,
      attemptNumber: true,
      examPaper: { select: { scheme: { select: { code: true } } } },
      grade: { select: { examinerId: true } },
    },
  });
  if (attemptRows.length > MAX_ATTEMPTS) {
    throw new StatisticsError(`more than ${MAX_ATTEMPTS} sittings in that period: ask for a shorter one`, 422);
  }

  const [appeals, voids, changes] = await Promise.all([
    db.appeal.findMany({ where: { type: "exam_result", submittedAt: inPeriod }, select: { subjectId: true } }),
    db.auditLog.findMany({ where: { action: "EXAM_VOIDED_VIOLATIONS", timestamp: inPeriod }, select: { entityId: true } }),
    db.auditLog.findMany({
      where: { action: { in: ["CERTIFICATE_SUSPENDED", "CERTIFICATE_REVOKED"] }, timestamp: inPeriod },
      select: { action: true, entityId: true },
    }),
  ]);

  // An appeal or a void points at an attempt; a suspension or withdrawal at a certificate. Resolve each to its scheme code.
  const attemptIds = [...new Set([...appeals.map((a) => a.subjectId), ...voids.map((v) => v.entityId)].filter((x): x is string => !!x))];
  const certIds = [...new Set(changes.map((c) => c.entityId).filter((x): x is string => !!x))];
  const [attempts, certs] = await Promise.all([
    attemptIds.length
      ? db.examAttempt.findMany({ where: { id: { in: attemptIds } }, select: { id: true, examPaper: { select: { scheme: { select: { code: true } } } } } })
      : Promise.resolve([]),
    certIds.length
      ? db.certificate.findMany({ where: { id: { in: certIds } }, select: { id: true, scheme: { select: { code: true } } } })
      : Promise.resolve([]),
  ]);
  const attemptScheme = new Map(attempts.map((a) => [a.id, a.examPaper.scheme?.code ?? null]));
  const certScheme = new Map(certs.map((c) => [c.id, c.scheme.code]));
  const viaAttempt = (id: string | null) => (id ? (attemptScheme.get(id) ?? null) : null);
  const viaCert = (id: string | null) => (id ? (certScheme.get(id) ?? null) : null);

  return aggregateStatistics(
    {
      attempts: attemptRows.map((a) => ({
        userId: a.userId,
        passed: a.passed,
        attemptNumber: a.attemptNumber,
        schemeCode: a.examPaper.scheme?.code ?? null,
        examinerId: a.grade?.examinerId ?? null,
      })),
      appealSchemeCodes: appeals.map((a) => viaAttempt(a.subjectId)),
      incidentSchemeCodes: voids.map((v) => viaAttempt(v.entityId)),
      suspendedSchemeCodes: changes.filter((c) => c.action === "CERTIFICATE_SUSPENDED").map((c) => viaCert(c.entityId)),
      withdrawnSchemeCodes: changes.filter((c) => c.action === "CERTIFICATE_REVOKED").map((c) => viaCert(c.entityId)),
    },
    period,
  );
}
