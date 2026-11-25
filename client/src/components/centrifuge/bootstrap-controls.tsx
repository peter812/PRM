import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Play, RotateCcw, Square } from "lucide-react";
import type { CentrifugeStatus } from "@shared/centrifuge-status";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { BootstrapTimingPanel } from "./bootstrap-timing";
import { apiRequest, queryClient } from "@/lib/queryClient";

function progressLine(status: CentrifugeStatus): string | null {
  const p = status.bootstrap;
  if (!p) return null;
  if (p.finishedAt) return `Bootstrap finished ${new Date(p.finishedAt).toLocaleString()}`;
  if (p.total > 0) return `Bootstrap: step ${p.step} of 4 · ${p.done.toLocaleString()} / ${p.total.toLocaleString()}`;
  return `Bootstrap: step ${p.step} of 4`;
}

/** Sync card section: starts, stops and restarts the bootstrap that runs inside PRM (sub-plan 26). */
export function BootstrapControls({ status }: { status: CentrifugeStatus }) {
  const { toast } = useToast();
  const [confirmRestart, setConfirmRestart] = useState(false);
  const job = status.bootstrapJob;
  const state = job?.state ?? "idle";
  const finished = Boolean(status.bootstrap?.finishedAt);
  // Progress without finishedAt means an earlier run stopped part-way; Start carries on from there.
  const resumable = Boolean(status.bootstrap) && !finished;

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });

  const startMutation = useMutation({
    mutationFn: async (restart: boolean) => {
      const res = await apiRequest("POST", "/api/centrifuge/bootstrap/start", { restart });
      return res.json();
    },
    onSuccess: (_data, restart) => {
      refresh();
      toast({
        title: restart ? "Bootstrap restarted" : resumable ? "Bootstrap resumed" : "Bootstrap started",
        description: "It runs in the background. You can keep using PRM.",
      });
    },
    onError: (err: Error) => {
      refresh();
      toast({ title: "Bootstrap did not start", description: err.message, variant: "destructive" });
    },
  });

  const stopMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/centrifuge/bootstrap/stop");
      return res.json();
    },
    onSuccess: () => {
      refresh();
      toast({ title: "Stopping bootstrap", description: "It stops after the account it is on. Start resumes from there." });
    },
    onError: (err: Error) => {
      toast({ title: "Stop failed", description: err.message, variant: "destructive" });
    },
  });

  const line = progressLine(status);
  const busy = state !== "idle" || startMutation.isPending;

  return (
    <div className="space-y-2 p-3 rounded-lg border" data-testid="section-bootstrap">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-medium">Bootstrap</div>
          <div className="text-xs text-muted-foreground">
            Sends the accounts PRM held before it connected to Centrifuge. Runs in the background while PRM is in use.
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {state === "idle" ? (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => startMutation.mutate(false)}
                disabled={busy}
                className="gap-1.5"
                data-testid="button-bootstrap-start"
              >
                {startMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                {resumable ? "Resume" : finished ? "Run again" : "Start"}
              </Button>
              {status.bootstrap && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConfirmRestart(true)}
                  disabled={busy}
                  className="gap-1.5"
                  data-testid="button-bootstrap-restart"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restart from the beginning
                </Button>
              )}
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => stopMutation.mutate()}
              disabled={state === "stopping" || stopMutation.isPending}
              className="gap-1.5"
              data-testid="button-bootstrap-stop"
            >
              {state === "stopping" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
              {state === "stopping" ? "Stopping…" : "Stop"}
            </Button>
          )}
        </div>
      </div>

      {line && (
        <p className="text-xs text-muted-foreground" data-testid="text-bootstrap-progress">
          {line}
          {state === "running" && " · running"}
          {state === "stopping" && " · stopping after the current account"}
          {state === "idle" && resumable && " · paused; Resume carries on from here"}
        </p>
      )}

      {job?.timing && <BootstrapTimingPanel timing={job.timing} running={state !== "idle"} />}

      {state === "idle" && job?.outcome === "failed" && job.error && (
        <p className="text-xs text-destructive" data-testid="text-bootstrap-error">
          {job.error}
        </p>
      )}
      {state === "idle" && job?.outcome && job.results && job.results.some((r) => r.failed > 0) && (
        <p className="text-xs text-destructive">
          {job.results.reduce((n, r) => n + r.failed, 0).toLocaleString()} accounts failed in the last run. The server log
          has the reasons (lines starting with [bootstrap]).
        </p>
      )}

      <AlertDialog open={confirmRestart} onOpenChange={(open) => !open && setConfirmRestart(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restart the bootstrap from the beginning?</AlertDialogTitle>
            <AlertDialogDescription>
              PRM forgets where the bootstrap got to and goes through every account again. Accounts already sent are
              not duplicated: they are linked now, so each gets one observation instead. This takes as long as the
              first run.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmRestart(false);
                startMutation.mutate(true);
              }}
            >
              Restart
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
