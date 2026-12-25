import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { Analyses, afterConflict, hasChanges } from "./Analyses";
import { client } from "./api";
import { Login, loginMessage, openSession } from "./Login";
import { Navigation, References, Results } from "./References";

const current = { id: "cup", title: "Cup", version: 3, pgn: "1. e4 *" };

test("sign-in with Google or email is optional and never submits a personal code", () => {
  const codeOnly = renderToStaticMarkup(
    <Login google={false} error="" signIn={vi.fn()} />,
  );
  expect(codeOnly).toContain("Use an access code</button>");
  expect(codeOnly).not.toContain("/auth/google");
  expect(codeOnly).not.toContain("Sign in with Google");
  expect(codeOnly).not.toContain("/auth/email");
  const both = renderToStaticMarkup(<Login google error="" signIn={vi.fn()} />);
  expect(both).toMatch(
    /<form action="\/auth\/google" method="post"><button type="submit"[^>]*>Sign in with Google<\/button><\/form>/,
  );
  expect(both).toMatch(
    /<form action="\/auth\/email" method="post"><button type="submit"[^>]*>Continue with email<\/button><\/form>/,
  );
  expect(both).not.toContain("access code");
});

test("the address for access codes shows the field beside Google and email", () => {
  const page = renderToStaticMarkup(
    <Login google code error="" signIn={vi.fn()} />,
  );
  expect(page).toContain("Sign in with Google");
  expect(page).toContain("Continue with email</button>");
  expect(page).toMatch(
    /<label>Personal access code<input[^>]*type="password"[^>]*\/><\/label>/,
  );
  expect(page).not.toContain("Use an access code");
});

test("a server that does not answer is not taken for one with only access codes", () => {
  const page = renderToStaticMarkup(
    <Login
      google={undefined}
      error="Could not reach Zobrist. Try again."
      signIn={vi.fn()}
    />,
  );
  expect(page).toContain(
    '<p role="alert">Could not reach Zobrist. Try again.</p>',
  );
  expect(page).not.toContain("<button");
});

test("the signed-out card names Zobrist and asks for a code only on request", () => {
  for (const google of [false, true]) {
    const card = renderToStaticMarkup(
      <Login google={google} error="" signIn={vi.fn()} />,
    );
    expect(card).toContain('<h1 class="brand">Zobrist</h1>');
    expect(card).not.toContain("<input");
    expect(card).not.toContain("Personal access code");
    expect(card.match(/<button/g)).toHaveLength(google ? 2 : 1);
  }
});

test("the revealed code field is masked, labelled and submitted with Sign in", () => {
  const page = renderToStaticMarkup(
    <Login google recovery="code" error="" signIn={vi.fn()} />,
  );
  expect(page).toMatch(
    /<label>Personal access code<input[^>]*type="password"[^>]*\/><\/label>/,
  );
  expect(page).toMatch(/<button[^>]*type="submit"[^>]*>Sign in<\/button>/);
  expect(page).toContain("Enter the access code for the same account.");
  expect(page).not.toContain("/auth/google");
  expect(page).not.toContain("/auth/email");
  expect(page).not.toContain("Use an access code");
});

test("no sign-in card links elsewhere, shows a chess piece or loads a remote image", () => {
  for (const card of [
    <Login key="code only" google={false} error="" signIn={vi.fn()} />,
    <Login key="both" google error="" signIn={vi.fn()} />,
    <Login key="google" google recovery="google" error="" signIn={vi.fn()} />,
    <Login key="code" google recovery="code" error="" signIn={vi.fn()} />,
    <Login key="resume" google resume error="" signIn={vi.fn()} />,
  ]) {
    const page = renderToStaticMarkup(card);
    expect(page).toContain('<h1 class="brand">Zobrist</h1>');
    expect(page).not.toContain("<a ");
    expect(page).not.toContain("/pieces/");
    expect(page).not.toMatch(/(src|srcSet)="(https?:|\/\/|data:)/i);
  }
});

test("after expiry, signing in again keeps the tab with unsaved edits open", () => {
  const page = renderToStaticMarkup(
    <Login google recovery="google" error="Session ended." signIn={vi.fn()} />,
  );
  expect(page).toContain(
    '<form rel="noopener" action="/auth/google" method="post" target="_blank">',
  );
  expect(page).toContain(
    '<form rel="noopener" action="/auth/email" method="post" target="_blank">',
  );
  expect(page).toContain(
    "Sign in with the same account in the new tab, then return here.",
  );
  expect(page).toContain("Continue in this tab");
  expect(page).not.toContain("Personal access code");
});

test("only the same verified account can return to a draft, even after a failed retry", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ error: "Invalid access code" }, { status: 401 }),
    )
    .mockResolvedValueOnce(Response.json({ id: "other", name: "Ada" }))
    .mockResolvedValueOnce(Response.json({ id: "owner", name: "Renamed" }));
  const expired = vi.fn();
  const draft = {
    owner: "owner",
    editor: { current, title: "Private", pgn: "1. d4 *" },
  };
  try {
    await expect(openSession("invalid", expired, draft)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      openSession("different", expired, draft),
    ).resolves.toBeUndefined();
    const session = await openSession("same", expired, draft);
    expect(session?.editor).toEqual({
      current,
      title: "Private",
      pgn: "1. d4 *",
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "/api/me",
      "/api/me",
      "/api/me",
    ]);
  } finally {
    request.mockRestore();
  }
});

