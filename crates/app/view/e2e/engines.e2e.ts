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
import { expect } from "@wdio/globals";
import { visitPage } from "./desktop-session";
import { answerNextPicker, pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";

const target = fileURLToPath(new URL("../../../../target", import.meta.url));

async function checkRows(
  session: WebdriverIO.Browser,
  work: string,
  names: string[],
  selected = names[0],
) {
  const rows = session.$$("main:not([hidden]) li");
  await expect(rows).toBeElementsArrayOfSize(names.length);
  for (const [index, name] of names.entries()) {
    const row = session.$(`main:not([hidden]) li:nth-child(${index + 1})`);
    await expect(row.$("strong")).toHaveText(name);
    await expect(row.$("bdi")).toHaveText(join(work, name));
    if (name === selected) {
      await expect(row.$("span=Default")).toBeDisplayed();
    } else {
      await expect(row.$("span=Default")).not.toExist();
      await expect(row.$("button=Make default")).toBeDisplayed();
    }
  }
}

/** The engines that the page suggests on cards of their own, beside those on this computer. */
async function expectSuggested(session: WebdriverIO.Browser, names: string[]) {
  const cards = session.$$("main:not([hidden]) article[data-engine]");
  await expect(cards).toBeElementsArrayOfSize(names.length);
  for (const [index, name] of names.entries())
    await expect(cards[index]).toHaveAttribute("aria-label", name);
}

async function moreAction(
  session: WebdriverIO.Browser,
  row: ReturnType<WebdriverIO.Browser["$"]>,
  action: "Test connection" | "Remove from list…",
) {
  await row.$('button[aria-label^="More for "]').click();
  // The driver's click focuses the closed menu's entry, so Cancel would lose the focus.
  await nativeClick(session, session.$('[role="menu"]').$(`aria/${action}`));
}

describe("the page Engines", () => {
  it("edits only the chosen engine and saves a reset only on Save", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engine-options-"));
    const first = join(work, "first");
    const second = join(work, "second");
    try {
      for (const program of [first, second]) {
        writeFileSync(
          program,
          `#!/bin/sh
touch "$0.launched"
while read -r command; do
  case "$command" in
    uci)
      echo 'option name Hash type spin default 1024 min 1 max 33554432'
      echo 'option name Threads type spin default 512 min 1 max 1024'
      echo 'option name MultiPV type spin default 1 min 1 max 5'
      echo 'option name Clear Hash type button'
      echo 'option name Use book type check default false'
      echo 'option name Style type combo default Quiet var Quiet var Active'
      echo 'option name Book file type string default <empty>'
      echo uciok ;;
    isready) echo readyok ;;
    quit) exit ;;
  esac
done
`,
          { mode: 0o700 },
        );
      }
      await visitPage(work, "Engines", async (session) => {
        const dialog = () => session.$("dialog:modal");
        const field = (name: string) => dialog().$(`aria/${name}`);
        const open = async (name: string) => {
          await session
            .$("main:not([hidden])")
            .$(`aria/Settings for ${name}`)
            .click();
          await expect(dialog()).toBeDisplayed();
        };
        for (const path of [first, second]) {
          await pick("Engine", path, session);
          await expect(
            session.$("main:not([hidden])").$("aria/Add engine…"),
          ).toBeEnabled();
          expect(existsSync(`${path}.launched`)).toBe(false);
        }
        await open("second");
        expect(existsSync(`${first}.launched`)).toBe(false);
        await expect(field("Threads")).toHaveValue("512");
        await expect(field("Threads")).toHaveAttribute("max", "1024");
        await expect(field("Memory (Hash, MB)")).toHaveAttribute(
          "max",
          "33554432",
        );
        // These defaults are higher than what the app suggests on any computer, so they stay.
        // The slider position is the power of two: 0 is 1 MB and 10 is 1024 MB. How far it goes
        // depends on the memory of this computer.
        const memory = field("Memory (Hash, MB)");
        const slider = field("Memory (Hash, MB) slider");
        const expectMemory = async (index: number) => {
          await expect(slider).toHaveValue(String(index));
          await expect(memory).toHaveValue(String(2 ** index));
        };
        await expect(slider).toHaveAttribute("min", "0");
        const last = Number(await slider.getAttribute("max"));
        expect(last).toBeGreaterThanOrEqual(10);
        await expect(slider).toHaveAttribute("aria-valuetext", "1,024 MB");
        await expectMemory(10);
        await session.execute(
          "arguments[0].focus()",
          await slider.getElement(),
        );
        await expect(slider).toBeFocused();
        nativeKey("home");
        nativeKey("right");
        await expectMemory(1);
        await expect(slider).toHaveAttribute("aria-valuetext", "2 MB");
        nativeKey("end");
        await expectMemory(last);
        nativeKey("home");
        for (let index = 0; index <= 10; index++) {
          await expectMemory(index);
          if (index < 10) nativeKey("right");
        }
        await memory.setValue("192");
        await field("Save").click();
        await expect(dialog()).not.toExist();
        await open("second");
        await expect(field("Memory (Hash, MB)")).toHaveValue("192");
        await expect(dialog().$("b=MultiPV")).toBeDisplayed();
        await expect(dialog().$("label=MultiPV")).not.toExist();
        await field("Threads").setValue("1025");
        await expect(field("Save")).not.toBeEnabled();
        await field("Threads").setValue("4");
        await field("Memory (Hash, MB)").setValue("4096");
        await dialog().$("summary=Advanced options").click();
        await field("Use book").click();
        await field("Book file").setValue("My lines.bin");
        // The native select popup is outside the web view.
        await session.execute(`
          const select = document.querySelector("dialog:modal select");
          select.value = "Active";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        `);
        await field("Save").click();
        await expect(dialog()).not.toExist();
        await open("first");
        await expect(field("Threads")).toHaveValue("512");
        nativeKey("escape");
        await expect(dialog()).not.toExist();
        await open("second");
        await expect(field("Threads")).toHaveValue("4");
        await expect(field("Memory (Hash, MB)")).toHaveValue("4096");
        await dialog().$("summary=Advanced options").click();
        await expect(field("Use book")).toBeSelected();
        await expect(field("Book file")).toHaveValue("My lines.bin");
        // The aria selector follows a label to an input or textarea, not to a select.
        await expect(
          dialog().$(
            './/select[@id=(//label[normalize-space()="Style"]/@for)]',
          ),
        ).toHaveValue("Active");
        await field("Reset to defaults").click();
        await expect(field("Threads")).toHaveValue("512");
        await expect(field("Use book")).not.toBeSelected();
        await field("Cancel").click();
        await open("second");
        await expect(field("Threads")).toHaveValue("4");
        await field("Reset to defaults").click();
        await field("Save").click();
        await expect(dialog()).not.toExist();
        await open("second");
        await expect(field("Threads")).toHaveValue("512");
        await expect(field("Memory (Hash, MB)")).toHaveValue("1024");
        await field("Cancel").click();
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);

  it("keeps a test result when the player leaves Engines during the handshake", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-test-return-"));
    const program = join(work, "waiting");
    const hold = `${program}.hold`;
    try {
      writeFileSync(hold, "");
      writeFileSync(
        program,
        `#!/bin/sh
while read -r command; do
  case "$command" in
    uci)
      while [ -e "$0.hold" ]; do sleep 0.02; done
      echo 'id name Returned engine'
      echo uciok ;;
    isready) echo readyok ;;
    quit) exit ;;
  esac
done
`,
        { mode: 0o700 },
      );
      await visitPage(work, "Engines", async (session) => {
        await pick("Engine", program, session);
        await moreAction(
          session,
          session.$("main:not([hidden]) li"),
          "Test connection",
        );
        await expect(
          session.$('main:not([hidden]) li [role="status"]'),
        ).toHaveText("Testing the UCI connection…");
        await session.$("nav").$("aria/Files").click();
        await session.$("nav").$("aria/Engines").click();
        rmSync(hold);
        await expect(
          session.$('main:not([hidden]) li [role="status"]'),
        ).toHaveText("Ready");
        await expect(
          session.$("main:not([hidden]) li").$("span=Returned engine"),
        ).toBeDisplayed();

        writeFileSync(hold, "");
        const settings = session.$(
          'main:not([hidden]) button[aria-label^="Settings for "]',
        );
        await settings.click();
        await expect(session.$("div=Reading settings…")).toBeDisplayed();
        await session.$("nav").$("aria/Files").click();
        rmSync(hold);
        await expect(session.$("div=Reading settings…")).not.toExist();
        await expect(session.$("dialog:modal")).not.toExist();
        await session.$("nav").$("aria/Engines").click();
        await expect(session.$("dialog:modal")).toBeDisplayed();
      });
    } finally {
      removeFolder(work);
    }
  });

  it("installs a standalone copy and tests it only on request", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-install-"));
    const source = join(work, "example");
    try {
      copyFileSync(new URL("./analysis-engine.sh", import.meta.url), source);
      chmodSync(source, 0o700);
      await visitPage(work, "Engines", async (session) => {
        await answerNextPicker("PickEnginePath", source, session);
        const add = session.$("main:not([hidden])").$("aria/Add engine…");
        await add.click();
        const choices = session.$("dialog:modal");
        await expect(choices.$("aria/Use in current folder…")).toBeEnabled();
        await session.keys("Escape");
        await expect(choices).not.toExist();
        expect(
          await session.execute("return Boolean(window.pickerRequest)"),
        ).toBe(false);
        await add.click();
        const install = session.$("dialog:modal").$("aria/Copy to Zobrist…");
        await expect(install).toBeEnabled();
        await install.click();
        const row = session.$("main:not([hidden]) li");
        await expect(row.$("span=Installed")).toBeDisplayed();
        const copy = await row.$("bdi").getText();
        expect(copy).not.toBe(source);
        expect(readFileSync(copy, "utf8")).toBe(readFileSync(source, "utf8"));
        expect(existsSync(`${copy}.commands`)).toBe(false);
        rmSync(source);
        await moreAction(session, row, "Test connection");
        await expect(row.$('[role="status"]')).toHaveText("Ready");
        await expect(row.$("span=Engine A · A Team")).toBeDisplayed();
        expect(readFileSync(`${copy}.commands`, "utf8")).toBe(
          "uci\nisready\nquit\n",
        );
        await session.execute(`
          const original = window.fetch;
          window.removals = [];
          window.fetch = function(input, options) {
            if (typeof options?.body === "string" && String(input) ===
                window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc")) {
              const action = JSON.parse(options.body).request?.action;
              if (action?.type === "Remove") window.removals.push(action.path);
            }
            return original.call(window, input, options);
          };
        `);
        const trigger = await row.$("aria/More for example").getLocation("x");
        for (const action of ["Cancel", "Escape", "Remove"]) {
          await moreAction(session, row, "Remove from list…");
          await expect(session.$("dialog:modal")).not.toExist();
          await expect(row.$("strong")).toHaveText("example");
          await expect(row.$("div[title]")).toHaveAttribute("title", copy);
          await expect(
            row.$("span=Remove from list? The program stays on disk."),
          ).toBeDisplayed();
          await expect(row.$("button=Cancel")).toBeFocused();
          const confirm = row.$("button=Remove");
          expect(
            (await confirm.getLocation("x")) + (await confirm.getSize("width")),
          ).toBeLessThan(trigger);
          if (action === "Escape") await session.keys("Escape");
          else await row.$(`button=${action}`).click();
          if (action !== "Remove") {
            await expect(row.$("button=Cancel")).not.toExist();
            await expect(row.$("aria/More for example")).toBeFocused();
            expect(await session.execute("return window.removals")).toEqual([]);
          }
        }
        await expect(row).not.toExist();
        expect(await session.execute("return window.removals")).toEqual([copy]);
        expect(existsSync(copy)).toBe(true);
      });
    } finally {
      removeFolder(work);
    }
  });

  it("keeps Retry and Escape in the list of more engines when an install fails", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-more-engines-"));
    try {
      await visitPage(work, "Engines", async (session) => {
        const page = session.$("main:not([hidden])");
        const browse = page.$("button*=more engines");
        const more = page.$('section[aria-label="More engines"]');
        await browse.click();
        await expect(browse).toHaveAttribute("aria-expanded", "true");
        // Block the release directory so the real installer fails before reaching the network.
        writeFileSync(
          join(work, "data", "io.github.echo8134.zobrist.nightly", "engines"),
          "",
        );
        await more.$("aria/Install pawnocchio").click();
        await expect(more.$("aria/Retry pawnocchio")).toBeEnabled();
        await expect(session.$("dialog:modal")).not.toExist();
        await session.keys("Escape");
        await expect(browse).toHaveAttribute("aria-expanded", "false");
        await expect(more).not.toBeDisplayed();
        await expect(browse).toBeFocused();
        await browse.click();
        await expect(more.$("aria/Retry pawnocchio")).toBeEnabled();

        await page.$("aria/Add engine…").click();
        const choices = session.$("dialog:modal");
        await expect(choices.$("aria/Use in current folder…")).toBeEnabled();
        await session.keys("Escape");
        await expect(choices).not.toExist();
        await expect(browse).toHaveAttribute("aria-expanded", "true");
        await expect(more.$("aria/Retry pawnocchio")).toBeDisplayed();

        const cloud = page.$('section[aria-label="Cloud engines"]');
        await expect(cloud.$("aria/About ChessDB")).toBeDisplayed();
        await expect(cloud.$("button=Make default")).not.toExist();
        await cloud.$("aria/Use ChessDB").click();
        await expect(cloud.$("aria/Use ChessDB")).not.toBeSelected();
        expect(
          await session.execute(
            "return arguments[0].contains(document.activeElement)",
            await more.getElement(),
          ),
        ).toBe(false);
        await expect(more.$("aria/Retry pawnocchio")).toBeDisplayed();
      });
    } finally {
      removeFolder(work);
    }
  });

  it("gives every engine section the same heading in light and dark, wide and narrow", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engine-headings-"));
    try {
      await visitPage(work, "Engines", async (session) => {
        const page = session.$("main:not([hidden])");
        const catalog = page.$('section[aria-label="Local engines"]');
        const browse = catalog.$("button*=more engines");
        const more = catalog.$('section[aria-label="More engines"]');
        const details = catalog.$$("h2 ~ span");
        const heading = async (name: string) =>
          session.execute<
            Record<string, string | number>,
            [WebdriverIO.Element]
          >(
            `
            const [title] = arguments;
            const text = getComputedStyle(title);
            const icon = getComputedStyle(title.querySelector("svg"));
            const row = getComputedStyle(title.parentElement);
            const { left, height } = title.getBoundingClientRect();
            return {
              left: Math.round(left),
              height: Math.round(height),
              font: [text.fontSize, text.fontWeight, text.lineHeight].join(" "),
              colour: text.color,
              icon: [icon.width, icon.height, icon.color].join(" "),
              gapBelow: row.marginBottom,
              line: row.borderBottomWidth,
              background: row.backgroundColor,
            };
          `,
            await page.$(`h2=${name}`).getElement(),
          );
        await expect(browse).toBeEnabled();
        for (const [theme, colour] of [
          ["light", "rgb(27, 34, 38)"],
          ["dark", "rgb(237, 241, 244)"],
        ] as const) {
          await session.execute(
            "document.documentElement.dataset.theme = arguments[0]",
            theme,
          );
          for (const width of [1280, 640]) {
            await session.setWindowSize(width, 800);
            await session.waitUntil(
              async () =>
                Number(await session.execute("return innerWidth;")) === width,
              { timeoutMsg: `Expected a window ${width} pixels wide` },
            );
            for (const expanded of ["false", "true"]) {
              if ((await browse.getAttribute("aria-expanded")) !== expanded)
                await browse.click();
              await expect(browse).toHaveAttribute("aria-expanded", expanded);
              if (expanded === "true") await expect(more).toBeDisplayed();
              else await expect(more).not.toBeDisplayed();
              const first = await heading("Local engines");
              expect(first).toMatchObject({
                colour,
                line: "0px",
                background: "rgba(0, 0, 0, 0)",
              });
              expect(await heading("Cloud engines")).toEqual(first);
              expect(await heading("Remote engines")).toEqual(first);
              await expect(details).toBeElementsArrayOfSize(1);
              await expect(details[0]).toHaveText(
                "Run on this computer · Elo from CCRL 40/15",
              );
              await expect(details[0]).toBeDisplayed();
              expect(
                await session.execute(
                  "return arguments[0].scrollWidth <= arguments[0].clientWidth",
                  await page.getElement(),
                ),
              ).toBe(true);
            }
          }
        }
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);

  it("opens the engine menu of each board in a split with the pointer and the keyboard", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engine-menus-"));
    const program = join(work, "analysis");
    try {
      copyFileSync(new URL("./analysis-engine.sh", import.meta.url), program);
      chmodSync(program, 0o700);
      await visitPage(work, "Engines", async (session) => {
        await pick("Engine", program, session);
        await expect(
          session.$("main:not([hidden]) li").$("span=Default"),
        ).toBeDisplayed();
        await session.setWindowSize(1280, 800);
        for (const count of [1, 2]) {
          await session.$("header").$("aria/New board").click();
          await expect(
            session.$$("header [data-board-tab]"),
          ).toBeElementsArrayOfSize(count);
        }
        await nativeClick(
          session,
          session.$('header [data-board-tab][aria-selected="false"]'),
          "right",
        );
        await session
          .$('[role="menu"][aria-label="Tab actions"]')
          .$("aria/New split view with current tab")
          .click();

        const pane = (side: string) =>
          session.$(`main[aria-label="${side} pane"]`);
        const engine = 'section[aria-label="Engine"]';
        for (const input of ["pointer", "keyboard"]) {
          for (const [side, otherSide] of [
            ["Left", "Right"],
            ["Right", "Left"],
          ] as const) {
            const board = pane(side);
            const arrow = board.$('button[aria-label="Engine options"]');
            const choices = board.$(
              '[role="menu"][aria-label="Engine options"]',
            );
            const choice = (name: string) =>
              choices.$(`button[aria-label="${name}"]`);
            const open = async () => {
              if (input === "pointer") await nativeClick(session, arrow);
              else {
                await session.execute(
                  "arguments[0].focus()",
                  await arrow.getElement(),
                );
                nativeKey("enter");
              }
              await expect(choice("analysis")).toBeEnabled();
              await expect(session.$$('[role="menu"]')).toBeElementsArrayOfSize(
                1,
              );
              await expect(board).toHaveAttribute("data-focused", "true");
            };

            await open();
            nativeKey("escape");
            await expect(choices).not.toExist();
            await expect(arrow).toBeFocused();
            await expect(board.$(engine)).not.toExist();

            await open();
            if (input === "pointer") {
              // The tooltip of the arrow could cover the entry and take the press.
              nativePointer("move", "0", "0");
              await nativeClick(session, choice("analysis"));
            } else {
              for (const name of ["Lichess Engine", "ChessDB", "analysis"]) {
                nativeKey("down");
                await expect(choice(name)).toBeFocused();
              }
              nativeKey("enter");
            }
            await expect(choices).not.toExist();
            await expect(board.$(engine)).toBeDisplayed();
            await expect(pane(otherSide).$(engine)).not.toExist();
            await board.$('button[aria-label="Close Engine"]').click();
            await expect(board.$(engine)).not.toExist();
          }
        }
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(120_000);

  it("remembers local engine paths and the player's default after restarting", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-engines-"));
    const first = join(work, "sample-a");
    const second = join(work, "sample-b");
    // Leela has no download for Linux, so the strongest other engine for the processor follows.
    const bothSuggested = [
      "Stockfish",
      process.arch === "arm64" ? "PlentyChess" : "Reckless",
    ];
    try {
      for (const path of [first, second]) {
        writeFileSync(path, '#!/bin/sh\ntouch "$0.launched"\n', {
          mode: 0o700,
        });
      }
      await visitPage(work, "Engines", async (session) => {
        const catalog = session.$(
          'main:not([hidden]) section[aria-label="Local engines"]',
        );
        await expectSuggested(session, bothSuggested);
        const browse = catalog.$("button*=more engines");
        const more = catalog.$('section[aria-label="More engines"]');
        const cloudHeading = session
          .$("main:not([hidden])")
          .$("h2=Cloud engines");
        const browseToCloudOffset = async () =>
          (await cloudHeading.getLocation("y")) -
          (await browse.getLocation("y"));
        await expect(browse).toHaveAttribute("aria-expanded", "false");
        await expect(more).not.toBeDisplayed();
        const collapsed = await browseToCloudOffset();
        await session.execute(
          "arguments[0].focus()",
          await browse.getElement(),
        );
        for (const input of ["Enter", "mouse"]) {
          const activate = async () => {
            if (input === "Enter") nativeKey("enter");
            else await browse.click();
          };
          await activate();
          await expect(browse).toHaveAttribute("aria-expanded", "true");
          await expect(more).toBeDisplayed();
          await expect(session.$("dialog:modal")).not.toExist();
          await expectSuggested(session, bothSuggested);
          for (const name of bothSuggested) {
            await expect(more.$(`aria/Install ${name}`)).not.toExist();
          }
          await expect(more.$("aria/Install pawnocchio")).toBeEnabled();
          await expect(more.$('[data-engine="Lc0"]')).toHaveText(
            expect.stringMatching(/No download for Linux .+ Use Add engine…/),
          );
          await expect(catalog.$("progress")).not.toExist();
          const top = await more.getLocation("y");
          const height = await more.getSize("height");
          expect(top).toBeGreaterThan(await browse.getLocation("y"));
          expect(await cloudHeading.getLocation("y")).toBeGreaterThanOrEqual(
            top + height,
          );
          expect(await browseToCloudOffset()).toBeGreaterThanOrEqual(
            collapsed + height,
          );
          await activate();
          await expect(browse).toHaveAttribute("aria-expanded", "false");
          await expect(more).not.toBeDisplayed();
          expect(await browseToCloudOffset()).toBe(collapsed);
        }
        await browse.click();
        await expect(more).toBeDisplayed();
        const ratings = await more
          .$$("strong")
          .map(async (rating) => Number(await rating.getText()));
        expect(ratings.length).toBeGreaterThan(1);
        expect(ratings).toEqual(ratings.toSorted((a, b) => b - a));
        // Escape closes About first and leaves the list open.
        const about = more.$("aria/About pawnocchio");
        await about.click();
        const evidence = session.$("dialog:modal");
        await expect(evidence).toHaveText(
          expect.stringContaining("pawnocchio 2.0.1 64-bit, 3,064 games"),
        );
        nativeKey("escape");
        await expect(evidence).not.toExist();
        await expect(browse).toHaveAttribute("aria-expanded", "true");
        await expect(about).toBeFocused();
        await session.keys("Escape");
        await expect(browse).toHaveAttribute("aria-expanded", "false");
        await expect(more).not.toBeDisplayed();
        await expect(browse).toBeFocused();
        const cloud = session.$(
          'main:not([hidden]) section[aria-label="Cloud engines"]',
        );
        await expect(cloud.$("small=Free")).toBeDisplayed();
        await expect(cloud.$$("small=Free")).toBeElementsArrayOfSize(2);
        await expect(
          session.$(
            'main:not([hidden]) section[aria-label="Remote engines"] p',
          ),
        ).toHaveText("Paid remote analysis is not available yet.");
        await pick("Engine", null, session);
        await checkRows(session, work, []);
        for (const path of [first, second, first]) {
          await pick("Engine", path, session);
          await expect(
            session.$("main:not([hidden])").$("aria/Add engine…"),
          ).toBeEnabled();
        }
        await checkRows(session, work, ["sample-a", "sample-b"]);
        await expectSuggested(session, []);
        await expect(more.$("aria/Install Stockfish")).toExist();
        // Settings and More, measured from the corner of their card.
        const controls = (index: number) =>
          session.execute<string, [number]>(
            `
            const row = document.querySelectorAll("main:not([hidden]) li")[arguments[0]];
            const card = row.getBoundingClientRect();
            const buttons = row.querySelectorAll('[aria-label^="Settings for"], [aria-label^="More for"]');
            return JSON.stringify([...buttons].map(button => {
              const { x, y, width, height } = button.getBoundingClientRect();
              return [x - card.x, y - card.y, width, height].map(Math.round);
            }));
          `,
            index,
          );
        const before = await controls(0);
        expect(await controls(1)).toEqual(before);
        await session.$("main:not([hidden])").$("button=Make default").click();
        await checkRows(session, work, ["sample-a", "sample-b"], "sample-b");
        expect(await controls(0)).toEqual(before);
        expect(await controls(1)).toEqual(before);
        mkdirSync(join(target, "e2e"), { recursive: true });
        const picture = await session.saveScreenshot(
          join(target, "e2e", "engines.png"),
        );
        expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
          1280, 800,
        ]);
      });
      await visitPage(work, "Engines", async (session) => {
        await checkRows(session, work, ["sample-a", "sample-b"], "sample-b");
        await pick("Engine", join(work, "missing"), session);
        await expect(session.$('main [role="alert"]')).toHaveText(
          "Engine file is unavailable.",
        );
        await checkRows(session, work, ["sample-a", "sample-b"], "sample-b");
        const secondRow = session.$("main:not([hidden]) li:nth-child(2)");
        await moreAction(session, secondRow, "Remove from list…");
        await expect(secondRow.$("button=Cancel")).toBeFocused();
        await expect(
          session.$("main:not([hidden]) li").$("aria/More for sample-a"),
        ).toBeEnabled();
        await secondRow.$("button=Remove").click();
        await checkRows(session, work, ["sample-a"]);
        await expectSuggested(session, ["Stockfish"]);
        expect(existsSync(second)).toBe(true);
        const firstRow = session.$("main:not([hidden]) li");
        await moreAction(session, firstRow, "Remove from list…");
        await expect(firstRow.$("button=Cancel")).toBeFocused();
        await firstRow.$("button=Remove").click();
        await checkRows(session, work, []);
        await expectSuggested(session, bothSuggested);
        expect(existsSync(first)).toBe(true);
      });
      expect(
        [first, second].map((path) => existsSync(`${path}.launched`)),
      ).toEqual([false, false]);
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);
});
