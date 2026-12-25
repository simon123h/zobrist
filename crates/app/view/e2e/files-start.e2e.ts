import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { root } from "./collection-games";
import { visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import {
  allCollections,
  expectFilePickerReady,
  filesAction,
  showFiles,
  useOnlyAs,
} from "./library";
import { removeFolder } from "./remove-folder";

const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const section = (app: WebdriverIO.Browser, name: string) =>
  main(app).$(`section[aria-label="${name}"]`);

async function useAs(app: WebdriverIO.Browser, name: string, role: string) {
  await allCollections(app);
  await useOnlyAs(app, `${name}.zobrist`, role);
  await expect(app.$(`section[aria-label="${role}"]`)).toBeDisplayed();
}

function event(name: string, id: string) {
  return {
    tour: { id: `TOUR${id}`, name },
    round: { id: `RND0${id}`, name: "Round 1", ongoing: true },
  };
}
function liveGame(
  board: string,
  [white, whiteElo]: [string, number],
  [black, blackElo]: [string, number],
  moves: string,
  title = "",
) {
  const url = `https://lichess.org/broadcast/event/round/id/${board}`;
  return `[Event "Pairing"]
[White "${white}"]
[Black "${black}"]
[WhiteElo "${whiteElo}"]
[BlackElo "${blackElo}"]
[WhiteTitle "${title}"]
[BlackTitle "${title}"]
[Result "*"]
[GameURL "${url}"]

${moves} *

`;
}

describe("the top of Files", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "zobrist-start-"));
  });
  afterEach(() => removeFolder(work));

  it("offers a new game without a connection, then the game on the last board", async () => {
    await visitPage(work, "Files", async (app) => {
      const today = () => section(app, "For you today");
      await expect(today().$("p*=Nothing is waiting.")).toBeDisplayed();
      await section(app, "New game").$("button=Start").click();
      await expect(app.$("main[data-game]:not([hidden])")).toBeDisplayed();
      // Nothing was done on that board, so there is nothing to continue.
      await showFiles(app);
      await expect(section(app, "New game")).toBeDisplayed();

      await filesAction(app, "Open", "Paste PGN…");
      await main(app)
        .$("aria/PGN text")
        .setValue('[White "Ada"]\n[Black "Bo"]\n\n1. e4 c5 2. Nf3 *\n');
      await main(app).$("button=Open as new game").click();
      await expect(app.$("main[data-game]:not([hidden])")).toBeDisplayed();
      await showFiles(app);
      const last = () => section(app, "Continue");
      await expect(last().$("strong")).toHaveText("Ada - Bo");
      await expect(section(app, "New game")).not.toExist();
      await last().$("button=Continue").click();
      await expect(
        app.$('header [role="tab"][data-board-tab][aria-selected="true"]'),
      ).toHaveText("Ada - Bo");
    });
  });

  it("shows the highest rated live game between people and starts what is waiting today", async () => {
    const club = event("Club Night", "0001");
    const open = event("City Open", "0002");
    const engines = event("Engine League", "0003");
    const replies = new Map([
      [
        "/api/broadcast/top",
        JSON.stringify({
          active: [club, open, engines],
          past: { currentPageResults: [] },
        }),
      ],
      [
        "/api/broadcast/round/RND00001.pgn",
        liveGame("BOARD001", ["Ash", 1900], ["Birch", 1850], "1. e4 e5"),
      ],
      [
        "/api/broadcast/round/RND00002.pgn",
        liveGame("BOARD002", ["Elm", 2400], ["Fir", 2390], "1. d4 d5") +
          liveGame("BOARD003", ["Oak, Olga", 2701], ["Pine", 2650], "1. c4 e5"),
      ],
      [
        "/api/broadcast/round/RND00003.pgn",
        liveGame("BOARD004", ["Rook", 3636], ["Pawn", 3631], "1. f4 e5", "BOT"),
      ],
    ]);
    const server = createServer((request, response) => {
      const reply = replies.get(request.url ?? "");
      response.writeHead(reply ? 200 : 404).end(reply);
    });
    const lines = join(work, "Lines.pgn");
    writeFileSync(lines, "1. e4 e5 2. Nf3 *\n");
    const own = join(work, "Own.pgn");
    writeFileSync(
      own,
      `[White "Ada"]
[Black "Cora"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Nd4 4. Nxe5 $2 (4. Nxd4 exd4 5. O-O) 4... Qg5 *

[White "Ben"]
[Black "Ada"]

1. f4 e5 *
`,
    );
    const screenshots = join(root, "target/e2e");
    mkdirSync(screenshots, { recursive: true });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Expected a port");
      await visitPage(
        work,
        "Files",
        async (app) => {
          const today = () => section(app, "For you today");
          const live = () => section(app, "Live now");
          await expect(live().$("strong")).toHaveText("Oak - Pine");
          await expect(today()).toHaveText(
            expect.stringContaining("Club Night and 2 more"),
          );
          await expectFilePickerReady(app);
          await importPgn(app, lines, join(work, "Lines.zobrist"));
          await useAs(app, "Lines", "White repertoire");
          await importPgn(app, own, join(work, "Own.zobrist"));
          await useAs(app, "Own", "My games");
          await expect(
            today().$("small=2 positions left in Lines"),
          ).toBeDisplayed();
          await expect(
            today().$("small=1 position from 1 game"),
          ).toBeDisplayed();
          await app.saveScreenshot(join(screenshots, "files-start.png"));

          await today().$("button=Train").click();
          await expect(main(app).$("h1")).toHaveText("Opening repertoire");
          await expect(
            main(app).$('section[aria-label="Training"]'),
          ).toHaveText(expect.stringContaining("2 of 2 positions left"));
          await showFiles(app);
          await today().$("button=Solve").click();
          await expect(main(app).$("h1")).toHaveText("Tactics");
          await expect(
            main(app).$("p=The game went 4. Nxe5?. Find a better move."),
          ).toBeDisplayed();
          await showFiles(app);
          await today().$("button=Watch").click();
          await expect(main(app).$("h2")).toHaveText("Club Night");
          await showFiles(app);
          await live().$("button=Open game").click();
          await expect(
            app.$(
              'main[data-game]:not([hidden]) section[aria-label="Notation"] [aria-current]',
            ),
          ).toHaveText("e5");
        },
        { ZOBRIST_TEST_EXPORT_PORT: String(address.port) },
      );
    } finally {
      server.close();
    }
  });
});
