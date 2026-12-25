import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { KnownForNow } from "../../controls/KnownForNow";
import type { Puzzle } from "../../generated/Puzzle";
import type { PuzzleAnswer } from "../../generated/PuzzleAnswer";
import { LeftOut, PuzzleTask } from "./Puzzles";

const position: Puzzle["position"] = {
  fen: "6k1/3r1ppp/8/8/8/8/5PPP/RR4K1 w - - 0 30",
  turn: "white",
  inCheck: false,
  legalMoves: [],
  lastMove: null,
};
const puzzle: Puzzle = {
  number: 1204,
  name: "Mate in two",
  task: "White takes the back rank.",
  position,
  last: null,
};

function lines(element: React.ReactElement) {
  return renderToStaticMarkup(element)
    .split(/<[^>]+>/)
    .filter((text) => text !== "");
}
const task = (verdict?: { answer: PuzzleAnswer; found: boolean }) =>
  lines(<PuzzleTask puzzle={puzzle} last={null} verdict={verdict} />);
const asked = [
  "White to move",
  "White takes the back rank.",
  "Mate in two · Game 1,204",
];

test("a puzzle shows its task and no solution", () => {
  expect(task()).toEqual(asked);
  expect(
    lines(
      <PuzzleTask
        puzzle={{ ...puzzle, name: null, task: "" }}
        last={null}
        verdict={undefined}
      />,
    ),
  ).toEqual(["White to move", "Find the solution.", "Game 1,204"]);
});

test("a puzzle of a package shows its rating", () => {
  const { number, last } = puzzle;
  const ready = { number, position, last, rating: 1866 };
  expect(
    lines(<PuzzleTask puzzle={ready} last={null} verdict={undefined} />),
  ).toEqual([
    "White to move",
    "Find the solution.",
    "Rating 1866 · Puzzle 1,204",
  ]);
});

test("a puzzle from before says how it went", () => {
  const again = (last: "Solved" | "Missed") =>
    lines(<PuzzleTask puzzle={puzzle} last={last} verdict={undefined} />).at(
      -1,
    );
  expect(again("Missed")).toBe("You missed this one last time.");
  expect(again("Solved")).toBe("You solved this one last time.");
});

test("known puzzles say when the next one comes back", () => {
  const due = new Date(2027, 0, 5, 14, 30).getTime() / 1000;
  const known = (count: number) =>
    lines(<KnownForNow count={count} kind="puzzle" due={due} />);
  expect(known(1204)).toEqual([
    "You know all 1,204 puzzles for now. The next one comes back on Tuesday, January 5 at 14:30.",
  ]);
  expect(known(1)).toEqual([
    "You know the only puzzle for now. The next one comes back on Tuesday, January 5 at 14:30.",
  ]);
  expect(
    lines(
      <KnownForNow
        count={12}
        kind="puzzle"
        due={due}
        from="from this rating on"
      />,
    ),
  ).toEqual([
    "You know all 12 puzzles from this rating on for now. The next one comes back on Tuesday, January 5 at 14:30.",
  ]);
});

test("each move gets its verdict, and only the end shows the solution", () => {
  expect(
    task({ answer: { type: "Wrong", notation: "30. h3" }, found: true }),
  ).toEqual([...asked, "30. h3 is not in the solution. Try another move."]);
  expect(
    task({
      answer: {
        type: "Reply",
        notation: "30. Ra8+",
        after: position,
        position,
      },
      found: true,
    }),
  ).toEqual([...asked, "30. Ra8+ is right. Find the next move."]);
  const answer: PuzzleAnswer = {
    type: "Solved",
    notation: "31. Rxd8#",
    solution: "30. Ra8+ Rd8 31. Rxd8#",
    position,
  };
  expect(task({ answer, found: true })).toEqual([
    ...asked,
    "31. Rxd8# is right. You solved it.",
    "30. Ra8+ Rd8 31. Rxd8#",
  ]);
  expect(task({ answer, found: false })).toEqual([
    ...asked,
    "31. Rxd8# was the move.",
    "30. Ra8+ Rd8 31. Rxd8#",
  ]);
});

test("games that are no puzzles are counted", () => {
  expect(renderToStaticMarkup(<LeftOut games={0} />)).toBe("");
  expect(lines(<LeftOut games={1} />)).toEqual([
    "1 game is left out, because it has no set position or no solution.",
  ]);
  expect(lines(<LeftOut games={1200} />)).toEqual([
    "1,200 games are left out, because they have no set position or no solution.",
  ]);
});
