import { Check, RotateCcw, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Answered, isSaveKey } from "../component";
import type { BoardAppearance } from "../generated/BoardAppearance";
import type { BoardPalette } from "../generated/BoardPalette";
import type { PieceSet } from "../generated/PieceSet";
import { ask } from "../ipc";
import board from "./Board.module.css";
import styles from "./BoardSettings.module.css";
import { chooseOwnBoard, useOwnBoard } from "./ownBoard";

const { squares } = board;
const {
  dialog,
  settings: panel,
  heading,
  body,
  preview,
  choices,
  palettes: paletteRow,
  choice,
  sample,
  pieces: pieceRow,
  pair,
  sizeRow,
  checkbox,
  note,
  drawingGuide,
  refusal,
} = styles;

const palettes: readonly [BoardPalette, string][] = [
  ["azure", "Azure"],
  ["fjord", "Fjord"],
  ["brown", "Brown"],
  ["green", "Green"],
  ["ocean", "Ocean"],
  ["slate", "Slate"],
  ["walnut", "Walnut"],
  ["jade", "Jade"],
  ["lavender", "Lavender"],
  ["rose", "Rose"],
];
export const pieceSets: readonly [PieceSet, string][] = [
  ["cburnett", "Cburnett"],
  ["merida", "Merida"],
  ["mpchess", "MPChess"],
  ["chessnut", "Chessnut"],
  ["studio", "Studio"],
  ["firi", "Firi"],
];

const diagram = [
  ["bR", "", "bB", "bQ", "bK", "", "bN", "bR"],
  ["bP", "bP", "bP", "bP", "", "bP", "bP", "bP"],
  ["", "", "bN", "", "", "", "", ""],
  ["", "", "bB", "", "bP", "", "", ""],
  ["", "", "wB", "", "wP", "", "", ""],
  ["", "", "", "", "", "wN", "", ""],
  ["wP", "wP", "wP", "wP", "", "wP", "wP", "wP"],
  ["wR", "wN", "wB", "wQ", "wK", "", "", "wR"],
];

type Settings = { appearance: BoardAppearance | null; error: string | null };

const initial = ask({ type: "GetBoardAppearance" }).then<Settings, Settings>(
  ({ appearance }) => ({ appearance, error: null }),
  (error: unknown) => ({
    appearance: null,
    error: error instanceof Error ? error.message : String(error),
  }),
);

const BoardSettings = createContext<
  | (Settings & {
      selection: BoardAppearance | null;
      save: (choice: BoardAppearance, defer?: boolean) => void;
      flushSize: () => void;
    })
  | null
>(null);

/** Whether a board without a choice of its own shows the repertoire moves. */
export function useHighlightedRepertoire() {
  return use(BoardSettings)?.selection?.markRepertoire ?? false;
}

/** The moves of a held piece that show how good they are. */
export function useRatedMoves() {
  return use(BoardSettings)?.selection?.ratedMoves ?? "none";
}

export function BoardSettingsProvider({ children }: { children: ReactNode }) {
  const loaded = use(initial);
  const [settings, setSettings] = useState(loaded);
  const [selection, setSelection] = useState(loaded.appearance);
  const lastSave = useRef(initial);
  const pendingSize = useRef<number | null>(null);

  function flushSize() {
    if (pendingSize.current !== null && selection) save(selection);
  }

  function save(choice: BoardAppearance, defer = false) {
    if (pendingSize.current !== null) {
      window.clearTimeout(pendingSize.current);
      pendingSize.current = null;
    }
    setSelection(choice);
    // Preview a drag immediately. Keep the final write alive if the dialog closes.
    if (defer) {
      pendingSize.current = window.setTimeout(() => save(choice), 200);
      return;
    }
    // Each request writes a complete choice. Keep their order even when the player
    // changes the next control before the previous save has returned.
    const writing = lastSave.current.then(
      async (previous): Promise<Settings> => {
        try {
          const { appearance } = await ask({
            type: "SetBoardAppearance",
            appearance: choice,
          });
          return { appearance, error: null };
        } catch (error) {
          return {
            appearance: previous.appearance,
            error: `Could not save board settings. ${String(error)}`,
          };
        }
      },
    );
    lastSave.current = writing;
    void writing.then((saved) => {
      setSettings(saved);
      if (lastSave.current === writing && pendingSize.current === null)
        setSelection(saved.appearance);
    });
  }

  return (
    <BoardSettings value={{ ...settings, selection, save, flushSize }}>
      <div
        style={
          {
            "--piece-size": `${selection?.pieceSize ?? 100}%`,
          } as React.CSSProperties
        }
        data-piece-set={settings.appearance?.pieceSet ?? "cburnett"}
        data-board-palette={settings.appearance?.boardPalette ?? "azure"}
        data-show-coordinates={settings.appearance?.showCoordinates}
      >
        {children}
      </div>
    </BoardSettings>
  );
}

