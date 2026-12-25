import {
  ArrowLeft,
  ArrowUpDown,
  BookOpen,
  type LucideIcon,
} from "lucide-react";
import {
  type ReactNode,
  use,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type AnalysisControl,
  Answered,
  type App,
  type Component,
  type DatabaseControls,
  isSaveKey,
  PublishAnalysis,
  ShowOnBoard,
} from "../component";
import { IconButton } from "../controls/IconButton";
import type { MenuEntries } from "../controls/Menu";
import type { EditableTag } from "../generated/EditableTag";
import type { GradedMove } from "../generated/GradedMove";
import type { LineStep } from "../generated/LineStep";
import type { MoveSquares } from "../generated/MoveSquares";
import { Board } from "./Board";
import { BoardMenus, useBoardMenus } from "./BoardMenus";
import styles from "./BoardPage.module.css";
import {
  BoardAppearanceDialog,
  useHighlightedRepertoire,
  useRatedMoves,
} from "./BoardSettings";
import {
  EnginePlayBar,
  engineToMove,
  letEngineMove,
  PlayEngineDialog,
} from "./EnginePlay";
import { takesKeys, useLeaveField } from "./fields";
import { GameBoard } from "./GameBoard";
import { GameDataForm } from "./GameDataForm";
import { GuessMoves } from "./GuessMoves";
import { MiniSelection } from "./MiniSelection";
import { placeToAskFor } from "./moveNavigation";
import { PastedGames } from "./PastedGames";
import { GameNavigation } from "./PlayerBoard";
import { PositionPanel } from "./PositionPanel";
import { editSetup, type SetupEdit } from "./positionSetup";
import {
  browseGames,
  type Change,
  gameOf,
  type Move,
  type RecentGame,
  refusedSaveLine,
  type SaveTool,
  type Shapes,
  save,
  setTag,
  type Tab,
  tellSaved,
  toolForKey,
} from "./tabs";

const {
  area,
  tiled,
  boardPart,
  boardColumn,
  notationArea,
  setupArea,
  refusedSave,
  openingProblem,
} = styles;

/** What the board page needs from the frame. */
export type Boards = {
  change: (change: Change) => void;
  /** The tab as it is now, also before React drew it. */
  now: (game: number) => Tab | undefined;
  selected: () => number | undefined;
  recentGames: () => readonly RecentGame[];
  protectCopy: (game: number) => boolean;
  /** The PGN file that takes a game without a file. */
  saveTarget: () => string | undefined;
  afterSave?: (() => void) | undefined;
  /** The handle that every face beside the board gets. */
  app: App;
};

/** A face beside the board, with the name of its component. */
type Face = {
  name: string;
  beside: NonNullable<Component["beside"]>;
};
type Faces = readonly Face[];

/** What the board page puts into the tiles of a kind, by the name of the kind. */
export type TileContents = Readonly<
  Record<
    string,
    {
      content: ReactNode;
      /** The controls in the corner of the tile, beside its close control. */
      controls: readonly { name: string; icon: LucideIcon; run: () => void }[];
    }
  >
>;
/**
 * How the frame shows a board tab as tiles. The frame keeps the tiles and their layout, and
 * the board page gives a tile its content.
 */
export type Tiles = {
  restore: (() => void) | undefined;
  databases: DatabaseControls;
  /** Shows the tile that analyses the game, unless the page has no room for it. */
  showEvaluation: (() => void) | undefined;
  analysis: {
    targets: { tile: object; reveal: () => void }[];
    close: (tiles: readonly object[]) => void;
    add: (() => object | undefined) | undefined;
  };
  /** The entries of View that switch a tile on or add one. */
  view: MenuEntries;
  /** The entries of the menu Layout. */
  layout: MenuEntries;
  /**
   * Draws the tiles. A tile of a kind without content shows its name. A hidden layer keeps
   * its tiles and their content alive and takes no room.
   */
  layer: (contents: TileContents, hidden: boolean) => ReactNode;
};

