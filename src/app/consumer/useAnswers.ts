"use client";

import { useCallback, useEffect, useState } from "react";
import { ApiRequestError, apiRespondToAlert } from "@/hooks/useGridWebSocket";
import type { Answer, Tap } from "@/lib/answers";
import { alertKey } from "@/lib/live";
import type { DSMAlert } from "@/lib/types";

const TAPS_KEY = "dsm_answers";

/** Refusals about this alert itself, as opposed to a request that might work next time. */
const FINAL_REFUSALS = new Set(["no_such_alert", "alert_closed"]);

function loadTaps(userId: string): Record<string, Tap> {
  try {
    const stored = JSON.parse(sessionStorage.getItem(TAPS_KEY) ?? "null");
    return stored?.userId === userId ? stored.taps : {};
  } catch {
    return {};
  }
}

/** The answers tapped in this tab. Kept through a reload, so one still on its way isn't offered again. */
export function useAnswers(userId: string, resetNonce: number) {
  const [taps, setTaps] = useState(() => loadTaps(userId));

  const [nonceSeen, setNonceSeen] = useState(resetNonce);
  if (resetNonce !== nonceSeen) {
    setNonceSeen(resetNonce);
    setTaps({});
  }

  useEffect(() => {
    try {
      sessionStorage.setItem(TAPS_KEY, JSON.stringify({ userId, taps }));
    } catch {
      // Storage is unavailable: a reload forgets the tap, and the server still has the last word.
    }
  }, [userId, taps]);

  const answer = useCallback(async (alert: DSMAlert, action: Answer) => {
    const key = alertKey(alert);
    const tap: Tap = { action, since: Date.now() };
    const outcome = (change: Partial<Tap>) =>
      // A newer tap on the same alert supersedes this one.
      setTaps((prev) => (prev[key] === tap ? { ...prev, [key]: { ...tap, ...change } } : prev));

    setTaps((prev) => ({ ...prev, [key]: tap }));
    try {
      const { esp32_connected } = await apiRespondToAlert(alert.id, action === "accepted");
      outcome(esp32_connected ? { relayed: true, since: Date.now() } : { failure: "gateway-down" });
    } catch (err) {
      if (!(err instanceof ApiRequestError)) outcome({ failure: "no-server" });
      else if (FINAL_REFUSALS.has(err.code)) outcome({ refused: err.message });
      else outcome({ failure: "server-error" });
    }
  }, []);

  return { taps, answer };
}

/** The current time, re-read at `next` and whenever the phone wakes, since timers stop while it sleeps. */
export function useNow(nextAfter: (now: number) => number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const next = nextAfter(now);

  useEffect(() => {
    if (next === null) return;
    const t = setTimeout(() => setNow(Date.now()), Math.max(next - Date.now(), 0));
    return () => clearTimeout(t);
  }, [next]);

  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) setNow(Date.now());
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  return now;
}
