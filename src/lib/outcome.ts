/** What has happened to an alert, from the operator's dashboard. */

import type { AlertOutcome, DSMAlert } from "./types";

export type Outcome =
  | AlertOutcome
  | "failed-request"; // the push itself never completed, so the server may know nothing of it

/** Undelivered either way, and both keep a Resend. */
export const isFailed = (o: Outcome | null) => o === "failed-gateway" || o === "failed-request";

/**
 * `local` is what this tab's last click led it to expect, and `row` the stored alert, which is
 * undefined until the first refetch that includes it.
 */
export function resolveOutcome(
  alert: DSMAlert,
  local: Outcome | undefined,
  row: { outcome?: AlertOutcome | null } | undefined
): Outcome | null {
  const stored = row?.outcome ?? null;
  // The gateway's confirmation is final, whoever pushed it and however this tab's request ended.
  if (stored === "pushed" || stored === "auto-pushed") return stored;
  // An expectation only stands until the database has settled the matter.
  if (local && !(local === "sending" && stored && stored !== "sending")) return local;
  if (row) return stored;

  // Tick payloads only say autopush *handed it over*, not that it arrived.
  if (alert.auto_push_status === "sent") return "sending";
  if (alert.auto_push_status === "esp32_offline") return "failed-gateway";
  return null;
}
