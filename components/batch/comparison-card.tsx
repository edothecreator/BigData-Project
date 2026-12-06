"use client";

import { Check, X } from "lucide-react";
import { ChartCard } from "@/components/dashboard/chart-card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatFull } from "@/lib/utils";
import type { BusinessBatchResult } from "@/lib/batch/types";

function ms(value: number): string {
  return `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 1 : 0 })} ms`;
}

function Latency({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border p-4">
      <p className="label-eyebrow">{label}</p>
      <p className="mt-2 text-2xl font-semibold tabular-nums">{ms(value)}</p>
    </div>
  );
}

export function ComparisonCard({ data }: { data: BusinessBatchResult }) {
  const hbase = new Map(data.hbase.years.map((y) => [y.year, y]));
  const mongo = new Map(data.mongo.years.map((y) => [y.year, y]));
  return (
    <ChartCard
      title="HBase vs MongoDB"
      description="Per-year review counts for the selected business, computed two ways."
      action={
        data.hbase.found ? (
          <Badge variant={data.comparison.consistent ? "mint" : "amber"}>
            {data.comparison.consistent ? "Consistent" : "Not consistent"}
          </Badge>
        ) : null
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Latency label="HBase read latency" value={data.hbase.latencyMs} />
          <Latency label="MongoDB aggregation latency" value={data.mongo.latencyMs} />
        </div>
        <p className="text-xs text-muted-foreground">
          HBase serves one precomputed row by key. MongoDB groups every review of the business at query time. Timings are measured on this request and vary between runs.
        </p>
        {data.comparison.note ? (
          <p className="rounded-lg border border-border bg-muted/40 p-3 text-sm" role="note">
            {data.comparison.note}
          </p>
        ) : null}
        {data.comparison.years.length ? (
          <Table>
            <caption className="sr-only">Review counts per year in HBase and MongoDB</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Year</TableHead>
                <TableHead scope="col" className="text-right">HBase</TableHead>
                <TableHead scope="col" className="text-right">MongoDB</TableHead>
                <TableHead scope="col" className="text-right">Match</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.comparison.years.map(({ year, match }) => (
                <TableRow key={year}>
                  <TableCell className="font-medium">{year}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {hbase.has(year) ? formatFull(hbase.get(year)?.count ?? 0) : "—"}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {mongo.has(year) ? formatFull(mongo.get(year)?.count ?? 0) : "—"}
                  </TableCell>
                  <TableCell className="text-right">
                    {match ? (
                      <Check className="ml-auto h-4 w-4 text-brand-mint" aria-label="Match" />
                    ) : (
                      <X className="ml-auto h-4 w-4 text-destructive" aria-label="Mismatch" />
                    )}
                  </TableCell>
                </TableRow>
              ))}
              <TableRow>
                <TableCell className="font-semibold">Total</TableCell>
                <TableCell className="text-right font-semibold tabular-nums">{formatFull(data.hbase.totals.count)}</TableCell>
                <TableCell className="text-right font-semibold tabular-nums">{formatFull(data.mongo.totals.count)}</TableCell>
                <TableCell />
              </TableRow>
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">No yearly data in either store for this business.</p>
        )}
      </div>
    </ChartCard>
  );
}
