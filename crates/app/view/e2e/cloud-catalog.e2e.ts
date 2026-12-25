import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { cleanupWdioSession, startWdioSession } from "@wdio/tauri-service";
import { accountServer, browserAddress, sessionToken } from "./account-server";
import { expectMove, play, showBoardTile } from "./board";
import { freePort, makeProfile, withDesktopApp } from "./desktop-session";
import { expectText } from "./expect-text";
import { nativeKey } from "./native-key";
import { nativeClick, resizeUnderPointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { listed, tile, title } from "./tiles";

const code = "synthetic-preview-code-0123456789abcdef";
const start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const afterE5 = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2";
const afterNf3 =
  "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2";
const panelSelector =
  'main[data-game]:not([hidden]) section[aria-label="Zobrist Cloud database"]';

const panel = (app: WebdriverIO.Browser) => app.$(panelSelector);
const named = (name: string) =>
  `.//button[contains(@aria-label, "${name}") or contains(., "${name}")]`;
/** The Cloud button stands directly after the split button of the databases. */
const cloudButton = (app: WebdriverIO.Browser) =>
  app
    .$("main[data-game]:not([hidden])")
    .$('.//button[@aria-label="Database options"]/following::button[1]');
const cloudOptions = (app: WebdriverIO.Browser) =>
  app.$('main[data-game]:not([hidden]) button[aria-label="Cloud options"]');
const cloudMenu = (app: WebdriverIO.Browser) =>
  app.$('[role="menu"][aria-label="Cloud options"]');
const engineMenu = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) [role="menu"][aria-label="Engine options"]');

const accountCollections = [
  { id: "alpha", name: "Alpha Games", description: "Synthetic" },
  { id: "beta", name: "Beta Games" },
  { id: "archive", name: "Zobrist Complete" },
  { id: "gamma", name: "Gamma Games (Planned)" },
];

/** A synthetic account. It records each position as "collection FEN" and each game that the app asks for. */
function syntheticCloud(
  collections: readonly object[] = accountCollections,
  granted: Promise<void> = Promise.resolve(),
  account?: ReturnType<typeof accountServer>,
) {
  const positions: string[] = [];
  const fetched: string[] = [];
  const revoked = new Set<string>();
  const server = createServer(async (request, response) => {
    if (await account?.handle(request, response)) return;
    const allowed = account ? account.isOpen() && sessionToken : code;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const [, searched] =
      /^\/api\/collections\/(\w+)\/position$/.exec(url.pathname) ?? [];
    if (request.headers.authorization !== `Bearer ${allowed}`)
      response.writeHead(401).end();
    else if (url.pathname === "/api/me")
      void granted.then(() =>
        response.end(JSON.stringify({ id: "synthetic-player", collections })),
      );
    else if (searched) {
      const fen = url.searchParams.get("fen") ?? "";
      positions.push(`${searched} ${fen}`);
      if (revoked.has(searched)) {
        response.writeHead(404).end('{"error":"Collection not found."}');
        return;
      }
      const san = fen === afterNf3 ? "Nc6" : "Nf3";
      response.end(
        JSON.stringify({
          fen,
          total: 1,
          moves: [{ san, games: 1, white: 1, draws: 0, black: 0 }],
          games: [
            {
              number: 7,
              white: "Ada",
              black: "Ben",
              result: "1-0",
              event: "Synthetic Open",
              year: 2001,
              ply: 3,
            },
          ],
        }),
      );
    } else if (url.pathname.startsWith("/api/collections/alpha/games/")) {
      fetched.push(url.pathname);
      response.end(
        JSON.stringify({
          pgn: '[White "Ada"]\n[Black "Ben"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0\n',
        }),
      );
    } else response.writeHead(404).end();
  });
  /** A search leaves after 350 ms, so a position sent too early would have arrived by then. */
  const expectPositions = async (
    app: WebdriverIO.Browser,
    expected: string[],
  ) => {
    await app.pause(550);
    expect(positions).toEqual(expected);
  };
  return { server, positions, fetched, revoked, expectPositions };
}

