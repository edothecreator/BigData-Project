"use client";

import * as React from "react";
import {
  ArrowRight,
  Boxes,
  Database,
  HardDrive,
  LayoutDashboard,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatFull } from "@/lib/utils";
import type { BatchApiError, BatchStatus, PipelineMeta } from "@/lib/batch/types";

const STAGES: { label: string; icon: LucideIcon }[] = [
  { label: "MongoDB", icon: Database },
  { label: "HDFS", icon: HardDrive },
  { label: "MapReduce", icon: Workflow },
  { label: "HBase", icon: Boxes },
  { label: "This page", icon: LayoutDashboard },
];

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="label-eyebrow">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function seconds(value: number): string {
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} s`;
}

function LastRun({ meta }: { meta: PipelineMeta }) {
  const finished = meta.finishedAt ? new Date(meta.finishedAt) : null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={meta.isSample ? "amber" : "mint"}>
          {meta.isSample ? `Sample run (limit ${formatFull(meta.limit)})` : "Full dataset"}
        </Badge>
        <span className="text-xs text-muted-foreground">
          Finished {finished && !Number.isNaN(finished.getTime()) ? finished.toLocaleString() : "at an unknown time"}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Input rows" value={formatFull(meta.inputRows)} />
        <Stat label="Business rows" value={formatFull(meta.businessRows)} />
        <Stat label="Global rows" value={formatFull(meta.globalRows)} />
        <Stat label="Export" value={seconds(meta.exportSeconds)} />
        <Stat label="MapReduce" value={seconds(meta.mapreduceSeconds)} />
        <Stat label="HBase load" value={seconds(meta.loadSeconds)} />
      </dl>
    </div>
  );
}

export function PipelineCard({
  status,
  error,
}: {
  status: BatchStatus | null;
  error: BatchApiError | null;
}) {
  const reachable = status?.hbase.reachable ?? false;
  const missingTables = status
    ? Object.entries(status.tables).filter(([, exists]) => !exists).map(([name]) => name)
    : [];

  let body: React.ReactNode;
  if (error) {
    body = <p className="text-sm text-muted-foreground" role="alert">{error.message}</p>;
  } else if (!status) {
    body = <Skeleton className="h-24 w-full rounded-lg" />;
  } else if (!reachable) {
    body = (
      <p className="text-sm text-muted-foreground" role="status">
        HBase not running. Start the batch stack, then reload this page. The other pages are not affected.
      </p>
    );
  } else if (!status.pipeline) {
    body = (
      <p className="text-sm text-muted-foreground" role="status">
        Pipeline has not run yet
        {missingTables.length ? ` (missing tables: ${missingTables.join(", ")})` : ""}.
      </p>
    );
  } else {
    body = <LastRun meta={status.pipeline} />;
  }

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base">Batch pipeline</CardTitle>
          <CardDescription className="text-xs">
            Review activity per business per year, computed by MapReduce and served from HBase.
          </CardDescription>
        </div>
        {status || error ? (
          <Badge variant={reachable ? "mint" : "amber"}>
            {reachable ? `HBase reachable${status?.hbase.version ? ` · ${status.hbase.version}` : ""}` : "HBase not reachable"}
          </Badge>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-5">
        <ol className="flex flex-wrap items-center gap-2" aria-label="Pipeline stages">
          {STAGES.map(({ label, icon: Icon }, i) => (
            <React.Fragment key={label}>
              <li className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm font-medium">
                <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
                {label}
              </li>
              {i < STAGES.length - 1 ? (
                <ArrowRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              ) : null}
            </React.Fragment>
          ))}
        </ol>
        {body}
        <p className="text-xs text-muted-foreground">
          To run the pipeline, from the repository root in PowerShell:{" "}
          <code className="rounded bg-muted px-1.5 py-0.5">powershell bigdata/scripts/run-pipeline.ps1</code>
        </p>
      </CardContent>
    </Card>
  );
}
