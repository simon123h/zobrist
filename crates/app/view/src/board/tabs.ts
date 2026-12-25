import {
  type App,
  type BoardPlace,
  type Game,
  type GameSequence,
  sameBoardPlace,
} from "../component";
import type { PageName } from "../components/list";
import type { ChangedGameFile } from "../generated/ChangedGameFile";
import type { DatabaseGameTarget } from "../generated/DatabaseGameTarget";
import type { EditableTag } from "../generated/EditableTag";
import type { GameFile } from "../generated/GameFile";
import type { GameFileRefusal } from "../generated/GameFileRefusal";
import type { GamePicture } from "../generated/GamePicture";
import type { Promotion } from "../generated/Promotion";
import type { Request } from "../generated/Request";
import type { Response } from "../generated/Response";
import type { SaveGameAnswer } from "../generated/SaveGameAnswer";
import type { Side } from "../generated/Side";
import { answersOnTheirWay, ask } from "../ipc";
import type { Opponent } from "./EnginePlay";
import type { GuessTraining } from "./GuessMoves";
import type { PositionSetup } from "./positionSetup";

/** The value of a tag of the game, or the empty text when the game has no such tag. */
export function tagValue(picture: GamePicture, name: EditableTag) {
  return picture.tags.find((tag) => tag.name === name)?.value ?? "";
}

/** The name of a game until it has both players. */
export const unnamedGame = "New game";

/** The names of the two players as soon as the game has both. */
export function tabName(picture: GamePicture) {
  const white = tagValue(picture, "White");
  const black = tagValue(picture, "Black");
  return white !== "" && black !== "" ? `${white} - ${black}` : unnamedGame;
}

/** Why Rust did not save a game. */
export type SaveRefusal = Extract<SaveGameAnswer, { type: "Refusal" }>;

export type PositionPanelState = (
  | { type: "openingSetup" }
  | { type: "setup"; draft: PositionSetup }
  | { type: "paste"; text: string; combined?: boolean; problem?: string }
  | { type: "guess"; training: GuessTraining }
) & { status?: "pending" | "refused" };

export type RecentGame = {
  documentPath?: string | undefined;
  game: number;
  name: string;
  target: Extract<Request, { type: "OpenGame" | "OpenDatabaseGame" }>;
};

/** A pasted text whose first game is on the board, until its games are saved or dismissed. */
export type PastedText = {
  /** All games of the text, also the one on the board. */
  games: number;
} & (
  | { kind: "Offered"; text: string; problem?: string }
  | { kind: "Saving" }
  | { kind: "Saved"; path: string; problem: string | null }
);

/** What a board keeps of the text that it was opened from. */
export function pastedText(text: string, further: number) {
  return further > 0
    ? ({ kind: "Offered", text, games: further + 1 } as const)
    : undefined;
}

export type Tab = {
  /** The sample game of the guided tour, which a restart must not bring back. */
  sample?: boolean;
  /** Only a board started blank can return to its initial state through Undo. */
  fresh?: boolean;
  pasteDraft?: string;
  game: number;
  picture: GamePicture;
  sequence?: GameSequence | undefined;
  fromDocument?: string | undefined;
  sourceView?: string | undefined;
  /** Only untouched copies can be replaced while browsing. */
  keepCopy?: boolean;
  bottomSide: Side;
  /** Without a choice for this board it follows the board settings. */
  repertoireHints?: boolean;
  panel?: PositionPanelState | undefined;
  /** The engine that this board plays against. */
  opponent?: Opponent | undefined;
  openingProblem?: string | null | undefined;
  pasted?: PastedText | undefined;
  gameData: "closed" | "open" | "openToSave";
  /** The last save, when it was refused and the game has not changed since. */
  refusedSave?: SaveRefusal;
  saveWarning?: string | undefined;
};

export type DocumentTab = {
  path: string;
  title: string;
  page: PageName;
  /** A list opened in a pane keeps its own identity even when both panes show the same file. */
  key?: string;
};

/** All boards, the last used one first. */
function boardsByUse({ tabs, shownTab, usedBoards = [] }: Shown) {
  const latest = new Set([
    shownTab,
    ...usedBoards,
    ...tabs.map(({ game }) => game).reverse(),
  ]);
  return [...latest].flatMap(
    (game) => tabs.find((tab) => tab.game === game) ?? [],
  );
}

/** The board the player used last, unless nothing was ever done on it. */
export function lastBoard(shown: Shown) {
  return boardsByUse(shown).find(
    ({ picture }) =>
      picture.notation.length > 0 || picture.unsaved || picture.file,
  );
}

/**
 * The boards that can take a game from a list, the last used one first. Boards of the same name
 * are numbered in the order of their tabs. A board that is set up, trains or plays takes none.
 */
export function receivingBoards(shown: Shown) {
  return boardsByUse(shown)
    .filter(
      ({ panel, opponent }) =>
        !panel && (!opponent || opponent.state.type === "over"),
    )
    .map((tab) => {
      const name = tabName(tab.picture);
      const place = shown.tabs
        .filter(({ picture }) => tabName(picture) === name)
        .indexOf(tab);
      return { tab, name: place > 0 ? `${name} (${place + 1})` : name };
    });
}

export function documentKey(document: DocumentTab) {
  return document.key ?? document.path;
}

/** A page from the icon bar in the strip. Its identity stays while its tab is open. */
export type PageTab = { id: number; page: PageName; picker?: true };
export type TabKey =
  | { readonly board: number }
  | { readonly document: string }
  | { readonly page: number };
type Source = Exclude<TabKey, { board: number }>;
type View = { key: TabKey; back?: readonly Source[] };
export type Pair = {
  left: TabKey;
  right: TabKey;
  share: number;
  stacked?: boolean;
};

