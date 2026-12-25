import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { BoardPage } from "../board/BoardPage";
import type { Tab } from "../board/tabs";
import { Answered, type Component, Site } from "../component";
import { IconBar } from "../frame/IconBar";
import {
  compareTiles,
  faces,
  kinds,
  mayAdd,
  startTiling,
  type TileKind,
} from "../frame/tiles";
import { Phone } from "../phone/Phone";
import { client, type User } from "../web/api";
import { cloudAccountChanged } from "../web/cloudAccount";
import { administration, sitePages, user } from "../web/pages";
import { cloudSession } from "./databases/positionSearch";
import { components } from "./webList";

const ask = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<unknown>>(() => new Promise(() => {})),
);
vi.mock("../ipc", async (original) => ({
  ...(await original<typeof import("../ipc")>()),
  ask,
}));
// Static rendering has no snapshot of the server to start from.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_: unknown, current: () => unknown) => current(),
}));
vi.mock("./list", () => import("./webList"));

test("the web app offers the tiles that work there and no comparison of databases", () => {
  expect(Object.keys(kinds)).toEqual([
    "Board",
    "Notation",
    "Engine",
    "Evaluation graph",
    "Database",
    "Comments",
  ]);
  const asked: TileKind[] = ["Comments", "Engine", "Database"];
  expect(asked.filter((kind) => mayAdd(startTiling, kind))).toEqual([
    "Comments",
    "Engine",
    "Database",
  ]);
  expect(compareTiles(startTiling)).toBeUndefined();
});

test("no page of the web app promises something for today that it cannot have", () => {
  const promising = (components as readonly Component[]).filter(
    ({ today }) => today,
  );
  expect(promising.map(({ name }) => name)).toEqual([]);
});

test("the toolbar of the board offers the Cloud and nothing for databases on a device", () => {
  const tab: Tab = {
    game: 7,
    picture: {
      place: [0],
      tags: [],
      notation: [],
      legalMoves: [],
      fen: "8/8/8/8/8/8/4k3/7K w - - 0 1",
    } as Partial<Tab["picture"]> as Tab["picture"],
    bottomSide: "white",
    gameData: "closed",
    sequence: undefined,
  };
  const page = renderToStaticMarkup(
    <Answered value={(type) => type.includes("Cloud")}>
      <BoardPage
        tab={tab}
        boards={{
          change: vi.fn(),
          now: () => tab,
          selected: () => tab.game,
          recentGames: () => [],
          protectCopy: vi.fn(),
          saveTarget: vi.fn(),
          app: { openOnBoard: vi.fn(), tell: vi.fn() },
        }}
        tiles={{
          view: [],
          layout: [],
          layer: () => null,
          restore: undefined,
          showEvaluation: undefined,
          analysis: { targets: [], add: undefined, close: vi.fn() },
          databases: {
            comparisonTarget: undefined,
            showComparison: undefined,
            closeComparison: undefined,
            addReference: undefined,
          },
        }}
        faces={faces}
        side={undefined}
        focused
      />
    </Answered>,
  );
  expect(page).toContain('aria-label="Zobrist Cloud"');
  expect(page).not.toContain('aria-label="Compare"');
  expect(page).not.toContain('aria-label="Repertoire moves"');
});

test("a sign-in asks for the collections of that account", async () => {
  const collections = [{ id: "archive", name: "Archive" }];
  ask.mockResolvedValue({ answer: { type: "Connected", collections } });
  cloudSession.connect();
  await vi.waitFor(() =>
    expect(cloudSession.current()).toEqual({ type: "Connected", collections }),
  );
  ask.mockClear();
  ask.mockResolvedValue({ answer: { type: "Connected", collections: [] } });
  cloudAccountChanged();
  expect(ask.mock.calls).toEqual([[{ type: "ConnectCloud" }]]);
  await vi.waitFor(() =>
    expect(cloudSession.current()).toEqual({
      type: "Connected",
      collections: [],
    }),
  );
});

function entries(site: ComponentProps<typeof Site>["value"]) {
  const command = vi.fn();
  const bar = renderToStaticMarkup(
    <Answered value={() => false}>
      <Site value={site}>
        <IconBar
          open
          currentPage="Home"
          assistantOpen={false}
          onAssistant={command}
          onChoose={command}
          onOpen={command}
          onDrag={command}
          onDrop={command}
          onCancelDrag={command}
        />
      </Site>
    </Answered>,
  );
  const labels = [...bar.matchAll(/<button[^>]* aria-label="([^"]+)"/g)];
  return labels.map((match) => match[1]);
}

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
} satisfies User;

function siteOf(administrator: boolean) {
  return sitePages({
    api: client({ nonce: "abc", expiresAt: 0 }, vi.fn()),
    account: { ...account, administrator },
    signingOut: { start: vi.fn(), busy: false, notice: "" },
    feedback: "",
    privacy: false,
  });
}

test("the icon bar of the web app names only pages that work there, and Administration only for administrators", () => {
  expect(entries(siteOf(false))).toEqual([
    "Files",
    "Tactics",
    "Feedback",
    "User",
    "Settings",
  ]);
  expect(entries(siteOf(true))).toEqual([
    "Files",
    "Administration",
    "Tactics",
    "Feedback",
    "User",
    "Settings",
  ]);
});

test("User and Administration leave when they are out of sight, so that opening them asks the server again", () => {
  const drawn = (active: boolean) =>
    [user, administration].map(({ page: { view: View } }) =>
      renderToStaticMarkup(
        <Site value={siteOf(true)}>
          <View app={{} as never} active={active} />
        </Site>,
      ),
    );
  expect(drawn(false)).toEqual(["", ""]);
  const [userPage, administrationPage] = drawn(true);
  expect(userPage).toContain("Signed in as <bdi>Ann</bdi>");
  expect(administrationPage).toContain("Accounts</button>");
});

test("the phone view stands without the engine that the web app leaves out", () => {
  expect(renderToStaticMarkup(<Phone inBrowser />)).toContain("<main");
});
