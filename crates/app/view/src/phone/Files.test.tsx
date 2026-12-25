import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { GamePicture } from "../generated/GamePicture";
import { FileList } from "./Files";

vi.mock("../ipc", () => ({
  ask: vi.fn(() => new Promise(() => {})),
  errorText: String,
}));

const board = (game: number, white: string, unsaved: boolean) => ({
  game,
  picture: {
    unsaved,
    tags: [
      { name: "White", value: white },
      { name: "Black", value: "Ben" },
    ],
  } as GamePicture,
  bottomSide: "white" as const,
  gameData: "closed" as const,
});
const listed = (tabs: ReturnType<typeof board>[], saved: boolean) =>
  renderToStaticMarkup(
    <FileList
      shown={{ tabs, page: "Home", shownTab: 1 }}
      saved={saved}
      back={vi.fn()}
      show={vi.fn()}
      open={vi.fn()}
    />,
  )
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .filter(Boolean);

test("several open games are there to choose, the one on the board first", () => {
  const tabs = [board(2, "Ada", true), board(1, "Cleo", false)];
  expect(listed(tabs, false)).toEqual([
    "Files",
    "Open games",
    "Cleo - Ben",
    "Ada - Ben",
    "Not saved",
  ]);
});

test("a single open game leaves the page to the saved ones", () => {
  expect(listed([board(1, "Ada", true)], true)).toEqual([
    "Files",
    "Saved games",
    "Loading files…",
  ]);
});
