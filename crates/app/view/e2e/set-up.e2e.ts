import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { browser, expect } from "@wdio/globals";
import {
  boardMenuEntry,
  chooseBoardTool,
  expectBoard,
  rightClick,
  showBoardTile,
  startPositionWithWhiteAtBottom,
} from "./board";
import { pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const named = (name: string) =>
  browser.$("main:not([hidden])").$(`aria/${name}`);
const fen = () => named("FEN");
const notation = () => browser.$("main section[aria-label=Notation] ol");
const tabs = () => browser.$$("header [role=tab][data-board-tab]");
const tools = ["Set up position…", "Copy FEN", "Copy PGN", "Paste PGN…"];

const afterWhitePawn =
  "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
const empty = "8/8/8/8/8/8/8/8 w - - 0 1";
const threePieces = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1";
const drawnThreePieces = [
  "....k...",
  "........",
  "........",
  "........",
  "........",
  "........",
  "....P...",
  "....K...",
];
const drawnAfterWhitePawn = [
  "rnbqkbnr",
  "pppppppp",
  "........",
  "........",
  "....P...",
  "........",
  "PPPP.PPP",
  "RNBQKBNR",
];

async function onBoard(event: string, square: string) {
  await browser.execute(`
    const board = document.querySelector("main[data-game] cg-board");
    const { x, y, width } = board.getBoundingClientRect();
    const square = "${square}";
    board.dispatchEvent(new MouseEvent("${event}", {
      bubbles: true, cancelable: true, view: window, button: 0,
      buttons: ${event === "mouseup" || event === "click" ? 0 : 1},
      clientX: x + ("abcdefgh".indexOf(square[0]) + 0.5) * (width / 8),
      clientY: y + (8 - Number(square[1]) + 0.5) * (width / 8),
    }));
  `);
}

async function clickSquare(square: string) {
  await onBoard("mousedown", square);
  await onBoard("mouseup", square);
  await onBoard("click", square);
}

async function play(from: string, to: string) {
  const moves = browser.$$("main section[aria-label=Notation] ol li");
  const before = await moves.length;
  await clickSquare(from);
  await clickSquare(to);
  await expect(
    browser.$$("main section[aria-label=Notation] ol li"),
  ).toBeElementsArrayOfSize(before + 1);
}

async function expectMoves(moves: string[]) {
  await expect(
    browser.$$("main section[aria-label=Notation] ol li"),
  ).toBeElementsArrayOfSize(moves.length);
  expect(
    await browser.execute(`
    return [...document.querySelectorAll("main section[aria-label=Notation] ol li")].map(move => move.textContent)
  `),
  ).toEqual(moves);
}

async function expectSetupAvailable() {
  await expect(await boardMenuEntry("Edit", "Set up position…")).toBeEnabled();
  await browser.keys("Escape");
}

async function expectPanelTools() {
  expect(await named("Turn the board").isEnabled()).toBe(true);
  for (const name of tools) {
    expect(await (await boardMenuEntry("Edit", name)).isEnabled()).toBe(false);
  }
  await browser.keys("Escape");
  expect(await notation().isDisplayed()).toBe(false);
}

const copyStatus = "main:not([hidden]) output";

async function focusEditEntry(name: string) {
  const button = await boardMenuEntry("Edit", name);
  await expect(button).toBeEnabled();
  await browser.execute("arguments[0].focus()", button);
  await expect(button).toBeFocused();
}

// The confirmation disappears by itself, so the page keeps it for a slow driver.
async function copyFrom(name: "Copy FEN" | "Copy PGN") {
  await focusEditEntry(name);
  await browser.execute(`
    const output = document.querySelector("${copyStatus}");
    window.copyConfirmation = "";
    window.copyObserver = new MutationObserver(() => {
      if (!window.copyConfirmation && output.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
        window.copyConfirmation = output.innerText;
    });
    window.copyObserver.observe(output, { characterData: true, childList: true, subtree: true });
  `);
  try {
    nativeKey("enter");
    return await browser.waitUntil(
      () => browser.execute<string, []>("return window.copyConfirmation"),
      { timeoutMsg: `The window did not confirm ${name}` },
    );
  } finally {
    await browser.execute(
      "window.copyObserver.disconnect(); delete window.copyObserver; delete window.copyConfirmation;",
    );
  }
}

async function pasteInto(name: string) {
  await browser.execute(
    "arguments[0].focus(); arguments[0].select()",
    await named(name).getElement(),
  );
  nativeKey("paste");
}

// Copy the supplied text from a separate field so the receiving field gets a real paste.
async function pasteText(name: string, text: string) {
  await browser.execute(
    `
    const source = document.createElement("textarea");
    source.value = arguments[0];
    source.addEventListener("copy", () => { source.dataset.copied = "true"; });
    document.body.append(source);
    source.focus();
    source.select();
  `,
    text,
  );
  try {
    nativeKey("copy-selection");
    await expect(browser.$("body > textarea")).toHaveAttribute(
      "data-copied",
      "true",
    );
  } finally {
    await browser.execute('document.querySelector("body > textarea").remove()');
  }
  await pasteInto(name);
  await expect(named(name)).toHaveValue(text);
}

describe("recorded evaluation and move times in a PGN file", () => {
  let directory: string;
  const evaluations = () =>
    browser.$$(
      'main section[aria-label=Notation] [aria-label="Recorded move values"] li',
    );
  const selectedTab = () =>
    browser.$("header [role=tab][data-board-tab][aria-selected=true]");

  before(async () => {
    mkdirSync(screenshots, { recursive: true });
    directory = mkdtempSync(`${screenshots}/readings-`);
    const file = `${directory}/recorded.pgn`;
    writeFileSync(
      file,
      [
        '[White "Alex"]\n[WhiteTitle "IM"]\n[WhiteFed "GER"]\n[WhiteElo "2446"]\n[Black "Sam"]\n[BlackTitle "GM"]\n[BlackFed "NED"]\n[BlackElo "2558"]\n\n1. e4 {Centre. [%eval 0.34,18] [%clk 0:04:59]} e5 {[%clk 0:04:56] [%emt 0:00:04]} (1... c5 {[%eval -0.25]}) 2. Nf3 *',
        '[White "Mate"]\n\n1. f3 e5 2. g4 {[%eval #-1]} Qh4# *',
        '[White "Plan"]\n\n1. d4 {Plan. [%clk later]} *',
        '[White "Carlsen, Magnus"]\n[WhiteTitle "GM"]\n[WhiteFed "NOR"]\n[WhiteElo "2830"]\n\n1. e4 e5 (1... c5) *\n',
      ].join("\n\n"),
    );
    await browser.$("nav").$("aria/Files").click();
    await pick("File", file);
    await expect(
      browser.$$("main:not([hidden]) table tbody tr"),
    ).toBeElementsArrayOfSize(4);
  });
  after(() => removeFolder(directory));

  const board = () =>
    browser.$('main:not([hidden]) section[aria-label="Board"]');
  async function expectReadings(evaluation: string[], times: string[]) {
    await expect(evaluations()).toBeElementsArrayOfSize(evaluation.length);
    expect(await evaluations().map((entry) => entry.getText())).toEqual(
      evaluation,
    );
    await expect(
      board().$$('[aria-label*=" clock "], [aria-label*=" spent "]'),
    ).toBeElementsArrayOfSize(times.length);
    for (const label of times) {
      const reading = board().$(`[aria-label="${label}"]`);
      await expect(reading).toBeDisplayed();
      await expect(reading).toHaveText(
        expect.stringContaining(label.slice(label.lastIndexOf(" ") + 1)),
      );
    }
  }

  async function editTimes(move: string) {
    await rightClick(notation().$(`button=${move}`));
    await browser.$('[role="menuitem"][aria-label="Move times…"]').click();
  }
  async function selectMove(
    move: string,
    evaluation: string[],
    times: string[] = [],
  ) {
    const next = () => board().$("aria/Next move").getLocation();
    const before = await next();
    const button = notation().$(`button=${move}`);
    await button.click();
    await expect(button).toHaveAttribute("aria-current", "true");
    await expectReadings(evaluation, times);
    expect(await next()).toEqual(before);
    await expect(selectedTab().$("span:empty")).not.toExist();
  }

  it("follows the selected move through a variation and copies its original comment", async () => {
    await nativeClick(
      browser,
      browser.$("main:not([hidden]) table").$("td=Alex"),
      "double",
    );
    await showBoardTile("Comments");
    await expect(board().$("span=IM")).toBeDisplayed();
    await expect(board().$('[aria-label="GER"]')).toHaveText("🇩🇪");
    await expect(board().$("span=2446")).toBeDisplayed();
    await expect(board().$("span=GM")).toBeDisplayed();
    await expect(board().$('[aria-label="NED"]')).toHaveText("🇳🇱");
    await expect(board().$("span=2558")).toBeDisplayed();
    await selectMove("e4", ["Evaluation +0.34"], ["White clock 0:04:59"]);
    await expect(notation().$$("span=Centre.")).toBeElementsArrayOfSize(1);
    await expect(notation()).not.toHaveText(expect.stringContaining("[%"));
    await expect(named("Comment")).toHaveValue(
      "Centre. [%eval 0.34,18] [%clk 0:04:59]",
    );
    const picture = await browser.saveScreenshot(
      `${screenshots}/recorded-evaluation-clock.png`,
    );
    expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
      1280, 800,
    ]);

    await selectMove(
      "e5",
      [],
      ["White clock 0:04:59", "Black clock 0:04:56", "Black spent 0:00:04"],
    );
    await selectMove("c5", ["Evaluation -0.25"], ["White clock 0:04:59"]);
    await selectMove("Nf3", [], ["Black clock 0:04:56", "Black spent 0:00:04"]);
    await browser.keys("Home");
    await expect(notation().$("button[aria-current]")).not.toExist();
    await expectReadings([], []);

    expect(await copyFrom("Copy PGN")).toBe("Copied PGN");
    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteInto("PGN text");
    await expect(named("PGN text")).toHaveValue(
      expect.stringContaining("1. e4 {Centre. [%eval 0.34,18] [%clk 0:04:59]}"),
    );
    await named("Cancel").click();
  });

  it("edits both times together on a variation and leaves the main line intact", async () => {
    const dialog = () => browser.$('dialog[aria-label="Move times"]');
    const clock = () => dialog().$("aria/Remaining time");
    const elapsed = () => dialog().$("aria/Time spent");

    await selectMove("c5", ["Evaluation -0.25"], ["White clock 0:04:59"]);
    await editTimes("c5");
    await expect(clock()).toHaveValue("");
    await expect(elapsed()).toHaveValue("");
    await dialog().$("button=5 min").click();
    await expect(elapsed()).toHaveValue("0:05:00");
    await expect(dialog().$("button=5 min")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await clock().setValue("4:55");
    await elapsed().setValue("0:60:00");
    await dialog().$("button=Save").click();
    await expect(dialog().$("[role=alert]")).toBeDisplayed();
    await expect(clock()).toHaveValue("4:55");
    await elapsed().setValue("0:00:05.50");
    await expect(elapsed()).toBeFocused();
    nativeKey("enter");
    await expect(dialog()).not.toExist();
    await expectReadings(
      ["Evaluation -0.25"],
      ["White clock 0:04:59", "Black clock 0:04:55", "Black spent 0:00:05.50"],
    );

    await editTimes("c5");
    await expect(elapsed()).toHaveValue("0:00:05.50");
    await clock().clearValue();
    await dialog().$("button=Save").click();
    await expectReadings(
      ["Evaluation -0.25"],
      ["White clock 0:04:59", "Black spent 0:00:05.50"],
    );
    await browser.keys(["Control", "z"]);
    await expectReadings(
      ["Evaluation -0.25"],
      ["White clock 0:04:59", "Black clock 0:04:55", "Black spent 0:00:05.50"],
    );
    await browser.keys(["Control", "z"]);
    await expectReadings(["Evaluation -0.25"], ["White clock 0:04:59"]);
    await selectMove(
      "e5",
      [],
      ["White clock 0:04:59", "Black clock 0:04:56", "Black spent 0:00:04"],
    );
    await editTimes("e5");
    await elapsed().clearValue();
    nativeKey("escape");
    await expect(dialog()).not.toExist();
    await expectReadings(
      [],
      ["White clock 0:04:59", "Black clock 0:04:56", "Black spent 0:00:04"],
    );
  });

  it("shows a recorded mate and leaves an unreadable clock in the notation", async () => {
    await browser.$("header").$("button=recorded.pgn").click();
    await nativeClick(
      browser,
      browser.$("main:not([hidden]) table").$("td=Mate"),
      "double",
    );
    await selectMove("g4", ["Evaluation #-1"]);
    await browser.$("header").$("button=recorded.pgn").click();
    await nativeClick(
      browser,
      browser.$("main:not([hidden]) table").$("td=Plan"),
      "double",
    );
    await selectMove("d4", []);
    await expect(notation()).toHaveText(
      expect.stringContaining("Plan. [%clk later]"),
    );
  });

  it("fits a titled player's full name above the move controls on a medium board", async () => {
    await browser.$("header").$("button=recorded.pgn").click();
    await nativeClick(
      browser,
      browser.$("main:not([hidden]) table").$("td=Carlsen, Magnus"),
      "double",
    );
    await selectMove("e5", []);
    await expect(board().$("span=GM")).toBeDisplayed();
    const name = await board().$("span=Carlsen, Magnus");
    await expect(name).toBeDisplayed();
    expect(
      await browser.execute(
        "return arguments[0].scrollWidth <= arguments[0].clientWidth",
        name,
      ),
    ).toBe(true);
    expect(await board().$("aria/Next move").getLocation("y")).toBeGreaterThan(
      await name.getLocation("y"),
    );
  });
});

