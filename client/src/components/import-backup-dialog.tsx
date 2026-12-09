import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Upload, FileArchive, X, Phone } from "lucide-react";
import { SiInstagram } from "react-icons/si";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";

/** Which backup is being imported, and who owns every conversation in it */
export type ImportBackupSource =
  | { kind: "instagram"; rootSocialAccountId: string; rootUsername: string }
  | { kind: "sms"; rootPersonId: string; personName: string };

export interface ImportFilters {
  skipAutomated: boolean;
  skipNoise: boolean;
}

interface ImportBackupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: ImportBackupSource;
  /** When the caller renders the filter switches itself, pass them here and the dialog won't show its own. */
  filters?: ImportFilters;
  /** Same for the SMS date range */
  dateRange?: ImportDateRange;
}

/** Optional SMS date range — off by default; an empty bound is open-ended */
export interface ImportDateRange {
  enabled: boolean;
  /** yyyy-mm-dd from the date input, or "" */
  from: string;
  to: string;
}

export const NO_DATE_RANGE: ImportDateRange = { enabled: false, from: "", to: "" };

export const isDateRangeInvalid = (r: ImportDateRange) => r.enabled && !!r.from && !!r.to && r.from > r.to;

/** ISO bounds for the import API: start of the From day through the end of the To day, local time */
export function dateRangeBounds(r: ImportDateRange): { dateFrom?: string; dateTo?: string } {
  if (!r.enabled) return {};
  return {
    ...(r.from && { dateFrom: new Date(`${r.from}T00:00:00`).toISOString() }),
    ...(r.to && { dateTo: new Date(`${r.to}T23:59:59.999`).toISOString() }),
  };
}

/** The "Limit to date range" switch and its From/To inputs, shared by the dialog and the settings page */
export function ImportDateRangeFields({ value, onChange }: { value: ImportDateRange; onChange: (next: ImportDateRange) => void }) {
  const invalid = isDateRangeInvalid(value);
  return (
    <div className="rounded-md border p-3 grid gap-3">
      <div className="flex items-center justify-between">
        <div>
          <Label htmlFor="backup-limit-dates" className="font-medium">
            Limit to date range
          </Label>
          <p className="text-xs text-muted-foreground">Skip messages outside these dates</p>
        </div>
        <Switch id="backup-limit-dates" checked={value.enabled} onCheckedChange={(enabled) => onChange({ ...value, enabled })} />
      </div>
      {value.enabled && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1">
              <Label htmlFor="backup-date-from" className="text-xs">From</Label>
              <Input id="backup-date-from" type="date" value={value.from} max={value.to || undefined} onChange={(e) => onChange({ ...value, from: e.target.value })} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="backup-date-to" className="text-xs">To</Label>
              <Input id="backup-date-to" type="date" value={value.to} min={value.from || undefined} onChange={(e) => onChange({ ...value, to: e.target.value })} />
            </div>
          </div>
          <p className={invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {invalid ? "From must be on or before To." : "Leave either date empty for no limit on that end."}
          </p>
        </>
      )}
    </div>
  );
}

/** The two "skip" switches, shared by the dialog and the settings page */
export function ImportFilterSwitches({ value, onChange }: { value: ImportFilters; onChange: (next: ImportFilters) => void }) {
  return (
    <>
      <div className="flex items-center justify-between rounded-md border p-3">
        <div>
          <Label htmlFor="backup-skip-automated" className="font-medium">
            Skip automated messages
          </Label>
          <p className="text-xs text-muted-foreground">
            Verification codes, shipping updates, receipts, and promos
          </p>
        </div>
        <Switch
          id="backup-skip-automated"
          checked={value.skipAutomated}
          onCheckedChange={(skipAutomated) => onChange({ ...value, skipAutomated })}
        />
      </div>

      <div className="flex items-center justify-between rounded-md border p-3">
        <div>
          <Label htmlFor="backup-skip-noise" className="font-medium">
            Skip system messages
          </Label>
          <p className="text-xs text-muted-foreground">
            Omit "Liked a message" and similar echoes
          </p>
        </div>
        <Switch
          id="backup-skip-noise"
          checked={value.skipNoise}
          onCheckedChange={(skipNoise) => onChange({ ...value, skipNoise })}
        />
      </div>
    </>
  );
}

