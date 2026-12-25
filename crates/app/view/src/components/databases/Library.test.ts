import { expect, test } from "vitest";
import {
  blankCard,
  type Cards,
  chooseUse,
  chosenUses,
  groupCollections,
} from "./Library";

const club = { name: "Club.zobrist", path: "/games/Club.zobrist" };
const archive = { name: "Archive.zobrist", path: "/opening/Archive.zobrist" };
const league = { name: "League.zobrist", path: "/games/League.zobrist" };
const lines = { name: "Lines.zobrist", path: "/opening/Lines.zobrist" };
const entries = [club, archive, league, lines];
const cards: Cards = {
  [archive.path]: { ...blankCard, uses: ["Reference"], title: "Club" },
  [lines.path]: { ...blankCard, uses: ["WhiteRepertoire"] },
};

test("databases stand in the group of their use and count once", () => {
  const listing = groupCollections(entries, cards);
  expect(listing.count).toBe(4);
  expect(listing.names.get("Club")).toBe(2);
  expect(listing.groups.get("General")).toEqual([club, league]);
  expect(listing.groups.get("Reference")).toEqual([archive]);
});

test("a favorite comes first in its own group and leaves the other order alone", () => {
  const cup = { name: "Cup.zobrist", path: "/games/Cup.zobrist" };
  const starred: Cards = {
    ...cards,
    [cup.path]: { ...blankCard, favorite: true },
  };
  const { groups } = groupCollections([...entries, cup], starred);
  expect(groups.get("General")).toEqual([cup, club, league]);
  expect(groups.get("Reference")).toEqual([archive]);
});

test("the repertoire lists only databases used as a repertoire", () => {
  const listing = groupCollections(entries, cards, true);
  expect(listing.count).toBe(1);
  expect([...listing.groups]).toEqual([["White repertoire", [lines]]]);
});

test("a database with several uses stands in the group of each and counts once", () => {
  const both: Cards = {
    ...cards,
    [lines.path]: {
      ...blankCard,
      uses: ["WhiteRepertoire", "BlackRepertoire", "MyGames"],
    },
    [league.path]: { ...blankCard, uses: ["BlackRepertoire", "Training"] },
  };
  const listing = groupCollections(entries, both);
  expect(listing.count).toBe(4);
  expect(listing.names.get("Lines")).toBe(1);
  expect(Object.fromEntries(listing.groups)).toEqual({
    General: [club],
    Reference: [archive],
    "Black repertoire": [league],
    Training: [league],
    "My games": [lines],
    "Repertoire for both colours": [lines],
  });
  const repertoire = groupCollections(entries, both, true);
  expect(repertoire.count).toBe(2);
  expect(Object.fromEntries(repertoire.groups)).toEqual({
    "Black repertoire": [league],
    "Repertoire for both colours": [lines],
  });
});

test("each entry of Use as is ticked for itself, both colors stand for each and General for none", () => {
  let card = blankCard;
  const click = (name: string) => {
    card = chooseUse(card, name);
    return chosenUses(card);
  };
  expect(chosenUses(card)).toEqual(["General"]);
  expect(click("White repertoire")).toEqual(["White repertoire"]);
  expect(click("My games")).toEqual(["My games", "White repertoire"]);
  const both = [
    "My games",
    "White repertoire",
    "Black repertoire",
    "Repertoire for both colours",
  ];
  expect(click("Repertoire for both colours")).toEqual(both);
  expect(click("White repertoire")).toEqual(["My games", "Black repertoire"]);
  expect(click("White repertoire")).toEqual(both);
  expect(click("Repertoire for both colours")).toEqual(["My games"]);
  expect(click("My games")).toEqual(["General"]);
  expect(click("General")).toEqual(["General"]);
  click("Reference");
  expect(click("Training")).toEqual(["Training", "Reference"]);
  expect(click("General")).toEqual(["General"]);
});