export function BoardPage({
  tab,
  boards,
  faces,
  tiles,
  side,
  focused,
  onBack,
}: {
  tab: Tab;
  boards: Boards;
  faces: Faces;
  tiles: Tiles;
  side: "left" | "right" | "top" | "bottom" | undefined;
  onBack?: (() => void) | undefined;
  focused: boolean;
}) {
  const { change, now, app } = boards;
  const answered = use(Answered);
  const { panel, picture } = tab;
  const guessing = panel?.type === "guess" ? panel.training : undefined;
  const { game, onMove, onShapes } = useMemo(() => {
    const game = gameOf({ game: tab.game, picture }, change);
    return {
      game,
      onMove: async (move: Move) => {
        const played = await game.edit({ type: "PlayMove", ...move });
        const moved = now(game.id);
        if (played && moved && engineToMove({ ...moved, picture: played }))
          void letEngineMove(game.id, played.revision, { change, now });
      },
      onShapes: (shapes: Shapes) => game.edit({ type: "SetShapes", ...shapes }),
    };
  }, [tab.game, picture, change, now]);
  const waits = engineToMove(tab);
  const playable = useMemo(
    () => (waits ? { ...picture, legalMoves: [] } : picture),
    [waits, picture],
  );
  const focus = () => {
    if (boards.selected() !== tab.game)
      change({ type: "showTab", game: tab.game });
  };
  const [browsing, setBrowsing] = useState(false);
  const [browseError, setBrowseError] = useState("");
  const pendingBrowse = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pendingBrowse.current?.abort(), []);
  const { sequence } = tab;
  const browse = async (direction: -1 | 1) => {
    if (pendingBrowse.current) return;
    const request = new AbortController();
    pendingBrowse.current = request;
    // A draft such as a comment stays in its field until blur. New input takes precedence.
    for (const event of [
      "pointerdown",
      "keydown",
      "beforeinput",
      "input",
      "drop",
    ]) {
      document.addEventListener(event, () => request.abort(), {
        capture: true,
        signal: request.signal,
      });
    }
    setBrowsing(true);
    setBrowseError("");
    try {
      await browseGames(
        tab.game,
        direction,
        now,
        boards.selected,
        change,
        request.signal,
        () => boards.protectCopy(tab.game),
      );
    } catch (reason) {
      if (!request.signal.aborted)
        setBrowseError(
          reason instanceof Error ? reason.message : String(reason),
        );
    } finally {
      request.abort();
      pendingBrowse.current = null;
      setBrowsing(false);
    }
  };
  const gameNavigation = sequence && (
    <GameNavigation
      position={sequence.position}
      total={sequence.total}
      busy={browsing}
      browse={browse}
    />
  );
  const saveGame = async (
    tool: SaveTool,
    destination?: string,
    fields?: Partial<Record<EditableTag, string>>,
    picked = false,
  ) => {
    if (await save(tab.game, tool, destination, now, change, fields)) {
      const saved = now(tab.game)?.picture;
      if (saved) tellSaved(app, saved, picked ? destination : undefined);
      if (tool === "ConfirmSave" || tool === "ConfirmDatabase")
        boards.afterSave?.();
    }
  };
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [playEngineOpen, setPlayEngineOpen] = useState(false);
  const tools = useBoardMenus(
    tab,
    change,
    (tool) => game.edit({ type: tool }),
    saveGame,
    () => setAppearanceOpen(true),
    () => setPlayEngineOpen(true),
    tiles,
  );
  const [controls, setControls] = useState(new Map<object, AnalysisControl>());
  const publish = useCallback(
    (tile: object, control: AnalysisControl | undefined) => {
      setControls((previous) => {
        const next = new Map(previous);
        if (control) next.set(tile, control);
        else next.delete(tile);
        return next;
      });
    },
    [],
  );
  const [preview, setPreview] = useState<LineStep>();
  const databases = faces.find(({ beside }) => beside.databaseTools)?.beside;
  const DatabaseTools = databases?.databaseTools;
  const RepertoireHints = databases?.repertoireHints;
  const [repertoireMoves, setRepertoireMoves] = useState<MoveSquares[]>([]);
  const highlighted = useHighlightedRepertoire();
  // In a game against the engine the ratings would tell the best moves, and the repertoire shows
  // only when the player asks for it there.
  const playing = tab.opponent && tab.opponent.state.type !== "over";
  const showsRepertoire = tab.repertoireHints ?? (highlighted && !playing);
  const ratedMoves = useRatedMoves();
  const live = ratedMoves !== "none" && !panel && !playing;
  const LiveAnalysis = faces.find(({ beside }) => beside.liveAnalysis)?.beside
    .liveAnalysis;
  const [gradedMoves, setGradedMoves] = useState<GradedMove[]>([]);
  const [liveProblem, setLiveProblem] = useState<string>();
  // The engine works only where the pointer comes to the board, not at each step through a game.
  const shownPosition = `${tab.game}:${picture.revision}`;
  const [reached, setReached] = useState("");
  const marks = useMemo(
    () =>
      live || (showsRepertoire && !panel)
        ? {
            repertoire: showsRepertoire ? repertoireMoves : [],
            graded: live ? gradedMoves : [],
            rateRepertoire: ratedMoves === "all",
          }
        : undefined,
    [live, showsRepertoire, panel, repertoireMoves, gradedMoves, ratedMoves],
  );
  const engine = faces.find(({ beside }) => beside.analysisTools);
  const AnalysisTools = engine?.beside.analysisTools;
  const { targets, add, close } = tiles.analysis;
  const onEditSetup = (edit: SetupEdit) =>
    editSetup(tab.game, edit, now, change);
  const setGameData = (gameData: Tab["gameData"]) =>
    change({ type: "setGameData", game: tab.game, gameData });
  const message = tab.refusedSave
    ? refusedSaveLine(tab.refusedSave)
    : tab.saveWarning;
  const saveMessage = message && (
    <p className={refusedSave} role="alert">
      {message}
    </p>
  );
  const copyMessage = tools.copyError && (
    <p className={refusedSave} role="alert">
      {tools.copyError}
    </p>
  );
  const openingMessage = (browseError || tab.openingProblem) && (
    <p className={openingProblem} role="alert">
      {browseError || tab.openingProblem}
    </p>
  );
  const liveMessage = liveProblem && (
    <p className={openingProblem} role="alert">
      Live analysis: {liveProblem}
    </p>
  );
  const squares = (
    <Board
      key={panel?.type === "setup" ? "setup" : "game"}
      focused={focused}
      inert={
        panel?.type === "paste" ? !!panel.combined : panel?.status === "pending"
      }
      setup={
        panel?.type === "setup"
          ? {
              draft: panel.draft,
              onPieces: (pieces) =>
                onEditSetup({ type: "Fields", fields: { pieces } }),
            }
          : undefined
      }
      picture={playable}
      preview={panel ? undefined : preview}
      bottomSide={tab.bottomSide}
      offersMenu
      onFlip={tools.turn.run}
      onAppearance={() => setAppearanceOpen(true)}
      onMove={onMove}
      onShapes={onShapes}
      marks={marks}
      onReach={() => setReached(shownPosition)}
    />
  );
  // Setup and paste temporarily cover the tiles. Keep running tasks mounted underneath.
  const tileContents: TileContents = Object.fromEntries([
    [
      "Board",
      {
        content: panel === undefined && (
          <GameBoard
            picture={picture}
            bottomSide={tab.bottomSide}
            flip={tools.turn}
            focused={focused}
            goTo={(place) => game.edit({ type: "GoTo", place })}
          >
            {squares}
          </GameBoard>
        ),
        controls: [],
      },
    ],
    ...faces.map(({ name, beside }) => [
      beside.tile.name,
      {
        content: (beside.keepAlive || panel === undefined) && (
          <>
            <beside.view
              newGameActions={
                name === "Notation" &&
                tab.fresh && (
                  <MiniSelection
                    tab={tab}
                    boards={boards}
                    setup={tools.setup}
                  />
                )
              }
              game={game}
              app={app}
              focused={focused && !panel && !appearanceOpen}
            />
          </>
        ),
        controls: [],
      },
    ]),
  ]);
  // A layout effect, so that a key right after a new picture is drawn starts from that picture.
  // A plain effect runs later, and until then the key would start from the picture before.
  useLayoutEffect(() => {
    if (panel !== undefined || appearanceOpen) return;
    const act = (event: KeyboardEvent) => {
      if (boards.selected() !== tab.game || event.defaultPrevented) return;
      const { target } = event;
      if (tab.gameData !== "closed") return;
      if (isSaveKey(event)) {
        event.preventDefault();
        saveGame("Save");
        return;
      }
      if (
        event.key === "F2" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.isComposing &&
        !document.querySelector('dialog[open], [role="menu"], :popover-open') &&
        !(
          target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest("input, textarea, select"))
        )
      ) {
        event.preventDefault();
        change({ type: "setGameData", game: tab.game, gameData: "open" });
        return;
      }
      if (
        event.key === "Escape" &&
        tiles.restore &&
        !document.querySelector("dialog[open], [role=menu], :popover-open")
      ) {
        event.preventDefault();
        tiles.restore();
        return;
      }
      if (takesKeys(target)) return;
      const tool = toolForKey(event);
      const place = placeToAskFor(event.key, picture);
      if (tool !== undefined) {
        event.preventDefault();
        game.edit({ type: tool });
      } else if (place !== undefined) {
        event.preventDefault();
        game.edit({ type: "GoTo", place });
      }
    };
    document.addEventListener("keydown", act);
    return () => document.removeEventListener("keydown", act);
  }, [
    appearanceOpen,
    boards,
    change,
    panel,
    picture,
    game,
    saveGame,
    tab.gameData,
    tab.game,
    tiles.restore,
  ]);

  useLeaveField(focused);

  return (
    <PublishAnalysis value={publish}>
      <main
        className={panel && !guessing ? area : tiled}
        data-game={tab.game}
        tabIndex={-1}
        aria-label={side && `${side[0]?.toUpperCase()}${side.slice(1)} pane`}
        data-pane={side}
        data-focused={side && focused ? "true" : undefined}
        onPointerDownCapture={focus}
        onFocusCapture={focus}
        onClickCapture={focus}
      >
        <BoardMenus
          menus={tools.menus}
          copied={tools.copied}
          actions={tools.actions}
          navigation={
            panel === undefined && (
              <>
                {onBack && (
                  <IconButton
                    name="Back to list"
                    icon={ArrowLeft}
                    onClick={onBack}
                  />
                )}
                {gameNavigation}
              </>
            )
          }
          engine={
            panel === undefined &&
            AnalysisTools && (
              <AnalysisTools
                targets={targets.map((target) => ({
                  ...target,
                  control: controls.get(target.tile),
                }))}
                add={add}
                close={close}
                showPage={() => change({ type: "showPage", page: "Engines" })}
              />
            )
          }
          databases={
            panel === undefined &&
            DatabaseTools && (
              <>
                <DatabaseTools {...tiles.databases} />
                {RepertoireHints && (
                  <IconButton
                    name="Repertoire moves"
                    icon={BookOpen}
                    pressed={showsRepertoire}
                    onClick={() =>
                      change({
                        type: "setRepertoireHints",
                        game: tab.game,
                        shown: !showsRepertoire,
                      })
                    }
                  />
                )}
                {showsRepertoire && RepertoireHints && (
                  <RepertoireHints game={game} onMoves={setRepertoireMoves} />
                )}
              </>
            )
          }
        />
        {!panel && (
          <>
            {copyMessage}
            {tab.gameData === "closed" && saveMessage}
            {openingMessage}
            {liveMessage}
            {tab.pasted && (
              <PastedGames
                tab={tab}
                pasted={tab.pasted}
                savesDatabases={answered("ImportPgnText")}
                change={change}
                app={app}
              />
            )}
            {tab.opponent && (
              <EnginePlayBar
                tab={tab}
                opponent={tab.opponent}
                boards={boards}
                analyse={tiles.showEvaluation}
              />
            )}
          </>
        )}
        {live && LiveAnalysis && (
          <LiveAnalysis
            game={game}
            active={reached === shownPosition}
            onMoves={setGradedMoves}
            onProblem={setLiveProblem}
          />
        )}
        <ShowOnBoard value={setPreview}>
          {tiles.layer(tileContents, panel !== undefined)}
        </ShowOnBoard>
        {guessing && (
          <GuessMoves
            game={tab.game}
            bottomSide={tab.bottomSide}
            turnBoard={tools.turn.run}
            training={guessing}
            change={(training) =>
              change({
                type: "setPanel",
                game: tab.game,
                panel: { type: "guess", training },
              })
            }
            close={(place) => {
              if (place) game.edit({ type: "GoTo", place });
              change({ type: "setPanel", game: tab.game, panel: undefined });
            }}
          />
        )}
        {panel && !guessing && (
          <>
            <div className={boardPart}>
              <div className={boardColumn}>
                {squares}
                <IconButton
                  name={tools.turn.name}
                  icon={ArrowUpDown}
                  onClick={tools.turn.run}
                />
              </div>
            </div>
            <aside
              className={
                panel?.type === "setup"
                  ? `${notationArea} ${setupArea}`
                  : notationArea
              }
              inert={panel?.status === "pending"}
            >
              <PositionPanel
                tab={tab}
                change={change}
                now={now}
                onEditSetup={onEditSetup}
              />
            </aside>
          </>
        )}
        {appearanceOpen && (
          <BoardAppearanceDialog onClose={() => setAppearanceOpen(false)} />
        )}
        {playEngineOpen && (
          <PlayEngineDialog
            tab={tab}
            boards={boards}
            onClose={() => setPlayEngineOpen(false)}
          />
        )}
        {tab.gameData !== "closed" && (
          <GameDataForm
            mode={tab.gameData}
            picture={picture}
            onSetTag={(tag, text) => setTag(game, tag, text)}
            onSetResult={(result) => game.edit({ type: "SetResult", result })}
            source={picture.file?.path ?? picture.database ?? tab.fromDocument}
            target={picture.file?.path ?? boards.saveTarget()}
            onSave={(target, fields, choice) =>
              saveGame(
                tab.gameData !== "openToSave"
                  ? "Save"
                  : choice === "database"
                    ? "ConfirmDatabase"
                    : "ConfirmSave",
                target,
                fields,
                choice === "pgn",
              )
            }
            onClose={() => setGameData("closed")}
          >
            {saveMessage}
          </GameDataForm>
        )}
      </main>
    </PublishAnalysis>
  );
}
