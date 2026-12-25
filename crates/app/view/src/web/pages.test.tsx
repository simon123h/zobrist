import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { BoardIdentity, type Component } from "../component";
import { client } from "./api";
import { watchDrafts } from "./drafts";
import { signOutObstacle, sitePages, UserPage, useSignOut } from "./pages";

const open = vi.hoisted(() => ({ games: [7], unsaved: 0, saving: false }));
vi.mock("./boards", () => ({
  openBoards: async () => ({
    games: { numbers: () => open.games },
    keeper: {
      unsavedBeforeSignOut: async (account: string) =>
        account === "ann" ? open.unsaved : 0,
      saving: () => open.saving,
    },
  }),
}));
afterEach(() => {
  Object.assign(open, { games: [7], unsaved: 0, saving: false });
});

const account = {
  id: "ann",
  name: "Ann",
  email: "ann@example.com",
  tier: "free",
  usedBytes: 0,
  administrator: false,
  state: "active",
  storageBytes: 1024,
  collections: [],
} as const;

test("the page User names the account and says why it cannot sign out yet", () => {
  const page = (busy: boolean, notice: string) =>
    renderToStaticMarkup(
      <UserPage
        api={client("code", vi.fn())}
        user={{ ...account, collections: [] }}
        signingOut={{ start: vi.fn(), busy, notice }}
      />,
    );
  const ready = page(false, "");
  expect(ready).toContain("Signed in as <bdi>Ann</bdi>");
  expect(ready).toContain("ann@example.com");
  expect(ready).toMatch(/<button type="button" class="[^"]*">Sign out</);
  expect(ready).not.toContain('role="alert"');
  const waiting = page(true, "A game is still being saved.");
  expect(waiting).toMatch(/<button [^>]*disabled=""[^>]*>Sign out</);
  expect(waiting).toMatch(/role="alert"[^>]*>A game is still being saved\.</);
});

test("signing out ends the session of this tab on the server", () => {
  function Question({ auth }: { auth: Parameters<typeof client>[0] }) {
    const parts = { account: "ann", signOut: vi.fn(), reopen: vi.fn() };
    return useSignOut({ api: client(auth, vi.fn()), ...parts }).question;
  }
  const session = { nonce: "abc", expiresAt: 0 };
  expect(renderToStaticMarkup(<Question auth={session} />)).toMatch(
    /<form [^>]*action="\/auth\/logout" method="post"[^>]*><input type="hidden" name="nonce" value="abc"\/><\/form>/,
  );
  // An access code has no session on the server that the form could end.
  expect(renderToStaticMarkup(<Question auth="code" />)).not.toContain("nonce");
});

test("signing out waits for a save and an unfinished comment, and asks about unsaved games", async () => {
  expect(await signOutObstacle("ann")).toBe(0);
  open.unsaved = 2;
  expect(await signOutObstacle("ann")).toBe(2);

  const board = {};
  const drafts = new Set<object>();
  const beside: NonNullable<Component["beside"]> = {
    view: () => null,
    hasDraft: (shown, changedOnly) => changedOnly && drafts.has(shown),
    tile: {
      name: "Notation",
      limit: 1,
      minimum: { width: 1, height: 1 },
      zone: "Notation",
    },
  };
  const { view: View } = watchDrafts({ beside }).beside;
  renderToStaticMarkup(
    <BoardIdentity value={board}>
      <View game={{ id: 7 } as never} app={{} as never} focused={false} />
    </BoardIdentity>,
  );
  expect(await signOutObstacle("ann")).toBe(2);
  drafts.add(board);
  expect(await signOutObstacle("ann")).toBe(
    "You have not finished a comment. Go back to its game and save or cancel it before you sign out.",
  );
  // The player closed that game and gave the comment up.
  open.games = [8];
  expect(await signOutObstacle("ann")).toBe(2);

  open.saving = true;
  expect(await signOutObstacle("ann")).toBe(
    "A game is still being saved. Try again in a moment.",
  );
});

test("Settings shows Privacy only where the server keeps a log, and always the licenses", () => {
  const parts = {
    api: client("code", vi.fn()),
    account: { ...account, collections: [] },
    signingOut: { start: vi.fn(), busy: false, notice: "" },
    feedback: "",
  };
  expect(Object.keys(sitePages({ ...parts, privacy: false }).settings)).toEqual(
    ["Licenses"],
  );
  const { settings } = sitePages({ ...parts, privacy: "Log" });
  expect(Object.keys(settings)).toEqual(["Privacy", "Licenses"]);
  const { Licenses } = settings;
  expect(renderToStaticMarkup(Licenses)).toContain(
    'href="/pieces/cburnett/LICENSE.txt"',
  );
});
