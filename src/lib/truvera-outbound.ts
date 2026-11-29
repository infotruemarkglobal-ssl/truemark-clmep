/**
 * CLMEP calling Truvera. Every call is signed with the shared key (`TRUVERA_INTEGRATION_KEY`), the same one Truvera uses to read us:
 *
 *   Truvera-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
 *
 * Truvera refuses a timestamp more than five minutes off, and answers every failure (unknown workspace, link off, bad or stale
 * signature) with the same 404, so a 404 here means "not accepted", never a reason.
 *
 * Two things go out:
 *  - EVENTS (`certificate.issued`, `decision.taken`, ...), as `{ id, type, occurredAt }` with ids only. They are queued in
 *    `truvera_events` and sent until Truvera accepts them, so a Truvera outage never loses one and never blocks CLMEP's own action.
 *    The event id is deterministic (type + entity id), and the primary key makes "each id sent once" hold even if two requests race.
 *  - a SCREEN question before an examiner is assigned: may this examiner assess this candidate?
 *
 * Off until all three of TRUVERA_URL, TRUVERA_WORKSPACE_SLUG and a 32+ character TRUVERA_INTEGRATION_KEY are set.
 */
import { createHmac } from "crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { inngest, EVENTS } from "@/inngest/client";
import { MIN_KEY_LENGTH } from "@/lib/truvera-integration";

export const TRUVERA_EVENT_TYPES = [
  "certificate.issued",
  "certificate.suspended",
  "certificate.withdrawn",
  "certificate.reinstated",
  "decision.taken",
  "incident.raised",
] as const;
export type TruveraEventType = (typeof TRUVERA_EVENT_TYPES)[number];

export interface OutboundConfig {
  baseUrl: string;
  slug: string;
  key: string;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** The address, workspace slug and key to call Truvera with, or null while the link is not fully configured. */
export function truveraOutboundConfig(env: NodeJS.ProcessEnv = process.env): OutboundConfig | null {
  const url = (env.TRUVERA_URL ?? "").trim();
  const slug = (env.TRUVERA_WORKSPACE_SLUG ?? "").trim();
  const key = env.TRUVERA_INTEGRATION_KEY ?? "";
  if (!url || !slug || key.length < MIN_KEY_LENGTH || !SLUG.test(slug)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // The shared key's signature travels with every call: never over plain http in production.
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && env.NODE_ENV !== "production")) return null;
  return { baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ""), slug, key };
}

/** The `Truvera-Signature` header value for a raw JSON body. */
export function signTruveraBody(rawBody: string, key: string, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac("sha256", key).update(`${nowSeconds}.${rawBody}`).digest("hex");
  return `t=${nowSeconds},v1=${v1}`;
}

type Fetch = typeof fetch;
const TIMEOUT_MS = 5_000;

/** POSTs a signed JSON body. Never throws: a network failure comes back as `{ status: 0, error }`. */
export async function postSigned(
  cfg: OutboundConfig,
  path: "events" | "screen",
  body: unknown,
  fetchImpl: Fetch = fetch,
): Promise<{ status: number; json?: unknown; error?: string }> {
  const raw = JSON.stringify(body);
  const url = `${cfg.baseUrl}/api/v1/integrations/clmep/${encodeURIComponent(cfg.slug)}/${path}`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Truvera-Signature": signTruveraBody(raw, cfg.key) },
      body: raw,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    const json = await res.json().catch(() => undefined);
    return { status: res.status, json };
  } catch (err) {
    return { status: 0, error: err instanceof Error ? err.message : "request failed" };
  }
}

// ─── Events ───────────────────────────────────────────────────────────────────

/** Deterministic, so the same transition is the same id every time. Ids only: the entity id is a database id, never a name or number. */
export function truveraEventId(type: TruveraEventType, entityId: string, suffix?: string): string {
  return suffix ? `${type}:${entityId}:${suffix}` : `${type}:${entityId}`;
}

/**
 * Queue one event for Truvera. Best effort by design: it NEVER throws, so a problem with the link can never undo or block the
 * certificate, decision or incident it reports. Does nothing while the link is not configured (so nothing piles up unsent).
 * Pass `suffix` for a transition that can repeat on the same entity (suspend, reinstate, suspend again).
 */