export function BoardAppearanceDialog({ onClose }: { onClose: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = modal.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      className={dialog}
      ref={modal}
      aria-label="Board appearance"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <BoardSettingsForm onClose={onClose} />
    </dialog>
  );
}

export function BoardSettingsForm({
  onClose,
  moveHints = true,
}: {
  onClose?: () => void;
  /** Whether the boards can colour moves of the repertoire and of the engine. */
  moveHints?: boolean;
}) {
  const settings = use(BoardSettings);
  const answered = use(Answered);
  const colours = useId();
  const coloursLegend = useId();
  const pieces = useId();
  const piecesLegend = useId();
  const sizeId = useId();
  const displayLegend = useId();
  const repertoireLegend = useId();
  const liveLegend = useId();
  const ownLegend = useId();
  const own = useOwnBoard();
  if (!settings) throw new Error("Board settings need a window.");
  const { selection: appearance, save, flushSize, error } = settings;

  return (
    <section className={panel} aria-label="Board appearance">
      <div className={heading}>
        <div>
          <h2>Board appearance</h2>
          <p>
            Changes are saved automatically for all boards. The app theme keeps
            its colours.
          </p>
        </div>
        {onClose && (
          <button type="button" aria-label="Close settings" onClick={onClose}>
            <X aria-hidden="true" />
          </button>
        )}
      </div>
      {appearance && (
        <div className={body} data-board-palette={appearance.boardPalette}>
          <div
            className={`${preview} ${squares}`}
            role="img"
            aria-label="Board preview"
          >
            {diagram.flatMap((row, index) =>
              row.map((piece, column) => {
                const file = "abcdefgh"[column];
                const rank = 8 - index;
                return (
                  <span
                    key={`${file}${rank}`}
                    data-rank={
                      appearance.showCoordinates && column === 7
                        ? rank
                        : undefined
                    }
                    data-file={
                      appearance.showCoordinates && rank === 1
                        ? file
                        : undefined
                    }
                  >
                    {piece && (
                      <img
                        alt=""
                        src={`/pieces/${appearance.pieceSet}/${piece}.svg`}
                      />
                    )}
                  </span>
                );
              }),
            )}
          </div>
          <div className={choices}>
            <fieldset aria-labelledby={coloursLegend}>
              <legend id={coloursLegend}>Board colours</legend>
              <div className={paletteRow}>
                {palettes.map(([boardPalette, name]) => (
                  <label key={boardPalette} className={choice}>
                    <input
                      type="radio"
                      name={colours}
                      value={boardPalette}
                      checked={appearance.boardPalette === boardPalette}
                      onChange={() => save({ ...appearance, boardPalette })}
                    />
                    <span
                      className={`${sample} ${squares}`}
                      data-board-palette={boardPalette}
                    />
                    {name}
                    <Check aria-hidden="true" />
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset aria-labelledby={piecesLegend}>
              <legend id={piecesLegend}>Piece set</legend>
              <div className={pieceRow}>
                {pieceSets.map(([pieceSet, name]) => (
                  <label
                    key={pieceSet}
                    className={choice}
                    title={pieceSet === "cburnett" ? "Lichess default" : name}
                  >
                    <input
                      type="radio"
                      name={pieces}
                      value={pieceSet}
                      checked={appearance.pieceSet === pieceSet}
                      onChange={() => save({ ...appearance, pieceSet })}
                    />
                    <span className={pair}>
                      <img alt="" src={`/pieces/${pieceSet}/wN.svg`} />
                      <img alt="" src={`/pieces/${pieceSet}/bQ.svg`} />
                    </span>
                    {name}
                    <Check aria-hidden="true" />
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset aria-labelledby={displayLegend}>
              <legend id={displayLegend}>Size and coordinates</legend>
              <div className={sizeRow}>
                <label htmlFor={sizeId}>Piece size</label>
                <input
                  id={sizeId}
                  type="range"
                  min={75}
                  max={105}
                  step={1}
                  value={appearance.pieceSize}
                  aria-valuetext={`${appearance.pieceSize}%`}
                  onChange={({ currentTarget }) =>
                    save(
                      { ...appearance, pieceSize: currentTarget.valueAsNumber },
                      true,
                    )
                  }
                  onPointerUp={flushSize}
                  onKeyUp={flushSize}
                  onBlur={flushSize}
                />
                <output htmlFor={sizeId}>{appearance.pieceSize}%</output>
                <button
                  type="button"
                  title="Reset piece size to 100%"
                  aria-label="Reset piece size"
                  disabled={appearance.pieceSize === 100}
                  onClick={() => save({ ...appearance, pieceSize: 100 })}
                >
                  <RotateCcw aria-hidden="true" />
                </button>
              </div>
              <label className={checkbox}>
                <input
                  type="checkbox"
                  checked={appearance.showCoordinates}
                  onChange={({ currentTarget: { checked } }) =>
                    save({ ...appearance, showCoordinates: checked })
                  }
                />
                Show coordinates
              </label>
            </fieldset>
            {moveHints && answered("RepertoireMoves") && (
              <fieldset aria-labelledby={repertoireLegend}>
                <legend id={repertoireLegend}>Opening repertoire</legend>
                <label className={checkbox}>
                  <input
                    type="checkbox"
                    checked={appearance.markRepertoire}
                    onChange={({ currentTarget: { checked } }) =>
                      save({ ...appearance, markRepertoire: checked })
                    }
                  />
                  Highlight repertoire moves
                </label>
                <p className={note}>
                  Point at a piece to see its moves. Each board has a button to
                  show or hide them there.
                </p>
              </fieldset>
            )}
            {moveHints && answered("LiveAnalysis") && (
              <fieldset aria-labelledby={liveLegend}>
                <legend id={liveLegend}>Live analysis</legend>
                <label className={checkbox}>
                  <input
                    type="checkbox"
                    checked={appearance.ratedMoves !== "none"}
                    onChange={({ currentTarget: { checked } }) =>
                      save({
                        ...appearance,
                        ratedMoves: checked ? "outsideRepertoire" : "none",
                      })
                    }
                  />
                  Colour the squares of a held piece
                </label>
                <label className={checkbox}>
                  <input
                    type="checkbox"
                    disabled={appearance.ratedMoves === "none"}
                    checked={appearance.ratedMoves === "all"}
                    onChange={({ currentTarget: { checked } }) =>
                      save({
                        ...appearance,
                        ratedMoves: checked ? "all" : "outsideRepertoire",
                      })
                    }
                  />
                  Rate repertoire moves too
                </label>
                <p className={note}>
                  Your default engine rates each move, from dark green for the
                  best to red for a blunder. Moves of your repertoire have a
                  violet frame.
                </p>
              </fieldset>
            )}
            <fieldset aria-labelledby={ownLegend}>
              <legend id={ownLegend}>Zobrist's own board</legend>
              <label className={checkbox}>
                <input
                  type="checkbox"
                  checked={own}
                  onChange={({ currentTarget: { checked } }) =>
                    chooseOwnBoard(checked)
                  }
                />
                Try the new board
              </label>
              <p className={note}>
                So far it draws the previews of games and lines. The board you
                play on follows. You can switch back at any time.
              </p>
            </fieldset>
            <details className={drawingGuide}>
              <summary>Arrows and circles</summary>
              <p>
                Drag with the right mouse button to draw an arrow. Hold a key to
                change its colour.
              </p>
              <ul>
                <li>
                  <span>Green</span> No key
                </li>
                <li>
                  <span>Red</span> Shift
                </li>
                <li>
                  <span>Blue</span> Alt
                </li>
                <li>
                  <span>Yellow</span> Shift + Alt
                </li>
              </ul>
              <p>
                Shift + left-click draws a green circle. For other colours, use
                the keys above and right-click. Repeat to remove a drawing.
              </p>
            </details>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className={refusal}>
          {error}
        </p>
      )}
    </section>
  );
}
