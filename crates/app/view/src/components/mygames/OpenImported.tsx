import styles from "./MyGamesPage.module.css";

const { actions, action } = styles;

/** Leads from a finished import to the database that holds its games. */
export function OpenImported({
  path,
  open,
}: {
  path: string;
  open: (path: string) => void;
}) {
  return (
    <div className={actions}>
      <button type="button" className={action} onClick={() => open(path)}>
        Open database
      </button>
    </div>
  );
}
