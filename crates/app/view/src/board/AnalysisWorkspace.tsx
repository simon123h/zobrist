import {
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BoardIdentity,
  FaceIdentity,
  type GameEdit,
  isSaveKey,
} from "../component";
import { AnnotationPanel } from "../controls/AnnotationPanel";
import { RecordActivity } from "../controls/activityEvents";
import { variationTools } from "../controls/moveTools";
import { NotationFace } from "../controls/Notation";
import type { GamePicture } from "../generated/GamePicture";
import type { Side } from "../generated/Side";
import styles from "./AnalysisWorkspace.module.css";
import { Board } from "./Board";
import { takesKeys, useLeaveField } from "./fields";
import { GameBoard } from "./GameBoard";
import { placeAfterStep } from "./moveNavigation";
import { NotationTools } from "./NotationTools";
import type { Move, Shapes } from "./tabs";

const { workspace, tiles, tile, boardTile } = styles;

/** A move of the player. The revision is that of the picture that shows the answer to it. */
type QueuedMove = Move & { revision?: number };

function missingIn(picture: GamePicture, moves: readonly QueuedMove[]) {
  return moves.filter(
    ({ revision }) => revision === undefined || revision > picture.revision,
  );
}

/**
 * The board, the notation and the comment of one game outside the desktop frame. The host keeps
 * the picture and gives each game a workspace with a key of its own.
 */
