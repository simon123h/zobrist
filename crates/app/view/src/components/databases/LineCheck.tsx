import { useEffect, useState } from "react";
import type { DatabaseLineAnswer } from "../../generated/DatabaseLineAnswer";
import type { DatabaseLineQuery } from "../../generated/DatabaseLineQuery";
import type { ReferenceMove } from "../../generated/ReferenceMove";
import styles from "./DatabasePane.module.css";
import type { positionSearch } from "./positionSearch";

const { lineCheck, refusal } = styles;

function finding({ notation, evidence }: ReferenceMove, first: boolean) {
  switch (evidence.type) {
    case "Played":
      return `${notation} played in ${evidence.games.toLocaleString("en")} ${evidence.games === 1 ? "game" : "games"}.`;
    case "Novelty":
      return `${notation} is ${first ? "the first supported novelty" : "a novelty"} here. ${evidence.alternatives.toLocaleString("en")} ${evidence.alternatives === 1 ? "game continued" : "games continued"} differently.`;
    case "NoContinuation":
      return `${notation} cannot be checked. No game continues from the position before it.`;
    case "MissingPosition":
      return `${notation} cannot be checked. No game reaches the position before it.`;
  }
}

export function LineCheck({
  query,
  source,
  hasMove,
  check,
}: {
  query: DatabaseLineQuery;
  source: string;
  hasMove: boolean;
  check: ReturnType<typeof positionSearch>["checkLine"];
}) {
  const [request, setRequest] = useState<DatabaseLineQuery>();
  const [answer, setAnswer] = useState<DatabaseLineAnswer>();
  useEffect(() => request && check(request, setAnswer), [check, request]);
  const pending = Boolean(request && !answer);
  return (
    <div className={lineCheck}>
      <button
        type="button"
        disabled={!hasMove || pending}
        title={`Check the line through this move against all main lines in ${source}`}
        onClick={() => {
          setAnswer(undefined);
          setRequest({ ...query });
        }}
      >
        Check line
      </button>
      <span
        role="status"
        aria-atomic="true"
        className={answer?.type === "Refused" ? refusal : undefined}
      >
        {answer?.type === "Checked" ? (
          <>
            <strong title={query.path}>{source}</strong> ·{" "}
            {answer.earlier && `${finding(answer.earlier, true)} `}
            {finding(
              answer.selected,
              answer.earlier?.evidence.type !== "Novelty",
            )}
          </>
        ) : answer?.type === "Refused" ? (
          answer.reason
        ) : pending ? (
          "Checking all main lines…"
        ) : hasMove ? (
          "Find the first novelty this reference supports."
        ) : (
          "Select a move to check for novelties."
        )}
      </span>
    </div>
  );
}
