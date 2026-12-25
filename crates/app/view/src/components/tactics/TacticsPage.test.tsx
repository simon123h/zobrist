import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { Exercise } from "../../generated/Exercise";
import type { ExerciseAnswer } from "../../generated/ExerciseAnswer";
import { databaseChoices, NoMistakes, Task } from "./TacticsPage";

const position: Exercise["position"] = {
  fen: "rnbqkbnr/pppp1ppp/8/4p3/8/8/8/8 b - - 0 1",
  turn: "black",
  inCheck: false,
  legalMoves: [],
  lastMove: null,
};
const exercise: Exercise = {
  number: 1204,
  ply: 5,
  white: "Ben",
  black: "Ada",
  date: "2024.03.01",
  mistake: "3... Bg4?!",
  position,
};

/** The text of the task, one line for each paragraph and list entry. */
function task(verdict?: { answer: ExerciseAnswer; found: boolean }) {
  return renderToStaticMarkup(<Task exercise={exercise} verdict={verdict} />)
    .replace(/<\/(h2|p|li)>|<br\/>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&#x27;", "'")
    .trim()
    .split("\n");
}
const asked = [
  "Black to move",
  "The game went 3... Bg4?!. Find a better move.",
  "Ben – Ada",
  "2024.03.01 · Game 1,204",
];

test("an exercise names the move from the game and nothing better", () => {
  expect(task()).toEqual(asked);
});

test("a wrong move leaves the solution untold", () => {
  expect(task({ answer: { type: "Mistake" }, found: true })).toEqual([
    ...asked,
    "That is the move from the game. Try another one.",
  ]);
  expect(
    task({ answer: { type: "Other", notation: "3... Nf6" }, found: true }),
  ).toEqual([
    ...asked,
    "3... Nf6 is not marked as better here. Try another move.",
  ]);
});

test("the end of an exercise shows the better lines and who found them", () => {
  const answer: ExerciseAnswer = {
    type: "Solution",
    notation: "3... exd4",
    position,
    lines: [
      { moves: "3... exd4 4. Nxd4", evaluation: "+0.45" },
      { moves: "3... Nf6", evaluation: null },
    ],
  };
  const lines = ["+0.45 3... exd4 4. Nxd4", " 3... Nf6"];
  expect(task({ answer, found: true })).toEqual([
    ...asked,
    "3... exd4 is right.",
    ...lines,
  ]);
  expect(task({ answer, found: false })).toEqual([
    ...asked,
    "3... exd4 was better.",
    ...lines,
  ]);
});

test("a database without marked mistakes explains how to mark them", () => {
  const text = (player: string | null) =>
    renderToStaticMarkup(<NoMistakes player={player} />);
  expect(text(null)).toContain("This database has no marked mistakes. To mark");
  expect(text("Ada")).toContain("no marked mistakes by Ada. To mark");
});

test("databases have their names from Files, and equal names show their paths", () => {
  expect(
    databaseChoices(
      [
        { path: "/club/Games.zobrist", name: "Games.zobrist" },
        { path: "/web/Games.zobrist", name: "Games.zobrist" },
        { path: "/web/Blitz.zobrist", name: "Blitz.zobrist" },
        { path: "/web/a.zobrist", name: "a.zobrist" },
      ],
      { "/web/a.zobrist": "My league" },
    ).map(({ name }) => name),
  ).toEqual([
    "/club/Games.zobrist",
    "/web/Games.zobrist",
    "Blitz",
    "My league",
  ]);
});
