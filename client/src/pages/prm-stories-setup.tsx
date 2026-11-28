// Social Accounts → Setup PRM-stories: a step-by-step guide from installing the
// service to weekly scans. Each step's tick comes from real state (the importer,
// the service's login, Me's account and its tracking jobs), so leaving and
// coming back resumes where things actually stand.
import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { CheckCircle2, ChevronDown, Circle, Loader2, LogIn, PartyPopper, RefreshCw, Search, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { InterestLevelBadge } from "@/components/interest-level-badge";
import { ScanForecastCard } from "@/pages/social-tracking";
import { IMPORTERS_KEY, useImporters, type Importer } from "@/lib/instagram";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { queryKeys } from "@/lib/query-keys";
import { useToast } from "@/hooks/use-toast";
import { STORIES_SETUP_KEY, useStoriesSetup, type StoriesSetup } from "@/hooks/use-prm-stories-setup";
import { INSTAGRAM_TYPE_ID } from "@shared/constants";
import { parseScanCadences, TRACKING_LEVEL_DEFAULTS_KEY, type TrackingKind } from "@shared/interest-level";
import type { SocialAccount, TrackingJob } from "@shared/schema";

type Whoami = { username: string | null; reachable: boolean; loggedInAs: string | null };

const POLL_MS = 5000;

function errorText(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  const body = msg.replace(/^\d+:\s*/, "");
  try {
    return JSON.parse(body).error ?? body;
  } catch {
    return body;
  }
}

/** One numbered step: done steps show their summary, the current one its body, later ones only their title. */
function Step({ n, title, status, summary, children }: { n: number; title: string; status: "done" | "current" | "later"; summary?: ReactNode; children?: ReactNode }) {
  return (
    <Card className={status === "later" ? "opacity-50" : undefined} data-testid={`setup-step-${n}`}>
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          {status === "done" ? <CheckCircle2 className="h-5 w-5 text-green-600" /> : <Circle className="h-5 w-5 text-muted-foreground" />}
          <span className="text-muted-foreground tabular-nums">{n}.</span> {title}
        </CardTitle>
      </CardHeader>
      {status === "done" && summary && <CardContent className="pt-0 text-sm text-muted-foreground">{summary}</CardContent>}
      {status === "current" && <CardContent className="pt-0 space-y-4 text-sm">{children}</CardContent>}
    </Card>
  );
}

/** Where a tracking job stands, in words. */
function JobStatus({ job, label }: { job: TrackingJob | undefined; label: string }) {
  if (!job) return null;
  if (job.status === "queued") return <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> {label} is queued — waiting for PRM-stories to pick it up…</p>;
  if (job.status === "running") return <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> {label} is running in PRM-stories…</p>;
  if (job.status === "completed") return <p className="flex items-center gap-2 text-green-700"><CheckCircle2 className="h-4 w-4" /> {label} finished.</p>;
  return <p className="text-destructive">{label} {job.status}{job.error ? `: ${job.error}` : ""}. Try again below.</p>;
}

function useQueueJob(accountId: string | undefined) {
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (kind: TrackingKind) => {
      try {
        await apiRequest("POST", `/api/social-accounts/${accountId}/tracking-jobs`, { kind });
      } catch (error) {
        if (!String(error).includes("409")) throw error; // Already queued is fine.
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.socialAccounts.trackingJobs(accountId ?? "") }),
    onError: (error) => toast({ title: "Couldn't queue the scan", description: errorText(error), variant: "destructive" }),
  });
}