test("a sign-out while verifying the account blocks the pending draft recovery", async () => {
  const request = vi.spyOn(globalThis, "fetch");
  let reply!: (response: Response) => void;
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      reply = resolve;
    }),
  );
  const credentials = {
    nonce: "recovering",
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  };
  const tab = client(credentials, vi.fn());
  const stop = tab.watchSession(vi.fn());
  const expired = vi.fn();
  const draft = {
    owner: "owner",
    editor: { title: "Private", pgn: "1. d4 *" },
  };
  try {
    const recovery = openSession(credentials, expired, draft);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    tab.notifySignOut();
    await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
    reply(Response.json({ id: "owner", name: "Ada" }));
    await expect(recovery).rejects.toMatchObject({ status: 401 });
  } finally {
    stop();
    request.mockRestore();
  }
});

test("a late account check cannot reopen a draft after the new session expires", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1900000000000);
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ id: "owner", name: "Ada" }));
  try {
    const recovery = openSession(
      { nonce: "short", expiresAt: 1900000001 },
      vi.fn(),
      {
        owner: "owner",
        editor: { title: "Private", pgn: "1. d4 *" },
      },
    );
    vi.setSystemTime(1900000001000);
    await expect(recovery).rejects.toMatchObject({ status: 401 });
  } finally {
    request.mockRestore();
    vi.useRealTimers();
  }
});

test("a new analysis saved during expiry reopens as the saved version", async () => {
  const request = vi.spyOn(globalThis, "fetch");
  let finish!: (response: Response) => void;
  request
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(Response.json({ id: "owner", name: "Ada" }))
    .mockResolvedValueOnce(
      Response.json({
        id: "created",
        version: 2,
        title: "Edited",
        pgn: "1. d4 *",
      }),
    );
  const game = { title: "Private", pgn: "1. d4 *" };
  const saving = client("old", vi.fn()).save(game);
  try {
    const recovery = openSession("fresh", vi.fn(), {
      owner: "owner",
      editor: { ...game, saving },
    });
    finish(Response.json({ ...game, id: "created", version: 1 }));
    const session = await recovery;
    expect(session?.editor?.current).toEqual({
      id: "created",
      version: 1,
      title: "Private",
      pgn: "1. d4 *",
    });
    expect(hasChanges(session?.editor)).toBe(false);
    await session?.api.save(
      { ...game, title: "Edited" },
      session.editor?.current,
    );
    expect(
      request.mock.calls.map(([url, options]) => [url, options?.method]),
    ).toEqual([
      ["/api/analyses", "POST"],
      ["/api/me", undefined],
      ["/api/analyses/created", "PUT"],
    ]);
  } finally {
    request.mockRestore();
  }
});

test("an active session offers a deliberate return instead of another sign-in", () => {
  const page = renderToStaticMarkup(
    <Login google resume error="" signIn={vi.fn()} />,
  );
  expect(page).toContain("This browser is already signed in.");
  expect(page).toContain("Continue existing session");
  expect(page).not.toContain("/auth/google");
  expect(page).not.toContain("/auth/email");
  expect(page).not.toContain("Personal access code");
});

