import { expect, it } from "vitest";
import { databaseName } from "./DatabasesPage";

it.each([
  ["/games/Club championship.pgn", "Club championship"],
  ["C:\\Games\\Season 2026.PGN", "Season 2026"],
  ["/games/lichess_db_2026-12.pgn.zst", "lichess_db_2026-12"],
  ["/games/twic1500g.zip", "twic1500g"],
  ["masters/Candidates.pgn", "Candidates"],
])("names the database of %s after its file", (file, name) => {
  expect(databaseName(file)).toBe(name);
});
