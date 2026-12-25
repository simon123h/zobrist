import { afterEach, expect, test, vi } from "vitest";
import type { BoardAppearance } from "../generated/BoardAppearance";
import { invoke } from "./invoke";

const start: BoardAppearance = {
  pieceSet: "cburnett",
  boardPalette: "azure",
  showCoordinates: true,
  pieceSize: 100,
  markRepertoire: true,
  ratedMoves: "outsideRepertoire",
};
const walnut: BoardAppearance = {
  ...start,
  pieceSet: "merida",
  boardPalette: "walnut",
  showCoordinates: false,
  pieceSize: 80,
};

function openBrowser(stored?: string) {
  const values = new Map(stored ? [["zobrist.board", stored]] : []);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
}
const read = () =>
  invoke("answer", { request: { type: "GetBoardAppearance" } });

afterEach(() => vi.unstubAllGlobals());

test("the board starts as in the desktop app and keeps the choice for the next visit", async () => {
  openBrowser();
  expect(await read()).toEqual({
    type: "GetBoardAppearance",
    appearance: start,
  });
  expect(
    await invoke("answer", {
      request: { type: "SetBoardAppearance", appearance: walnut },
    }),
  ).toEqual({ type: "SetBoardAppearance", appearance: walnut });
  expect(await read()).toEqual({
    type: "GetBoardAppearance",
    appearance: walnut,
  });
});

test("a damaged or unknown stored board starts as in the desktop app", async () => {
  for (const stored of [
    "{",
    "null",
    JSON.stringify({ ...walnut, boardPalette: "neon" }),
    JSON.stringify({ ...walnut, pieceSet: "../assets" }),
    JSON.stringify({ ...walnut, pieceSize: 500 }),
    JSON.stringify({ ...walnut, showCoordinates: "no" }),
  ]) {
    openBrowser(stored);
    expect(await read()).toEqual({
      type: "GetBoardAppearance",
      appearance: start,
    });
  }
});

test("a browser without storage still takes a choice for the open page", async () => {
  vi.stubGlobal("window", {
    get localStorage() {
      throw new Error("denied");
    },
  });
  expect(await read()).toEqual({
    type: "GetBoardAppearance",
    appearance: start,
  });
  expect(
    await invoke("answer", {
      request: { type: "SetBoardAppearance", appearance: walnut },
    }),
  ).toEqual({ type: "SetBoardAppearance", appearance: walnut });
});

test("a request that the web app cannot answer is refused", async () => {
  await expect(
    invoke("answer", { request: { type: "RestoreBoards" } }),
  ).rejects.toThrow("The web app cannot answer RestoreBoards.");
});