/**
 * One tab has the focus: the shown board, else the shown document, else the shown page tab.
 * Without any of them the window shows Files as the start page, which is no tab.
 */
export type Shown = {
  recentGames?: readonly RecentGame[];
  documents?: readonly DocumentTab[];
  /** The document in view while no board has the focus. */
  documentPath?: string | undefined;
  pages?: readonly PageTab[] | undefined;
  /** The tab that took the initial Files view when another page was placed beside it. */
  startPage?: number | undefined;
  /** The page tab in view while no board and no document has the focus. */
  shownPage?: number | undefined;
  /** The one page tab that the next page from the icon bar takes over. */
  preview?: number | undefined;
  tabs: readonly Tab[];
  page: PageName;
  shownTab: Tab["game"] | undefined;
  /** Previously focused tabs, most recent first, for returning after a page closes. */
  awayFrom?: readonly TabKey[] | undefined;
  /** Boards that had the focus before, most recent first. Lists and pages do not count. */
  usedBoards?: readonly number[];
  /** A tab stands in one pair at most. The pair of the focused tab fills the window. */
  pairs?: readonly Pair[] | undefined;
  /** Splitting fixes the strip order. Lists in Back stay mounted but leave the strip. */
  views?: readonly View[] | undefined;
  /** Late replies must never find another picker or list under the original identity. */
  lastViewId?: number;
  /** The tab whose close asks what to do with the changes of its game. */
  asksToClose?: Tab["game"];
  /** The tab that closes once its open save form has saved its game. */
  closesAfterSave?: Tab["game"];
};

export type Move = { from: string; to: string; promotion: Promotion | null };

/** The marked squares and the arrows of one place of a game. */
export type Shapes = Pick<GamePicture, "squares" | "arrows">;

export type Change =
  | Extract<Response, { type: "RestoreBoards" }>
  | {
      type: "openTab";
      fresh?: boolean;
      sample?: boolean;
      databaseTarget?: DatabaseGameTarget | undefined;
      game: number;
      picture: GamePicture;
      sequence?: GameSequence | undefined;
      source?: object | undefined;
      target?: TabKey | undefined;
      /** A face can finish opening a game after the player moved to another board. */
      origin?: number;
      background?: boolean;
      replace?: number;
      fromDocument?: string;
      openingProblem?: string | null;
      pasted?: PastedText | undefined;
      bottomSide?: Side;
      opponent?: Opponent;
    }
  | ({ type: "deletedGame" } & GameFile)
  | { type: "setPanel"; game: number; panel: PositionPanelState | undefined }
  /** Without a state the board plays against the engine no more. */
  | { type: "setOpponent"; game: number; state: Opponent["state"] | undefined }
  | { type: "showTab"; game: number }
  | { type: "showPageTab"; id: number }
  | { type: "toggleSplit" }
  | { type: "choosePage"; id: number; page: PageName }
  | { type: "pairWith"; key: TabKey }
  | { type: "backInTab"; key: TabKey }
  | { type: "toggleStack"; key: TabKey }
  /** Puts a tab on one side of the window that shows `beside`, or of the window in view. */
  | { type: "placeTab"; key: TabKey; side: 0 | 1; beside?: TabKey }
  /** The same for a page dragged from the icon bar. */
  | { type: "placePage"; page: PageName; side: 0 | 1; beside?: TabKey }
  | { type: "swapSides"; key: TabKey }
  | { type: "separate"; key: TabKey }
  | { type: "resizePair"; key: TabKey; share: number }
  | { type: "turnBoard"; game: number }
  | { type: "setPasted"; game: number; pasted: PastedText | undefined }
  | { type: "setRepertoireHints"; game: number; shown: boolean }
  | { type: "setGameData"; game: number; gameData: Tab["gameData"] }
  | {
      type: "drawPicture";
      game: number;
      picture: GamePicture;
      positionSet?: boolean;
      saveWarning?: string | undefined;
      from?: BoardPlace | undefined;
    }
  | { type: "drawPlace"; game: number; picture: GamePicture }
  | ({ type: "updateGameFile" } & ChangedGameFile)
  | { type: "refuseSave"; game: number; refusal: SaveRefusal }
  | { type: "askToClose"; game: number }
  | { type: "closeAfterSave"; game: number }
  | { type: "keepTab" }
  | { type: "closeTab"; game: number }
  | {
      type: "openDocument";
      document: DocumentTab;
      background?: boolean;
      target?: TabKey | undefined;
    }
  | { type: "closeDocument"; path: string }
  /** A plain choice in the icon bar. It adds no tab beyond the one preview. */
  | { type: "showPage"; page: PageName }
  | { type: "openPage"; page: PageName; foreground?: boolean }
  | { type: "keepPage"; id: number }
  | { type: "closePage"; id: number };

export function sameTab(left: TabKey | undefined, right: TabKey | undefined) {
  if (!left || !right) return false;
  if ("board" in left) return "board" in right && left.board === right.board;
  if ("document" in left)
    return "document" in right && left.document === right.document;
  return "page" in right && left.page === right.page;
}

export function focusOf({
  shownTab,
  documentPath,
  shownPage,
}: Shown): TabKey | undefined {
  if (shownTab !== undefined) return { board: shownTab };
  if (documentPath !== undefined) return { document: documentPath };
  return shownPage === undefined ? undefined : { page: shownPage };
}

export function pairOf(shown: Shown, key: TabKey | undefined) {
  return shown.pairs?.find(
    ({ left, right }) => sameTab(left, key) || sameTab(right, key),
  );
}

export function activePair(shown: Shown) {
  return pairOf(shown, focusOf(shown));
}

export function canGoBack(shown: Shown, key: TabKey) {
  return !!shown.views?.find((view) => sameTab(view.key, key))?.back?.length;
}

