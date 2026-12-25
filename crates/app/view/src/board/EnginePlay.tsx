import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import collection from "../controls/CollectionPage.module.css";
import type { EngineEntry } from "../generated/EngineEntry";
import type { EngineGameAction } from "../generated/EngineGameAction";
import type { GamePicture } from "../generated/GamePicture";
import type { Side } from "../generated/Side";
import { ask, errorText } from "../ipc";
import type { Boards } from "./BoardPage";
import styles from "./EnginePlay.module.css";
import { type Tab, tagValue } from "./tabs";

const { button, confirmation, confirmationActions, confirmButton } = collection;
const { refusal, title } = collection;
const { bar, choices } = styles;

type State =
  | { type: "playing" }
  | { type: "thinking"; revision: number }
  | { type: "problem"; message: string }
  | { type: "over"; reason: string; resigned?: true };

/** The engine that a board plays against. */
export type Opponent = {
  name: string;
  /** The side of the player. */
  side: Side;
  /** Moves on the board before the game began. */
  earlierMoves: number;
  state: State;
};

type Table = Pick<Boards, "change" | "now">;

/** Whether the board waits for the engine and takes no move. */
export function engineToMove({ opponent, picture }: Tab) {
  return (
    !!opponent &&
    opponent.state.type !== "over" &&
    picture.turn !== opponent.side
  );
}

/** Works on while the player looks at another tab, so it keeps nothing of the page. */
export async function letEngineMove(
  game: number,
  revision: number,
  { change, now }: Table,
) {
  // The player may have taken the move back and made another one in the meantime.
  const settle = (state: State) => {
    const current = now(game)?.opponent?.state;
    if (current?.type === "thinking" && current.revision === revision)
      change({ type: "setOpponent", game, state });
  };
  change({ type: "setOpponent", game, state: { type: "thinking", revision } });
  try {
    const { answer } = await ask({
      type: "EngineGame",
      game,
      action: { type: "Reply", revision },
    });
    if (answer.type !== "Unchanged")
      change({ type: "drawPicture", game, picture: answer.picture });
    settle(
      answer.type === "Over"
        ? { type: "over", reason: answer.reason }
        : { type: "playing" },
    );
  } catch (cause) {
    settle({ type: "problem", message: errorText(cause) });
  }
}

async function act(
  game: number,
  action: Exclude<EngineGameAction, { type: "Reply" }>,
  { change }: Table,
) {
  const { answer } = await ask({ type: "EngineGame", game, action });
  if (action.type === "End")
    change({ type: "setOpponent", game, state: undefined });
  if (answer.type === "Unchanged") return;
  change({ type: "drawPicture", game, picture: answer.picture });
  change({
    type: "setOpponent",
    game,
    state:
      answer.type === "Over"
        ? { type: "over", reason: answer.reason, resigned: true }
        : { type: "playing" },
  });
}

