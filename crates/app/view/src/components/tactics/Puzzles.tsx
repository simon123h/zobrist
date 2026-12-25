import {
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ExerciseBoard, type PageApp } from "../../component";
import exercisePage from "../../controls/ExercisePage.module.css";
import { KnownForNow } from "../../controls/KnownForNow";
import type { ExerciseMove } from "../../generated/ExerciseMove";
import type { PackagePuzzle } from "../../generated/PackagePuzzle";
import type { Puzzle } from "../../generated/Puzzle";
import type { PuzzleAnswer } from "../../generated/PuzzleAnswer";
import type { PuzzleResult } from "../../generated/PuzzleResult";
import { ask, errorText } from "../../ipc";
import { type Look, openGame, Positions } from "./Positions";
import styles from "./TacticsPage.module.css";

const { exercise, board, panel, actions } = exercisePage;
const { game } = styles;

/** The move of the player stays on the board this long before the reply. */
const replyDelay = 700;

/** Where puzzles come from: a database of the player, or a package of ready-made ones. */
export type PuzzleSource = {
  look: (from: number, all: boolean) => Promise<Look<Puzzle | PackagePuzzle>>;
  answer: (question: {
    number: number;
    /** The right moves so far. */
    found: ExerciseMove[];
    /** The next move, or nothing from a player who gives up. */
    played: ExerciseMove | null;
    missed: boolean;
  }) => Promise<{ answer: PuzzleAnswer }>;
  /** Opens a puzzle on a board, or returns why it cannot. */
  open: (app: PageApp, number: number) => Promise<string | undefined>;
  waiting: (from: number) => string;
  /** Shown if there is no puzzle at all. */
  empty: ReactNode;
};

export function databasePuzzles(path: string): PuzzleSource {
  return {
    async look(from, all) {
      const { puzzles, next, seen, known, due } = await ask({
        type: "ListPuzzles",
        path,
        from,
        all,
      });
      return { found: puzzles, next, seen, known: { count: known, due } };
    },
    answer: (question) => ask({ type: "AnswerPuzzle", path, ...question }),
    open: (app, number) => openGame(app, { path, number, ply: 0 }),
    waiting: (from) =>
      `Looking for puzzles from game ${from.toLocaleString("en")} on…`,
    empty: (
      <p>
        This database has no puzzles. A puzzle is a game that starts from a set
        position and has the solution as its moves.
      </p>
    ),
  };
}

export function Puzzles({
  source,
  start,
  all,
  app,
  active,
}: {
  source: PuzzleSource;
  /** The number of the first puzzle to look at. */
  start?: number;
  /** Whether to show also the puzzles that the player knows for now. */
  all: boolean;
  app: PageApp;
  active: boolean;
}) {
  // The list keeps the results from before this visit.
  const [results, setResults] = useState<ReadonlyMap<number, PuzzleResult>>(
    new Map(),
  );
  const look = useCallback(
    (from: number) => source.look(from, all),
    [source, all],
  );
  return (
    <Positions
      active={active}
      {...(start !== undefined && { start })}
      look={look}
      waiting={source.waiting}
      none={({ count, due }) =>
        due === null ? (
          source.empty
        ) : (
          <KnownForNow
            count={count}
            kind="puzzle"
            due={due}
            {...(start !== undefined &&
              start > 1 && { from: "from this rating on" })}
          />
        )
      }
    >
      {({ shown, next, again, pager, leftOut }) => (
        <OnePuzzle
          key={shown.number}
          source={source}
          puzzle={shown}
          last={results.get(shown.number) ?? shown.last}
          app={app}
          next={next}
          again={again}
          onResult={(result) =>
            setResults((earlier) => new Map(earlier).set(shown.number, result))
          }
        >
          {pager}
          <LeftOut games={leftOut} />
        </OnePuzzle>
      )}
    </Positions>
  );
}

export function LeftOut({ games }: { games: number }) {
  if (games === 0) return null;
  return (
    <p className={game}>
      {games === 1
        ? "1 game is left out, because it has"
        : `${games.toLocaleString("en")} games are left out, because they have`}{" "}
      no set position or no solution.
    </p>
  );
}

