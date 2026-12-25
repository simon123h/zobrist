import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { browser, expect } from "@wdio/globals";
import {
  boardMenuEntry,
  chooseBoardTool,
  clickAt,
  fromMiddleOfBoard,
  showBoardTile,
} from "./board";
import { answerNextPicker, pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { boardAction } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
// The test changes files only in this folder.
const work = `${screenshots}/saved-game`;
const fixture = fileURLToPath(
  new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
);
const file = `${work}/clean.pgn`;
const fileText = () => readFileSync(file, "utf8");

const board = () => browser.$("main:not([hidden])[data-game] cg-board");
const tab = (positionFromLeft: number) =>
  browser.$(
    `header [role="tablist"] > :nth-child(${positionFromLeft} of :has(> [data-board-tab])) [role="tab"]`,
  );
const tabs = () => browser.$$('header [role="tab"][data-board-tab]');
const dot = (positionFromLeft: number) => tab(positionFromLeft).$("span:empty");
const closeButton = (positionFromLeft: number) =>
  browser.$(
    `header [role="tablist"] > :nth-child(${positionFromLeft} of :has(> [data-board-tab])) > [aria-label^="Close "]`,
  );
const canSaveAsNewGame = async () => {
  const enabled = await (
    await boardMenuEntry("Game", "Save as new game")
  ).isEnabled();
  await browser.keys("Escape");
  return enabled;
};
const refusedSave = () => browser.$('main:not([hidden]) > [role="alert"]');
const form = () => browser.$("dialog:modal form");
const confirmSave = () => form().$("aria/Save").click();
const question = () => browser.$('dialog[aria-labelledby="close-message"]');
const answer = (name: "Cancel" | "Discard" | "Save") =>
  question().$(`button=${name}`);
const commentField = () =>
  browser.$("main section[aria-label=Comments]").$("aria/Comment");

/** The notation as text, with the current move in brackets. */
async function notation() {
  // The test code has no types of the window, so the script is a string and its result has no type.
  const text: unknown = await browser.execute(`
    const texts = document.createTreeWalker(document.querySelector("main section[aria-label=Notation] ol"), NodeFilter.SHOW_TEXT);
    const parts = [];
    while (texts.nextNode()) {
      const text = texts.currentNode.textContent;
      const isCurrent = texts.currentNode.parentElement.hasAttribute("aria-current");
      parts.push(isCurrent ? "[" + text + "]" : text);
    }
    return parts.join(" ");
  `);
  return text;
}

async function playMove(from: string, to: string) {
  const movesBefore = await browser.$$(
    "main section[aria-label=Notation] ol li",
  ).length;
  await clickAt(board(), await fromMiddleOfBoard(from));
  await clickAt(board(), await fromMiddleOfBoard(to));
  await browser.waitUntil(
    async () =>
      (await browser.$$("main section[aria-label=Notation] ol li").length) ===
      movesBefore + 1,
    { timeoutMsg: `the notation did not get the move ${from}${to}` },
  );
}

async function showFilesPage(path = file) {
  const existing = browser.$(
    `header [role=tab][title=${JSON.stringify(path)}]`,
  );
  if (await existing.isExisting()) {
    await existing.click();
    await expect(existing).toHaveAttribute("aria-selected", "true");
    return;
  }
  await browser.$("nav").$("aria/Files").click();
  await expect(browser.$("main:not([hidden]) h1")).toHaveText("Files");
}

const rows = () => browser.$$("main:not([hidden]) table tbody tr");
const openRow = (row: number) =>
  nativeClick(
    browser,
    browser.$(`main:not([hidden]) table tbody tr:nth-child(${row})`),
    "double",
  );
async function listedGames() {
  const texts: string[][] = [];
  for (const row of await rows().getElements()) {
    texts.push(await row.$$("td").map((cell) => cell.getText()));
  }
  return texts;
}

/** The text of every field of the form and of its choice. */
async function shownData() {
  const result: unknown = await browser.execute(`
    return document.querySelector("dialog:modal form select[id]").selectedOptions[0].textContent;
  `);
  const texts: Record<string, unknown> = { Result: result };
  for (const name of ["White", "Black", "Event", "Site", "Date", "Round"]) {
    texts[name] = await form().$(`aria/${name}`).getValue();
  }
  return texts;
}

const firstGame = `[Event "Example"]
[Site "?"]
[Date "2024.01.01"]
[Round "1"]
[White "Alpha"]
[Black "Beta"]
[Result "1-0"]

1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6?? {Overlooks the mate.} (3... g6 4. Qf3) 4. Qxf7# 1-0
`;
const secondGame = (white: string) => `[Event "Example"]
[Site "?"]
[Date "2024.01.01"]
[Round "2"]
[White "${white}"]
[Black "Delta"]
[Result "0-1"]

1. f3 e5 2. g4 Qh4# {Fool's mate} 0-1
`;
const newGame = `1. e4 e5 *
`;
// The first game as zobrist writes it, with the variation that the test plays.
const firstGameWithVariation = `[Event "Example"]
[Site "?"]
[Date "2024.01.01"]
[Round "1"]
[White "Alpha"]
[Black "Beta"]
[Result "1-0"]

1. e4 (1. d4) 1... e5 2. Qh5 Nc6 3. Bc4 Nf6 $4 {Overlooks the mate.} (3... g6 4. Qf3) 4. Qxf7# 1-0
`;

describe("the games of a file in tabs", () => {
  before(async () => {
    // Before each command the service asks a second plugin which window has the focus, and
    // the app does not carry that plugin. A window that the test chose itself turns that off.
    await browser.switchToWindow("main");
    removeFolder(work);
    mkdirSync(work, { recursive: true });
    copyFileSync(fixture, file);
  });

  it("asks for a PGN destination on the board before it saves a new game", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(board()).toExist();
    expect(await boardAction("Save").isEnabled()).toBe(false);
    expect(await canSaveAsNewGame()).toBe(false);
    await expect(dot(1)).not.toExist();

    await playMove("e2", "e4");

    await expect(tab(1)).toHaveAttribute("aria-label", "New game, not saved");
    await expect(tab(1)).toHaveText("New game");
    expect(await boardAction("Save").isEnabled()).toBe(true);
    expect(await canSaveAsNewGame()).toBe(true);

    await boardAction("Save").click();

    await expect(form().$("aria/Save")).toBeDisabled();
    await expect(form().$("button=Existing PGN…")).toBeEnabled();
    await expect(form().$("button=New PGN…")).toBeEnabled();
    await form().$("button=Cancel").click();
    await expect(form()).not.toExist();
    await expect(dot(1)).toExist();
    expect(fileText()).toBe(readFileSync(fixture, "utf8"));

    await playMove("e7", "e5");
    await expect(refusedSave()).not.toExist();
  });

  it("opens a game of the list in a tab", async () => {
    await showFilesPage();
    await pick("File", file);
    await expect(rows()).toBeElementsArrayOfSize(2);

    await openRow(2);

    await expect(tab(2)).toHaveAttribute("aria-selected", "true");
    await expect(tab(2)).toHaveText("Gamma - Delta");
    expect(await tab(2).getAttribute("aria-label")).toBeNull();
    await expect(dot(2)).not.toExist();
    expect(await notation()).toBe("1. f3 e5 2. g4 Qh4#");
    expect(await browser.$$("main[data-game] cg-board piece").length).toBe(32);
    expect(
      await browser.$$("main[data-game] cg-board square.last-move").length,
    ).toBe(0);
    expect(await form().isDisplayed()).toBe(false);
    await chooseBoardTool("Game", "Edit game data…");
    expect(await shownData()).toEqual({
      White: "Gamma",
      Black: "Delta",
      Event: "Example",
      Site: "?",
      Date: "2024.01.01",
      Round: "2",
      Result: "0-1",
    });
    await form().$("button=Close").click();
    expect(await boardAction("Save").isEnabled()).toBe(false);
    expect(await canSaveAsNewGame()).toBe(true);
  });

  it("shows the tab of a game that is open already", async () => {
    await showFilesPage();
    await openRow(2);

    await expect(tab(2)).toHaveAttribute("aria-selected", "true");
    await expect(tabs()).toBeElementsArrayOfSize(2);
  });

  it("shows a dot while the game has changes, and Save writes the game into its place", async () => {
    await browser.keys("End");
    await browser.waitUntil(
      async () => (await notation()) === "1. f3 e5 2. g4 [Qh4#]",
    );
    await showBoardTile("Comments");
    await commentField().setValue("Fool's mate");
    await clickAt(board(), await fromMiddleOfBoard("a5"));

    await expect(dot(2)).toExist();
    await expect(tab(2)).toHaveAttribute(
      "aria-label",
      "Gamma - Delta, not saved",
    );
    await expect(tab(2)).toHaveText("Gamma - Delta");
    expect(await boardAction("Save").isEnabled()).toBe(true);
    expect(await dot(2).getSize()).toEqual({ width: 6, height: 6 });
    expect((await dot(2).getCSSProperty("background-color")).parsed.hex).toBe(
      "#79d7c1",
    );
    const fromDotToName: unknown = await browser.execute(`
      const dot = document.querySelector('header [role="tab"][data-board-tab][aria-selected="true"] span');
      const name = document.createRange();
      name.selectNodeContents(dot.nextSibling);
      return name.getBoundingClientRect().x - dot.getBoundingClientRect().right;
    `);
    expect(fromDotToName).toBeCloseTo(6);
    expect(fileText()).toBe(readFileSync(fixture, "utf8"));

    // A click of the driver on a row of the list leaves the focus on the entry of the icon
    // bar, where the click of a player takes it away. The picture shows what a player sees.
    await browser.execute("document.activeElement.blur();");
    const picture = await browser.saveScreenshot(
      `${screenshots}/saved-game.png`,
    );
    // A PNG file holds its width and its height at these two places.
    expect({
      width: picture.readUInt32BE(16),
      height: picture.readUInt32BE(20),
    }).toEqual({ width: 1280, height: 800 });

    await boardAction("Save").click();

    await expect(dot(2)).not.toExist();
    expect(await tab(2).getAttribute("aria-label")).toBeNull();
    expect(await boardAction("Save").isEnabled()).toBe(false);
    expect(fileText()).toBe(`${firstGame}\n${secondGame("Gamma")}`);
    expect(fileText().split("\n").slice(0, 9)).toEqual(
      readFileSync(fixture, "utf8").split("\n").slice(0, 9),
    );
  });

  it("saves with Ctrl+S what a field of the form holds, and the list shows it", async () => {
    await chooseBoardTool("Game", "Edit game data…");
    await form().$("aria/White").setValue("Epsilon");
    await browser.keys(["Control", "s"]);

    await expect(tab(2)).toHaveText("Epsilon - Delta");
    await browser.waitUntil(
      async () => fileText() === `${firstGame}\n${secondGame("Epsilon")}`,
      { timeoutMsg: "the file did not get the name that the field held" },
    );
    await expect(dot(2)).not.toExist();

    await form().$("button=Close").click();
    await showFilesPage();
    expect(await listedGames()).toEqual([
      ["1", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
      ["2", "Epsilon", "Delta", "0-1", "2024.01.01", "Example"],
    ]);
  });

  it("adds a new game to the file of the PGN files page as its last game", async () => {
    await tab(1).click();
    await expect(dot(1)).toExist();

    await boardAction("Save").click();
    await confirmSave();

    await expect(dot(1)).not.toExist();
    await expect(refusedSave()).not.toExist();
    expect(fileText()).toBe(
      `${firstGame}\n${secondGame("Epsilon")}\n${newGame}`,
    );

    await showFilesPage();
    await expect(rows()).toBeElementsArrayOfSize(3);
    expect(await listedGames()).toEqual([
      ["1", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
      ["2", "Epsilon", "Delta", "0-1", "2024.01.01", "Example"],
      ["3", "?", "?", "*", "?", "?"],
    ]);
  });

  it("adds a game of a file once more with Save as new game and keeps the game as it was", async () => {
    await tab(2).click();
    await expect(tab(2)).toHaveAttribute("aria-selected", "true");

    await chooseBoardTool("Game", "Save as new game");
    expect(fileText()).toBe(
      `${firstGame}\n${secondGame("Epsilon")}\n${newGame}`,
    );
    await confirmSave();

    await browser.waitUntil(
      async () =>
        fileText() ===
        `${firstGame}\n${secondGame("Epsilon")}\n${newGame}\n${secondGame("Epsilon")}`,
      { timeoutMsg: "the file did not get the game as its last game" },
    );
    await expect(dot(2)).not.toExist();

    await showFilesPage();
    await expect(rows()).toBeElementsArrayOfSize(4);
    expect(await listedGames()).toEqual([
      ["1", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
      ["2", "Epsilon", "Delta", "0-1", "2024.01.01", "Example"],
      ["3", "?", "?", "*", "?", "?"],
      ["4", "Epsilon", "Delta", "0-1", "2024.01.01", "Example"],
    ]);
  });

  it("keeps every byte of a file that another program changed, and says what to do", async () => {
    await openRow(1);
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await expect(tab(3)).toHaveText("Alpha - Beta");

    // Another program puts a game before all others.
    const changedOutside = `[White "Outside"]\n\n1. d4 *\n\n${fileText()}`;
    writeFileSync(file, changedOutside);
    await playMove("d2", "d4");
    await expect(dot(3)).toExist();

    await boardAction("Save").click();

    await expect(refusedSave()).toHaveText(
      "The file changed since this game was opened. Save it as a new game.",
    );
    await expect(dot(3)).toExist();
    expect(fileText()).toBe(changedOutside);

    await chooseBoardTool("Game", "Save as new game");
    await confirmSave();

    await expect(refusedSave()).not.toExist();
    await expect(dot(3)).not.toExist();
    expect(fileText()).toBe(`${changedOutside}\n${firstGameWithVariation}`);
    await showFilesPage();
    await expect(rows()).toBeElementsArrayOfSize(6);
    expect(await listedGames()).toEqual([
      ["1", "Outside", "?", "*", "?", "?"],
      ["2", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
      ["3", "Epsilon", "Delta", "0-1", "2024.01.01", "Example"],
      ["4", "?", "?", "*", "?", "?"],
      ["5", "Epsilon", "Delta", "0-1", "2024.01.01", "Example"],
      ["6", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
    ]);
  });

  it("asks before it closes a tab whose game has changes", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(4)).toHaveAttribute("aria-selected", "true");
    await playMove("e2", "e4");
    await expect(dot(4)).toExist();
    expect(await tab(4).getSize()).toEqual({ width: 160, height: 28 });

    await nativeClick(browser, closeButton(4));

    await expect(question().$("h2")).toHaveText("Save changes to New game?");
    await expect(browser.$$("dialog:modal")).toBeElementsArrayOfSize(1);
    expect(
      await question()
        .$$("button")
        .map((button) => button.getText()),
    ).toEqual(["Cancel", "Discard", "Save"]);
    expect(
      await browser.execute(`
        const { left, right, top, bottom } = document.querySelector("dialog:modal").getBoundingClientRect();
        return [left + right - innerWidth, top + bottom - innerHeight].every((offset) => Math.abs(offset) <= 2);
      `),
    ).toBe(true);
    await expect(tabs()).toBeElementsArrayOfSize(4);
    await expect(tab(4)).toHaveText("New game");
    await browser.saveScreenshot(`${screenshots}/close-question.png`);

    await expect(answer("Cancel")).toBeFocused();
    for (const [key, name] of [
      ["tab", "Discard"],
      ["tab", "Save"],
      ["tab", "Cancel"],
      ["shift-tab", "Save"],
    ] as const) {
      nativeKey(key);
      await expect(answer(name)).toBeFocused();
    }
    nativeKey("escape");
    await expect(question()).not.toExist();
    expect(await notation()).toBe("1. [e4]");

    await nativeClick(browser, closeButton(4));
    await nativeClick(browser, answer("Cancel"));
    await expect(question()).not.toExist();
    await expect(tabs()).toBeElementsArrayOfSize(4);
    expect(await notation()).toBe("1. [e4]");
    await expect(dot(4)).toExist();

    await nativeClick(browser, closeButton(4));
    await nativeClick(browser, answer("Discard"));

    await expect(tabs()).toBeElementsArrayOfSize(3);
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
  });

  it("closes a tab without changes at once", async () => {
    await expect(dot(1)).not.toExist();

    await closeButton(1).click();

    await expect(tabs()).toBeElementsArrayOfSize(2);
    await expect(tab(1)).toHaveText("Epsilon - Delta");
  });

  it("asks before it closes a tab whose last change is still on its way to Rust", async () => {
    await tab(1).click();
    await expect(tab(1)).toHaveAttribute("aria-selected", "true");
    await expect(dot(1)).not.toExist();
    await chooseBoardTool("Game", "Edit game data…");
    await form().$("aria/Site").setValue("Amsterdam");

    // Send the field and close the tab before Rust can answer its edit.
    await browser.execute(`
      document.querySelector("dialog:modal form button").click();
      return Promise.resolve().then(() => {
        if (document.querySelector("dialog:modal")) throw Error("Game data is still open");
        document.querySelector('header [role="tablist"] > :nth-child(1 of :has(> [data-board-tab])) > [aria-label^="Close "]').click();
      });
    `);

    await expect(question().$("h2")).toHaveText(
      "Save changes to Epsilon - Delta?",
    );
    await expect(tabs()).toBeElementsArrayOfSize(2);
    await answer("Cancel").click();
    await expect(tab(1)).toHaveText("Epsilon - Delta");
    await expect(dot(1)).toExist();
  });

  it("keeps a new game open when its save is cancelled, also after a later save", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await playMove("d2", "d4");
    await closeButton(3).click();
    await answer("Save").click();
    await expect(form().$("aria/Save")).toBeEnabled();
    await answerNextPicker("PickPgnPath", null);
    await form().$("button=New PGN…").click();
    await browser.waitUntil(async () =>
      Boolean(await browser.execute("return window.pickerRequest")),
    );
    await expect(form().$("button=Cancel")).toBeEnabled();
    await form().$("button=Cancel").click();
    await expect(form()).not.toExist();
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await expect(dot(3)).toExist();
    expect(await notation()).toBe("1. [d4]");

    await browser.keys(["Control", "s"]);

    await confirmSave();
    await expect(dot(3)).not.toExist();
    await expect(tabs()).toBeElementsArrayOfSize(3);
    await closeButton(3).click();
    await expect(tabs()).toBeElementsArrayOfSize(2);
  });

  it("reads the file again when a game of the list does not open", async () => {
    await showFilesPage();
    await expect(rows()).toBeElementsArrayOfSize(7);
    // Another program leaves one game in the file.
    writeFileSync(file, firstGame);

    await openRow(7);

    await expect(rows()).toBeElementsArrayOfSize(1);
    expect(await listedGames()).toEqual([
      ["1", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
    ]);
    await expect(tabs()).toBeElementsArrayOfSize(2);
  });

  it("saves with Ctrl+S a comment that is typed and not sent", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await playMove("e2", "e4");
    await showBoardTile("Comments");
    await commentField().setValue("King's pawn");

    await browser.keys(["Control", "s"]);

    await confirmSave();
    await browser.waitUntil(
      async () => fileText() === `${firstGame}\n1. e4 {King's pawn} *\n`,
      { timeoutMsg: "the file did not get the comment that the field held" },
    );
    await expect(dot(3)).not.toExist();
    await expect(commentField()).toHaveValue("King's pawn");
  });

  it("adds just one copy when Save as new game is double-clicked", async () => {
    const path = `${work}/double-click.pgn`;
    writeFileSync(path, newGame);
    await showFilesPage();
    await pick("File", path);
    await expect(rows()).toBeElementsArrayOfSize(1);
    await openRow(1);
    const saveAsNew = await boardMenuEntry("Game", "Save as new game");
    await expect(saveAsNew).toBeEnabled();

    // The window driver reports a click count of one even on the second click.
    await browser.execute(
      `const button = arguments[0];
       for (const [type, detail] of [["click", 1], ["click", 2], ["dblclick", 2]]) {
         button.dispatchEvent(new MouseEvent(type, { bubbles: true, detail }));
       }`,
      await saveAsNew,
    );
    await expect(browser.$$("dialog:modal form")).toBeElementsArrayOfSize(1);
    expect(readFileSync(path, "utf8")).toBe(newGame);
    await confirmSave();

    await showFilesPage(path);
    await expect(rows()).toBeElementsArrayOfSize(2);
    expect(readFileSync(path, "utf8")).toBe(`${newGame}\n${newGame}`);
    await browser.saveScreenshot(`${screenshots}/save-as-new-double-click.png`);
  });

  it("closes only the game that the question saved, and not after a failed save", async () => {
    const path = `${work}/close.pgn`;
    writeFileSync(path, "1. e4 *\n");
    await showFilesPage();
    await pick("File", path);
    await expect(rows()).toBeElementsArrayOfSize(1);
    const before = await tabs().length;
    const edited = before + 1;
    await openRow(1);
    await expect(tabs()).toBeElementsArrayOfSize(edited);
    await browser.$("main section[aria-label=Notation]").$("button=e4").click();
    await expect(
      browser.$("main section[aria-label=Notation] [aria-current]"),
    ).toHaveText("e4");
    await playMove("e7", "e5");
    await expect(dot(edited)).toExist();

    // Another program puts a game before this one, so the game cannot be replaced.
    const changedOutside = '[White "Outside"]\n\n1. d4 *\n\n1. e4 *\n';
    writeFileSync(path, changedOutside);
    await tab(1).click();
    await expect(tab(1)).toHaveAttribute("aria-selected", "true");
    await closeButton(edited).click();
    await answer("Save").click();
    await expect(refusedSave()).toHaveText(
      "The file changed since this game was opened. Save it as a new game.",
    );
    await expect(question()).not.toExist();
    await expect(tab(edited)).toHaveAttribute("aria-selected", "true");
    await expect(dot(edited)).toExist();
    expect(await notation()).toBe("1. e4 [e5]");
    expect(readFileSync(path, "utf8")).toBe(changedOutside);

    await chooseBoardTool("Game", "Save as new game");
    await confirmSave();
    await expect(dot(edited)).not.toExist();
    await expect(tabs()).toBeElementsArrayOfSize(edited);

    await playMove("g1", "f3");
    await expect(dot(edited)).toExist();
    await browser.keys(["Control", "w"]);
    await answer("Save").click();
    await expect(tabs()).toBeElementsArrayOfSize(before);
    expect(readFileSync(path, "utf8")).toBe(
      `${changedOutside}\n1. e4 e5 2. Nf3 *\n`,
    );

    await showFilesPage(path);
    await expect(rows()).toBeElementsArrayOfSize(3);
    await openRow(3);
    await expect(tabs()).toBeElementsArrayOfSize(edited);
    expect(await notation()).toBe("1. e4 e5 2. Nf3");
  });
});