/** Opens the board of a new game, where the engine begins if it has the move. */
export async function play(
  { game, picture, fresh }: Tab,
  engine: string,
  rating: number | null,
  side: Side,
  table: Table,
) {
  const today = new Date();
  const { opened } = await ask({
    type: "PlayEngine",
    game,
    engine,
    rating,
    side,
    date: [today.getFullYear(), today.getMonth() + 1, today.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("."),
  });
  if (!opened) return;
  table.change({
    type: "openTab",
    game: opened.game,
    picture: opened.picture,
    ...(fresh ? { replace: game } : { origin: game }),
    opponent: {
      name: tagValue(opened.picture, side === "white" ? "Black" : "White"),
      side,
      earlierMoves: picture.place.length,
      state: { type: "playing" },
    },
  });
  if (fresh) await ask({ type: "CloseGame", game });
  // On the turn of the player this only tells whether the game is over already.
  void letEngineMove(opened.game, opened.picture.revision, table);
}

const engineName = ({ name, test }: EngineEntry) =>
  (test?.type === "Ready" && test.name) || name;

/** The questions before a game against an engine. */
export function PlayEngineDialog({
  tab,
  boards,
  onClose,
}: {
  tab: Tab;
  boards: Table;
  onClose: () => void;
}) {
  const label = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const [engines, setEngines] = useState<EngineEntry[]>();
  const [path, setPath] = useState("");
  const [strengths, setStrengths] = useState<{
    engine: string;
    ratings: number[];
  }>();
  const [rating, setRating] = useState<number | null>(null);
  const [side, setSide] = useState(tab.bottomSide);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState("");

  useLayoutEffect(() => {
    const element = modal.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    let current = true;
    ask({ type: "EngineInventory", action: { type: "List" } }).then(
      ({ entries }) => {
        if (!current) return;
        setEngines(entries);
        const usual = entries.find((entry) => entry.is_default) ?? entries[0];
        setPath(usual?.path ?? "");
      },
      (cause: unknown) => {
        if (current) setProblem(errorText(cause));
      },
    );
    return () => {
      current = false;
    };
  }, []);
  useEffect(() => {
    if (!path) return;
    let current = true;
    setProblem("");
    ask({ type: "EngineStrengths", engine: path }).then(
      ({ ratings }) => {
        if (!current) return;
        setStrengths({ engine: path, ratings });
        setRating((chosen) =>
          chosen !== null && ratings.includes(chosen) ? chosen : null,
        );
      },
      (cause: unknown) => {
        if (current) setProblem(errorText(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [path]);

  const ratings = strengths?.engine === path ? strengths.ratings : undefined;
  async function start() {
    setStarting(true);
    setProblem("");
    try {
      await play(tab, path, rating, side, boards);
      onClose();
    } catch (cause) {
      setProblem(errorText(cause));
      setStarting(false);
    }
  }

  return (
    <dialog
      className={confirmation}
      ref={modal}
      aria-labelledby={label}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!starting) onClose();
      }}
    >
      <h2 className={title} id={label}>
        Play against the engine
      </h2>
      {engines?.length === 0 ? (
        <p>Open Engines to add or install a local UCI engine.</p>
      ) : (
        <>
          <p>
            The game begins with the position on the board and gets a board of
            its own.
          </p>
          <fieldset className={choices} disabled={starting}>
            <label>
              Engine
              <select
                value={path}
                onChange={({ target }) => setPath(target.value)}
              >
                {engines?.map((entry) => (
                  <option key={entry.path} value={entry.path}>
                    {engineName(entry)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Strength
              <select
                value={rating ?? ""}
                disabled={!ratings?.length}
                onChange={({ target }) =>
                  setRating(target.value ? Number(target.value) : null)
                }
              >
                <option value="">Full strength</option>
                {ratings?.map((offered) => (
                  <option key={offered} value={offered}>
                    Elo {offered}
                  </option>
                ))}
              </select>
            </label>
            {ratings?.length === 0 && (
              <p>This engine only plays at its full strength.</p>
            )}
            <label>
              You play
              <select
                value={side}
                onChange={({ target }) =>
                  setSide(target.value === "black" ? "black" : "white")
                }
              >
                <option value="white">White</option>
                <option value="black">Black</option>
              </select>
            </label>
          </fieldset>
        </>
      )}
      {problem && (
        <p role="alert" className={refusal}>
          {problem}
        </p>
      )}
      <div className={confirmationActions}>
        <button
          type="button"
          className={button}
          disabled={starting}
          onClick={onClose}
        >
          Cancel
        </button>
        {engines?.length === 0 ? (
          <button
            type="button"
            className={`${button} ${confirmButton}`}
            onClick={() => {
              // Closing gives the focus back to the board, which would come to the front again.
              modal.current?.close();
              onClose();
              boards.change({ type: "showPage", page: "Engines" });
            }}
          >
            Open Engines
          </button>
        ) : (
          <button
            type="button"
            className={`${button} ${confirmButton}`}
            disabled={!ratings || starting}
            onClick={() => void start()}
          >
            Start game
          </button>
        )}
      </div>
    </dialog>
  );
}

function news({ name, side, state }: Opponent, { turn }: GamePicture) {
  if (state.type === "over") return state.reason;
  if (state.type === "problem") return state.message;
  if (turn === side) return "Your move.";
  return state.type === "thinking"
    ? `${name} is thinking…`
    : `${name} has the move.`;
}

/** What goes on in the game against an engine, and what the player can do beside a move. */
export function EnginePlayBar({
  tab: { game, picture },
  opponent,
  boards,
  analyse,
}: {
  tab: Tab;
  opponent: Opponent;
  boards: Table;
  /** Shows the analysis of the game, where the page has room for it. */
  analyse: (() => void) | undefined;
}) {
  const [problem, setProblem] = useState("");
  const { side, earlierMoves, state } = opponent;
  const over = state.type === "over";
  const ownMoves =
    picture.place.length - (picture.turn === side ? 2 : 1) >= earlierMoves;
  const run = (action: Parameters<typeof act>[1]) => () => {
    setProblem("");
    act(game, action, boards).catch((cause: unknown) =>
      setProblem(errorText(cause)),
    );
  };
  return (
    <section className={bar} aria-label="Game against the engine">
      <p role={state.type === "problem" ? "alert" : "status"}>
        {news(opponent, picture)}
      </p>
      {!over &&
        state.type !== "thinking" &&
        picture.turn !== side &&
        !picture.hasNextMove && (
          <button
            type="button"
            className="actionButton"
            onClick={() => void letEngineMove(game, picture.revision, boards)}
          >
            Let the engine move
          </button>
        )}
      {over && analyse && (
        <button type="button" className="actionButton" onClick={analyse}>
          Analyse this game
        </button>
      )}
      {!(over && state.resigned) && (
        <button
          type="button"
          className="actionButton"
          disabled={!ownMoves}
          onClick={run({ type: "TakeBack" })}
        >
          Take back
        </button>
      )}
      {!over && (
        <button
          type="button"
          className="actionButton"
          onClick={run({ type: "Resign" })}
        >
          Resign
        </button>
      )}
      <button
        type="button"
        className="actionButton"
        title={over ? undefined : "Keeps the game on the board"}
        onClick={run({ type: "End" })}
      >
        {over ? "Close" : "Stop playing"}
      </button>
      {problem && <p role="alert">{problem}</p>}
    </section>
  );
}
