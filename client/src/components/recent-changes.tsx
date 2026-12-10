import { useState } from "react";
import { History } from "lucide-react";
import { format, parseISO } from "date-fns";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Grouped by day (YYYY-MM-DD), newest day first; entries newest first within a day. */
const CHANGES: { date: string; items: string[] }[] = [
  {
    date: "2026-12-09",
    items: [
      "Stats → Posting Habits is a new page that shows how many posts and stories the accounts you collect from put up each year, with a month-by-month chart you can limit to this year, the last 12 or 24 months, or a custom range",
      "Image task batch details: long text in the Outcome / Details column (like PRM-Compute errors) now scrolls so you can read all of it, and hovering shows the full text",
      "Made QOL changes for the messages tab",
      "Updated SMS import workflow for improved image recog pipeline and faster imports",
      "Social Accounts → Issues has a filter dropdown at the top: All, or Not found to show only profiles that returned a 404",
      "Adding people to a sub group can now find people outside the group, marked External; adding one puts them in the group and the sub group",
      "Instagram notes now show up in search: their own row on the full search page, and a group in the search dropdown when any match",
    ],
  },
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
          <div className="max-h-[70vh] space-y-4 overflow-y-auto">
            {CHANGES.map((group) => (
              <section key={group.date}>
                <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {format(parseISO(group.date), "MMM d, yyyy")}
                </h3>
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {group.items.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
