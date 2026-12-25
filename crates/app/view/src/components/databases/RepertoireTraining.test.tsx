import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { ExercisePosition } from "../../generated/ExercisePosition";
import type { TrainingAnswer } from "../../generated/TrainingAnswer";
import { LinesDone, NothingLeft, Task } from "./RepertoireTraining";

const position: ExercisePosition = {
  fen: "",
  turn: "white",
  inCheck: false,
  legalMoves: [],
  lastMove: null,
};

function task(line: string, answer?: TrainingAnswer, found = true) {
  return renderToStaticMarkup(
    <Task
      question={{ type: "Question", key: "", line, position }}
      left={1204}
      positions={3000}
      verdict={answer && { answer, found }}
    />,
  )
    .replace(/<\/(h2|p)>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .trim()
    .split("\n");
}
const asked = ["White to move", "1. e4 e5", "1,204 of 3,000 positions left"];

test("a question names the moves before it and nothing of the answer", () => {
  expect(task("1. e4 e5")).toEqual(asked);
  expect(task("")[1]).toBe("The start of your repertoire.");
});

test("a wrong move leaves the move of the repertoire untold", () => {
  expect(task("1. e4 e5", { type: "Wrong", notation: "2. f4" })).toEqual([
    ...asked,
    "2. f4 is not in your repertoire. Try another move.",
  ]);
});

test("the end of a question names every move and who found it", () => {
  const answer = (others: string[]): TrainingAnswer => ({
    type: "Right",
    notation: "2. Nf3",
    others,
    position,
    training: {
      positions: 1,
      left: 0,
      waiting: 0,
      next: { type: "Done", due: null },
    },
  });
  expect(task("1. e4 e5", answer([]))[3]).toBe("2. Nf3 is right.");
  expect(task("1. e4 e5", answer(["2. Nc3", "2. Bc4"]))[3]).toBe(
    "2. Nf3 is right. It also has 2. Nc3, 2. Bc4.",
  );
  expect(task("1. e4 e5", answer([]), false)[3]).toBe(
    "Your repertoire plays 2. Nf3.",
  );
});

test("the end of a training says when the next position comes back", () => {
  const due = new Date(2027, 0, 5, 14, 30).getTime() / 1000;
  expect(
    renderToStaticMarkup(<NothingLeft positions={12} waiting={0} due={due} />),
  ).toContain(
    "You know all 12 positions for now. The next one comes back on Tuesday, January 5 at 14:30.",
  );
  expect(
    renderToStaticMarkup(<NothingLeft positions={0} waiting={0} due={null} />),
  ).toBe("<p>This repertoire has no moves to train for this side.</p>");
});

test("the end of a day says how many new positions wait", () => {
  const end = (waiting: number, due: number | null) =>
    renderToStaticMarkup(
      <NothingLeft positions={1300} waiting={waiting} due={due} />,
    );
  expect(end(1204, 1_800_000_000)).toBe(
    '<p role="status">You are done for today. 1,204 new positions wait for the next days.</p>',
  );
  expect(end(1, null)).toBe(
    '<p role="status">You are done for today. 1 new position waits for the next days.</p>',
  );
});

test("the end of chosen lines counts their positions", () => {
  const end = (positions: number) =>
    renderToStaticMarkup(<LinesDone positions={positions} />);
  expect(end(12)).toBe(
    '<p role="status">You went through all 12 positions.</p>',
  );
  expect(end(1)).toBe(
    '<p role="status">You went through the only position.</p>',
  );
});
