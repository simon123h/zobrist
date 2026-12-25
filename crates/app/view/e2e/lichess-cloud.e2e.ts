import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { chooseBoardTool, play, reload, showBoardTile } from "./board";
import { visitPage } from "./desktop-session";
import { withoutLiveAnalysis } from "./engine-session";
import { pick } from "./file-picker";
import { refuseTournamentList } from "./game-export";
import { removeFolder } from "./remove-folder";
import { choose, menu, title } from "./tiles";

const opening = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const afterE4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
const cloud = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) section[aria-label="Lichess Engine"]');
const chessdb = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) section[aria-label="ChessDB"]');
const cloudRow = (app: WebdriverIO.Browser, service: "Lichess" | "ChessDB") =>
  app.$(
    `main:not([hidden]) section[aria-label="Cloud engines"] div:has(> #${service}-cloud-engine)`,
  );
const notation = (app: WebdriverIO.Browser) =>
  app.$('section[aria-label="Notation"]');
const local = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) section[aria-label="Engine analysis"]');
const toggle = (app: WebdriverIO.Browser) =>
  local(app).$('button[aria-label="Show Lichess line"]');
const extra = (app: WebdriverIO.Browser) =>
  local(app).$('li[aria-label="Lichess line"]');
async function copyLine(
  app: WebdriverIO.Browser,
  line: ReturnType<WebdriverIO.Browser["$"]>,
) {
  await line.click();
  await app.$('[role="menu"]').$("aria/Copy to notation").click();
}
const toolbar = (app: WebdriverIO.Browser, action: "Start" | "Stop") =>
  app.$(`main:not([hidden]) button[aria-label="${action} engine analysis"]`);

