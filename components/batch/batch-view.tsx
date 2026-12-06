"use client";

import * as React from "react";
import { RefreshCw } from "lucide-react";
import { AppShell } from "@/components/layout/app-shell";
import { ChartEmptyState } from "@/components/dashboard/chart-card";
import { Button } from "@/components/ui/button";
import { SeedPicker } from "@/components/recommendations/seed-picker";
import { PipelineCard } from "@/components/batch/pipeline-card";
import { BusinessTimeline } from "@/components/batch/business-timeline";
import { ComparisonCard } from "@/components/batch/comparison-card";
import { GlobalPanel } from "@/components/batch/global-panel";
import { useBatchStatus } from "@/hooks/use-batch-status";
import { useBatchBusiness } from "@/hooks/use-batch-business";
import { useBatchGlobal } from "@/hooks/use-batch-global";
import { cn } from "@/lib/utils";
import type { SeedOption } from "@/lib/recommendations/types";

export function BatchView() {
  const status = useBatchStatus();
  const global = useBatchGlobal();
  const [seed, setSeed] = React.useState<SeedOption | null>(null);
  const business = useBatchBusiness(seed?.businessId ?? null);

  const isFetching = status.isFetching || global.isFetching || business.isFetching;
  const refresh = () => {
    status.refresh();
    global.refresh();
    business.refresh();
  };

  const connected = business.error
    ? business.error.code === "DB_UNREACHABLE" ? false : null
    : business.data ? true : null;

  return (
    <AppShell
      title="Batch Analytics"
      subtitle="Hadoop and HBase batch layer next to MongoDB."
      connected={connected}
      headerActions={
        <Button variant="outline" size="sm" onClick={refresh} disabled={isFetching} aria-label="Refresh batch analytics">
          <RefreshCw className={cn("h-4 w-4", isFetching && "animate-spin")} />
          <span className="hidden sm:inline">Refresh</span>
        </Button>
      }
    >
      <div className="space-y-6">
        <PipelineCard status={status.data} error={status.error} />

        <section className="space-y-4" aria-labelledby="batch-business-heading">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="batch-business-heading" className="text-lg font-semibold tracking-tight">Business timeline</h2>
            <SeedPicker selectedLabel={seed?.name ?? null} onSelect={setSeed} />
          </div>
          {business.error ? (
            <div role="alert">
              <ChartEmptyState message={business.error.message} />
            </div>
          ) : (
            <div className={cn("space-y-4", business.isFetching && business.data && "opacity-60")} aria-busy={business.isFetching}>
              <BusinessTimeline data={business.data} loading={business.isFetching} />
              {business.data ? <ComparisonCard data={business.data} /> : null}
            </div>
          )}
        </section>

        <section className="space-y-4" aria-labelledby="batch-global-heading">
          <h2 id="batch-global-heading" className="text-lg font-semibold tracking-tight">Global star distribution</h2>
          <GlobalPanel data={global.data} error={global.error} loading={global.isFetching} />
        </section>
      </div>
    </AppShell>
  );
}
