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

## What CLMEP sends to Truvera (signed)

Every call carries `Truvera-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, keyed by the shared secret.

- **Events** `POST {TRUVERA_URL}/api/v1/integrations/clmep/{slug}/events` with `{ id, type, occurredAt }`, ids only. They are queued in the `truvera_events` table and delivered by the Inngest job `truvera-events` (immediately, and every five minutes as a safety net), so a Truvera outage loses nothing and never blocks CLMEP. The `id` is the primary key (`<type>:<entity id>`), so each transition is sent until Truvera accepts it and then never again.

  | Event | Sent when |
  |---|---|
  | `decision.taken` | a certification decision is recorded (approved, rejected or referred) |
  | `certificate.issued` | a certificate is issued |
  | `certificate.withdrawn` | a certificate is revoked |
  | `incident.raised` | an exam attempt is voided for integrity violations |
  | `certificate.suspended`, `certificate.reinstated` | **not sent yet**: CLMEP has no action that suspends or reinstates a certificate today. The event types and the sender exist; they need a hook when that action is built. |

  A renewal changes the certificate number on the same record; Truvera picks it up at its next scheduled read.
- **Screen** `POST …/{slug}/screen` with `{ examinerId, candidateRef, schemeCode, onDate }` before an examiner's grade is accepted. CLMEP refuses the grade if `verdict` is `blocked` or `authorised` is `false` (an `exception` verdict is allowed). Runs whenever `TRUVERA_URL` and the slug are set, whether or not `TRUVERA_ENFORCE` is on.

## What Truvera can read

`GET /api/v1/body/training?updatedSince=<ISO date>&cursor=<id>&limit=<1..200>` (same paging as the certificates feed). One row per enrolment in a **taught** course: `{ id, trainerUserId, candidateId, courseId, schemeCode, startedAt, completedAt }`. The trainer is the course's creator, the same relationship CLMEP's own separation-of-duties check uses. Exam-only courses and enrolments still awaiting approval are left out. Ids and dates only.

## Not built yet (waiting on the owner's decision)

- Exam statistics per scheme and examiner (`GET /api/v1/body/exam-statistics?period=`).
- `POST /api/v1/body/decisions/{id}/overturn` for an appeal upheld by a panel.
- No CLMEP code path assigns an invigilator today (`ProctoringSession.proctorId` is never set), so invigilator authorisations are stored but nothing enforces them yet.