function viewsOf({
  views,
  pages = [],
  documents = [],
  tabs,
}: Shown): readonly View[] {
  return (
    views ?? [
      ...pages.map(({ id }) => ({ key: { page: id } })),
      ...documents.map((document) => ({
        key: { document: documentKey(document) },
      })),
      ...tabs.map(({ game }) => ({ key: { board: game } })),
    ]
  );
}

export function stripOf(shown: Shown): readonly (TabKey | Pair)[] {
  return viewsOf(shown).flatMap(({ key }): (TabKey | Pair)[] => {
    const pair = pairOf(shown, key);
    if (!pair) return [key];
    return sameTab(pair.left, key) ? [pair] : [];
  });
}

export function tabOrigin(
  shown: Shown,
  change: Extract<Change, { type: "openTab" }>,
) {
  return change.replace ?? change.origin ?? shown.shownTab;
}

function newTab({ game, picture }: Pick<Tab, "game" | "picture">): Tab {
  return { game, picture, bottomSide: "white", gameData: "closed" };
}

function withChangedTab(
  shown: Shown,
  game: number,
  changed: (tab: Tab) => Tab,
): Shown {
  return {
    ...shown,
    tabs: shown.tabs.map((tab) => (tab.game === game ? changed(tab) : tab)),
  };
}

/** Moves the focus and nothing else. Without a key the start page shows. */
function focusOn(shown: Shown, key: TabKey | undefined): Shown {
  if (key && !isOpen(shown, key)) return shown;
  const game = key && "board" in key ? key.board : undefined;
  const left: Shown = {
    ...shown,
    shownTab: game,
    tabs: shown.tabs.map((tab) =>
      tab.game === shown.shownTab &&
      tab.game !== game &&
      tab.gameData !== "closed"
        ? { ...tab, gameData: "closed" }
        : tab,
    ),
  };
  if (key && "board" in key) return { ...left, awayFrom: undefined };
  if (key && "document" in key) {
    const document = shown.documents?.find(
      (d) => documentKey(d) === key.document,
    );
    if (!document) return shown;
    return {
      ...left,
      documentPath: key.document,
      shownPage: undefined,
      page: document.page,
      awayFrom: undefined,
    };
  }
  const tab = key && shown.pages?.find(({ id }) => id === key.page);
  if (key && !tab) return shown;
  const before = focusOf(shown);
  return {
    ...left,
    documentPath: undefined,
    shownPage: tab?.id,
    page: tab?.page ?? "Home",
    awayFrom: !tab
      ? undefined
      : [
          ...(before && !sameTab(before, key) && isOpen(shown, before)
            ? [before]
            : []),
          ...(shown.awayFrom ?? []).filter(
            (each) => !sameTab(each, key) && !sameTab(each, before),
          ),
        ],
  };
}

function otherHalf(shown: Shown, key: TabKey) {
  const pair = pairOf(shown, key);
  return pair && (sameTab(pair.left, key) ? pair.right : pair.left);
}

function picker(shown: Shown, key: TabKey) {
  return (
    "page" in key &&
    shown.pages?.some((tab) => tab.id === key.page && tab.picker)
  );
}

function isOpen(shown: Shown, key: TabKey) {
  return viewsOf(shown).some((view) => sameTab(view.key, key));
}

function nextViewId({ lastViewId = 0, pages = [] }: Shown) {
  return Math.max(lastViewId, ...pages.map((tab) => tab.id)) + 1;
}

function addPage(
  shown: Shown,
  page: PageName,
  choose = false,
): [Shown, { page: number }] {
  const pages = shown.pages ?? [];
  const id = nextViewId(shown);
  const key = { page: id };
  const tab: PageTab = choose ? { id, page, picker: true } : { id, page };
  return [
    {
      ...shown,
      pages: [...pages, tab],
      lastViewId: id,
      views: shown.views && [...shown.views, { key }],
    },
    key,
  ];
}

function withTarget(shown: Shown, beside?: TabKey): [Shown, TabKey] {
  const target = beside ?? focusOf(shown);
  if (target) return [shown, target];
  const [next, key] = addPage(shown, "Home");
  return [{ ...next, startPage: key.page }, key];
}

function withoutContent(shown: Shown, key: TabKey): Shown {
  if ("board" in key)
    return {
      ...withoutQuestionOf(shown, key.board),
      tabs: shown.tabs.filter((tab) => tab.game !== key.board),
      shownTab: shown.shownTab === key.board ? undefined : shown.shownTab,
    };
  if ("document" in key) {
    const documents =
      shown.documents?.filter((d) => documentKey(d) !== key.document) ?? [];
    const behind = shown.pages?.find(
      (tab) =>
        tab.id === (shown.preview ?? shown.startPage) &&
        isOpen(shown, { page: tab.id }),
    );
    return {
      ...shown,
      documents,
      ...(shown.documentPath === key.document && {
        documentPath: undefined,
        shownPage: behind?.id,
        page: behind?.page ?? "Home",
      }),
    };
  }
  const pages = shown.pages?.filter(({ id }) => id !== key.page);
  return {
    ...shown,
    pages: pages?.length ? pages : undefined,
    startPage: shown.startPage === key.page ? undefined : shown.startPage,
    preview: shown.preview === key.page ? undefined : shown.preview,
    ...(shown.shownPage === key.page && {
      shownPage: undefined,
      page: "Home" as const,
    }),
  };
}

function withoutView(shown: Shown, key: TabKey) {
  const view = shown.views?.find((each) => sameTab(each.key, key));
  const removed = [key, ...(view?.back ?? [])];
  const rest = removed.reduce(withoutContent, shown);
  return {
    ...rest,
    views: shown.views
      ?.filter((each) => each !== view)
      .map((other) =>
        !view && other.back
          ? { ...other, back: other.back.filter((each) => !sameTab(each, key)) }
          : other,
      ),
    awayFrom: shown.awayFrom?.filter(
      (each) => !removed.some((old) => sameTab(each, old)),
    ),
  };
}

