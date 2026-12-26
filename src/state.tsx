/**
 * NEXUS Phase 1 Ã¢â‚¬â€ application state.
 * Boots the existing kernel for legacy screens while authentication is
 * performed through the backend HTTP API.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { NexusKernel, KernelServices } from "./core/kernel";
import { browserApiRequest, browserAuthApi, BrowserApiError } from "./client/auth-api";
import type { PublicConfigDto } from "./client/contracts";
import type { BootStep, NexusEvent, PublicUser } from "./core/types";

export type RouteName = "dashboard" | "workspace" | "projects" | "executions" | "audit" | "github" | "control";

interface Toast {
  id: number;
  kind: "ok" | "err" | "info";
  title: string;
  detail?: string;
}

interface NexusState {
  booting: boolean;
  bootSteps: BootStep[];
  bootError: string | null;
  retryBoot: () => void;
  config: PublicConfigDto | null;

  kernel: NexusKernel | null;
  services: KernelServices | null;

  user: PublicUser | null;
  initializing: boolean;
  login: (email: string, password: string) => Promise<void>;
  bootstrap: (email: string, name: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  apiRequest: <T>(path: string, options?: RequestInit) => Promise<T>;

  route: RouteName;
  navigate: (r: RouteName) => void;

  toasts: Toast[];
  toast: (kind: Toast["kind"], title: string, detail?: string) => void;
  dismissToast: (id: number) => void;

  liveEvents: NexusEvent[];
}

const Ctx = createContext<NexusState | null>(null);

const TOKEN_KEY = "nexus.session.token";

export function useNexus(): NexusState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useNexus outside provider");
  return v;
}

export function NexusProvider({ children }: { children: ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [bootSteps, setBootSteps] = useState<BootStep[]>([]);
  const [bootError, setBootError] = useState<string | null>(null);
  const [config, setConfig] = useState<PublicConfigDto | null>(null);

  const [kernel, setKernel] = useState<NexusKernel | null>(null);
  const [services, setServices] = useState<KernelServices | null>(null);

  const [user, setUser] = useState<PublicUser | null>(null);
  const [initializing, setInitializing] = useState(false);

  const [route, setRoute] = useState<RouteName>("dashboard");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [liveEvents, setLiveEvents] = useState<NexusEvent[]>([]);
  const toastId = useRef(0);

  const toast = useCallback((kind: Toast["kind"], title: string, detail?: string) => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, kind, title, detail }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4600);
  }, []);

  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const runBoot = useCallback(async () => {
    setBooting(true);
    setBootError(null);
    setKernel(null);
    setServices(null);
    setLiveEvents([]);

    try {
      const response = await fetch("/api/app/bootstrap", {
        method: "GET",
        credentials: "same-origin",
        redirect: "error",
        headers: { Accept: "application/json" },
      });

      const payload = await response.json();

      if (!response.ok || !payload?.data?.boot) {
        throw new Error(payload?.error?.message || `Backend boot failed (HTTP ${response.status}).`);
      }

      setBootSteps(
        (payload.data.boot.steps ?? []).map((step: {
          id: string;
          label: string;
          status: "pending" | "running" | "ok" | "fail";
        }) => ({ ...step, detail: null }))
      );

      try { setConfig(await browserApiRequest<PublicConfigDto>("/api/config/public", {}, "")); } catch { /* non-fatal */ }
      const authStatus = await browserAuthApi.status();
      const stored = localStorage.getItem(TOKEN_KEY);

      if (stored) {
        try {
          const result = await browserAuthApi.session(stored);
          setUser(result.user);
        } catch (error) {
          if (error instanceof BrowserApiError && error.status === 401) {
            localStorage.removeItem(TOKEN_KEY);
          } else {
            throw error;
          }
        }
      }

      setInitializing(!authStatus.initialized);
    } catch (error) {
      setBootError(error instanceof Error ? error.message : "NEXUS backend initialization failed.");
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void runBoot();
  }, [runBoot]);
  // Phase 315: real live events via SSE (Bearer header, fetch stream).
  useEffect(() => {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return;
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let closed = false;
    (async () => {
      try {
        const res = await fetch("/api/events/stream", {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk.split("\n").find((l) => l.startsWith("data:"));
            if (dataLine && chunk.includes("event: nexus")) {
              try {
                const ev = JSON.parse(dataLine.slice(5).trim());
                setLiveEvents((prev) => [ev, ...prev].slice(0, 12));
              } catch { /* ignore malformed */ }
            }
          }
        }
      } catch { /* stream closed / unavailable */ }
    })();
    return () => { closed = true; try { controller.abort(); } catch {} try { void reader?.cancel().catch(() => {}); } catch {} };
  }, [user]);

  const login = useCallback(async (email: string, password: string) => {
    const { user: u, session } = await browserAuthApi.login(email, password);
    localStorage.setItem(TOKEN_KEY, session.token);
    setUser(u);
    setInitializing(false);
  }, []);

  const bootstrap = useCallback(async (email: string, name: string, password: string) => {
    const { user: u, session } = await browserAuthApi.bootstrapFirstUser(email, name, password);
    localStorage.setItem(TOKEN_KEY, session.token);
    setUser(u);
    setInitializing(false);
  }, []);

  const logout = useCallback(async () => {
    const token = localStorage.getItem(TOKEN_KEY);

    if (token) {
      try {
        await browserAuthApi.logout(token);
      } catch {
        // Local logout still completes if the backend session has expired
        // or the server is unreachable. The server remains authoritative.
      }
    }

    localStorage.removeItem(TOKEN_KEY);
    setUser(null);
  }, []);

  const apiRequest = useCallback(async <T,>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> => {
    const token = localStorage.getItem(TOKEN_KEY);

    if (!token) {
      throw new BrowserApiError(
        "Your NEXUS session is unavailable. Please sign in again.",
        401,
        "AUTH_REQUIRED",
        "auth",
        false,
      );
    }

    return browserApiRequest<T>(path, options, token);
  }, []);

  const value = useMemo<NexusState>(
    () => ({
      booting,
      bootSteps,
      bootError,
      config,
      retryBoot: () => void runBoot(),
      kernel,
      services,
      user,
      initializing,
      login,
      bootstrap,
      logout,
      apiRequest,
      route,
      navigate: setRoute,
      toasts,
      toast,
      dismissToast,
      liveEvents,
    }),
    [booting, bootSteps, bootError, config, runBoot, kernel, services, user, initializing, login, bootstrap, logout, apiRequest, route, toasts, toast, dismissToast, liveEvents],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
