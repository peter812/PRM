import { useState } from "react";
import { History } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Newest first. */
const CHANGES = [
  "Made QOL changes for the messages tab",
  "Updated SMS import workflow for improved image recog pipeline and faster imports",
  "Social Accounts → Issues has a filter dropdown at the top: All, or Not found to show only profiles that returned a 404",
  "Adding people to a sub group can now find people outside the group, marked External; adding one puts them in the group and the sub group",
  "Instagram notes now show up in search: their own row on the full search page, and a group in the search dropdown when any match",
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
