import type { LucideIcon } from "lucide-react";
import { createContext, type ReactNode } from "react";
import type { ChangedGameFile } from "./generated/ChangedGameFile";
import type { DatabaseGameTarget } from "./generated/DatabaseGameTarget";
import type { DesktopRequest } from "./generated/DesktopRequest";
import type { ExerciseMove } from "./generated/ExerciseMove";
import type { ExercisePosition } from "./generated/ExercisePosition";
import type { GameFile } from "./generated/GameFile";
import type { GamePicture } from "./generated/GamePicture";
import type { GradedMove } from "./generated/GradedMove";
import type { LineStep } from "./generated/LineStep";
import type { MoveSquares } from "./generated/MoveSquares";
import type { Response } from "./generated/Response";
import type { Side } from "./generated/Side";

/** One topic of the app. It offers faces. The frame decides where a face stands and whether it shows. */
export type ImportPlace = "Lichess" | "Chess.com" | "PGN file";
/** One kind of games of a place, such as the studies on Lichess. */
export type ImportChoice = { place: ImportPlace; part: string };

export type Component = {
  /** Unique. The label in the icon bar, the heading of the page, and the key of the layout. */
  name: string;
  /** The PGN file that takes a game without a file. At most one component answers. */
  saveTarget?: () => string | undefined;
} & (
  | {
      beside: Beside;
      page?: undefined;
      home?: undefined;
      today?: undefined;
      startGame?: undefined;
      imports?: undefined;
      hears?: undefined;
    }
  | {
      beside?: Beside;
      page: Page;
      /** A section on Home, in the order of the list. */
      home?: (props: { app: PageApp }) => ReactNode;
      /** A line in For you today on Files. It draws nothing while there is nothing to do. */
      today?: (props: { app: PageApp; active: boolean }) => ReactNode;
      /**
       * The game at the top of Files while the player has none to continue. Without a game it
       * draws `otherwise`. At most one component answers.
       */
      startGame?: (props: {
        app: PageApp;
        active: boolean;
        otherwise: ReactNode;
      }) => ReactNode;
      /** What the component brings in on the Import page. */
      imports?: readonly (ImportChoice & {
        view: (props: { app: PageApp; active: boolean }) => ReactNode;
      })[];
      /** What the component does when a fact is told. It runs also while no face of the component is shown. */
      hears?: {
        [Notice in keyof Notices]?: (
          detail: Notices[Notice],
          app: PageApp,
        ) => void;
      };
    }
);

/** A board keeps its identity when a tile closes or navigation replaces the picture. */
export const BoardIdentity = createContext<object>({});

/** Revisions of shared data that can change while another page stays visible. */
export const AccountRevision = createContext(0);
export const LibraryRevision = createContext(0);
export const TablebaseFilesRevision = createContext(0);

/** Each board keeps its own face identities across remounts and changes of focus. */
export const FaceIdentity = createContext<object>({});

/** Runs tasks one after another. A task that can go stale checks that itself when its turn comes. */
export function newTurns() {
  let last = Promise.resolve();
  return (task: () => Promise<void>) => {
    last = last.then(task, task);
    return last;
  };
}

/** Rust refuses overlapping Lichess lookups, so those of the databases and the engines take turns. */
export const takeLichessTurn = newTurns();

/** A position diagram with the player's board appearance and no editor session. */
export const PreviewBoard = createContext<
  | ((props: {
      fen: string;
      bottomSide: Side;
      lastMove?: MoveSquares | null;
      /** Puts the board in a frame that carries the coordinates and the drawings on it. */
      framed?: Pick<GamePicture, "squares" | "arrows">;
    }) => ReactNode)
  | null
>(null);

/** A face can show another position on its board until it passes nothing. */
export const ShowOnBoard = createContext<
  ((position: LineStep | undefined) => void) | undefined
>(undefined);

/** A board that takes a move in a position of no open game. A new position object resets it. */
export const ExerciseBoard = createContext<
  | ((props: {
      position: ExercisePosition;
      bottomSide: Side;
      onMove: (move: ExerciseMove) => void;
    }) => ReactNode)
  | null
>(null);

/** An implicit workspace change can reveal an existing face without starting its task. */
export const StartFaceTasks = createContext(true);

export const AnalysisTile = createContext(1);
/** What one analysis tile does, and the engine it runs or would start next. */
export type AnalysisControl = {
  running: boolean;
  engine: string | undefined;
  /** Starts the engine of the tile, or the one named here from now on. */
  start: (engine?: string) => void;
};
export type AnalysisTarget = {
  tile: object;
  control: AnalysisControl | undefined;
  reveal: () => void;
};
export const PublishAnalysis = createContext<
  ((tile: object, control: AnalysisControl | undefined) => void) | undefined
