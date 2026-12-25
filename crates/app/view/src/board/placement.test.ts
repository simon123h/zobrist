import { expect, test } from "vitest";
import { placeOf, readPlacement } from "./placement";

test("reads the pieces of a whole FEN and of its first part", () => {
  const pieces = "4k3/8/8/3pP3/8/8/8/R3K2R";
  const expected = [
    ["e8", { color: "black", role: "king" }],
    ["d5", { color: "black", role: "pawn" }],
    ["e5", { color: "white", role: "pawn" }],
    ["a1", { color: "white", role: "rook" }],
    ["e1", { color: "white", role: "king" }],
    ["h1", { color: "white", role: "rook" }],
  ];
  expect([...readPlacement(pieces)]).toEqual(expected);
  expect([...readPlacement(`${pieces} w KQ d6 0 1`)]).toEqual(expected);
  expect([...readPlacement("8/8/8/8/8/8/8/8")]).toEqual([]);
});

test("places a square as the player at the bottom sees it", () => {
  expect(placeOf("a1", "white")).toEqual({ column: 0, row: 7 });
  expect(placeOf("g8", "white")).toEqual({ column: 6, row: 0 });
  expect(placeOf("a1", "black")).toEqual({ column: 7, row: 0 });
  expect(placeOf("g8", "black")).toEqual({ column: 1, row: 7 });
});
