import { strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { cleanupWdioSession, startWdioSession } from "@wdio/tauri-service";
import { reload } from "./board";

const target = fileURLToPath(new URL("../../../../target", import.meta.url));

async function listen(port: number) {
  const socket = createServer();
  await new Promise<void>((ready, reject) => {
    socket.once("error", reject).listen(port, "127.0.0.1", ready);
  });
  return socket;
}

/** A port that no other display gets while this process runs. */
export async function freePort(): Promise<number> {
  // An app that starts on a taken port runs without a driver, and its test then drives the window
  // of another display. So this process keeps the port that the system picks, and the app gets the
  // port at the same distance below it as in check-e2e.sh, which the system gives to nobody.
  const address = (await listen(0)).unref().address();
  if (!address || typeof address === "string") throw Error("Expected a port");
  const port = address.port - 30_000;
  // WebdriverIO asks the driver with fetch, which refuses some ports up to 10080.
  if (port <= 10_080) return freePort();
  try {
    const socket = await listen(port);
    await new Promise<void>((done) => socket.close(() => done()));
    return port;
  } catch (error) {
    // A program outside the tests can listen there.
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "EADDRINUSE"
    )
      return freePort();
    throw error;
  }
}

// Only a refused connection proves that the embedded driver has stopped listening.
async function requestDriver(url: string, method: "GET" | "DELETE") {
  try {
    const response = await fetch(url, { method });
    if (!response.ok)
      throw new Error(`WebDriver ${method} ${url}: ${response.status}`);
    return true;
  } catch (error) {
    const cause = error instanceof TypeError ? error.cause : undefined;
    if (cause instanceof Error && "code" in cause) {
      if (cause.code === "ECONNREFUSED") return false;
      // Closing the last window can break the connection before the reply arrives.
      if (cause.code === "UND_ERR_SOCKET" || cause.code === "ECONNRESET")
        return true;
    }
    throw error;
  }
}

export type DesktopWindow = {
  close(): Promise<void>;
  waitForExit(timeout?: number): Promise<void>;
};

export type Visit = (
  app: WebdriverIO.Browser,
  window: DesktopWindow,
) => Promise<void>;

/** Makes the folder of the app, because the app welcomes a new player when it is missing. */
export function makeProfile(data: string) {
  mkdirSync(join(data, "io.github.echo8134.zobrist.nightly"), {
    recursive: true,
  });
}

export async function withDesktopApp(
  data: string,
  visit: Visit,
  env: Record<string, string> = {},
  exit: "close window" | "wait for exit" | "terminate process" = "close window",
  player: "known" | "new" = "known",
  startArguments: string[] = [],
) {
  if (player === "known") makeProfile(data);
  const port = await freePort();
  const application = join(target, "debug", "zobrist-app");
  const stopSocket =
    exit === "terminate process" ? `zobrist-${randomUUID()}` : undefined;
  const session = await startWdioSession(
    {
      browserName: "tauri",
      "tauri:options": {
        application: stopSocket
          ? fileURLToPath(new URL("./supervise-app.py", import.meta.url))
          : application,
      },
      "wdio:tauriServiceOptions": {
        appArgs: stopSocket ? [stopSocket, application] : startArguments,
      },
    },
    {
      driverProvider: "embedded",
      embeddedPort: port,
      env: {
        ZOBRIST_TEST_PROFILE_ROOT: data,
        XDG_DATA_HOME: data,
        XDG_CACHE_HOME: join(data, "cache"),
        ...env,
      },
    },
  );
  session.options.connectionRetryCount = 0;
  const endpoint = `http://127.0.0.1:${port}`;
  const window: DesktopWindow = {
    async close() {
      await requestDriver(
        `${endpoint}/session/${session.sessionId}/window`,
        "DELETE",
      );
    },
    async waitForExit(timeout = 5000) {
      await session.waitUntil(
        async () => {
          if (await requestDriver(`${endpoint}/status`, "GET")) return false;
          // The app holds this lock until exit, including after its last window closes.
          const lock = spawnSync("flock", [
            "--nonblock",
            join(data, "io.github.echo8134.zobrist.nightly", "app.lock"),
            "true",
          ]);
          if (lock.error) throw lock.error;
          return lock.status === 0;
        },
        {
          timeout,
          interval: 25,
          timeoutMsg: "The app is still running after closing its window",
        },
      );
    },
  };
  const stop = async () => {
    try {
      if (stopSocket) {
        const socket = createConnection(`\0${stopSocket}`);
        strictEqual(
          await text(socket),
          "stopped\n",
          "Expected the desktop app and all its children to exit",
        );
      } else {
        if (exit === "close window") await window.close();
        await window.waitForExit();
      }
    } finally {
      await cleanupWdioSession(session);
    }
  };
  try {
    await session.switchToWindow("main");
    // The driver answers before the view listens to the window. An event sent now would get lost.
    await session.$("nav").waitForDisplayed();
    await visit(session, window);
  } catch (error) {
    // A test that stops halfway can leave an answer pending that the app waits for before it
    // exits. Report the reason why the test stopped, not that exit.
    await stop().catch(() => {});
    throw error;
  }
  await stop();
}

