import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browser, expect } from "@wdio/globals";
import { chooseBoardTool, clickSquare, play, showBoardTile } from "./board";
import { withDesktopApp } from "./desktop-session";
import { openEngines, withoutLiveAnalysis } from "./engine-session";
import { pick } from "./file-picker";
import { nativeClick, nativeHover } from "./native-pointer";
import { removeFolder, temporaryFolder } from "./remove-folder";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const matePosition = "8/8/8/8/8/5kq1/8/7K b - - 0 1";

async function expectExit(pid: number) {
  await browser.waitUntil(
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        ) {
          return true;
        }
        throw error;
      }
    },
    { timeoutMsg: `The engine process ${pid} still exists` },
  );
}

describe("the default engine on the board", () => {
  it("starts the selected program after a restart with an existing engine list", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engine-default-"));
    const first = join(work, "two-lines");
    const second = join(work, "single-line");
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    try {
      for (const program of [first, second]) {
        copyFileSync(new URL("./analysis-engine.sh", import.meta.url), program);
        chmodSync(program, 0o700);
      }
      mkdirSync(profile, { recursive: true });
      writeFileSync(
        join(profile, "engines.json"),
        JSON.stringify([first, second]),
      );
      await openEngines(work, async (session) => {
        const rows = session.$("main:not([hidden]) ul");
        await expect(
          rows.$("li:first-child").$("span=Default"),
        ).toBeDisplayed();
        await rows.$("button=Make default").click();
        await expect(rows.$("li:last-child").$("span=Default")).toBeDisplayed();
        await expect(rows.$("li:first-child strong")).toHaveText("two-lines");
      });
      await openEngines(work, async (session) => {
        await session.$("header").$("aria/New board").click();
        await showBoardTile("Engine", session);
        const panel = session.$('section[aria-label="Engine analysis"]');
        await expect(panel.$("h2")).toHaveText("single-line");
        await expect(panel.$$("ol li")).toBeElementsArrayOfSize(1);
        expect(existsSync(`${first}.commands`)).toBe(false);
        expect(readFileSync(`${second}.commands`, "utf8")).toContain(
          "go infinite",
        );
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);

  it("installs an engine inside the empty tile and offers to start it", async () => {
    using folder = temporaryFolder();
    const program = join(folder.path, "installed-engine");
    copyFileSync(new URL("./analysis-engine.sh", import.meta.url), program);
    chmodSync(program, 0o700);
    await withDesktopApp(join(folder.path, "data"), async (session) => {
      const panel = session.$('section[aria-label="Engine analysis"]');
      // A download needs the network, so Rust installs a local program in its place. The first
      // one does not exist, and Rust refuses it.
      await session.execute(
        `
          const [programs] = arguments;
          const original = window.fetch;
          const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
          window.downloads = [];
          window.fetch = function(input, options) {
            if (String(input) === endpoint && typeof options?.body === "string") {
              const body = JSON.parse(options.body);
              const action = body.request?.action;
              if (action?.type === "Download") {
                window.downloads.push(action.engine);
                body.request.action = { type: "Install", path: programs.shift() };
                return original.call(window, input, {
                  ...options,
                  body: JSON.stringify(body),
                });
              }
            }
            return original.call(window, input, options);
          };
        `,
        [join(folder.path, "missing"), program],
      );
      await session.$("header").$("aria/New board").click();
      await showBoardTile("Engine", session);
      await expect(panel.$("h2")).toHaveText("Set up an engine");
      await expect(panel.$("aria/Install Stockfish")).toBeEnabled();
      await session.execute(`
        const select = document.querySelector('[aria-label="Engine to install"]');
        select.value = "PlentyChess";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      `);
      await panel.$("aria/Install PlentyChess").click();
      await expect(panel.$("aria/Retry PlentyChess")).toBeEnabled();
      await expect(panel.$$('[role="alert"]')).toBeElementsArrayOfSize(1);
      await panel.$("aria/Retry PlentyChess").click();
      await expect(panel.$("h2")).toHaveText("installed-engine");
      expect(await session.execute("return window.downloads")).toEqual([
        "PlentyChess",
        "PlentyChess",
      ]);
      await panel.$("aria/Start engine").click();
      await expect(panel.$$("ol li")).toBeElementsArrayOfSize(2);

      await session.$("main:not([hidden])").$("aria/Engine options").click();
      // The driver's click focuses the closed menu's entry, which brings the board back.
      await nativeClick(
        session,
        session.$('[role="menu"]').$("aria/Install engine…"),
      );
      await expect(
        session.$('main:not([hidden]) section[aria-label="Local engines"]'),
      ).toBeDisplayed();
    });
  }).timeout(60_000);

  const linesTest =
    "starts with the tile and follows the chosen number of lines";
  let stage = "opening the app";
  afterEach(function () {
    if (this.currentTest?.title === linesTest && this.currentTest.isFailed())
      console.error(`The engine lines test failed while ${stage}`);
  });

  it(linesTest, async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engine-lines-"));
    const program = join(work, "five-lines");
    try {
      copyFileSync(new URL("./analysis-engine.sh", import.meta.url), program);
      chmodSync(program, 0o700);
      await openEngines(work, async (session) => {
        stage = "adding the engine";
        await pick("Engine", program, session);
        await expect(
          session.$("main:not([hidden]) li").$("span=Default"),
        ).toBeDisplayed();
        stage = "starting the engine with its tile";
        const newBoard = session.$("header").$("aria/New board");
        await newBoard.click();
        writeFileSync(`${program}.hold`, "");
        await showBoardTile("Engine", session);
        const analysis = session.$('section[aria-label="Engine analysis"]');
        const count = analysis.$(
          'header [aria-label="Fewer lines"] + output:has(+ [aria-label="More lines"])',
        );
        const more = analysis.$("aria/More lines");
        const fewer = analysis.$("aria/Fewer lines");
        const lines = () => analysis.$$("ol li");
        await expect(analysis.$("p")).toHaveText("Analysing…");
        await expect(analysis.$("header small")).not.toExist();
        await expect(analysis.$("aria/Stop engine")).toBeDisplayed();
        stage = "waiting for the first lines";
        rmSync(`${program}.hold`);
        await expect(lines()).toBeElementsArrayOfSize(2);
        await expect(count).toHaveText("2");
        await expect(fewer).toBeEnabled();
        stage = "changing the number of lines";
        await more.click();
        await expect(count).toHaveText("3");
        await expect(lines()).toBeElementsArrayOfSize(3);
        await expect(analysis.$("h2")).toHaveText("Engine A");
        await expect(analysis.$("header small")).toHaveText(
          "depth 30 · 7,555 kN/s",
        );
        stage = "choosing what the tile shows";
        await analysis.$("ol li button").click();
        const tools = () =>
          session.$('[role="menu"][aria-label="Engine tools"]');
        await tools().$("aria/Show win probability").click();
        await tools().$("aria/Show node count").click();
        await tools().$("aria/Show node speed").click();
        await expect(analysis.$("ol li small")).toHaveText("54% (+8 =91 −1)");
        await expect(analysis.$("header small")).toHaveText(
          "depth 30 · 25,310 kN",
        );
        await tools().$("aria/Show node speed").click();
        await session.keys("Escape");
        await expect(tools()).not.toExist();
        await expect(analysis.$("header small")).toHaveText(
          "depth 30 · 25,310 kN · 7,555 kN/s",
        );
        stage = "asking for all five lines";
        await more.click();
        await more.click();
        await expect(count).toHaveText("5");
        await expect(lines()).toBeElementsArrayOfSize(5);
        await expect(more).not.toBeEnabled();
        for (let click = 0; click < 4; click++) await fewer.click();
        await expect(count).toHaveText("1");
        await expect(lines()).toBeElementsArrayOfSize(1);
        await expect(fewer).not.toBeEnabled();

        stage = "following a move";
        await play(session, "e2", "e4", "e4");
        await expect(analysis.$("li span")).toHaveText("1... c5 2. Nf3");
        await expect(analysis.$("header small")).toHaveText("depth 8");
        await expect(count).toHaveText("1");
        await expect(lines()).toBeElementsArrayOfSize(1);
        expect(
          readFileSync(`${program}.commands`, "utf8").match(/^uci$/gm),
        ).toHaveLength(1);
        stage = "closing and reopening the engine tile";
        await chooseBoardTool("View", "Engine", session);
        await expect(analysis).not.toExist();
        await showBoardTile("Engine", session);
        await expect(count).toHaveText("1");
        await expect(analysis.$("li span")).toHaveText("1... c5 2. Nf3");
        stage = "stopping and restarting the engine";
        await analysis.$("aria/Stop engine").click();
        await expect(analysis.$("aria/Start engine")).toBeEnabled();
        await expect(analysis.$("h2")).toHaveText("Engine A");
        await expect(analysis.$("aria/Settings for Engine A")).toBeEnabled();
        await expect(lines()).toBeElementsArrayOfSize(0);
        await analysis.$("aria/Start engine").click();
        await expect(analysis.$("li span")).toHaveText("1... c5 2. Nf3");
        await expect(lines()).toBeElementsArrayOfSize(1);
        stage = "starting the engine on a second board";
        await newBoard.click();
        await expect(analysis.$("aria/Start engine")).toBeEnabled();
        await expect(lines()).toBeElementsArrayOfSize(0);
        await analysis.$("aria/Start engine").click();
        await expect(analysis.$("li span")).toHaveText("1. e4 e5");
        await expect(count).toHaveText("1");
        await expect(lines()).toBeElementsArrayOfSize(1);

        await more.click();
        await more.click();
        await expect(lines()).toBeElementsArrayOfSize(3);
        stage = "adding a second engine";
        const limited = join(work, "two-lines");
        copyFileSync(program, limited);
        const enginesPage = session.$("nav").$("aria/Engines");
        async function useOtherEngine(name: string) {
          await session
            .$("main:not([hidden]) li[data-default=false]")
            .$("button=Make default")
            .click();
          await session.waitUntil(
            async () =>
              (await session
                .$("main:not([hidden]) li[data-default=true] strong")
                .getText()) === name,
          );
          await session
            .$("header [role=tablist] > :last-child [role=tab]")
            .click();
          await analysis.$("aria/Start engine").click();
        }
        await enginesPage.click();
        await pick("Engine", limited, session);
        stage = "switching to the engine with two lines";
        await useOtherEngine("two-lines");
        await expect(count).toHaveText("2");
        await expect(lines()).toBeElementsArrayOfSize(2);
        await expect(more).not.toBeEnabled();
        stage = "switching back to the engine with five lines";
        await enginesPage.click();
        await useOtherEngine("five-lines");
        await expect(analysis.$("li span")).toHaveText("1. e4 e5");
        expect(await count.getText()).toBe("3");
        await expect(lines()).toBeElementsArrayOfSize(3);
        stage = "changing the lines of the engine with two lines";
        await enginesPage.click();
        await useOtherEngine("two-lines");
        await expect(lines()).toBeElementsArrayOfSize(2);
        await fewer.click();
        await expect(count).toHaveText("1");
        await more.click();
        await expect(count).toHaveText("2");
        await expect(lines()).toBeElementsArrayOfSize(2);
        await expect(more).not.toBeEnabled();

        stage = "opening the engine settings";
        // Both programs report the same UCI name. The gear belongs to the running one.
        await expect(analysis.$("aria/Settings for Engine A")).toBeEnabled();
        await analysis.$("aria/Settings for Engine A").click();
        const dialog = () => session.$("dialog:modal");
        await expect(dialog().$("header p")).toHaveAttribute("title", limited);
        await dialog().$("aria/Close settings").click();
        await expect(lines()).toBeElementsArrayOfSize(2);
        stage = "closing the app";
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);

  it("shows the opponent's threat with X until the position changes", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engine-threat-"));
    const program = join(work, "five-lines");
    const other = join(work, "two-lines");
    try {
      for (const engine of [program, other]) {
        copyFileSync(new URL("./analysis-engine.sh", import.meta.url), engine);
        chmodSync(engine, 0o700);
      }
      await openEngines(work, async (session) => {
        await pick("Engine", other, session);
        await pick("Engine", program, session);
        await expect(
          session.$("main:not([hidden]) li").$("span=Default"),
        ).toBeDisplayed();
        await session.$("header").$("aria/New board").click();
        await play(session, "e2", "e4", "e4");
        await showBoardTile("Engine", session);
        const analysis = session.$('section[aria-label="Engine analysis"]');
        const line = analysis.$("ol li span");
        const evaluation = analysis.$("ol li strong");
        const mark = () => analysis.$("mark=Threat");
        await expect(line).toHaveText("1... c5 2. Nf3");
        await session.keys("x");
        await expect(mark()).toBeDisplayed();
        await expect(line).toHaveText("1. d4");
        await expect(evaluation).toHaveText("+0.90");
        await session.keys("x");
        await expect(mark()).not.toExist();
        await expect(line).toHaveText("1... c5 2. Nf3");
        await analysis.$("ol li button").click();
        await session
          .$('[role="menu"][aria-label="Engine tools"]')
          .$("aria/Analyse threat")
          .click();
        await expect(mark()).toBeDisplayed();
        await play(session, "e7", "e5", "e5");
        await expect(line).toHaveText("2. Nf3 Nc6");
        await expect(mark()).not.toExist();
        await session
          .$('main:not([hidden]) [aria-label="Engine options"]')
          .click();
        await session
          .$('[role="menu"][aria-label="Engine options"]')
          .$("aria/five-lines")
          .click();
        const lines = () =>
          session.$$('section[aria-label="Engine analysis"] ol');
        const marks = () =>
          session.$$('section[aria-label="Engine analysis"] mark');
        await expect(lines()).toBeElementsArrayOfSize(2);
        await session.keys("x");
        await expect(marks()).toBeElementsArrayOfSize(2);
        await session.keys("x");
        await expect(marks()).toBeElementsArrayOfSize(0);
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);

  it("marks the move that the board shows when the line changes under a resting pointer", async () => {
    using folder = temporaryFolder();
    const program = join(folder.path, "variation");
    copyFileSync(new URL("./analysis-engine.sh", import.meta.url), program);
    chmodSync(program, 0o700);
    writeFileSync(`${program}.rerank`, "");
    await openEngines(folder.path, async (session) => {
      await pick("Engine", program, session);
      await expect(
        session.$("main:not([hidden]) li").$("span=Default"),
      ).toBeDisplayed();
      await session.$("header").$("aria/New board").click();
      await showBoardTile("Engine", session);
      const line = session.$(
        'section[aria-label="Engine analysis"] ol li:nth-child(2)',
      );
      const shown = async () =>
        String(
          await session.execute(`
          const page = document.querySelector("main:not([hidden])");
          const marked = [...page.querySelectorAll("[data-step]")]
            .filter(move => getComputedStyle(move).backgroundColor !== "rgba(0, 0, 0, 0)")
            .map(move => move.textContent);
          const squares = [...page.querySelectorAll('section[aria-label="Preview board"] square.last-move')]
            .map(square => square.cgKey).sort();
          return marked.join() + " on " + squares.join();
        `),
        );
      async function expectShown(expected: string) {
        let last = "";
        const matches = async () => {
          last = await shown();
          return last === expected;
        };
        await session.waitUntil(matches).catch(() => {});
        expect(last).toBe(expected);
      }
      await expect(line.$("span")).toHaveText("1. e4 c5 2. Nf3");
      await nativeHover(session, line.$('[data-step="1"]'));
      await expectShown("c5 on c5,c7");
      rmSync(`${program}.rerank`);
      await expect(line.$("span")).toHaveText("1. d4 d5");
      await expectShown("d5 on d5,d7");
      // A step through the game brings the game back to the board until the pointer moves.
      await play(session, "e2", "e4", "e4");
      await session.keys("ArrowLeft");
      await expect(line.$("span")).toHaveText("1. e4 c5 2. Nf3");
      expect(await shown()).toBe(" on ");
    });
  }).timeout(60_000);

  it("follows the position until stopped and exits when its board closes", async () => {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "analysis-"));
    const two = join(work, "two-lines");
    const one = join(work, "single-line");
    try {
      for (const executable of [two, one]) {
        copyFileSync(
          new URL("./analysis-engine.sh", import.meta.url),
          executable,
        );
        chmodSync(executable, 0o700);
      }
      withoutLiveAnalysis(work);
      await withDesktopApp(join(work, "data"), async (session) => {
        const panel = () => session.$('section[aria-label="Engine analysis"]');
        const control = (name: string) => panel().$(`aria/${name}`);
        const named = (name: string) =>
          session.$("main:not([hidden])").$(`aria/${name}`);
        const rows = () => panel().$$("ol li");

        async function expectLines(expected: [string, string][]) {
          await expect(rows()).toBeElementsArrayOfSize(expected.length);
          for (const [index, [score, moves]] of expected.entries()) {
            const row = panel().$(`ol li:nth-child(${index + 1})`);
            await expect(row.$("strong")).toHaveText(score);
            await expect(row.$("span")).toHaveText(moves);
          }
        }

        await session.$("header").$("aria/New board").click();
        await showBoardTile("Engine", session);
        await expect(control("Add engine…")).toBeEnabled();
        await expect(control("Install Stockfish")).toBeEnabled();
        await expect(panel().$('[role="alert"]')).not.toExist();
        await expect(control("Start engine")).not.toExist();
        await pick("Engine", two, session);
        await expect(panel().$("h2")).toHaveText("two-lines");
        await expect(control("Start engine")).toBeEnabled();
        await named("Engine options").click();
        const defaultEngine = session.$('[role="menu"]').$("aria/two-lines");
        await expect(defaultEngine).toHaveAttribute("aria-checked", "false");
        await expect(defaultEngine).toHaveText("two-lines Default");
        await session.keys("Escape");
        expect(existsSync(`${two}.pid`)).toBe(false);
        await control("Start engine").click();
        await expect(control("Stop engine")).toBeEnabled();
        const opening: [string, string][] = [
          ["+0.34", "1. e4 e5"],
          ["+0.12", "1. d4 d5"],
        ];
        await expectLines(opening);
        // The text of a line that is wider than the tile is cut, never wrapped.
        expect(
          await session.execute(`
            const text = document.querySelector('main:not([hidden]) section[aria-label="Engine analysis"] li button span');
            const { whiteSpace, overflow, textOverflow } = getComputedStyle(text);
            return [whiteSpace, overflow, textOverflow];
          `),
        ).toEqual(["nowrap", "hidden", "ellipsis"]);
        const preview = () =>
          session.$('main:not([hidden]) section[aria-label="Preview board"]');
        const shownMove = () =>
          session.execute<string[], []>(`
            return [...document.querySelectorAll('main:not([hidden]) section[aria-label="Preview board"] square.last-move')]
              .map(square => square.cgKey).sort();
          `);
        const highlighted = () =>
          session.execute<string[], []>(`
            return [...document.querySelectorAll('main:not([hidden]) section[aria-label="Engine analysis"] [data-step]')]
              .filter(move => getComputedStyle(move).backgroundColor !== "rgba(0, 0, 0, 0)")
              .map(move => move.textContent);
          `);
        await expect(preview()).not.toExist();
        const secondLine = () => panel().$("ol li:nth-child(2)");
        await nativeHover(session, secondLine().$('[data-step="1"]'));
        await expect(preview()).toBeDisplayed();
        expect(await shownMove()).toEqual(["d5", "d7"]);
        expect(await highlighted()).toEqual(["d5"]);
        await nativeHover(session, secondLine().$("strong"));
        await session.waitUntil(
          async () => String(await shownMove()) === "d2,d4",
        );
        expect(await highlighted()).toEqual(["1. d4"]);
        await nativeHover(session, panel().$("h2"));
        await expect(preview()).not.toExist();
        expect(await highlighted()).toEqual([]);
        const tools = () =>
          session.$('[role="menu"][aria-label="Engine tools"]');
        await session.execute(
          'arguments[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 400, clientY: 700 }));',
          await panel().$("h2").getElement(),
        );
        await expect(tools()).toBeDisplayed();
        await expect(tools().$("aria/Copy to notation")).not.toExist();
        await expect(tools().$("aria/Increase number of lines")).toBeDisabled();
        await tools().$("aria/Decrease number of lines").click();
        await expect(panel().$("output")).toHaveText("1");
        await tools().$("aria/Increase number of lines").click();
        await expect(panel().$("output")).toHaveText("2");
        await session.keys("Escape");
        await expect(tools()).not.toExist();
        await expectLines(opening);
        await expect(named("Save")).not.toBeEnabled();
        await expect(
          session.$$("main section[aria-label=Notation] ol li span > button"),
        ).toBeElementsArrayOfSize(0);
        const picture = await session.saveScreenshot(
          join(screenshots, "engine-analysis.png"),
        );
        expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
          1280, 800,
        ]);

        writeFileSync(`${two}.hold`, "");
        await secondLine().$("strong").moveTo();
        await expect(preview()).toBeDisplayed();
        await clickSquare("e2", session);
        await clickSquare("e4", session);
        await expect(named("e4")).toHaveAttribute("aria-current", "true");
        await session.waitUntil(() =>
          readFileSync(`${two}.commands`, "utf8").includes(
            "position startpos moves e2e4\n",
          ),
        );
        await expectLines([]);
        await expect(preview()).not.toExist();
        await expect(panel().$("header small")).not.toExist();
        rmSync(`${two}.hold`);
        await expectLines([["−0.27", "1... c5 2. Nf3"]]);
        await session.keys("ArrowLeft");
        await expectLines(opening);
        await session.keys("ArrowRight");
        await expectLines([["−0.27", "1... c5 2. Nf3"]]);
        const twoPid = Number(readFileSync(`${two}.pid`, "utf8"));
        await control("Stop engine").click();
        await expect(control("Start engine")).toBeEnabled();
        await expectLines([]);
        await expect(panel().$("header small")).not.toExist();
        await expectExit(twoPid);
        await expect(named("e4")).toHaveAttribute("aria-current", "true");
        await expect(named("Save")).toBeEnabled();
        await clickSquare("e7", session);
        await clickSquare("e5", session);
        await expect(named("e5")).toHaveAttribute("aria-current", "true");
        await expect(control("Start engine")).toBeEnabled();
        await expectLines([]);
        expect(
          readFileSync(`${two}.commands`, "utf8")
            .split("\n")
            .filter((line) => line === "uci"),
        ).toHaveLength(1);

        await session.$("nav").$("aria/Engines").click();
        await expect(
          session.$("main:not([hidden]) li").$("span=Default"),
        ).toBeDisplayed();
        await pick("Engine", one, session);
        await session
          .$("main:not([hidden]) li[data-default=false]")
          .$("button=Make default")
          .click();
        await session.waitUntil(
          async () =>
            (await session
              .$("main:not([hidden]) li[data-default=true] strong")
              .getText()) === "single-line",
        );
        await session.$("header").$("aria/New board").click();
        await showBoardTile("Engine", session);
        await expectLines([["+0.34", "1. e4 e5"]]);
        await expect(panel().$("h2")).toHaveText("single-line");
        await chooseBoardTool("Edit", "Set up position…", session);
        await named("FEN").setValue(matePosition);
        await expect(named("Black")).toBeSelected();
        await named("Use position").click();
        await expectLines([["Black mates in 1", "1... Qg2#"]]);
        await clickSquare("g3", session);
        await clickSquare("g2", session);
        await expect(panel().$("p")).toHaveText("Checkmate");
        await expect(panel().$("header small")).not.toExist();
        await expect(control("Stop engine")).toBeEnabled();
        await session.keys("ArrowLeft");
        await expectLines([["Black mates in 1", "1... Qg2#"]]);
        const onePid = Number(readFileSync(`${one}.pid`, "utf8"));
        await session
          .$("header [role=tab][data-board-tab][aria-selected=true] + button")
          .click();
        await session
          .$('dialog[aria-labelledby="close-message"]')
          .$("button=Discard")
          .click();
        await expectExit(onePid);
        await control("Start engine").click();
        await session.waitUntil(() =>
          readFileSync(`${one}.commands`, "utf8").includes(
            "position startpos moves e2e4 e7e5\n",
          ),
        );
      });
      await expectExit(Number(readFileSync(`${one}.pid`, "utf8")));
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);

  const departures: [
    string,
    (session: WebdriverIO.Browser) => Promise<unknown>,
  ][] = [
    [
      "closes the engine tile",
      async (session) => {
        await chooseBoardTool("View", "Engine", session);
        await expect(
          session.$('section[aria-label="Engine analysis"]'),
        ).not.toExist();
      },
    ],
    [
      "opens another page",
      (session) => session.$("nav").$("aria/Files").click(),
    ],
    [
      "switches board tabs",
      (session) =>
        session
          .$("header [role=tab][data-board-tab][aria-selected=false]")
          .click(),
    ],
    [
      "quits the app",
      (session) => {
        // Session cleanup cannot reconnect after the app's embedded driver exits.
        session.options.connectionRetryCount = 0;
        return expect(session.closeWindow()).rejects.toThrow(
          "All window handles were removed",
        );
      },
    ],
  ];
  for (const [description, leave] of departures) {
    it(`reaps the running engine when the player ${description}`, async () => {
      const work = mkdtempSync(join(tmpdir(), "zobrist-engine-exit-"));
      const program = join(work, "single-line");
      try {
        copyFileSync(new URL("./analysis-engine.sh", import.meta.url), program);
        chmodSync(program, 0o700);
        await openEngines(work, async (session) => {
          await pick("Engine", program, session);
          await expect(
            session.$("main:not([hidden]) li").$("span=Default"),
          ).toBeDisplayed();
          const newBoard = session.$("header").$("aria/New board");
          await newBoard.click();
          await newBoard.click();
          await expect(
            session.$$("header [role=tab][data-board-tab]"),
          ).toBeElementsArrayOfSize(2);
          await showBoardTile("Engine", session);
          const analysis = session.$('section[aria-label="Engine analysis"]');
          await expect(analysis.$("li span")).toHaveText("1. e4 e5");

          const pid = Number(readFileSync(`${program}.pid`, "utf8"));
          await leave(session);
          await expectExit(pid);
          expect(readFileSync(`${program}.${pid}.commands`, "utf8")).toMatch(
            /\nquit\n$/,
          );
          if (description !== "switches board tabs") {
            expect(readFileSync(`${program}.commands`, "utf8")).toMatch(
              /\nquit\n$/,
            );
          }
        });
      } finally {
        removeFolder(work);
      }
    });
  }
});