export function ImportBackupDialog({ open, onOpenChange, source, filters: externalFilters, dateRange: externalDateRange }: ImportBackupDialogProps) {
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const isInstagram = source.kind === "instagram";

  const [file, setFile] = useState<File | null>(null);
  const [ownFilters, setOwnFilters] = useState<ImportFilters>({ skipAutomated: true, skipNoise: true });
  const { skipAutomated, skipNoise } = externalFilters ?? ownFilters;
  const [importMedia, setImportMedia] = useState(true);
  const [ownDateRange, setOwnDateRange] = useState<ImportDateRange>(NO_DATE_RANGE);
  const dateRange = externalDateRange ?? ownDateRange;
  const dateRangeInvalid = !isInstagram && isDateRangeInvalid(dateRange);

  // Warn if the uploaded zip's username doesn't match this account
  const zipMatch = file && isInstagram ? /^instagram-(.+)-\d{4}-\d{2}-\d{2}-[^-]+\.zip$/i.exec(file.name) : null;
  const zipUsername = zipMatch?.[1] ?? null;
  const usernameMismatch =
    isInstagram && zipUsername != null && zipUsername.toLowerCase() !== source.rootUsername.toLowerCase();

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("No file selected");
      const formData = new FormData();
      formData.append("skipNoise", String(skipNoise));
      formData.append("skipAutomated", String(skipAutomated));
      formData.append("importMedia", String(importMedia));
      if (source.kind === "instagram") {
        formData.append("zip", file);
        formData.append("rootSocialAccountId", source.rootSocialAccountId);
      } else {
        formData.append("xml", file);
        formData.append("rootPersonId", source.rootPersonId);
        for (const [key, value] of Object.entries(dateRangeBounds(dateRange))) formData.append(key, value);
      }

      const res = await fetch(isInstagram ? "/api/tasks/import-instagram-backup" : "/api/tasks/import-sms", {
        method: "POST",
        body: formData,
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to start import");
      }
      return await res.json();
    },
    onSuccess: (task) => {
      queryClient.invalidateQueries({ queryKey: ["/api/conversations/paginated"] });
      toast({
        title: "Backup import started",
        description: "All threads are importing in the background.",
      });
      onOpenChange(false);
      setFile(null);
      navigate(`~/settings/task/${task.id}`);
    },
    onError: (error: any) => {
      toast({
        title: "Import failed to start",
        description: error.message || "Something went wrong.",
        variant: "destructive",
      });
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isInstagram ? <SiInstagram className="h-5 w-5" /> : <Phone className="h-5 w-5" />}
            {isInstagram ? "Import Instagram Backup" : "Import SMS Backup"}
          </DialogTitle>
          <DialogDescription>
            {source.kind === "instagram" ? (
              <>
                Upload the full Meta data export zip for{" "}
                <span className="font-medium text-foreground">@{source.rootUsername}</span> (named{" "}
                <code className="text-xs">instagram-{source.rootUsername}-YYYY-MM-DD-…</code>). Every DM
                thread in the export is imported, with this account as the owner of each conversation.
              </>
            ) : (
              <>
                Upload an <span className="font-medium text-foreground">SMS Backup &amp; Restore</span> XML
                export from <span className="font-medium text-foreground">{source.personName}</span>'s phone.
                Every text thread is imported; numbers that match a person's phone are linked to them.
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 py-2">
          {/* File picker */}
          <div className="grid gap-2">
            <Label htmlFor="backup-file-input">{isInstagram ? "Export zip" : "Backup XML"}</Label>
            {file ? (
              <div className="flex items-center gap-2 rounded-md border p-3 bg-muted/30">
                <FileArchive className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="text-sm truncate flex-1">{file.name}</span>
                <span className="text-xs text-muted-foreground shrink-0">
                  {(file.size / (1024 * 1024)).toFixed(1)} MB
                </span>
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  className="text-muted-foreground hover:text-destructive transition-colors"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <label
                htmlFor="backup-file-input"
                className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed p-6 cursor-pointer hover:bg-muted/30 transition-colors text-muted-foreground"
              >
                <Upload className="h-6 w-6" />
                <span className="text-sm">
                  {isInstagram ? "Click to choose the export .zip" : "Click to choose the backup .xml"}
                </span>
              </label>
            )}
            <input
              id="backup-file-input"
              type="file"
              accept={isInstagram ? ".zip,application/zip,application/x-zip-compressed" : ".xml,text/xml,application/xml"}
              className="hidden"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
            />
            {usernameMismatch && source.kind === "instagram" && (
              <p className="text-xs text-amber-600 dark:text-amber-500">
                This zip looks like it belongs to <strong>@{zipUsername}</strong>, not @
                {source.rootUsername}. It will still import as @{source.rootUsername}'s conversations —
                make sure that's what you want.
              </p>
            )}
          </div>

          {/* Options */}
          {!externalFilters && <ImportFilterSwitches value={ownFilters} onChange={setOwnFilters} />}

          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <Label htmlFor="backup-import-media" className="font-medium">
                Import media
              </Label>
              <p className="text-xs text-muted-foreground">
                {isInstagram ? "Photos, videos, and voice messages" : "Photos, videos, audio, and files (PDFs, contacts…)"}
              </p>
            </div>
            <Switch id="backup-import-media" checked={importMedia} onCheckedChange={setImportMedia} />
          </div>

          {!isInstagram && !externalDateRange && <ImportDateRangeFields value={ownDateRange} onChange={setOwnDateRange} />}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => importMutation.mutate()}
            disabled={!file || dateRangeInvalid || importMutation.isPending}
          >
            {importMutation.isPending ? "Uploading..." : "Start Import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
