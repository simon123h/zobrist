import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { browser, expect } from "@wdio/globals";
import {
  chooseBoardTool,
  clickSquare,
  drawnBoard,
  showBoardTile,
} from "./board";
import { expectText } from "./expect-text";
import { pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { inWindow } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const file = `${screenshots}/game-data/new.pgn`;
const fileText = () => readFileSync(file, "utf8");

const names = ["White", "Black", "Event", "Site", "Date", "Round"] as const;
type Name = (typeof names)[number];

const board = () => browser.$("main[data-game] cg-board");
const form = () => browser.$("dialog:modal form");
const gameMenu = () => browser.$("main:not([hidden])").$("button=Game");
const closeButton = () => form().$("button=Close");
const saveButton = () => form().$("aria/Save");
const cancelButton = () => form().$("aria/Cancel");
const field = (name: Name) => form().$(`aria/${name}`);
const choice = () => form().$("select[id]");
const tab = (positionFromLeft: number) =>
  browser.$(
    `header [role="tablist"] > :nth-child(${positionFromLeft} of :has(> [data-board-tab])) [role="tab"]`,
  );
const tabNames = () =>
  browser
    .$$('header [role="tab"][data-board-tab]')
    .map((each) => each.getText());

async function tabTo(button: ReturnType<typeof browser.$>) {
  await browser.waitUntil(
    async () => {
      if (await button.isFocused()) return true;
      nativeKey("tab");
      return false;
    },
    { interval: 50 },
  );
}

/** The text that the choice shows. The test code has no types of the window. */
async function chosenResult() {
  const text: unknown = await browser.execute(`
    return document.querySelector("dialog:modal form select[id]").selectedOptions[0].textContent;
  `);
  return text;
}

/** The text of every field and of the choice, as the form shows them. */
async function shownData() {
  const texts: Record<string, unknown> = { Result: await chosenResult() };
  for (const name of names) {
    texts[name] = await field(name).getValue();
  }
  return texts;
}

async function typeAndPressEnter(name: Name, text: string) {
  await field(name).setValue(text);
  await browser.keys("Enter");
}

async function playMove(from: string, to: string) {
  const movesBefore = await browser.$$(
    "main section[aria-label=Notation] ol li",
  ).length;
  await clickSquare(from);
  await clickSquare(to);
  await expect(
    browser.$$("main section[aria-label=Notation] ol li"),
  ).toBeElementsArrayOfSize(movesBefore + 1);
}

/**
 * The choice opens a menu of the system, which the driver of the test cannot reach. So the
 * test sets the value of the choice and tells it of the change, as the menu does.
 */
async function choose(result: string) {
  await browser.execute(`
    const choice = document.querySelector("dialog:modal form select[id]");
    choice.value = [...choice.options].find((option) => option.textContent === "${result}").value;
    choice.dispatchEvent(new Event("change", { bubbles: true }));
  `);
}

const lineColor = async (name: Name) =>
  (await field(name).getCSSProperty("border-top-color")).parsed.hex;
// A field that Rust refused points at the text under it.
const hintOf = async (name: Name) =>
  browser.$(`[id="${await field(name).getAttribute("aria-describedby")}"]`);

describe("the data of a game", () => {
  before(async () => {
    // Before each command the service asks a second plugin which window has the focus, and
    // the app does not carry that plugin. A window that the test chose itself turns that off.
    await browser.switchToWindow("main");
    await browser.$("header").$("aria/New board").click();
    await expect(board()).toExist();
  });

  for (const dismiss of ["Escape", "Close"]) {
    it(`returns focus to the Game menu after ${dismiss}`, async () => {
      await tabTo(gameMenu());
      nativeKey("enter");
      await expect(gameMenu()).toHaveAttribute("aria-expanded", "true");
      await browser.keys("ArrowUp");
      await expect(
        browser.$('[role="menuitem"][aria-label="Edit game data…"]'),
      ).toBeFocused();
      nativeKey("enter");
      await expect(browser.$("dialog:modal h2")).toHaveText("Game data");

      if (dismiss === "Escape") {
        nativeKey("escape");
      } else {
        await tabTo(closeButton());
        nativeKey("enter");
      }

      await expect(form()).not.toExist();
      await expect(gameMenu()).toBeFocused();
    });
  }

  it("opens the active board's game data with F2", async () => {
    await browser.keys("F2");
    await expect(browser.$("dialog:modal h2")).toHaveText("Game data");
    await closeButton().click();
  });

  it("opens the empty game data in an editing dialog", async () => {
    expect(await form().isDisplayed()).toBe(false);
    await expect(gameMenu()).toHaveAttribute("aria-expanded", "false");
    await expect(
      browser.$("main section[aria-label=Notation] div:has(> ol)"),
    ).toBeDisplayed();
    await expect(
      browser.$$("main section[aria-label=Notation] ol li"),
    ).toBeElementsArrayOfSize(0);
    await showBoardTile("Comments");
    await expect(browser.$("aria/Comment")).toBeDisplayed();

    await chooseBoardTool("Game", "Edit game data…");

    await expect(form()).toBeDisplayed();
    await expect(gameMenu()).toHaveAttribute("aria-expanded", "false");
    expect(await saveButton().isDisplayed()).toBe(false);
    expect(await cancelButton().isDisplayed()).toBe(false);
    expect(await shownData()).toEqual({
      White: "",
      Black: "",
      Event: "",
      Site: "",
      Date: "",
      Round: "",
      Result: "*",
    });
    expect(
      await form()
        .$$("label")
        .map((name) => name.getText()),
    ).toEqual(["White", "Black", "Event", "Site", "Date", "Round", "Result"]);

    const dialog = browser.$("dialog:modal");
    await expect(dialog.$("h2")).toHaveText("Game data");
    expect(await dialog.getComputedLabel()).toBe("Game data");
    expect(await dialog.$$("button").map((button) => button.getText())).toEqual(
      ["Close"],
    );
    const heading = dialog.$("h2");
    const location = await form().getLocation();
    expect(location).toEqual({
      x: (1280 - 480) / 2 + 1,
      y: (await heading.getLocation("y")) + (await heading.getSize("height")),
    });
    expect(await form().getSize("width")).toBe(478);
    const whiteName = form().$("label=White");
    expect(await whiteName.getLocation()).toEqual({
      x: location.x + 16,
      y: location.y + 12,
    });
    expect((await whiteName.getCSSProperty("font-size")).value).toBe("11px");
    expect((await whiteName.getCSSProperty("color")).parsed.hex).toBe(
      "#adbbc3",
    );
    const white = await field("White").getLocation();
    const whiteSize = await field("White").getSize();
    expect(whiteSize).toEqual({ width: (478 - 2 * 16 - 8) / 2, height: 28 });
    const nameBottom =
      (await whiteName.getLocation("y")) + (await whiteName.getSize("height"));
    expect(white.y - nameBottom).toBeCloseTo(2);
    expect((await field("Black").getLocation("x")) - white.x).toBe(
      whiteSize.width + 8,
    );
    const eventName = form().$("label=Event");
    expect((await eventName.getLocation("y")) - (white.y + 28)).toBeCloseTo(8);
    expect(await choice().getSize()).toEqual(whiteSize);
    expect(await lineColor("White")).toBe("#414c51");
    expect(
      (await dialog.getCSSProperty("border-bottom-color")).parsed.hex,
    ).toBe("#3e474b");
    const formBottom =
      (await form().getLocation("y")) + (await form().getSize("height"));
    const lastButtonBottom = (await closeButton().getLocation("y")) + 28;
    expect(formBottom - lastButtonBottom).toBeCloseTo(12);
  });

  it("names the tab after both players as soon as both are set", async () => {
    await typeAndPressEnter("White", "Alpha");
    await expect(field("White")).toHaveValue("Alpha");
    expect(await tabNames()).toEqual(["New game"]);

    await field("Black").setValue("Beta");
    await field("Event").click();
    await expect(tab(1)).toHaveText("Alpha - Beta");
    await expect(browser.$("header").$("aria/Close Alpha - Beta")).toExist();

    await closeButton().click();
    expect(await form().isDisplayed()).toBe(false);
    await expect(tab(1)).toHaveText("Alpha - Beta");
    await chooseBoardTool("Game", "Edit game data…");
    await expect(field("White")).toHaveValue("Alpha");
    await expect(field("Black")).toHaveValue("Beta");
  });

  it("keeps a date that Rust refuses, marks its field, and says how to write it", async () => {
    await field("Date").setValue("abc");
    await field("Round").click();

    await expect(field("Date")).toHaveAttribute("aria-invalid", "true");
    const hint = await hintOf("Date");
    await expect(hint).toHaveText(
      "Write the date as 2026.11.26. Use ?? for a part that is unknown.",
    );
    await expect(field("Date")).toHaveValue("abc");
    expect(await lineColor("Date")).toBe("#ff9b90");
    expect((await hint.getCSSProperty("font-size")).value).toBe("11px");
    expect((await hint.getCSSProperty("color")).parsed.hex).toBe("#ff9b90");
    const date = await field("Date").getLocation();
    expect(await hint.getLocation("x")).toBe(date.x);
    expect((await hint.getLocation("y")) - (date.y + 28)).toBeCloseTo(2);

    await typeAndPressEnter("Date", "26.11.2026");
    await expect(field("Date")).toHaveValue("26.11.2026");
    await expect(field("Date")).toHaveAttribute("aria-invalid", "true");
    await expect(await hintOf("Date")).toHaveText(
      "Write the date as 2026.11.26. Use ?? for a part that is unknown.",
    );
    await typeAndPressEnter("Date", "2026.11.26");

    await expect(field("Date")).toHaveAttribute("aria-invalid", "false");
    await expect(form().$("span")).not.toExist();
    await expect(field("Date")).toHaveValue("2026.11.26");
    expect(await lineColor("Date")).toBe("#414c51");
  });

  it("takes the event, the site, and the round, and a text with white space at its ends", async () => {
    await typeAndPressEnter("Event", "  Club match ");
    await expect(field("Event")).toHaveValue("Club match");
    await typeAndPressEnter("Site", "Amsterdam");
    await typeAndPressEnter("Round", "2");
    await field("Event").click();

    expect(await shownData()).toEqual({
      White: "Alpha",
      Black: "Beta",
      Event: "Club match",
      Site: "Amsterdam",
      Date: "2026.11.26",
      Round: "2",
      Result: "*",
    });
  });

  it("sets the result of the game with the choice, and an undo takes it back", async () => {
    await choose("1-0");
    await browser.waitUntil(async () => (await chosenResult()) === "1-0");

    await closeButton().click();
    await playMove("e2", "e4");
    await expect(
      browser.$$("main section[aria-label=Notation] ol li"),
    ).toBeElementsArrayOfSize(1);
    await chooseBoardTool("Game", "Edit game data…");
    expect(await chosenResult()).toBe("1-0");

    await closeButton().click();
    await browser.keys(["Control", "z"]);
    await expect(
      browser.$$("main section[aria-label=Notation] ol li"),
    ).toBeElementsArrayOfSize(0);
    await chooseBoardTool("Game", "Edit game data…");
    expect(await chosenResult()).toBe("1-0");
    await closeButton().click();
    await browser.keys(["Control", "z"]);
    await chooseBoardTool("Game", "Edit game data…");
    await browser.waitUntil(async () => (await chosenResult()) === "*");

    await closeButton().click();
    await browser.keys(["Control", "y"]);
    await chooseBoardTool("Game", "Edit game data…");
    await browser.waitUntil(async () => (await chosenResult()) === "1-0");
    await closeButton().click();
    await browser.keys(["Control", "y"]);
    await expect(
      browser.$$("main section[aria-label=Notation] ol li"),
    ).toBeElementsArrayOfSize(1);
  });

  it("keeps arrows and board clicks from changing the game while the dialog is open", async () => {
    const currentMoves = () =>
      browser.$$("main section[aria-label=Notation] [aria-current]");
    await chooseBoardTool("Game", "Edit game data…");
    await field("Site").click();
    await browser.keys("ArrowLeft");
    await clickSquare("a7");
    await clickSquare("a5");
    // Nothing is to happen, so there is nothing to wait for but time.
    await browser.pause(300);
    await expect(currentMoves()).toBeElementsArrayOfSize(1);

    expect(await drawnBoard()).toEqual([
      "rnbqkbnr",
      "pppppppp",
      "........",
      "........",
      "....P...",
      "........",
      "PPPP.PPP",
      "RNBQKBNR",
    ]);
    await expect(
      browser.$$("main section[aria-label=Notation] ol li"),
    ).toBeElementsArrayOfSize(1);
    await expect(
      browser.$("main section[aria-label=Notation] [aria-current]"),
    ).toHaveText("e4");
    await closeButton().click();
    await clickSquare("a5");
    await browser.keys("ArrowLeft");
    await expect(currentMoves()).toBeElementsArrayOfSize(0);
    await browser.keys("ArrowRight");
    await expect(currentMoves()).toBeElementsArrayOfSize(1);
  });

  it("keeps what the player types on while Rust answers the text before", async () => {
    await chooseBoardTool("Game", "Edit game data…");
    // The driver of the test is too slow to type between a text and its answer. So the
    // script sends a text with Enter and types on in the same moment, before Rust can answer.
    await browser.execute(`
      const white = document.querySelector("dialog:modal form input");
      const type = (text) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(white, text);
        white.dispatchEvent(new InputEvent("input", { bubbles: true }));
      };
      white.focus();
      type("Gamma");
      white.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      type("Gammas");
    `);

    // The name of the tab shows that the answer for the first text came.
    await expect(tab(1)).toHaveText("Gamma - Beta");
    await expect(field("White")).toHaveValue("Gammas");

    await field("Black").click();
    await expect(tab(1)).toHaveText("Gammas - Beta");

    await typeAndPressEnter("White", "Alpha");
    await expect(tab(1)).toHaveText("Alpha - Beta");
  });

  it("shows the data of each tab when its dialog opens", async () => {
    await closeButton().click();
    await browser.$("header").$("aria/New board").click();
    await expect(tab(2)).toHaveAttribute("aria-selected", "true");

    expect(await tabNames()).toEqual(["Alpha - Beta", "New game"]);
    expect(await form().isDisplayed()).toBe(false);
    await chooseBoardTool("Game", "Edit game data…");
    expect(await shownData()).toEqual({
      White: "",
      Black: "",
      Event: "",
      Site: "",
      Date: "",
      Round: "",
      Result: "*",
    });

    await closeButton().click();
    await tab(1).click();
    await expect(form()).not.toExist();
    await chooseBoardTool("Game", "Edit game data…");
    await expect(field("White")).toHaveValue("Alpha");
    expect(await shownData()).toEqual({
      White: "Alpha",
      Black: "Beta",
      Event: "Club match",
      Site: "Amsterdam",
      Date: "2026.11.26",
      Round: "2",
      Result: "1-0",
    });
    await closeButton().click();
  });

  it("asks for the game data before the first save and writes the focused field", async () => {
    mkdirSync(`${screenshots}/game-data`, { recursive: true });
    rmSync(file, { force: true });
    await browser.$("nav").$("aria/Files").click();
    await pick("New", file);
    await expect(
      browser.$('main:not([hidden]) section[aria-label="Selection"] h1'),
    ).toHaveText("new.pgn");
    await expect(
      browser.$("main:not([hidden])").$(`p=${file}`),
    ).toBeDisplayed();
    await expect(
      browser.$("main:not([hidden])").$("span=0 games"),
    ).toBeDisplayed();
    await browser.$("header").$("aria/New board").click();
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await playMove("e2", "e4");
    await expect(
      browser.$("main section[aria-label=Notation] [aria-current]"),
    ).toHaveText("e4");
    await browser.$("aria/Save").click();

    await expect(saveButton()).toBeDisplayed();
    await expect(cancelButton()).toBeDisplayed();
    await expect(gameMenu()).toHaveAttribute("aria-expanded", "false");
    expect(fileText()).toBe("");
    await field("Date").setValue("abc");
    await saveButton().click();
    await expect(field("Date")).toHaveAttribute("aria-invalid", "true");
    expect(fileText()).toBe("");
    await field("Round").click();
    await browser.keys(["Control", "s"]);
    await expect(field("Date")).toHaveValue("abc");
    expect(fileText()).toBe("");
    await field("Date").clearValue();
    await field("White").setValue("Gamma");
    expect(await saveButton().getSize("height")).toBe(28);
    expect(await cancelButton().getSize("height")).toBe(28);
    const save = await saveButton().getLocation();
    // Save ends where the right column of fields ends, and Cancel stands before it.
    expect(save.x + (await saveButton().getSize("width"))).toBeCloseTo(
      (await field("Black").getLocation("x")) +
        (await field("Black").getSize("width")),
    );
    expect(save.y - (await choice().getLocation("y")) - 28).toBeCloseTo(12);
    expect(
      save.x -
        (await cancelButton().getLocation("x")) -
        (await cancelButton().getSize("width")),
    ).toBeCloseTo(8);
    await expect(board().$("piece.anim")).not.toExist();
    const picture = await browser.saveScreenshot(
      `${screenshots}/game-data.png`,
    );
    expect({
      width: picture.readUInt32BE(16),
      height: picture.readUInt32BE(20),
    }).toEqual({ width: 1280, height: 800 });

    await saveButton().click();

    await expect(tab(3).$("span:empty")).not.toExist();
    expect(await form().isDisplayed()).toBe(false);
    expect(fileText()).toBe('[White "Gamma"]\n\n1. e4 *\n');
  });

  it("keeps a cancelled game unsaved and accepts Enter outside a field", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(4)).toHaveAttribute("aria-selected", "true");
    await playMove("d2", "d4");
    await expect(
      browser.$("main section[aria-label=Notation] [aria-current]"),
    ).toHaveText("d4");
    const firstGame = '[White "Gamma"]\n\n1. e4 *\n';

    await chooseBoardTool("Game", "Save as new game");
    await expect(saveButton()).toBeDisplayed();
    await cancelButton().click();
    expect(await form().isDisplayed()).toBe(false);
    expect(fileText()).toBe(firstGame);

    await browser.keys(["Control", "s"]);
    await field("White").setValue("Anand");
    nativeKey("escape");
    await expect(form()).not.toExist();
    await expect(tab(4).$("span:empty")).toExist();
    expect(fileText()).toBe(firstGame);

    await browser.keys(["Control", "s"]);
    await expect(saveButton()).toBeDisplayed();
    await expect(cancelButton()).toBeDisplayed();
    await expect(field("White")).toHaveValue("Anand");
    expect(fileText()).toBe(firstGame);
    await cancelButton().click();

    expect(await form().isDisplayed()).toBe(false);
    await expect(tab(4).$("span:empty")).toExist();
    expect(fileText()).toBe(firstGame);

    await browser.keys(["Control", "s"]);
    await expect(saveButton()).toBeDisplayed();
    // The driver's click sends no press, so it leaves the focus on the first button.
    await nativeClick(browser, browser.$("dialog:modal h2"));
    await browser.waitUntil(() =>
      browser.execute<boolean, []>(
        'return ["BODY", "DIALOG"].includes(document.activeElement.tagName);',
      ),
    );
    // Enter counts as outside a field only when no control of the dialog holds the focus.
    const focused: unknown = await browser.execute(
      "return document.activeElement.tagName;",
    );
    expect(["BODY", "DIALOG"]).toContain(focused);
    nativeKey("enter");

    await expect(tab(4).$("span:empty")).not.toExist();
    expect(await form().isDisplayed()).toBe(false);
    expect(fileText()).toBe(`${firstGame}\n[White "Anand"]\n\n1. d4 *\n`);
  });

  it("saves the next move in place as soon as the player clicks Save", async () => {
    await tab(3).click();
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await playMove("e7", "e5");
    await expect(
      browser.$("main section[aria-label=Notation] [aria-current]"),
    ).toHaveText("e5");
    await browser.$("aria/Save").click();

    await expect(tab(3).$("span:empty")).not.toExist();
    expect(await form().isDisplayed()).toBe(false);
    expect(fileText()).toBe(
      '[White "Gamma"]\n\n1. e4 e5 *\n\n[White "Anand"]\n\n1. d4 *\n',
    );
  });

  it("cancels the first save when Enter is pressed on Cancel", async () => {
    const before = fileText();
    await browser.$("header").$("aria/New board").click();
    await expect(tab(5)).toHaveAttribute("aria-selected", "true");
    await playMove("c2", "c4");
    await browser.keys(["Control", "s"]);
    await expect(cancelButton()).toBeDisplayed();
    await browser.execute("arguments[0].focus();", await cancelButton());
    await expect(cancelButton()).toBeFocused();

    nativeKey("enter");

    await expect(gameMenu()).toBeDisplayed();
    expect(await form().isDisplayed()).toBe(false);
    expect(fileText()).toBe(before);
    await expect(tab(5).$("span:empty")).toExist();
  });

  it("keeps a refused first save in the dialog and lets the player retry", async () => {
    await browser.keys(["Control", "s"]);
    await expect(saveButton()).toBeDisplayed();
    renameSync(file, `${file}.backup`);
    mkdirSync(file);
    try {
      await saveButton().click();
      await expect(browser.$('dialog:modal [role="alert"]')).toHaveText(
        "The file cannot be written. Is a directory (os error 21)",
      );
      await expect(
        browser.$('main:not([hidden]) > [role="alert"]'),
      ).not.toExist();
      await expect(tab(5).$("span:empty")).toExist();
    } finally {
      rmdirSync(file);
      renameSync(`${file}.backup`, file);
    }
    await browser.keys(["Control", "s"]);
    await expect(form()).not.toExist();
    await expect(tab(5).$("span:empty")).not.toExist();
    expect(fileText()).toContain("1. c4 *");
  });

  it("opens Save game in the middle of the window on the first Ctrl+S", async () => {
    const destination = `${screenshots}/game-data/match.pgn`;
    mkdirSync(`${screenshots}/game-data`, { recursive: true });
    copyFileSync(
      new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
      destination,
    );
    await browser.$("nav").$("aria/Files").click();
    await pick("File", destination);
    await expect(
      browser.$('main:not([hidden]) section[aria-label="Selection"] h1'),
    ).toHaveText("match.pgn");
    await browser.$("header").$("aria/New board").click();
    await playMove("e2", "e4");
    const notation = browser.$("main section[aria-label=Notation] ol");
    const location = await notation.getLocation();

    await browser.keys(["Control", "s"]);

    const dialog = browser.$("dialog:modal");
    await expect(dialog.$("h2")).toHaveText("Save game");
    expect(await dialog.getComputedLabel()).toBe("Save game");
    const { x, y } = await dialog.getLocation();
    const { width, height } = await dialog.getSize();
    expect(x + width / 2).toBeCloseTo(640, 0);
    expect(y + height / 2).toBeCloseTo(400, 0);
    expect(await dialog.$$("label").map((label) => label.getText())).toEqual([
      "White",
      "Black",
      "Event",
      "Site",
      "Date",
      "Round",
      "Result",
    ]);
    expect(await dialog.$$("button").map((button) => button.getText())).toEqual(
      ["Existing PGN…", "New PGN…", "Cancel", "Save"],
    );
    // The page behind gets darker also in the dark theme, and the last button is the main one.
    const colours = await inWindow<string[]>(
      browser,
      `const dialog = document.querySelector("dialog:modal");
       return [
         getComputedStyle(dialog, "::backdrop"),
         ...[...dialog.querySelectorAll("button")].slice(-2).map((button) => getComputedStyle(button)),
       ].map((style) => style.backgroundColor);`,
    );
    expect(colours).toEqual([
      "rgba(0, 0, 0, 0.45)",
      "rgb(34, 41, 45)",
      "rgb(121, 215, 193)",
    ]);
    await expect(notation.$("[aria-current]")).toHaveText("e4");
    expect(await notation.getLocation()).toEqual(location);
    await expect(
      browser.$("main section[aria-label=Notation] form"),
    ).not.toExist();
    await expect(notation.$("span=1.")).toBeDisplayed();
    await field("White").setValue("Carlsen");
    await field("Black").setValue("Caruana");
    // Without a window manager, native keys go to the window under the pointer.
    await nativeClick(browser, field("Black"));
    nativeKey("enter");
    await expect(dialog).not.toExist();
    const selected = () =>
      browser.$('header [role="tab"][data-board-tab][aria-selected="true"]');
    await expectText(() => selected(), "Carlsen - Caruana");
    await expect(selected().$("span:empty")).not.toExist();
    await browser.$("header").$("button=match.pgn").click();
    const last = browser.$("main:not([hidden]) table tbody tr:last-child");
    expect(await last.$$("td").map((cell) => cell.getText())).toEqual([
      "3",
      "Carlsen",
      "Caruana",
      "*",
      "?",
      "?",
    ]);
  });

  it("saves a move and edited game data in place for a game opened from PGN files", async () => {
    const first = browser.$("main:not([hidden]) table tbody tr:first-child");
    await nativeClick(browser, first, "double");
    const selected = () =>
      browser.$('header [role="tab"][data-board-tab][aria-selected="true"]');
    await expectText(() => selected(), "Alpha - Beta");
    await playMove("d2", "d4");
    await expect(selected().$("span:empty")).toExist();
    await browser.keys(["Control", "s"]);
    await expect(selected().$("span:empty")).not.toExist();
    await expect(browser.$("dialog:modal")).not.toExist();

    await chooseBoardTool("Game", "Edit game data…");
    await expect(browser.$("dialog:modal h2")).toHaveText("Game data");
    await field("White").setValue("Kramnik");
    await closeButton().click();
    await expect(form()).not.toExist();
    await expectText(() => selected(), "Kramnik - Beta");
    await expect(selected().$("span:empty")).toExist();
    await browser.keys(["Control", "s"]);
    await expect(selected().$("span:empty")).not.toExist();
    await expect(browser.$("dialog:modal")).not.toExist();
    await browser.$("header").$("button=match.pgn").click();
    expect(await first.$$("td").map((cell) => cell.getText())).toEqual([
      "1",
      "Kramnik",
      "Beta",
      "1-0",
      "2024.01.01",
      "Example",
    ]);
  });
});
