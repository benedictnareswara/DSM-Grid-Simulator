"use client";

import { useEffect, useRef, useState } from "react";
import { errorText } from "@/hooks/useGridWebSocket";

export interface Fetched<T> {
  /** The last answer for this view. Kept when a refresh fails, with `error` set beside it. */
  data: T | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
}

/**
 * Load something from the API and keep "still loading", "failed" and "loaded, but empty" apart.
 * A new `view` (a filter, a page number) starts over; a new `revision` refreshes in place.
 */
export function useFetched<T>(
  view: string,
  revision: string | number,
  /** The signal is aborted once a newer load has replaced this one. */
  load: (signal: AbortSignal) => Promise<T>
): Fetched<T> {
  const [settled, setSettled] = useState<{ view: string; data: T | null; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    const controller = new AbortController();
    loadRef.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setSettled({ view, data, error: null });
      },
      (err) => {
        if (controller.signal.aborted) return;
        setSettled((prev) => ({
          view,
          data: prev?.view === view ? prev.data : null,
          error: errorText(err),
        }));
      }
    );
    return () => controller.abort();
  }, [view, revision, attempt]);

  const current = settled?.view === view ? settled : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: current === null,
    retry: () => {
      // Back to loading, so a retry that fails the same way still visibly did something.
      setSettled((prev) => (prev?.data != null ? { ...prev, error: null } : null));
      setAttempt((n) => n + 1);
    },
  };
}
