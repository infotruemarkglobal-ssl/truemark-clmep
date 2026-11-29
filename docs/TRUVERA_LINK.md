# The link to Truvera

Truvera is the certification body's management system (impartiality, schemes, examiners, complaints, management review). CLMEP stays the system of record for every person certified: Truvera only **reads**.

## Turn it on

1. Generate a secret: `openssl rand -base64 36`.
2. Set it as `TRUVERA_INTEGRATION_KEY` in CLMEP's environment, and give the same value to Truvera.
3. Deploy. Until the variable is set (32 characters or more) the endpoint answers 503.

## What Truvera can read

`GET /api/v1/body/certificates?cursor=<id>&limit=<1..200>` with `Authorization: Bearer <key>`.

Each certificate: its own `id` (stable across renewals; a renewal changes the number on the same record), `certificateNumber`, `status` (ACTIVE, REVOKED, SUSPENDED), `validNow`, scheme code and name as they were at issue, `standardVersion`, `issuedAt`, `expiresAt`, `revokedAt`, and the holder's **name and country** only.

Never sent: email addresses, dates of birth, ID details, revocation reasons, exam data. Read-only, rate limited, never cached.

## Turn it off

Remove the variable and redeploy.

---

# The rest of the contract (schemes, people, events, training)

Truvera **governs**, CLMEP **operates**. The same shared key (`TRUVERA_INTEGRATION_KEY`) is used in both directions. The contract is `docs/core/04-clmep-contract.md` in the Truvera repository.

## Environment variables

| Variable | What it does |
|---|---|
| `TRUVERA_INTEGRATION_KEY` | The shared secret (32+ characters). Authenticates Truvera's calls to CLMEP and signs CLMEP's calls to Truvera. |
| `TRUVERA_URL` | Truvera's address, `https://…` (plain `http` is refused in production). With the next variable it switches on events and the examiner screen. |
| `TRUVERA_WORKSPACE_SLUG` | The workspace slug shown on Truvera's Certified persons screen. |
| `TRUVERA_ENFORCE` | `true` makes CLMEP **refuse** an unapproved scheme and an unauthorised person. Unset or anything else: CLMEP still stores what Truvera sends but refuses nothing. |
| `TRUVERA_SCREEN_FAIL_CLOSED` | `true` refuses an examiner assignment when Truvera cannot be reached. Default: the assignment goes ahead and the gap is written to the audit log (`TRUVERA_SCREEN_UNAVAILABLE`). |

**Turn enforcement on last.** The moment `TRUVERA_ENFORCE=true`, every scheme needs an approved version from Truvera and every examiner needs an authorisation record, or CLMEP refuses them. Have Truvera send the approved schemes and the authorised people first, check them, then set it.

## What Truvera sends to CLMEP (Bearer key; 2xx = accepted)

- `PUT /api/v1/body/schemes/{code}` with `{ code, version, name, status: "approved" | "retired", approvalId, approvedAt, content }`. Stored per (code, version); the same one again replaces it. **A scheme may be run or offered only while at least one version is `approved`** (a scheme whose versions are all retired, or that Truvera never sent, is not runnable). CLMEP keeps `content` as the record of what was approved; it does **not** copy it onto CLMEP's own scheme settings.
- `PUT /api/v1/body/personnel/{clmepUserId}` with `{ clmepUserId, role: "examiner" | "invigilator" | "trainer", status: "authorised" | "suspended" | "withdrawn" | "proposed", schemeCodes, validTo }`. One record per person and role. **A person may be assigned only while `authorised`, for a listed scheme, before `validTo`.** An unknown user answers 422 (not 404, which Truvera reads as "not supported yet"). Bodies over 256 KB answer 413.

Where the rules bite (only when `TRUVERA_ENFORCE=true`):

