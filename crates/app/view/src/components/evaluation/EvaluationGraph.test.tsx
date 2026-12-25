import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { NotationMove } from "../../generated/NotationMove";
import {
  Graph,
  lossText,
  movesOnMainLine,
  whiteShare,
} from "./EvaluationGraph";

function game(
  ...moves: [text: string, chances?: number, symbol?: "?!" | "?" | "??" | "!"][]
) {
  return moves.map(([text, chances, moveSymbol], index) => ({
    place: Array<number>(index + 1).fill(0),
    number: Math.floor(index / 2) + 1,
    side: index % 2 ? "black" : "white",
    text,
    moveSymbol: moveSymbol ?? null,
    ...(chances !== undefined && {
      evaluation: { text: chances < 0 ? "-1.00" : "+1.00", chances },
    }),
  })) as NotationMove[];
}

test("White's share is 50 percent in a level game, and moves without a value leave a gap", () => {
  expect(
    whiteShare(game(["e4", 0], ["e5", 500], ["Nf3"], ["Nc6", -1000])),
  ).toBe("M0 100V50L0.5 50L1.5 25L2 25V100ZM3 100V100L3.5 100L4 100V100Z");
  expect(whiteShare(game(["e4"]))).toBe("");
});

test("in a variation the graph stays at the move before it", () => {
  expect([[], [0, 0], [0, 1, 0], [2]].map(movesOnMainLine)).toEqual([
    0, 2, 1, 0,
  ]);
});

test("the graph names every move, marks only mistakes and reads out the current move", () => {
  const page = renderToStaticMarkup(
    <Graph
      moves={game(["e4", 0, "!"], ["f6", -200, "?!"], ["d4", 0, "??"], ["a6"])}
      current={1}
      goTo={vi.fn()}
    />,
  );
  expect(page).toContain(">1... f6?! −1.00</p>");
  expect(page).toContain('aria-label="1. e4! +1.00"');
  expect(page).toContain('aria-label="2... a6"');
  expect(page.match(/aria-current="true"/g)).toHaveLength(1);
  expect(page.match(/data-kind="\w+" style="[^"]+"/g)).toEqual([
    'data-kind="dubious" style="bottom:40%"',
    'data-kind="blunder" style="bottom:50%"',
  ]);
});

test("the summary counts the kinds of mistakes that a side made", () => {
  const none = { blunders: 0, mistakes: 0, dubious: 0 };
  expect(
    lossText({
      white_loss: 23,
      black_loss: null,
      mistakes: { white: { ...none, blunders: 1, dubious: 2 }, black: none },
    }),
  ).toBe("Loss per move: White 23 (1\u00a0??, 2\u00a0?!) · Black –");
});
