"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { ApiError, AuthTokens, User } from "@/lib/types";

/**
 * Authentication against the server: a bcrypt-backed account, a 15-minute access JWT and a rotating
 * refresh token.
 */

const AUTH_KEY = "dsm_auth";
/** Set when the server ended the session, so the sign-in page can say why it appeared. */
const ENDED_KEY = "dsm_session_ended";

interface StoredAuth {
  access_token: string;
  refresh_token: string;
  user: User;
}

// ── Module-level token state ── Read by authHeader() and the WebSocket URL builder.
let memoryAuth: StoredAuth | null = null;
const subscribers = new Set<(auth: StoredAuth | null) => void>();

function setAuthEverywhere(auth: StoredAuth | null) {
  memoryAuth = auth;
  try {
    if (auth) {
      sessionStorage.setItem(AUTH_KEY, JSON.stringify(auth));
      sessionStorage.removeItem(ENDED_KEY);
    } else sessionStorage.removeItem(AUTH_KEY);
  } catch {
    // Private-mode storage failures shouldn't break an otherwise-valid session; it just won't
    // survive a reload.
  }
  subscribers.forEach((fn) => fn(auth));
}

function readStoredAuth(): StoredAuth | null {
  if (memoryAuth) return memoryAuth;
  try {
    const raw = sessionStorage.getItem(AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredAuth;
    if (!parsed.access_token || !parsed.user) return null;
    memoryAuth = parsed;
    return parsed;
  } catch {
    try {
      sessionStorage.removeItem(AUTH_KEY);
    } catch {
      /* nothing left to do */
    }
    return null;
  }
}

export function accessToken(): string | null {
  return readStoredAuth()?.access_token ?? null;
}

/** The signed-in account from storage, or null. Synchronous; no network. */
export function currentUser(): User | null {
  return readStoredAuth()?.user ?? null;
}

/** Bearer header for the current access token, or `{}` when signed out. */
export function authHeader(): Record<string, string> {
  const token = accessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** The server refused this session. Signing out on purpose goes through logout() instead. */
function endSession() {
  setAuthEverywhere(null);
  try {
    sessionStorage.setItem(ENDED_KEY, "1");
  } catch {
    /* The sign-in page just won't explain itself. */
  }
}

/** Whether the sign-in page is showing because the server ended the last session. */
export function sessionWasEnded(): boolean {
  try {
    return sessionStorage.getItem(ENDED_KEY) !== null;
  } catch {
    return false;
  }
}

const api = (path: string) => path;

export async function parseError(res: Response): Promise<ApiError> {
  try {
    const body = await res.json();
    const detail = body?.detail;
    if (detail && typeof detail === "object" && detail.message) return detail as ApiError;
    if (typeof detail === "string") return { code: "error", message: detail };
  } catch {
    /* fall through to the status-based message */
  }
  return { code: `http_${res.status}`, message: `Request failed (${res.status}).` };
}

/** Exchange the refresh token for a new pair. */
let refreshInFlight: Promise<boolean> | null = null;

export function refreshSession(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const stored = readStoredAuth();
    if (!stored?.refresh_token) return false;
    try {
      const res = await fetch(api("/api/auth/refresh"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: stored.refresh_token }),
      });
      if (!res.ok) {
        // Only a refusal ends the session; a server error is worth another try later.
        if (res.status === 401 || res.status === 403) endSession();
        return false;
      }
      const tokens = (await res.json()) as AuthTokens;
      setAuthEverywhere({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        user: tokens.user,
      });
      return true;
    } catch {
      // A network blip is not a bad session — keep the tokens and let the caller surface the
      // failure, rather than logging the user out because the Wi-Fi dropped for a second.
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

/** fetch() with the access token attached, retried once through a refresh on 401. */
export async function fetchWithAuth(path: string, init: RequestInit = {}): Promise<Response> {
  const send = () =>
    fetch(api(path), {
      ...init,
      headers: { ...(init.headers ?? {}), ...authHeader() },
    });

  let res = await send();
  if (res.status === 401 && (await refreshSession())) {
    res = await send();
  }
  return res;
}

interface UseAuthReturn {
  isAuthenticated: boolean;
  role: "admin" | "consumer" | null;
  username: string | null;
  user: User | null;
  login: (username: string, password: string) => Promise<{ success: boolean; error?: ApiError }>;
  register: (
    username: string,
    email: string,
    password: string
  ) => Promise<{ success: boolean; error?: ApiError }>;
  logout: () => void;
  isLoading: boolean;
}

/** Session state and the actions that change it. */
export function useAuth(): UseAuthReturn {
  const [auth, setAuth] = useState<StoredAuth | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();

  // Hydrate from sessionStorage after mount, and stay subscribed so that a token refresh or a
  // forced sign-out elsewhere re-renders this hook too.
  useEffect(() => {
    let cancelled = false;
    const stored = readStoredAuth();

    const onChange = (next: StoredAuth | null) => {
      if (!cancelled) setAuth(next);
    };
    subscribers.add(onChange);

    queueMicrotask(() => {
      if (cancelled) return;
      setAuth(stored);
      setIsLoading(false);
    });

    return () => {
      cancelled = true;
      subscribers.delete(onChange);
    };
  }, []);

  const login = useCallback(
    async (username: string, password: string) => {
      try {
        const res = await fetch(api("/api/auth/login"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: username.trim().toLowerCase(), password }),
        });
        if (!res.ok) return { success: false, error: await parseError(res) };

        const tokens = (await res.json()) as AuthTokens;
        setAuthEverywhere({
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          user: tokens.user,
        });
        router.push(tokens.user.role === "admin" ? "/admin" : "/consumer");
        return { success: true };
      } catch {
        return {
          success: false,
          error: {
            code: "network",
            message: "Cannot reach the server. Is `npm run dev` still running?",
          },
        };
      }
    },
    [router]
  );

  const register = useCallback(async (username: string, email: string, password: string) => {
    try {
      const res = await fetch(api("/api/auth/register"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: username.trim().toLowerCase(),
          email: email.trim().toLowerCase(),
          password,
        }),
      });
      if (!res.ok) return { success: false, error: await parseError(res) };
      // No tokens on purpose — the account is pending until an operator approves it, so there is
      // nothing to sign in to yet.
      return { success: true };
    } catch {
      return {
        success: false,
        error: {
          code: "network",
          message: "Cannot reach the server. Is `npm run dev` still running?",
        },
      };
    }
  }, []);

  const logout = useCallback(() => {
    const stored = readStoredAuth();
    if (stored?.refresh_token) {
      // Fire-and-forget: the local session is gone either way, and a failed revoke should not keep
      // the user staring at a spinner.
      fetch(api("/api/auth/logout"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: stored.refresh_token }),
      }).catch(() => {});
    }
    setAuthEverywhere(null);
    router.push("/login");
  }, [router]);

  return {
    isAuthenticated: auth !== null,
    role: auth?.user.role ?? null,
    username: auth?.user.username ?? null,
    user: auth?.user ?? null,
    login,
    register,
    logout,
    isLoading,
  };
}