async function withSyntheticCloud(
  work: string,
  { server }: ReturnType<typeof syntheticCloud>,
  visit: (app: WebdriverIO.Browser) => Promise<void>,
) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("Missing test port");
    await withCloudApp(work, `http://127.0.0.1:${address.port}`, visit);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

/** The app takes the code from its standard input, which the driver leaves empty. */
async function withCloudApp(
  work: string,
  origin: string,
  visit: (app: WebdriverIO.Browser) => Promise<void>,
) {
  const codeFile = join(work, "code");
  writeFileSync(codeFile, `${code}\n`);
  const launcher = join(work, "launch");
  writeFileSync(
    launcher,
    '#!/bin/sh\nexec "$ZOBRIST_TEST_APP" "$@" <"$ZOBRIST_TEST_CODE_FILE"\n',
    { mode: 0o755 },
  );
  const data = join(work, "data");
  makeProfile(data);
  const session = await startWdioSession(
    {
      browserName: "tauri",
      "tauri:options": { application: launcher },
      "wdio:tauriServiceOptions": { appArgs: [] },
    },
    {
      driverProvider: "embedded",
      embeddedPort: await freePort(),
      env: {
        ZOBRIST_TEST_APP: fileURLToPath(
          new URL("../../../../target/debug/zobrist-app", import.meta.url),
        ),
        ZOBRIST_TEST_CODE_FILE: codeFile,
        ZOBRIST_CLOUD_ORIGIN: origin,
        ZOBRIST_TEST_BROWSER_DIR: work,
        ZOBRIST_TEST_PROFILE_ROOT: data,
        XDG_DATA_HOME: data,
        XDG_CACHE_HOME: join(work, "cache"),
      },
    },
  );
  session.options.connectionRetryCount = 0;
  try {
    await session.switchToWindow("main");
    await visit(session);
  } finally {
    await cleanupWdioSession(session);
  }
}

async function openAtNf3(app: WebdriverIO.Browser) {
  await app.setWindowSize(1280, 800);
  await app.$("header").$("aria/New board").click();
  await play(app, "e2", "e4", "e4");
  await play(app, "e7", "e5", "e5");
  await play(app, "g1", "f3", "Nf3");
  await play(app, "b8", "c6", "Nc6");
  await app.keys("ArrowLeft");
  await expectMove(app, "Nf3");
}

async function keepAnalysis(app: WebdriverIO.Browser) {
  await openAtNf3(app);
  await showBoardTile("Engine", app);
  const kept = [
    app.$("main[data-game]:not([hidden]) cg-board"),
    tile("Engine", app).$('section[aria-label="Engine analysis"]'),
  ];
  for (const element of kept)
    await app.execute(
      'arguments[0].dataset.kept = "yes"',
      await element.getElement(),
    );
  return kept;
}

const cloudGames = (app: WebdriverIO.Browser) =>
  panel(app).$('table[aria-label="Zobrist Cloud games"]');

