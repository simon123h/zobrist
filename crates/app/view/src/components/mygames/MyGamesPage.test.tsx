import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { PageApp } from "../../component";
import type { CollectionCard } from "../../generated/CollectionCard";
import type { LichessRow } from "../../generated/LichessRow";
import { ChessComPanel } from "./ChessComImport";
import type { ChessComJob, LichessJob } from "./gameImports";
import { LichessPanel } from "./LichessImport";
import { MyGamesList, MyGamesPage, myGamesRows } from "./MyGamesPage";

const card: CollectionCard = {
  title: "",
  uses: ["MyGames"],
  favorite: false,
  searches: [],
};
const club = { name: "MyOTBGames.zobrist", path: "/club/MyOTBGames.zobrist" };
const online = { name: "MyOTBGames.zobrist", path: "/web/MyOTBGames.zobrist" };
const openings = { name: "Openings.zobrist", path: "/books/Openings.zobrist" };

test("only collections used as My games are listed, each one once", () => {
  expect(
    myGamesRows(
      [club, openings],
      {
        [club.path]: card,
        [openings.path]: { ...card, uses: ["Reference"] },
      },
      [],
    ),
  ).toEqual([
    {
      path: "/club/MyOTBGames.zobrist",
      name: "MyOTBGames.zobrist",
      title: "MyOTBGames",
      subtitle: "",
      tags: [],
    },
  ]);
  expect(myGamesRows([club, openings], {}, [])).toEqual([]);
});

test("only file names lose the extension, never a custom title", () => {
  const rows = myGamesRows(
    [club, online],
    {
      [club.path]: { ...card, title: "Blitz.zobrist" },
      [online.path]: { ...card, title: "Blitz" },
    },
    [],
  );
  expect(rows.map(({ title, subtitle }) => [title, subtitle])).toEqual([
    ["Blitz.zobrist", ""],
    ["Blitz", ""],
  ]);
});

test("a title from Files replaces the file name and equal titles show their paths", () => {
  expect(
    myGamesRows(
      [club, online, openings],
      {
        [club.path]: card,
        [online.path]: card,
        [openings.path]: { ...card, title: "Tournaments" },
      },
      [],
    ),
  ).toEqual([
    {
      path: "/club/MyOTBGames.zobrist",
      name: "MyOTBGames.zobrist",
      title: "MyOTBGames",
      subtitle: "/club/MyOTBGames.zobrist",
      tags: [],
    },
    {
      path: "/web/MyOTBGames.zobrist",
      name: "MyOTBGames.zobrist",
      title: "MyOTBGames",
      subtitle: "/web/MyOTBGames.zobrist",
      tags: [],
    },
    {
      path: "/books/Openings.zobrist",
      name: "Tournaments",
      title: "Tournaments",
      subtitle: "",
      tags: [],
    },
  ]);
});

test("a tag that is shown in My games lists its collections once and a hidden tag cancels nothing", () => {
  const blitz = {
    name: "My Blitz Games",
    showInMyGames: true,
    collections: [online.path, openings.path],
  };
  const rapid = {
    name: "My Rapid Games",
    showInMyGames: true,
    collections: [online.path],
  };
  const drafts = {
    name: "Drafts",
    showInMyGames: false,
    collections: [club.path, online.path],
  };
  const general = { ...card, uses: [] };
  const cards = {
    [club.path]: general,
    [online.path]: card,
    [openings.path]: general,
  };
  expect(
    myGamesRows([club, online, openings], cards, [blitz, drafts, rapid]),
  ).toEqual([
    {
      path: "/web/MyOTBGames.zobrist",
      name: "MyOTBGames.zobrist",
      title: "MyOTBGames",
      subtitle: "",
      tags: ["My Blitz Games", "Drafts", "My Rapid Games"],
    },
    {
      path: "/books/Openings.zobrist",
      name: "Openings.zobrist",
      title: "Openings",
      subtitle: "",
      tags: ["My Blitz Games"],
    },
  ]);
  expect(
    myGamesRows(
      [club, openings],
      { [club.path]: general, [openings.path]: general },
      [{ ...blitz, showInMyGames: false }, drafts],
    ),
  ).toEqual([]);
});

