import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import type { CentrifugePolicies, PullPolicy, SendPolicy } from "@shared/centrifuge-policies";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";

export const CENTRIFUGE_POLICIES_KEY = "/api/centrifuge/policies";

const SEND_OPTIONS: Array<{ value: SendPolicy; label: string; description: string }> = [
  { value: "none", label: "None", description: "PRM doesn't send or update any accounts." },
  {
    value: "update_public",
    label: "Update public only",
    description: "Sends updates for public accounts that are already on Centrifuge. No new accounts.",
  },
  { value: "public", label: "Public all", description: "Sends public accounts, new and existing." },
  { value: "all", label: "All", description: "Sends every account." },
];

const PULL_OPTIONS: Array<{ value: PullPolicy; label: string; description: string }> = [
  {
    value: "none",
    label: "None",
    description: "Doesn't accept any new commits. Pulling pauses and catches up when you change this.",
  },
  { value: "public", label: "Public only", description: "Accepts commits for public accounts only." },
  {
    value: "existing",
    label: "Only created",
    description: "Only accepts updates for accounts that already exist in PRM. No new accounts.",
  },
  { value: "all", label: "All", description: "Accepts every commit." },
];

function PolicyGroup<T extends string>(props: {
  name: string;
  value: T | undefined;
  options: Array<{ value: T; label: string; description: string }>;
  disabled: boolean;
  onChange: (v: T) => void;
}) {
  return (
    <RadioGroup
      value={props.value}
      onValueChange={(v) => props.onChange(v as T)}
      disabled={props.disabled}
      className="gap-3"
    >
      {props.options.map((o) => {
        const id = `${props.name}-${o.value}`;
        return (
          <div key={o.value} className="flex items-start gap-3">
            <RadioGroupItem value={o.value} id={id} className="mt-0.5" data-testid={`radio-${id}`} />
            <div className="space-y-0.5">
              <Label htmlFor={id} className="font-medium">
                {o.label}
              </Label>
              <p className="text-xs text-muted-foreground">{o.description}</p>
            </div>
          </div>
        );
      })}
    </RadioGroup>
  );
}

/** Policies section of /settings/centrifuge. Works while Centrifuge is off, so it can be set before connecting. */
export function PoliciesCard() {
  const { toast } = useToast();
  const { data, isLoading } = useQuery<CentrifugePolicies>({ queryKey: [CENTRIFUGE_POLICIES_KEY] });

  const mutation = useMutation({
    mutationFn: async (patch: Partial<CentrifugePolicies>) => {
      const res = await apiRequest("PUT", CENTRIFUGE_POLICIES_KEY, patch);
      return (await res.json()) as CentrifugePolicies;
    },
    onSuccess: (next) => {
      queryClient.setQueryData([CENTRIFUGE_POLICIES_KEY], next);
      toast({ title: "Policies saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Could not save policies", description: err.message, variant: "destructive" });
    },
  });

  const busy = isLoading || mutation.isPending;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          Policies
          {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
        </CardTitle>
        <CardDescription>
          What PRM sends to and accepts from Centrifuge. These narrow the share and pull modes your Centrifuge admin
          sets; they can't widen them.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-6 text-sm">
        <div className="space-y-3">
          <h3 className="font-medium">Accounts to send</h3>
          <PolicyGroup
            name="send-policy"
            value={data?.send}
            options={SEND_OPTIONS}
            disabled={busy}
            onChange={(send) => mutation.mutate({ send })}
          />
        </div>
        <div className="space-y-3">
          <h3 className="font-medium">Pull</h3>
          <PolicyGroup
            name="pull-policy"
            value={data?.pull}
            options={PULL_OPTIONS}
            disabled={busy}
            onChange={(pull) => mutation.mutate({ pull })}
          />
        </div>
        <p className="text-xs text-muted-foreground md:col-span-2">
          When PRM creates an account while connected, it asks Centrifuge for that account (by pk, else username) and
          links to it if Centrifuge already has it.
        </p>
      </CardContent>
    </Card>
  );
}
