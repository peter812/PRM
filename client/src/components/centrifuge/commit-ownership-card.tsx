import { useMutation } from "@tanstack/react-query";
import { Trash2, UserCheck } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";

type Result = { historyRows: number };

function useOwnershipMutation(path: string, title: string) {
  const { toast } = useToast();
  return useMutation({
    mutationFn: async () => (await (await apiRequest("POST", path)).json()) as Result,
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      toast({ title, description: `${r.historyRows} history rows.` });
    },
    onError: (err: Error) => toast({ title: `${title} failed`, description: err.message, variant: "destructive" }),
  });
}

function ConfirmButton(props: {
  label: string;
  icon: React.ReactNode;
  destructive?: boolean;
  confirmText: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="sm" variant={props.destructive ? "destructive" : "outline"} disabled={props.disabled} className="gap-1.5">
          {props.icon}
          {props.label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.label}?</AlertDialogTitle>
          <AlertDialogDescription>{props.confirmText}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={props.onConfirm}>{props.label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Rewrites who owns pulled commits. The server refuses while Centrifuge is connected. */
export function CommitOwnershipCard({ connected }: { connected: boolean }) {
  const claim = useOwnershipMutation("/api/centrifuge/commits/claim-all", "Commits assigned to you");
  const drop = useOwnershipMutation("/api/centrifuge/commits/delete-others", "Other commits deleted");
  const busy = claim.isPending || drop.isPending;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Commit ownership</CardTitle>
        <CardDescription>
          {connected
            ? "Disconnect Centrifuge to use these."
            : "Commits pulled from other PRMs: make them yours, or delete them."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        <ConfirmButton
          label="Assign all commits to me"
          icon={<UserCheck className="h-3.5 w-3.5" />}
          confirmText="Every commit pulled from another PRM becomes this PRM's own and unsent, so it is pushed as yours on the next connection."
          disabled={connected || busy}
          onConfirm={() => claim.mutate()}
        />
        <ConfirmButton
          label="Delete commits that aren't mine"
          icon={<Trash2 className="h-3.5 w-3.5" />}
          destructive
          confirmText="Deletes every history row pulled from another PRM. This can't be undone."
          disabled={connected || busy}
          onConfirm={() => drop.mutate()}
        />
      </CardContent>
    </Card>
  );
}
