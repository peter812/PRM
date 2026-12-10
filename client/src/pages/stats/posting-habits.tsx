import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, CircleDashed, CalendarClock, CalendarRange } from "lucide-react";
import type { MonthCount, PostingHabitsStats } from "@shared/stats";
import { StatTile } from "@/components/stats/stat-tile";
import { StatsPage, StatSection, BarList, TILE_GRID } from "@/components/stats/stats-ui";
import { TimelineChart, periodLabel } from "@/components/stats/timeline-chart";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";

type View = "year" | "month";
type Range = "all" | "12" | "24" | "year" | "custom";

const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
const addMonths = (key: string, n: number) => {
  const [y, m] = key.split("-").map(Number);
  return monthKey(new Date(y, m - 1 + n, 1));
};

/** Every "YYYY-MM" from `from` to `to` inclusive, with its count (0 when none). */
function monthsBetween(months: MonthCount[], from: string, to: string) {
  const byMonth = new Map(months.map((m) => [m.month, m.count]));
  const out: { period: string; count: number }[] = [];
  for (let k = from; k <= to; k = addMonths(k, 1)) out.push({ period: k, count: byMonth.get(k) ?? 0 });
  return out;
}

/** Yearly totals and a month-by-month chart over a chosen time frame, for one kind of post. */
function HabitSection({ title, noun, months, loading, testId }: {
  title: string;
  noun: string;
  months: MonthCount[] | undefined;
  loading: boolean;
  testId: string;
}) {
  const [view, setView] = useState<View>("year");
  const [range, setRange] = useState<Range>("all");
  const thisMonth = monthKey(new Date());
  const first = months?.[0]?.month ?? thisMonth;
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");

  const years = useMemo(() => {
    const byYear = new Map<string, number>();
    for (const m of months ?? []) byYear.set(m.month.slice(0, 4), (byYear.get(m.month.slice(0, 4)) ?? 0) + m.count);
    const out: { label: string; count: number }[] = [];
    if (byYear.size === 0) return out;
    for (let y = Number(thisMonth.slice(0, 4)); y >= Number(first.slice(0, 4)); y--) out.push({ label: String(y), count: byYear.get(String(y)) ?? 0 });
    return out;
  }, [months, first, thisMonth]);

  const [from, to] = useMemo((): [string, string] => {
    const last = months?.[months.length - 1]?.month ?? thisMonth;
    const end = last > thisMonth ? last : thisMonth;
    switch (range) {
      case "12": return [addMonths(thisMonth, -11), thisMonth];
      case "24": return [addMonths(thisMonth, -23), thisMonth];
      case "year": return [`${thisMonth.slice(0, 4)}-01`, thisMonth];
      case "custom": {
        const f = customFrom || first, t = customTo || end;
        return f <= t ? [f, t] : [t, f];
      }
      default: return [first, end];
    }
  }, [range, months, first, thisMonth, customFrom, customTo]);

  const buckets = useMemo(() => monthsBetween(months ?? [], from, to), [months, from, to]);
  const rangeTotal = buckets.reduce((s, b) => s + b.count, 0);
  const busiest = buckets.reduce<{ period: string; count: number } | null>((best, b) => (b.count > (best?.count ?? 0) ? b : best), null);
  const series = useMemo(() => [{ label: noun, color: "hsl(var(--chart-1))", values: buckets.map((b) => b.count) }], [buckets, noun]);

  return (
    <StatSection
      title={title}
      description={view === "year" ? "Total for each year, newest first." : "Month by month over the chosen time frame."}
      loading={loading}
      testId={testId}
      action={
        <Tabs value={view} onValueChange={(v) => setView(v as View)}>
          <TabsList className="h-8">
            <TabsTrigger value="year" className="text-xs" data-testid={`tab-${testId}-year`}>By year</TabsTrigger>
            <TabsTrigger value="month" className="text-xs" data-testid={`tab-${testId}-month`}>Month by month</TabsTrigger>
          </TabsList>
        </Tabs>
      }
    >
      {!months || months.length === 0 ? (
        <p className="text-sm text-muted-foreground">No {noun.toLowerCase()} collected yet.</p>
      ) : view === "year" ? (
        <BarList testId={`${testId}-years`} items={years} />
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={range} onValueChange={(v) => setRange(v as Range)}>
              <SelectTrigger className="h-8 w-48 text-xs" data-testid={`select-${testId}-range`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Since the first {noun.toLowerCase().replace(/s$/, "")}</SelectItem>
                <SelectItem value="year">This year</SelectItem>
                <SelectItem value="12">Last 12 months</SelectItem>
                <SelectItem value="24">Last 24 months</SelectItem>
                <SelectItem value="custom">Custom…</SelectItem>
              </SelectContent>
            </Select>
            {range === "custom" && (
              <>
                <Input type="month" className="h-8 w-40 text-xs" value={customFrom || first} max={thisMonth}
                  onChange={(e) => setCustomFrom(e.target.value)} data-testid={`input-${testId}-from`} />
                <span className="text-xs text-muted-foreground">to</span>
                <Input type="month" className="h-8 w-40 text-xs" value={customTo || to}
                  onChange={(e) => setCustomTo(e.target.value)} data-testid={`input-${testId}-to`} />
              </>
            )}
            <span className="ml-auto text-xs text-muted-foreground tabular-nums" data-testid={`text-${testId}-range-summary`}>
              {rangeTotal.toLocaleString()} {noun.toLowerCase()} · {(rangeTotal / buckets.length).toFixed(1)} a month
              {busiest && <> · busiest {periodLabel(busiest.period, "all")} ({busiest.count.toLocaleString()})</>}
            </span>
          </div>
          <TimelineChart
            periods={buckets.map((b) => b.period)}
            series={series}
            label={(p, long) => periodLabel(p, "all", long)}
            zeroBased
            testId={`chart-${testId}`}
          />
        </div>
      )}
    </StatSection>
  );
}

const sumYear = (months: MonthCount[] | undefined, year: string) =>
  months?.reduce((s, m) => (m.month.startsWith(year) ? s + m.count : s), 0);

export default function StatsPostingHabitsPage() {
  const { data, isLoading, isError } = useQuery<PostingHabitsStats>({ queryKey: ["/api/stats/posting-habits"] });
  const year = String(new Date().getFullYear());

  return (
    <StatsPage title="Posting Habits" subtitle="How often collected posts and stories were posted, by the date each went up." isError={isError}>
      <div className={TILE_GRID}>
        <StatTile testId="posts-this-year" label={`Posts in ${year}`} icon={CalendarClock} value={sumYear(data?.postsPerMonth, year)} />
        <StatTile testId="stories-this-year" label={`Stories in ${year}`} icon={CalendarRange} value={sumYear(data?.storiesPerMonth, year)} />
        <StatTile testId="posts-total" label="Posts, all time" icon={FileText} value={sumYear(data?.postsPerMonth, "")} />
        <StatTile testId="stories-total" label="Stories, all time" icon={CircleDashed} value={sumYear(data?.storiesPerMonth, "")} />
      </div>

      <HabitSection title="Posts" noun="Posts" months={data?.postsPerMonth} loading={isLoading} testId="posting-posts" />
      <HabitSection title="Stories" noun="Stories" months={data?.storiesPerMonth} loading={isLoading} testId="posting-stories" />
    </StatsPage>
  );
}
