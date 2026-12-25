import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { expect, test, vi } from "vitest";
import { BoardSettingsProvider } from "../board/BoardSettings";
import { AccountPage } from "./Account";

vi.mock("../ipc", () => ({
  ask: vi.fn(async () => ({
    appearance: {
      pieceSet: "merida",
      boardPalette: "ocean",
      showCoordinates: true,
      pieceSize: 100,
      highlightRepertoire: false,
      liveAnalysis: false,
    },
  })),
  errorText: String,
}));

async function categories(administration: ReactNode) {
  const { prelude } = await prerender(
    <BoardSettingsProvider>
      <AccountPage
        site={{
          pages: {
            User: <p>Signed in as Ann</p>,
            Feedback: <p>What do you miss?</p>,
            Administration: administration,
          },
          settings: { Privacy: <p>What Zobrist records</p> },
        }}
        back={vi.fn()}
      />
    </BoardSettingsProvider>,
  );
  const page = await new Response(prelude).text();
  expect(page).toMatch(/<div><div [^>]*><p>Signed in as Ann<\/p>/);
  // The phone view has neither a repertoire nor a live analysis to switch on.
  expect(page).not.toContain("Live analysis");
  return [...page.matchAll(/<li><button type="button"[^>]*>([^<]+)</g)].map(
    ([, name]) => name,
  );
}

test("a phone has the account and its settings on one page, which opens on the account", async () => {
  const player = ["User", "Feedback", "Board appearance", "Theme", "Privacy"];
  expect(await categories(null)).toEqual(player);
  expect(await categories(<p>Accounts</p>)).toEqual([
    ...player,
    "Administration",
  ]);
});