function apart(shown: Shown, key: TabKey): Shown {
  const pair = pairOf(shown, key);
  if (!pair) return shown;
  const pairs = shown.pairs?.filter((each) => each !== pair);
  const next = { ...shown, pairs: pairs?.length ? pairs : undefined };
  const choice = [pair.left, pair.right].find((half) => picker(shown, half));
  if (!choice) return next;
  const rest = withoutView(next, choice);
  return sameTab(focusOf(shown), choice)
    ? focusOn(rest, otherHalf(shown, choice))
    : rest;
}

function closeView(shown: Shown, key: TabKey): Shown {
  const partner = otherHalf(shown, key);
  const current = focusOf(shown);
  const rest = withoutView(apart(shown, key), key);
  if (!sameTab(current, key) && !sameTab(current, partner)) return rest;
  if (partner && !picker(shown, partner)) return focusOn(rest, partner);
  if ("board" in key) {
    const place = shown.tabs.findIndex((tab) => tab.game === key.board);
    const { fromDocument: path, sourceView } = shown.tabs[place] ?? {};
    if (sourceView !== undefined && isOpen(rest, { document: sourceView }))
      return focusOn(rest, { document: sourceView });
    const source = rest.documents?.find(
      (d) => d.path === path && isOpen(rest, { document: documentKey(d) }),
    );
    const neighbour = rest.tabs[place] ?? rest.tabs[place - 1];
    if (source) return focusOn(rest, { document: documentKey(source) });
    if (neighbour) return focusOn(rest, { board: neighbour.game });
  }
  if ("page" in key) {
    const last =
      rest.awayFrom?.[0] ??
      (rest.startPage === undefined ? undefined : { page: rest.startPage });
    if (last && isOpen(rest, last)) return focusOn(rest, last);
  }
  if (!focusOf(rest) && rest.startPage !== undefined) {
    const files = { page: rest.startPage };
    const owner = viewsOf(rest).find(
      (view) =>
        sameTab(view.key, files) ||
        view.back?.some((key) => sameTab(key, files)),
    );
    if (owner) return focusOn(rest, owner.key);
  }
  return rest;
}

function place(
  shown: Shown,
  key: TabKey,
  beside: TabKey,
  side: 0 | 1,
  keepFocus = false,
): Shown {
  const target = pairOf(shown, beside);
  const displaced = target && (side === 0 ? target.left : target.right);
  const stays = target ? (side === 0 ? target.right : target.left) : beside;
  const rest = displaced ? withoutView(shown, displaced) : shown;
  const pair = {
    share: 50,
    ...target,
    left: side === 0 ? key : stays,
    right: side === 0 ? stays : key,
  };
  const views = viewsOf(rest);
  const moved = views.find((view) => sameTab(view.key, key));
  if (!moved) return shown;
  const ordered = views.flatMap((view) => {
    if (view === moved) return [];
    if (!sameTab(view.key, stays)) return [view];
    return side === 0 ? [moved, view] : [view, moved];
  });
  const { preview } = rest;
  const kept =
    preview !== undefined &&
    [key, stays].some((half) => sameTab(half, { page: preview }));
  const next: Shown = {
    ...rest,
    views: ordered,
    pairs: target
      ? rest.pairs?.map((each) => (each === target ? pair : each))
      : [...(rest.pairs ?? []), pair],
    preview: kept ? undefined : preview,
  };
  return focusOn(next, keepFocus ? beside : key);
}

function replaceView(shown: Shown, previous: TabKey, replacement: View): Shown {
  const takes = (key: TabKey) =>
    sameTab(key, previous) ? replacement.key : key;
  return {
    ...shown,
    views: shown.views?.map((view) =>
      sameTab(view.key, previous) ? replacement : view,
    ),
    pairs: shown.pairs?.map((pair) => ({
      ...pair,
      left: takes(pair.left),
      right: takes(pair.right),
    })),
    awayFrom: shown.awayFrom?.map(takes),
  };
}

function navigationSource(shown: Shown, target?: TabKey) {
  if (!target || "board" in target) return undefined;
  return pairOf(shown, target) || canGoBack(shown, target) ? target : undefined;
}

function openView(
  shown: Shown,
  key: TabKey,
  background: boolean,
  source?: Source,
): Shown {
  if (!source || background) {
    const next = shown.views
      ? { ...shown, views: [...shown.views, { key }] }
      : shown;
    return background ? next : focusOn(next, key);
  }
  const previous = shown.views?.find((view) => sameTab(view.key, source));
  const next = picker(shown, source)
    ? replaceView(withoutContent(shown, source), source, { key })
    : replaceView(shown, source, {
        key,
        back: [source, ...(previous?.back ?? [])],
      });
  return focusOn(next, key);
}

/** A tab asks only while it is open and its game has changes. */
function withoutQuestionOf(shown: Shown, game: number | undefined): Shown {
  if (shown.asksToClose !== game) {
    return shown;
  }
  const { asksToClose: _, ...rest } = shown;
  return rest;
}

function withoutCloseAfterSave(shown: Shown): Shown {
  if (shown.closesAfterSave === undefined) return shown;
  const { closesAfterSave: _, ...rest } = shown;
  return rest;
}

/** Remembers the board that lost the focus and forgets boards that are closed. */
function withUsedBoards(before: Shown, next: Shown): Shown {
  if (before.tabs === next.tabs && before.shownTab === next.shownTab)
    return next;
  const { usedBoards = [], ...rest } = next;
  const left = before.shownTab === next.shownTab ? undefined : before.shownTab;
  const used = [
    ...(left === undefined ? [] : [left]),
    ...usedBoards.filter((game) => game !== left),
  ].filter((game) => next.tabs.some((tab) => tab.game === game));
  return used.length ? { ...rest, usedBoards: used } : rest;
}

