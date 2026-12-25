import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { ask } from "../ipc";
import { PastedGames } from "./PastedGames";
import { type Change, type PastedText, pastedText } from "./tabs";

vi.mock("../ipc", async (original) => ({
  ...(await original<typeof import("../ipc")>()),
  ask: vi.fn(),
}));
beforeEach(() => vi.mocked(ask).mockReset());

const text = "1. e4 *\n\n1. d4 *\n\n1. c4 *";
const path = "/Zobrist/Databases/Pasted games.zobrist";

/** Draws the line again after every change, as the board does. */
function open(start: PastedText | undefined, savesDatabases = true) {
  let pasted = start;
  const states: (PastedText | undefined)[] = [];
  const tell = vi.fn();
  const change = (next: Change) => {
    if (next.type !== "setPasted") throw new Error("Unexpected change");
    pasted = next.pasted;
    states.push(pasted);
  };
  const draw = () =>
    pasted &&
    PastedGames({
      tab: { game: 7 },
      pasted,
      savesDatabases,
      change,
      app: { tell },
    });
  return {
    states,
    tell,
    words: () =>
      renderToStaticMarkup(draw())
        .replace(/<[^>]+>/g, " ")
        .trim(),
    click: (name: string) => button(draw(), name)?.(),
  };
}

function button(node: ReactNode, name: string): (() => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (
      !isValidElement<{
        name?: string;
        children?: ReactNode;
        onClick?: () => void;
      }>(child)
    )
      continue;
    const { props } = child;
    if (props.onClick && (props.name ?? props.children) === name)
      return props.onClick;
    const inside = button(props.children, name);
    if (inside) return inside;
  }
  return undefined;
}

test("a text with one game shows no line", () => {
  expect(pastedText("1. e4 *", 0)).toBeUndefined();
});

test("the line counts the other games and saves all of them as a database", async () => {
  const line = open(pastedText(text, 2));
  expect(line.words()).toContain("The pasted text holds 2 more games.");
  vi.mocked(ask)
    .mockResolvedValueOnce({ type: "PlaceNewDatabase", path })
    .mockResolvedValueOnce({
      type: "ImportPgnText",
      entries: [],
      path,
      games: 3,
      problems: 1,
      firstProblem: "game 3: illegal move",
    });
  line.click("Save all 3 as a database");
  expect(line.words()).toContain("Saving…");
  await vi.waitFor(() => expect(line.states).toHaveLength(2));
  expect(vi.mocked(ask).mock.calls).toEqual([
    [{ type: "PlaceNewDatabase", name: "Pasted games" }],
    [{ type: "ImportPgnText", text, destination: path }],
  ]);
  expect(line.tell).toHaveBeenCalledWith("databaseWritten", { path });
  expect(line.words()).toContain(
    "Saved 3 games as “Pasted games”. game 3: illegal move.",
  );
  line.click("Open database");
  expect(line.tell).toHaveBeenLastCalledWith("openDatabase", {
    path,
    title: "Pasted games",
    background: false,
  });
  line.click("Close message");
  expect(line.states.at(-1)).toBeUndefined();
});

test("a failed save says why and can be tried again", async () => {
  const line = open(pastedText("1. e4 *\n\n1. d4 *", 1));
  expect(line.words()).toContain("The pasted text holds 1 more game.");
  vi.mocked(ask).mockRejectedValueOnce("The disk is full.");
  line.click("Save both as a database");
  await vi.waitFor(() => expect(line.states).toHaveLength(2));
  expect(line.words()).toContain("The disk is full.");
  expect(line.words()).toContain("Save both as a database");
});

test("without databases the line only counts the other games", () => {
  const line = open(pastedText(text, 2), false);
  expect(line.words()).toBe("The pasted text holds 2 more games.");
  expect(line.click("Save all 3 as a database")).toBeUndefined();
});
