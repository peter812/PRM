import { useState } from "react";
import { History } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Newest first. */
const CHANGES = [
  "The Update button on a social account's Follow tab now asks PRM-stories to refresh follows instead of the Chrome extension",
  "Setup PRM-stories stays in the menu while its scans run, until you complete setup",
  "The Background Tasks panel now opens only when you click its icon",
  "Paginated the Events page (50 per page, with a total count)",
  "Added the ability for PRM to pull past commits from Centrifuge",
];

/** Header button that opens the "Recent changes" list. */
export function RecentChangesButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        title="Recent changes"
        onClick={() => setOpen(true)}
        data-testid="button-recent-changes"
      >
        <History className="h-4 w-4" />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Recent changes</DialogTitle>
          </DialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {CHANGES.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  );
}