/** Step 2: the service's address and key, saved onto the (first) importer. */
function AddressStep({ importer, whoami, checking, onCheck }: { importer: Importer | undefined; whoami: Whoami | undefined; checking: boolean; onCheck: () => void }) {
  const { toast } = useToast();
  const [url, setUrl] = useState(importer?.serviceUrl ?? "");
  const [secret, setSecret] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      const target = importer ?? ((await (await apiRequest("POST", "/api/stories/importers")).json()) as Importer);
      await apiRequest("PATCH", `/api/stories/importers/${target.id}`, { serviceUrl: url.trim(), ...(secret.trim() ? { serviceSecret: secret.trim() } : {}) });
    },
    onSuccess: async () => {
      setSecret("");
      await queryClient.invalidateQueries({ queryKey: IMPORTERS_KEY });
      onCheck();
    },
    onError: (error) => toast({ title: "Couldn't save", description: errorText(error), variant: "destructive" }),
  });
  const needSecret = !importer?.serviceSecretSet && !secret.trim();
  const tried = importer?.serviceUrl && whoami && !whoami.reachable;

  return (
    <>
      <p>Enter the address and key Peter gave you for your PRM-stories service.</p>
      <div className="space-y-2">
        <Label htmlFor="setup-url">Address</Label>
        <Input id="setup-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" data-testid="input-setup-url" />
      </div>
      <div className="space-y-2">
        <Label htmlFor="setup-secret">Key</Label>
        <Input
          id="setup-secret"
          type="password"
          autoComplete="off"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={importer?.serviceSecretSet ? "(saved — type to replace)" : "STORIES_SERVICE_SECRET"}
          data-testid="input-setup-secret"
        />
      </div>
      <Button onClick={() => save.mutate()} disabled={save.isPending || checking || !url.trim() || needSecret} data-testid="button-setup-connect">
        {save.isPending || checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
        Save and connect
      </Button>
      {tried && !checking && !save.isPending && (
        <p className="text-destructive" data-testid="text-setup-unreachable">
          Couldn't reach PRM-stories at {importer?.serviceUrl}. Check it's running on your home machine and that the address and key are right.
        </p>
      )}
    </>
  );
}

