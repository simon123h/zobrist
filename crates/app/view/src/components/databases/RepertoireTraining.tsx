import { ArrowLeft } from "lucide-react";
import { use, useCallback, useEffect, useRef, useState } from "react";
import { ExerciseBoard } from "../../component";
import exercisePage from "../../controls/ExercisePage.module.css";
import { IconButton } from "../../controls/IconButton";
import { KnownForNow } from "../../controls/KnownForNow";
import type { ExerciseMove } from "../../generated/ExerciseMove";
import type { ExercisePosition } from "../../generated/ExercisePosition";
import type { Side } from "../../generated/Side";
import type { Training } from "../../generated/Training";
import type { TrainingAnswer } from "../../generated/TrainingAnswer";
import type { TrainingStep } from "../../generated/TrainingStep";
import { ask, errorText } from "../../ipc";
import {
  chooseDaily,
  type Daily,
  dailyChoices,
  newPositions,
  readDaily,
  useDaily,
} from "./newPositions";

const { page, choices, exercise, board, panel, actions } = exercisePage;

/** The move of the player stays on the board this long before the reply. */
const replyDelay = 700;

export function RepertoireTraining({
  path,
  games,
  name,
  bothColors,
  close,
}: {
  path: string;
  /** The games to go through once, or none for the daily training of all. */
  games: number[];
  name: string;
  bothColors: boolean;
  close: () => void;
}) {
  const [side, play] = useState<Side | null>(null);
  const daily = useDaily();
  return (
    <div className={page}>
      <div className={choices}>
        <IconButton
          name="Back to the repertoires"
          icon={ArrowLeft}
          onClick={close}
        />
        <h2>{name}</h2>
        {bothColors && (
          <label>
            Play
            <select
              value={side ?? ""}
              onChange={({ target: { value } }) =>
                play(value === "white" || value === "black" ? value : null)
              }
            >
              <option value="">Both colours</option>
              <option value="white">White</option>
              <option value="black">Black</option>
            </select>
          </label>
        )}
        {games.length > 0 ? (
          <span>{games.length === 1 ? "1 line" : `${games.length} lines`}</span>
        ) : (
          <label>
            New positions
            <select
              value={daily}
              onChange={({ target: { value } }) =>
                chooseDaily(readDaily(value))
              }
            >
              {dailyChoices.map((choice) => (
                <option key={choice} value={choice}>
                  {choice === "All" ? "All at once" : `${choice} a day`}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <Questions
        key={`${side} ${daily}`}
        path={path}
        side={side}
        games={games}
        daily={daily}
      />
    </div>
  );
}

function Questions({
  path,
  side,
  games,
  daily,
}: {
  path: string;
  side: Side | null;
  games: number[];
  daily: Daily;
}) {
  const [training, setTraining] = useState<Training>();
  const [problem, report] = useState<string>();
  const [verdict, setVerdict] = useState<Verdict>();
  const [round, setRound] = useState(0);

  const start = useCallback(() => {
    let current = true;
    report(undefined);
    ask({
      type: "TrainRepertoire",
      path,
      side,
      new: newPositions(daily),
      games,
    }).then(
      ({ training }) => {
        if (current) setTraining(training);
      },
      (cause) => {
        if (current) report(errorText(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [path, side, games, daily]);
  useEffect(start, [start]);

  if (!training)
    return (
      problem && (
        <p role="alert">
          {problem}{" "}
          <button type="button" className="actionButton" onClick={start}>
            Try again
          </button>
        </p>
      )
    );
  if (training.next.type === "Done")
    return games.length > 0 && training.positions > 0 ? (
      <>
        <LinesDone positions={training.positions} />
        <button
          type="button"
          className="actionButton"
          onClick={() => {
            setVerdict(undefined);
            start();
          }}
        >
          Start again
        </button>
      </>
    ) : (
      <NothingLeft
        positions={training.positions}
        waiting={training.waiting}
        due={training.next.due}
      />
    );
  return (
    <Question
      key={round}
      path={path}
      side={side}
      games={games}
      daily={daily}
      training={training}
      question={training.next}
      earlier={verdict}
      onNext={(next, last) => {
        setTraining(next);
        setVerdict(last);
        setRound(round + 1);
      }}
    />
  );
}

/** The end of a run through chosen games. */
export function LinesDone({ positions }: { positions: number }) {
  return (
    <p role="status">
      {positions === 1
        ? "You went through the only position."
        : `You went through all ${positions.toLocaleString("en")} positions.`}
    </p>
  );
}

export function NothingLeft({
  positions,
  waiting,
  due,
}: {
  positions: number;
  /** The new positions left for later days. */
  waiting: number;
  due: number | null;
}) {
  if (waiting)
    return (
      <p role="status">
        You are done for today.{" "}
        {waiting === 1
          ? "1 new position waits"
          : `${waiting.toLocaleString("en")} new positions wait`}{" "}
        for the next days.
      </p>
    );
  if (due === null)
    return <p>This repertoire has no moves to train for this side.</p>;
  return <KnownForNow count={positions} kind="position" due={due} />;
}

type Question = Extract<TrainingStep, { type: "Question" }>;
export type Verdict = {
  answer: TrainingAnswer;
  /** Whether the answer is to a move, not to a player who gave up. */
  found: boolean;
};

function Question({
  path,
  side,
  games,
  daily,
  training,
  question,
  earlier,
  onNext,
}: {
  path: string;
  side: Side | null;
  games: number[];
  daily: Daily;
  training: Training;
  question: Question;
  /** The verdict on the move before the reply. */
  earlier: Verdict | undefined;
  onNext: (next: Training, last?: Verdict) => void;
}) {
  const Board = use(ExerciseBoard);
  const [position, setPosition] = useState<ExercisePosition>(question.position);
  const [verdict, setVerdict] = useState<Verdict>();
  const [missed, miss] = useState(false);
  const [problem, report] = useState<string>();
  // Each answer is saved, so a second one waits until the first is judged.
  const judging = useRef(false);
  const [busy, setBusy] = useState(false);
  const { key } = question;

  const answer = useCallback(
    async (played: ExerciseMove | null) => {
      if (judging.current) return;
      judging.current = true;
      setBusy(true);
      report(undefined);
      try {
        const { answer } = await ask({
          type: "AnswerTraining",
          training: { path, side, new: newPositions(daily), games },
          key,
          played,
          missed,
        });
        setVerdict({ answer, found: played !== null });
        if (answer.type === "Wrong" || played === null) miss(true);
        setPosition(
          answer.type === "Right"
            ? { ...answer.position, legalMoves: [] }
            : { ...question.position },
        );
      } catch (cause) {
        report(errorText(cause));
        setPosition({ ...question.position });
      } finally {
        judging.current = false;
        setBusy(false);
      }
    },
    [path, side, games, daily, key, missed, question],
  );
  const onMove = useCallback(
    (move: ExerciseMove) => void answer(move),
    [answer],
  );

  const next =
    verdict?.answer.type === "Right" ? verdict.answer.training : undefined;
  // After a miss the player reads the answer first and goes on with the button.
  const goesOn = missed ? undefined : next;
  useEffect(() => {
    if (!goesOn) return;
    const reply = setTimeout(() => onNext(goesOn, verdict), replyDelay);
    return () => clearTimeout(reply);
  }, [goesOn, verdict, onNext]);

  return (
    <div className={exercise}>
      <div className={board}>
        {Board && (
          <Board
            position={position}
            bottomSide={question.position.turn}
            onMove={onMove}
          />
        )}
      </div>
      <section className={panel} aria-label="Training">
        <Task
          question={question}
          left={next ? next.left : training.left}
          positions={training.positions}
          verdict={verdict ?? earlier}
        />
        {problem && <p role="alert">{problem}</p>}
        <div className={actions}>
          {next ? (
            missed && (
              <button
                type="button"
                className="actionButton"
                onClick={() => onNext(next)}
              >
                Continue
              </button>
            )
          ) : (
            <button
              type="button"
              className="actionButton"
              disabled={busy}
              onClick={() => void answer(null)}
            >
              Show move
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

function verdictText({ answer, found }: Verdict) {
  if (answer.type === "Wrong")
    return `${answer.notation} is not in your repertoire. Try another move.`;
  const { notation, others } = answer;
  const right = found
    ? `${notation} is right.`
    : `Your repertoire plays ${notation}.`;
  return others.length ? `${right} It also has ${others.join(", ")}.` : right;
}

export function Task({
  question: { line, position },
  left,
  positions,
  verdict,
}: {
  question: Question;
  left: number;
  positions: number;
  verdict: Verdict | undefined;
}) {
  return (
    <>
      <h2>{position.turn === "white" ? "White" : "Black"} to move</h2>
      <p>{line || "The start of your repertoire."}</p>
      <p>
        {left.toLocaleString("en")} of {positions.toLocaleString("en")}{" "}
        positions left
      </p>
      <p
        role="status"
        data-verdict={
          verdict && (verdict.answer.type === "Right" ? "right" : "wrong")
        }
      >
        {verdict && verdictText(verdict)}
      </p>
    </>
  );
}