export async function queueTruveraEvent(
  type: TruveraEventType,
  entityId: string,
  opts: { occurredAt?: Date; suffix?: string } = {},
): Promise<void> {
  if (!truveraOutboundConfig()) return;
  try {
    await db.truveraEvent.create({
      data: { id: truveraEventId(type, entityId, opts.suffix), type, occurredAt: opts.occurredAt ?? new Date() },
    });
  } catch (err) {
    // P2002: this transition is already queued (or already sent): exactly what "each id sent once" wants.
    if ((err as { code?: string }).code !== "P2002") console.error("[truvera] could not queue event", type, err);
    return;
  }
  // Ask for delivery now; the five-minute cron is the safety net if this does not get through.
  await inngest.send({ name: EVENTS.TRUVERA_EVENTS_FLUSH, data: {} }).catch(() => {});
}

export const MAX_DELIVERY_ATTEMPTS = 50;

/** Send queued events, oldest first, until Truvera accepts each. Returns what happened, for the job log. */
export async function flushTruveraEvents(
  limit = 50,
  fetchImpl: Fetch = fetch,
): Promise<{ configured: boolean; sent: number; failed: number }> {
  const cfg = truveraOutboundConfig();
  if (!cfg) return { configured: false, sent: 0, failed: 0 };

  const rows = await db.truveraEvent.findMany({
    where: { sentAt: null, attempts: { lt: MAX_DELIVERY_ATTEMPTS } },
    orderBy: { occurredAt: "asc" },
    take: limit,
  });

  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const res = await postSigned(cfg, "events", { id: row.id, type: row.type, occurredAt: row.occurredAt.toISOString() }, fetchImpl);
    // 202 = accepted, 200 = a duplicate Truvera had already seen: both mean it has it.
    if (res.status === 202 || res.status === 200) {
      await db.truveraEvent.update({ where: { id: row.id }, data: { sentAt: new Date(), attempts: { increment: 1 }, lastError: null } });
      sent++;
    } else {
      await db.truveraEvent.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 }, lastError: res.error ?? `Truvera answered ${res.status}` },
      });
      failed++;
    }
  }
  return { configured: true, sent, failed };
}

// ─── Screening an examiner ────────────────────────────────────────────────────

const screenAnswer = z.object({
  data: z.object({
    verdict: z.enum(["allowed", "blocked", "exception"]),
    authorised: z.boolean(),
    reason: z.string().nullable().optional(),
  }),
});

export type ScreenOutcome =
  | { outcome: "skipped" } // the link is not configured
  | { outcome: "allowed" }
  | { outcome: "blocked"; reason: string }
  | { outcome: "unavailable"; detail: string }; // Truvera did not answer usefully: the caller decides open or closed

/** May this examiner assess this candidate for this scheme? CLMEP's own ids only. */
export async function screenExaminer(
  input: { examinerId: string; candidateRef: string; schemeCode?: string | null; onDate?: Date },
  fetchImpl: Fetch = fetch,
): Promise<ScreenOutcome> {
  const cfg = truveraOutboundConfig();
  if (!cfg) return { outcome: "skipped" };

  const res = await postSigned(
    cfg,
    "screen",
    {
      examinerId: input.examinerId,
      candidateRef: input.candidateRef,
      ...(input.schemeCode ? { schemeCode: input.schemeCode } : {}),
      onDate: (input.onDate ?? new Date()).toISOString().slice(0, 10),
    },
    fetchImpl,
  );

  if (res.status !== 200) return { outcome: "unavailable", detail: res.error ?? `Truvera answered ${res.status}` };
  const parsed = screenAnswer.safeParse(res.json);
  if (!parsed.success) return { outcome: "unavailable", detail: "Truvera's answer was not understood" };

  const { verdict, authorised, reason } = parsed.data.data;
  if (verdict === "blocked" || authorised === false) {
    return { outcome: "blocked", reason: reason ?? (verdict === "blocked" ? "Blocked by Truvera" : "Not authorised in Truvera") };
  }
  return { outcome: "allowed" };
}
