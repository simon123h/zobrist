import { expect, test } from "vitest";
import { type Program, tourFor } from "../controls/tour";
import { steps } from "./tourSteps";

const titles = (...known: Program[]) =>
  tourFor(steps, known).map(({ title }) => title);
const forEveryone = [
  "Engines on your own computer",
  "All your databases in one table",
  "Arrange the page your way",
  "Learn from your own games",
  "Save when you are ready",
  "Take the tour again",
];

test("a player who knows neither program gets the basics", () => {
  expect(titles()).toEqual([
    "Files is where you start",
    "The other pages",
    "Your repertoire on the board",
    "Play through a game",
    "Moves, variations and comments",
    ...forEveryone,
  ]);
});

test("each program has steps of its own and leaves out the basics", () => {
  expect(titles("Lichess studies")).toEqual([
    "Bring your Lichess studies",
    "Your repertoire on the board",
    ...forEveryone,
  ]);
  expect(titles("ChessBase")).toEqual([
    "Databases and PGN files",
    "Search a database",
    "Your repertoire on the board",
    ...forEveryone,
  ]);
});

test("a player who knows both programs gets the steps of both, each once", () => {
  expect(titles("Lichess studies", "ChessBase")).toEqual([
    "Bring your Lichess studies",
    "Databases and PGN files",
    "Search a database",
    "Your repertoire on the board",
    ...forEveryone,
  ]);
});

test("the features worth a closer look are in every tour", () => {
  for (const known of [
    [],
    ["Lichess studies"],
    ["ChessBase"],
    ["Lichess studies", "ChessBase"],
  ] as const)
    expect(
      tourFor(steps, known)
        .filter(({ highlight }) => highlight)
        .map(({ title }) => title),
    ).toEqual([
      "Your repertoire on the board",
      "All your databases in one table",
      "Arrange the page your way",
      "Learn from your own games",
    ]);
});