async function onBoard(
  visit: (
    app: WebdriverIO.Browser,
    requests: ServerResponse[],
    program: string,
  ) => Promise<void>,
  withEngine = false,
) {
  const work = mkdtempSync(join(tmpdir(), "zobrist-cloud-"));
  const program = join(work, "local");
  const requests: ServerResponse[] = [];
  const server = createServer(async (request, response) => {
    if (refuseTournamentList(request, response)) return;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const fields = url.searchParams;
    const lichess =
      url.pathname === "/api/cloud-eval" &&
      fields.get("multiPv") === "5" &&
      [...fields].length === 2;
    // ChessDB only ever gets a read-only lookup with learning off.
    const chessdb =
      url.pathname === "/cdb.php" &&
      ["querypv", "queryall"].includes(fields.get("action") ?? "") &&
      fields.get("learn") === "0" &&
      [...fields].length === 3;
    if (
      request.method !== "GET" ||
      !(lichess || chessdb) ||
      request.headers.authorization !== undefined ||
      request.headers.cookie !== undefined ||
      (await text(request)) !== ""
    ) {
      requests.push(response);
      response.writeHead(400).end();
      return;
    }
    response.setHeader("x-provider", lichess ? "Lichess" : "ChessDB");
    response.setHeader(
      "x-position",
      fields.get(lichess ? "fen" : "board") ?? "",
    );
    requests.push(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("Missing test port");
    withoutLiveAnalysis(work);
    await visitPage(
      work,
      "Engines",
      async (app) => {
        if (withEngine) {
          copyFileSync(
            new URL("./analysis-engine.sh", import.meta.url),
            program,
          );
          chmodSync(program, 0o700);
          await pick("Engine", program, app);
          await expect(
            app.$("main:not([hidden]) li").$("span=Default"),
          ).toBeDisplayed();
        }
        await app.$("header").$("aria/New board").click();
        await showBoardTile("Engine", app);
        if (withEngine) {
          await expect(local(app).$("li span")).toHaveText("1. e4 e5");
          await expect(toggle(app)).toHaveAttribute("aria-pressed", "false");
          await expect(toggle(app)).toHaveAttribute(
            "title",
            expect.stringContaining(
              "Automatically sends each position (FEN) to Lichess",
            ),
          );
          await expect(toggle(app)).toBeDisplayed();
        } else {
          await expect(local(app).$("aria/Add engine…")).toBeEnabled();
        }
        await expect(cloud(app)).not.toExist();
        await expect(extra(app)).not.toExist();
        expect(requests).toHaveLength(0);
        await visit(app, requests, program);
      },
      { ZOBRIST_TEST_EXPORT_PORT: String(address.port) },
    );
  } finally {
    server.close();
    server.closeAllConnections();
    removeFolder(work);
  }
}

async function requestFor(
  app: WebdriverIO.Browser,
  requests: ServerResponse[],
  fen: string,
  count = 1,
  provider: "Lichess" | "ChessDB" = "Lichess",
) {
  await app.waitUntil(() => requests.length === count);
  const response = requests[count - 1];
  if (!response) throw Error("Missing cloud request");
  expect(response.getHeader("x-provider")).toBe(provider);
  expect(response.getHeader("x-position")).toBe(fen);
  return response;
}

describe("stored Lichess analysis", () => {
  it("runs Lichess Engine from the menu and never as the default, whatever an earlier version saved", async () => {
    await onBoard(async (app, requests) => {
      await title("Engine options", app).click();
      const first = menu(app).$("button");
      await expect(first).toHaveAttribute("aria-label", "Lichess Engine");
      await expect(first.$("svg.lucide-cloud")).toExist();
      await app.keys("Escape");
      await choose("Layout", "Save as default layout", app);
      await play(app, "e2", "e4", "e4");
      await app.pause(550);
      expect(requests).toHaveLength(0);
      await choose("Engine options", "Lichess Engine", app);
      await expect(cloud(app).$("aria/Stop engine")).toBeEnabled();
      await expect(local(app)).not.toExist();
      await expect(toolbar(app, "Start").$("svg.lucide-cpu")).toExist();
      (await requestFor(app, requests, afterE4)).end(
        JSON.stringify({
          fen: afterE4,
          depth: 25,
          knodes: 800,
          pvs: [
            { cp: 12, moves: "e7e5" },
            { cp: 17, moves: "c7c5" },
            { cp: 21, moves: "e7e6" },
            { cp: 28, moves: "c7c6" },
            { cp: 30, moves: "d7d6" },
          ],
        }),
      );
      await expect(cloud(app).$("header small")).toHaveText(
        "Stored · depth 25",
      );
      await expect(cloud(app).$$("li")).toBeElementsArrayOfSize(2);
      await cloud(app).$("aria/Fewer lines").click();
      await expect(cloud(app).$$("li")).toBeElementsArrayOfSize(1);
      await expect(cloud(app).$("aria/Fewer lines")).toBeDisabled();
      for (let lines = 2; lines <= 5; lines++) {
        await cloud(app).$("aria/More lines").click();
        await expect(cloud(app).$$("li")).toBeElementsArrayOfSize(lines);
      }
      await expect(cloud(app).$("aria/More lines")).toBeDisabled();
      await copyLine(app, cloud(app).$("li:nth-child(2) button"));
      await expect(
        app.$('section[aria-label="Notation"]').$("button=c5"),
      ).toBeDisplayed();
      await app.$("main:not([hidden])").$("aria/Undo").click();
      await expect(
        app.$('section[aria-label="Notation"]').$("button=c5"),
      ).not.toExist();
      expect(requests).toHaveLength(1);
      await app.keys("ArrowLeft");
      (await requestFor(app, requests, opening, 2)).writeHead(404).end();
      await expect(cloud(app)).toHaveText(
        expect.stringContaining("No stored evaluation for this position."),
      );
      await cloud(app).$("aria/Stop engine").click();
      await expect(cloud(app).$("aria/Start engine")).toBeEnabled();
      await expect(cloud(app)).toHaveText(
        expect.stringContaining("Automatically sends each position (FEN)"),
      );
      await app.execute(
        'localStorage.setItem("zobrist.cloudDefault", "Lichess")',
      );
      await reload(app);
      await app.$("header").$("aria/New board").click();
      await expect(local(app).$("aria/Add engine…")).toBeEnabled();
      await play(app, "d2", "d4", "d4");
      await expect(cloud(app)).not.toExist();
      await app.pause(550);
      expect(requests).toHaveLength(2);
    });
  });

  it("keeps menu labels aligned and each toolbar run bound to its starting engine", async () => {
    await onBoard(async (app, requests, program) => {
      const commands = () => readFileSync(`${program}.commands`, "utf8");
      for (const checked of [false, true]) {
        await title("Engine options", app).click();
        const first = menu(app).$("button");
        await expect(first).toHaveAttribute("aria-checked", String(checked));
        await expect(menu(app).$("aria/local")).toHaveAttribute(
          "aria-checked",
          "true",
        );
        expect(
          await app.execute(`
          const [cloud, , local] = document.querySelectorAll('[role="menu"][aria-label="Engine options"] button');
          function label(button) {
            const range = document.createRange();
            range.selectNodeContents([...button.childNodes].find(node => node.nodeType === Node.TEXT_NODE));
            return range.getBoundingClientRect();
          }
          return label(cloud).x === label(local).x &&
            label(cloud).right < cloud.querySelector(".lucide-cloud").getBoundingClientRect().left;
        `),
        ).toBe(true);
        if (checked) await app.keys("Escape");
        else await first.click();
      }
      await expect(local(app).$("aria/Stop engine")).toBeEnabled();
      (await requestFor(app, requests, opening)).writeHead(404).end();
      await expect(cloud(app)).toHaveText(
        expect.stringContaining("No stored evaluation"),
      );
      await expect(toolbar(app, "Stop")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await toolbar(app, "Stop").click();
      await app.waitUntil(() => commands().endsWith("quit\n"));
      await expect(local(app)).not.toExist();
      await expect(cloud(app).$("aria/Stop engine")).toBeEnabled();
      await choose("Engine options", "Lichess Engine", app);
      await expect(cloud(app)).not.toExist();
      await expect(toolbar(app, "Start")).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      expect(requests).toHaveLength(1);
    }, true);
  });

  it("adds one marked line to one or two local lines and follows moves without restarting UCI", async () => {
    await onBoard(async (app, requests, program) => {
      const pid = readFileSync(`${program}.pid`, "utf8");
      const lines = () => local(app).$$("ol li");
      await expect(lines()).toBeElementsArrayOfSize(2);
      await toggle(app).click();
      (await requestFor(app, requests, opening)).end(
        JSON.stringify({
          fen: opening,
          depth: 48,
          knodes: 2500,
          pvs: [
            { cp: 18, moves: "g1f3 d7d5" },
            { cp: 23, moves: "c2c4" },
          ],
        }),
      );
      await expect(lines()).toBeElementsArrayOfSize(3);
      expect(
        await app.execute(`
        const list = document.querySelector('main:not([hidden]) section[aria-label="Engine analysis"] ol');
        const box = list.getBoundingClientRect();
        return [...list.children].every(row => {
          const { top, bottom } = row.getBoundingClientRect();
          return top >= box.top && bottom <= box.bottom;
        });
      `),
      ).toBe(true);
      await expect(local(app).$("output")).toHaveText("2");
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
      await expect(extra(app).$("svg.lucide-cloud")).toBeDisplayed();
      await expect(local(app).$("li:first-child")).toHaveAttribute(
        "aria-label",
        "Lichess line",
      );
      await expect(extra(app).$("small")).toHaveText("48");
      await expect(extra(app).$("small")).toHaveAttribute(
        "title",
        "Lichess · depth 48",
      );
      await expect(extra(app).$("strong")).toHaveText("+0.18");
      await expect(extra(app).$("span")).toHaveText("1. Nf3 d5");
      await expect(local(app).$("li:nth-child(2) strong")).toHaveText("+0.34");
      await expect(local(app).$("li:nth-child(3) strong")).toHaveText("+0.12");
      await local(app).$("aria/Fewer lines").click();
      await expect(local(app).$("output")).toHaveText("1");
      await expect(lines()).toBeElementsArrayOfSize(2);
      await expect(extra(app).$("svg.lucide-cloud")).toBeDisplayed();
      await expect(local(app).$("li:nth-child(2) strong")).toHaveText("+0.34");
      expect(await local(app).$("ol").getSize("height")).toBeGreaterThanOrEqual(
        24,
      );
      const screenshots = fileURLToPath(
        new URL("../../../../target/e2e", import.meta.url),
      );
      mkdirSync(screenshots, { recursive: true });
      await app.saveScreenshot(join(screenshots, "lichess-cloud.png"));
      await copyLine(app, extra(app).$("button"));
      await expect(
        app.$('section[aria-label="Notation"]').$("button=Nf3"),
      ).toBeDisplayed();
      await app.$("main:not([hidden])").$("aria/Undo").click();
      await expect(
        app.$('section[aria-label="Notation"]').$("button=Nf3"),
      ).not.toExist();
      await toggle(app).click();
      await expect(lines()).toBeElementsArrayOfSize(1);
      await expect(local(app).$("output")).toHaveText("1");
      await expect(extra(app)).not.toExist();
      await toggle(app).click();
      await expect(lines()).toBeElementsArrayOfSize(2);
      expect(requests).toHaveLength(1);
      await play(app, "e2", "e4", "e4");
      await expect(extra(app)).not.toExist();
      (await requestFor(app, requests, afterE4, 2)).writeHead(404).end();
      await expect(local(app).$("li strong")).toHaveText("−0.27");
      await expect(lines()).toBeElementsArrayOfSize(1);
      await expect(local(app).$("output")).toHaveText("1");
      await expect(local(app)).not.toHaveText(
        expect.stringContaining("No stored evaluation"),
      );
      await expect(extra(app)).not.toExist();
      expect(readFileSync(`${program}.pid`, "utf8")).toBe(pid);
    }, true);
  });

  it("lets a stopped local engine change the Lichess choice without sending a position", async () => {
    await onBoard(async (app, requests) => {
      await toggle(app).click();
      (await requestFor(app, requests, opening)).writeHead(404).end();
      await local(app).$("aria/Stop engine").click();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
      await toggle(app).click();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "false");
      await play(app, "e2", "e4", "e4");
      await toggle(app).click();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
      await app.pause(2300);
      expect(requests).toHaveLength(1);
      await local(app).$("aria/Start engine").click();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
      (await requestFor(app, requests, afterE4, 2)).writeHead(404).end();
    }, true);
  });

  it("remembers the extra line when reopening the same tile and sends nothing while closed", async () => {
    await onBoard(async (app, requests) => {
      await play(app, "e2", "e4", "e4");
      await toggle(app).click();
      (await requestFor(app, requests, afterE4)).writeHead(404).end();
      await toolbar(app, "Stop").click();
      await expect(local(app)).not.toExist();
      // Stopping the tile moves the board underneath coordinate-based clicks.
      await app.waitUntil(() =>
        app.execute<boolean, []>(
          'return !document.getAnimations().some(a => ["left", "top", "width", "height"].includes(a.transitionProperty));',
        ),
      );
      await play(app, "e7", "e5", "e5");
      await app.pause(2300);
      expect(requests).toHaveLength(1);
      await toolbar(app, "Start").click();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
      const afterE5 =
        "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
      (await requestFor(app, requests, afterE5, 2)).writeHead(404).end();
    }, true);
  });

  it("forgets the extra line of a closed tile when Lichess is turned off and on again", async () => {
    await onBoard(async (app, requests) => {
      await toggle(app).click();
      (await requestFor(app, requests, opening)).writeHead(404).end();
      await toolbar(app, "Stop").click();
      await expect(local(app)).not.toExist();
      await app.$("nav").$("aria/Engines").click();
      const lichess = cloudRow(app, "Lichess").$("aria/Use Lichess Engine");
      await lichess.click();
      await expect(lichess).not.toBeSelected();
      await lichess.click();
      await expect(lichess).toBeSelected();
      await app.$("header [role=tab][data-board-tab]").click();
      await play(app, "e2", "e4", "e4");
      await app.pause(2300);
      expect(requests).toHaveLength(1);
      await toolbar(app, "Start").click();
      await expect(local(app).$("li strong")).toHaveText("−0.27");
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "false");
      await app.pause(2300);
      expect(requests).toHaveLength(1);
      await toggle(app).click();
      (await requestFor(app, requests, afterE4, 2)).writeHead(404).end();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
    }, true);
  });

  it("does not copy automatic Lichess lookups to another board", async () => {
    await onBoard(async (app, requests) => {
      await toggle(app).click();
      (await requestFor(app, requests, opening)).writeHead(404).end();
      await app.$("header").$("aria/New board").click();
      await local(app).$("aria/Start engine").click();
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "false");
      await play(app, "e2", "e4", "e4");
      await expect(local(app).$("li strong")).toHaveText("−0.27");
      await play(app, "c7", "c5", "c5");
      await app.pause(2300);
      expect(requests).toHaveLength(1);
    }, true);
  });

  it("ignores a delayed result after leaving and returning to the same position", async () => {
    await onBoard(async (app, requests) => {
      async function callbacks(): Promise<number[]> {
        const ids: unknown = await app.execute(
          "return [...window.__TAURI_INTERNALS__.callbacks.keys()]",
        );
        if (!Array.isArray(ids)) throw Error("Missing desktop callbacks");
        return ids;
      }
      const before = await callbacks();
      await choose("Engine options", "Lichess Engine", app);
      const response = await requestFor(app, requests, opening);
      const pending = (await callbacks()).filter((id) => !before.includes(id));
      expect(pending.length).toBeGreaterThan(0);
      await play(app, "e2", "e4", "e4");
      await app.keys("ArrowLeft");
      await expect(
        app.$('section[aria-label="Notation"] [aria-current]'),
      ).not.toExist();
      response.end(
        JSON.stringify({
          fen: opening,
          depth: 30,
          knodes: 500,
          pvs: [{ moves: "e2e4", cp: 33 }],
        }),
      );
      await app.waitUntil(async () =>
        (await callbacks()).every((id) => !pending.includes(id)),
      );
      await expect(cloud(app).$("aria/Stop engine")).toBeEnabled();
      await expect(cloud(app).$("li")).not.toExist();
      await expect(cloud(app).$('[role="status"]')).toHaveText(
        "Looking up saved analysis…",
      );
      await cloud(app).$("aria/Stop engine").click();
      await expect(cloud(app).$('[role="status"]')).not.toExist();
      expect(requests).toHaveLength(1);
    });
  });

  it("keeps a miss cached and starts local analysis only on demand", async () => {
    await onBoard(async (app, requests) => {
      await local(app).$("aria/Stop engine").click();
      await choose("Engine options", "Lichess Engine", app);
      (await requestFor(app, requests, opening)).writeHead(404).end();
      const miss = expect.stringContaining(
        "No stored evaluation for this position.",
      );
      await expect(cloud(app)).toHaveText(miss);
      await cloud(app).$("aria/Stop engine").click();
      await expect(cloud(app)).not.toHaveText(miss);
      await cloud(app).$("aria/Start engine").click();
      await expect(cloud(app)).toHaveText(miss);
      await cloud(app).$("aria/Stop engine").click();
      await choose("Engine options", "local", app);
      await expect(local(app).$("li strong")).toHaveText("+0.34");
      expect(requests).toHaveLength(1);
    }, true);
  });

  it("reports a lost connection without retrying", async () => {
    await onBoard(async (app, requests) => {
      await choose("Engine options", "Lichess Engine", app);
      (await requestFor(app, requests, opening)).destroy();
      await expect(cloud(app).$('[role="alert"]')).toHaveText(
        expect.stringContaining("Lichess Cloud is unavailable."),
      );
      await title("Engine options", app).click();
      await expect(menu(app).$("aria/Add engine…")).toBeEnabled();
      expect(requests).toHaveLength(1);
    });
  });

  it("observes the Lichess cooldown even after changing boards", async () => {
    await onBoard(async (app, requests) => {
      await choose("Engine options", "Lichess Engine", app);
      (await requestFor(app, requests, opening)).writeHead(429).end();
      const paused = expect.stringContaining("Wait at least a minute.");
      await expect(cloud(app)).toHaveText(paused);
      await app.$("header").$("aria/New board").click();
      await expect(local(app).$("aria/Add engine…")).toBeEnabled();
      await choose("Engine options", "Lichess Engine", app);
      await expect(cloud(app)).toHaveText(paused);
      expect(requests).toHaveLength(1);
    });
  });
});

