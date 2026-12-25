import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { browser } from "@wdio/globals";
import type { TauriCapabilities } from "@wdio/tauri-service";
import { makeProfile, startOver } from "./e2e/desktop-session";
import { startGameExports } from "./e2e/game-export";
import { removeFolder } from "./e2e/remove-folder";

let exportsServer: Server | undefined;

const target = fileURLToPath(new URL("../../../target", import.meta.url));

const data = `${target}/e2e/data/${process.pid}`;

// Runners that work side by side must not share the cache of the app.
const cache = `${target}/e2e/cache/${process.pid}`;

const app: TauriCapabilities = {
  browserName: "tauri",
  "tauri:options": { application: `${target}/debug/zobrist-app` },
};

export const config: WebdriverIO.Config = {
  runner: "local",
  runnerEnv: { ZOBRIST_TEST_DATA: data },
  onPrepare: async () => {
    makeProfile(data);
    exportsServer = await startGameExports();
  },
  // The caller provides the display. Without this line the runner would start one of its own.
  autoXvfb: false,
  specs: ["./e2e/*.e2e.ts"],
  // The service starts one app for the whole run, so the spec files use it one after the other.
  maxInstances: 1,
  // Mocha fails the spec on setup errors. WebdriverIO only logs a failed before hook.
  mochaOpts: {
    // Every check has a limit of its own, so this one only ends a test that hangs. A test that
    // needs longer takes `.timeout()` after `it()`: WebdriverIO reads the limit before it calls
    // the test, so `this.timeout()` inside the test comes too late.
    timeout: 30_000,
    rootHooks: {
      async beforeAll() {
        await browser.switchToWindow("main");
        await startOver(browser);
      },
    },
  },
  onComplete: (_exitCode, _config, _capabilities, results) => {
    exportsServer?.close();
    removeFolder(data);
    removeFolder(cache);
    // WebdriverIO treats an empty shard as a successful run.
    if (results.finished === 0) throw new Error("No desktop specs ran");
  },
  framework: "mocha",
  reporters: ["spec"],
  logLevel: "warn",
  capabilities: [app],
  services: [
    [
      "@wdio/tauri-service",
      {
        // The app under test keeps its data out of the home directory.
        env: {
          ZOBRIST_TEST_PROFILE_ROOT: data,
          XDG_DATA_HOME: data,
          XDG_CACHE_HOME: cache,
        },
      },
    ],
  ],
};
