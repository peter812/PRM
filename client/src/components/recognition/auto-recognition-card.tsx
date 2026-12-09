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
import { Loader2, Sparkles } from "lucide-react";
import { Link } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

// Automatic recognition: what to queue for PRM-Compute when prm-stories delivers
// new stories, posts and profile pictures, and when messages are imported. Toggles only affect new arrivals;
// "Run on existing" queues the unprocessed backlog through the image task queue.
type AutoRecognitionKind = "profile" | "post" | "story" | "message";
type AutoRecognitionJob = "face" | "ocr" | "transcribe";
type ClusteringSettings = { minSimilarity: number; noiseMinConf: number; noiseMinSharpness: number | null };
type AutoRecognitionSettings = Record<AutoRecognitionKind, Partial<Record<AutoRecognitionJob, boolean>>> & {
  profileLink?: { minFacePct: number };
  lookalike?: { minScore: number };
  autoAssign?: { minScore: number; verifyMinScore: number };
  honeypot?: { auto: boolean; minScore: number };
  clustering?: Partial<ClusteringSettings>;
};
type ClusteringSummary = {
  eligible: number;
  noise: Record<string, number>;
  clusters: number;
  clustered: number;
  singletons: number;
  top50Coverage: number;
  sizes: Record<string, number>;
  tookMs: number;
};

const CLUSTER_FIELDS: { key: keyof ClusteringSettings; label: string; min: number; max?: number; step: number; placeholder?: string }[] = [
  { key: "minSimilarity", label: "Similarity", min: 0.01, max: 1, step: 0.01 },
  { key: "noiseMinConf", label: "Min confidence", min: 0, max: 1, step: 0.01 },
  { key: "noiseMinSharpness", label: "Min sharpness", min: 0, step: 10, placeholder: "off" },
];

type BackfillCounts = Record<AutoRecognitionKind, Partial<Record<AutoRecognitionJob, number>>>;

const AUTO_RECOGNITION_SECTIONS: { kind: AutoRecognitionKind; title: string; noun: string; jobs: { job: AutoRecognitionJob; label: string; hint: string }[] }[] = [
  { kind: "profile", title: "Profile images", noun: "profile", jobs: [
    { job: "face", label: "Facial recognition", hint: "Detect faces on each new profile picture." },
  ] },
  { kind: "post", title: "Posts", noun: "post", jobs: [
    { job: "face", label: "Facial recognition", hint: "Detect faces on every slide of a new post." },
    { job: "ocr", label: "OCR", hint: "Extract any text in the images." },
    { job: "transcribe", label: "Videos: speech to text", hint: "Transcribe the audio of video posts with Whisper." },
  ] },
  { kind: "story", title: "Stories", noun: "story", jobs: [
    { job: "face", label: "Facial recognition", hint: "Detect faces on each new story frame." },
    { job: "ocr", label: "OCR", hint: "Extract any text in the story image." },
    { job: "transcribe", label: "Videos: speech to text", hint: "Transcribe the audio of video stories with Whisper." },
  ] },
  { kind: "message", title: "Messages", noun: "message", jobs: [
    { job: "face", label: "Facial recognition", hint: "Detect faces on images sent in imported messages." },
    { job: "ocr", label: "OCR", hint: "Extract any text in images sent in imported messages." },
    { job: "transcribe", label: "Videos & audio: speech to text", hint: "Transcribe video and audio attachments of imported messages with Whisper." },
  ] },
];

const JOB_NOUN: Record<AutoRecognitionJob, string> = { face: "facial recognition", ocr: "OCR", transcribe: "speech to text" };