test("the page starts with its toolbar, where Import waits closed, and has no title of its own", () => {
  const page = renderToStaticMarkup(<MyGamesPage app={{} as PageApp} active />);
  expect(page).toMatch(
    /^<div role="toolbar" aria-label="My games"[^>]*><div[^>]*><button[^>]* aria-haspopup="menu" aria-expanded="false">.*?Import/,
  );
  expect(page).not.toContain('role="menu"');
  expect(page).not.toMatch(/<h\d/);
});

test("an empty page says how to add a collection", () => {
  const page = renderToStaticMarkup(
    <MyGamesList rows={[]} open={vi.fn()} importFrom={vi.fn()} />,
  );
  expect(page).toContain(
    "No databases here yet. Import your games, or open the menu of a database in Files and choose Use as, then My games, or add a tag that shows in My games.",
  );
  expect(page).toMatch(
    /<button type="button" class="actionButton">Import from Lichess<\/button>/,
  );
  expect(page).toMatch(
    /<button type="button" class="actionButton">Import from Chess\.com<\/button>/,
  );
  expect(page).not.toContain("<li");
});

test("the Lichess import shows the linked name and the date range", () => {
  const linked = renderToStaticMarkup(
    <LichessPanel
      account={{ state: "Connected", name: "RookExample" }}
      error=""
      job={null}
      download={null}
      start={vi.fn()}
      startDownload={vi.fn()}
      connect={vi.fn()}
      open={vi.fn()}
    />,
  );
  expect(linked).toContain("Connected as RookExample");
  expect(linked.match(/type="date"/g)).toHaveLength(2);
  expect(linked).toMatch(
    /<button type="submit"[^>]* disabled="">Import games<\/button>/,
  );
  expect(linked).toMatch(
    /<button type="button"[^>]* disabled="">Download games<\/button>/,
  );
  expect(linked).not.toContain("Open User");
});

test("a running import locks the dates and a refused one keeps its reason on the page", () => {
  const panel = (job: LichessJob | null, download: LichessJob | null = null) =>
    renderToStaticMarkup(
      <LichessPanel
        account={{ state: "Connected", name: "RookExample" }}
        error=""
        job={job}
        download={download}
        start={vi.fn()}
        startDownload={vi.fn()}
        connect={vi.fn()}
        open={vi.fn()}
      />,
    );
  const running = panel({
    name: "RookExample",
    busy: true,
    failed: false,
    message: "Importing games…",
  });
  expect(running.match(/type="date"[^>]* disabled=""/g)).toHaveLength(2);
  expect(running).toContain("<output>Importing games…</output>");
  expect(
    panel({
      name: "RookExample",
      busy: false,
      failed: true,
      message: "Player not found.",
    }),
  ).toMatch(/<output class="[^"]*refusal[^"]*">Player not found\.<\/output>/);
  const downloading = panel(null, {
    name: "RookExample",
    busy: true,
    failed: false,
    message: "Downloading games…",
  });
  expect(downloading.match(/type="date"[^>]* disabled=""/g)).toHaveLength(2);
  expect(downloading).toContain("RookExample: Downloading games…");
});

function lichess(
  account: LichessRow | undefined,
  error: string,
  job: LichessJob | null,
  download: LichessJob | null,
) {
  return renderToStaticMarkup(
    <LichessPanel
      account={account}
      error={error}
      job={job}
      download={download}
      start={vi.fn()}
      startDownload={vi.fn()}
      connect={vi.fn()}
      open={vi.fn()}
    />,
  );
}
const imported: LichessJob = {
  name: "RookExample",
  busy: false,
  failed: false,
  message: "Added 1 game to Lichess RookExample.",
};
const downloaded: LichessJob = {
  ...imported,
  message: "Added 2 games to study.pgn.",
};
/** What the panel can know about the account when it is not RookExample. */
const withoutRookExample: [LichessRow | undefined, string][] = [
  [{ state: "NotConnected" }, ""],
  [{ state: "Connected", name: "KnightSample" }, ""],
  [undefined, ""],
  [undefined, "Could not read the account list."],
];

test("a finished Lichess import or download shows only under its own account", () => {
  const own = lichess(
    { state: "Connected", name: "RookExample" },
    "",
    imported,
    downloaded,
  );
  expect(own).toContain(
    "<output>Added 1 game to Lichess RookExample.</output>",
  );
  expect(own).toContain("RookExample: Added 2 games to study.pgn.");
  for (const failed of [false, true])
    for (const [account, error] of withoutRookExample) {
      const page = lichess(
        account,
        error,
        { ...imported, failed },
        { ...downloaded, failed },
      );
      expect(page).not.toContain("Added");
      expect(page).not.toContain("RookExample");
    }
});

