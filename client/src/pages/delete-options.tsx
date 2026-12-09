import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AlertCircle, Trash2, Users, Network, ScanFace, MessageSquare, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useLocation } from "wouter";
import { apiJson } from "@/lib/queryClient";
import { getApiErrorMessage } from "@/lib/api-error";

interface ConfirmParams {
  extraSwitch: boolean;
  channel: string;
}

interface MaintenanceActionDescriptor {
  id: string;
  title: string;
  description: string;
  buttonLabel: string;
  icon: LucideIcon;
  testId: string;
  errorTitle: string;
  errorFallback: string;
  execute: () => Promise<any>;
  formatSuccessToast: (data: any) => { title: string; description: string };
  invalidate: (qc: QueryClient) => void;
}

interface DestructiveActionDescriptor {
  id: string;
  rowTitle: string;
  rowDescription: string;
  triggerLabel: string;
  triggerIcon: LucideIcon;
  triggerTestId: string;
  dialogTitle: string;
  dialogIcon?: LucideIcon;
  dialogDescription: string;
  warnings: string[];
  confirmGate: "switch" | "slider";
  confirmSwitchId?: string;
  confirmSwitchTestId?: string;
  confirmButtonLabel: string;
  pendingButtonLabel: string;
  confirmButtonTestId: string;
  cancelButtonTestId?: string;
  extraSwitch?: {
    id: string;
    label: string;
    description: string;
    defaultValue: boolean;
    testId: string;
    boldLabel?: boolean;
    mutedBox?: boolean;
  };
  hasChannelSelect?: boolean;
  errorTitle: string;
  errorFallback: string;
  execute: (params: ConfirmParams) => Promise<any>;
  formatSuccessToast: (data: any) => { title: string; description: string };
  invalidate: (qc: QueryClient) => void;
  onAfterSuccess?: (navigate: (to: string) => void) => void;
}

const CHANNEL_OPTIONS = [
  { value: "all", label: "All message types" },
  { value: "instagram", label: "Instagram" },
  { value: "phone", label: "Phone (SMS)" },
  { value: "email", label: "Email" },
  { value: "discord", label: "Discord" },
  { value: "x", label: "X (Twitter)" },
  { value: "facebook", label: "Facebook" },
  { value: "generic", label: "Generic" },
];

