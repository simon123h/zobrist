import styles from "./Phone.module.css";

const { rows: list, row, detail, turning } = styles;

export const pageSize = 100;

/** Games to tap, each with what tells it from the others. */
export function GameRows<
  Row extends {
    number: number;
    white: string;
    black: string;
    result: string;
    date: string;
    event: string;
  },
>({ rows, open }: { rows: readonly Row[]; open: (game: Row) => void }) {
  return (
    <ul className={list}>
      {rows.map((game) => (
        <li key={game.number}>
          <button type="button" className={row} onClick={() => open(game)}>
            <span>
              {game.white} – {game.black}
            </span>
            <span className={detail}>{game.result}</span>
            <span className={detail}>
              {[game.event, game.date]
                .filter((part) => /[^?.\s]/.test(part))
                .join(", ")}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Turns the pages of a list that has more than one. */
export function PageTurner({
  page,
  total,
  turn,
}: {
  page: number;
  total: number;
  turn: (page: number) => void;
}) {
  if (total <= pageSize) return null;
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);
  return (
    <footer className={turning}>
      <button
        type="button"
        className="actionButton"
        disabled={page === 1}
        onClick={() => turn(page - 1)}
      >
        Previous
      </button>
      <span>
        {first.toLocaleString("en")}–{last.toLocaleString("en")} of{" "}
        {total.toLocaleString("en")}
      </span>
      <button
        type="button"
        className="actionButton"
        disabled={last === total}
        onClick={() => turn(page + 1)}
      >
        Next
      </button>
    </footer>
  );
}