>(undefined);

/** Tile targets belong to one board. The databases component owns their selections. */
export type DatabaseControls = {
  comparisonTarget: object | undefined;
  showComparison: (() => object | undefined) | undefined;
  closeComparison: (() => void) | undefined;
  addReference: (() => object | undefined) | undefined;
  /** The open database tiles of the board, without the one of the comparison. */
  references?: readonly {
    tile: object;
    reveal: () => void;
    close: () => void;
  }[];
};

type Beside = {
  databaseTools?: (props: DatabaseControls) => ReactNode;
  repertoireHints?: (props: {
    game: Game;
    onMoves: (moves: MoveSquares[]) => void;
  }) => ReactNode;
  /** Grades the moves of the board while it is active there, for a piece in the player's hand. */
  liveAnalysis?: (props: {
    game: Game;
    active: boolean;
    onMoves: (moves: GradedMove[]) => void;
    onProblem: (problem: string | undefined) => void;
  }) => ReactNode;
  /** Board-level controls for the analyses of one board. They choose the engine of each tile. */
  analysisTools?: (props: {
    targets: readonly AnalysisTarget[];
    add: (() => object | undefined) | undefined;
    close: (tiles: readonly object[]) => void;
    /** Shows the page of the component. */
    showPage: () => void;
  }) => ReactNode;
  /**
   * The face beside the board, which is also the content of a tile. It lives while its board
   * is shown and its pane is on or its tile is open. A tile is a container with the name
   * `tile`, so the stylesheet of a face asks that container for the rules of a tile and for
   * the size of its box. The code of a face does not know where it stands.
   */
  view: (props: {
    game: Game;
    app: App;
    focused: boolean;
    newGameActions?: ReactNode;
  }) => ReactNode;
  hasDraft?: (board: object, changedOnly: boolean) => boolean;
  /** Seed a newly opened analysis tile from this visible pane. Other tiles stay independent. */
  copySelection?: (source: object, target: object) => void;
  /** Open the multi-collection view for this face, keeping its chosen sources. */
  startComparison?: (target: object) => void;
  /** In a mode, the board page removes the faces. A face that says this is only hidden, so its running task goes on. */
  keepAlive?: true;
  /** The facts of the tiles that show the face. The frame builds a kind of tile from them. */
  tile: {
    /** The word for one tile: `Engine` for the component Engines. Unique among the components. */
    name: string;
    /** How many tiles of the kind may be open. Infinity leaves it to the limit of the page. */
    limit: number;
    /** The smallest size in pixels at which nothing of the face is cut off. */
    minimum: { width: number; height: number };
    /** Where the automatic layout puts the tile: under the board, or by the notation. */
    zone: "Board" | "Notation";
  };
};
/** Each source owns its rows and actions. The frame combines them into one Files tab. */
export type FileListing = {
  open: () => void;
  create: () => void;
  busy: boolean;
  ready: boolean;
  count: number;
  content: ReactNode;
  status?: ReactNode;
  picker?: ReactNode;
};

export type FileOptions = {
  /** List only the databases of the player's opening repertoire. */
  repertoire?: boolean;
  renderFiles?: (listing: FileListing) => ReactNode;
};

type Page = {
  icon: LucideIcon;
  view: (
    props: FileOptions & {
      app: PageApp;
      documentPath?: string;
      selectBeforeOpen?: boolean;
      active?: boolean;
    },
  ) => ReactNode;
  openPgn?: (path: string, app: PageApp) => void;
};

/** The game on the board as one render of a face sees it. */
export type Game = {
  id: number;
  /** The whole game as Rust last answered. */
  picture: GamePicture;
  /**
   * Sends one edit or one walk to Rust and draws the picture of the answer. Resolves to that
   * picture, or to null when Rust answered none. A walk keeps the line of a refused save, and
   * an edit clears it.
   */
  edit(request: GameEdit): Promise<GamePicture | null>;
  /** Draws a picture that Rust answered to a request of the component's own. With `from`, only while the board still stands there. */
  draw(picture: GamePicture, from?: BoardPlace): void;
};

/**
 * Whether a request has an answer. The web app cannot answer every request of the desktop app, and
 * a control without an answer does not show.
 */
export const Answered = createContext<
  (type: DesktopRequest["type"]) => boolean