test.each([
  ["cancelled", "Sign-in was cancelled."],
  ["denied", "Sign-in was denied."],
  ["failed", "Sign-in failed. Try again."],
  ["untrusted text", "Sign-in failed. Try again."],
])("the login page shows only a fixed message for %s", (result, expected) => {
  const page = renderToStaticMarkup(
    <Login google error={loginMessage(result)} signIn={vi.fn()} />,
  );
  expect(page).toContain(`role="alert">${expected}</p>`);
  expect(page).not.toContain("untrusted text");
});

test("a game copy or a change to either field needs protection until saved", () => {
  expect(hasChanges()).toBe(false);
  expect(hasChanges({ title: "Cup", pgn: "1. e4 *" })).toBe(true);
  expect(hasChanges({ current, title: "Cup", pgn: "1. e4 *" })).toBe(false);
  expect(hasChanges({ current, title: "Open", pgn: "1. e4 *" })).toBe(true);
  expect(hasChanges({ current, title: "Cup", pgn: "1. d4 *" })).toBe(true);
});

test("walking a saved game is clean, but unsubmitted comment edits need protection", () => {
  const draft = { current, title: "Cup", pgn: "1. e4 *", place: [0] };
  expect(hasChanges(draft)).toBe(false);
  expect(hasChanges({ ...draft, pendingComment: "Try c5" })).toBe(true);
  expect(hasChanges({ ...draft, pendingComment: "" })).toBe(true);
});

test("a conflict keeps the draft on screen without offering another stale update", () => {
  const view = renderToStaticMarkup(
    <Analyses
      shown
      onPending={() => {}}
      api={client("test-code", vi.fn())}
      collections={[]}
      editor={afterConflict({ current, title: "New title", pgn: "1. d4 *" })}
      edit={vi.fn()}
      account="Ada"
      feedback="Form"
    />,
  );
  expect(view).toContain('value="New title"');
  expect(view).toContain("1. d4 *");
  expect(view).not.toContain("1. e4 *");
  expect(view).toContain("Save a copy");
  expect(view).toContain("Reload latest");
  expect(view).not.toContain("Save analysis");
});

test("a short last page shows its original game and only pages back", () => {
  const view = renderToStaticMarkup(
    <Results
      matches={{
        fen: "8/8/8/4k3/8/6K1/8/8 w - - 0 42",
        moves: [],
        games: [
          {
            number: 537,
            white: "Ada",
            black: "Ben",
            result: "1/2-1/2",
            event: "Cup",
            year: null,
            ply: 82,
          },
        ],
        total: 101,
      }}
      page={2}
      goTo={vi.fn()}
      opening={false}
      open={vi.fn()}
      play={vi.fn()}
    />,
  );
  expect(view).toContain("All matching games end here.");
  expect(view).toContain("2 / 2");
  expect(view).toContain("#537 · Ada vs Ben · Cup");
  expect(view).toMatch(/aria-label="Next page"[^>]*disabled/);
  expect(view).not.toMatch(/aria-label="Previous page"[^>]*disabled/);
});

test("when a restore conflicts, Save a copy keeps the requested version unless it would lose unsaved edits", () => {
  const base = { id: "cup", version: 2, title: "Latest", pgn: "1. d4 *" };
  const previous = { id: "cup", version: 1, title: "Original", pgn: "1. e4 *" };
  const clean = afterConflict(
    { current: base, title: "Latest", pgn: "1. d4 *" },
    previous,
  );
  expect(clean.title).toBe("Original");
  expect(clean.pgn).toBe("1. e4 *");
  expect(clean.conflict).toContain("Version 1");
  expect(hasChanges(clean)).toBe(true);
  const dirty = afterConflict(
    { current: base, title: "My edits", pgn: "1. Nf3 *" },
    previous,
  );
  expect(dirty.title).toBe("My edits");
  expect(dirty.pgn).toBe("1. Nf3 *");
  expect(dirty.conflict).toContain("unsaved edits");
  expect(hasChanges(dirty)).toBe(true);
});

test("continuations keep the exact outcomes and share of all matches while opening a game", () => {
  const view = renderToStaticMarkup(
    <Results
      matches={{
        fen: "8/8/8/4k3/8/6K1/5P2/8 w - - 0 42",
        moves: [
          {
            san: "Kf3",
            fen: "8/8/8/4k3/8/5K2/5P2/8 b - - 1 42",
            games: 1_500_000,
            white: 0,
            draws: 1_499_999,
            black: 0,
          },
        ],
        games: [],
        total: 2_000_000,
      }}
      page={1}
      goTo={vi.fn()}
      opening
      open={vi.fn()}
      play={vi.fn()}
    />,
  );
  expect(view).toContain("1 move");
  expect(view).toMatch(/aria-label="Play Kf3"[^>]*disabled/);
  expect(view).toContain(
    "1500000 games, 0 white wins, 1499999 draws, 0 black wins",
  );
  expect(view).toContain('title="1,499,999"');
  expect(view).toContain("1.5M");
  expect(view).toContain("width:75%");
  expect(view).not.toContain("Games after");
});