export function visitPage(
  work: string,
  page: string,
  visit: Visit,
  env: Record<string, string> = {},
) {
  return withDesktopApp(
    join(work, "data"),
    async (session, window) => {
      await session.$("nav").$(`aria/${page}`).click();
      await visit(session, window);
    },
    {
      ...env,
      XDG_CACHE_HOME: join(work, "cache"),
      ZOBRIST_TEST_BROWSER_DIR: join(
        work,
        "data",
        "io.github.echo8134.zobrist.nightly",
      ),
    },
  );
}

/**
 * Leaves only the Files tab, without a dialog, a menu or a choice that the window itself stores.
 * The sidebar is the exception: it starts open, because the tests measure the pages beside it.
 */
export async function startOver(app: WebdriverIO.Browser) {
  await app.execute(
    'localStorage.clear(); localStorage.setItem("zobrist.sidebarOpensAtStart", "true")',
  );
  // A reload drops dialogs, drafts and documents. Rust restores the open boards.
  await reload(app);
  // A restored board has no section tab until the player chooses a page.
  await app.$('header [role="tab"][aria-selected="true"]').waitForDisplayed();
  const boards = () => app.$$("header [data-board-tab]");
  const discard = () =>
    app.$(
      '//dialog[@aria-labelledby="close-message"]//button[normalize-space(.)="Discard"]',
    );
  for (let count = await boards().length; count > 0; count--) {
    await app
      .$('header [data-board-tab] + button[aria-label^="Close "]')
      .click();
    await app.waitUntil(
      async () =>
        (await boards().length) < count || (await discard().isExisting()),
    );
    if ((await boards().length) === count) await discard().click();
    await app.waitUntil(async () => (await boards().length) === count - 1);
  }
  const files = app.$('header [role="tab"][aria-label="Files"]');
  await app.waitUntil(
    async () =>
      (await app.$$('header [role="tab"]').length) === 1 &&
      (await files.getAttribute("aria-selected")) === "true" &&
      !(await app.$('dialog[open], [role="menu"]').isExisting()),
    {
      timeoutMsg: "Expected only the Files tab with no open dialog or menu",
    },
  );
}

/**
 * Starting an app takes longer than most checks, so the tests of a describe block that need no
 * restart and no profile of their own share one. `open` starts it for the first test, and it closes
 * after the last one. Every test finds only the Files tab, but files and settings stay.
 */
export function shareApp(open: (visit: Visit) => Promise<void>) {
  let app: WebdriverIO.Browser | undefined;
  let release = () => {};
  let closed: Promise<void> | undefined;
  after(async () => {
    release();
    await closed;
  });
  return async (check: (app: WebdriverIO.Browser) => Promise<void>) => {
    if (app) {
      await app.setWindowSize(1280, 800);
      await startOver(app);
    } else {
      app = await new Promise<WebdriverIO.Browser>((ready, reject) => {
        closed = open((session) => {
          ready(session);
          return new Promise((done) => {
            release = done;
          });
        });
        closed.catch(reject);
      });
    }
    await check(app);
  };
}
