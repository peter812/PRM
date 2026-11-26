import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, MessageSquareText } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

const FIELDS = [
  { key: "sms_gateway_address", label: "IP address", type: "text", placeholder: "192.168.1.50 (port 8080 assumed)" },
  { key: "sms_gateway_username", label: "Username", type: "text", placeholder: "" },
  { key: "sms_gateway_password", label: "Password", type: "password", placeholder: "" },
  { key: "sms_target_phone", label: "Target phone number", type: "tel", placeholder: "+15551234567" },
] as const;

const MIN_SEVERITY_KEY = "sms_min_severity";
const SEVERITY_OPTIONS = [
  { value: "info", label: "Info and above (everything)" },
  { value: "change", label: "Change and above" },
  { value: "warning", label: "Warning and above" },
  { value: "critical", label: "Critical only" },
];
/** Matches SMS_DEFAULT_MIN_SEVERITY on the server: above info. */
const DEFAULT_MIN_SEVERITY = "change";
const KEYS = [...FIELDS.map((f) => f.key), MIN_SEVERITY_KEY];
const saved = (settings: Record<string, string | null> | undefined, key: string) =>
  settings?.[key] || (key === MIN_SEVERITY_KEY ? DEFAULT_MIN_SEVERITY : "");

export default function SmsSettingsPage() {
  const { toast } = useToast();
  const { data: settings, isLoading } = useQuery<Record<string, string | null>>({ queryKey: ["/api/settings"] });
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => {
    if (settings) setValues(Object.fromEntries(KEYS.map((k) => [k, saved(settings, k)])));
  }, [settings]);

  const save = useMutation({
    mutationFn: async () => {
      for (const key of KEYS) {
        const value = values[key]?.trim() ?? "";
        if (value !== saved(settings, key)) await apiRequest("POST", "/api/settings", { key, value });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] });
      toast({ title: "SMS settings saved" });
    },
    onError: (e: Error) => toast({ title: "Couldn't save", description: e.message, variant: "destructive" }),
  });

  const test = useMutation({
    mutationFn: () => apiRequest("POST", "/api/sms/test"),
    onSuccess: () => toast({ title: "Test SMS sent" }),
    onError: (e: Error) => toast({ title: "Test failed", description: e.message, variant: "destructive" }),
  });

  if (isLoading) {
    return (
      <div className="flex h-[50vh] w-full items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const dirty = KEYS.some((k) => (values[k]?.trim() ?? "") !== saved(settings, k));
  // The server never returns the password, only whether one is saved.
  const passwordSet = settings?.sms_gateway_password_set === "true";
  const complete = FIELDS.every((f) => settings?.[f.key] || (f.type === "password" && passwordSet));

  return (
    <div className="container max-w-full py-3 md:py-8 px-4 md:pl-12 mx-auto md:mx-0 space-y-6">
      <div className="max-w-3xl">
        <h1 className="text-2xl font-semibold flex items-center gap-2">
          <MessageSquareText className="h-6 w-6" />
          SMS
        </h1>
        <p className="text-muted-foreground mt-1">
          Text a phone when an event is raised, through an Android phone running{" "}
          <a href="https://github.com/capcom6/android-sms-gateway" target="_blank" rel="noreferrer" className="underline">
            SMS Gateway for Android
          </a>{" "}
          in Local Server mode.
        </p>
      </div>

      <Card className="max-w-3xl">
        <CardHeader>
          <CardTitle className="text-base">Gateway</CardTitle>
          <CardDescription>
            Use the address, username and password shown in the app's Local Server panel. Messages look like{" "}
            <code>instagram: frames.by.zero - deleted 4 posts</code>. Clear the address to turn SMS off. Leave the password blank to keep the saved one.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {FIELDS.map((f) => (
            <div key={f.key} className="space-y-1.5">
              <Label htmlFor={f.key}>{f.label}</Label>
              <Input
                id={f.key}
                type={f.type}
                autoComplete={f.type === "password" ? "new-password" : "off"}
                placeholder={f.type === "password" && passwordSet ? "Saved - type to replace" : f.placeholder}
                value={values[f.key] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              />
            </div>
          ))}

          <div className="space-y-1.5">
            <Label htmlFor={MIN_SEVERITY_KEY}>Minimum severity</Label>
            <Select
              value={values[MIN_SEVERITY_KEY] ?? DEFAULT_MIN_SEVERITY}
              onValueChange={(value) => setValues((v) => ({ ...v, [MIN_SEVERITY_KEY]: value }))}
            >
              <SelectTrigger id={MIN_SEVERITY_KEY}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SEVERITY_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">Events below this severity don't send a text.</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
              {save.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save
            </Button>
            <Button
              variant="outline"
              onClick={() => test.mutate()}
              disabled={dirty || !complete || test.isPending}
              title={dirty ? "Save first" : undefined}
            >
              {test.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Send test SMS
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