export function apply(shown: Shown, change: Change): Shown {
  const next = withUsedBoards(shown, withChange(shown, change));
  const tab = next.tabs.find(({ game }) => game === next.closesAfterSave);
  // The save form closes after a save and after a cancel. Only a save leaves no changes.
  const waits = tab && (tab.gameData === "openToSave" || !tab.picture.unsaved);
  return waits ? next : withoutCloseAfterSave(next);
}

function withChange(shown: Shown, change: Change): Shown {
  if (change.type === "drawPicture" || change.type === "drawPlace") {
    const current = shown.tabs.find((tab) => tab.game === change.game);
    if (
      current &&
      (current.picture.editRevision > change.picture.editRevision ||
        current.picture.revision > change.picture.revision)
    )
      return shown;
  }
  switch (change.type) {
    case "RestoreBoards":
      return {
        tabs: change.boards.map(newTab),
        shownTab: change.selected ?? undefined,
        page: "Home",
      };
    case "deletedGame":
      return {
        ...shown,
        recentGames:
          shown.recentGames?.flatMap((item) => {
            const { target } = item;
            if (
              target.type !== "OpenGame" ||
              (target.path !== change.path &&
                item.documentPath !== change.path) ||
              target.number < change.number
            )
              return [item];
            return target.number === change.number
              ? []
              : [{ ...item, target: { ...target, number: target.number - 1 } }];
          }) ?? [],
      };
    case "openTab": {
      const target = change.picture.file
        ? { type: "OpenGame" as const, ...change.picture.file }
        : change.databaseTarget && {
            type: "OpenDatabaseGame" as const,
            ...change.databaseTarget,
          };
      if (target) {
        const { picture, game } = change;
        const players = ["White", "Black"].map(
          (side) => picture.tags.find((tag) => tag.name === side)?.value || "?",
        );
        const name = players.join(" – ");
        const isSame = (item: RecentGame) =>
          item.target.type === target.type &&
          item.target.path === target.path &&
          item.target.number === target.number;
        // The document can use a picker path while Rust returns the canonical file.
        const documentPath =
          change.fromDocument ?? shown.recentGames?.find(isSame)?.documentPath;
        shown = {
          ...shown,
          recentGames: [
            { game, target, name, documentPath },
            ...(shown.recentGames ?? []).filter((item) => !isSame(item)),
          ].slice(0, 3),
        };
      }
      const origin = shown.tabs.find((tab) => tab.game === change.origin);
      const source = navigationSource(shown, change.target);
      const background =
        change.background ||
        (change.target !== undefined &&
          !sameTab(change.target, focusOf(shown))) ||
        (change.fromDocument !== undefined &&
          !change.target &&
          (shown.shownTab !== undefined ||
            change.fromDocument !== shown.documentPath)) ||
        (change.origin !== undefined &&
          (change.origin !== shown.shownTab || origin?.gameData !== "closed"));
      const key = { board: change.game };
      // Rust answers a game of a file that is open already with that open game.
      if (shown.tabs.some((tab) => tab.game === change.game))
        return background ? shown : focusOn(shown, key);
      const replaced = shown.tabs.find((tab) => tab.game === change.replace);
      const opened = {
        ...newTab(change),
        ...(change.fresh && { fresh: true }),
        ...(change.sample && { sample: true }),
        ...(change.bottomSide && { bottomSide: change.bottomSide }),
        ...(change.opponent && {
          opponent: change.opponent,
          bottomSide: change.opponent.side,
        }),
        openingProblem: change.openingProblem,
        pasted: change.pasted,
        sequence: change.sequence,
        sourceView:
          change.target && "document" in change.target
            ? change.target.document
            : (replaced?.sourceView ??
              (change.sequence &&
              change.sequence.open === origin?.sequence?.open
                ? origin.sourceView
                : undefined)),
        fromDocument:
          change.fromDocument ??
          (change.sequence && change.sequence.open === origin?.sequence?.open
            ? origin.fromDocument
            : replaced?.fromDocument),
      };
      if (!replaced)
        return openView(
          { ...shown, tabs: [...shown.tabs, opened] },
          key,
          background,
          source,
        );
      const previous = { board: replaced.game };
      const current = shown.views?.find((view) => sameTab(view.key, previous));
      const next = replaceView(
        {
          ...shown,
          shownTab:
            shown.shownTab === replaced.game ? change.game : shown.shownTab,
          tabs: shown.tabs.map((tab) =>
            tab === replaced
              ? {
                  ...opened,
                  bottomSide: change.opponent?.side ?? tab.bottomSide,
                  ...(tab.repertoireHints !== undefined && {
                    repertoireHints: tab.repertoireHints,
                  }),
                }
              : tab,
          ),
        },
        previous,
        { ...current, key },
      );
      return background ? next : focusOn(next, key);
    }
    case "setPanel":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        panel: change.panel,
        ...(tab.panel?.type === "paste" &&
          tab.panel.combined &&
          !change.panel && {
            pasteDraft: tab.panel.status === "pending" ? "" : tab.panel.text,
          }),
      }));
    case "setOpponent":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        opponent: change.state &&
          tab.opponent && { ...tab.opponent, state: change.state },
      }));
    case "showTab":
      return focusOn(shown, { board: change.game });
    case "showPageTab":
      return focusOn(shown, { page: change.id });
    case "toggleSplit": {
      const [prepared, focus] = withTarget(shown);
      if (pairOf(prepared, focus)) return apart(prepared, focus);
      const [next, choice] = addPage(prepared, "Home", true);
      return place(next, choice, focus, 1);
    }
    case "choosePage": {
      const key = { page: change.id };
      const pair = pairOf(shown, key);
      if (!pair || !picker(shown, key)) return shown;
      const [next, chosen] = addPage(shown, change.page);
      return place(next, chosen, key, sameTab(pair.left, key) ? 0 : 1);
    }
    case "pairWith":
    case "placeTab": {
      const { key } = change;
      if (!isOpen(shown, key) || pairOf(shown, key)) return shown;
      const [prepared, beside] = withTarget(
        shown,
        change.type === "placeTab" ? change.beside : undefined,
      );
      if (!isOpen(prepared, beside) || sameTab(key, beside)) return shown;
      if (change.type === "placeTab")
        return place(prepared, key, beside, change.side);
      if (pairOf(prepared, beside)) return shown;
      const first = viewsOf(prepared).find(
        (view) => sameTab(view.key, key) || sameTab(view.key, beside),
      );
      return place(
        prepared,
        key,
        beside,
        sameTab(first?.key, key) ? 0 : 1,
        true,
      );
    }
    case "placePage": {
      const [prepared, beside] = withTarget(shown, change.beside);
      if (!isOpen(prepared, beside)) return shown;
      const [next, key] = addPage(prepared, change.page);
      return place(next, key, beside, change.side);
    }
    case "swapSides":
    case "toggleStack":
    case "resizePair": {
      const pair = pairOf(shown, change.key);
      if (!pair) return shown;
      const next =
        change.type === "swapSides"
          ? { ...pair, left: pair.right, right: pair.left }
          : change.type === "toggleStack"
            ? { ...pair, stacked: !pair.stacked }
            : { ...pair, share: Math.max(25, Math.min(75, change.share)) };
      const views =
        change.type === "swapSides"
          ? viewsOf(shown).map((view, index, all) => {
              if (sameTab(view.key, pair.left)) return all[index + 1] ?? view;
              if (sameTab(view.key, pair.right)) return all[index - 1] ?? view;
              return view;
            })
          : shown.views;
      return {
        ...shown,
        views,
        pairs: shown.pairs?.map((each) => (each === pair ? next : each)),
      };
    }
    case "separate":
      return apart(shown, change.key);
    case "backInTab": {
      const view = shown.views?.find((view) => sameTab(view.key, change.key));
      const [key, ...back] = view?.back ?? [];
      if (!key) return shown;
      const next = replaceView(withoutContent(shown, change.key), change.key, {
        key,
        back,
      });
      return focusOn(next, key);
    }
    case "setGameData":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        gameData: change.gameData,
      }));
    case "turnBoard":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        bottomSide: tab.bottomSide === "white" ? "black" : "white",
      }));
    case "setPasted":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        pasted: change.pasted,
      }));
    case "setRepertoireHints":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        repertoireHints: change.shown,
      }));
    case "drawPicture":
      if (change.from !== undefined) {
        const tab = shown.tabs.find(({ game }) => game === change.game);
        if (!tab || !sameBoardPlace(tab.picture, change.from)) return shown;
      }
      return withChangedTab(
        change.picture.unsaved ? shown : withoutQuestionOf(shown, change.game),
        change.game,
        ({ refusedSave: _, fresh, ...tab }) => ({
          ...tab,
          ...(tab.sequence && { keepCopy: true }),
          ...(fresh !== undefined &&
            !change.positionSet &&
            !change.picture.file &&
            !change.picture.canSaveCopy && {
              fresh:
                !change.picture.unsaved &&
                !change.picture.canUndo &&
                change.picture.notation.length === 0,
            }),
          picture: change.picture,
          saveWarning: change.saveWarning,
        }),
      );
    case "drawPlace":
      return withChangedTab(shown, change.game, (tab) => ({
        ...tab,
        picture: change.picture,
      }));
    case "updateGameFile":
      return withChangedTab(shown, change.game, (tab) => {
        const { file } = tab.picture;
        if (
          file?.path !== change.previous.path ||
          file.number !== change.previous.number
        )
          return tab;
        return {
          ...tab,
          picture: {
            ...tab.picture,
            file: change.file,
            unsaved:
              change.file === null ? change.unsaved : tab.picture.unsaved,
          },
        };
      });
    case "refuseSave":
      return withChangedTab(
        shown.closesAfterSave === change.game
          ? withoutCloseAfterSave(shown)
          : shown,
        change.game,
        (tab) => ({
          ...tab,
          refusedSave: change.refusal,
          saveWarning: undefined,
        }),
      );
    case "askToClose":
      // A late close must not put another game under the answer that the player is about to give.
      return { ...shown, asksToClose: shown.asksToClose ?? change.game };
    case "closeAfterSave":
      return { ...shown, closesAfterSave: change.game };
    case "keepTab":
      return withoutCloseAfterSave(withoutQuestionOf(shown, shown.asksToClose));
    case "closeTab":
      return closeView(shown, { board: change.game });
    case "openDocument": {
      const current = shown.documents ?? [];
      const source = navigationSource(shown, change.target);
      const background =
        change.background ||
        (change.target !== undefined &&
          !sameTab(change.target, focusOf(shown)));
      let document = change.document;
      const key = { document: documentKey(document) };
      const existing = current.find((d) => documentKey(d) === key.document);
      if (existing && (background || (!source && isOpen(shown, key)))) {
        const next = {
          ...shown,
          documents: current.map((d) => (d === existing ? document : d)),
        };
        return background ? next : focusOn(next, key);
      }
      if (existing || (source && !background)) {
        const id = nextViewId(shown);
        shown = { ...shown, lastViewId: id };
        document = { ...document, key: `${document.path}\0${id}` };
      }
      return openView(
        { ...shown, documents: [...current, document] },
        { document: documentKey(document) },
        background,
        source,
      );
    }
    case "closeDocument":
      return closeView(shown, { document: change.path });
    case "showPage": {
      const { pages = [], preview } = shown;
      const focus = focusOf(shown);
      if (!focus && change.page === "Home") return shown;
      const pair = activePair(shown);
      const inView = [focus, pair?.left, pair?.right]
        .map((key) =>
          pages.find(
            ({ id, page }) =>
              page === change.page &&
              sameTab(key, { page: id }) &&
              !picker(shown, { page: id }),
          ),
        )
        .find((tab) => tab !== undefined);
      const kept = pages.find(
        ({ id, page }) =>
          page === change.page &&
          id !== preview &&
          isOpen(shown, { page: id }) &&
          !pairOf(shown, { page: id }),
      );
      const tab = inView ?? kept;
      if (tab) return focusOn(shown, { page: tab.id });
      const [next, key] =
        preview === undefined
          ? addPage(shown, change.page)
          : ([
              {
                ...shown,
                pages: pages.map((each) =>
                  each.id === preview
                    ? { id: preview, page: change.page }
                    : each,
                ),
              },
              { page: preview },
            ] as const);
      return focusOn(
        {
          ...next,
          preview: key.page,
          startPage:
            shown.startPage ?? (change.page === "Home" ? key.page : undefined),
        },
        key,
      );
    }
    case "openPage": {
      const [next, key] = addPage(shown, change.page);
      return change.foreground ? focusOn(next, key) : next;
    }
    case "keepPage":
      return shown.preview === change.id
        ? { ...shown, preview: undefined }
        : shown;
    case "closePage":
      return closeView(shown, { page: change.id });
  }
}

