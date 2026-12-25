import { useEffect, useState } from "react";
import type { EarlierState } from "../generated/EarlierState";
import { ask, errorText } from "../ipc";
import { Page } from "./Databases";
import styles from "./Phone.module.css";

const { rows, row, detail, text, refusal } = styles;

const savedAt = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

/** The states that a file had before its last save. */
export function EarlierStates({
  path,
  back,
  restore,
}: {
  path: string;
  back: () => void;
  restore: (state: number) => void;
}) {
  const [listing, setListing] = useState<
    { states: readonly EarlierState[] } | { problem: string }
  >();
  useEffect(() => {
    let current = true;
    ask({ type: "ListPgnStates", path }).then(
      ({ states }) => {
        if (current) setListing({ states });
      },
      (error) => {
        if (current) setListing({ problem: errorText(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [path]);
  return (
    <Page title="Earlier states" back={back}>
      <StateRows listing={listing} restore={restore} />
    </Page>
  );
}

export function StateRows({
  listing,
  restore,
}: {
  /** Nothing until the answer comes. */
  listing:
    | { states: readonly EarlierState[] }
    | { problem: string }
    | undefined;
  restore: (state: number) => void;
}) {
  if (!listing)
    return (
      <p className={text} role="status">
        Loading earlier states…
      </p>
    );
  if ("problem" in listing)
    return (
      <p className={`${text} ${refusal}`} role="alert">
        {listing.problem}
      </p>
    );
  if (listing.states.length === 0)
    return (
      <p className={text} role="status">
        No earlier states. Each save keeps the state before it here.
      </p>
    );
  return (
    <ul className={rows}>
      {listing.states.map(({ number, details }) => (
        <li key={number}>
          <button type="button" className={row} onClick={() => restore(number)}>
            <span>State {number}</span>
            <span className={detail}>
              {details
                ? savedAt.format(details.seconds * 1000)
                : "Unreadable state"}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
