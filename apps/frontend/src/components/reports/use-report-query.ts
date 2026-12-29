"use client";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../lib/api-client";
import { useAuth } from "../../lib/auth-context";
import { queryKeys } from "../../lib/query-keys";

export function reportAccessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

// A restored tab must obtain fresh authorization before showing values.
// A separate visit key also fences responses still in flight at pagehide.
export function useReportVisit() {
  const [visit, setVisit] = useState({ visible: true, offline: false, id: 0 });
  useEffect(() => {
    let restoring: number | undefined;
    function reset() {
      window.clearTimeout(restoring);
      restoring = undefined;
    }
    function hide() {
      reset();
      setVisit((v) => ({ ...v, visible: false, id: v.id + 1 }));
    }
    function check() {
      const visible = !document.hidden;
      const offline = !navigator.onLine;
      // A tab can fire visibilitychange and focus together. Invalidate
      // immediately, but start only one request for that return.
      if (!visible || offline) reset();
      else if (restoring !== undefined) return;
      else restoring = window.setTimeout(reset, 0);
      setVisit((v) => ({ visible, offline, id: v.id + 1 }));
    }
    if (document.hidden || !navigator.onLine) check();
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    window.addEventListener("offline", check);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      reset();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("offline", check);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  const recheck = useCallback(() => setVisit((v) => ({ ...v, id: v.id + 1 })), []);
  return { ...visit, recheck };
}

export function useReportQuery<T>(path: string, load: (signal: AbortSignal) => Promise<T>) {
  const { user } = useAuth();
  const visit = useReportVisit();
  const enabled = Boolean(user) && visit.visible && !visit.offline;
  const query = useQuery({
    queryKey: queryKeys.reports(user?.tenantId, user?.userId, path, visit.id),
    queryFn: ({ signal }) => load(AbortSignal.any([signal, AbortSignal.timeout(15000)])),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: "always",
    refetchInterval: 30000,
    refetchOnWindowFocus: false
  });
  const { refetch } = query;
  const refresh = useCallback(async () => { await refetch(); }, [refetch]);
  return {
    refresh,
    data: enabled && query.isSuccess && query.isFetchedAfterMount ? query.data : undefined,
    recheck: visit.recheck,
    error: query.error,
    // Retain only hidden draft controls until the same actor revalidates.
    keepDraft: Boolean(user) && !visit.offline && !reportAccessDenied(query.error),
    offline: visit.offline,
    retry: () => void query.refetch()
  };
}
