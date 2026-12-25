import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { Answered } from "../component";
import { useBoardMenus } from "./BoardMenus";
import type { Tiles } from "./BoardPage";
import type { Tab } from "./tabs";

const tab: Tab = {
  game: 7,
  bottomSide: "white",
  gameData: "closed",
  picture: {
    revision: 0,
    editRevision: 0,
    tablebaseUnavailableReason: null,
    tags: [],
    result: "unknown",
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    turn: "white",
    inCheck: false,
    legalMoves: [],
    comment: "",
    canUndo: false,
    canRedo: false,
    startComments: [],
    place: [],
    notation: [],
    inVariation: false,
    hasNextMove: false,
    lastMove: null,
    moveSymbol: null,
    positionSymbol: null,
    squares: [],
    arrows: [],
    file: null,
    unsaved: false,
  },
};

function names(answered?: () => boolean) {
  let menus: ReturnType<typeof useBoardMenus>["menus"] = [];
  const run = vi.fn();
  const tiles = { view: [], layout: [] } as unknown as Tiles;
  function Menus() {
    ({ menus } = useBoardMenus(tab, run, run, run, run, run, tiles));
    return null;
  }
  renderToStaticMarkup(
    answered ? (
      <Answered value={answered}>
        <Menus />
      </Answered>
    ) : (
      <Menus />
    ),
  );
  return menus
    .filter(({ name }) => name === "Analysis" || name === "Training")
    .map(({ name, entries }) => [
      name,
      ...entries.flatMap((entry) => ("name" in entry ? [entry.name] : [])),
    ]);
}

test("the desktop app offers every analysis and training of a board", () => {
  expect(names()).toEqual([
    ["Analysis", "Analyse this game…"],
    [
      "Training",
      "Hide the next moves",
      "Guess the moves…",
      "Play against the engine…",
    ],
  ]);
});

test("a board offers only the training that has an answer", () => {
  expect(names(() => false)).toEqual([["Training", "Hide the next moves"]]);
});
