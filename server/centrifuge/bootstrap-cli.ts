import "dotenv/config";
import { runBootstrap } from "./bootstrap";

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

const steps = parseSteps(process.argv.slice(2));
runBootstrap({ steps })
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[centrifuge:bootstrap] failed:", err);
    process.exit(1);
  });