export function AnalysisWorkspace({
  picture,
  edit,
  focused,
  onSave,
  panel,
  engine,
}: {
  picture: GamePicture;
  /** Keep the comment and the optional panel mounted when switching between them. */
  panel?: { shown: boolean; content: ReactNode } | undefined;
  /** Stands under the notation while the player wants an engine. */
  engine?: ReactNode;
  /** Resolves to the picture of the answer, or to null when the edit was refused. */
  edit: (intent: GameEdit) => Promise<GamePicture | null>;
  focused: boolean;
  /** Runs right after the comment field sent its text, so the host first waits for its edits. */
  onSave: () => void;
}) {
  const [identity] = useState(() => ({}));
  const [bottomSide, setBottomSide] = useState<Side>("white");
  const record = use(RecordActivity);
  const turnBoard = () => {
    record({ kind: "clicked", button: "flip-board" });
    setBottomSide((side) => (side === "white" ? "black" : "white"));
  };
  // A host may pass a new function with each render, and that must not reach into a drag.
  const latestEdit = useRef(edit);
  useLayoutEffect(() => {
    latestEdit.current = edit;
  }, [edit]);
  const send = useCallback(
    (intent: GameEdit) => latestEdit.current(intent),
    [],
  );
  // The player can step faster than the host answers. One step at a time goes to the host, and
  // after its answer only the last place that the player asked for in the meantime.
  const lastAsked = useRef(picture.place);
  const walk = useRef<Promise<GamePicture | null>>(undefined);
  const [asked, setAsked] = useState<number[]>();
  const goTo = useCallback(
    (place: number[]) => {
      const follow = async () => {
        let next: number[];
        let answer: GamePicture | null;
        do {
          next = lastAsked.current;
          answer = await send({ type: "GoTo", place: next });
        } while (answer && lastAsked.current !== next);
        return answer;
      };
      lastAsked.current = place;
      setAsked(place);
      walk.current ??= follow().finally(() => {
        walk.current = undefined;
        setAsked(undefined);
      });
      return walk.current;
    },
    [send],
  );
  const [restored, setRestored] = useState({ from: picture, picture });
  // The player can move faster than the host answers. The moves wait here in order, and each one
  // goes to the host from the picture of the one before it.
  const queue = useRef<readonly QueuedMove[]>([]);
  const sending = useRef(false);
  const [queued, setQueued] = useState(queue.current);
  const keep = useCallback((next: readonly QueuedMove[]) => {
    queue.current = next;
    setQueued(next);
  }, []);
  const ahead = useMemo(
    () => ({ moves: missingIn(picture, queued), drop: () => keep([]) }),
    [picture, queued, keep],
  );
  const { game, play, onMove, onShapes } = useMemo(() => {
    // The board shows a move or a drawing before the answer. After a refusal it gets a new
    // copy of the picture, because it draws only a picture that it does not have yet.
    const show = async (intent: GameEdit) => {
      let answer: GamePicture | null = null;
      try {
        answer = await send(intent);
      } finally {
        if (!answer) setRestored({ from: picture, picture: { ...picture } });
      }
      return answer;
    };
    const play = async ({ from, to, promotion }: Move) => {
      sending.current = true;
      let answer: GamePicture | null = null;
      try {
        answer = await show({
          type: "PlayMove",
          revision: picture.revision,
          from,
          to,
          promotion,
        });
      } finally {
        sending.current = false;
        const [move, ...later] = missingIn(picture, queue.current);
        keep(
          answer && move
            ? [{ ...move, revision: answer.revision }, ...later]
            : [],
        );
      }
    };
    return {
      game: {
        picture,
        edit: (intent: GameEdit) =>
          intent.type === "GoTo" ? goTo(intent.place) : send(intent),
      },
      play,
      onMove: async (move: Move) => {
        const before = missingIn(picture, queue.current);
        // The board asks for the piece of a promotion only when that move is the next one.
        const moves = move.promotion
          ? [move, ...before.slice(1)]
          : [...before, move];
        keep(moves);
        if (!sending.current && moves[0] === move) await play(move);
      },
      onShapes: (shapes: Shapes) => show({ type: "SetShapes", ...shapes }),
    };
  }, [picture, send, goTo, keep]);
  useEffect(() => {
    const [next] = missingIn(picture, queue.current);
    // The picture of an answer can arrive here later than the answer itself.
    if (sending.current || !next || next.revision !== undefined) return;
    const legal = picture.legalMoves.find(
      ({ from, to }) => from === next.from && to === next.to,
    );
    if (!legal) keep([]);
    else if (!legal.promotion || next.promotion) play(next);
  }, [picture, queued, play, keep]);
  const variations = variationTools(
    picture,
    (type) =>
      send({
        type: "EditMove",
        revision: picture.revision,
        editRevision: picture.editRevision,
        place: picture.place,
        action: { type },
      }),
    // An edit of a move needs a move, and the start position has none.
    picture.place.length === 0,
  );
  useLeaveField(focused);
  // A layout effect, so that a key right after a new picture is drawn starts from that picture.
  useLayoutEffect(() => {
    if (!focused) return;
    const act = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isSaveKey(event)) {
        event.preventDefault();
        onSave();
        return;
      }
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing ||
        takesKeys(event.target) ||
        document.querySelector('dialog[open], [role="menu"], :popover-open')
      )
        return;
      const place = placeAfterStep(event.key, picture, asked);
      if (!place) return;
      event.preventDefault();
      goTo(place);
    };
    document.addEventListener("keydown", act);
    return () => document.removeEventListener("keydown", act);
  }, [focused, picture, asked, goTo, onSave]);

  return (
    <BoardIdentity value={identity}>
      <FaceIdentity value={identity}>
        <div className={workspace}>
          <div
            className={tiles}
            data-panel={panel?.shown || undefined}
            data-engine={!!engine || undefined}
          >
            <section className={`${tile} ${boardTile}`} aria-label="Board">
              <GameBoard
                picture={picture}
                bottomSide={bottomSide}
                flip={{ name: "Turn the board", run: turnBoard }}
                focused={focused}
                asked={asked}
                goTo={goTo}
              >
                <Board
                  picture={
                    restored.from === picture ? restored.picture : picture
                  }
                  bottomSide={bottomSide}
                  focused={focused}
                  inert={false}
                  offersMenu
                  ahead={ahead}
                  onFlip={turnBoard}
                  onMove={onMove}
                  onShapes={onShapes}
                />
              </GameBoard>
            </section>
            <section className={tile} aria-label="Notation">
              <NotationTools groups={[variations]} />
              <NotationFace game={game} focused={focused} variationMenuOnly />
            </section>
            {engine && <div className={tile}>{engine}</div>}
            <section
              className={tile}
              aria-label="Comments"
              hidden={panel?.shown}
            >
              <AnnotationPanel
                picture={picture}
                onAnnotate={send}
                commentOnly
              />
            </section>
            {panel && (
              <div className={tile} hidden={!panel.shown}>
                {panel.content}
              </div>
            )}
          </div>
        </div>
      </FaceIdentity>
    </BoardIdentity>
  );
}