| Rule | Where |
|---|---|
| Scheme must have an approved version | starting a real exam (`POST /api/exams/{id}`; practice papers are exempt), applying for a scheme, enrolling in a course, publishing a course, and the course catalogue (unapproved schemes' courses are hidden) |
| Examiner must be authorised for the scheme | submitting a grade (`POST /api/manage/exams/grade/{attemptId}`) |
| Trainer must be authorised for the scheme | publishing a taught course created by a user whose role is TRAINER |
| Invigilator must be authorised for the scheme | claiming a live session, and reviewing a proctoring incident |

## What CLMEP sends to Truvera (signed)

Every call carries `Truvera-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, keyed by the shared secret.

- **Events** `POST {TRUVERA_URL}/api/v1/integrations/clmep/{slug}/events` with `{ id, type, occurredAt }`, ids only. They are queued in the `truvera_events` table and delivered by the Inngest job `truvera-events` (immediately, and every five minutes as a safety net), so a Truvera outage loses nothing and never blocks CLMEP. The `id` is the primary key (`<type>:<entity id>`), so each transition is sent until Truvera accepts it and then never again.

  | Event | Sent when |
  |---|---|
  | `decision.taken` | a certification decision is recorded (approved, rejected or referred), and again when an appeal overturns one |
  | `certificate.issued` | a certificate is issued, and when it is **renewed** (the contract has no renewal type; each renewal is its own event) |
  | `certificate.suspended` | a Certification Officer suspends a certificate (`PATCH /api/certificates/{id}/suspend`), or an appeal reduces a withdrawal to a suspension |
  | `certificate.reinstated` | a suspended certificate is reinstated (`PATCH /api/certificates/{id}/reinstate`), or an appeal restores a certificate |
  | `certificate.withdrawn` | a certificate is revoked, or an appeal withdraws it |
  | `incident.raised` | an exam attempt is voided for integrity violations |

  The event id is `<type>:<entity id>`, with a suffix for a transition that can repeat on the same record (suspend, reinstate, suspend again; each renewal), so every transition is sent once and a repeat is never lost as a duplicate.
- **Screen** `POST …/{slug}/screen` with `{ examinerId, candidateRef, schemeCode, onDate }` before an examiner's grade is accepted. CLMEP refuses the grade if `verdict` is `blocked` or `authorised` is `false` (an `exception` verdict is allowed). Runs whenever `TRUVERA_URL` and the slug are set, whether or not `TRUVERA_ENFORCE` is on.

## What Truvera can read

`GET /api/v1/body/training?updatedSince=<ISO date>&cursor=<id>&limit=<1..200>` (same paging as the certificates feed). One row per enrolment in a **taught** course: `{ id, trainerUserId, candidateId, courseId, schemeCode, startedAt, completedAt }`. The trainer is the course's creator, the same relationship CLMEP's own separation-of-duties check uses. Exam-only courses and enrolments still awaiting approval are left out. Ids and dates only.

## Suspending and reinstating a certificate

`PATCH /api/certificates/{id}/suspend` and `/reinstate`, body `{ reason }` (10 to 1000 characters). Same permission (`certifications:revoke`) and throttle as revoke; there is no button for these in the screens yet (revoke has none either), so they are API calls. ACTIVE → SUSPENDED → ACTIVE; a withdrawn (revoked) certificate cannot be reinstated here, only by an upheld appeal. The reason stays in CLMEP's audit log and never goes to Truvera. A suspended certificate is not valid: the verification page and Truvera's register show it so.

## Invigilators

Nothing in CLMEP assigned an invigilator before (`ProctoringSession.proctorId` was never set). Now:

- `POST /api/exams/proctoring/sessions/{sessionId}/claim` takes a live session as its invigilator (permission `exams:proctor`; not for your own sitting; 409 if someone else has it; taking your own again changes nothing).
- Reviewing a proctoring incident (`PATCH /api/exams/proctoring/incident/{id}`) counts as invigilating: the first reviewer becomes the session's proctor of record.
- With `TRUVERA_ENFORCE=true` both require an invigilator authorisation from Truvera for the scheme, in date.

There is no "take this session" button on the Live Monitoring screen; the claim is an API call, and reviewing an incident does the same thing.

## Appeal outcomes: `POST /api/v1/body/decisions/{id}/overturn`

Bearer key. Body `{ outcome: "upheld" | "partly_upheld", reasonRef, decidedAt, newStatus?: "active" | "suspended" | "withdrawn" }`. `reasonRef` is Truvera's case reference: a short token (letters, digits, `. _ : / # -`), never a name or the appellant's reasons.

- The decision is marked overturned (date, outcome, case reference) and kept, with its history; never deleted.
- The certificate changes only if `newStatus` is given, and only to a status it can legitimately take (an expired certificate cannot be made active by an appeal: 422). A withdrawn certificate can be restored or reduced to a suspension.
- **Idempotent** on `{id}` + `reasonRef`: the same call again answers 200 (`duplicate: true`) and changes nothing.
- **409** if the decision does not exist or was already overturned under a different case reference. (Not 404: Truvera reads a 404 as "not supported yet".)
- Truvera is told: `decision.taken`, plus the certificate event when the status moved.
- If the certificate change fails after the decision was claimed, the claim is released and CLMEP answers 500, so Truvera can retry.

## Exam statistics: `GET /api/v1/body/exam-statistics?period=YYYY-MM-DD..YYYY-MM-DD`

Bearer key. Both days included (UTC), at most 366 days. **Counts only**: the only identifiers are scheme codes and CLMEP's own examiner ids; a candidate is counted, never listed. For each scheme code (and a `null` row for anything not tied to a scheme), plus `totals`:

- `sittings`: `sat`, `passed`, `failed`, `retakes` (real exams only: practice papers are left out; a sitting awaiting manual grading is in `sat` but not yet `passed` or `failed`).
- `appeals`: appeals against exam results submitted in the period.
- `incidents`: attempts voided for integrity violations (the `incident.raised` incident).
- `unplannedChanges`: `suspended` and `withdrawn` certificates.
- `examiners`: per examiner id, `examined`, `candidates`, `passed`, `failed`, `passRate`. An examiner is recorded only for manually graded sittings, since an auto-graded one has none.

A period with more than 100,000 sittings is refused (422) rather than undercounted.

## Not enforced or not built

- `TRUVERA_URL` and `TRUVERA_WORKSPACE_SLUG` are deployment values: `TRUVERA_URL` is Truvera's `API_PUBLIC_URL` (no trailing path; `http://localhost:<api port>` in development), the slug is on Truvera's Certified persons screen.
- The suspend, reinstate and claim actions have no buttons in the screens yet.
