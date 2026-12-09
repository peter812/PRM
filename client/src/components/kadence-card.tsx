import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { Loader2, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { KADENCE_WINDOWS, type Kadence, type KadenceKind, type KadenceStat, type KadenceWindow } from "@shared/kadence";

type KadenceResponse = { kadence: Kadence; generatedAt: string } | null;

const WINDOW_LABELS: Record<KadenceWindow, string> = { "30d": "1m", "90d": "3m", "365d": "1y", all: "All" };
const ROWS: { kind: KadenceKind; label: string; noun: string }[] = [
  { kind: "posts", label: "Posts", noun: "a post" },
  { kind: "stories", label: "Stories", noun: "a story" },
  { kind: "notes", label: "Notes", noun: "a note" },
];

function KadenceRow({ label, noun, stat }: { label: string; noun: string; stat: KadenceStat }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-muted-foreground text-[10px] uppercase font-bold tracking-wider w-16 shrink-0">{label}</span>
      {stat.count === 0 ? (
        <span className="text-muted-foreground italic flex-1">None recorded</span>
      ) : (
        <span className="flex-1">
          <span className="font-medium">{stat.perWeek ?? "—"} / week</span>
          <span className="text-muted-foreground">
            {stat.avgGapDays != null && <> · {noun} every {stat.avgGapDays} days</>}
            {stat.lastAt && <> · last {formatDistanceToNow(new Date(stat.lastAt), { addSuffix: true })}</>}
            {" "}({stat.count})
          </span>
        </span>
      )}
    </div>
  );
}

/** How often the account posts, makes stories and sends notes. Loads on its own after the page. */
export function KadenceCard({ socialAccountId }: { socialAccountId: string }) {
  const { toast } = useToast();
  const [range, setRange] = useState<KadenceWindow>("90d");
  const queryKey = [`/api/social-accounts/${socialAccountId}/kadence`];
  const { data, isLoading } = useQuery<KadenceResponse>({ queryKey, enabled: !!socialAccountId });

  const refresh = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/social-accounts/${socialAccountId}/kadence/refresh`)).json(),
    onSuccess: (fresh: KadenceResponse) => queryClient.setQueryData(queryKey, fresh),
    onError: (err: Error) => toast({ title: "Failed to refresh Kadence", description: err.message, variant: "destructive" }),
  });

  return (
    <Card className="p-4 space-y-3 shadow-none" data-testid="card-kadence">
      <h3 className="font-semibold text-sm flex items-center justify-between gap-2">
        <span>Kadence</span>
        <span className="flex items-center gap-2">
          {data && (
            <span className="text-[11px] font-normal text-muted-foreground">
              Generated {formatDistanceToNow(new Date(data.generatedAt), { addSuffix: true })}
            </span>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="text-[11px] h-6 px-2 gap-1 text-primary hover:text-primary"
            onClick={() => refresh.mutate()}
            disabled={refresh.isPending || isLoading}
            data-testid="button-kadence-refresh"
          >
            {refresh.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            Refresh
          </Button>
        </span>
      </h3>
      <div className="flex gap-1">
        {KADENCE_WINDOWS.map((w) => (
          <button
            key={w}
            type="button"
            onClick={() => setRange(w)}
            className={cn(
              "text-[11px] px-2 py-0.5 rounded-full border transition-colors",
              w === range ? "bg-primary text-primary-foreground border-primary" : "text-muted-foreground hover:bg-muted",
            )}
            data-testid={`chip-kadence-${w}`}
          >
            {WINDOW_LABELS[w]}
          </button>
        ))}
      </div>
      {isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
        </div>
      ) : data ? (
        <div className="space-y-1.5 text-xs">
          {ROWS.map((r) => (
            <KadenceRow key={r.kind} label={r.label} noun={r.noun} stat={data.kadence[range][r.kind]} />
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground italic">Kadence unavailable.</p>
      )}
    </Card>
  );
}
