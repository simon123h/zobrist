import { expect, test } from "vitest";
import { openPage } from "./page";

test("a Lichess game is known by the eight characters of its ID", () => {
  for (const address of [
    "https://lichess.org/abCD1234",
    "https://lichess.org/abCD1234/black",
    "https://lichess.org/abCD1234/white#17",
    "https://lichess.org/abCD1234?theme=wood",
    // The last four characters are the player's secret.
    "https://lichess.org/abCD1234wxyz",
  ])
    expect(openPage(address)).toEqual({ site: "Lichess", game: "abCD1234" });
});

test("other pages of Lichess are no games", () => {
  for (const path of [
    "",
    "training",
    "analysis",
    "practice",
    "streamer",
    "tournament/abCD1234",
    "study/abCD1234",
    "@/RookExample",
    "abCD1234/edit",
  ])
    expect(openPage(`https://lichess.org/${path}`)).toEqual({
      site: "Lichess",
    });
});

test("a Chess.com game is known by its kind and its number or UUID", () => {
  const uuid = "0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b";
  for (const [path, game] of [
    ["game/live/123456", "live/123456"],
    ["game/daily/123456?move=3", "daily/123456"],
    ["game/123456", "123456"],
    ["live/game/123456", "live/123456"],
    ["daily/game/123456", "daily/123456"],
    ["analysis/game/live/123456/review", "live/123456"],
    [`game/live/${uuid}`, `live/${uuid}`],
    [`game/${uuid}`, uuid],
  ])
    expect(openPage(`https://www.chess.com/${path}`)).toEqual({
      site: "Chess.com",
      game,
    });
  for (const path of ["", "home", "play/online", "games/archive"])
    expect(openPage(`https://www.chess.com/${path}`)).toEqual({
      site: "Chess.com",
    });
});

test("every other address is no page of the two sites", () => {
  for (const address of [
    undefined,
    "",
    "about:blank",
    "https://lichess.org.example/abCD1234",
    "https://example.org/https://lichess.org/abCD1234",
    "https://chess.com.example/game/live/123456",
  ])
    expect(openPage(address)).toEqual({ site: "other" });
});
