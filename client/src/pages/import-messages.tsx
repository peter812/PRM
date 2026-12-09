import { formatPersonName, personSearchText } from "@shared/person-name";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Check, ChevronsUpDown, FolderInput, Phone, RefreshCw, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  ImportBackupDialog,
  ImportDateRangeFields,
  ImportFilterSwitches,
  NO_DATE_RANGE,
  dateRangeBounds,
  isDateRangeInvalid,
  type ImportDateRange,
  type ImportFilters,
} from "@/components/import-backup-dialog";
import { cn } from "@/lib/utils";

interface PersonOption {
  id: string;
  firstName: string;
  lastName: string;
  company?: string | null;
}

interface LocalImportFile {
  name: string;
  size: number;
  modifiedAt: string;
}

// Settings entry point for SMS/MMS/RCS backups. The upload itself is the same
// dialog the person profile uses; this page only picks whose phone it came from.
export default function ImportMessagesPage() {
  const { data: me } = useQuery<PersonOption>({ queryKey: ["/api/me"] });
  const { data: people = [] } = useQuery<PersonOption[]>({ queryKey: ["/api/people"] });

  const [pickedId, setPickedId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [filters, setFilters] = useState<ImportFilters>({ skipAutomated: true, skipNoise: true });
  const [dateRange, setDateRange] = useState<ImportDateRange>(NO_DATE_RANGE);
  const dateRangeInvalid = isDateRangeInvalid(dateRange);

  // Files dropped into the server's local-import/sms folder
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const localFilesQuery = useQuery<{ directory: string; files: LocalImportFile[] }>({ queryKey: ["/api/local-import/sms"] });
  const localFiles = localFilesQuery.data?.files ?? [];
  const [pickedFile, setPickedFile] = useState<string | null>(null);
  const [deleteOnComplete, setDeleteOnComplete] = useState(false);
  const [importMedia, setImportMedia] = useState(true);
  const selectedFile = localFiles.some((f) => f.name === pickedFile) ? pickedFile : null;

  const ownerId = pickedId ?? me?.id ?? null;
  const owner = people.find((p) => p.id === ownerId) ?? (me?.id === ownerId ? me : undefined);

  const localImport = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/tasks/import-sms-local", {
        fileName: selectedFile,
        rootPersonId: owner!.id,
        deleteOnComplete,
        importMedia,
        ...filters,
        ...dateRangeBounds(dateRange),
      });
      return await res.json();
    },
    onSuccess: (task) => {
      queryClient.invalidateQueries({ queryKey: ["/api/conversations/paginated"] });
      queryClient.invalidateQueries({ queryKey: ["/api/local-import/sms"] });
      toast({ title: "Local import started", description: `Importing ${selectedFile} in the background.` });
      navigate(`~/settings/task/${task.id}`);
    },
    onError: (error: any) => {
      toast({ title: "Import failed to start", description: error.message || "Something went wrong.", variant: "destructive" });
    },
  });

  return (
    <div className="container max-w-full md:max-w-2xl py-3 md:py-8 px-4 md:pl-12 mx-auto md:mx-0 space-y-6">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold" data-testid="text-import-messages-title">Import Messages</h1>
        <p className="text-muted-foreground">
          Import SMS, MMS, and RCS conversations from an Android phone backup.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Phone className="h-5 w-5" />
            SMS Backup &amp; Restore XML
          </CardTitle>
          <CardDescription>
            Export your messages with the <span className="font-medium text-foreground">SMS Backup &amp; Restore</span>{" "}
            app and upload the XML file. Every thread is imported as a conversation owned by the phone's owner;
            numbers that match a person's phone are linked to them, and the rest can be linked later. Re-importing
            the same backup skips messages that are already stored.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2">
            <Label>Whose phone is this backup from?</Label>
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" role="combobox" className="w-full justify-between" data-testid="button-pick-owner">
                  <span>{owner ? formatPersonName(owner) : "Select a person..."}</span>
                  <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                <Command>
                  <CommandInput placeholder="Search people..." />
                  <CommandList>
                    <CommandEmpty>No person found.</CommandEmpty>
                    <CommandGroup>
                      {people.map((person) => (
                        <CommandItem
                          key={person.id}
                          value={`${personSearchText(person)} ${person.company || ""}`}
                          onSelect={() => {
                            setPickedId(person.id);
                            setPickerOpen(false);
                          }}
                        >
                          <Check className={cn("mr-2 h-4 w-4", person.id === ownerId ? "opacity-100" : "opacity-0")} />
                          <div className="flex flex-col">
                            <span className="font-medium">
                              {formatPersonName(person)}
                              {person.id === me?.id && <span className="ml-1 text-xs text-muted-foreground">(me)</span>}
                            </span>
                            {person.company && <span className="text-xs text-muted-foreground">{person.company}</span>}
                          </div>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>

          <ImportFilterSwitches value={filters} onChange={setFilters} />
          <ImportDateRangeFields value={dateRange} onChange={setDateRange} />

          <Button onClick={() => setDialogOpen(true)} disabled={!owner || dateRangeInvalid} data-testid="button-choose-backup">
            <Upload className="h-4 w-4 mr-2" />
            Choose Backup XML
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FolderInput className="h-5 w-5" />
            Local Import
          </CardTitle>
          <CardDescription>
            Import an XML already on the server, from the{" "}
            <code className="text-xs">{localFilesQuery.data?.directory ?? "local-import/sms"}</code> folder, without
            uploading it. Uses the phone owner and options above.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2">
            <div className="flex items-center justify-between">
              <Label>Backup file</Label>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => localFilesQuery.refetch()}
                disabled={localFilesQuery.isFetching}
                data-testid="button-refresh-local-files"
              >
                <RefreshCw className={cn("h-4 w-4 mr-1", localFilesQuery.isFetching && "animate-spin")} />
                Refresh
              </Button>
            </div>
            {localFiles.length === 0 ? (
              <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground text-center">
                {localFilesQuery.isLoading ? "Loading..." : "No .xml files in the folder."}
              </p>
            ) : (
              <div className="rounded-md border divide-y" role="radiogroup">
                {localFiles.map((f) => (
                  <button
                    key={f.name}
                    type="button"
                    role="radio"
                    aria-checked={f.name === selectedFile}
                    onClick={() => setPickedFile(f.name)}
                    className={cn(
                      "flex w-full items-center gap-2 p-3 text-left hover:bg-muted/30 transition-colors",
                      f.name === selectedFile && "bg-muted/50"
                    )}
                    data-testid={`local-file-${f.name}`}
                  >
                    <Check className={cn("h-4 w-4 shrink-0", f.name === selectedFile ? "opacity-100" : "opacity-0")} />
                    <span className="text-sm truncate flex-1">{f.name}</span>
                    <span className="text-xs text-muted-foreground shrink-0">
                      {(f.size / (1024 * 1024)).toFixed(1)} MB · {new Date(f.modifiedAt).toLocaleDateString()}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <Label htmlFor="local-import-media" className="font-medium">
                Import media
              </Label>
              <p className="text-xs text-muted-foreground">Photos, videos, audio, and files (PDFs, contacts…)</p>
            </div>
            <Switch id="local-import-media" checked={importMedia} onCheckedChange={setImportMedia} />
          </div>

          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <Label htmlFor="local-delete-on-complete" className="font-medium">
                Delete file after import
              </Label>
              <p className="text-xs text-muted-foreground">Only once the import finishes successfully</p>
            </div>
            <Switch id="local-delete-on-complete" checked={deleteOnComplete} onCheckedChange={setDeleteOnComplete} />
          </div>

          <Button
            onClick={() => localImport.mutate()}
            disabled={!owner || !selectedFile || dateRangeInvalid || localImport.isPending}
            data-testid="button-start-local-import"
          >
            <FolderInput className="h-4 w-4 mr-2" />
            {localImport.isPending ? "Starting..." : "Start Local Import"}
          </Button>
        </CardContent>
      </Card>

      {owner && (
        <ImportBackupDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          source={{ kind: "sms", rootPersonId: owner.id, personName: formatPersonName(owner) }}
          filters={filters}
          dateRange={dateRange}
        />
      )}
    </div>
  );
}
