import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { ExercisePosition } from "../generated/ExercisePosition";
import type { GuessVerdict } from "../generated/GuessVerdict";
import { type Guess, GuessTask, Result, type Verdict } from "./GuessMoves";

const position: ExercisePosition = {
  fen: "",
  turn: "white",
  inCheck: false,
  legalMoves: [],
  lastMove: null,
};
const lines = (page: ReactElement) =>
  renderToStaticMarkup(page)
    .replace(/<\/(h2|p|button)>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .trim()
    .split("\n");

function task(verdict?: Verdict, busy = false) {
  return lines(
    <GuessTask
      question={{
        type: "Question",
        place: [0, 0],
        left: 12,
        before: "1... e5",
        position,
      }}
      verdict={verdict}
      busy={busy}
    />,
  );
}
const asked = ["White to move", "1... e5 was played.", "12 moves left"];
const found = (verdict: GuessVerdict, comment = ""): Verdict => ({
  type: "Found",
  verdict,
  notation: "2. Nf3",
  comment,
  position,
  next: { type: "Done" },
});

test("a question tells the move before it and nothing of the answer", () => {
  expect(task()).toEqual(asked);
});

test("a worse move comes with the reply, and the move from the game stays untold", () => {
  const worse: Verdict = {
    type: "Refused",
    notation: "2. g4",
    reason: { type: "Worse", evaluation: "−1.20", line: "2. g4 d5 3. Bg2" },
  };
  expect(task(worse)).toEqual([
    ...asked,
    "2. g4 is clearly worse than the move from the game. Try another move.",
    "2. g4 d5 3. Bg2 (−1.20)",
  ]);
  expect(task(worse, true)).toEqual([...asked, "Checking the move…"]);
});

test("without a judgement the page says why", () => {
  expect(
    task({
      type: "Refused",
      notation: "2. g4",
      reason: { type: "Unjudged", message: "Open Engines." },
    }),
  ).toEqual([
    ...asked,
    "2. g4 is not the move from the game. Try another move.",
    "Open Engines.",
  ]);
});

test("a move that counts is compared with the one from the game", () => {
  expect(task(found({ type: "Same" }, "Attacks e5."))).toEqual([
    ...asked,
    "2. Nf3 is the move from the game.",
    "Attacks e5.",
  ]);
  const other = {
    type: "Other",
    notation: "2. Nc3",
    evaluation: "+0.20",
    game_evaluation: "+0.25",
  } as const;
  expect(task(found({ ...other, better: false }))[3]).toBe(
    "2. Nc3 (+0.20) is as good as the move from the game, 2. Nf3 (+0.25).",
  );
  expect(task(found({ ...other, better: true, evaluation: null }))[3]).toBe(
    "2. Nc3 is better than the move from the game, 2. Nf3 (+0.25).",
  );
  expect(task(found({ type: "Shown" }))[3]).toBe("The game went 2. Nf3.");
});

test("the result counts the right moves and lists the missed ones", () => {
  const guess = (result: Guess["result"], notation: string, ply: number) => ({
    result,
    notation,
    place: Array<number>(ply).fill(0),
  });
  const result = (guesses: Guess[]) =>
    lines(<Result guesses={guesses} again={vi.fn()} open={vi.fn()} />);
  expect(
    result([
      guess("game", "1. e4", 1),
      guess("other", "2. Nf3", 3),
      guess("missed", "3. Bb5", 5),
    ]),
  ).toEqual([
    "2 of 3 moves right",
    "One of them was not the move from the game, but as good or better.",
    "Look at these moves again:",
    "3. Bb5",
    "Guess again",
    "Back to the game",
  ]);
  expect(result([guess("game", "1. e4", 1)])[0]).toBe("1 of 1 move right");
  expect(result([])).toEqual([
    "There is no move to guess for this side from here on.",
  ]);
});