export async function openTab(change: (change: Change) => void) {
  const { game, picture } = await ask({ type: "NewGame" });
  change({ type: "openTab", game, picture, fresh: true });
  return { game, picture };
}

export async function reopenRecent(
  { game, target }: RecentGame,
  origin: number,
  now: (game: number) => Tab | undefined,
  change: (change: Change) => void,
) {
  const existing = now(game);
  const file = existing?.picture.file;
  const matches =
    target.type === "OpenGame"
      ? file?.path === target.path && file.number === target.number
      : existing?.picture.database === target.path;
  const opened = existing && matches ? existing : (await ask(target)).answer;
  if ("type" in opened && opened.type === "Refusal") {
    throw new Error(
      "This game is no longer available. Check the source in Files.",
    );
  }
  change({
    type: "openTab",
    origin,
    game: opened.game,
    picture: opened.picture,
    ...(target.type === "OpenDatabaseGame" && { databaseTarget: target }),
  });
}

export async function applyPosition(
  game: number,
  fen: string,
  now: (game: number) => Tab | undefined,
  change: (change: Change) => void,
) {
  await answersOnTheirWay(game);
  const tab = now(game);
  if (!tab) return false;
  const destination = tab.fresh ? game : (await ask({ type: "NewGame" })).game;
  const { change: answer } = await ask({
    type: "SetStartPosition",
    game: destination,
    fen,
  });
  if (!answer || answer.refused) {
    if (destination !== game)
      await ask({ type: "CloseGame", game: destination });
    return false;
  }
  if (destination === game)
    change({
      type: "drawPicture",
      game,
      picture: answer.picture,
      positionSet: true,
    });
  else
    change({
      type: "openTab",
      origin: game,
      game: destination,
      picture: answer.picture,
    });
  return true;
}

