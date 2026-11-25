import { useMutation, useQuery } from "@tanstack/react-query";
import { Share2, Loader2, RefreshCw, Upload, RotateCcw, CheckCircle2, AlertTriangle } from "lucide-react";
import type { CentrifugeBlocklist } from "@shared/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { shortHash, useCentrifugeStatus } from "@/lib/centrifuge";
import { BannedAccountsSection } from "@/components/centrifuge/banned-accounts-section";
import { BootstrapControls } from "@/components/centrifuge/bootstrap-controls";
import { EndpointSettingsCard } from "@/components/centrifuge/endpoint-settings-card";
import { PoliciesCard } from "@/components/centrifuge/policies-card";

const commits = (n: number) => `${n} ${n === 1 ? "commit" : "commits"}`;

export default function CentrifugeSettingsPage() {
  const { toast } = useToast();
  const { data: status, isLoading } = useCentrifugeStatus();

  const { data: deletedRows = [] } = useQuery<CentrifugeBlocklist[]>({
    queryKey: ["/api/centrifuge/deleted"],
    enabled: status?.enabled === true,
  });

  const pushMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/centrifuge/sync/push");
      return (await res.json()) as { sent: number; rejected: number; lastPushError?: string | null };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });
      // The worker records a failed cycle instead of throwing, so the route still answers 200.
      if (data.lastPushError) {
        toast({ title: "Push failed", description: data.lastPushError, variant: "destructive" });
        return;
      }
      const rejected = data.rejected ? `, ${data.rejected} rejected` : "";
      toast({ title: "Push complete", description: `${commits(data.sent)} sent${rejected}.` });
    },
    onError: (err: Error) => {
      toast({ title: "Push failed", description: err.message, variant: "destructive" });
    },
  });

  const pullMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/centrifuge/sync/pull");
      return (await res.json()) as { applied: number; lastPullError?: string | null };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });
      if (data.lastPullError) {
        toast({ title: "Pull failed", description: data.lastPullError, variant: "destructive" });
        return;
      }
      toast({ title: "Pull complete", description: `${commits(data.applied)} added.` });
    },
    onError: (err: Error) => {
      toast({ title: "Pull failed", description: err.message, variant: "destructive" });
    },
  });

  const retryFailedMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/centrifuge/sync/retry-failed");
      return (await res.json()) as { retried: number };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });
      toast({
        title: "Failed commits queued",
        description: `Re-queued ${data.retried} failed commit${data.retried === 1 ? "" : "s"} for retry.`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Retry failed", description: err.message, variant: "destructive" });
    },
  });

  const settingsMutation = useMutation({
    mutationFn: async (hideBannedResults: boolean) => {
      const res = await apiRequest("PUT", "/api/centrifuge/settings", { hideBannedResults });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });
      toast({ title: "Settings updated" });
    },
    onError: (err: Error) => {
      toast({ title: "Failed to update settings", description: err.message, variant: "destructive" });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("POST", `/api/centrifuge/deleted/${encodeURIComponent(id)}/restore`);
      return (await res.json()) as { localId: string | null };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/deleted"] });
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });
      toast({
        title: "Account restored",
        description: data.localId ? "Account is now tracked locally again." : "Removed from deleted blocklist.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Restore failed", description: err.message, variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const header = (
    <div>
      <h1 className="text-2xl font-semibold flex items-center gap-2">
        <Share2 className="h-6 w-6" />
        Centrifuge
      </h1>
      <p className="text-sm text-muted-foreground mt-1">
        Connect PRM to a Centrifuge server, then watch sync health and set local Centrifuge preferences.
      </p>
    </div>
  );

  if (!status?.enabled) {
    return (
      <div className="container max-w-4xl py-6 px-4 md:pl-12 space-y-6">
        {header}
        <EndpointSettingsCard />
        <PoliciesCard />
      </div>
    );
  }

  const applyErrors = status.applyErrors ?? [];
  const parked = status.parked ?? [];

  return (
    <div className="container max-w-4xl py-6 px-4 md:pl-12 space-y-6">
      {header}

      <EndpointSettingsCard />

      <PoliciesCard />

      {/* 1. Connection */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">Connection</CardTitle>
            {status.reachable ? (
              <Badge variant="default" className="gap-1">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Reachable
              </Badge>
            ) : (
              <Badge variant="destructive" className="gap-1">
                <AlertTriangle className="h-3.5 w-3.5" />
                Unreachable
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <span className="text-muted-foreground">Nickname:</span>{" "}
              <span className="font-medium">{status.nickname ?? "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground">URL:</span>{" "}
              <span className="font-mono text-xs">{status.url ?? "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground">Instance UUID:</span>{" "}
              <span className="font-mono text-xs">{status.instanceUuid ?? "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground">Share mode:</span>{" "}
              <Badge variant="outline">{status.shareMode ?? "—"}</Badge>
            </div>
            <div>
              <span className="text-muted-foreground">Pull mode:</span>{" "}
              <Badge variant="outline">{status.pullMode ?? "—"}</Badge>
            </div>
            <div>
              <span className="text-muted-foreground">Summaries:</span>{" "}
              <Badge variant="outline">{status.summariesEnabled ? "On" : "Off"}</Badge>
            </div>
          </div>
          {status.contentRefs && (
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t" data-testid="centrifuge-content-refs-status">
              <span className="text-muted-foreground">Content refs:</span>
              <Badge variant={status.contentRefs.enabled ? "outline" : "secondary"}>
                {status.contentRefs.enabled ? "on" : "off"}
              </Badge>
              {status.contentRefs.reason !== "on" && (
                <span className="text-xs text-muted-foreground">({status.contentRefs.reason})</span>
              )}
              {Object.entries(status.contentRefs.buckets).map(([bucket, dedupGroup]) => (
                <span key={bucket} className="text-xs text-muted-foreground font-mono">
                  {bucket}: dedup_group={dedupGroup}
                </span>
              ))}
            </div>
          )}
          {/* DECISION: There's no data-port route to change shareMode, pullMode, or summariesEnabled.
              PLAN §6.1 says pull mode can be set in PRM Settings; that needs a new Centrifuge route and is left for later. */}
          <p className="text-xs text-muted-foreground">
            Share mode, pull mode and summary work are set by your Centrifuge admin.
          </p>
        </CardContent>
      </Card>

      {/* 2. Sync */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Sync</CardTitle>
          <CardDescription>Outbox, feed pull sequence, and media copy jobs.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-lg border">
              <div className="text-xs text-muted-foreground">Last pulled seq</div>
              <div className="text-lg font-semibold">{status.lastPulledSeq ?? 0}</div>
            </div>
            <div className="p-3 rounded-lg border">
              <div className="text-xs text-muted-foreground">Outbox</div>
              <div className="text-xs mt-1 space-y-0.5">
                <div>Pending: <span className="font-semibold">{status.outbox?.pending ?? 0}</span></div>
                <div>Failed: <span className="font-semibold">{status.outbox?.failed ?? 0}</span></div>
                <div>Conflict: <span className="font-semibold">{status.outbox?.conflict ?? 0}</span></div>
              </div>
            </div>
            <div className="p-3 rounded-lg border">
              <div className="text-xs text-muted-foreground">Media jobs</div>
              <div className="text-xs mt-1 space-y-0.5">
                <div>Pending: <span className="font-semibold">{status.mediaJobs?.pending ?? 0}</span></div>
                <div>Failed: <span className="font-semibold">{status.mediaJobs?.failed ?? 0}</span></div>
              </div>
            </div>
            <div className="p-3 rounded-lg border">
              <div className="text-xs text-muted-foreground">Failing since</div>
              <div className="text-xs font-mono mt-1">{status.failingSince ?? "—"}</div>
            </div>
          </div>
          <BootstrapControls status={status} />

          {(status.lastPushError || status.lastPullError) && (
            <div className="space-y-1 p-3 rounded-lg bg-destructive/10 text-destructive text-xs">
              {status.lastPushError && <div><strong>Last push error:</strong> {status.lastPushError}</div>}
              {status.lastPullError && <div><strong>Last pull error:</strong> {status.lastPullError}</div>}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => pushMutation.mutate()}
              disabled={pushMutation.isPending}
              className="gap-1.5"
            >
              <Upload className="h-3.5 w-3.5" />
              Push now
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => pullMutation.mutate()}
              disabled={pullMutation.isPending}
              className="gap-1.5"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Pull now
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => retryFailedMutation.mutate()}
              disabled={retryFailedMutation.isPending}
              className="gap-1.5"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Retry failed
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* 3. Apply errors */}
      {applyErrors.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Apply errors</CardTitle>
            <CardDescription>Commits that failed to apply locally (newest 20).</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Seq</TableHead>
                  <TableHead>Hash</TableHead>
                  <TableHead>Message</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {applyErrors.map((err) => (
                  <TableRow key={`${err.seq}-${err.hash}`}>
                    <TableCell className="font-mono text-xs">{err.seq}</TableCell>
                    <TableCell className="font-mono text-xs">{shortHash(err.hash)}</TableCell>
                    <TableCell className="text-xs">{err.message}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* 4. Accounts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Accounts</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span className="text-muted-foreground">Shared accounts:</span>{" "}
            <span className="font-semibold">{status.sharedCount ?? 0}</span>
          </div>
          <div>
            <span className="text-muted-foreground">Subscribed accounts:</span>{" "}
            <span className="font-semibold">{status.subscribedCount ?? 0}</span>
          </div>
        </CardContent>
      </Card>

      {/* 5. Analysis */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Analysis</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">Skipped (existing)</div>
            <div className="font-semibold">{status.analysis?.skippedExisting ?? 0}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Open claims</div>
            <div className="font-semibold">{status.analysis?.openClaims ?? 0}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Results pushed</div>
            <div className="font-semibold">{status.analysis?.pushed ?? 0}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Summaries enabled</div>
            <div className="font-semibold">{status.summariesEnabled ? "Yes" : "No"}</div>
          </div>
        </CardContent>
      </Card>

      {/* 6. Parked accounts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Parked accounts</CardTitle>
          <CardDescription>These accounts are hidden until Centrifuge lists their type.</CardDescription>
        </CardHeader>
        <CardContent>
          {parked.length === 0 ? (
            <p className="text-xs text-muted-foreground">No parked accounts.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Old type name</TableHead>
                  <TableHead>Count</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {parked.map((p) => (
                  <TableRow key={p.typeName}>
                    <TableCell className="text-sm">{p.typeName}</TableCell>
                    <TableCell className="text-sm font-semibold">{p.count}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* 7. Deleted accounts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Deleted accounts ({status.deletedCount ?? deletedRows.length})
          </CardTitle>
          <CardDescription>
            Accounts deleted locally are blocked from re-importing until restored.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {deletedRows.length === 0 ? (
            <p className="text-xs text-muted-foreground">No deleted accounts on the blocklist.</p>
          ) : (
            <div className="space-y-2">
              {deletedRows.map((row) => (
                <div
                  key={row.id}
                  className="flex items-center justify-between gap-2 p-2 rounded-md border text-sm"
                >
                  <div className="min-w-0 truncate">
                    <span className="font-medium">{row.username ? `@${row.username}` : row.centrifugeId ?? row.id}</span>
                    {row.centrifugeId && (
                      <span className="ml-2 font-mono text-xs text-muted-foreground">
                        {shortHash(row.centrifugeId)}
                      </span>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => restoreMutation.mutate(row.id)}
                    disabled={restoreMutation.isPending}
                  >
                    Restore
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 8. Banned accounts */}
      <div id="centrifuge-banned-section" />
      {/* Sub-plan 24 renders <BannedAccountsSection /> here. */}
      <BannedAccountsSection />

      {/* 9. Search results */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Search results</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="hide-banned-results" className="text-sm cursor-pointer">
              Hide banned accounts in Centrifuge results
            </Label>
            <Switch
              id="hide-banned-results"
              checked={status.hideBannedResults ?? false}
              onCheckedChange={(checked) => settingsMutation.mutate(checked)}
              disabled={settingsMutation.isPending}
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
