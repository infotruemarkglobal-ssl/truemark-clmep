/**
 * Delivers the events queued for Truvera (certificate issued / withdrawn, decision taken, incident raised).
 *
 * Runs when something is queued (`truvera/events.flush`, sent by queueTruveraEvent) and every five minutes as the safety net, so an
 * event survives a Truvera outage and is still sent once Truvera is back. Each event id is sent until Truvera accepts it, then never
 * again (see truvera-outbound.ts). Does nothing while the link is not configured.
 */
import * as Sentry from "@sentry/nextjs";
import { inngest, EVENTS } from "@/inngest/client";
import { flushTruveraEvents } from "@/lib/truvera-outbound";

export const truveraEvents = inngest.createFunction(
  {
    id: "truvera-events",
    name: "Deliver queued events to Truvera",
    retries: 3,
    triggers: [{ cron: "*/5 * * * *" }, { event: EVENTS.TRUVERA_EVENTS_FLUSH }],
    onFailure: async ({ error }: { error: Error }) => {
      Sentry.captureException(error, { tags: { inngest_function: "truvera-events" } });
      console.error("[inngest:truvera-events] All retries exhausted.", error);
    },
  },
  async ({ step }: { step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> } }) => {
    return step.run("flush-events", async () => {
      const result = await flushTruveraEvents();
      // Events Truvera keeps refusing are not an exception to hide: tell Sentry, the queue keeps them for the next run.
      if (result.failed > 0) {
        Sentry.captureMessage(`Truvera refused or could not receive ${result.failed} event(s)`, { level: "warning", tags: { inngest_function: "truvera-events" } });
      }
      return result;
    });
  },
);