test("a running Lichess import or download stays in view whatever account is linked", () => {
  const importing = { ...imported, busy: true, message: "Importing games…" };
  const downloading = {
    ...downloaded,
    busy: true,
    message: "Downloading games…",
  };
  for (const [account, error] of withoutRookExample) {
    expect(lichess(account, error, importing, null)).toContain(
      "<output>RookExample: Importing games…</output>",
    );
    expect(lichess(account, error, null, downloading)).toContain(
      "RookExample: Downloading games…",
    );
  }
});

function chessCom(
  source: { name: string | null } | { error: string } | undefined,
  job: ChessComJob | null = null,
  { changing = false, refused = "" } = {},
) {
  return renderToStaticMarkup(
    <ChessComPanel
      source={source}
      changing={changing}
      refused={refused}
      change={vi.fn()}
      retry={vi.fn()}
      job={job}
      start={vi.fn()}
      cancel={vi.fn()}
      open={vi.fn()}
    />,
  );
}
const nameField = (page: string) => page.match(/<input[^>]*>/)?.[0];
const removeButton = (page: string) =>
  page.match(/<button[^>]* aria-label="Remove Chess\.com username"[^>]*>/)?.[0];
const march: ChessComJob = {
  name: "rookexample",
  month: "2026-03",
  busy: true,
  cancelling: false,
  failed: false,
  message: "Importing games…",
};

test("the Chess.com import waits for an explicit month of an unverified public username", () => {
  const page = chessCom({ name: "rookexample" });
  expect(page).toContain(
    '<p role="status">Public username <bdi>rookexample</bdi>, not verified</p>',
  );
  expect(page).toContain(
    '<option value="" selected="">Choose a month</option>',
  );
  expect(page).toContain('<option value="" selected="">Choose a year</option>');
  expect(page).toMatch(
    /<button type="submit"[^>]* disabled="">Import games<\/button>/,
  );
  expect(page).not.toContain("Cancel import");
  expect(page).toContain("Zobrist is not affiliated with Chess.com.");
});

test("a running Chess.com import keeps its month and Cancel, even after its username was removed", () => {
  for (const name of ["rookexample", null]) {
    const page = chessCom({ name }, march);
    expect(page).toContain("<bdi>rookexample</bdi>");
    expect(page).toContain('<option value="03" selected="">March</option>');
    expect(page).toContain('<option selected="">2026</option>');
    expect(page.match(/<select[^>]* disabled=""/g)).toHaveLength(2);
    expect(page).toMatch(/<button type="button"[^>]*>Cancel import<\/button>/);
    expect(page).not.toMatch(/disabled="">Cancel import/);
    expect(page).toContain("<output>Importing games…</output>");
  }
});

test("a failed Chess.com import keeps its month ready for a retry", () => {
  const page = chessCom(
    { name: "rookexample" },
    { ...march, busy: false, failed: true, message: "Try again later." },
  );
  expect(page).toMatch(
    /<output class="[^"]*refusal[^"]*">Try again later\.<\/output>/,
  );
  expect(page).toMatch(/<button type="submit" class="[^"]*">Import games/);
  expect(page).toContain('<option value="03" selected="">March</option>');
  const other = chessCom({ name: "knightsample" }, { ...march, busy: false });
  expect(other).not.toContain("<output");
});

test("a finished Chess.com import shows only under its own saved username", () => {
  const message = "Added 2 games to Chess.com rookexample.";
  for (const failed of [false, true]) {
    const finished = { ...march, busy: false, failed, message };
    expect(chessCom({ name: "rookexample" }, finished)).toContain(message);
    for (const source of [
      { name: null },
      { name: "knightsample" },
      { error: "Could not read the account list." },
      undefined,
    ]) {
      const page = chessCom(source, finished);
      expect(page).not.toContain("<output");
      expect(page).not.toContain("rookexample");
    }
  }
});

test("a month that has not started cannot be imported", () => {
  vi.useFakeTimers({ now: Date.parse("2026-02-28T23:59:59Z") });
  try {
    const page = chessCom({ name: "rookexample" }, { ...march, busy: false });
    expect(page).toContain("This month has not started yet.");
    expect(page).toMatch(/disabled="">Import games/);
    expect(page).not.toContain("<option>2027</option>");
    expect(page).toContain("<option>2007</option>");
  } finally {
    vi.useRealTimers();
  }
});

