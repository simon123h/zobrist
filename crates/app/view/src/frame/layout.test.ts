import { expect, test } from "vitest";
import { faces, kinds } from "./tiles";

test("the board gets every component face from the same list as the tiles", () => {
  expect(faces.map(({ name, beside }) => [name, beside.tile.name])).toEqual([
    ["Databases", "Database"],
    ["Notation", "Notation"],
    ["Engines", "Engine"],
    ["Evaluation graph", "Evaluation graph"],
    ["Comments", "Comments"],
    ["Endgame tablebase", "Endgame tablebase"],
  ]);
});

test("each face has a distinct tile kind alongside the board", () => {
  expect(Object.keys(kinds)).toEqual([
    "Board",
    "Database",
    "Notation",
    "Engine",
    "Evaluation graph",
    "Comments",
    "Endgame tablebase",
  ]);
});
