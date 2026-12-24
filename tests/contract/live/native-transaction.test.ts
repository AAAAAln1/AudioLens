import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { controls } from "../../../src/core/live/parameters";
import { Transactions, type Command } from "../../../src/core/live/protocol";

const root = resolve(import.meta.dirname, "../../../");
describe("F01 live native contract", () => {
  it("checks the versioned dictionaries and schemas generated from the shared TS source", () => {
    for (const file of [
      "parameters.v1.json",
      "errors.v1.json",
      "command.schema.json",
      "prepare.schema.json",
      "applied.schema.json",
      "event.schema.json",
      "openapi.v1.json",
      "samples.v1.json",
    ]) {
      expect(existsSync(resolve(root, "contracts/live", file))).toBe(true);
    }
    const dictionary = JSON.parse(readFileSync(resolve(root, "contracts/live/parameters.v1.json"), "utf8"));
    expect(dictionary.version).toBe(1);
    expect(dictionary.parameters).toEqual(
      controls.map(({ name, ...param }) => {
        expect(name.length).toBeGreaterThan(0);
        return param;
      }),
    );
    expect(dictionary.parameters.find((item: { id: string }) => item.id === "input.gainDb")).toMatchObject({
      min: -24,
      max: 24,
      unit: "dB",
    });
  });

  it("declares accepted preparation separately from applied audio-block acknowledgement", async () => {
    const samples = JSON.parse(readFileSync(resolve(root, "contracts/live/samples.v1.json"), "utf8"));
    expect(samples.prepare.response.status).toBe("accepted");
    expect(samples.apply.response.status).toBe("applied");
    expect(samples.apply.response.appliedFrame).toBe("48000");
    expect(samples.prepare.response).not.toHaveProperty("revision");
    const command = samples.prepare.request as Command;
    const tx = new Transactions(command.sessionId, command.epoch, 48000, "mic1");
    tx.revision = command.baseRevision;
    const applied = await tx.submit(command, async () => samples.apply.request.audioBlockFrame);
    expect(applied).toEqual(samples.apply.response);
  });
});
