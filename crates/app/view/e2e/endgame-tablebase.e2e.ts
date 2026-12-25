import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { browser, expect } from "@wdio/globals";
import { chooseBoardTool, clickSquare, showBoardTile } from "./board";
import { exportPaths, releaseTablebase } from "./game-export";

const position = "4k3/3Q4/8/8/8/8/8/K7 b - - 17 42";
const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const tabs = () => browser.$$("header [role=tab][data-board-tab]");
const tab = (number: number) =>
  browser.$(
    `header [role=tablist] > :nth-child(${number} of :has(> [data-board-tab])) [role=tab]`,
  );
const newBoard = () => browser.$("header").$("aria/New board");
const panel = () =>
  browser.$('section[aria-label="Lichess endgame tablebase"]');
const ask = () => panel().$("button=Ask Lichess");
const stop = () => panel().$("button=Stop");
const retry = () => panel().$("button=Try again");
const disclosure =
  "Sends each position with up to 7 pieces to the Lichess endgame tablebase until you stop it.";
const afterKf8 = "5k2/3Q4/8/8/8/8/8/K7 w - - 18 43";
const refusal = "Lichess tablebase is unavailable. Try again.";
let firstRequest: number;
const requests = async () => (await exportPaths()).slice(firstRequest);

async function openPosition(fen: string) {
  const count = await tabs().length;
  await chooseBoardTool("Edit", "Paste PGN…");
  await browser
    .$("main:not([hidden])")
    .$("aria/PGN text")
    .setValue(`[SetUp "1"]\n[FEN "${fen}"]\n\n*`);
  await browser.$("main:not([hidden])").$("button=Open as new game").click();
  await expect(tabs()).toBeElementsArrayOfSize(count + 1);
  await expect(panel()).toBeDisplayed();
}

async function playKingToF8() {
  await clickSquare("e8");
  await clickSquare("f8");
  await expect(
    browser.$("main section[aria-label=Notation] ol [aria-current]"),
  ).toHaveText("Kf8");
}

async function pendingCallbacks(): Promise<number[]> {
  const callbacks: unknown = await browser.execute(
    "return [...window.__TAURI_INTERNALS__.callbacks.keys()]",
  );
  if (!Array.isArray(callbacks)) throw new Error("Missing desktop callbacks.");
  return callbacks;
}

/** Holds the one request that `action` brings about, until the test releases its reply. */
async function hold(action: () => Promise<unknown>, fen = position) {
  const before = await requests();
  const previous = await pendingCallbacks();
  await action();
  await browser.waitUntil(
    async () => (await requests()).length === before.length + 1,
  );
  const path = (await requests()).at(-1);
  const url = new URL(path ?? "", "http://127.0.0.1");
  expect(url.pathname).toBe("/standard");
  expect([...url.searchParams]).toEqual([["fen", fen]]);

  // Wait for the held desktop reply to reach the webview before checking for a stale result.
  const added = (await pendingCallbacks()).filter(
    (id) => !previous.includes(id),
  );
  expect(added.length).toBeGreaterThan(0);
  return async (status: 200 | 503) => {
    await releaseTablebase(status);
    await browser.waitUntil(async () =>
      (await pendingCallbacks()).every((id) => !added.includes(id)),
    );
  };
}

async function expectResult() {
  await expect(panel().$('[role="status"]')).toHaveText("Black to move: Draw");
  expect(
    await panel()
      .$$("th")
      .map((header) => header.getText()),
  ).toEqual(["Move", "Outcome for Black", "Distance"]);
  const cells = await panel()
    .$$("tbody td")
    .map((cell) => cell.getText());
  expect(cells).toEqual(["Kxd7", "Draw", "", "Kf8", "Loss", "Mate in 9"]);
}

async function expectNoResult() {
  await expect(panel().$('[role="status"]')).not.toExist();
  await expect(panel().$('[role="alert"]')).not.toExist();
  expect(await panel().$$("tbody tr").length).toBe(0);
}

/** Longer than the wait before a lookup, so a position that would be sent has been sent. */
const settle = () => browser.pause(700);

