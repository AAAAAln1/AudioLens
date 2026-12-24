import base from "../../playwright.config";
import path from "node:path";

// 4173 被占用时的补测。原端口的独立验收仍须另跑。
export default {
  ...base,
  testDir: path.resolve("tests/e2e"),
  use: { ...base.use, baseURL: "http://127.0.0.1:46173" },
  webServer: {
    ...base.webServer,
    command: "npm.cmd run preview -- --port 46173",
    cwd: process.cwd(),
    url: "http://127.0.0.1:46173",
  },
};