describe("stored ChessDB analysis", () => {
  it("shows the stored line for Black, adds it to the notation and reports a position without a result", async () => {
    await onBoard(async (app, requests) => {
      await play(app, "e2", "e4", "e4");
      await app.pause(550);
      expect(requests).toHaveLength(0);
      await choose("Engine options", "ChessDB", app);
      await expect(chessdb(app).$("aria/Stop engine")).toBeEnabled();
      await expect(cloud(app)).not.toExist();
      (await requestFor(app, requests, afterE4, 1, "ChessDB")).end(
        "score:-23,depth:44,pv:e7e5|g1f3|b8c6",
      );
      (await requestFor(app, requests, afterE4, 2, "ChessDB")).end(
        "move:e7e5,score:-23,rank:2,note:!|move:c7c5,score:-26,rank:2,note:!|move:e7e6,score:-31,rank:1,note:*",
      );
      await expect(chessdb(app).$("header small")).toHaveText(
        "Stored · depth 44",
      );
      await expect(chessdb(app).$("h2")).toHaveText("ChessDB");
      await expect(chessdb(app).$$("li")).toBeElementsArrayOfSize(2);
      await expect(chessdb(app).$("li strong")).toHaveText("+0.23");
      await expect(chessdb(app).$("li span")).toHaveText("1... e5 2. Nf3 Nc6");
      const second = chessdb(app).$("li:nth-child(2)");
      await expect(second.$("strong")).toHaveText("+0.26");
      await expect(second.$("span")).toHaveText("1... c5");
      await expect(chessdb(app).$("output")).toHaveText("2");
      await chessdb(app).$("aria/More lines").click();
      await expect(chessdb(app).$$("li")).toBeElementsArrayOfSize(3);
      await copyLine(app, chessdb(app).$("li button"));
      await expect(notation(app).$("button=Nc6")).toBeDisplayed();
      await app.$("main:not([hidden])").$("aria/Undo").click();
      await expect(notation(app).$("button=Nc6")).not.toExist();
      expect(requests).toHaveLength(2);
      await app.keys("ArrowLeft");
      await expect(chessdb(app).$("li")).not.toExist();
      (await requestFor(app, requests, opening, 3, "ChessDB")).end("unknown");
      await expect(chessdb(app)).toHaveText(
        expect.stringContaining("No stored evaluation for this position."),
      );
      await expect(chessdb(app).$('[role="alert"]')).not.toExist();
      await expect(chessdb(app).$("li")).not.toExist();
      expect(requests).toHaveLength(3);
    });
  });

  it("shows the tablebase result of an endgame without a depth and adds its move", async () => {
    await onBoard(async (app, requests) => {
      const kingTakesQueen = "4k3/3Q4/8/8/8/8/8/K7 b - - 17 42";
      await chooseBoardTool("Edit", "Set up position…", app);
      await app.$("main:not([hidden])").$("aria/FEN").setValue(kingTakesQueen);
      await app.$("main:not([hidden])").$("aria/Use position").click();
      await choose("Engine options", "ChessDB", app);
      (await requestFor(app, requests, kingTakesQueen, 1, "ChessDB")).end(
        "score:0,depth:0,pv:e8d7",
      );
      (await requestFor(app, requests, kingTakesQueen, 2, "ChessDB")).end(
        "move:e8d7,score:0,rank:2,note:! (D-0000)",
      );
      await expect(chessdb(app).$("header small")).toHaveText(
        "Stored · tablebase",
      );
      await expect(chessdb(app).$$("li")).toBeElementsArrayOfSize(1);
      await expect(chessdb(app).$("li strong")).toHaveText("Draw");
      await expect(chessdb(app).$("li span")).toHaveText("42... Kxd7");
      await expect(chessdb(app).$('[role="alert"]')).not.toExist();
      await copyLine(app, chessdb(app).$("li button"));
      await expect(notation(app).$("button=Kxd7")).toBeDisplayed();
      expect(requests).toHaveLength(2);
    });
  });

  it("ignores a late ChessDB answer after the board changes to Lichess", async () => {
    await onBoard(async (app, requests) => {
      await choose("Engine options", "ChessDB", app);
      const late = await requestFor(app, requests, opening, 1, "ChessDB");
      await chessdb(app).$("aria/Stop engine").click();
      await choose("Engine options", "Lichess Engine", app);
      await expect(chessdb(app)).not.toExist();
      const current = await requestFor(app, requests, opening, 2);
      late.end("score:31,depth:40,pv:e2e4|e7e5");
      (await requestFor(app, requests, opening, 3, "ChessDB")).end("unknown");
      await app.pause(550);
      await expect(cloud(app).$("li")).not.toExist();
      await expect(cloud(app).$('[role="status"]')).toHaveText(
        "Looking up saved analysis…",
      );
      current.writeHead(404).end();
      await expect(cloud(app)).toHaveText(
        expect.stringContaining("No stored evaluation for this position."),
      );
      await expect(cloud(app).$("li")).not.toExist();
      expect(requests).toHaveLength(3);
    });
  });

  it("keeps ChessDB out of the menu while it is off, also after a restart", async () => {
    await onBoard(async (app, requests) => {
      await choose("Layout", "Save as default layout", app);
      await choose("Engine options", "ChessDB", app);
      (await requestFor(app, requests, opening, 1, "ChessDB")).end("unknown");
      await expect(chessdb(app)).toHaveText(
        expect.stringContaining("No stored evaluation for this position."),
      );

      await app.$("nav").$("aria/Engines").click();
      await expect(cloudRow(app, "Lichess").$("strong")).toHaveText(
        "Lichess Engine",
      );
      await expect(
        cloudRow(app, "Lichess").$("button=Make default"),
      ).not.toExist();
      await expect(
        cloudRow(app, "ChessDB").$("button=Make default"),
      ).not.toExist();
      const chessdbSwitch = () =>
        cloudRow(app, "ChessDB").$("aria/Use ChessDB");
      await chessdbSwitch().click();
      await expect(chessdbSwitch()).not.toBeSelected();

      await reload(app);
      await app.$("header").$("aria/New board").click();
      await expect(local(app).$("aria/Add engine…")).toBeEnabled();
      await expect(chessdb(app)).not.toExist();
      await expect(cloud(app)).not.toExist();
      await title("Engine options", app).click();
      await expect(menu(app).$("button")).toHaveAttribute(
        "aria-label",
        "Lichess Engine",
      );
      await expect(menu(app).$("aria/ChessDB")).not.toExist();
      expect(requests).toHaveLength(1);
      await menu(app).$("button").click();
      (await requestFor(app, requests, opening, 2)).writeHead(404).end();
      await expect(cloud(app)).toHaveText(
        expect.stringContaining("No stored evaluation for this position."),
      );
      await cloud(app).$("aria/Stop engine").click();

      await app.$("nav").$("aria/Engines").click();
      await expect(chessdbSwitch()).not.toBeSelected();
      await chessdbSwitch().click();
      await expect(chessdbSwitch()).toBeSelected();
      await app.$("header").$("aria/New board").click();
      await play(app, "e2", "e4", "e4");
      await app.pause(550);
      expect(requests).toHaveLength(2);
      await choose("Engine options", "ChessDB", app);
      (await requestFor(app, requests, afterE4, 3, "ChessDB")).end(
        "score:-23,depth:44,pv:e7e5",
      );
      // Without the other moves the best line still shows.
      (await requestFor(app, requests, afterE4, 4, "ChessDB"))
        .writeHead(500)
        .end();
      await expect(chessdb(app).$("li strong")).toHaveText("+0.23");
      await expect(chessdb(app).$("li span")).toHaveText("1... e5");
      expect(requests).toHaveLength(4);
    });
  });
});