describe("following the board with the Lichess endgame tablebase", () => {
  beforeEach(async () => {
    const count = await tabs().length;
    await newBoard().click();
    await expect(tabs()).toBeElementsArrayOfSize(count + 1);
    await showBoardTile("Endgame tablebase");
    if (await stop().isExisting()) await stop().click();
    await expect(ask()).toBeDisplayed();
    firstRequest = (await exportPaths()).length;
  });

  it("names the recipient before the click and shows the outcome for Black", async () => {
    await browser.setWindowSize(1280, 800);
    await openPosition(position);
    await expect(panel()).toHaveText(expect.stringContaining(disclosure));
    await settle();
    expect(await requests()).toEqual([]);
    const release = await hold(() => ask().click());
    await expect(panel()).toHaveText(
      expect.stringContaining("Asking the Lichess endgame tablebase…"),
    );
    await release(200);
    await expectResult();
    await expect(browser.$("main[data-game] cg-board")).toBeDisplayed();
    await expect(
      browser.$("main section[aria-label=Notation]"),
    ).toBeDisplayed();
    mkdirSync(screenshots, { recursive: true });
    const image = await browser.saveScreenshot(
      `${screenshots}/lichess-tablebase.png`,
    );
    expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([
      1280, 800,
    ]);
  });

  it("plays a listed move and follows the board until the player stops it", async () => {
    await openPosition(position);
    await (await hold(() => ask().click()))(200);
    await expectResult();
    const release = await hold(
      () => panel().$("aria/Play Kf8").click(),
      afterKf8,
    );
    await expect(
      browser.$("main section[aria-label=Notation] ol [aria-current]"),
    ).toHaveText("Kf8");
    await expectNoResult();
    await release(200);
    await expect(panel().$('[role="status"]')).toHaveText(
      "White to move: Win · Mate in 9",
    );
    expect(
      await panel()
        .$$("tbody td")
        .map((cell) => cell.getText()),
    ).toEqual(["Kb2", "Win", "Mate in 9", "Qd8+", "Win", "DTZ 23"]);

    await stop().click();
    await expectNoResult();
    await panel().$("button=Ask Lichess").waitForDisplayed();
    await browser.keys("ArrowLeft");
    await settle();
    expect(await requests()).toHaveLength(2);
  });

  it("waits for a board with at most seven pieces", async () => {
    await ask().click();
    await expect(panel()).toHaveText(
      expect.stringContaining(
        "This lookup supports at most 7 pieces (32 on the board).",
      ),
    );
    await openPosition("4k3/3Q4/8/8/8/8/PPPPP3/K7 b - - 0 1");
    await expect(panel()).toHaveText(
      expect.stringContaining(
        "This lookup supports at most 7 pieces (8 on the board).",
      ),
    );
    await settle();
    expect(await requests()).toEqual([]);
    const seven = "4k3/3Q4/8/8/8/8/PPPP4/K7 b - - 0 1";
    const release = await hold(() => openPosition(seven), seven);
    await release(200);
    await expectResult();
  });

  it("shows the refusal and retries only on the next click", async () => {
    await openPosition(position);
    const refuse = await hold(() => ask().click());
    await refuse(503);
    await expect(panel().$('[role="alert"]')).toHaveText(
      expect.stringContaining(refusal),
    );
    expect(await panel().$$("tbody tr").length).toBe(0);
    await settle();
    expect(await requests()).toHaveLength(1);
    const release = await hold(() => retry().click());
    await release(200);
    await expectResult();
    expect(await requests()).toHaveLength(2);
  });

  it("lets the player move after a refusal", async () => {
    await openPosition(position);
    const refuse = await hold(() => ask().click());
    await refuse(503);
    await expect(retry()).toBeDisplayed();
    const release = await hold(playKingToF8, afterKf8);
    await expectNoResult();
    await release(200);
    await expect(panel().$('[role="status"]')).toBeDisplayed();
  });

  it("ignores a reply after moving away and asks again after returning", async () => {
    await openPosition(position);
    const late = await hold(() => ask().click());
    await playKingToF8();
    await browser.keys("ArrowLeft");
    await expect(
      browser.$("main section[aria-label=Notation] ol [aria-current]"),
    ).not.toExist();
    await settle();
    expect(await requests()).toHaveLength(1);
    const release = await hold(() => late(503));
    await expectNoResult();
    await release(200);
    await expectResult();
  });

  it("ignores a held refusal on both tabs even when their positions match", async () => {
    await openPosition(position);
    const first = await tabs().length;
    await openPosition(position);
    const second = first + 1;
    const late = await hold(() => ask().click());
    await tab(first).click();
    await expect(tab(first)).toHaveAttribute("aria-selected", "true");
    const release = await hold(() => late(503));
    await expectNoResult();
    await release(200);
    await expectResult();
    const again = await hold(() => tab(second).click());
    await expect(tab(second)).toHaveAttribute("aria-selected", "true");
    await expectNoResult();
    await again(200);
    await expectResult();
  });
});
