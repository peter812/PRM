import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Copy, Loader2, PlugZap, Save, Trash2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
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
import { apiRequest, queryClient } from "@/lib/queryClient";

/** GET /api/centrifuge/config. Never carries the private key. */
export interface CentrifugeEndpointView {
  source: "env" | "settings";
  editable: boolean;
  enabled: boolean;
  url: string;
  instanceUuid: string;
  hasPrivateKey: boolean;
  publicKey: string | null;
  pullIntervalMs: number;
  pushIntervalMs: number;
  error: string | null;
}

type TestResult =
  | { ok: true; nickname: string; shareMode: string; pullMode: string; summariesEnabled: boolean }
  | { ok: false; code: string; status?: number; message: string };

interface EndpointBody {
  enabled?: boolean;
  connectionString?: string;
  url?: string;
  instanceUuid?: string;
  privateKey?: string;
  pullIntervalMs?: number;
  pushIntervalMs?: number;
  confirmEndpointChange?: boolean;
}

export const CENTRIFUGE_CONFIG_KEY = ["/api/centrifuge/config"] as const;

/** apiRequest throws `Error("<status>: <body>")`. Pulls the status, code and message back out. */
function parseApiError(err: unknown): { status: number | null; code: string | null; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /^(\d{3}): ([\s\S]*)$/.exec(raw);
  if (!m) return { status: null, code: null, message: raw };
  try {
    const body = JSON.parse(m[2]) as { code?: string; message?: string; details?: unknown };
    return { status: Number(m[1]), code: body.code ?? null, message: body.message ?? body.code ?? m[2] };
  } catch {
    return { status: Number(m[1]), code: null, message: m[2] };
  }
}

const secondsOf = (ms: number) => String(Math.round(ms / 1000));

/**
 * The Centrifuge endpoint: where PRM syncs to, the instance it signs as, and how often it pushes and pulls.
 * Saved in PRM's database; `.env` (CENTRIFUGE_ENABLED=true) overrides it and makes this card read-only.
 */