function navigation(ply: number, last: number | undefined, flipped: boolean) {
  const bar = renderToStaticMarkup(
    <Navigation
      ply={ply}
      last={last}
      busy={false}
      shown
      flipped={flipped}
      flip={vi.fn()}
      jump={vi.fn()}
    />,
  );
  expect(bar).toMatch(/^<nav [^>]*aria-label="Move navigation">.*<\/nav>$/);
  return [...bar.matchAll(/<button[^>]*>/g)].map(([button]) =>
    button.replace(/ (type|class)="[^"]*"/g, ""),
  );
}

test("an open game offers the desktop steps in the desktop order, with their keys and a pressed flip button", () => {
  expect(navigation(0, 2, true)).toEqual([
    '<button aria-label="Flip board" title="Flip board" aria-pressed="true">',
    '<button aria-label="Starting position" title="Starting position (Home)" disabled="">',
    '<button aria-label="Previous move" title="Previous move (←)" disabled="">',
    '<button aria-label="Next move" title="Next move (→)">',
    '<button aria-label="End of line" title="End of line (End)">',
  ]);
  expect(navigation(2, 2, false)).toEqual([
    '<button aria-label="Flip board" title="Flip board" aria-pressed="false">',
    '<button aria-label="Starting position" title="Starting position (Home)">',
    '<button aria-label="Previous move" title="Previous move (←)">',
    '<button aria-label="Next move" title="Next move (→)" disabled="">',
    '<button aria-label="End of line" title="End of line (End)" disabled="">',
  ]);
});

test("the explored line steps back and offers no move ahead", () => {
  expect(navigation(2, undefined, false)).toEqual([
    '<button aria-label="Flip board" title="Flip board" aria-pressed="false">',
    '<button aria-label="Starting position" title="Starting position (Home)">',
    '<button aria-label="Previous move" title="Previous move (←)">',
  ]);
});

test("a chosen collection keeps its name, explanation, source and license in view", () => {
  const view = renderToStaticMarkup(
    <References
      api={client("test-code", vi.fn())}
      collections={[{ id: "archive", name: "Zobrist Complete" }]}
      search={{ collection: "archive" }}
      revoked={false}
      choose={vi.fn()}
      onRevoked={vi.fn()}
      analyze={vi.fn()}
      shown={false}
    />,
  );
  expect(view).toMatch(
    /Zobrist Complete<\/h2><button type="button"[^>]*aria-label="About this collection"/,
  );
  expect(view).toContain(
    "Search all playable games in this collection from the current position.",
  );
  expect(view.split('href="https://lumbrasgigabase.com/"')).toHaveLength(2);
  expect(
    view.split('href="https://creativecommons.org/licenses/by-nc/4.0/"'),
  ).toHaveLength(2);
});

test("a fresh board starts clean without claiming a saved version", () => {
  const blank = { title: "", pgn: "*" };
  expect(hasChanges(blank)).toBe(false);
  expect(hasChanges({ ...blank, title: "My game" })).toBe(true);
  expect(hasChanges({ ...blank, pgn: "1. e4 *" })).toBe(true);
  const view = renderToStaticMarkup(
    <Analyses
      shown
      onPending={() => {}}
      api={client("test-code", vi.fn())}
      collections={[]}
      editor={blank}
      edit={vi.fn()}
      account="Ada"
      feedback="Form"
    />,
  );
  expect(view).toContain("New game");
  expect(view).not.toContain("Saved ·");
  expect(view).toContain("Databases");
  expect(view).toContain("Zobrist Cloud");
  expect(view).toContain('aria-label="Cloud options"');
  const sidebar = view.slice(view.indexOf("<nav"), view.indexOf("</nav>"));
  const groups = sidebar.split("<div").slice(1);
  expect(
    groups.map((group) =>
      [...group.matchAll(/aria-label="([^"]*)"/g)].map(([, label]) => label),
    ),
  ).toEqual([["My analyses"], ["Feedback", "User", "Settings"]]);
});
