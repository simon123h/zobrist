import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { Game } from "../component";
import { SearchResult } from "./PositionSearch";

vi.mock("../ipc", () => ({ ask: vi.fn(), errorText: String }));

const row = {
  number: 1,
  ply: 0,
  white: "Ada",
  black: "Ben",
  result: "1-0",
  date: "2024.05.11",
  event: "Club",
};
const shown = (wanted: { san: string | null; page: number }) =>
  renderToStaticMarkup(
    <SearchResult
      game={{ picture: { fen: "" } } as Game}
      path="/x/Club.zobrist"
      wanted={wanted}
      found={{
        san: null,
        page: 1,
        answer: { type: "Matches", total: 230, moves: [], rows: [row] },
      }}
      select={vi.fn()}
      open={vi.fn()}
    />,
  )
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .filter(Boolean);

test("a found game is there to open", () => {
  expect(shown({ san: null, page: 1 })).toContain("Ada – Ben");
});

test("the games of an earlier selection are gone while the next search runs", () => {
  expect(shown({ san: "d4", page: 1 })).toEqual([
    "Games with d4 ",
    "All games",
    "Searching…",
  ]);
  expect(shown({ san: null, page: 2 })).toEqual(["Searching…"]);
});