const MAINTENANCE_ACTIONS: MaintenanceActionDescriptor[] = [
  {
    id: "remove-duplicate-social-accounts",
    title: "Remove Duplicate Social Accounts",
    description: "Merges duplicate accounts sharing the same platform and username.",
    buttonLabel: "Remove Duplicates",
    icon: Trash2,
    testId: "button-remove-duplicate-social-accounts",
    errorTitle: "Cleanup Failed",
    errorFallback: "Failed to remove duplicate social accounts",
    execute: () => apiJson("POST", "/api/social-accounts/remove-duplicates"),
    formatSuccessToast: (data) => ({
      title: "Duplicate accounts cleaned",
      description: `Successfully removed ${data.deleted} duplicate social accounts.`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/social-accounts"] });
    },
  },
  {
    id: "remove-duplicate-types",
    title: "Remove Duplicate Types",
    description: "Merges duplicate relationship and interaction types by name.",
    buttonLabel: "Remove Duplicates",
    icon: Trash2,
    testId: "button-remove-duplicate-types",
    errorTitle: "Cleanup Failed",
    errorFallback: "Failed to remove duplicate types",
    execute: () => apiJson("POST", "/api/maintenance/remove-duplicate-types"),
    formatSuccessToast: (data) => ({
      title: "Duplicate types cleaned",
      description: `Removed ${data.deletedRelationshipTypes} relationship type(s) and ${data.deletedInteractionTypes} interaction type(s).`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/relationship-types"] });
      qc.invalidateQueries({ queryKey: ["/api/interaction-types"] });
    },
  },
  {
    id: "correct-phone-schema",
    title: "Correct Phone Number Schema",
    description: "Normalizes phone numbers to standard format.",
    buttonLabel: "Correct Schema",
    icon: Users,
    testId: "button-correct-phone-number-schema",
    errorTitle: "Correction Failed",
    errorFallback: "Failed to correct phone number schema",
    execute: () => apiJson("POST", "/api/maintenance/correct-phone-schema"),
    formatSuccessToast: (data) => ({
      title: "Phone numbers corrected",
      description: `Successfully corrected ${data.corrected} phone number(s).`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/people"] });
      qc.invalidateQueries({ queryKey: ["/api/people/paginated"] });
      qc.invalidateQueries({ queryKey: ["/api/me"] });
    },
  },
];

const DESTRUCTIVE_ACTIONS: DestructiveActionDescriptor[] = [
  {
    id: "delete-social-accounts",
    rowTitle: "Remove All Social Accounts",
    rowDescription: "Deletes all social profiles, posts, and relations.",
    triggerLabel: "Remove Social Accounts...",
    triggerIcon: Trash2,
    triggerTestId: "button-delete-all-social-accounts-trigger",
    dialogTitle: "Confirm Social Accounts Deletion",
    dialogDescription: "This will permanently delete all social accounts from the database.",
    warnings: [
      "All social accounts will be permanently deleted",
      "Follower and following relationships will be lost",
      "Links to people will be removed",
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-delete-socials",
    confirmSwitchTestId: "switch-confirm-1",
    confirmButtonLabel: "Delete All Social Accounts",
    pendingButtonLabel: "Deleting...",
    confirmButtonTestId: "button-delete-all-social-accounts",
    extraSwitch: {
      id: "delete-social-media",
      label: "Delete associated media from storage",
      description:
        "Permanently deletes profile images (current & past), posts, carousels, videos, and stories from PRM-S3 storage and the photos database.",
      defaultValue: true,
      testId: "switch-delete-social-media",
      mutedBox: true,
    },
    errorTitle: "Delete Failed",
    errorFallback: "Failed to delete social accounts",
    execute: ({ extraSwitch: deleteMedia }) => {
      const qs = deleteMedia ? "?deleteMedia=true" : "";
      return apiJson("DELETE", `/api/social-accounts/delete-all${qs}`, { deleteMedia });
    },
    formatSuccessToast: (data) => {
      let description = `Successfully deleted ${data.deleted} social account(s).`;
      if (data.deletedPosts) {
        description += ` ${data.deletedPosts} post(s) removed.`;
      }
      if (data.deletedFiles) {
        description += ` ${data.deletedFiles} media file(s) and ${data.deletedPhotos ?? 0} photo record(s) deleted from storage.`;
      }
      return { title: "Social Accounts Deleted", description };
    },
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/social-accounts"] });
      qc.invalidateQueries({ queryKey: ["/api/photos"] });
    },
  },
  {
    id: "delete-family",
    rowTitle: "Remove All Family Relationships",
    rowDescription: "Deletes family lineage connections. People remain intact.",
    triggerLabel: "Remove Family...",
    triggerIcon: Network,
    triggerTestId: "button-delete-all-family-relationships-trigger",
    dialogTitle: "Confirm Family Relationships Deletion",
    dialogDescription: "This will permanently delete all family tree relationships from the database.",
    warnings: [
      "All family-type relationships (spouse, sibling, parent, etc.) will be permanently deleted",
      "Custom relationship categories (e.g. Friends) will be unaffected",
      "Family propagation structure will be cleared",
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-delete-family",
    confirmSwitchTestId: "switch-confirm-family-1",
    confirmButtonLabel: "Delete Family Relationships",
    pendingButtonLabel: "Deleting...",
    confirmButtonTestId: "button-delete-all-family-relationships",
    errorTitle: "Delete Failed",
    errorFallback: "Failed to delete family relationships",
    execute: () => apiJson("DELETE", "/api/relationships/family"),
    formatSuccessToast: (data) => ({
      title: "Family Relationships Deleted",
      description: `Successfully deleted ${data.deleted} family relationships.`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries();
    },
  },
  {
    id: "reset-database",
    rowTitle: "Reset Database",
    rowDescription: "Reinstalls a clean database. Optional mockup seed.",
    triggerLabel: "Reset Database...",
    triggerIcon: AlertCircle,
    triggerTestId: "button-reset-database-trigger",
    dialogTitle: "Confirm Database Reset",
    dialogDescription: "This will permanently delete all your data and recreate all tables.",
    warnings: [
      "All tables will be dropped and recreated fresh",
      "All contacts, groups, interactions, and images will be lost",
      'A new "Me" person record will be initialized',
    ],
    confirmGate: "slider",
    confirmButtonLabel: "Reset Database",
    pendingButtonLabel: "Resetting...",
    confirmButtonTestId: "button-confirm-reset",
    cancelButtonTestId: "button-cancel-reset",
    extraSwitch: {
      id: "include-examples",
      label: "Add Example Data",
      description: "Include 6 mock people and 2 groups",
      defaultValue: false,
      testId: "switch-include-examples",
      boldLabel: true,
    },
    errorTitle: "Reset Failed",
    errorFallback: "Failed to reset database",
    execute: ({ extraSwitch: includeExamples }) =>
      apiJson("POST", "/api/reset-database", { includeExamples }),
    formatSuccessToast: () => ({
      title: "Database Reset Complete",
      description: "Your database has been reset successfully. You can now create a new account.",
    }),
    invalidate: (qc) => {
      qc.invalidateQueries();
    },
    onAfterSuccess: (navigate) => {
      setTimeout(() => {
        navigate("/welcome");
      }, 500);
    },
  },
  {
    id: "reset-images",
    rowTitle: "Reset Images & Faces (PRM-Compute)",
    rowDescription: "Deletes face detection data. Avatars and photos are preserved.",
    triggerLabel: "Reset Images & Faces...",
    triggerIcon: ScanFace,
    triggerTestId: "button-reset-images-trigger",
    dialogTitle: "Confirm Images & Faces Reset",
    dialogIcon: ScanFace,
    dialogDescription:
      "This will permanently delete all recognition images and detected faces from PRM-Compute and PRM-S3 storage.",
    warnings: [
      "Every detected face and its cropped image are deleted from PRM-Compute and PRM-S3 storage",
      "All recognition-pipeline images (post, interaction, and note photos) are removed from S3 and the database",
      "Face links are stripped from all people and social account posts",
      "Profile pictures and social avatars are preserved",
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-reset-images",
    confirmSwitchTestId: "switch-confirm-reset-images",
    confirmButtonLabel: "Reset Images & Faces",
    pendingButtonLabel: "Resetting...",
    confirmButtonTestId: "button-reset-images",
    errorTitle: "Reset Failed",
    errorFallback: "Failed to reset images and faces",
    execute: () => apiJson("POST", "/api/prm-face/reset-images"),
    formatSuccessToast: (data) => {
      const local = data.local ?? {};
      let description = `Deleted ${local.photosDeleted ?? 0} images, ${local.facesDeleted ?? 0} faces, and cleared face links from ${local.peopleCleared ?? 0} people.`;
      if (data.faceService?.attempted && !data.faceService?.ok) {
        description += ` Note: PRM-Compute reset did not complete (${data.faceService.error ?? "unknown error"}).`;
      }
      return { title: "Images & Faces Reset", description };
    },
    invalidate: (qc) => {
      qc.invalidateQueries();
    },
  },
  {
    id: "delete-references",
    rowTitle: "Delete All References",
    rowDescription: "Deletes every reference (yearbook / playbill faces), its crop and its face vector.",
    triggerLabel: "Delete References...",
    triggerIcon: ScanFace,
    triggerTestId: "button-delete-all-references-trigger",
    dialogTitle: "Confirm Delete All References",
    dialogDescription:
      "This will permanently delete every reference from PRM, its face vector from PRM-Compute and its crop from storage.",
    warnings: [
      "All imported yearbook and playbill references will be deleted",
      "People, photos and the standard face data are unaffected",
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-delete-references",
    confirmSwitchTestId: "switch-confirm-delete-references",
    confirmButtonLabel: "Delete All References",
    pendingButtonLabel: "Deleting...",
    confirmButtonTestId: "button-delete-all-references",
    errorTitle: "Delete Failed",
    errorFallback: "Failed to delete references",
    execute: () => apiJson<{ deleted: number; cropsError: string | null }>("DELETE", "/api/references/all"),
    formatSuccessToast: (data) => ({
      title: "References Deleted",
      description: `Deleted ${data.deleted} reference(s).${data.cropsError ? ` Some crops could not be removed: ${data.cropsError}` : ""}`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/references") });
    },
  },
  {
    id: "delete-chats",
    rowTitle: "Delete All Chats",
    rowDescription: "Deletes all AI chat conversations and history.",
    triggerLabel: "Delete All Chats...",
    triggerIcon: MessageSquare,
    triggerTestId: "button-delete-all-chats-trigger",
    dialogTitle: "Confirm Delete All Chats",
    dialogDescription: "This will permanently delete all AI chat conversations from the database.",
    warnings: [
      "All AI chats and their full message history will be permanently deleted",
      "Saved system messages and titles will be lost",
      "Other data (people, groups, interactions) is unaffected",
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-delete-chats",
    confirmSwitchTestId: "switch-confirm-delete-chats",
    confirmButtonLabel: "Delete All Chats",
    pendingButtonLabel: "Deleting...",
    confirmButtonTestId: "button-delete-all-chats",
    errorTitle: "Delete Failed",
    errorFallback: "Failed to delete chats",
    execute: () => apiJson("DELETE", "/api/ai-chats"),
    formatSuccessToast: (data) => ({
      title: "Chats Deleted",
      description: `Successfully deleted ${data.deleted} chats.`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/ai-chats"] });
    },
  },
  {
    id: "delete-messages",
    rowTitle: "Delete Messages",
    rowDescription: "Deletes imported conversation histories by channel.",
    triggerLabel: "Delete Messages...",
    triggerIcon: MessageSquare,
    triggerTestId: "button-delete-messages-trigger",
    dialogTitle: "Confirm Delete Messages",
    dialogDescription: "This will permanently delete message conversations and their full history.",
    warnings: [
      "Selected conversations, their messages, and attachments metadata are permanently deleted",
      "People, social accounts, and other data are unaffected",
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-delete-messages",
    confirmSwitchTestId: "switch-confirm-delete-messages",
    confirmButtonLabel: "Delete Messages",
    pendingButtonLabel: "Deleting...",
    confirmButtonTestId: "button-delete-messages",
    hasChannelSelect: true,
    extraSwitch: {
      id: "delete-message-media",
      label: "Delete associated media from storage",
      description:
        "Permanently deletes the photos, videos, audio, and files (PDFs, contacts…) imported with these messages from PRM-S3 storage and the photos database. Anything still used elsewhere is kept.",
      defaultValue: true,
      testId: "switch-delete-message-media",
      mutedBox: true,
    },
    errorTitle: "Delete Failed",
    errorFallback: "Failed to delete messages",
    execute: ({ channel, extraSwitch: deleteMedia }) => {
      const params = new URLSearchParams();
      if (channel !== "all") params.set("channelType", channel);
      if (deleteMedia) params.set("deleteMedia", "true");
      const qs = params.toString();
      return apiJson("DELETE", `/api/conversations/delete-all${qs ? `?${qs}` : ""}`);
    },
    formatSuccessToast: (data) => {
      let description = `Deleted ${data.conversations} conversation(s) and ${data.messages} message(s).`;
      if (data.deletedFiles || data.deletedPhotos) {
        description += ` ${data.deletedFiles} media file(s) and ${data.deletedPhotos} photo record(s) deleted from storage.`;
      }
      return { title: "Messages Deleted", description };
    },
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/conversations/paginated"] });
      qc.invalidateQueries({ queryKey: ["/api/photos"] });
    },
  },
  {
    id: "delete-recent-people",
    rowTitle: "Delete People Created in Past 24 Hours",
    rowDescription: "Deletes contacts created in the last 24 hours (for accidental imports).",
    triggerLabel: "Delete Recent People...",
    triggerIcon: Users,
    triggerTestId: "button-delete-recent-people-trigger",
    dialogTitle: "Confirm Deletion of Recent People",
    dialogDescription: "This will permanently delete all people records created in the past 24 hours.",
    warnings: [
      "All contacts created in the past 24 hours will be permanently deleted",
      "Associated notes and relationships for those contacts will be removed",
      "Linked social accounts will be preserved (unlinked rather than deleted)",
      'Your "Me" profile and older contacts will not be affected',
    ],
    confirmGate: "switch",
    confirmSwitchId: "confirm-delete-recent-people",
    confirmSwitchTestId: "switch-confirm-delete-recent-people",
    confirmButtonLabel: "Delete Recent People",
    pendingButtonLabel: "Deleting...",
    confirmButtonTestId: "button-delete-recent-people",
    errorTitle: "Delete Failed",
    errorFallback: "Failed to delete recent people",
    execute: () => apiJson("DELETE", "/api/people/created-past-24-hours"),
    formatSuccessToast: (data) => ({
      title: "Recent People Deleted",
      description: `Successfully deleted ${data.deleted} person record(s) created in the past 24 hours.`,
    }),
    invalidate: (qc) => {
      qc.invalidateQueries({ queryKey: ["/api/people"] });
      qc.invalidateQueries({ queryKey: ["/api/people/paginated"] });
      qc.invalidateQueries({ queryKey: ["/api/social-accounts"] });
    },
  },
];

interface DestructiveConfirmDialogProps {
  action: DestructiveActionDescriptor | null;
  onClose: () => void;
  isPending: boolean;
  onConfirm: (action: DestructiveActionDescriptor, params: ConfirmParams) => void;
}

function DestructiveConfirmDialog({
  action,
  onClose,
  isPending,
  onConfirm,
}: DestructiveConfirmDialogProps) {
  const [confirmed, setConfirmed] = useState(false);
  const [sliderValue, setSliderValue] = useState([0]);
  const [extraSwitch, setExtraSwitch] = useState(false);
  const [channel, setChannel] = useState("all");

  useEffect(() => {
    setConfirmed(false);
    setSliderValue([0]);
    setExtraSwitch(action?.extraSwitch?.defaultValue ?? false);
    setChannel("all");
  }, [action]);

  if (!action) return null;

  const DialogIcon = action.dialogIcon ?? AlertCircle;
  const isGateSatisfied = action.confirmGate === "slider" ? sliderValue[0] === 100 : confirmed;

  return (
    <Dialog
      open={!!action}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="text-destructive flex items-center gap-2">
            <DialogIcon className="h-5 w-5" />
            {action.dialogTitle}
          </DialogTitle>
          <DialogDescription>{action.dialogDescription}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {action.hasChannelSelect && (
            <div className="space-y-2">
              <Label htmlFor="delete-messages-channel" className="text-sm font-medium">
                Message type
              </Label>
              <Select value={channel} onValueChange={setChannel}>
                <SelectTrigger id="delete-messages-channel" data-testid="select-delete-messages-channel">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CHANNEL_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {channel === "all"
                  ? "Every conversation across all channels will be deleted."
                  : `Only ${CHANNEL_OPTIONS.find((o) => o.value === channel)?.label} conversations will be deleted.`}
              </p>
            </div>
          )}

          <div className="rounded-md bg-destructive/10 border border-destructive/20 p-4 text-sm text-destructive">
            <p className="font-semibold mb-2">Warning: This action cannot be undone</p>
            <ul className="list-disc list-inside space-y-1 text-muted-foreground">
              {action.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>

          {action.extraSwitch && (
            <div
              className={`flex items-center justify-between rounded-md border p-4${
                action.extraSwitch.mutedBox ? " bg-muted/40" : ""
              }`}
            >
              <div className={action.extraSwitch.mutedBox ? "space-y-0.5 pr-4" : "space-y-0.5"}>
                <Label
                  htmlFor={action.extraSwitch.id}
                  className={`text-sm cursor-pointer ${
                    action.extraSwitch.boldLabel ? "font-semibold" : "font-medium"
                  }`}
                >
                  {action.extraSwitch.label}
                </Label>
                <p className="text-xs text-muted-foreground">{action.extraSwitch.description}</p>
              </div>
              <Switch
                id={action.extraSwitch.id}
                checked={extraSwitch}
                onCheckedChange={setExtraSwitch}
                data-testid={action.extraSwitch.testId}
              />
            </div>
          )}

          {action.confirmGate === "switch" ? (
            <div className="flex items-center justify-between rounded-md border p-4">
              <Label
                htmlFor={action.confirmSwitchId}
                className="text-sm font-medium pr-4 leading-normal"
              >
                I understand that this action is irreversible and wish to proceed
              </Label>
              <Switch
                id={action.confirmSwitchId}
                checked={confirmed}
                onCheckedChange={setConfirmed}
                data-testid={action.confirmSwitchTestId}
              />
            </div>
          ) : (
            <>
              <div className="space-y-3 pt-2">
                <div className="flex items-center justify-between">
                  <Label className="text-sm font-medium">Slide to confirm reset</Label>
                  <span className="text-xs text-muted-foreground">{sliderValue[0]}%</span>
                </div>
                <div className="relative">
                  <Slider
                    value={sliderValue}
                    onValueChange={setSliderValue}
                    max={100}
                    step={1}
                    className="w-full"
                    data-testid="slider-confirm-reset"
                  />
                  <div className="flex justify-between mt-1 text-xs text-muted-foreground">
                    <span>Cancel</span>
                    <span>Confirm Reset</span>
                  </div>
                </div>
              </div>

              {sliderValue[0] === 100 && (
                <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 rounded-md p-3">
                  <AlertCircle className="h-4 w-4" />
                  <span>Ready to reset. Click the button below to proceed.</span>
                </div>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={onClose}
            data-testid={action.cancelButtonTestId}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              if (isGateSatisfied) {
                onConfirm(action, { extraSwitch, channel });
              }
            }}
            disabled={!isGateSatisfied || isPending}
            data-testid={action.confirmButtonTestId}
          >
            {isPending ? action.pendingButtonLabel : action.confirmButtonLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function DeleteOptionsPage() {
  const [activeDestructiveAction, setActiveDestructiveAction] =
    useState<DestructiveActionDescriptor | null>(null);
  const [pendingMaintenanceId, setPendingMaintenanceId] = useState<string | null>(null);

  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();

  const maintenanceMutation = useMutation({
    mutationFn: async (action: MaintenanceActionDescriptor) => {
      setPendingMaintenanceId(action.id);
      return action.execute();
    },
    onSuccess: (data, action) => {
      const { title, description } = action.formatSuccessToast(data);
      toast({ title, description });
      action.invalidate(queryClient);
    },
    onError: (error: unknown, action) => {
      toast({
        title: action.errorTitle,
        description: getApiErrorMessage(error, action.errorFallback),
        variant: "destructive",
      });
    },
    onSettled: () => {
      setPendingMaintenanceId(null);
    },
  });

  const destructiveMutation = useMutation({
    mutationFn: async ({
      action,
      params,
    }: {
      action: DestructiveActionDescriptor;
      params: ConfirmParams;
    }) => action.execute(params),
    onSuccess: (data, { action }) => {
      const { title, description } = action.formatSuccessToast(data);
      toast({ title, description });
      setActiveDestructiveAction(null);
      action.invalidate(queryClient);
      action.onAfterSuccess?.(navigate);
    },
    onError: (error: unknown, { action }) => {
      toast({
        title: action.errorTitle,
        description: getApiErrorMessage(error, action.errorFallback),
        variant: "destructive",
      });
    },
  });

  return (
    <div className="container max-w-full py-3 md:py-8 px-4 md:pl-12 mx-auto md:mx-0">
      <div className="mb-6 max-w-3xl">
        <h1 className="text-2xl font-semibold" data-testid="text-page-title">
          Delete Options
        </h1>
        <p className="text-muted-foreground">Manage destructive operations for your data</p>
      </div>

      <div className="settings-cards-grid">
        {/* Card 1: Data Maintenance */}
        <Card className="border-orange-500/50">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-orange-500 font-semibold text-lg">
              <Users className="h-5 w-5" />
              Data Maintenance
            </CardTitle>
            <CardDescription>Scan, clean, and optimize your database records</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {MAINTENANCE_ACTIONS.map((action) => {
              const Icon = action.icon;
              const isPending = pendingMaintenanceId === action.id;
              return (
                <div
                  key={action.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-md border bg-card"
                >
                  <div className="space-y-1">
                    <h4 className="font-semibold text-sm">{action.title}</h4>
                    <p className="text-xs text-muted-foreground max-w-md">{action.description}</p>
                  </div>
                  <Button
                    variant="outline"
                    onClick={() => maintenanceMutation.mutate(action)}
                    disabled={isPending}
                    className="border-orange-500/50 hover:bg-orange-500/10 hover:text-orange-500 shrink-0 self-start sm:self-center gap-2"
                    data-testid={action.testId}
                  >
                    {isPending ? (
                      <>
                        <div className="h-4 w-4 border-2 border-orange-500 border-t-transparent rounded-full animate-spin" />
                        Processing...
                      </>
                    ) : (
                      <>
                        <Icon className="h-4 w-4 text-orange-500" />
                        {action.buttonLabel}
                      </>
                    )}
                  </Button>
                </div>
              );
            })}
          </CardContent>
        </Card>

        {/* Card 2: Danger Zone */}
        <Card className="border-destructive/50">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-destructive font-semibold text-lg">
              <Trash2 className="h-5 w-5" />
              Danger Zone
            </CardTitle>
            <CardDescription className="text-destructive/80">
              Irreversible and highly destructive operations. Proceed with absolute caution.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {DESTRUCTIVE_ACTIONS.map((action) => {
              const Icon = action.triggerIcon;
              return (
                <div
                  key={action.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-md border border-destructive/10 bg-destructive/5"
                >
                  <div className="space-y-1">
                    <h4 className="font-semibold text-sm text-destructive">{action.rowTitle}</h4>
                    <p className="text-xs text-muted-foreground max-w-md">
                      {action.rowDescription}
                    </p>
                  </div>
                  <Button
                    variant="destructive"
                    onClick={() => setActiveDestructiveAction(action)}
                    className="shrink-0 self-start sm:self-center gap-2"
                    data-testid={action.triggerTestId}
                  >
                    <Icon className="h-4 w-4" />
                    {action.triggerLabel}
                  </Button>
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>

      <DestructiveConfirmDialog
        action={activeDestructiveAction}
        onClose={() => setActiveDestructiveAction(null)}
        isPending={destructiveMutation.isPending}
        onConfirm={(action, params) => destructiveMutation.mutate({ action, params })}
      />
    </div>
  );
}