export async function browseGames(
  game: number,
  direction: -1 | 1,
  now: (game: number) => Tab | undefined,
  selected: () => number | undefined,
  change: (change: Change) => void,
  signal?: AbortSignal,
  protectCopy?: () => boolean,
) {
  const sequence = now(game)?.sequence;
  if (!sequence || selected() !== game) return;
  const position = sequence.position + direction;
  if (position < 1 || position > sequence.total) return;
  const opened = await sequence.open(position);
  // Chessground delivers a completed move on the next timer turn.
  await new Promise<void>((resolve) => setTimeout(resolve, 1));
  // An edit can have started while a large database was being read.
  let pending = answersOnTheirWay(game);
  while (pending) {
    await pending;
    pending = answersOnTheirWay(game);
  }
  const tab = now(game);
  if (
    signal?.aborted ||
    selected() !== game ||
    !tab ||
    tab.sequence !== sequence ||
    tab.panel ||
    tab.gameData !== "closed"
  ) {
    await ask({ type: "CloseGame", game: opened.game });
    return;
  }
  const next = {
    game: opened.game,
    picture: opened.picture,
    databaseTarget: opened.databaseTarget,
    sequence: { ...sequence, position },
  };
  if (
    protectCopy?.() ||
    tab.keepCopy ||
    tab.picture.file ||
    tab.picture.canUndo ||
    tab.picture.canRedo
  ) {
    change({ type: "openTab", ...next, origin: game });
  } else {
    change({ type: "openTab", ...next, replace: game });
    await ask({ type: "CloseGame", game });
  }
}

/** The game of a tab, as one render of the board page sees it. */
export function gameOf(
  { game, picture }: Pick<Tab, "game" | "picture">,
  change: (change: Change) => void,
): Game {
  return {
    id: game,
    picture,
    async edit(request) {
      const answer = await ask({
        ...(request.type === "PlayMove" && { revision: picture.revision }),
        ...request,
        game,
      });
      if (answer.picture !== null) {
        change({
          type: request.type === "GoTo" ? "drawPlace" : "drawPicture",
          game,
          picture: answer.picture,
        });
      }
      return answer.picture;
    },
    draw: (drawn, from) =>
      change({ type: "drawPicture", game, picture: drawn, from }),
  };
}

export type NotationTool =
  | "Undo"
  | "Redo"
  | "PromoteVariation"
  | "DeleteVariation"
  | "DeleteRest";

