import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import exercisePage from "../controls/ExercisePage.module.css";
import { IconButton } from "../controls/IconButton";
import type { ExerciseMove } from "../generated/ExerciseMove";
import type { ExercisePosition } from "../generated/ExercisePosition";
import type { GuessAction } from "../generated/GuessAction";
import type { GuessAnswer } from "../generated/GuessAnswer";
import type { GuessStep } from "../generated/GuessStep";
import type { Side } from "../generated/Side";
import { ask, errorText } from "../ipc";
import { MoveBoard } from "./Board";
import styles from "./GuessMoves.module.css";

const { page, choices, exercise, board, panel, actions } = exercisePage;
const { mode, missed: missedMoves } = styles;

/** The move from the game stays on the board this long before the reply. */
const replyDelay = 700;

/** One move of the game that the player is through with. */
export type Guess = {
  /** The place of the move from the game. */
  place: number[];
  /** That move with its number. */
  notation: string;
  /** Right means at the first try and without help. Another move can be as good. */
  result: "game" | "other" | "missed";
};

/** What a board keeps of the training, so that it goes on after a look at another tab. */
export type GuessTraining = {
  /** Where the training began. */
  from: number[];
  side: Side | null;
  guesses: Guess[];
  /** The open question had a wrong guess or a hint, so it counts as missed. */
  helped?: boolean;
};

type Found = Extract<GuessAnswer, { type: "Found" }>;
type Refused = Extract<GuessAnswer, { type: "Refused" }>;
type Question = Extract<GuessStep, { type: "Question" }>;
export type Verdict = Found | Refused;

export function GuessMoves({
  game,
  bottomSide,
  turnBoard,
  training,
  change,
  close,
}: {
  game: number;
  bottomSide: Side;
  turnBoard: () => void;
  training: GuessTraining;
  change: (training: GuessTraining) => void;
  /** Shows the game again, at this place if there is one. */
  close: (place?: number[]) => void;
}) {
  const { from, side } = training;
  const answered = useRef<Promise<unknown>>(Promise.resolve());
  const send = useCallback(
    async (action: GuessAction) => {
      const answer = ask({ type: "GuessMove", game, action });
      answered.current = answer;
      return (await answer).answer;
    },
    [game],
  );
  useEffect(
    () => () => {
      // A guess on its way would start the engine again after the end.
      const end = () =>
        ask({ type: "GuessMove", game, action: { type: "End" } });
      answered.current.then(end, end).catch(() => {});
    },
    [game],
  );
  const [attempt, setAttempt] = useState(0);
  const start = (next: Partial<GuessTraining>) => {
    change({ from, side, ...next, guesses: [], helped: false });
    setAttempt(attempt + 1);
  };
  return (
    <div className={mode}>
      <div className={page}>
        <div className={choices}>
          <IconButton
            name="Back to the game"
            icon={ArrowLeft}
            onClick={() => close()}
          />
          <h2>Guess the moves</h2>
          <label>
            Play
            <select
              value={side ?? ""}
              onChange={({ target: { value } }) => {
                const next =
                  value === "white" || value === "black" ? value : null;
                if (next && next !== bottomSide) turnBoard();
                start({ side: next });
              }}
            >
              <option value="white">White</option>
              <option value="black">Black</option>
              <option value="">Both colours</option>
            </select>
          </label>
          {from.length > 0 && (
            <button
              type="button"
              className="actionButton"
              onClick={() => start({ from: [] })}
            >
              Start from the first move
            </button>
          )}
        </div>
        <Guesses
          key={attempt}
          send={send}
          training={training}
          bottomSide={bottomSide}
          change={change}
          again={() => start({})}
          close={close}
        />
      </div>
    </div>
  );
}

type Send = (action: GuessAction) => Promise<GuessAnswer>;

