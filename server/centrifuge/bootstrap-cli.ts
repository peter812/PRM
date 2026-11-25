import "dotenv/config";
import { BootstrapBusyError, runBootstrap, type StepResult } from "./bootstrap";
import { centrifugeConfigSource, centrifugeEnabled } from "./config";
import { getHandshake } from "./handshake";
import { loadCentrifugeSettings } from "./settings";

function parseSteps(argv: string[]): number[] | undefined {
  const idx = argv.indexOf("--steps");
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  const raw = argv[idx + 1];
  const steps = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return steps.length > 0 ? steps : undefined;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  // Most installs configure Centrifuge on the Settings page, not in the environment.
  if (centrifugeConfigSource() === "settings") await loadCentrifugeSettings();
  if (!centrifugeEnabled()) {
    console.error("Centrifuge is disabled");
    return 1;
  }
  try {
    if (!(await getHandshake(true))) throw new Error("no handshake");
  } catch (err) {
    console.error(`[centrifuge:bootstrap] handshake failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  // First Ctrl+C stops after the current account (its place is saved); a second one quits at once.
  let stopRequested = false;
  process.on("SIGINT", () => {
    if (stopRequested) process.exit(130);
    stopRequested = true;
    console.log("[centrifuge:bootstrap] stopping after the current account (Ctrl+C again to quit now)");
  });

  let results: StepResult[];
  try {
    results = await runBootstrap({
      steps: parseSteps(argv),
      restart: argv.includes("--restart"),
      shouldStop: () => stopRequested,
    });
  } catch (err) {
    if (err instanceof BootstrapBusyError) {
      console.error(`[centrifuge:bootstrap] ${err.message}. Stop it in Settings → Centrifuge, or wait for it to finish.`);
      return 1;
    }
    throw err;
  }
  for (const r of results) {
    console.log(
      `step ${r.step}: ${r.done} done, ${r.skipped} skipped, ${r.failed} failed${r.notes.length ? ` (${r.notes.join(", ")})` : ""}`,
    );
  }
  if (results.some((r) => r.stopped)) console.log("stopped: run the same command again to carry on");
  return results.some((r) => r.failed > 0) ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("[centrifuge:bootstrap] failed:", err);
    process.exit(1);
  });
