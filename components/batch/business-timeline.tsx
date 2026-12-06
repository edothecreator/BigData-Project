"use client";

import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { ChartCard, ChartCardSkeleton, ChartEmptyState } from "@/components/dashboard/chart-card";
import { formatCompact, formatFull } from "@/lib/utils";
import type { BusinessBatchResult } from "@/lib/batch/types";

const countConfig: ChartConfig = { count: { label: "Reviews", color: "hsl(var(--chart-1))" } };
const avgConfig: ChartConfig = { avgStars: { label: "Average stars", color: "hsl(var(--chart-3))" } };

export function BusinessTimeline({
  data,
  loading,
}: {
  data: BusinessBatchResult | null;
  loading: boolean;
}) {
  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ChartCardSkeleton height={260} />
        <ChartCardSkeleton height={260} />
      </div>
    );
  }
  if (!data) {
    return <ChartEmptyState message="Choose a business to see its review activity read from HBase." />;
  }
  if (!data.hbase.found || !data.hbase.years.length) {
    return <ChartEmptyState message="This business has no row in HBase for the latest pipeline run." />;
  }
  const rows = data.hbase.years.map((y) => ({
    year: y.year,
    count: y.count,
    avgStars: y.avgStars === null ? null : Number(y.avgStars.toFixed(2)),
  }));
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <ChartCard title="Reviews per Year" description={`${data.business.name} · read from HBase`}>
        <ChartContainer config={countConfig} className="aspect-auto h-[260px] w-full" aria-label="Review counts per year from HBase">
          <BarChart accessibilityLayer data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="year" minTickGap={16} tickLine={false} axisLine={false} />
            <YAxis tickFormatter={formatCompact} width={45} tickLine={false} axisLine={false} allowDecimals={false} />
            <ChartTooltip content={<ChartTooltipContent valueFormatter={(v) => formatFull(Number(v))} />} />
            <Bar dataKey="count" fill="var(--color-count)" radius={[6, 6, 0, 0]} isAnimationActive={false} />
          </BarChart>
        </ChartContainer>
      </ChartCard>
      <ChartCard title="Average Stars per Year" description="Stars sum divided by review count, per year.">
        <ChartContainer config={avgConfig} className="aspect-auto h-[260px] w-full" aria-label="Average stars per year from HBase">
          <LineChart accessibilityLayer data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="year" minTickGap={16} tickLine={false} axisLine={false} />
            <YAxis domain={[1, 5]} ticks={[1, 2, 3, 4, 5]} width={30} tickLine={false} axisLine={false} />
            <ChartTooltip content={<ChartTooltipContent valueFormatter={(v) => Number(v).toFixed(2)} />} />
            <Line type="linear" dataKey="avgStars" stroke="var(--color-avgStars)" strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
          </LineChart>
        </ChartContainer>
      </ChartCard>
    </div>
  );
}
