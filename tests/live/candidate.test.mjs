import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPreview, freezeCandidate, listFiles, missingSurfaceInputs } from "../../scripts/live/candidate.mjs";

test("preview copies a dist into a new directory and remains UNVERIFIED", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "audiolens-live-preview-"));
  const dist = path.join(temporary, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(dist, "assets", "app.js"), "console.log('test');");
  const output = createPreview({ dist, outputDirectory: path.join(temporary, "out"), runId: "test-run" });
  assert.equal(output.status, "UNVERIFIED");
  assert.equal(fs.existsSync(path.join(output.outputDirectory, "web-preview", "index.html")), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output.outputDirectory, "WEB_PREVIEW.json"))).status, "UNVERIFIED");
  assert.throws(() => createPreview({ dist, outputDirectory: output.outputDirectory }), /拒绝覆盖/);
});

test("candidate freeze is deterministic and inventories all surfaces", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "audiolens-live-candidate-"));
  const surfaces = ["W", "N", "D", "C", "R"].map((id) => {
    const directory = path.join(temporary, id);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, `${id}.txt`), id);
    return { id, directory, status: "UNVERIFIED" };
  });
  const requirements = path.join(temporary, "requirements.json");
  const matrix = path.join(temporary, "matrix.json");
  const budget = path.join(temporary, "budget.json");
  for (const file of [requirements, matrix, budget]) fs.writeFileSync(file, "{}");
  const input = {
    manifest: { specHash: "spec", sourceHash: "source" },
    requirements,
    matrix,
    budget,
    sourceEntries: [["a", "b"]],
    surfaces,
  };
  const first = freezeCandidate(input);
  const second = freezeCandidate(input);
  assert.equal(first.candidateId, second.candidateId);
  assert.equal(first.files.length, 5);
  assert.deepEqual(
    listFiles(surfaces[0].directory).map((file) => file.path),
    ["W.txt"],
  );
  assert.equal(missingSurfaceInputs(surfaces).length, 0);
});

test("missing surface input is reported instead of accepted", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "audiolens-live-missing-"));
  const surfaces = ["W", "N", "D", "C", "R"].map((id) => ({ id, directory: path.join(temporary, id) }));
  fs.mkdirSync(surfaces[0].directory, { recursive: true });
  fs.writeFileSync(path.join(surfaces[0].directory, "index.html"), "ok");
  assert.deepEqual(
    missingSurfaceInputs(surfaces).map((surface) => surface.id),
    ["N", "D", "C", "R"],
  );
});