export function EndpointSettingsCard() {
  const { toast } = useToast();
  const { data: cfg, isLoading } = useQuery<CentrifugeEndpointView>({ queryKey: CENTRIFUGE_CONFIG_KEY });

  const [enabled, setEnabled] = useState(false);
  const [connectionString, setConnectionString] = useState("");
  const [url, setUrl] = useState("");
  const [instanceUuid, setInstanceUuid] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [pullSeconds, setPullSeconds] = useState("60");
  const [pushSeconds, setPushSeconds] = useState("5");
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [confirmChange, setConfirmChange] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // Reset the form whenever the server's copy changes (load, save, remove).
  useEffect(() => {
    if (!cfg) return;
    setEnabled(cfg.enabled);
    setUrl(cfg.url);
    setInstanceUuid(cfg.instanceUuid);
    setPrivateKey("");
    setConnectionString("");
    setPullSeconds(secondsOf(cfg.pullIntervalMs));
    setPushSeconds(secondsOf(cfg.pushIntervalMs));
  }, [cfg]);

  const readOnly = !cfg?.editable;

  function intervalMs(seconds: string): number | undefined | "bad" {
    if (seconds.trim() === "") return undefined;
    const n = Number(seconds);
    if (!Number.isFinite(n) || n < 1 || n > 86_400) return "bad";
    return Math.round(n * 1000);
  }

  /** The form as a request body. Blank fields keep what is saved (the key especially). */
  function body(extra: Partial<EndpointBody> = {}): EndpointBody | null {
    const pull = intervalMs(pullSeconds);
    const push = intervalMs(pushSeconds);
    if (pull === "bad" || push === "bad") {
      toast({ title: "Check the intervals", description: "Use a number of seconds from 1 to 86400.", variant: "destructive" });
      return null;
    }
    const b: EndpointBody = { enabled, pullIntervalMs: pull, pushIntervalMs: push, ...extra };
    if (connectionString.trim()) {
      b.connectionString = connectionString.trim();
    } else {
      b.url = url.trim();
      b.instanceUuid = instanceUuid.trim();
      if (privateKey.trim()) b.privateKey = privateKey.trim();
    }
    return b;
  }

  const afterChange = () => {
    queryClient.invalidateQueries({ queryKey: CENTRIFUGE_CONFIG_KEY });
    // Everything else on the page (and the sidebar) follows the status.
    queryClient.invalidateQueries({ queryKey: ["/api/centrifuge/status"] });
  };

  const testMutation = useMutation({
    mutationFn: async (b: EndpointBody) => {
      const res = await apiRequest("POST", "/api/centrifuge/config/test", b);
      return (await res.json()) as TestResult;
    },
    onSuccess: (r) => setTestResult(r),
    onError: (err) => setTestResult({ ok: false, code: "request_failed", message: parseApiError(err).message }),
  });

  const saveMutation = useMutation({
    mutationFn: async (b: EndpointBody) => {
      const res = await apiRequest("PUT", "/api/centrifuge/config", b);
      return (await res.json()) as CentrifugeEndpointView;
    },
    onSuccess: (view) => {
      setConfirmChange(false);
      setTestResult(null);
      afterChange();
      toast({
        title: "Centrifuge settings saved",
        description: view.enabled ? "Sync restarted with the new endpoint." : "Centrifuge is off.",
      });
    },
    onError: (err) => {
      const e = parseApiError(err);
      if (e.code === "endpoint_change_needs_confirm") {
        setConfirmChange(true);
        return;
      }
      setConfirmChange(false);
      toast({ title: "Couldn't save", description: e.message, variant: "destructive" });
    },
  });

  const removeMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("DELETE", "/api/centrifuge/config");
      return (await res.json()) as CentrifugeEndpointView;
    },
    onSuccess: () => {
      setConfirmRemove(false);
      setTestResult(null);
      afterChange();
      toast({ title: "Centrifuge endpoint removed", description: "Sync stopped. Synced records stay in PRM." });
    },
    onError: (err) => {
      setConfirmRemove(false);
      toast({ title: "Couldn't remove", description: parseApiError(err).message, variant: "destructive" });
    },
  });

  const save = (extra: Partial<EndpointBody> = {}) => {
    const b = body(extra);
    if (b) saveMutation.mutate(b);
  };

  const test = () => {
    setTestResult(null);
    // With env in use the server tests that; otherwise it tests what is typed, falling back to what is saved.
    const b = readOnly ? {} : body();
    if (b) testMutation.mutate(b);
  };

  const copyPublicKey = async () => {
    if (!cfg?.publicKey) return;
    try {
      await navigator.clipboard.writeText(cfg.publicKey);
      toast({ title: "Public key copied" });
    } catch {
      toast({ title: "Couldn't copy", description: "Select the key and copy it by hand.", variant: "destructive" });
    }
  };

  if (isLoading || !cfg) {
    return (
      <Card>
        <CardContent className="flex items-center justify-center h-32">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </CardContent>
      </Card>
    );
  }

  const busy = saveMutation.isPending || removeMutation.isPending;
  const hasSaved = cfg.source === "settings" && Boolean(cfg.url || cfg.instanceUuid || cfg.hasPrivateKey);

  return (
    <Card data-testid="card-centrifuge-endpoint">
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-base">Endpoint</CardTitle>
          <div className="flex items-center gap-2">
            <Badge variant="outline">{cfg.source === "env" ? "From .env" : "Saved in PRM"}</Badge>
            {cfg.enabled ? <Badge>On</Badge> : <Badge variant="secondary">Off</Badge>}
          </div>
        </div>
        <CardDescription>
          The Centrifuge server PRM syncs with and the instance it signs as. Paste the connection string from the
          Centrifuge admin's instance page, or fill in the fields.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {cfg.source === "env" && (
          <p className="rounded-md border bg-muted/40 p-3 text-muted-foreground">
            These come from <code className="font-mono">.env</code> because{" "}
            <code className="font-mono">CENTRIFUGE_ENABLED=true</code> is set there. To manage the endpoint here,
            remove the <code className="font-mono">CENTRIFUGE_*</code> keys from <code className="font-mono">.env</code>{" "}
            and restart PRM.
          </p>
        )}

        {cfg.error && (
          <p className="flex items-start gap-2 rounded-md border border-destructive/50 p-3 text-destructive">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{cfg.error}</span>
          </p>
        )}

        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="cf-enabled">Sync with Centrifuge</Label>
            <p className="text-xs text-muted-foreground">
              Off stops pushing and pulling. Records already synced stay in PRM.
            </p>
          </div>
          <Switch
            id="cf-enabled"
            checked={enabled}
            disabled={readOnly || busy}
            onCheckedChange={setEnabled}
            data-testid="switch-centrifuge-enabled"
          />
        </div>

        {!readOnly && (
          <div className="space-y-1.5">
            <Label htmlFor="cf-connection">Connection string</Label>
            <Input
              id="cf-connection"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="centrifuge://<instance uuid>:<key>@centrifuge.example.com"
              value={connectionString}
              onChange={(e) => setConnectionString(e.target.value)}
              data-testid="input-centrifuge-connection"
            />
            <p className="text-xs text-muted-foreground">
              Fills the URL, instance and key below when you save. It holds the private key, so treat it like a
              password.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="cf-url">Server URL</Label>
            <Input
              id="cf-url"
              placeholder="https://centrifuge.example.com"
              value={url}
              disabled={readOnly || Boolean(connectionString.trim())}
              onChange={(e) => setUrl(e.target.value)}
              data-testid="input-centrifuge-url"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="cf-instance">Instance UUID</Label>
            <Input
              id="cf-instance"
              className="font-mono"
              placeholder="00000000-0000-0000-0000-000000000000"
              value={instanceUuid}
              disabled={readOnly || Boolean(connectionString.trim())}
              onChange={(e) => setInstanceUuid(e.target.value)}
              data-testid="input-centrifuge-instance"
            />
          </div>
          {!readOnly && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="cf-key">Private key</Label>
              <Input
                id="cf-key"
                type="password"
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={cfg.hasPrivateKey ? "Saved. Leave blank to keep it." : "ed25519:..."}
                value={privateKey}
                disabled={Boolean(connectionString.trim())}
                onChange={(e) => setPrivateKey(e.target.value)}
                data-testid="input-centrifuge-key"
              />
            </div>
          )}
          {cfg.publicKey && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Public key</Label>
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs" title={cfg.publicKey}>
                  {cfg.publicKey}
                </code>
                <Button type="button" variant="outline" size="icon" onClick={copyPublicKey} aria-label="Copy public key">
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Derived from the saved key. It should match the key registered for this instance on the Centrifuge
                admin.
              </p>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="cf-push">Push every (seconds)</Label>
            <Input
              id="cf-push"
              type="number"
              min={1}
              max={86400}
              value={pushSeconds}
              disabled={readOnly}
              onChange={(e) => setPushSeconds(e.target.value)}
              data-testid="input-centrifuge-push-interval"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cf-pull">Pull every (seconds)</Label>
            <Input
              id="cf-pull"
              type="number"
              min={1}
              max={86400}
              value={pullSeconds}
              disabled={readOnly}
              onChange={(e) => setPullSeconds(e.target.value)}
              data-testid="input-centrifuge-pull-interval"
            />
            <p className="text-xs text-muted-foreground">New commits also arrive at once over the live event stream.</p>
          </div>
        </div>

        {testResult && (
          <div
            className={`flex items-start gap-2 rounded-md border p-3 ${testResult.ok ? "" : "border-destructive/50 text-destructive"}`}
            data-testid="centrifuge-test-result"
          >
            {testResult.ok ? (
              <>
                <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0 text-green-600" />
                <span>
                  Connected as <span className="font-medium">{testResult.nickname}</span>. Share mode{" "}
                  <span className="font-medium">{testResult.shareMode}</span>, pull mode{" "}
                  <span className="font-medium">{testResult.pullMode}</span>, summaries{" "}
                  {testResult.summariesEnabled ? "on" : "off"}.
                </span>
              </>
            ) : (
              <>
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                <span>
                  {testResult.status === 401 || testResult.status === 403
                    ? "Centrifuge rejected the signature. Check the instance UUID and key, and that the instance isn't revoked. "
                    : ""}
                  {testResult.message}
                </span>
              </>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" onClick={test} disabled={testMutation.isPending || busy} data-testid="button-centrifuge-test">
            {testMutation.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <PlugZap className="h-4 w-4 mr-2" />}
            Test connection
          </Button>
          {!readOnly && (
            <>
              <Button type="button" onClick={() => save()} disabled={busy} data-testid="button-centrifuge-save">
                {saveMutation.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}
                Save
              </Button>
              {hasSaved && (
                <Button
                  type="button"
                  variant="ghost"
                  className="text-destructive hover:text-destructive"
                  onClick={() => setConfirmRemove(true)}
                  disabled={busy}
                  data-testid="button-centrifuge-remove"
                >
                  <Trash2 className="h-4 w-4 mr-2" />
                  Remove endpoint
                </Button>
              )}
            </>
          )}
        </div>
      </CardContent>

      <AlertDialog open={confirmChange} onOpenChange={(open) => !open && setConfirmChange(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch to a different Centrifuge?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  This is a different server or instance from the one PRM has been syncing with. Saving resets where
                  PRM is in the feed, so it pulls the new server's history from the start.
                </p>
                <p>
                  Records already in PRM stay. Commits still waiting in the outbox were made against the old server
                  and may fail on the new one; they show up under failed pushes.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saveMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                save({ confirmEndpointChange: true });
              }}
              disabled={saveMutation.isPending}
            >
              Switch and reset
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmRemove} onOpenChange={(open) => !open && setConfirmRemove(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the Centrifuge endpoint?</AlertDialogTitle>
            <AlertDialogDescription>
              Sync stops and PRM forgets the URL, instance and private key. Records already synced stay. Keep a copy
              of the connection string if you want to reconnect this instance later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removeMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                removeMutation.mutate();
              }}
              disabled={removeMutation.isPending}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
