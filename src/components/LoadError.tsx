import type { Fetched } from "@/hooks/useFetched";
import { Notice } from "./Notice";

/** Shown when a load fails, so a failure never passes for "nothing here". */
export function LoadError({ what, from }: { what: string; from: Fetched<unknown> }) {
  if (!from.error) return null;
  return (
    <Notice tone="error" title={`Could not ${from.data === null ? "load" : "refresh"} ${what}`}>
      {from.error}
      {from.data !== null && " This is what was loaded before."}
      <span className="ds-actions">
        <button type="button" className="ds-btn ds-btn--sm" onClick={from.retry}>
          Try again
        </button>
      </span>
    </Notice>
  );
}
