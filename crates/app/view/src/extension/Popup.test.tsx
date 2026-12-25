import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import manifest from "./manifest.json";
import { Popup } from "./Popup";
import type { OpenPage } from "./page";

let player: string | null;
beforeEach(() => {
  player = null;
  vi.stubGlobal("window", { localStorage: { getItem: () => player } });
});
afterEach(() => vi.unstubAllGlobals());

const popup = (page: OpenPage) =>
  renderToStaticMarkup(<Popup page={page} open={vi.fn()} openApp={vi.fn()} />);

test("the extension may only see the tab that the player clicks it on", () => {
  expect(manifest.permissions).toEqual(["activeTab"]);
  for (const key of [
    "host_permissions",
    "optional_permissions",
    "optional_host_permissions",
    "content_scripts",
    "background",
    "externally_connectable",
    "web_accessible_resources",
  ])
    expect(manifest).not.toHaveProperty(key);
});

test("a page without a game says where the extension works", () => {
  expect(popup({ site: "other" })).toContain(
    "Open a finished game on Lichess or Chess.com and click here again.",
  );
  expect(popup({ site: "Lichess" })).toContain(
    "Open a finished game on Lichess and click here again.",
  );
});

test("Lichess needs no username, and Chess.com asks for it once", () => {
  expect(popup({ site: "Lichess", game: "abCD1234" })).toContain(
    "Looking for the game…",
  );
  expect(popup({ site: "Chess.com" })).toContain("Your Chess.com username");
  player = "RookExample";
  const known = popup({ site: "Chess.com" });
  expect(known).toContain("Looking for the game…");
  expect(known).toContain("Change username");
  expect(known).not.toContain("Your Chess.com username");
});

test("every state says that neither site stands behind the extension", () => {
  for (const site of ["other", "Lichess", "Chess.com"] as const)
    expect(popup({ site })).toContain(
      "Not affiliated with Lichess or Chess.com.",
    );
});