function OnePuzzle({
  source,
  puzzle,
  last,
  app,
  next,
  again,
  onResult,
  children,
}: {
  source: PuzzleSource;
  puzzle: Puzzle | PackagePuzzle;
  /** What the try before this one came to. */
  last: PuzzleResult | null;
  app: PageApp;
  next: (() => void) | undefined;
  /** Looks for the puzzles that are left, after the last one. */
  again: (() => void) | undefined;
  onResult: (result: PuzzleResult) => void;
  children: React.ReactNode;
}) {
  const Board = use(ExerciseBoard);
  const { number } = puzzle;
  const [found, setFound] = useState<ExerciseMove[]>([]);
  /** The position in which the player looks for the next move. */
  const [question, setQuestion] = useState(puzzle.position);
  const [position, setPosition] = useState(puzzle.position);
  const [verdict, setVerdict] = useState<Verdict>();
  const [problem, report] = useState<string>();
  const [before] = useState(last);
  const [missed, miss] = useState(false);
  // The first try is saved, so a second answer waits until the first is judged.
  const judging = useRef(false);
  const [busy, setBusy] = useState(false);

  const answer = useCallback(
    async (played: ExerciseMove | null) => {
      if (judging.current) return;
      judging.current = true;
      setBusy(true);
      report(undefined);
      try {
        const { answer } = await source.answer({
          number,
          found,
          played,
          missed,
        });
        setVerdict({ answer, found: played !== null });
        const over = answer.type === "Solved";
        const wrong = answer.type === "Wrong" || played === null;
        if (!missed && (over || wrong)) onResult(wrong ? "Missed" : "Solved");
        if (wrong) miss(true);
        if (answer.type === "Wrong") setPosition({ ...question });
        else if (over) setPosition({ ...answer.position, legalMoves: [] });
        else {
          setPosition({ ...answer.after, legalMoves: [] });
          setQuestion(answer.position);
          if (played) setFound([...found, played]);
        }
      } catch (cause) {
        report(errorText(cause));
        setPosition({ ...question });
      } finally {
        judging.current = false;
        setBusy(false);
      }
    },
    [source, number, found, question, missed, onResult],
  );
  const onMove = useCallback(
    (move: ExerciseMove) => void answer(move),
    [answer],
  );
  // A later answer keeps the reply off the board.
  useEffect(() => {
    if (verdict?.answer.type !== "Reply") return;
    const { position } = verdict.answer;
    const reply = setTimeout(() => setPosition(position), replyDelay);
    return () => clearTimeout(reply);
  }, [verdict]);

  return (
    <div className={exercise}>
      <div className={board}>
        {Board && (
          <Board
            position={position}
            bottomSide={puzzle.position.turn}
            onMove={onMove}
          />
        )}
      </div>
      <section className={panel} aria-label="Puzzle">
        <PuzzleTask puzzle={puzzle} last={before} verdict={verdict} />
        {problem && <p role="alert">{problem}</p>}
        <div className={actions}>
          {verdict?.answer.type === "Solved" ? (
            <button
              type="button"
              className="actionButton"
              disabled={!next && !again}
              onClick={next ?? again}
            >
              {again ? "Start again" : "Next position"}
            </button>
          ) : (
            <button
              type="button"
              className="actionButton"
              disabled={busy}
              onClick={() => void answer(null)}
            >
              Show solution
            </button>
          )}
          <button
            type="button"
            className="actionButton"
            onClick={async () => {
              report(undefined);
              report(await source.open(app, number));
            }}
          >
            Open game
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}

type Verdict = {
  answer: PuzzleAnswer;
  /** Whether the answer is to a move, not to a player who gave up. */
  found: boolean;
};

function verdictText({ answer: { type, notation }, found }: Verdict) {
  if (type === "Wrong")
    return `${notation} is not in the solution. Try another move.`;
  if (type === "Reply") return `${notation} is right. Find the next move.`;
  return found
    ? `${notation} is right. You solved it.`
    : `${notation} was the move.`;
}

export function PuzzleTask({
  puzzle,
  last,
  verdict,
}: {
  puzzle: Puzzle | PackagePuzzle;
  last: PuzzleResult | null;
  verdict: Verdict | undefined;
}) {
  const { position } = puzzle;
  const number = puzzle.number.toLocaleString("en");
  const own = "name" in puzzle ? puzzle : undefined;
  const answer = verdict?.answer;
  return (
    <>
      <h2>{position.turn === "white" ? "White" : "Black"} to move</h2>
      <p>{own?.task || "Find the solution."}</p>
      <p className={game}>
        {"rating" in puzzle
          ? `Rating ${puzzle.rating} · Puzzle ${number}`
          : `${puzzle.name ? `${puzzle.name} · ` : ""}Game ${number}`}
      </p>
      {last && (
        <p className={game}>
          You {last === "Solved" ? "solved" : "missed"} this one last time.
        </p>
      )}
      <p
        role="status"
        data-verdict={answer && (answer.type === "Wrong" ? "wrong" : "right")}
      >
        {verdict && verdictText(verdict)}
      </p>
      {answer?.type === "Solved" && <p>{answer.solution}</p>}
    </>
  );
}
