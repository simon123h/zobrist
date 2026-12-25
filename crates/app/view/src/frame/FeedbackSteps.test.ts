import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { apply, type Change, type Shown } from "../board/tabs";
import type { GamePicture } from "../generated/GamePicture";
import { addStep, noSteps, type Recording, visitOf } from "./FeedbackSteps";
import { IconBar } from "./IconBar";

vi.mock("../ipc", () => ({ ask: vi.fn(), answersOnTheirWay: vi.fn() }));
vi.mock("../components/list", () => ({ components: [] }));

const picture = { fen: "start" } as GamePicture;
const onFeedback = apply(
  { tabs: [], shownTab: undefined, page: "Home" },
  { type: "showPage", page: "Feedback" },
);
const started: Recording = { active: true, steps: [] };

function navigate(start: Recording, changes: readonly Change[]) {
  let recording = start;
  let shown: Shown = onFeedback;
  for (const change of changes) {
    const before = shown;
    shown = apply(before, change);
    const step = visitOf(change, before, shown);
    if (step) recording = addStep(step)(recording);
  }
  return recording;
}

test("a recording keeps visits to Files, boards and Settings in order and nothing else", () => {
  expect(
    navigate(started, [
      { type: "showPage", page: "Home" },
      { type: "showPage", page: "Events" },
      { type: "openTab", game: 1, picture },
      { type: "turnBoard", game: 1 },
      { type: "openTab", game: 2, picture },
      { type: "openTab", game: 3, picture, replace: 2 },
      { type: "showPage", page: "Settings" },
      { type: "showPage", page: "Settings" },
      {
        type: "openDocument",
        document: { path: "/private.pgn", title: "Private", page: "Files" },
      },
      { type: "showPage", page: "Feedback" },
    ]),
  ).toEqual({
    active: true,
    steps: [
      "Opened Files",
      "Opened a board",
      "Opened a board",
      "Opened Settings",
    ],
  });
});

test("a tab that opens in the background is no visit", () => {
  expect(
    navigate(started, [
      { type: "openTab", game: 1, picture, background: true },
      { type: "openPage", page: "Settings" },
      { type: "openPage", page: "Home" },
    ]).steps,
  ).toEqual([]);
});

test("boards that reopen are no visit, and a later choice of one is", () => {
  expect(
    navigate(started, [
      { type: "RestoreBoards", boards: [{ game: 4, picture }], selected: 4 },
    ]).steps,
  ).toEqual([]);
  expect(
    navigate(started, [
      { type: "RestoreBoards", boards: [{ game: 4, picture }], selected: null },
      { type: "showTab", game: 4 },
    ]).steps,
  ).toEqual(["Opened a board"]);
});

test("the picker of a split is no visit to Files until the player chooses Files", () => {
  expect(navigate(started, [{ type: "toggleSplit" }]).steps).toEqual([]);
  expect(
    navigate(started, [
      { type: "toggleSplit" },
      { type: "choosePage", id: 2, page: "Home" },
    ]).steps,
  ).toEqual(["Opened Files"]);
});

test("a recording keeps only the last 20 visits", () => {
  const changes: Change[] = [{ type: "openTab", game: 1, picture }];
  for (let round = 0; round < 10; round++)
    changes.push(
      { type: "showPage", page: "Home" },
      { type: "showPage", page: "Settings" },
    );
  const { steps } = navigate(started, changes);
  expect(steps).toHaveLength(20);
  expect(steps[0]).toBe("Opened Files");
  expect(steps[19]).toBe("Opened Settings");
  expect(steps).not.toContain("Opened a board");
});

test("nothing is recorded before the start or after the stop", () => {
  const changes: Change[] = [
    { type: "showPage", page: "Home" },
    { type: "openTab", game: 1, picture },
    { type: "showPage", page: "Settings" },
  ];
  expect(navigate(noSteps, changes)).toEqual({ active: false, steps: [] });
  expect(navigate({ active: false, steps: ["Opened Files"] }, changes)).toEqual(
    { active: false, steps: ["Opened Files"] },
  );
});

test("the Feedback entry describes an active recording at either width and keeps its name", () => {
  for (const open of [true, false]) {
    const bar = (recording: boolean) =>
      renderToStaticMarkup(
        createElement(IconBar, {
          open,
          recording,
          currentPage: "Settings",
          assistantOpen: false,
          onAssistant: vi.fn(),
          onChoose: vi.fn(),
          onOpen: vi.fn(),
          onDrag: vi.fn(),
          onDrop: vi.fn(),
          onCancelDrag: vi.fn(),
        }),
      );
    expect(bar(false)).not.toContain("aria-description");
    expect(bar(true).match(/<button[^>]*aria-description[^>]*>/g)).toEqual([
      expect.stringMatching(
        /aria-label="Feedback".* aria-description="Recording steps"/,
      ),
    ]);
  }
});
