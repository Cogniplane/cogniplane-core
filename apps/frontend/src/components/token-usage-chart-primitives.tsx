"use client";

import { Bar, BarChart as RechartsBarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import { fmtAxisShort, formatBarLabel } from "./token-usage-chart-primitives.logic";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig
} from "@/components/ui/chart";
import { TokenBreakdown } from "./report-primitives";

export {
  DayRangePicker,
  fmtCost,
  fmtTokens,
  HBar,
  ReportStatCard,
  TokenBreakdown,
  TokenUsageSkeleton,
  TokenUsageSummary,
  UsageReportStatus,
  ViewToggle,
  type Days,
  type TokenBreakdownRow
} from "./report-primitives";

// ---------------------------------------------------------------------------
// Grouped bar chart (Recharts via the shadcn chart wrapper). `primaryColor`
// and `secondaryColor` accept a CSS color or a `var(--chart-N)` token.
// ---------------------------------------------------------------------------

export type BarChartProps = {
  title?: string;
  data: Array<{ label: string; inputSeries: number; outputSeries: number }>;
  primaryColor: string;
  secondaryColor: string;
  primaryLabel: string;
  secondaryLabel: string;
};

export function BarChart({
  title = "Token usage chart",
  data,
  primaryColor,
  secondaryColor,
  primaryLabel,
  secondaryLabel
}: BarChartProps) {
  // Config keys are deliberately chart-specific (`inputSeries`/`outputSeries`)
  // rather than `primary`/`secondary`: ChartContainer emits a `--color-<key>`
  // CSS var per key, and `primary`/`secondary` would collide with the app's
  // global design tokens (--color-primary / --color-secondary).
  const config = {
    inputSeries: { label: primaryLabel, color: primaryColor },
    outputSeries: { label: secondaryLabel, color: secondaryColor }
  } satisfies ChartConfig;

  return (
    <ChartContainer config={config} aria-label={title} className="h-[220px] w-full text-on-surface [&_.recharts-surface:focus-visible]:outline-solid [&_.recharts-surface:focus-visible]:outline-2 [&_.recharts-surface:focus-visible]:outline-brand">
      <RechartsBarChart accessibilityLayer aria-label={`${title}. Use left and right arrow keys to inspect values.`} data={data} margin={{ top: 12, right: 8, bottom: 4, left: 4 }}>
        <CartesianGrid vertical={false} stroke="var(--color-outline-variant)" />
        <XAxis
          dataKey="label"
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
          tickFormatter={formatBarLabel}
          className="text-xs"
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          width={40}
          tickFormatter={fmtAxisShort}
          className="text-xs"
        />
        <ChartTooltip
          content={<ChartTooltipContent className="max-w-[min(22rem,80vw)] break-words text-on-surface" labelFormatter={(_label, payload) => String(payload[0]?.payload?.label ?? "")} />}
        />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="inputSeries" name={primaryLabel} fill="var(--color-inputSeries)" radius={2} isAnimationActive={false} />
        <Bar dataKey="outputSeries" name={secondaryLabel} fill="var(--color-outputSeries)" radius={2} isAnimationActive={false} />
      </RechartsBarChart>
    </ChartContainer>
  );
}

export function DailyTokenUsage({ daily }: { daily: Array<{ date: string; inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number }> }) {
  return <div className="min-w-0">
    <h3 className="mb-3 text-sm font-semibold text-on-surface">Daily tokens, UTC</h3>
    <BarChart title="Daily input and output tokens, UTC" data={daily.map(day => ({ label: day.date, inputSeries: day.inputTokens, outputSeries: day.outputTokens }))} primaryColor="var(--chart-1)" secondaryColor="var(--chart-2)" primaryLabel="Input tokens" secondaryLabel="Output tokens" />
    <details className="mt-5 border-t border-outline-variant pt-3">
      <summary className="cursor-pointer rounded-sm py-2 text-sm font-medium text-on-surface focus-visible:outline-2 focus-visible:outline-brand">Daily values and estimated cost</summary>
      <div className="pt-3"><TokenBreakdown firstColumnLabel="Date, UTC" barColor="var(--chart-1)" rows={daily.map(day => ({ key: day.date, label: day.date, ...day }))} /></div>
    </details>
  </div>;
}