export function toolForKey({
  key,
  ctrlKey,
  shiftKey,
}: Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey">):
  | NotationTool
  | undefined {
  const letter = ctrlKey ? key.toLowerCase() : undefined;
  if (letter === "z") {
    return shiftKey ? "Redo" : "Undo";
  }
  return letter === "y" && !shiftKey ? "Redo" : undefined;
}

/**
 * Sends the text of one field of the game data and draws the answer. Tells whether Rust took
 * the text. A text that Rust refused leaves the tag of the picture as it was.
 */
export async function setTag(game: Game, tag: EditableTag, text: string) {
  const picture = await game.edit({ type: "SetTag", tag, text });
  return (
    picture === null || tagValue(picture, tag) !== tagValue(game.picture, tag)
  );
}

export type SaveTool =
  | "Save"
  | "SaveAsNewGame"
  | "ConfirmSave"
  | "ConfirmDatabase";

/** Whether the game has a place in a PGN file or a database, which Save writes again. */
export function savesInPlace(picture: GamePicture) {
  return picture.file !== null || picture.databaseNumber !== undefined;
}

export function canSave(picture: GamePicture, tool: SaveTool) {
  return (
    picture.unsaved ||
    (tool === "Save"
      ? !!picture.canSaveCopy && !savesInPlace(picture)
      : picture.canSaveCopy || picture.file !== null)
  );
}

/** Tells the other pages where a save has written the game. */
export function tellSaved(app: App, picture: GamePicture, picked?: string) {
  const { file, database } = picture;
  if (file)
    app.tell("gamesWritten", { path: file.path, ...(picked && { picked }) });
  else if (database) app.tell("databaseWritten", { path: database });
}

/**
 * Save updates a game in its place. Appending a copy always requires a confirmed destination.
 */
export async function save(
  game: number,
  tool: SaveTool,
  destination: string | undefined,
  tabNow: (game: number) => Tab | undefined,
  change: (change: Change) => void,
  fields?: Partial<Record<EditableTag, string>>,
) {
  // Two confirmations can wait on the same field. When it arrives, the second must also
  // wait for the first save, or both would append the game.
  let pending = answersOnTheirWay(game);
  while (pending !== undefined) {
    await pending;
    pending = answersOnTheirWay(game);
  }
  const tab = tabNow(game);
  const picture = tab?.picture;
  const confirming = tool === "ConfirmSave" || tool === "ConfirmDatabase";
  if (
    picture === undefined ||
    (confirming && tab?.gameData !== "openToSave") ||
    // Rust leaves a rejected tag unchanged. Check the visible values after pending edits.
    (fields &&
      (tab?.gameData === "closed" ||
        Object.entries(fields).some(
          ([tag, value]) =>
            value.trim() !== tagValue(picture, tag as EditableTag).trim(),
        ))) ||
    !canSave(picture, tool)
  ) {
    return false;
  }
  let answer: SaveGameAnswer | null;
  if (tool === "Save" && savesInPlace(picture)) {
    ({ answer } = await ask({ type: "SaveGame", game }));
  } else if (!confirming) {
    change({ type: "setGameData", game, gameData: "openToSave" });
    return false;
  } else if (tool === "ConfirmDatabase") {
    if (!destination || destination === picture.database) return false;
    ({ answer } = await ask({
      type: "AppendDatabaseGame",
      game,
      path: destination,
      editRevision: picture.editRevision,
    }));
  } else if (!destination || !/\.pgn$/i.test(destination)) {
    answer = { type: "Refusal", reason: "noFile", system: null };
  } else {
    ({ answer } = await ask({ type: "SaveGameAs", game, path: destination }));
  }
  if (answer?.type === "Refusal") {
    change({ type: "refuseSave", game, refusal: answer });
  } else if (answer !== null) {
    change({
      type: "drawPicture",
      game,
      picture: answer.picture,
      saveWarning:
        answer.type === "SavedWithWarning" ? answer.warning : undefined,
    });
    if (confirming) {
      change({ type: "setGameData", game, gameData: "closed" });
    }
    return true;
  }
  return false;
}

const refusedSaves: Record<GameFileRefusal, string> = {
  cannotRead: "The file cannot be read.",
  noSuchGame: "The file has no game with this number.",
  noFile: "Choose a PGN file to save this game.",
  fileChanged:
    "The file changed since this game was opened. Save it as a new game.",
  changeInProgress: "Another change to this file is still running. Try again.",
  partlyRead:
    "Only a part of this game could be read, and saving would delete the rest from the file. Save it as a new game.",
  cannotReplace: "The game cannot be replaced in its file.",
  cannotWrite: "The file cannot be written.",
};

/** The line of a refused save, with what the system said behind it. */
export function refusedSaveLine({ reason, system }: SaveRefusal) {
  return system === null
    ? refusedSaves[reason]
    : `${refusedSaves[reason]} ${system}`;
}

export function closeTab(game: number, change: (change: Change) => void) {
  change({ type: "closeTab", game });
  ask({ type: "CloseGame", game });
}

export function settleBoard(
  game: number,
  tabNow: (game: number) => Tab | undefined,
) {
  const settle = (): Promise<void> | undefined =>
    answersOnTheirWay(game)?.then(settle);
  // A copy may still look clean until Chessground delivers the completed move.
  return tabNow(game)?.picture.canSaveCopy
    ? new Promise<void>((resolve) => setTimeout(resolve, 1)).then(settle)
    : settle();
}

/**
 * Closes the tab of a game without changes. A tab whose game has changes asks first. A change
 * that the player made right before counts, also while its answer is still on its way.
 */
export async function closeOrAsk(
  game: number,
  tabNow: (game: number) => Tab | undefined,
  change: (change: Change) => void,
  hasDraft?: () => boolean,
) {
  const pending = settleBoard(game, tabNow);
  if (pending) await pending;
  const unsaved = tabNow(game)?.picture.unsaved;
  if (unsaved === true || (unsaved === false && hasDraft?.())) {
    change({ type: "askToClose", game });
  } else if (unsaved === false) {
    closeTab(game, change);
  }
}
