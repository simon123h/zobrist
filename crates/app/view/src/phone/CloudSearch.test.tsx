import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { Game } from "../component";
import type { CloudConnection } from "../generated/CloudConnection";
import type { CloudSearchAnswer } from "../generated/CloudSearchAnswer";
import { CloudResult, CloudSearch } from "./CloudSearch";

vi.mock("../ipc", () => ({ ask: vi.fn(), errorText: String }));

const game = { id: 1, picture: { revision: 3, fen: "" } } as Game;
const words = (view: React.ReactNode) =>
  renderToStaticMarkup(view)
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .filter((word) => word.trim());
const search = (
  collections: Extract<CloudConnection, { type: "Connected" }>["collections"],
  chosen?: string,
) =>
  words(
    <CloudSearch
      game={game}
      cloud={{
        connection: { type: "Connected", collections },
        connect: vi.fn(),
        chosen,
        choose: vi.fn(),
      }}
      open={vi.fn()}
    />,
  );
const club = { id: "club", name: "Club games" };
const masters = { id: "masters", name: "Masters" };

test("the only collection is searched at once", () => {
  expect(search([club, { id: "soon", name: "Studies (Planned)" }])).toEqual([
    "Searching…",
  ]);
});

test("no position leaves the browser before the player chooses one of several collections", () => {
  const ask = [
    "Choose a collection",
    "Club games",
    "Masters",
    "Zobrist Cloud receives the position on the board when you choose a collection.",
  ];
  expect(search([club, masters])).toEqual(ask);
  expect(search([club, masters], "withdrawn")).toEqual(ask);
  expect(search([club, masters], "masters")).toContain("Searching…");
});

test("the collection that is left can be chosen when the chosen one is gone", () => {
  expect(search([club], "withdrawn")).toEqual([
    "Choose a collection",
    "Club games",
    "Zobrist Cloud receives the position on the board when you choose a collection.",
  ]);
});

const result = (answer: CloudSearchAnswer) =>
  words(
    <CloudResult
      game={game}
      collection={club}
      answer={answer}
      turn={vi.fn()}
      connect={vi.fn()}
      open={vi.fn()}
    />,
  );

test("a result shows the moves and the games of the position", () => {
  const shown = result({
    type: "Found",
    total: 1,
    page: 1,
    pages: 1,
    moves: [
      {
        san: "e4",
        play: { from: "e2", to: "e4", promotion: null },
        counts: { games: 1, white: 1, draws: 0, black: 0 },
      },
    ],
    games: [
      {
        number: 4,
        white: "Ada",
        black: "Ben",
        result: "1-0",
        event: "Club",
        year: 2024,
        ply: 0,
      },
    ],
  });
  expect(shown).toContain("e4");
  expect(shown.slice(-3)).toEqual(["Ada – Ben", "1-0", "Club, 2024"]);
});

test("a refusal says why and offers a way on", () => {
  expect(result({ type: "Refused", refusal: "Offline" })).toEqual([
    "Zobrist Cloud could not be reached. Check your connection.",
    "Try again",
  ]);
});
