import fs from "node:fs";
import { recomputeT14 } from "../../../scripts/live/judges/t14.mjs";

try {
  const evidence = JSON.parse(fs.readFileSync(0, "utf8"));
  const result = recomputeT14(evidence);
  process.stdout.write(JSON.stringify(result));
  process.exitCode = result.pass ? 0 : 1;
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
