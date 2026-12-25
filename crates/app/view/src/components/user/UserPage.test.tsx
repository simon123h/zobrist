import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import type { LichessRow } from "../../generated/LichessRow";
import type { ZobristRow } from "../../generated/ZobristRow";
import { UserPage } from "./UserPage";

// Static rendering runs no effects, so the two accounts arrive as initial state,
// in the order in which the page reads them.
const shown = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) =>
      react.useState(initial === undefined ? shown.rows.shift() : initial),
  };
});

const transfer = vi.hoisted(() => ({ pending: false }));
vi.mock("../../ipc", async (original) => ({
  ...(await original<typeof import("../../ipc")>()),
  subscribeLichessTransfer: () => () => {},
  lichessTransferPending: () => transfer.pending,
}));
beforeEach(() => {
  transfer.pending = false;
});

function page({
  lichess = { state: "NotConnected" },
  zobrist = { state: "Disabled" },
}: {
  lichess?: LichessRow;
  zobrist?: ZobristRow;
}) {
  shown.rows = [lichess, zobrist];
  return renderToStaticMarkup(
    <UserPage active onAccountChange={vi.fn()} onZobristChange={vi.fn()} />,
  );
}
/** The button with this label, which can follow an icon. */
const button = (markup: string, label: string) =>
  markup.match(
    new RegExp(`<button[^>]*>(<svg((?!</svg>).)*</svg>)?${label}</button>`),
  )?.[0];

test("without a Google client every sign-in method is visible and disabled", () => {
  const markup = page({});
  for (const method of ["Google", "Apple", "email"])
    expect(button(markup, `Sign in with ${method}`)).toContain('disabled=""');
  expect(markup).toContain(
    "Google is unavailable because sign-in is not set up in this copy of Zobrist.",
  );
  expect(markup).toContain("Apple and email are unavailable.");
});

test("a configured Google client offers one way to sign in or register, without promising access", () => {
  const markup = page({ zobrist: { state: "SignedOut", message: null } });
  expect(button(markup, "Sign in with Google")).not.toContain("disabled");
  expect(button(markup, "Sign in with Apple")).toContain('disabled=""');
  expect(button(markup, "Sign in with email")).toContain('disabled=""');
  expect(markup).toContain("Use Google to sign in or create an account.");
  expect(markup).toContain("Closed beta access is granted separately.");
});

test("Google, Apple and email stand in that order, each with its own mark", () => {
  const markup = page({ zobrist: { state: "SignedOut", message: null } });
  const labels = markup.matchAll(/Sign in with (\w+)<\/button>/g);
  expect([...labels].map(([, method]) => method)).toEqual([
    "Google",
    "Apple",
    "email",
  ]);
  expect(button(markup, "Sign in with Google")).toMatch(/class="[^"]*google/);
  expect(button(markup, "Sign in with Apple")).toContain("<svg");
  expect(button(markup, "Sign in with email")).toContain("lucide-mail");
});

test("a failed sign-in shows its reason and can be started again", () => {
  const markup = page({
    zobrist: { state: "SignedOut", message: "Sign-in timed out. Try again." },
  });
  expect(markup).toMatch(
    /<p role="alert"[^>]*>Sign-in timed out\. Try again\.<\/p>/,
  );
  expect(button(markup, "Sign in with Google")).not.toContain("disabled");
});

test("a waiting sign-in can be cancelled and a session can be ended", () => {
  const waiting = page({ zobrist: { state: "Waiting" } });
  expect(waiting).toContain("Waiting for Google in your browser");
  expect(button(waiting, "Cancel")).toBeDefined();
  expect(waiting).not.toContain("Sign in with");
  const signedIn = page({
    zobrist: { state: "SignedIn", name: "Alice", checkAfter: 60 },
  });
  expect(signedIn).toContain("Signed in as <bdi>Alice</bdi>");
  expect(button(signedIn, "Sign out")).toBeDefined();
  expect(signedIn).not.toContain("Sign in with");
});

test("a connected Lichess account can be disconnected and leaves its games to My games", () => {
  const markup = page({ lichess: { state: "Connected", name: "RookExample" } });
  expect(markup).toContain("Connected as RookExample");
  expect(button(markup, "Disconnect")).not.toContain("disabled");
  expect(markup).not.toContain('type="date"');
  expect(markup).not.toContain("Download games");
});

test("Lichess cannot be disconnected while a download or import is running", () => {
  const lichess: LichessRow = { state: "Connected", name: "RookExample" };
  transfer.pending = true;
  const running = page({ lichess });
  expect(running).toContain("Connected as RookExample");
  expect(button(running, "Disconnect")).toContain('disabled=""');
  transfer.pending = false;
  expect(button(page({ lichess }), "Disconnect")).not.toContain("disabled");
});

test("Chess.com account linking is under construction and takes no username", () => {
  const markup = page({});
  const chessCom = markup.slice(markup.indexOf("Chess.com"));
  expect(chessCom).toContain("Under construction");
  expect(chessCom).toContain("Import public games in My games.");
  expect(chessCom).toContain("Zobrist is not affiliated with Chess.com.");
  expect(chessCom).not.toContain("<button");
  expect(markup).not.toContain("<form");
  expect(markup).not.toContain("<input");
  expect(markup).not.toContain("username");
});
