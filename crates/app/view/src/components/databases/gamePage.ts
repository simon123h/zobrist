import { useEffect, useRef, useState } from "react";
import type { DatabaseGameQuery } from "../../generated/DatabaseGameQuery";
import type { DatabaseNameQuery } from "../../generated/DatabaseNameQuery";
import type { PreparationQuery } from "../../generated/PreparationQuery";
import type { Response } from "../../generated/Response";
import { ask, errorText } from "../../ipc";

export type GamePage = Extract<Response, { type: "ListDatabaseGames" }>;
type NamePage = Extract<Response, { type: "ListDatabaseNames" }>;
type Preparation = Extract<Response, { type: "PreparePlayer" }>;

type Answer<Query, Page> = {
  path: string;
  query: Query;
  refresh: number;
  page: Page | string;
};

/** The latest answer for a database: a page of a list or why there is none. */
function usePage<Query, Page>(
  path: string,
  query: Query | null,
  refresh: number,
  read: (path: string, query: Query) => Promise<Page>,
) {
  const [answer, setAnswer] = useState<Answer<Query, Page> | null>(null);
  const latest = useRef<Answer<Query, Page>>(undefined);
  const pending = useRef(Promise.resolve());

  useEffect(() => {
    const known = latest.current;
    // A list that comes back into view still has its answer.
    if (
      query === null ||
      (known?.path === path &&
        known.query === query &&
        known.refresh === refresh)
    )
      return;
    let current = true;
    function show(page: Page | string) {
      if (!current || query === null) return;
      latest.current = { path, query, refresh, page };
      setAnswer(latest.current);
    }
    // A slower collection scan may outlive several keystrokes. Only start the latest waiting scan.
    pending.current = pending.current.then(async () => {
      if (!current) return;
      try {
        show(await read(path, query));
      } catch (error) {
        show(errorText(error));
      }
    });
    return () => {
      current = false;
    };
  }, [path, query, refresh, read]);
  return answer;
}

const readGames = (path: string, query: DatabaseGameQuery): Promise<GamePage> =>
  ask({ type: "ListDatabaseGames", path, query });
const readNames = (path: string, query: DatabaseNameQuery): Promise<NamePage> =>
  ask({ type: "ListDatabaseNames", path, query });
const readPreparation = (
  path: string,
  query: PreparationQuery,
): Promise<Preparation> => ask({ type: "PreparePlayer", path, query });

/** The games of a query. Without one the last answer stays. */
export function useGamePage(
  path: string,
  query: DatabaseGameQuery | null,
  refresh: number,
) {
  return usePage(path, query, refresh, readGames);
}

/** The players or tournaments of a query. Without one the last answer stays. */
export function useNamePage(
  path: string,
  query: DatabaseNameQuery | null,
  refresh: number,
) {
  return usePage(path, query, refresh, readNames);
}

/** The openings of one player. Without a query the last answer stays. */
export function usePreparation(
  path: string,
  query: PreparationQuery | null,
  refresh: number,
) {
  return usePage(path, query, refresh, readPreparation);
}
