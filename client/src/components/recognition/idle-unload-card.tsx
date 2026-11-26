import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Loader2, Timer } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

type IdleUnloadStatus = {
  enabled: boolean;
  minutes: number;
  loaded: { engine: string; model: string; idle_seconds: number }[] | null;
  computeError?: string;
};

function formatIdle(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Idle model unload: OCR / Whisper presets stay in memory once loaded unless
// this is on. The setting is saved in PRM (app_settings) and PRM-Compute reads
// it at startup and whenever it's saved here.
export function IdleUnloadCard() {
  const { toast } = useToast();
  const [enabled, setEnabled] = useState(false);
  const [minutes, setMinutes] = useState("10");

  const { data: status } = useQuery<IdleUnloadStatus>({
    queryKey: ["/api/prm-face/idle-unload"],
    refetchInterval: 30000,
  });

  useEffect(() => {
    if (!status) return;
    setEnabled(status.enabled);
    setMinutes(String(status.minutes));
  }, [status?.enabled, status?.minutes]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/idle-unload", { enabled, minutes: Number(minutes) });
      return res.json() as Promise<IdleUnloadStatus>;
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["/api/prm-face/idle-unload"], data);
      toast({
        title: "Idle unload setting saved",
        description: data.computeError
          ? `PRM-Compute will pick it up on its next start: ${data.computeError}`
          : undefined,
      });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to save idle unload setting", description: error.message, variant: "destructive" });
    },
  });

  const mins = Number(minutes);
  const validMinutes = Number.isInteger(mins) && mins >= 1 && mins <= 1440;
  const dirty = !!status && (enabled !== status.enabled || mins !== status.minutes);

  return (
    <Card data-testid="card-idle-unload">
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2">
          <Timer className="h-4 w-4" />
          Idle Model Unload
        </CardTitle>
        <CardDescription>
          Unload idle OCR and Whisper models from memory after a period of inactivity. Face models stay resident.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="space-y-0.5">
            <Label htmlFor="idle-unload-enabled">Unload idle models</Label>
            <p className="text-sm text-muted-foreground">Free memory when a model sits unused.</p>
          </div>
          <Switch
            id="idle-unload-enabled"
            checked={enabled}
            onCheckedChange={setEnabled}
            data-testid="switch-idle-unload"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="idle-unload-minutes">Unload after (minutes)</Label>
          <div className="flex gap-2">
            <Input
              id="idle-unload-minutes"
              type="number"
              min={1}
              max={1440}
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
              disabled={!enabled}
              className="w-32"
              data-testid="input-idle-unload-minutes"
            />
            <Button
              onClick={() => saveMutation.mutate()}
              disabled={saveMutation.isPending || !validMinutes || !dirty}
              data-testid="button-save-idle-unload"
            >
              {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
            </Button>
          </div>
          {!validMinutes && (
            <p className="text-xs text-destructive">Enter a whole number between 1 and 1440.</p>
          )}
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Loaded models</p>
          {status?.loaded == null ? (
            <p className="text-xs text-muted-foreground" data-testid="text-idle-unload-offline">
              {status?.computeError ?? "Loading…"}
            </p>
          ) : status.loaded.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="text-idle-unload-empty">
              No OCR or Whisper models are in memory.
            </p>
          ) : (
            status.loaded.map((m) => (
              <div
                key={`${m.engine}/${m.model}`}
                className="flex items-center justify-between gap-4 rounded-md border p-3"
                data-testid={`row-loaded-${m.engine}-${m.model}`}
              >
                <p className="text-sm font-medium">
                  {m.engine === "ocr" ? "OCR" : "Whisper"} · {m.model}
                </p>
                <span className="text-xs text-muted-foreground shrink-0">idle {formatIdle(m.idle_seconds)}</span>
              </div>
            ))
          )}
        </div>
      </CardContent>
    </Card>
  );
}
