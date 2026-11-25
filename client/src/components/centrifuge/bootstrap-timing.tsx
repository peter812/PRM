import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { BootstrapTiming } from "@shared/centrifuge-status";

const LOOP_LABELS: Array<[keyof BootstrapTiming["loop"], string]> = [
  ["waitingForUploads", "Waiting for image prep"],
  ["committing", "Writing accounts (DB transaction)"],
  ["drainingOutbox", "Pushing outbox to Centrifuge"],
  ["readingPages", "Reading account pages"],
];

const PHASE_LABELS: Array<[keyof BootstrapTiming["phases"], string]> = [
  ["s3Read", "Read image from PRM-S3"],
  ["uploadIntent", "Upload-intent call"],
  ["uploadPut", "PUT to Centrifuge store"],
  ["transferQueue", "Wait for a transfer slot"],
  ["postRows", "Read post rows"],
  ["accountChecks", "Account checks and pictures"],
  ["centrifugeLookup", "Look up on Centrifuge"],
];

function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function bytes(n: number): string {
  if (n < 1e6) return `${(n / 1e3).toFixed(0)} KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

/** Where the bootstrap's step 2 spends its time (server/centrifuge/bootstrap-stats.ts). */
export function BootstrapTimingPanel({ timing, running }: { timing: BootstrapTiming; running: boolean }) {
  const [open, setOpen] = useState(true);
  const t = timing;
  const loopSum = LOOP_LABELS.reduce((n, [k]) => n + t.loop[k], 0);
  const other = Math.max(0, t.elapsedMs - loopSum);
  const pct = (ms: number) => (t.elapsedMs > 0 ? (ms / t.elapsedMs) * 100 : 0);
  const pool = t.now.dbPool;

  return (
    <div className="rounded-md border bg-muted/30 p-2 text-xs" data-testid="section-bootstrap-timing">
      <button
        type="button"
        className="flex w-full items-center gap-1 font-medium"
        onClick={() => setOpen((o) => !o)}
        data-testid="button-bootstrap-timing-toggle"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        Timing {running ? "(this run, live)" : "(last run)"} · {duration(t.elapsedMs)}
      </button>

      {open && (
        <div className="mt-2 space-y-3">
          <p className="font-medium" data-testid="text-bootstrap-timing-hint">
            {t.hint}
          </p>

          <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
            <Stat
              label={`Accounts/min (last ${t.rates.windowSec}s)`}
              value={t.rates.accountsPerMin}
              sub={`avg ${t.rates.overallAccountsPerMin}`}
            />
            <Stat label="Images/s" value={t.rates.imagesPerSec} sub={`avg ${t.rates.overallImagesPerSec}`} />
            <Stat label="Read from PRM-S3" value={`${t.rates.readMbps} Mbit/s`} sub={bytes(t.totals.bytesRead)} />
            <Stat label="Uploaded" value={`${t.rates.uploadMbps} Mbit/s`} sub={bytes(t.totals.bytesPut)} />
          </div>

          {running && (
            <div className="text-muted-foreground">
              Now: {t.now.transfersActive}/{t.now.transferLimit} transfers active, {t.now.transfersQueued} queued ·{" "}
              {t.now.accountsPreparing}/{t.now.accountsAhead} accounts preparing · DB pool {pool.total - pool.idle}/
              {pool.max ?? "?"} busy, {pool.waiting} waiting
            </div>
          )}

          <div>
            <div className="mb-1 font-medium">Commit loop (one at a time, so this is where the run's time goes)</div>
            <div className="space-y-1">
              {[
                ...LOOP_LABELS.map(([k, label]) => [label, t.loop[k]] as const),
                ["Other (progress, stop)", other] as const,
              ].map(([label, ms]) => (
                <div key={label} className="flex items-center gap-2">
                  <div className="w-36 shrink-0 truncate sm:w-56">{label}</div>
                  <div className="h-2 flex-1 overflow-hidden rounded bg-muted">
                    <div className="h-full bg-primary" style={{ width: `${Math.min(100, pct(ms))}%` }} />
                  </div>
                  <div className="w-28 shrink-0 text-right tabular-nums">
                    {pct(ms).toFixed(0)}% · {duration(ms)}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-1 font-medium">Per item (many run at once, so totals add up to more than the run)</div>
            <table className="w-full tabular-nums">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="text-left font-normal">Step</th>
                  <th className="text-right font-normal">Count</th>
                  <th className="text-right font-normal">Avg</th>
                  <th className="text-right font-normal">Max</th>
                  <th className="text-right font-normal">Total</th>
                </tr>
              </thead>
              <tbody>
                {PHASE_LABELS.map(([k, label]) => {
                  const p = t.phases[k];
                  return (
                    <tr key={k}>
                      <td>{label}</td>
                      <td className="text-right">{p.count.toLocaleString()}</td>
                      <td className="text-right">{duration(p.avgMs)}</td>
                      <td className="text-right">{duration(p.maxMs)}</td>
                      <td className="text-right">{duration(p.totalMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="text-muted-foreground">
            {t.totals.accounts.toLocaleString()} accounts sent · {t.totals.images.toLocaleString()} images (
            {t.totals.imagesUploaded.toLocaleString()} uploaded, {t.totals.imagesAlreadyThere.toLocaleString()} already
            on Centrifuge, {t.totals.imagesFailed.toLocaleString()} failed)
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return (
    <div>
      <div className="text-muted-foreground">{label}</div>
      <div className="text-sm font-medium tabular-nums">{value}</div>
      {sub && <div className="text-muted-foreground">{sub}</div>}
    </div>
  );
}
