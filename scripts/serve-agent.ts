import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isCustomModel } from "../src/core/llm/models";
import { preview } from "vite";
import { localAgentPlugin } from "./agent-local";

const { values } = parseArgs({ options: { verify: { type: "boolean" }, model: { type: "string", multiple: true } } });
const model = values.model?.[0];
if (values.verify ? values.model?.length !== 1 || !isCustomModel(model) : values.model !== undefined) {
  throw new Error("在线验证需要同时指定 --verify --model custom:<UUID>");
}

const host = "127.0.0.1";
const port = 4175;
const origin = `http://${host}:${port}`;
const html = readFileSync("dist-product/index.html", "utf8");

await preview({
  configFile: false,
  envFile: false,
  preview: { host, port, strictPort: true, cors: false },
  build: { outDir: "dist-product" },
  plugins: [localAgentPlugin({ dedicated: { origin, html } })],
});
if (values.verify && model) {
  const { checkOnline } = await import("./check-agent");
  const verified = await checkOnline(false, ["--model", model, "--port", String(port)]);
  process.stdout.write(verified ? "模型已返回有效的中文听辨建议。\n" : "模型未通过在线检查，本地技能仍可使用。\n");
}
