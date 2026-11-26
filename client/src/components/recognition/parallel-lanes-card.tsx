import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2, Layers } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

type Lanes = { face: number; ocr: number; stt: number; total: number; busyWait: number };
type LaneLoad = { limit: number; running: number; waiting: number };
type LanesStatus = {
  lanes: Lanes;
  max: Lanes;
  status: {
    lanes: { face: LaneLoad; ocr: LaneLoad; whisper: LaneLoad; total: LaneLoad };
    cpu_count: number;
    devices: { face: string; ocr: string; whisper: string };
  } | null;
  computeError?: string;
};

const LANE_PRESETS: { id: string; label: string; lanes: Omit<Lanes, "busyWait">; hint: string }[] = [
  { id: "serial", label: "Serial", lanes: { face: 1, ocr: 1, stt: 1, total: 1 }, hint: "One job at a time. Low-memory box or debugging." },
  { id: "balanced", label: "Balanced", lanes: { face: 1, ocr: 1, stt: 1, total: 3 }, hint: "One face, one OCR and one transcription side by side." },
  { id: "fast", label: "Fast", lanes: { face: 2, ocr: 2, stt: 1, total: 4 }, hint: "4+ CPU cores, or a GPU with 8 GB or more." },
  { id: "max", label: "Max", lanes: { face: 4, ocr: 4, stt: 2, total: 8 }, hint: "A GPU with 16 GB or more, or many CPU cores." },
];
const LANE_FIELDS: { key: keyof Lanes; label: string }[] = [
  { key: "face", label: "Face" },
  { key: "ocr", label: "OCR" },
  { key: "stt", label: "Speech-to-text" },
  { key: "total", label: "Total cap" },
  { key: "busyWait", label: "Busy wait (s)" },
];

function presetOf(l: Lanes) {
  return LANE_PRESETS.find((p) => Object.entries(p.lanes).every(([k, v]) => l[k as keyof Lanes] === v))?.id ?? "custom";
}

// Parallel processing: how many face / OCR / transcription jobs PRM-Compute
// runs at once. Saved in PRM (app_settings); PRM-Compute and the task worker
// both pick it up on save.
export function ParallelLanesCard() {
  const { toast } = useToast();
  const [draft, setDraft] = useState<Lanes | null>(null);
  const [custom, setCustom] = useState(false);

  const { data } = useQuery<LanesStatus>({
    queryKey: ["/api/prm-face/lanes"],
    refetchInterval: 5000,
  });

  const values = draft ?? data?.lanes;
  const valid = !!values && !!data && LANE_FIELDS.every(({ key }) => Number.isInteger(values[key]) && values[key] >= 1 && values[key] <= data.max[key]);
  const dirty = !!draft && !!data && LANE_FIELDS.some(({ key }) => draft[key] !== data.lanes[key]);
  const preset = custom || !values ? "custom" : presetOf(values);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/prm-face/lanes", values);
      return res.json() as Promise<LanesStatus>;
    },
    onSuccess: (result) => {
      queryClient.setQueryData(["/api/prm-face/lanes"], result);
      setDraft(null);
      toast({
        title: "Parallel processing saved",
        description: result.computeError ? `PRM-Compute will pick it up on its next start: ${result.computeError}` : undefined,
      });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to save parallel processing", description: error.message, variant: "destructive" });
    },
  });

  const choosePreset = (id: string) => {
    const p = LANE_PRESETS.find((x) => x.id === id);
    setCustom(!p);
    if (p && values) setDraft({ ...values, ...p.lanes });
  };

  const live = data?.status;
  const load = (name: string, l: LaneLoad) => `${name} ${l.running}/${l.limit}`;
  const waiting = live ? live.lanes.face.waiting + live.lanes.ocr.waiting + live.lanes.whisper.waiting : 0;
  const onGpu = live ? Object.values(live.devices).some((d) => d === "cuda") : false;

  return (
    <Card data-testid="card-parallel-lanes">
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2">
          <Layers className="h-4 w-4" />
          Parallel Processing
        </CardTitle>
        <CardDescription>
          Configure concurrent recognition job limits for face, OCR, and speech recognition.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Preset">
          {[...LANE_PRESETS, { id: "custom", label: "Custom" }].map((p) => (
            <Button
              key={p.id}
              size="sm"
              variant={preset === p.id ? "default" : "outline"}
              role="radio"
              aria-checked={preset === p.id}
              onClick={() => choosePreset(p.id)}
              disabled={!values}
              data-testid={`button-lanes-preset-${p.id}`}
            >
              {p.label}
            </Button>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">
          {LANE_PRESETS.find((p) => p.id === preset)?.hint ?? "Set each lane yourself (1–16)."}
        </p>

        {preset === "custom" && values && data && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {LANE_FIELDS.map(({ key, label }) => (
              <div key={key} className="space-y-1">
                <Label htmlFor={`lanes-${key}`} className="text-xs">{label}</Label>
                <Input
                  id={`lanes-${key}`}
                  type="number"
                  min={1}
                  max={data.max[key]}
                  value={values[key] || ""}
                  onChange={(e) => setDraft({ ...values, [key]: Number(e.target.value) })}
                  data-testid={`input-lanes-${key}`}
                />
              </div>
            ))}
          </div>
        )}
        {!valid && values && data && (
          <p className="text-xs text-destructive">
            Lanes must be whole numbers from 1 to 16; busy wait from 1 to {data.max.busyWait} seconds.
          </p>
        )}

        <div className="flex items-center justify-between gap-4">
          <p className="text-xs text-muted-foreground" data-testid="text-lanes-status">
            {live
              ? `Now: ${load("face", live.lanes.face)} · ${load("ocr", live.lanes.ocr)} · ${load("stt", live.lanes.whisper)}` +
                (waiting ? ` · ${waiting} waiting` : "") +
                ` — ${onGpu ? "GPU" : `CPU, ${live.cpu_count} cores`}`
              : data?.computeError ?? "Loading…"}
          </p>
          <Button
            onClick={() => saveMutation.mutate()}
            disabled={saveMutation.isPending || !valid || !dirty}
            data-testid="button-save-lanes"
          >
            {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