test("without a saved Chess.com username the import takes one and verifies nobody", () => {
  const empty = chessCom({ name: null });
  expect(empty).toContain("No Chess.com username is saved.");
  expect(empty).toContain('<form aria-label="Chess.com username">');
  expect(empty).toMatch(
    /<button type="submit"[^>]* disabled="">Save username<\/button>/,
  );
  expect(empty).toContain(
    "Saving does not verify the username or request games.",
  );
  expect(empty).toContain("Zobrist is not affiliated with Chess.com.");
  expect(empty).not.toContain("Open User");
  expect(empty).not.toContain("<select");
  expect(removeButton(empty)).toBeUndefined();
});

test("a saved Chess.com username can be removed, but not while its games are imported", () => {
  const saved = chessCom({ name: "rookexample" });
  expect(removeButton(saved)).toBeDefined();
  expect(removeButton(saved)).not.toContain("disabled");
  expect(saved).toContain("keeps the games you already imported");
  expect(nameField(saved)).toBeUndefined();
  const running = chessCom({ name: "rookexample" }, march);
  expect(removeButton(running)).toContain('disabled=""');
  expect(removeButton(chessCom({ name: null }, march))).toBeUndefined();
});

test("a refused Chess.com username shows its reason beside the field or the saved name", () => {
  const typed = chessCom({ name: null }, null, { refused: "Not a username." });
  expect(typed).toMatch(/<p role="alert"[^>]*>Not a username\.<\/p>/);
  expect(nameField(typed)).toContain('aria-invalid="true"');
  expect(nameField(typed)).not.toContain("readOnly");
  const kept = chessCom({ name: "rookexample" }, null, {
    refused: "The saved name changed.",
  });
  expect(kept).toMatch(/<p role="alert"[^>]*>The saved name changed\.<\/p>/);
  expect(removeButton(kept)).not.toContain("disabled");
});

test("nothing else can start while a Chess.com username is saved or removed", () => {
  const saving = chessCom({ name: null }, null, { changing: true });
  expect(nameField(saving)).toContain('readOnly=""');
  const removing = chessCom(
    { name: "rookexample" },
    { ...march, busy: false },
    { changing: true },
  );
  expect(removeButton(removing)).toContain('disabled=""');
  expect(removing).toMatch(
    /<button type="submit"[^>]* disabled="">Import games<\/button>/,
  );
});

test("a failed read of the Chess.com username can be repeated", () => {
  const failed = chessCom({ error: "Could not read the account list." });
  expect(failed).toMatch(
    /<p role="alert"[^>]*>Could not read the account list\.<\/p>/,
  );
  expect(failed).toContain("Try again");
  expect(failed).not.toContain("<select");
  expect(nameField(failed)).toBeUndefined();
});

test("without a linked account the import leads to User and offers no dates", () => {
  for (const account of [
    { state: "NotConnected" },
    { state: "Waiting" },
    { state: "Refused", message: "Lichess did not connect the account." },
  ] as const) {
    const page = renderToStaticMarkup(
      <LichessPanel
        account={account}
        error=""
        job={null}
        download={null}
        start={vi.fn()}
        startDownload={vi.fn()}
        connect={vi.fn()}
        open={vi.fn()}
      />,
    );
    expect(page).toContain("No Lichess account is connected.");
    expect(page).toContain("Open User");
    expect(page).not.toContain("Import games");
    expect(page).not.toContain("Download games");
    expect(page).not.toContain('type="date"');
  }
});

test("a finished import leads to the database that holds its games", () => {
  const path = "/library/Lichess RookExample.zobrist";
  const account = { state: "Connected", name: "RookExample" } as const;
  expect(lichess(account, "", { ...imported, path }, null)).toContain(
    ">Open database</button>",
  );
  expect(lichess(account, "", imported, null)).not.toContain("Open database");
  expect(
    lichess({ state: "NotConnected" }, "", { ...imported, path }, null),
  ).not.toContain("Open database");
  const finished = { ...march, busy: false, path };
  expect(chessCom({ name: "rookexample" }, finished)).toContain(
    ">Open database</button>",
  );
  expect(chessCom({ name: "knightsample" }, finished)).not.toContain(
    "Open database",
  );
});
