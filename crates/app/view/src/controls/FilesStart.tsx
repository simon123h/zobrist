import type { LucideIcon } from "lucide-react";
import { type ReactNode, use } from "react";
import { PreviewBoard } from "../component";
import type { MoveSquares } from "../generated/MoveSquares";
import type { Side } from "../generated/Side";
import styles from "./FilesStart.module.css";

const { heading, card, game, board, facts, today, line } = styles;

/** The game at the top of Files, with the one thing to do with it. */
export function StartGame({
  name,
  active,
  position,
  title,
  details,
  action,
  run,
}: {
  name: string;
  /** A page out of sight keeps no board. */
  active: boolean;
  position: { fen: string; bottomSide: Side; lastMove: MoveSquares | null };
  title: string;
  details: readonly string[];
  action: string;
  run: () => void;
}) {
  const Board = use(PreviewBoard);
  return (
    <section aria-label={name}>
      <h2 className={heading}>{name}</h2>
      <div className={`${card} ${game}`}>
        <div className={board}>
          {Board && active && <Board {...position} />}
        </div>
        <div className={facts}>
          <strong title={title}>{title}</strong>
          {details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          <button
            type="button"
            className="actionButton mainButton"
            onClick={run}
          >
            {action}
          </button>
        </div>
      </div>
    </section>
  );
}

export function Today({ children }: { children: ReactNode }) {
  return (
    <section aria-label="For you today">
      <h2 className={heading}>For you today</h2>
      <div className={`${card} ${today}`}>
        {children}
        <p>
          Nothing is waiting. Repertoire moves to train, mistakes from your own
          games and live tournaments will show up here.
        </p>
      </div>
    </section>
  );
}

export function TodayLine({
  icon: Icon,
  tone,
  title,
  detail,
  action,
  run,
}: {
  icon: LucideIcon;
  tone: "violet" | "green" | "red";
  title: string;
  detail: string;
  action: string;
  run: () => void;
}) {
  return (
    <div className={line}>
      <span data-tone={tone}>
        <Icon aria-hidden="true" />
      </span>
      <div>
        <strong>{title}</strong>
        <small title={detail}>{detail}</small>
      </div>
      <button type="button" className="actionButton" onClick={run}>
        {action}
      </button>
    </div>
  );
}