describe("setting up a position and exchanging game text", () => {
  beforeEach(async () => {
    const before = await tabs().length;
    await browser.$("header").$("aria/New board").click();
    await expect(tabs()).toBeElementsArrayOfSize(before + 1);
    await expectSetupAvailable();
  });

  it("keeps starting actions until the first legal move and out of the replay", async () => {
    const before = await tabs().length;
    const paste = () => named("Paste PGN / FEN");
    await expect(named("Open game")).toBeDisplayed();
    await named("Board editor").click();
    await expect(fen()).toHaveValue(
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    );
    await named("Cancel").click();
    await clickSquare("e2");
    await expect(paste()).toBeDisplayed();
    await clickSquare("e5");
    await expect(paste()).toBeDisplayed();
    await play("e2", "e4");
    await expectMoves(["1.e4"]);
    await expect(tabs()).toBeElementsArrayOfSize(before);
    await expect(paste()).not.toExist();
    await browser.keys("Home");
    await expectBoard(startPositionWithWhiteAtBottom);
    await expect(paste()).not.toExist();
    await browser.keys(["Control", "z"]);
    await expectMoves([]);
    await expect(paste()).toBeDisplayed();
    await browser.keys(["Control", "y"]);
    await expectMoves(["1.e4"]);
    await expect(paste()).not.toExist();
    await expect(tabs()).toBeElementsArrayOfSize(before);
  });

  it("preserves rejected input and starts a legal FEN on the free board", async () => {
    const before = await tabs().length;
    await named("Paste PGN / FEN").click();
    await pasteText("PGN or FEN", empty);
    await named("Use position").click();
    await expect(browser.$("main aside [role=alert]")).toHaveText(
      "This FEN does not describe a legal position.",
    );
    await expect(named("PGN or FEN")).toHaveValue(empty);
    await named("Cancel").click();
    await named("Paste PGN / FEN").click();
    await expect(named("PGN or FEN")).toHaveValue(empty);
    await named("PGN or FEN").setValue("4k3/4p3/8/8/8/8/8/4K3 b - - 0 12");
    await named("Use position").click();
    await expect(tabs()).toBeElementsArrayOfSize(before);
    await expect(named("Paste PGN / FEN")).not.toExist();
    await play("e7", "e5");
    await expectMoves(["12...e5"]);
  });

  it("sets up pieces in a separate tab and keeps the original game intact", async () => {
    await play("e2", "e4");
    await chooseBoardTool("Edit", "Set up position…");
    await expectPanelTools();
    await expect(fen()).toHaveValue(afterWhitePawn);
    await expectBoard(drawnAfterWhitePawn);
    await expect(
      browser.$$("aside button[aria-pressed=true]"),
    ).toBeElementsArrayOfSize(0);
    await clickSquare("e4");
    await expect(fen()).toHaveValue(afterWhitePawn);
    await clickSquare("e5");
    await expect(fen()).toHaveValue(afterWhitePawn);
    await onBoard("mousedown", "e4");
    await onBoard("mousemove", "e6");
    // The board reads the square under the pointer during its animation frame.
    await browser.pause(100);
    await onBoard("mouseup", "e6");
    await expect(fen()).toHaveValue(
      "rnbqkbnr/pppppppp/4P3/8/8/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
    );

    await named("Empty board").click();
    await expect(fen()).toHaveValue(empty);
    await expectBoard(Array(8).fill("........"));
    await named("White king").click();
    await clickSquare("e1");
    await expect(fen()).toHaveValue("8/8/8/8/8/8/8/4K3 w - - 0 1");
    await named("Black king").click();
    await clickSquare("e8");
    await expect(fen()).toHaveValue("4k3/8/8/8/8/8/8/4K3 w - - 0 1");
    await named("White pawn").click();
    await clickSquare("e2");
    await named("White").click();
    await expect(fen()).toHaveValue(threePieces);
    await named("Eraser").click();
    await clickSquare("e2");
    await expect(fen()).toHaveValue("4k3/8/8/8/8/8/8/4K3 w - - 0 1");
    await named("White pawn").click();
    await clickSquare("e2");
    await expect(fen()).toHaveValue(threePieces);
    await expectBoard(drawnThreePieces);
    mkdirSync(screenshots, { recursive: true });
    const image = await browser.saveScreenshot(`${screenshots}/set-up.png`);
    expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([
      1280, 800,
    ]);

    const setupTab = await tabs().length;
    await browser.$("header").$("aria/New board").click();
    // Until the new tab is there, Edit is the menu of the board in setup.
    await expect(tabs()).toBeElementsArrayOfSize(setupTab + 1);
    await expect(tabs()[setupTab]).toHaveAttribute("aria-selected", "true");
    await expectSetupAvailable();
    await browser
      .$(
        `header [role=tablist] > :nth-child(${setupTab} of :has(> [data-board-tab])) [role=tab]`,
      )
      .click();
    await expect(fen()).toHaveValue(threePieces);
    await expectBoard(drawnThreePieces);

    const before = await tabs().length;
    await named("Use position").click();
    await expect(tabs()).toBeElementsArrayOfSize(before + 1);
    await expectSetupAvailable();
    await expectMoves([]);
    await expectBoard(drawnThreePieces);
    await browser.keys(["Control", "z"]);
    await expectBoard(startPositionWithWhiteAtBottom);
    await browser.keys(["Control", "y"]);
    await expectBoard(drawnThreePieces);
    await tabs()[setupTab - 1]?.click();
    await expectMoves(["1.e4"]);
    await expectBoard(drawnAfterWhitePawn);
    await tabs()[before]?.click();
    await expectMoves([]);
    await expectBoard(drawnThreePieces);
    await clickSquare("e2");
    await expect(
      browser.$$("main[data-game] cg-board square.move-dest"),
    ).toBeElementsArrayOfSize(2);
    const targets = await browser.execute(`
      const board = document.querySelector("main[data-game] cg-board").getBoundingClientRect();
      return [...document.querySelectorAll("main[data-game] cg-board square.move-dest")]
        .map(square => square.getBoundingClientRect()).filter(square => square.width > 0)
        .map(square => "abcdefgh"[Math.round((square.x-board.x) / (board.width/8))]
          + (8 - Math.round((square.y-board.y) / (board.height/8)))).sort();
    `);
    expect(targets).toEqual(["e3", "e4"]);
    await clickSquare("e3");
    await expectMoves(["1.e3"]);
  });

  it("keeps an illegal position in setup until the player cancels", async () => {
    await play("e2", "e4");
    await chooseBoardTool("Edit", "Set up position…");
    await named("Empty board").click();
    await named("Use position").click();
    await expect(browser.$("main aside [role=alert]")).toHaveText(
      "This is not a legal position.",
    );
    await expect(fen()).toHaveValue(empty);
    await named("Cancel").click();
    await expectSetupAvailable();
    await expectMoves(["1.e4"]);
    await expectBoard(drawnAfterWhitePawn);
  });

  it("updates the board and its fields from FEN and restores the start position", async () => {
    await chooseBoardTool("Edit", "Set up position…");
    await pasteText("FEN", "4k3/4p3/8/8/8/8/8/4K3 b - - 0 12");
    const pasted = [
      "....k...",
      "....p...",
      "........",
      "........",
      "........",
      "........",
      "........",
      "....K...",
    ];
    await expectBoard(pasted);
    expect(await named("Black").isSelected()).toBe(true);
    await fen().setValue("broken");
    await expect(fen()).toHaveAttribute("aria-invalid", "true");
    await expectBoard(pasted);
    await expect(named("Use position")).toBeEnabled();
    await named("Use position").click();
    await expectSetupAvailable();
    await expectBoard(pasted);
    await chooseBoardTool("Edit", "Set up position…");
    await expect(fen()).toHaveValue("4k3/4p3/8/8/8/8/8/4K3 b - - 0 12");
    await named("Start position").click();
    await expectBoard(startPositionWithWhiteAtBottom);
    await expect(fen()).toHaveValue(
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    );
    for (const right of [
      "White short",
      "White long",
      "Black short",
      "Black long",
    ]) {
      expect(await named(right).isSelected()).toBe(true);
    }
    await named("Black").click();
    await named("White short").click();
    await named("En passant square").setValue("e3");
    await expect(fen()).toHaveValue(
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b Qkq e3 0 1",
    );
    await named("Cancel").click();
    await expectSetupAvailable();
  });

  it("pastes the exact FEN and PGN copied from the Edit menu", async () => {
    await play("e2", "e4");
    await play("e7", "e5");
    expect(await copyFrom("Copy FEN")).toBe("Copied FEN");
    await expect(browser.$(copyStatus)).toHaveText("");
    await chooseBoardTool("Edit", "Paste PGN…");
    await expectPanelTools();
    await pasteInto("PGN text");
    await expect(named("PGN text")).toHaveValue(
      "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    );
    await named("Cancel").click();

    expect(await copyFrom("Copy PGN")).toBe("Copied PGN");
    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteInto("PGN text");
    await expect(named("PGN text")).toHaveValue("1. e4 e5 *\n", {
      trim: false,
    });
    await named("Open as new game").click();
    await expectMoves(["1.e4", "e5"]);
  });

  it("protects a pasted game's edits after switching tabs and closes it after undo", async () => {
    const before = await tabs().length;
    const header = browser.$("header");
    const copy = () => header.$("button=Ada - Bo");
    const close = () => header.$("aria/Close Ada - Bo");
    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteText("PGN text", '[White "Ada"]\n[Black "Bo"]\n\n1. e4 *');
    await named("Open as new game").click();
    await expect(copy()).toHaveAttribute("aria-selected", "true");
    await notation().$("button=e4").click();
    await expect(notation().$("[aria-current]")).toHaveText("e4");
    await expect(copy().$("span:empty")).not.toExist();
    await play("e7", "e5");
    await expect(copy()).toHaveAttribute("aria-label", "Ada - Bo, not saved");
    await header.$("aria/New board").click();
    await expect(copy()).toHaveAttribute("aria-selected", "false");
    await close().click();
    const question = browser.$('dialog[aria-labelledby="close-message"]');
    await expect(question.$("h2")).toHaveText("Save changes to Ada - Bo?");
    await question.$("button=Cancel").click();
    await copy().click();
    await expectMoves(["1.e4", "e5"]);
    await browser.keys(["Control", "z"]);
    await expectMoves(["1.e4"]);
    await expect(copy().$("span:empty")).not.toExist();
    await close().click();
    await expect(tabs()).toBeElementsArrayOfSize(before + 1);
    await expect(copy()).not.toExist();
  });

  it("opens named and partial games in new tabs and explains unreadable text", async () => {
    const before = await tabs().length;
    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteText(
      "PGN text",
      '[White "Alpha"]\n[Black "Beta"]\n\n1. d4 d5 2. c4 *',
    );
    await named("Open as new game").click();
    await expect(tabs()).toBeElementsArrayOfSize(before + 1);
    await expect(
      browser.$("header [role=tab][data-board-tab][aria-selected=true]"),
    ).toHaveText("Alpha - Beta");
    await expectMoves(["1.d4", "d5", "2.c4"]);

    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteText("PGN text", "hello");
    await named("Open as new game").click();
    await expect(browser.$("main aside [role=alert]")).toHaveText(
      "This text holds no game.",
    );
    await expect(named("PGN text")).toBeDisplayed();
    await expect(tabs()).toBeElementsArrayOfSize(before + 1);
    await pasteText("PGN text", "1. e4 e5 2. Ke3 Nc6 *");
    await named("Open as new game").click();
    await expect(tabs()).toBeElementsArrayOfSize(before + 2);
    await expectMoves(["1.e4", "e5"]);
    await expect(browser.$("main:not([hidden]) > [role=alert]")).toHaveText(
      `illegal move "Ke3" at White's move 2, 2 moves kept`,
    );
  });

  it("shows the writer's reason and keeps the clipboard when a game cannot be copied", async () => {
    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteText("PGN text", '[FEN "broken"]\n\n*');
    await named("Open as new game").click();
    await expectSetupAvailable();
    await play("e2", "e4");
    await focusEditEntry("Copy PGN");
    nativeKey("enter");
    const reason =
      "This game cannot be written as PGN. invalid FEN would discard the move text";
    // The opening problem stands alone until the writer answers.
    await expect(browser.$("main:not([hidden])").$(`p=${reason}`)).toExist();
    await expect(
      browser.$("main:not([hidden]) > [role=alert]:first-of-type"),
    ).toHaveText(reason);
    await chooseBoardTool("Edit", "Paste PGN…");
    await pasteInto("PGN text");
    await expect(named("PGN text")).toHaveValue('[FEN "broken"]\n\n*');
    await named("Cancel").click();
  });
});