export function AutoRecognitionCard() {
  const { toast } = useToast();
  const [pendingBackfill, setPendingBackfill] = useState<{ kind: AutoRecognitionKind; job: AutoRecognitionJob; count: number } | null>(null);
  const [minFacePct, setMinFacePct] = useState("");
  const [minScore, setMinScore] = useState("");
  const [autoAssignScore, setAutoAssignScore] = useState("");
  const [verifyScore, setVerifyScore] = useState("");
  const [honeypotScore, setHoneypotScore] = useState("");
  const [clusterInputs, setClusterInputs] = useState<Partial<Record<keyof ClusteringSettings, string>>>({});

  const { data: settings } = useQuery<AutoRecognitionSettings>({ queryKey: ["/api/recognition/auto"] });
  useEffect(() => {
    if (settings?.profileLink) setMinFacePct(String(settings.profileLink.minFacePct));
  }, [settings?.profileLink?.minFacePct]);
  useEffect(() => {
    if (settings?.lookalike) setMinScore(String(settings.lookalike.minScore));
  }, [settings?.lookalike?.minScore]);
  useEffect(() => {
    if (settings?.autoAssign) {
      setAutoAssignScore(String(settings.autoAssign.minScore));
      setVerifyScore(String(settings.autoAssign.verifyMinScore));
    }
  }, [settings?.autoAssign?.minScore, settings?.autoAssign?.verifyMinScore]);
  useEffect(() => {
    if (settings?.honeypot) setHoneypotScore(String(settings.honeypot.minScore));
  }, [settings?.honeypot?.minScore]);
  useEffect(() => {
    const c = settings?.clustering;
    if (c) setClusterInputs(Object.fromEntries(CLUSTER_FIELDS.map(({ key }) => [key, c[key] == null ? "" : String(c[key])])));
  }, [settings?.clustering]);
  const { data: counts, isFetching: countsLoading } = useQuery<BackfillCounts>({
    queryKey: ["/api/recognition/auto/backfill-counts"],
    refetchInterval: 30000,
  });

  const saveMutation = useMutation({
    mutationFn: async (update: Partial<AutoRecognitionSettings>) => {
      const res = await apiRequest("POST", "/api/recognition/auto", update);
      return res.json() as Promise<AutoRecognitionSettings>;
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["/api/recognition/auto"], data);
      // Look-alike threshold and profile-link settings change what the review queue suggests.
      queryClient.invalidateQueries({ queryKey: ["/api/face-review"] });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to update setting", description: error.message, variant: "destructive" });
    },
  });

  const autoAssignMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/face-review/auto-assign");
      return res.json() as Promise<{ scanned: number; assigned: number; verify: number; honeypot: number }>;
    },
    onSuccess: ({ scanned, assigned, verify, honeypot }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/face-review"] });
      queryClient.invalidateQueries({ queryKey: ["/api/face-review/counts"] });
      toast({ title: `${assigned ? `Auto-assigned ${assigned} of ${scanned} faces` : `No confident matches among ${scanned} faces`}${verify ? `, ${verify} to verify` : ""}${honeypot ? `, ${honeypot} to the honey pot` : ""}` });
    },
    onError: (error: Error) => {
      toast({ title: "Auto-assign failed", description: error.message, variant: "destructive" });
    },
  });

  const clusterMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/face-review/cluster");
      return res.json() as Promise<ClusteringSummary>;
    },
    onSuccess: (s) => {
      const list = (r: Record<string, number>) => Object.entries(r).map(([k, n]) => `${k.replace(/_/g, " ")} ${n.toLocaleString()}`).join(", ");
      toast({
        title: `${s.clusters.toLocaleString()} clusters from ${s.eligible.toLocaleString()} faces`,
        description: `${s.clustered.toLocaleString()} clustered; top 50 cover ${Math.round(s.top50Coverage * 100)}%. Noise: ${list(s.noise) || "none"}. Sizes: ${list(s.sizes)}. ${(s.tookMs / 1000).toFixed(0)}s.`,
      });
    },
    onError: (error: Error) => {
      toast({ title: "Clustering failed", description: error.message, variant: "destructive" });
    },
  });

  const associateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/recognition/auto/associate-profile-faces");
      return res.json() as Promise<{ examined: number; linked: number; skipped: Record<string, number> }>;
    },
    onSuccess: ({ examined, linked, skipped }) => {
      const skippedText = Object.entries(skipped).map(([reason, n]) => `${n} ${reason.replace(/_/g, " ")}`).join(", ");
      toast({
        title: examined ? `Linked ${linked} of ${examined} account${examined === 1 ? "" : "s"}` : "Nothing to associate",
        description: skippedText ? `Skipped: ${skippedText}.` : examined ? undefined : "Every recognised profile picture is already linked, or has not been recognised yet.",
      });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to associate", description: error.message, variant: "destructive" });
    },
  });

  const backfillMutation = useMutation({
    mutationFn: async ({ kind, job }: { kind: AutoRecognitionKind; job: AutoRecognitionJob }) => {
      const res = await apiRequest("POST", "/api/recognition/auto/backfill", { kind, job });
      return res.json() as Promise<{ queued: number }>;
    },
    onSuccess: ({ queued }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/recognition/auto/backfill-counts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/image-tasks"] });
      toast({ title: queued ? `Queued ${queued.toLocaleString()} task${queued === 1 ? "" : "s"}` : "Nothing to queue", description: queued ? "Progress shows on the Image Tasks page." : undefined });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to queue backfill", description: error.message, variant: "destructive" });
    },
  });

  return (
    <Card data-testid="card-auto-recognition">
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2">
          <Sparkles className="h-4 w-4" />
          Automatic Recognition
        </CardTitle>
        <CardDescription>
          Automatically queue recognition for new arrivals. Track queue on <Link href="~/settings/image-tasks" className="underline">Image Tasks</Link>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {AUTO_RECOGNITION_SECTIONS.map((section) => (
          <div key={section.kind} className="space-y-3" data-testid={`auto-recognition-${section.kind}`}>
            <h3 className="text-sm font-semibold">{section.title}</h3>
            {section.jobs.map(({ job, label, hint }) => {
              const count = counts?.[section.kind]?.[job];
              const id = `auto-recog-${section.kind}-${job}`;
              return (
                <div key={job} className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5">
                    <Label htmlFor={id} className="text-sm font-medium">{label}</Label>
                    <p className="text-xs text-muted-foreground">{hint}</p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={countsLoading && count === undefined || !count || backfillMutation.isPending}
                      onClick={() => setPendingBackfill({ kind: section.kind, job, count: count ?? 0 })}
                      data-testid={`button-backfill-${section.kind}-${job}`}
                    >
                      Run on existing{count !== undefined ? ` (${count.toLocaleString()})` : ""}
                    </Button>
                    <Switch
                      id={id}
                      checked={!!settings?.[section.kind]?.[job]}
                      onCheckedChange={(checked) => saveMutation.mutate({ [section.kind]: { [job]: checked } })}
                      disabled={!settings || saveMutation.isPending}
                      data-testid={`switch-${id}`}
                    />
                  </div>
                </div>
              );
            })}
            {section.kind === "profile" && (
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <p className="text-sm font-medium">Accounts and faces</p>
                  <p className="text-xs text-muted-foreground">
                    Link single-face profile pictures to their account.
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={associateMutation.isPending}
                  onClick={() => associateMutation.mutate()}
                  data-testid="button-associate-profile-faces"
                >
                  {associateMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Associate"}
                </Button>
              </div>
            )}
            {section.kind === "profile" && (
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor="profile-link-min-face-pct" className="text-sm font-medium">Min face size to link the account</Label>
                  <p className="text-xs text-muted-foreground">
                    Minimum face size (% of shorter side) to link to account holder.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Input
                    id="profile-link-min-face-pct"
                    type="number"
                    min={1}
                    max={100}
                    className="w-20"
                    value={minFacePct}
                    onChange={(e) => setMinFacePct(e.target.value)}
                    onBlur={() => {
                      const pct = Number(minFacePct);
                      if (pct > 0 && pct <= 100 && pct !== settings?.profileLink?.minFacePct) saveMutation.mutate({ profileLink: { minFacePct: pct } });
                    }}
                    disabled={!settings || saveMutation.isPending}
                    data-testid="input-profile-link-min-face-pct"
                  />
                  <span className="text-sm text-muted-foreground">%</span>
                </div>
              </div>
            )}
            {section.kind === "profile" && (
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor="lookalike-min-score" className="text-sm font-medium">Min look-alike score</Label>
                  <p className="text-xs text-muted-foreground">
                    Minimum similarity (0–1) to suggest matches on Face Review.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Input
                    id="lookalike-min-score"
                    type="number"
                    min={0.01}
                    max={1}
                    step={0.01}
                    className="w-20"
                    value={minScore}
                    onChange={(e) => setMinScore(e.target.value)}
                    onBlur={() => {
                      const score = Number(minScore);
                      if (score > 0 && score <= 1 && score !== settings?.lookalike?.minScore) saveMutation.mutate({ lookalike: { minScore: score } });
                    }}
                    disabled={!settings || saveMutation.isPending}
                    data-testid="input-lookalike-min-score"
                  />
                </div>
              </div>
            )}
            {section.kind === "profile" && (
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor="auto-assign-min-score" className="text-sm font-medium">Auto-assign / verify scores</Label>
                  <p className="text-xs text-muted-foreground">
                    Minimum similarity (0–1) to auto-assign a face. Faces from the verify score up (and near ties) go to Face review's Verify tab instead.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Input
                    id="verify-min-score"
                    type="number"
                    min={0.01}
                    max={1}
                    step={0.01}
                    className="w-20"
                    title="Verify score"
                    value={verifyScore}
                    onChange={(e) => setVerifyScore(e.target.value)}
                    onBlur={() => {
                      const score = Number(verifyScore);
                      if (score > 0 && score <= 1 && score !== settings?.autoAssign?.verifyMinScore) saveMutation.mutate({ autoAssign: { ...settings!.autoAssign!, verifyMinScore: score } });
                    }}
                    disabled={!settings || saveMutation.isPending}
                    data-testid="input-verify-min-score"
                  />
                  <Input
                    id="auto-assign-min-score"
                    type="number"
                    min={0.01}
                    max={1}
                    step={0.01}
                    className="w-20"
                    title="Auto-assign score"
                    value={autoAssignScore}
                    onChange={(e) => setAutoAssignScore(e.target.value)}
                    onBlur={() => {
                      const score = Number(autoAssignScore);
                      if (score > 0 && score <= 1 && score !== settings?.autoAssign?.minScore) saveMutation.mutate({ autoAssign: { ...settings!.autoAssign!, minScore: score } });
                    }}
                    disabled={!settings || saveMutation.isPending}
                    data-testid="input-auto-assign-min-score"
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={autoAssignMutation.isPending}
                    onClick={() => autoAssignMutation.mutate()}
                    data-testid="button-auto-assign-now"
                  >
                    {autoAssignMutation.isPending ? "Matching…" : "Run now"}
                  </Button>
                </div>
              </div>
            )}
            {section.kind === "profile" && (
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor="honeypot-auto" className="text-sm font-medium">Honey pot routing</Label>
                  <p className="text-xs text-muted-foreground">
                    When auto-assign runs, faces that look more like a face you put in the honey pot than like anyone named go to the honey pot too. Score: minimum similarity (0–1) to a honey pot face.
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <Input
                    id="honeypot-min-score"
                    type="number"
                    min={0.01}
                    max={1}
                    step={0.01}
                    className="w-20"
                    title="Honey pot score"
                    value={honeypotScore}
                    onChange={(e) => setHoneypotScore(e.target.value)}
                    onBlur={() => {
                      const score = Number(honeypotScore);
                      if (score > 0 && score <= 1 && score !== settings?.honeypot?.minScore) saveMutation.mutate({ honeypot: { ...settings!.honeypot!, minScore: score } });
                    }}
                    disabled={!settings || saveMutation.isPending}
                    data-testid="input-honeypot-min-score"
                  />
                  <Switch
                    id="honeypot-auto"
                    checked={!!settings?.honeypot?.auto}
                    onCheckedChange={(auto) => saveMutation.mutate({ honeypot: { ...settings!.honeypot!, auto } })}
                    disabled={!settings || saveMutation.isPending}
                    data-testid="switch-honeypot-auto"
                  />
                </div>
              </div>
            )}
            {section.kind === "profile" && (
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div className="space-y-0.5">
                  <Label className="text-sm font-medium">Face clustering</Label>
                  <p className="text-xs text-muted-foreground">
                    Daily, groups unnamed faces likely to be the same person for Face review's Clusters tab. Faces under the minimum confidence or sharpness are set aside as noise.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {CLUSTER_FIELDS.map(({ key, label, min, max, step, placeholder }) => (
                    <Input
                      key={key}
                      type="number"
                      aria-label={label}
                      title={label}
                      min={min}
                      max={max}
                      step={step}
                      placeholder={placeholder}
                      className="w-20"
                      value={clusterInputs[key] ?? ""}
                      onChange={(e) => setClusterInputs((c) => ({ ...c, [key]: e.target.value }))}
                      onBlur={() => {
                        const raw = clusterInputs[key] ?? "";
                        const value = raw === "" ? null : Number(raw);
                        if (value !== (settings?.clustering?.[key] ?? null)) saveMutation.mutate({ clustering: { [key]: value } });
                      }}
                      disabled={!settings || saveMutation.isPending}
                      data-testid={`input-cluster-${key}`}
                    />
                  ))}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={clusterMutation.isPending}
                    onClick={() => clusterMutation.mutate()}
                    data-testid="button-cluster-now"
                  >
                    {clusterMutation.isPending ? "Clustering…" : "Run now"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        ))}
      </CardContent>

      <AlertDialog open={!!pendingBackfill} onOpenChange={(open) => !open && setPendingBackfill(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Queue {pendingBackfill ? JOB_NOUN[pendingBackfill.job] : ""} on existing content?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingBackfill && (
                <>
                  This queues {pendingBackfill.count.toLocaleString()} {AUTO_RECOGNITION_SECTIONS.find((s) => s.kind === pendingBackfill.kind)?.noun}{" "}
                  {pendingBackfill.job === "transcribe" ? "video" : "image"}{pendingBackfill.count === 1 ? "" : "s"} that
                  {pendingBackfill.count === 1 ? " has" : " have"} never been processed. PRM-Compute works through them one at a time.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingBackfill) backfillMutation.mutate({ kind: pendingBackfill.kind, job: pendingBackfill.job });
                setPendingBackfill(null);
              }}
              data-testid="button-confirm-backfill"
            >
              Queue
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
