"use client";

import * as React from "react";
import { toast } from "sonner";
import type { BatchApiError, BatchStatus } from "@/lib/batch/types";

export function useBatchStatus() {
  const [data, setData] = React.useState<BatchStatus | null>(null);
  const [error, setError] = React.useState<BatchApiError | null>(null);
  const [isFetching, setFetching] = React.useState(true);
  const controller = React.useRef<AbortController | null>(null);

  const fetchData = React.useCallback(async (manual = false) => {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setFetching(true);
    try {
      const response = await fetch("/api/batch/status", { cache: "no-store", signal: current.signal });
      const body = (await response.json()) as BatchStatus | BatchApiError;
      if (!response.ok || "error" in body) {
        const failure: BatchApiError = "error" in body ? body : {
          error: true, code: "QUERY_FAILED", message: "Unexpected response from the batch API.",
        };
        if (!current.signal.aborted) {
          setError(failure);
          if (manual) toast.error("Refresh failed", { description: failure.message });
        }
        return;
      }
      if (!current.signal.aborted) {
        setData(body);
        setError(null);
        if (manual) toast.success("Pipeline status refreshed");
      }
    } catch {
      if (!current.signal.aborted) {
        setError({ error: true, code: "QUERY_FAILED", message: "Could not reach the batch API. Check the application server and retry." });
        if (manual) toast.error("Refresh failed");
      }
    } finally {
      if (!current.signal.aborted) setFetching(false);
    }
  }, []);

  React.useEffect(() => {
    void fetchData();
    return () => controller.current?.abort();
  }, [fetchData]);

  return { data, error, isFetching, refresh: () => { void fetchData(true); } };
}
