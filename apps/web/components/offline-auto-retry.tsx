"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { PageRefreshButton } from "./page-refresh-button";
import { RefreshWarning } from "./refresh-warning";
import {
  type DashboardStateResponse,
  useLiveJsonSWR,
} from "./use-live-json-swr";

const RETRY_INTERVAL_MS = 2000;

export function OfflineAutoRetry() {
  const router = useRouter();
  const { data, refreshError } = useLiveJsonSWR<DashboardStateResponse>(
    "/api/dashboard/state",
    {
      failureMessage:
        "Unable to recheck daemon status right now. Retrying automatically.",
      refreshIntervalMs: RETRY_INTERVAL_MS,
    },
  );

  useEffect(() => {
    if (data?.daemonRunning) {
      router.refresh();
    }
  }, [data?.daemonRunning, router]);

  return (
    <RefreshWarning
      action={<PageRefreshButton />}
      message={
        refreshError ??
        "The EMSD daemon is offline. Live readings may be out of date. Reconnecting automatically."
      }
    />
  );
}