describe("the Cloud panel of a board", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "zobrist-cloud-"));
  });
  afterEach(() => removeFolder(work));

  it("searches the board position only in a chosen collection and keeps the analysis open", async () => {
    const cloud = syntheticCloud();
    await withSyntheticCloud(work, cloud, async (app) => {
      const kept = await keepAnalysis(app);
      const expectPositions = (expected: string[]) =>
        cloud.expectPositions(app, expected);
      const expectFits = async () =>
        expect(
          await app.execute(
            "return arguments[0].scrollWidth <= arguments[0].clientWidth",
            await panel(app).getElement(),
          ),
        ).toBe(true);

      await app
        .$(
          'main[data-game]:not([hidden]) button[aria-label="Database options"]',
        )
        .click();
      const options = app.$('[role="menu"][aria-label="Database options"]');
      await expect(
        options.$("button=Choose comparison sources…"),
      ).toBeDisplayed();
      await expect(options.$("button=Lichess Masters")).not.toExist();
      await expect(options.$("button=Lichess Online")).not.toExist();
      await expect(options.$("button=Zobrist Cloud")).not.toExist();
      await app.keys("Escape");

      await cloudOptions(app).click();
      await expect(cloudMenu(app).$("button=Alpha Games")).toBeEnabled();
      await expect(cloudOptions(app)).not.toHaveAttribute("title");
      expect(await listed(app)).toEqual([
        "Alpha Games",
        "Beta Games",
        "Zobrist Complete",
        "Gamma Games (Planned)",
        "---",
        "Lichess Masters",
        "Lichess Online",
      ]);
      await expect(
        cloudMenu(app).$("button=Gamma Games (Planned)"),
      ).toBeDisabled();
      await expectPositions([]);
      await app.keys("Escape");
      await expect(cloudMenu(app)).not.toExist();
      await expect(cloudOptions(app)).toBeFocused();
      await expect(panel(app)).not.toExist();
      await expectPositions([]);
      await expectMove(app, "Nf3");
      for (const element of kept)
        await expect(element).toHaveAttribute("data-kept", "yes");

      await cloudOptions(app).click();
      await cloudMenu(app).$("button=Alpha Games").click();
      await expect(
        panel(app).$('button[aria-label="Play Nc6"]'),
      ).toBeDisplayed();
      await expect(cloudGames(app)).toHaveText(
        /Ada[\s\S]*1-0[\s\S]*2001[\s\S]*Synthetic Open/,
      );
      const about = panel(app).$('button[aria-label="About this collection"]');
      const description = panel(app).$("p[popover]");
      await about.click();
      await expect(description).toBeDisplayed();
      await expect(description).toHaveText("Synthetic");
      // WebKitGTK 2.54.3 leaves a popover open after the Escape of the driver.
      nativeKey("escape");
      await expect(description).not.toBeDisplayed();
      await expect(about).toBeFocused();
      await app
        .$('main:not([hidden]) button[aria-label^="Maximize Database"]')
        .click();
      await about.click();
      nativeKey("escape");
      await expect(description).not.toBeDisplayed();
      await expect(about).toBeFocused();
      nativeKey("enter");
      await expect(description).toBeDisplayed();
      nativeKey("escape");
      await expect(description).not.toBeDisplayed();
      await app
        .$('main:not([hidden]) button[aria-label^="Restore Database"]')
        .click();
      await expectMove(app, "Nf3");
      await expectPositions([`alpha ${afterNf3}`]);
      await panel(app).$('button[aria-label="Games"]').click();
      await expect(panel(app).$('button[aria-label="Play Nc6"]')).not.toExist();
      await expect(cloudGames(app)).toHaveText(/Ada[\s\S]*Synthetic Open/);
      await panel(app).$('button[aria-label="Moves"]').click();

      await tile("Notation", app).$("ol").$("button=e5").click();
      await expectMove(app, "e5");
      await expect(
        panel(app).$('button[aria-label="Play Nf3"]'),
      ).toBeDisplayed();
      await expectPositions([`alpha ${afterNf3}`, `alpha ${afterE5}`]);

      await app.setWindowSize(640, 720);
      await expectFits();
      await expect(cloudGames(app)).toBeDisplayed();
      await panel(app).$('button[aria-label="Back to collections"]').click();
      await expect(panel(app).$(named("Beta Games"))).toBeEnabled();
      await expectFits();
      await app.setWindowSize(1280, 800);
      await expect(panel(app).$(named("Alpha Games"))).toBeEnabled();
      await expect(panel(app).$(named("Gamma Games (Planned)"))).toBeDisabled();
      const opened = (count: number) =>
        app.waitUntil(
          () =>
            readFileSync(join(work, "browser-addresses"), "utf8").split("\n")
              .length ===
            count + 1,
        );
      await panel(app).$("a=Lumbra’s Gigabase").click();
      // Rust answers requests side by side, so a second link could overtake this one.
      await opened(1);
      await panel(app).$("a=CC BY-NC 4.0").click();
      await opened(2);
      expect(readFileSync(join(work, "browser-addresses"), "utf8")).toBe(
        "https://lumbrasgigabase.com/\nhttps://creativecommons.org/licenses/by-nc/4.0/\n",
      );
      await expectPositions([`alpha ${afterNf3}`, `alpha ${afterE5}`]);

      for (const element of kept)
        await expect(element).toHaveAttribute("data-kept", "yes");
    });
  }).timeout(120000);

  it("reuses the board's choice, compares it and opens the game at its matching move", async () => {
    const cloud = syntheticCloud();
    const { positions, fetched } = cloud;
    await withSyntheticCloud(work, cloud, async (app) => {
      const kept = await keepAnalysis(app);
      const expectPositions = (expected: string[]) =>
        cloud.expectPositions(app, expected);
      await tile("Notation", app).$("ol").$("button=e5").click();
      await expectMove(app, "e5");
      await cloudOptions(app).click();
      await cloudMenu(app).$("button=Alpha Games").click();
      await expect(
        panel(app).$('button[aria-label="Play Nf3"]'),
      ).toBeDisplayed();
      await cloudButton(app).click();
      await expect(panel(app)).not.toExist();
      const sent = [`alpha ${afterE5}`];
      await tile("Notation", app).$("ol").$("button=Nf3").click();
      await expectMove(app, "Nf3");
      await expectPositions(sent);

      await expect(cloudButton(app)).toHaveAttribute(
        "title",
        "Search this position in Alpha Games",
      );
      await cloudButton(app).click();
      await expect(
        panel(app).$('button[aria-label="Play Nc6"]'),
      ).toBeDisplayed();
      await expect(app.$$(panelSelector)).toBeElementsArrayOfSize(1);
      await expectPositions([...sent, `alpha ${afterNf3}`]);
      for (const element of kept)
        await expect(element).toHaveAttribute("data-kept", "yes");

      await app
        .$('main[data-game]:not([hidden]) button[aria-label="Compare"]')
        .click();
      const comparison = app.$(
        'main[data-game]:not([hidden]) section[aria-label="Database comparison"]',
      );
      await comparison
        .$('button[aria-label="Choose comparison sources"]')
        .click();
      const source = (name: string) =>
        comparison.$(`.//label[contains(., "${name}")]//input`);
      await expect(source("Gamma Games (Planned)")).toBeDisabled();
      await source("Alpha Games").click();
      await app.keys("Escape");
      await expect(
        comparison.$('button[aria-label="Play Nc6"]'),
      ).toBeDisplayed();
      await expect(app.$$(panelSelector)).toBeElementsArrayOfSize(1);

      await panel(app).$('button[aria-label="Back to collections"]').click();
      await panel(app).$(named("Alpha Games")).click();
      await expect(
        panel(app).$('button[aria-label="Play Nc6"]'),
      ).toBeDisplayed();
      const searched = [...positions];
      expect(fetched).toEqual([]);
      await nativeClick(
        app,
        cloudGames(app).$('button[aria-label^="Select Ada"]'),
        "double",
      );
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        2,
      );
      await expectText(
        () => app.$('header [data-board-tab][aria-selected="true"]'),
        "Ada - Ben",
      );
      await expectText(
        () => app.$('main:not([hidden]) ol button[aria-current="true"]'),
        "Nf3",
      );
      expect(fetched).toEqual(["/api/collections/alpha/games/7"]);
      await expectPositions(searched);

      await app.$("header").$("aria/New board").click();
      await expect(panel(app)).not.toExist();
      await expect(cloudButton(app)).toHaveAttribute(
        "title",
        "Search this position in Zobrist Complete",
      );
      await expectPositions(searched);
      await cloudButton(app).click();
      await expect(
        panel(app).$('button[aria-label="Play Nf3"]'),
      ).toBeDisplayed();
      await expect(app.$$(panelSelector)).toBeElementsArrayOfSize(1);
      await expectPositions([...searched, `archive ${start}`]);
    });
  });

  it("searches Zobrist Complete in one click and asks again after a revoked choice", async () => {
    const cloud = syntheticCloud();
    await withSyntheticCloud(work, cloud, async (app) => {
      await openAtNf3(app);
      const board = app.$("main[data-game]:not([hidden]) cg-board");
      await app.execute(
        'arguments[0].dataset.kept = "yes"',
        await board.getElement(),
      );
      await expect(cloudButton(app)).toHaveAttribute(
        "title",
        "Connect to Zobrist Cloud and search this position",
      );
      await cloud.expectPositions(app, []);

      await nativeClick(app, cloudButton(app));
      await expect(
        panel(app).$('button[aria-label="Play Nc6"]'),
      ).toBeDisplayed();
      await expect(panel(app).$("strong")).toHaveText("Zobrist Complete");
      const complete = `archive ${afterNf3}`;
      await cloud.expectPositions(app, [complete]);
      await expectMove(app, "Nf3");
      await expect(board).toHaveAttribute("data-kept", "yes");

      await cloudButton(app).click();
      await expect(panel(app)).not.toExist();
      await expect(cloudButton(app)).toHaveAttribute(
        "title",
        "Search this position in Zobrist Complete",
      );
      for (const width of [640, 1280]) {
        await resizeUnderPointer(app, width, 800);
        await cloudOptions(app).click();
        await expect(
          cloudMenu(app).$("button=Zobrist Complete"),
        ).toHaveAttribute("aria-checked", "true");
        expect(
          await app.execute(
            `const { left, right } = arguments[0].getBoundingClientRect();
             const page = arguments[0].closest("main").getBoundingClientRect();
             return left >= page.left && right <= page.right;`,
            await cloudMenu(app).getElement(),
          ),
        ).toBe(true);
        nativeKey("escape");
        await expect(cloudMenu(app)).not.toExist();
      }
      await cloud.expectPositions(app, [complete]);

      await cloudOptions(app).click();
      await expect(cloudMenu(app)).toBeDisplayed();
      nativeKey("down");
      await expect(cloudMenu(app).$("button=Alpha Games")).toBeFocused();
      nativeKey("enter");
      await expect(panel(app).$("strong")).toHaveText("Alpha Games");
      await expect(
        panel(app).$('button[aria-label="Play Nc6"]'),
      ).toBeDisplayed();
      const alpha = `alpha ${afterNf3}`;
      await cloud.expectPositions(app, [complete, alpha]);

      cloud.revoked.add("alpha");
      await tile("Notation", app).$("ol").$("button=e5").click();
      await expectMove(app, "e5");
      await expect(panel(app).$('[role="alert"]')).toHaveText(
        "This collection is no longer available.",
      );
      const revoked = [complete, alpha, `alpha ${afterE5}`];
      await cloud.expectPositions(app, revoked);
      await cloudButton(app).click();
      await expect(panel(app)).not.toExist();

      await cloudButton(app).click();
      await expect(cloudMenu(app).$("button=Zobrist Complete")).toBeEnabled();
      await expect(cloudMenu(app).$("button=Alpha Games")).not.toExist();
      await expect(panel(app)).not.toExist();
      await cloud.expectPositions(app, revoked);
      await cloudMenu(app).$("button=Zobrist Complete").click();
      await expect(
        panel(app).$('button[aria-label="Play Nf3"]'),
      ).toBeDisplayed();
      await cloud.expectPositions(app, [...revoked, `archive ${afterE5}`]);
    });
  }).timeout(120000);

  it("opens engine options directly after inspecting Cloud with the pointer", async () => {
    const cloud = syntheticCloud();
    await withSyntheticCloud(work, cloud, async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/New board").click();
      await nativeClick(app, cloudOptions(app));
      await expect(cloudMenu(app).$("button=Engine options…")).not.toExist();
      await nativeClick(app, title("Engine options", app));
      await expect(engineMenu(app).$("button=Lichess Engine")).toBeEnabled();
      await expect(engineMenu(app).$("button=Add engine…")).toBeEnabled();
      await expect(cloudMenu(app)).not.toExist();
      nativeKey("escape");
      await expect(engineMenu(app)).not.toExist();
      await expect(title("Engine options", app)).toBeFocused();
      await expect(tile("Engine", app)).not.toExist();
      await expect(panel(app)).not.toExist();

      await nativeClick(app, title("Engine options", app));
      await expect(engineMenu(app)).toBeDisplayed();
      await cloud.expectPositions(app, []);
    });
  }).timeout(60000);

  it("opens the engine options with the keyboard and leaves the analysis alone", async () => {
    const cloud = syntheticCloud();
    await withSyntheticCloud(work, cloud, async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/New board").click();
      await showBoardTile("Engine", app);
      const analysis = tile("Engine", app).$(
        'section[aria-label="Engine analysis"]',
      );
      await app.execute(
        'arguments[0].dataset.kept = "yes"',
        await analysis.getElement(),
      );
      await cloudOptions(app).click();
      await expect(cloudMenu(app).$("button=Alpha Games")).toBeEnabled();
      await app.keys("ArrowUp");
      await expect(cloudMenu(app).$("button=Lichess Online")).toBeFocused();
      nativeKey("escape");
      await expect(cloudOptions(app)).toBeFocused();
      await app.execute(
        "arguments[0].focus()",
        await title("Engine options", app).getElement(),
      );
      nativeKey("enter");
      await expect(engineMenu(app)).toBeDisplayed();
      await expect(cloudMenu(app)).not.toExist();
      nativeKey("down");
      await expect(engineMenu(app).$("button=Lichess Engine")).toBeFocused();
      nativeKey("escape");
      await expect(engineMenu(app)).not.toExist();
      await expect(title("Engine options", app)).toBeFocused();
      await expect(analysis).toHaveAttribute("data-kept", "yes");
      await expect(
        app.$(
          'main:not([hidden]) button[aria-label="Start engine analysis"][aria-pressed="false"]',
        ),
      ).toExist();
      await cloud.expectPositions(app, []);
    });
  }).timeout(60000);

  it("keeps the Cloud destination after a Lichess choice and searches it once", async () => {
    const cloud = syntheticCloud();
    await withSyntheticCloud(work, cloud, async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/New board").click();
      await cloudOptions(app).click();
      await expect(cloudMenu(app).$("button=Alpha Games")).toBeEnabled();
      await nativeClick(app, cloudMenu(app).$("button=Lichess Masters"));
      // This profile has no Lichess account, so the pane asks for one and sends nothing.
      const lichess = app.$(
        'main:not([hidden]) section[aria-label="Lichess Masters"]',
      );
      await expect(lichess).toHaveText(/Sign in with Lichess/);
      await expect(cloudButton(app)).toHaveAttribute(
        "title",
        "Search this position in Zobrist Complete",
      );
      await cloud.expectPositions(app, []);
      await nativeClick(app, cloudButton(app));
      await expect(
        panel(app).$('button[aria-label="Play Nf3"]'),
      ).toBeDisplayed();
      await expect(lichess).toBeDisplayed();
      await cloud.expectPositions(app, [`archive ${start}`]);
    });
  }).timeout(60000);

  it("asks for a collection on the first click when none is preferred", async () => {
    const cloud = syntheticCloud(accountCollections.slice(0, 2));
    await withSyntheticCloud(work, cloud, async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/New board").click();
      await cloudButton(app).click();
      await expect(panel(app).$(named("Alpha Games"))).toBeEnabled();
      await expect(panel(app).$(named("Beta Games"))).toBeEnabled();
      await cloud.expectPositions(app, []);
      await panel(app).$(named("Beta Games")).click();
      await expect(
        panel(app).$('button[aria-label="Play Nf3"]'),
      ).toBeDisplayed();
      await cloud.expectPositions(app, [`beta ${start}`]);
    });
  }).timeout(60000);

  it("sends nothing for a panel that was closed or left before the grants arrived", async () => {
    let grant = () => {};
    const cloud = syntheticCloud(
      accountCollections,
      new Promise<void>((resolve) => {
        grant = resolve;
      }),
    );
    await withSyntheticCloud(work, cloud, async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/New board").click();
      await play(app, "e2", "e4", "e4");
      await cloudButton(app).click();
      await expect(panel(app)).toHaveText(/Connecting to Zobrist Cloud…/);

      await app.$("header").$("aria/New board").click();
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        2,
      );
      await expect(panel(app)).not.toExist();
      await cloudButton(app).click();
      await expect(panel(app)).toHaveText(/Connecting to Zobrist Cloud…/);
      await cloudButton(app).click();
      await expect(panel(app)).not.toExist();

      const otherBoard = () =>
        app.$('header [data-board-tab][aria-selected="false"]');
      await otherBoard().click();
      await expectMove(app, "e4");
      await expect(panel(app)).toHaveText(/Connecting to Zobrist Cloud…/);
      grant();
      await expect(panel(app).$(named("Alpha Games"))).toBeEnabled();
      await cloud.expectPositions(app, []);
      await otherBoard().click();
      await expect(panel(app)).not.toExist();
      await cloud.expectPositions(app, []);
    });
  }).timeout(60000);

  it("opens the Cloud databases with a sign-in, also after a restart, until the player signs out", async () => {
    let origin = "";
    const account = accountServer(() => origin);
    const cloud = syntheticCloud(
      accountCollections,
      Promise.resolve(),
      account,
    );
    cloud.server.listen(0, "127.0.0.1");
    await once(cloud.server, "listening");
    const address = cloud.server.address();
    if (!address || typeof address === "string")
      throw Error("Missing test port");
    origin = `http://127.0.0.1:${address.port}`;
    const visit = (check: (app: WebdriverIO.Browser) => Promise<void>) =>
      withDesktopApp(join(work, "data"), check, {
        ZOBRIST_TEST_ACCOUNT_PORT: String(address.port),
        ZOBRIST_TEST_BROWSER_DIR: work,
      });
    const invitation = (app: WebdriverIO.Browser) =>
      panel(app).$('[role="status"] span');
    const complete = (app: WebdriverIO.Browser) =>
      expect(panel(app).$('button[aria-label="Play Nf3"]')).toBeDisplayed();
    try {
      await visit(async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        await cloudButton(app).click();
        await expect(invitation(app)).toHaveText(
          "Sign in to Zobrist to use the Cloud databases.",
        );
        await nativeClick(app, panel(app).$("button=Sign in"));
        const { searchParams } = await browserAddress(app, work, () =>
          app.$("button=Sign in with Google").click(),
        );
        account.expectChallenge(searchParams.get("code_challenge") ?? "");
        // The tile notices the end of the sign-in although User is not shown.
        await app.$("header [data-board-tab]").click();
        await expect(panel(app).$("button=Sign in")).toBeDisplayed();
        await fetch(
          `${searchParams.get("redirect_uri")}?state=${searchParams.get("state")}&code=fixture`,
        );
        await complete(app);
        await cloud.expectPositions(app, [`archive ${start}`]);
      });
      await visit(async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        await cloudButton(app).click();
        await complete(app);
        await app.$("nav").$("aria/User").click();
        await expect(
          app.$('section[aria-labelledby="zobrist-account"] [role="status"]'),
        ).toHaveText("Signed in as Alice");
        await browserAddress(app, work, () => app.$("button=Sign out").click());
        expect(account.isOpen()).toBe(false);
        await app.$('header [data-board-tab][aria-selected="false"]').click();
        await cloudOptions(app).click();
        await expect(
          cloudMenu(app).$(
            "button=Sign in to Zobrist to use the Cloud databases.",
          ),
        ).toBeDisabled();
      });
    } finally {
      cloud.server.close();
      cloud.server.closeAllConnections();
    }
  }).timeout(60000);

  it("explains missing access and leaves the comparison usable", async () => {
    await withDesktopApp(join(work, "data"), async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/New board").click();
      await expect(
        app.$("main[data-game]:not([hidden]) cg-board"),
      ).toBeDisplayed();
      await cloudButton(app).click();
      await expect(panel(app).$('[role="alert"]')).toHaveText(
        "Zobrist Cloud is not set up on this device.",
      );
      await expect(
        panel(app).$("p*=Start Zobrist with Cloud preview access"),
      ).toBeDisplayed();
      await app
        .$('main[data-game]:not([hidden]) button[aria-label="Compare"]')
        .click();
      await expect(
        app.$(
          'main[data-game]:not([hidden]) section[aria-label="Database comparison"]',
        ),
      ).toBeDisplayed();
      await cloudButton(app).click();
      await expect(panel(app)).not.toExist();
    });
  }).timeout(60000);
});