function Guesses({
  send,
  training,
  bottomSide,
  change,
  again,
  close,
}: {
  send: Send;
  training: GuessTraining;
  bottomSide: Side;
  change: (training: GuessTraining) => void;
  again: () => void;
  close: (place?: number[]) => void;
}) {
  const { side, guesses } = training;
  // After a look at another tab the training goes on behind the last guess.
  const [place] = useState(guesses.at(-1)?.place ?? training.from);
  const [round, setRound] = useState<{
    number: number;
    step: GuessStep;
    earlier?: Found;
  }>();
  const [problem, report] = useState<string>();

  useEffect(() => {
    let current = true;
    send({ type: "Start", place, side }).then(
      (answer) => {
        if (current && answer.type === "Started")
          setRound({ number: 0, step: answer.next });
      },
      (cause) => {
        if (current) report(errorText(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [send, place, side]);

  if (problem) return <p role="alert">{problem}</p>;
  if (!round) return null;
  const { step } = round;
  if (step.type === "Done")
    return (
      <div className={exercise}>
        {round.earlier && (
          <div className={board}>
            <MoveBoard
              position={{ ...round.earlier.position, legalMoves: [] }}
              bottomSide={bottomSide}
              onMove={() => {}}
            />
          </div>
        )}
        <Result guesses={guesses} again={again} open={close} />
      </div>
    );
  return (
    <GuessQuestion
      key={round.number}
      send={send}
      side={side}
      bottomSide={bottomSide}
      question={step}
      earlier={round.earlier}
      helped={training.helped ?? false}
      onHelp={() => change({ ...training, helped: true })}
      onGuess={(guess) =>
        change({ ...training, guesses: [...guesses, guess], helped: false })
      }
      onNext={(earlier) =>
        setRound({ number: round.number + 1, step: earlier.next, earlier })
      }
    />
  );
}

function GuessQuestion({
  send,
  side,
  bottomSide,
  question,
  earlier,
  helped,
  onHelp,
  onGuess,
  onNext,
}: {
  send: Send;
  side: Side | null;
  bottomSide: Side;
  question: Question;
  /** The verdict on the move before the reply. */
  earlier: Found | undefined;
  helped: boolean;
  onHelp: () => void;
  onGuess: (guess: Guess) => void;
  onNext: (found: Found) => void;
}) {
  const [position, setPosition] = useState<ExercisePosition>(question.position);
  const [verdict, setVerdict] = useState<Verdict>();
  const [hint, setHint] = useState<string>();
  const [problem, report] = useState<string>();
  // The board takes no second move until the first is judged.
  const judging = useRef(false);
  const [busy, setBusy] = useState(false);
  // An answer that comes after the player left must not write into the training of the board.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const act = async (action: GuessAction) => {
    if (judging.current) return;
    judging.current = true;
    setBusy(true);
    report(undefined);
    try {
      const answer = await send(action);
      if (!shown.current) return;
      if (answer.type === "Hint") {
        setHint(`The ${answer.piece} on ${answer.square} moves.`);
        onHelp();
      } else if (answer.type === "Refused") {
        setVerdict(answer);
        onHelp();
        setPosition({ ...question.position });
      } else if (answer.type === "Found") {
        setVerdict(answer);
        setHint(undefined);
        setPosition({ ...answer.position, legalMoves: [] });
        onGuess({
          place: [...question.place, 0],
          notation: answer.notation,
          result:
            helped || answer.verdict.type === "Shown"
              ? "missed"
              : answer.verdict.type === "Other"
                ? "other"
                : "game",
        });
      }
    } catch (cause) {
      if (!shown.current) return;
      report(errorText(cause));
      setPosition({ ...question.position });
    } finally {
      judging.current = false;
      setBusy(false);
    }
  };
  const at = { place: question.place, side };
  const latestAct = useRef(act);
  useEffect(() => {
    latestAct.current = act;
  });
  const { place } = question;
  const onMove = useCallback(
    (played: ExerciseMove) =>
      void latestAct.current({ type: "Play", at: { place, side }, played }),
    [place, side],
  );

  const found = verdict?.type === "Found" ? verdict : undefined;
  // Another move or the solution is there to be read, so the player goes on with the button.
  const goesOn = found?.verdict.type === "Same" ? found : undefined;
  const latestNext = useRef(onNext);
  useEffect(() => {
    latestNext.current = onNext;
  });
  useEffect(() => {
    if (!goesOn) return;
    const reply = setTimeout(() => latestNext.current(goesOn), replyDelay);
    return () => clearTimeout(reply);
  }, [goesOn]);

  return (
    <div className={exercise}>
      <div className={board}>
        <MoveBoard
          position={position}
          bottomSide={bottomSide}
          onMove={onMove}
        />
      </div>
      <section className={panel} aria-label="Training">
        <GuessTask
          question={question}
          verdict={verdict ?? earlier}
          hint={hint}
          busy={busy}
        />
        {problem && <p role="alert">{problem}</p>}
        <div className={actions}>
          {found ? (
            !goesOn && (
              <button
                type="button"
                className="actionButton"
                onClick={() => onNext(found)}
              >
                Continue
              </button>
            )
          ) : (
            <>
              <button
                type="button"
                className="actionButton"
                disabled={busy || hint !== undefined}
                onClick={() => void act({ type: "Hint", ...at })}
              >
                Hint
              </button>
              <button
                type="button"
                className="actionButton"
                disabled={busy}
                onClick={() => void act({ type: "Show", ...at })}
              >
                Show move
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}

const valued = (notation: string, evaluation: string | null) =>
  evaluation ? `${notation} (${evaluation})` : notation;

function verdictText(answer: Verdict) {
  const { notation } = answer;
  if (answer.type === "Refused") {
    const worse = answer.reason.type === "Worse";
    return `${notation} is ${worse ? "clearly worse than" : "not"} the move from the game. Try another move.`;
  }
  const { verdict } = answer;
  if (verdict.type === "Shown") return `The game went ${notation}.`;
  if (verdict.type === "Same") return `${notation} is the move from the game.`;
  const comparison = verdict.better ? "better than" : "as good as";
  return `${valued(verdict.notation, verdict.evaluation)} is ${comparison} the move from the game, ${valued(notation, verdict.game_evaluation)}.`;
}

/** The words of the game on its move, the reply to a worse one, or why nothing was compared. */
function explanation(answer: Verdict) {
  if (answer.type === "Found") return answer.comment;
  const { reason } = answer;
  return reason.type === "Worse"
    ? valued(reason.line, reason.evaluation)
    : reason.message;
}

export function GuessTask({
  question: { before, left, position },
  verdict,
  hint,
  busy,
}: {
  question: Question;
  verdict: Verdict | undefined;
  hint?: string | undefined;
  /** The guess is with the engine, or an answer is on its way. */
  busy: boolean;
}) {
  const more = !busy && verdict && explanation(verdict);
  // A move that the player asked for is neither.
  const kind =
    verdict?.type === "Refused"
      ? "wrong"
      : verdict?.verdict.type === "Shown"
        ? undefined
        : "right";
  return (
    <>
      <h2>{position.turn === "white" ? "White" : "Black"} to move</h2>
      {before && <p>{before} was played.</p>}
      <p>
        {left === 1
          ? "The last move"
          : `${left.toLocaleString("en")} moves left`}
      </p>
      <p role="status" data-verdict={!busy && verdict ? kind : undefined}>
        {busy ? "Checking the move…" : verdict && verdictText(verdict)}
      </p>
      {more && <p>{more}</p>}
      {hint && <p>{hint}</p>}
    </>
  );
}

export function Result({
  guesses,
  again,
  open,
}: {
  guesses: readonly Guess[];
  again: () => void;
  open: (place?: number[]) => void;
}) {
  if (!guesses.length)
    return <p>There is no move to guess for this side from here on.</p>;
  const count = (result: Guess["result"]) =>
    guesses.filter((guess) => guess.result === result).length;
  const others = count("other");
  const missed = guesses.filter(({ result }) => result === "missed");
  const right = guesses.length - missed.length;
  return (
    <section className={panel} aria-label="Result">
      <h2>
        {right.toLocaleString("en")} of {guesses.length.toLocaleString("en")}{" "}
        {guesses.length === 1 ? "move" : "moves"} right
      </h2>
      {others > 0 && (
        <p>
          {others === 1
            ? "One of them was not the move from the game, but as good or better."
            : `${others.toLocaleString("en")} of them were not the moves from the game, but as good or better.`}
        </p>
      )}
      {missed.length > 0 && (
        <>
          <p>Look at these moves again:</p>
          <ul className={missedMoves}>
            {missed.map(({ place, notation }) => (
              <li key={place.join()}>
                <button
                  type="button"
                  className="actionButton"
                  title="Show this move in the game"
                  onClick={() => open(place)}
                >
                  {notation}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className={actions}>
        <button type="button" className="actionButton" onClick={again}>
          Guess again
        </button>
        <button type="button" className="actionButton" onClick={() => open()}>
          Back to the game
        </button>
      </div>
    </section>
  );
}
