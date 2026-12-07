"use client";

import { Bar, BarChart, CartesianGrid, Legend, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { ChartCard, ChartCardSkeleton, ChartEmptyState } from "@/components/dashboard/chart-card";
import { Card, CardContent } from "@/components/ui/card";
import { formatCompact, formatFull, formatPercent } from "@/lib/utils";
import type { BatchApiError, GlobalBatchResult } from "@/lib/batch/types";

const config: ChartConfig = {
  star1: { label: "1 star", color: "hsl(var(--chart-4))" },
  star2: { label: "2 stars", color: "hsl(var(--chart-3))" },
  star3: { label: "3 stars", color: "hsl(var(--chart-5))" },
  star4: { label: "4 stars", color: "hsl(var(--chart-2))" },
  star5: { label: "5 stars", color: "hsl(var(--chart-1))" },
};

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-5">
        <p className="label-eyebrow">{label}</p>
        <p className="mt-3 text-3xl font-semibold tracking-tight tabular-nums">{value}</p>
      </CardContent>
    </Card>
  );
}

export function GlobalPanel({
  data,
  error,
  loading,
}: {
  data: GlobalBatchResult | null;
  error: BatchApiError | null;
  loading: boolean;
}) {
  if (error) {
    return <ChartEmptyState message={error.message} />;
  }
  if (loading && !data) {
    return <ChartCardSkeleton height={320} />;
  }
  if (!data || !data.years.length) {
    return <ChartEmptyState message="No global statistics in HBase yet. Run the pipeline first." />;
  }
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Kpi label="Years covered" value={formatFull(data.kpis.yearsCovered)} />
        <Kpi label="Total reviews" value={formatCompact(data.kpis.totalReviews)} />
        <Kpi
          label="5-star share"
          value={data.kpis.fiveStarShare === null ? "—" : formatPercent(data.kpis.fiveStarShare)}
        />
      </div>
      <ChartCard title="Star Distribution per Year" description="Review counts by rating, read from the global_review_stats table in HBase.">
        <ChartContainer config={config} className="aspect-auto h-[320px] w-full" aria-label="Stacked star distribution per year">
          <BarChart accessibilityLayer data={data.years} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="year" minTickGap={16} tickLine={false} axisLine={false} />
            <YAxis tickFormatter={formatCompact} width={55} tickLine={false} axisLine={false} allowDecimals={false} />
            <ChartTooltip content={<ChartTooltipContent valueFormatter={(v) => formatFull(Number(v))} />} />
            <Legend />
            {(["star1", "star2", "star3", "star4", "star5"] as const).map((key) => (
              <Bar key={key} dataKey={key} name={config[key]?.label as string} stackId="stars" fill={`var(--color-${key})`} isAnimationActive={false} />
            ))}
          </BarChart>
        </ChartContainer>
      </ChartCard>
    </div>
  );
}
