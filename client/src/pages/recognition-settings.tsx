import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { Scan, Key, Wifi, WifiOff, CheckCircle2, Loader2, Eye, EyeOff, Trash2, Sliders, ScanText, Mic } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { CopyButton } from "@/components/copy-button";
import { ComputeModelCard } from "@/components/recognition/compute-model-card";
import { AutoRecognitionCard } from "@/components/recognition/auto-recognition-card";
import { IdleUnloadCard } from "@/components/recognition/idle-unload-card";
import { ParallelLanesCard } from "@/components/recognition/parallel-lanes-card";

type PrmFaceSettings = {
  apiUrl: string;
  hasApiKey: boolean;
};

type TestResult = {
  ok: boolean;
  message: string;
};

export default function RecognitionSettingsPage() {
  const { toast } = useToast();
  const [apiUrl, setApiUrl] = useState("");
  const [setupCode, setSetupCode] = useState("");
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [keyVisible, setKeyVisible] = useState(false);
  const [isRevealing, setIsRevealing] = useState(false);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);

  const [maxFaces, setMaxFaces] = useState<number>(10);
  const [minFaceSize, setMinFaceSize] = useState<number>(20);
  const [sureness, setSureness] = useState<number>(65);
  const [detThreshold, setDetThreshold] = useState<number>(60);
  const [excludeProfileFaces, setExcludeProfileFaces] = useState(false);
  const [maxYaw, setMaxYaw] = useState<number>(60);
  const [backfill, setBackfill] = useState<{ running: boolean; measured: number; skipped: number; remaining: number | null }>(
    { running: false, measured: 0, skipped: 0, remaining: null },
  );

  const { data: settings, isLoading } = useQuery<PrmFaceSettings>({
    queryKey: ["/api/prm-face/settings"],
  });

  useEffect(() => {
    if (settings?.apiUrl !== undefined) {
      setApiUrl(settings.apiUrl);
    }
  }, [settings?.apiUrl]);

  const saveUrlMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/settings", { apiUrl });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/prm-face/settings"] });
      toast({ title: "API URL saved" });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to save API URL", description: error.message, variant: "destructive" });
    },
  });

  const generateKeyMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/generate-key", { setupCode });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/prm-face/settings"] });
      setSetupCode("");
      toast({ title: "API key generated", description: "Your PRM-Compute API key has been saved securely." });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to generate API key", description: error.message, variant: "destructive" });
    },
  });

  const handleRevealKey = async () => {
    if (revealedKey) {
      setKeyVisible((v) => !v);
      return;
    }
    setIsRevealing(true);
    try {
      const res = await fetch("/api/prm-face/reveal-key", { credentials: "include" });
      const text = await res.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error("Unexpected response from server — your session may have expired. Please refresh the page.");
      }
      if (!res.ok) throw new Error(data.error || "Failed to retrieve key");
      setRevealedKey(data.apiKey);
      setKeyVisible(true);
    } catch (err: any) {
      toast({ title: "Could not retrieve key", description: err.message, variant: "destructive" });
    } finally {
      setIsRevealing(false);
    }
  };

  const testMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/test", {});
      return res.json() as Promise<TestResult>;
    },
    onSuccess: (data) => {
      setTestResult(data);
    },
    onError: (error: Error) => {
      setTestResult({ ok: false, message: error.message });
    },
  });

  const deleteFaceDataMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/delete-face-data", {});
      return res.json();
    },
    onSuccess: (data: { compute?: { faces_deleted?: number }; local?: { photosCleared?: number } }) => {
      setResetDialogOpen(false);
      toast({
        title: "Face data deleted",
        description: `${data.compute?.faces_deleted ?? 0} faces and their crops removed; ${data.local?.photosCleared ?? 0} photos will be re-scanned.`,
      });
    },
    onError: (error: Error) => {
      setResetDialogOpen(false);
      toast({ title: "Delete failed", description: error.message, variant: "destructive" });
    },
  });

  type FaceConfig = {
    max_faces: number;
    min_face_size: number;
    sureness: number;
    det_threshold?: number;
    exclude_profile_faces?: boolean;
    max_yaw?: number;
  };

  const { data: config } = useQuery<FaceConfig>({
    queryKey: ["/api/prm-face/config"],
    enabled: !!settings?.hasApiKey,
  });

  useEffect(() => {
    if (config) {
      setMaxFaces(config.max_faces);
      setMinFaceSize(config.min_face_size);
      setSureness(config.sureness);
      setDetThreshold(config.det_threshold ?? 60);
      setExcludeProfileFaces(config.exclude_profile_faces ?? false);
      setMaxYaw(config.max_yaw ?? 60);
    }
  }, [config]);

  const saveConfigMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/config", {
        maxFaces,
        minFaceSize,
        sureness,
        detThreshold,
        excludeProfileFaces,
        maxYaw,
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/prm-face/config"] });
      toast({ title: "Recognition configuration updated successfully" });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to update configuration", description: error.message, variant: "destructive" });
    },
  });

  // Walks every stored face missing pose or sharpness, one server batch at a time.
  const runBackfill = async () => {
    let cursor = "";
    let measured = 0;
    let skipped = 0;
    setBackfill({ running: true, measured, skipped, remaining: null });
    try {
      for (;;) {
        const res = await apiRequest("POST", "/api/prm-face/backfill-pose", { after: cursor });
        const batch: { measured: number; skipped: number; cursor: string; remaining: number } = await res.json();
        measured += batch.measured;
        skipped += batch.skipped;
        cursor = batch.cursor;
        setBackfill({ running: true, measured, skipped, remaining: batch.remaining });
        if (batch.remaining === 0) break;
      }
      toast({ title: "Face measuring finished", description: `${measured} measured, ${skipped} had no detectable face.` });
    } catch (error: any) {
      toast({ title: "Face measuring failed", description: error.message, variant: "destructive" });
    } finally {
      setBackfill((b) => ({ ...b, running: false }));
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-16" data-testid="loading-recognition-settings">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const hasApiKey = settings?.hasApiKey ?? false;

  return (
    <div className="container max-w-full py-3 md:py-8 px-4 md:pl-12 mx-auto md:mx-0">
      <div className="space-y-2 mb-6 max-w-3xl">
        <h1 className="text-2xl font-semibold flex items-center gap-2" data-testid="text-recognition-settings-title">
          <Scan className="h-6 w-6" />
          PRM-Compute API
        </h1>
        <p className="text-muted-foreground">
          PRM-Compute is a self-hosted compute and intelligence service (facial recognition, OCR, and OSINT). Configure the URL of your PRM-Compute server below,
          then use your one-time setup code to generate an API key that links this application to it.
        </p>
      </div>

      <div className="settings-cards-grid">
        <Card data-testid="card-api-connection">
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <Key className="h-4 w-4" />
              API URL &amp; Key
            </CardTitle>
            <CardDescription>
              The base URL of your PRM-Compute server (e.g. <code className="text-xs bg-muted px-1 rounded">http://localhost:8005</code>),
              and the setup code printed by PRM-Compute at startup to generate an API key.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="api-url">Server URL</Label>
              <div className="flex gap-2">
                <Input
                  id="api-url"
                  placeholder="http://localhost:8005"
                  value={apiUrl}
                  onChange={(e) => setApiUrl(e.target.value)}
                  disabled={saveUrlMutation.isPending}
                  data-testid="input-prm-face-api-url"
                />
                <Button
                  onClick={() => saveUrlMutation.mutate()}
                  disabled={saveUrlMutation.isPending || !apiUrl.trim()}
                  data-testid="button-save-api-url"
                >
                  {saveUrlMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    "Save"
                  )}
                </Button>
              </div>
            </div>
            {hasApiKey && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-sm text-muted-foreground rounded-md bg-muted p-3" data-testid="text-key-status">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600 dark:text-green-500" />
                  <span>An API key is configured. Enter a new setup code below to replace it.</span>
                </div>
                <div className="flex gap-2" data-testid="row-reveal-key">
                  <div className="relative flex-1">
                    <Input
                      readOnly
                      value={revealedKey ?? ""}
                      type={keyVisible ? "text" : "password"}
                      placeholder="••••••••••••••••••••••••••••••••"
                      className="pr-10 font-mono text-sm"
                      data-testid="input-revealed-key"
                    />
                    {revealedKey && (
                      <button
                        type="button"
                        onClick={() => setKeyVisible((v) => !v)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        data-testid="button-toggle-key-visibility"
                      >
                        {keyVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    )}
                  </div>
                  <Button
                    variant="outline"
                    onClick={handleRevealKey}
                    disabled={isRevealing}
                    data-testid="button-reveal-key"
                  >
                    {isRevealing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : revealedKey ? (
                      keyVisible ? <><EyeOff className="h-4 w-4 mr-2" />Hide</> : <><Eye className="h-4 w-4 mr-2" />Show</>
                    ) : (
                      <><Eye className="h-4 w-4 mr-2" />Show API Key</>
                    )}
                  </Button>
                  {revealedKey && (
                    <CopyButton
                      value={revealedKey}
                      variant="outline"
                      data-testid="button-copy-key"
                    />
                  )}
                </div>
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="setup-code">Setup Code</Label>
              <Input
                id="setup-code"
                placeholder="a3f8c2d1e9b076541234567890abcdef"
                value={setupCode}
                onChange={(e) => setSetupCode(e.target.value)}
                disabled={generateKeyMutation.isPending}
                data-testid="input-setup-code"
              />
            </div>
            <div className="flex gap-3 flex-wrap">
              <Button
                onClick={() => generateKeyMutation.mutate()}
                disabled={generateKeyMutation.isPending || !setupCode.trim() || !apiUrl.trim()}
                data-testid="button-generate-api-key"
              >
                {generateKeyMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    {hasApiKey ? "Regenerating…" : "Generating…"}
                  </>
                ) : (
                  <>
                    <Key className="h-4 w-4 mr-2" />
                    {hasApiKey ? "Regenerate API Key" : "Generate API Key"}
                  </>
                )}
              </Button>
              <Button
                variant="outline"
                onClick={() => testMutation.mutate()}
                disabled={testMutation.isPending || !apiUrl.trim()}
                data-testid="button-test-connection"
              >
                {testMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Testing…
                  </>
                ) : (
                  <>
                    <Wifi className="h-4 w-4 mr-2" />
                    Test Connection
                  </>
                )}
              </Button>
            </div>

            {testResult !== null && (
              <div
                className={`flex items-start gap-2 rounded-md p-3 text-sm ${testResult.ok ? "bg-primary/10 border border-primary/20" : "bg-destructive/10 border border-destructive/20"}`}
                data-testid="text-test-result"
              >
                {testResult.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <WifiOff className="h-4 w-4 shrink-0 mt-0.5 text-destructive" />
                )}
                <span>{testResult.message}</span>
              </div>
            )}
          </CardContent>
        </Card>
        {hasApiKey && (
          <Card data-testid="card-recognition-params">
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Sliders className="h-4 w-4" />
                Recognition Parameters
              </CardTitle>
              <CardDescription>
                Adjust the parameters used by the facial detection and recognition model.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="max-faces">Max Faces Detected per Image ({maxFaces})</Label>
                <Input
                  id="max-faces"
                  type="number"
                  min={1}
                  max={100}
                  value={maxFaces}
                  onChange={(e) => setMaxFaces(Number(e.target.value))}
                  data-testid="input-max-faces"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="min-face-size">Min Face Size in Pixels ({minFaceSize}px)</Label>
                <Input
                  id="min-face-size"
                  type="number"
                  min={5}
                  max={500}
                  value={minFaceSize}
                  onChange={(e) => setMinFaceSize(Number(e.target.value))}
                  data-testid="input-min-face-size"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="det-threshold">Min Face Detection Confidence ({detThreshold}%)</Label>
                <div className="flex items-center gap-4">
                  <input
                    id="det-threshold"
                    type="range"
                    min={10}
                    max={99}
                    value={detThreshold}
                    onChange={(e) => setDetThreshold(Number(e.target.value))}
                    className="flex-1 accent-primary"
                    data-testid="slider-det-threshold"
                  />
                  <span className="w-12 text-right font-mono text-sm">{detThreshold}%</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  How sure the detector must be that something is a face. Higher drops blurry or partial detections.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="sureness">Face Sureness Requirement ({sureness}%)</Label>
                <div className="flex items-center gap-4">
                  <input
                    id="sureness"
                    type="range"
                    min={0}
                    max={100}
                    value={sureness}
                    onChange={(e) => setSureness(Number(e.target.value))}
                    className="flex-1 accent-primary"
                    data-testid="slider-sureness"
                  />
                  <span className="w-12 text-right font-mono text-sm">{sureness}%</span>
                </div>
              </div>
              <div className="space-y-3 rounded-md border p-4" data-testid="section-pose-filter">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-1">
                    <Label htmlFor="exclude-profile-faces">Exclude side-profile faces</Label>
                    <p className="text-sm text-muted-foreground">
                      Faces turned {maxYaw}° or more are not stored or matched, and already-stored ones are skipped when
                      matching. Side views look alike and tend to match the same few accounts.
                    </p>
                  </div>
                  <Switch
                    id="exclude-profile-faces"
                    checked={excludeProfileFaces}
                    onCheckedChange={setExcludeProfileFaces}
                    data-testid="switch-exclude-profile-faces"
                  />
                </div>
                <div className="flex items-center gap-3">
                  <Label htmlFor="max-yaw">Cutoff angle (yaw)</Label>
                  <Input
                    id="max-yaw"
                    type="number"
                    min={10}
                    max={90}
                    value={maxYaw}
                    onChange={(e) => setMaxYaw(Math.min(90, Math.max(10, Number(e.target.value) || 60)))}
                    className="w-24"
                    disabled={!excludeProfileFaces}
                    data-testid="input-max-yaw"
                  />
                  <span className="text-sm text-muted-foreground">degrees</span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Button variant="outline" onClick={runBackfill} disabled={backfill.running} data-testid="button-backfill-yaw">
                    {backfill.running ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                    Measure angle and sharpness of stored faces
                  </Button>
                  {backfill.remaining !== null && (
                    <span className="text-sm text-muted-foreground" data-testid="text-backfill-progress">
                      {backfill.measured} measured, {backfill.skipped} skipped, {backfill.remaining} remaining
                    </span>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  Faces stored before pose estimation have no angle and are never excluded until measured.
                </p>
              </div>
              <Button
                onClick={() => saveConfigMutation.mutate()}
                disabled={saveConfigMutation.isPending}
                data-testid="button-save-config"
              >
                {saveConfigMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                ) : null}
                Save Configuration
              </Button>
            </CardContent>
          </Card>
        )}

        {hasApiKey && (
          <>
            <ComputeModelCard
              engine="ocr"
              title="OCR"
              icon={<ScanText className="h-4 w-4" />}
              blurb="Choose which PaddleOCR (PP-OCRv5) model PRM-Compute uses to read text from images."
              requestNoun="OCR request"
            />
            <ComputeModelCard
              engine="whisper"
              title="Whisper"
              heading="Speech-to-text (Whisper)"
              icon={<Mic className="h-4 w-4" />}
              blurb="Choose which Whisper model PRM-Compute uses to transcribe dictation and Describe Me recordings."
              requestNoun="transcription"
            />
            <IdleUnloadCard />
            <ParallelLanesCard />
          </>
        )}

        <AutoRecognitionCard />

        <Card className="border-destructive/40" data-testid="card-danger-zone">
          <CardHeader>
            <CardTitle className="text-lg text-destructive flex items-center gap-2">
              <Trash2 className="h-4 w-4" />
              Danger Zone
            </CardTitle>
            <CardDescription>
              Permanently delete detected faces and assignments. Photos are preserved.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              variant="destructive"
              onClick={() => setResetDialogOpen(true)}
              disabled={!hasApiKey || deleteFaceDataMutation.isPending}
              data-testid="button-delete-face-data"
            >
              {deleteFaceDataMutation.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Deleting…
                </>
              ) : (
                <>
                  <Trash2 className="h-4 w-4 mr-2" />
                  Delete Face Data
                </>
              )}
            </Button>
            {!hasApiKey && (
              <p className="text-xs text-muted-foreground mt-2" data-testid="text-reset-disabled-hint">
                Configure an API key above before using this action.
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      <AlertDialog open={resetDialogOpen} onOpenChange={setResetDialogOpen}>
        <AlertDialogContent data-testid="dialog-confirm-delete-face-data">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete face data?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently remove all detected faces, face crops, pending face questions, and
              person-to-face links from PRM and PRM-Compute. Photos are kept.
              This action <strong>cannot be undone</strong>.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-delete-face-data">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => deleteFaceDataMutation.mutate()}
              data-testid="button-confirm-delete-face-data"
            >
              Yes, delete face data
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
