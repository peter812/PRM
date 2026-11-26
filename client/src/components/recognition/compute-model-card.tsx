import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CheckCircle2, Loader2, Download } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

export type ComputeModel = {
  id: string;
  label: string;
  description: string;
  downloaded: boolean;
  downloading: boolean;
  error: string | null;
  active: boolean;
  device: "cuda" | "cpu";
};

// Model picker for one PRM-Compute engine (OCR, Whisper). Both expose the same
// /models, /models/:id/download and /config endpoints, proxied by PRM.
export function ComputeModelCard({
  engine,
  title,
  heading = title,
  icon,
  blurb,
}: {
  engine: "ocr" | "whisper";
  title: string;
  heading?: string;
  icon: React.ReactNode;
  blurb: string;
  requestNoun?: string;
}) {
  const { toast } = useToast();
  const modelsKey = `/api/prm-face/${engine}/models`;
  const [model, setModel] = useState<string>("");

  const { data: models } = useQuery<{ models: ComputeModel[] }>({
    queryKey: [modelsKey],
    // Poll while a download is in flight so the buttons flip to "Downloaded".
    refetchInterval: (query) => (query.state.data?.models.some((m) => m.downloading) ? 2000 : false),
  });

  useEffect(() => {
    const active = models?.models.find((m) => m.active);
    if (active) setModel(active.id);
  }, [models]);

  const downloadMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("POST", `${modelsKey}/${id}/download`, {});
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [modelsKey] });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to start download", description: error.message, variant: "destructive" });
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/prm-face/${engine}/config`, { model });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [modelsKey] });
      toast({ title: `${title} model updated` });
    },
    onError: (error: Error) => {
      toast({ title: `Failed to update ${title} model`, description: error.message, variant: "destructive" });
    },
  });

  return (
    <Card data-testid={`card-${engine}`}>
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2">
          {icon}
          {heading}
        </CardTitle>
        <CardDescription>
          {blurb}
          {models && (
            <> (Device: <span className="font-medium text-foreground" data-testid={`text-${engine}-device`}>{models.models[0]?.device === "cuda" ? "GPU" : "CPU"}</span>)</>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor={`${engine}-model`}>Active {title} Model</Label>
          <div className="flex gap-2">
            <Select value={model} onValueChange={setModel}>
              <SelectTrigger id={`${engine}-model`} className="flex-1" data-testid={`select-${engine}-model`}>
                <SelectValue placeholder="Select a model" />
              </SelectTrigger>
              <SelectContent>
                {models?.models.map((m) => (
                  <SelectItem key={m.id} value={m.id} data-testid={`option-${engine}-model-${m.id}`}>
                    {m.label}{m.downloaded ? "" : " (not downloaded)"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              onClick={() => saveMutation.mutate()}
              disabled={saveMutation.isPending || !model || models?.models.find((m) => m.active)?.id === model}
              data-testid={`button-save-${engine}-model`}
            >
              {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
            </Button>
          </div>
        </div>

        <div className="space-y-2">
          {models?.models.map((m) => (
            <div
              key={m.id}
              className="flex items-center justify-between gap-4 rounded-md border p-3"
              data-testid={`row-${engine}-model-${m.id}`}
            >
              <div className="space-y-0.5 min-w-0">
                <p className="text-sm font-medium">{m.label}</p>
                <p className="text-xs text-muted-foreground">{m.description}</p>
                {m.error && <p className="text-xs text-destructive">Download failed: {m.error}</p>}
              </div>
              {m.downloaded ? (
                <span className="flex items-center gap-1 text-xs text-muted-foreground shrink-0">
                  <CheckCircle2 className="h-4 w-4 text-green-600 dark:text-green-500" />
                  Downloaded
                </span>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  onClick={() => downloadMutation.mutate(m.id)}
                  disabled={m.downloading || downloadMutation.isPending}
                  data-testid={`button-download-${engine}-model-${m.id}`}
                >
                  {m.downloading ? (
                    <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Downloading…</>
                  ) : (
                    <><Download className="h-4 w-4 mr-2" />Download</>
                  )}
                </Button>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