>(() => true);

/** What the website brings for the account that is signed in there. The desktop app has none. */
export const Site = createContext<
  | {
      /** Its own pages by their names in the icon bar. Null hides a page from this account. */
      pages: { Feedback: ReactNode } & Readonly<Record<string, ReactNode>>;
      /** More categories of Settings by their names. */
      settings: Readonly<Record<string, ReactNode>>;
    }
  | undefined
>(undefined);

/** The open boards that can take a game from a list, the last used one first. */
export const ReceivingBoards = createContext<{
  boards: readonly (Pick<Game, "id" | "draw"> & { name: string })[];
  databaseWritten: (path: string) => void;
}>({ boards: [], databaseWritten: () => {} });

type AskedOfGame = Extract<DesktopRequest, { game: number }>;
/** Every request about one game that Rust answers with the new picture, without the game. */
export type GameEdit = {
  [Type in AskedOfGame["type"]]: Extract<Response, { type: Type }> extends {
    picture: GamePicture | null;
  }
    ? Omit<Extract<AskedOfGame, { type: Type }>, "game">
    : never;
}[AskedOfGame["type"]];

/** Where the board stands: the revision of the game and the place in it. */
export type BoardPlace = Pick<GamePicture, "revision" | "place">;

export function sameBoardPlace(left: BoardPlace, right: BoardPlace) {
  return (
    left.revision === right.revision && left.place.join() === right.place.join()
  );
}

export function acceptsBoardShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing) return false;
  const { target } = event;
  if (target instanceof HTMLElement && target !== document.body) {
    if (target.isContentEditable || target.closest("input, textarea, select"))
      return false;
    if (
      !target.matches("main[data-game]") &&
      !target.closest(
        'section[aria-label="Board"], section[aria-label="Notation"]',
      )
    )
      return false;
  }
  return !document.querySelector('dialog[open], [role="menu"], :popover-open');
}

/** The key of Save. It works in a field too, so a field sends its text before the save. */
export function isSaveKey({
  key,
  ctrlKey,
  shiftKey,
}: Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey">) {
  return ctrlKey && !shiftKey && key.toLowerCase() === "s";
}

/** A position in the ordered result that opened this board. Positions start at one. */
export type GameSequence = {
  position: number;
  total: number;
  open(position: number): Promise<{
    game: number;
    picture: GamePicture;
    databaseTarget?: DatabaseGameTarget;
  }>;
};

export type App = {
  /** Puts a game that Rust opened on a board and shows that board. */
  openOnBoard(opened: {
    game: number;
    picture: GamePicture;
    sequence?: GameSequence;
    databaseTarget?: DatabaseGameTarget;
    /** The reference face that should seed the comparison on the new board. */
    source?: object;
    /** The side that the player prepares to play. Without it White stands at the bottom. */
    bottomSide?: Side;
    /** Do not interrupt a field the player started editing while this game was loading. */
    background?: boolean;
  }): void;
  /** Tells a fact to the frame and to every component that hears it. */
  tell<Notice extends keyof Notices>(
    notice: Notice,
    detail: Notices[Notice],
  ): void;
};
/** Only a component with a page can show a page, and only its own. */
export type PageApp = App & {
  showPage(): void;
  /** Without `background` the frame decides. `false` shows the document from any page. */
  openDocument(path: string, title: string, background?: boolean): void;
  closeDocument(path: string): void;
  followSelection(): () => boolean;
  renameDocument(path: string, title: string): void;
};

/** The facts that cross components. A component never calls another one. */
export type Notices = {
  accountsChanged: undefined;
  /** The player signed in to Zobrist or out again. */
  zobristAccountChanged: undefined;
  libraryChanged: undefined;
  openPgn: { path: string };
  convertPgn: { path: string };
  /** Games were written into this PGN file. */
  gamesWritten: { path: string; picked?: string };
  databaseWritten: { path: string };
  /** The player chose a collection of Files on another page. */
  openDatabase: { path: string; title: string; background: boolean };
  /** The player wants to train this repertoire, or go through the chosen games of it once. */
  trainRepertoire: { path: string; games: number[] };
  /** The player asked for this part of the Import page. */
  openImport: ImportChoice;
  /** The player needs the accounts in User to go on. */
  connectAccount: { service: "Lichess" | "Zobrist" };
  /** A game of a file moved in its file or left it. */
  gameFileChanged: ChangedGameFile;
  deletedGame: GameFile;
  /** The player dropped paths on the window. */
  pathsDropped: { paths: string[] };
};
