import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";

export default function ProfileImagesZipDemoPage() {
  const { data } = useQuery<{ count: number; max: number }>({ queryKey: ["/api/demos/profile-images-zip/count"] });
  const { toast } = useToast();
  const [count, setCount] = useState(50);
  const [busy, setBusy] = useState(false);

  const limit = data ? Math.min(data.count, data.max) : 0;
  const valid = Number.isInteger(count) && count >= 1 && count <= limit;

  const download = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/demos/profile-images-zip?count=${count}`, { credentials: "include" });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? res.statusText);
      const added = Number(res.headers.get("X-Images-Added") ?? 0);
      const failed = Number(res.headers.get("X-Images-Failed") ?? 0);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `profile-images-${added}.zip`;
      a.click();
      URL.revokeObjectURL(url);
      toast({
        title: `Downloaded ${added} image${added === 1 ? "" : "s"}`,
        description: failed ? `${failed} could not be read and were skipped.` : undefined,
      });
    } catch (e) {
      toast({ title: "Download failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto">
      <div className="container mx-auto p-3 md:p-6 max-w-3xl">
        <div className="mb-6">
          <h1 className="text-3xl font-bold mb-2">Profile Images Zip</h1>
          <p className="text-muted-foreground text-lg">
            Download a random set of public accounts' profile images as one zip file.
          </p>
        </div>

        <p className="text-sm text-muted-foreground mb-4">
          {data
            ? `${data.count.toLocaleString()} public account${data.count === 1 ? "" : "s"} with a profile image (up to ${data.max} per zip).`
            : "Counting public accounts…"}
        </p>

        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="image-count">Number of images</Label>
            <Input
              id="image-count"
              type="number"
              min={1}
              max={limit || undefined}
              value={Number.isNaN(count) ? "" : count}
              onChange={(e) => setCount(e.target.valueAsNumber)}
              className="w-32"
              data-testid="input-image-count"
            />
          </div>
          <Button onClick={download} disabled={!valid || busy} data-testid="button-download-zip">
            {busy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
            {busy ? "Building zip…" : "Download zip"}
          </Button>
        </div>
        {data && !valid && !busy && (
          <p className="mt-2 text-sm text-destructive">Choose a number from 1 to {limit}.</p>
        )}
      </div>
    </div>
  );
}