/** Step 3: sign the service's Chrome profile in to Instagram. */
function LoginStep({ importer, checking, onCheck }: { importer: Importer; checking: boolean; onCheck: () => void }) {
  const { toast } = useToast();
  const openLogin = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/stories/importers/${importer.id}/login`)).json() as Promise<{ ok: boolean; reason: string | null }>,
    onSuccess: (r) =>
      r.ok
        ? toast({ title: "Chrome window opened", description: "Sign in to Instagram in the window on your home machine, then close it." })
        : toast({ title: "Couldn't open the window", description: r.reason === "already_running" ? "The service is busy. Try again in a moment." : r.reason ?? undefined, variant: "destructive" }),
    onError: (error) => toast({ title: "Couldn't reach the service", description: errorText(error), variant: "destructive" }),
  });
  return (
    <>
      <p>
        Press the button to open Instagram in a Chrome window on your home machine. Sign in as you normally would, then close the window.
        This page notices the login by itself.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => openLogin.mutate()} disabled={openLogin.isPending} data-testid="button-setup-login">
          {openLogin.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <LogIn className="mr-2 h-4 w-4" />}
          Open Instagram login
        </Button>
        <Button variant="outline" onClick={onCheck} disabled={checking} data-testid="button-setup-check-login">
          {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
          Check again
        </Button>
      </div>
    </>
  );
}

/** The "another account" dropdown: search PRM's Instagram accounts, or add a username it doesn't have. */
function OtherAccountPicker({ onPick, disabled }: { onPick: (pick: { accountId: string } | { username: string }) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim().replace(/^@+/, "")), 300);
    return () => clearTimeout(t);
  }, [search]);
  const { data: results = [], isFetching } = useQuery<SocialAccount[]>({
    queryKey: ["/api/social-accounts/paginated", { search: debounced, typeId: INSTAGRAM_TYPE_ID, limit: 10 }],
    queryFn: async () => {
      const params = new URLSearchParams({ search: debounced, typeId: INSTAGRAM_TYPE_ID, limit: "10", offset: "0", full: "true" });
      return (await apiRequest("GET", `/api/social-accounts/paginated?${params}`)).json();
    },
    enabled: open && debounced.length >= 2,
  });
  const exact = results.some((a) => a.username.toLowerCase() === debounced.toLowerCase());
  const pick = (p: { accountId: string } | { username: string }) => {
    onPick(p);
    setOpen(false);
    setSearch("");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" disabled={disabled} data-testid="button-setup-other-account">
          Use another account <ChevronDown className="ml-2 h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-2 space-y-2" align="start">
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Instagram username" className="pl-8" autoFocus data-testid="input-setup-other-account" />
        </div>
        {debounced.length >= 2 && (
          <div className="max-h-64 overflow-y-auto divide-y border rounded-md">
            {isFetching && results.length === 0 && (
              <div className="flex items-center gap-2 p-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Searching…</div>
            )}
            {results.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => pick({ accountId: a.id })}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-muted"
                data-testid={`button-setup-pick-${a.id}`}
              >
                <span className="truncate">@{a.username}{a.nickname && <span className="text-muted-foreground"> · {a.nickname}</span>}</span>
                <InterestLevelBadge level={a.interestLevel} />
              </button>
            ))}
            {!isFetching && !exact && (
              <button type="button" onClick={() => pick({ username: debounced })} className="w-full px-3 py-2 text-left text-sm hover:bg-muted" data-testid="button-setup-pick-new">
                Add <strong>@{debounced}</strong> as a new account
              </button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Step 4: make an Instagram account Me's, then wait for its scan. */
function MeAccountStep({ setup, loggedInAs, account, scanJob, onLinked }: {
  setup: StoriesSetup;
  loggedInAs: string | null;
  account: { id: string; username: string } | undefined;
  scanJob: TrackingJob | undefined;
  onLinked: (id: string) => void;
}) {
  const { toast } = useToast();
  const link = useMutation({
    mutationFn: async (pick: { accountId: string } | { username: string }) => {
      const linked = (await (await apiRequest("POST", "/api/stories/setup/me-account", pick)).json()) as { id: string; username: string };
      try {
        await apiRequest("POST", `/api/social-accounts/${linked.id}/tracking-jobs`, { kind: "scan" });
      } catch (error) {
        if (!String(error).includes("409")) throw error;
      }
      return linked;
    },
    onSuccess: async (linked) => {
      onLinked(linked.id);
      await queryClient.invalidateQueries({ queryKey: STORIES_SETUP_KEY });
      queryClient.invalidateQueries({ queryKey: queryKeys.socialAccounts.trackingJobs(linked.id) });
      queryClient.invalidateQueries({ queryKey: ["/api/me"] });
    },
    onError: (error) => toast({ title: "Couldn't add the account", description: errorText(error), variant: "destructive" }),
  });
  const rescan = useQueueJob(account?.id);

  if (!setup.hasMe) {
    return <p>There's no Me person yet. Set yourself up on the <Link href="~/me" className="text-primary hover:underline">Me page</Link>, then come back.</p>;
  }
  const busy = link.isPending || scanJob?.status === "queued" || scanJob?.status === "running";
  return (
    <>
      <p>Add your Instagram account to Me. PRM then scans it so it knows your profile.</p>
      <div className="flex flex-wrap gap-2">
        {loggedInAs && (
          <Button onClick={() => link.mutate({ username: loggedInAs })} disabled={busy} data-testid="button-setup-use-logged-in">
            {link.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <UserPlus className="mr-2 h-4 w-4" />}
            Add @{loggedInAs} to Me
          </Button>
        )}
        <OtherAccountPicker onPick={(p) => link.mutate(p)} disabled={busy} />
      </div>
      {account && (
        <div className="space-y-2" data-testid="section-setup-me-scan">
          <p>Me's account: <Link href={`~/social-accounts/${account.id}`} className="font-medium text-primary hover:underline">@{account.username}</Link></p>
          {scanJob ? <JobStatus job={scanJob} label="The scan" /> : <p className="text-muted-foreground">No scan queued yet.</p>}
          {(!scanJob || ["failed", "skipped"].includes(scanJob.status)) && (
            <Button variant="outline" onClick={() => rescan.mutate("scan")} disabled={rescan.isPending} data-testid="button-setup-rescan">Scan @{account.username}</Button>
          )}
        </div>
      )}
    </>
  );
}

/** Step 5: read followers and following, and wait for it. */
function FollowsStep({ account, job }: { account: { id: string; username: string }; job: TrackingJob | undefined }) {
  const queue = useQueueJob(account.id);
  const busy = queue.isPending || job?.status === "queued" || job?.status === "running";
  return (
    <>
      <p>
        Now scan who @{account.username} follows and who follows it. Everyone found starts at the <strong>Medium</strong> interest level.
        A big list can take a while.
      </p>
      <JobStatus job={job} label="The followers & following scan" />
      {(!job || ["failed", "skipped"].includes(job.status)) && (
        <Button onClick={() => queue.mutate("follows")} disabled={busy} data-testid="button-setup-follows">
          {queue.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Scan followers & following
        </Button>
      )}
    </>
  );
}

/** How many accounts are on the weekly cadence, plus the 7-day forecast. */
function WeeklySummary({ setup }: { setup: StoriesSetup }) {
  return (
    <div className="space-y-4">
      <p data-testid="text-setup-weekly">
        You're scanning <span className="font-semibold text-foreground tabular-nums">{setup.weeklyAccounts.toLocaleString()}</span> accounts every 7 days.
      </p>
      <ScanForecastCard />
    </div>
  );
}

/** Step 6: Medium every 7 days, and tracking switched on. */
function WeeklyStep({ setup, importer, onConfirmed }: { setup: StoriesSetup; importer: Importer; onConfirmed: () => void }) {
  const { toast } = useToast();
  const { data: settings } = useQuery<Record<string, string | null>>({ queryKey: ["/api/settings"] });
  const confirm = useMutation({
    mutationFn: async () => {
      if (setup.mediumDays !== 7) {
        const cadences = { ...parseScanCadences(settings?.[TRACKING_LEVEL_DEFAULTS_KEY]), medium: 7 };
        await apiRequest("POST", "/api/settings", { key: TRACKING_LEVEL_DEFAULTS_KEY, value: JSON.stringify(cadences) });
      }
      if (!importer.trackingEnabled) await apiRequest("PATCH", `/api/stories/importers/${importer.id}`, { trackingEnabled: true });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] });
      queryClient.invalidateQueries({ queryKey: IMPORTERS_KEY });
      queryClient.invalidateQueries({ queryKey: STORIES_SETUP_KEY });
      queryClient.invalidateQueries({ queryKey: ["/api/tracking/scan-forecast"] });
      onConfirmed();
    },
    onError: (error) => toast({ title: "Couldn't save", description: errorText(error), variant: "destructive" }),
  });
  return (
    <>
      <p>
        Scan your Medium accounts every 7 days? This turns on automatic tracking for PRM-stories
        {setup.mediumDays !== 7 && <> and changes Medium from every {setup.mediumDays ?? "—"} days back to every 7 days</>}.
      </p>
      <Button onClick={() => confirm.mutate()} disabled={confirm.isPending || !settings} data-testid="button-setup-weekly">
        {confirm.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        Yes, scan Medium accounts every 7 days
      </Button>
    </>
  );
}

export default function PrmStoriesSetupPage() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const { data: setup } = useStoriesSetup();
  const { data: importers } = useImporters();
  const importer = importers?.[0];
  const [installAcked, setInstallAcked] = useState(false);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [weeklyConfirmed, setWeeklyConfirmed] = useState(false);

  const whoami = useQuery<Whoami>({
    queryKey: [...IMPORTERS_KEY, importer?.id, "whoami"],
    queryFn: async () => (await apiRequest("POST", `/api/stories/importers/${importer!.id}/whoami`)).json(),
    enabled: Boolean(importer?.serviceUrl),
    refetchOnWindowFocus: true,
    // Keep asking until the login lands.
    refetchInterval: (q) => (q.state.data?.reachable && !q.state.data.loggedInAs ? POLL_MS : false),
  });
  const loggedInAs = whoami.data?.loggedInAs ?? null;

  // Me's account: the one picked here, else the one the service is logged in as, else any.
  const meAccounts = setup?.meAccounts ?? [];
  const account =
    meAccounts.find((a) => a.id === pickedId) ??
    meAccounts.find((a) => loggedInAs && a.username.toLowerCase() === loggedInAs.toLowerCase()) ??
    meAccounts[0];

  const { data: jobs = [] } = useQuery<TrackingJob[]>({
    queryKey: queryKeys.socialAccounts.trackingJobs(account?.id ?? ""),
    enabled: Boolean(account),
    refetchInterval: (q) => (q.state.data?.some((j) => j.status === "queued" || j.status === "running") ? POLL_MS : false),
  });
  const latest = (kind: TrackingKind) => jobs.find((j) => j.kind === kind); // newest first
  const scanJob = latest("scan");
  const followsJob = latest("follows");

  // A finished follows scan brings in new Medium accounts: refresh the counts.
  useEffect(() => {
    if (followsJob?.status === "completed") {
      queryClient.invalidateQueries({ queryKey: STORIES_SETUP_KEY });
      if (account) queryClient.invalidateQueries({ queryKey: queryKeys.socialAccounts.detail(account.id) });
    }
  }, [followsJob?.status, account?.id]);
  const { data: accountDetail } = useQuery<SocialAccount>({ queryKey: queryKeys.socialAccounts.detail(account?.id ?? ""), enabled: followsJob?.status === "completed" });

  const ackInstall = useMutation({
    mutationFn: () => apiRequest("POST", "/api/stories/setup/state", { state: "started" }),
    onSuccess: () => {
      setInstallAcked(true);
      queryClient.invalidateQueries({ queryKey: STORIES_SETUP_KEY });
    },
  });
  // Opening the wizard pins it as started, so it stays in the menu once the service connects
  // (step 1 is skipped when an importer already exists, so its button may never be pressed).
  const setupState = setup?.state;
  const setupNeeded = setup?.needed;
  useEffect(() => {
    if (setupNeeded && setupState === null) ackInstall.mutate();
  }, [setupNeeded, setupState]);

  const complete = useMutation({
    mutationFn: () => apiRequest("POST", "/api/stories/setup/state", { state: "complete" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: STORIES_SETUP_KEY });
      toast({ title: "PRM-stories is set up" });
      navigate("/social-accounts/tracking");
    },
    onError: (error) => toast({ title: "Couldn't finish setup", description: errorText(error), variant: "destructive" }),
  });

  if (!setup || !importers) {
    return <div className="p-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
  }

  const done = [
    installAcked || setup.state !== null || Boolean(importer),
    // Reachable means the address and key work (a wrong key is refused).
    Boolean(importer?.serviceUrl && whoami.data?.reachable),
    Boolean(whoami.data?.reachable && loggedInAs),
    scanJob?.status === "completed",
    followsJob?.status === "completed",
    weeklyConfirmed || Boolean(importer?.trackingEnabled && setup.mediumDays === 7 && followsJob?.status === "completed"),
  ];
  const current = done.findIndex((d) => !d); // -1: all done, on to the last step
  const status = (i: number) => (current === -1 || i < current ? "done" : i === current ? "current" : "later");
  const checkWhoami = () => void whoami.refetch();

  return (
    <div className="container max-w-full md:max-w-3xl py-3 md:py-8 px-4 md:pl-12 space-y-4">
      <div className="mb-2">
        <h1 className="text-2xl font-semibold">Setup PRM-stories</h1>
        <p className="text-sm text-muted-foreground mt-1">
          PRM-stories is a small service on your home Windows machine that browses Instagram for PRM. Follow these steps to connect it.
        </p>
      </div>

      <Step n={1} title="Install PRM-stories" status={status(0)} summary="Installed.">
        <p>Ask Peter for the PRM-stories repo and run it on your home Windows machine. He'll give you its address and a key.</p>
        <Button onClick={() => ackInstall.mutate()} disabled={ackInstall.isPending} data-testid="button-setup-have-key">I have my address and key</Button>
      </Step>

      <Step n={2} title="Add your address and key" status={status(1)} summary={<>Connected to {importer?.serviceUrl}.</>}>
        <AddressStep importer={importer} whoami={whoami.data} checking={whoami.isFetching} onCheck={checkWhoami} />
      </Step>

      <Step n={3} title="Log in to Instagram" status={status(2)} summary={<>Logged in as @{loggedInAs}.</>}>
        {importer && <LoginStep importer={importer} checking={whoami.isFetching} onCheck={checkWhoami} />}
      </Step>

      <Step n={4} title="Add your account to Me" status={status(3)} summary={<>@{account?.username} belongs to Me and has been scanned.</>}>
        <MeAccountStep setup={setup} loggedInAs={loggedInAs} account={account} scanJob={scanJob} onLinked={setPickedId} />
      </Step>

      <Step
        n={5}
        title="Scan your followers & following"
        status={status(4)}
        summary={accountDetail ? <>{accountDetail.followersCount.toLocaleString()} followers, {accountDetail.followingCount.toLocaleString()} following.</> : "Scanned."}
      >
        {account && <FollowsStep account={account} job={followsJob} />}
      </Step>

      <Step n={6} title="Scan Medium accounts every 7 days" status={status(5)} summary={<WeeklySummary setup={setup} />}>
        {importer && <WeeklyStep setup={setup} importer={importer} onConfirmed={() => setWeeklyConfirmed(true)} />}
      </Step>

      {current === -1 && (
        <Card data-testid="setup-step-done">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><PartyPopper className="h-5 w-5 text-primary" /> You're all set</CardTitle>
            <CardDescription>PRM-stories will keep your accounts up to date. Schedules and run buttons live on Social Accounts → Tracking.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => complete.mutate()} disabled={complete.isPending} data-testid="button-setup-complete">Complete setup</Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
