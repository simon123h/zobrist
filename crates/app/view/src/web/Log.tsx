import { useEffect, useState } from "react";
import { searchText } from "../controls/searchText";
import { clock, size, tiers } from "./Accounts";
import { type Client, type LogEntry, type LogPage, message } from "./api";

const kinds = {
  "Sign-ins": ["signedUp", "signedIn"],
  Accounts: [
    "invited",
    "uninvited",
    "activated",
    "blocked",
    "storageChanged",
    "tierChanged",
    "limitsChanged",
  ],
  "Looks into accounts": ["looked"],
  Email: ["emailsOn", "emailsOff"],
  Engine: ["engineTimeChanged", "engineLimitChanged"],
} satisfies Record<string, LogEntry["kind"][]>;

function hours(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (seconds > 0 && minutes === 0) return "less than a minute";
  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

const reasons = {
  support: "to help",
  error: "because of an error",
  abuse: "to check for abuse",
};

function described(entry: LogEntry, name: (id: string) => string) {
  switch (entry.kind) {
    case "signedUp":
      return "signed up";
    case "signedIn":
      return "signed in";
    case "invited":
      return `created an account for ${entry.email} with ${size(entry.storageBytes)}`;
    case "uninvited":
      return `removed the account for ${entry.email} before its first sign-in`;
    case "activated":
      return `gave ${name(entry.account)} access with ${size(entry.storageBytes)}`;
    case "blocked":
      return `blocked ${name(entry.account)}`;
    case "storageChanged":
      return `changed the storage of ${name(entry.account)} to ${entry.byPlan ? "the limit of the plan, " : ""}${size(entry.storageBytes)}`;
    case "tierChanged":
      return `changed the plan of ${name(entry.account)} to ${tiers[entry.tier]}`;
    case "limitsChanged":
      return `changed the storage to ${size(entry.freeBytes)} for ${tiers.free}, ${size(entry.plusBytes)} for ${tiers.plus} and ${size(entry.totalBytes)} for all accounts`;
    case "emailsOn":
      return `turned on emails to ${entry.to}`;
    case "emailsOff":
      return "turned off emails";
    case "engineTimeChanged":
      return entry.to === 0
        ? `took the engine away from ${name(entry.account)}, with ${hours(entry.from)} left`
        : `changed the engine time of ${name(entry.account)} from ${hours(entry.from)} to ${hours(entry.to)}`;
    case "engineLimitChanged":
      return `changed the engine time of all accounts together to ${hours(entry.seconds)} a month`;
    case "looked":
      return `looked at what ${name(entry.account)} used, ${reasons[entry.reason]}`;
  }
}

export function Log({ api }: { api: Client }) {
  const [page, setPage] = useState<LogPage>();
  const [error, setError] = useState("");
  useEffect(() => {
    const request = new AbortController();
    api
      .log(request.signal)
      .then(setPage)
      .catch((error) => {
        if (!request.signal.aborted) setError(message(error));
      });
    return () => request.abort();
  }, [api]);
  return (
    <>
      {[error, page?.warning].filter(Boolean).map((text) => (
        <p className="notice" role="alert" key={text}>
          {text}
        </p>
      ))}
      {!page && !error && (
        <p className="notice" role="status">
          Loading the log…
        </p>
      )}
      {page && <LogList page={page} />}
    </>
  );
}

export type LogFilter = { kind: keyof typeof kinds | "All"; term: string };

export function LogList({
  page: { entries, people, more },
  initial = { kind: "All", term: "" },
}: {
  page: LogPage;
  initial?: LogFilter;
}) {
  const [{ kind, term }, setFilter] = useState(initial);
  const known = new Map(people.map((person) => [person.id, person]));
  const name = (id: string) => known.get(id)?.name ?? id;
  const contact = (id: string) => known.get(id)?.email ?? id;
  const wanted = searchText(term.trim());
  const lines = entries
    .map((entry) => ({ entry, text: described(entry, name) }))
    .filter(
      ({ entry, text }) =>
        (kind === "All" ||
          kinds[kind].some((included) => included === entry.kind)) &&
        [
          `${name(entry.by)} ${text}`,
          contact(entry.by),
          "account" in entry ? contact(entry.account) : "",
        ].some((shown) => searchText(shown).includes(wanted)),
    );
  return (
    <>
      <search className="filters">
        <select
          aria-label="Kind"
          value={kind}
          onChange={(event) =>
            setFilter({ kind: event.target.value as LogFilter["kind"], term })
          }
        >
          <option value="All">All entries</option>
          {Object.keys(kinds).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <input
          type="search"
          aria-label="Search the log"
          placeholder="Search the log"
          autoComplete="off"
          value={term}
          onChange={(event) => setFilter({ kind, term: event.target.value })}
        />
      </search>
      <p className="notice" role="status">
        {entries.length === 0
          ? "No entries yet."
          : `${lines.length} of ${more ? "the newest " : ""}${entries.length} shown`}
      </p>
      <ul className="inbox">
        {lines.map(({ entry, text }, position) => (
          // Two entries can be equal, and the list only ever changes as a whole.
          <li key={position}>
            <div className="sender">
              <strong>{name(entry.by)}</strong>
              <span className="deed">{text}</span>
              <span>{contact(entry.by)}</span>
              <time dateTime={new Date(entry.time * 1000).toISOString()}>
                {clock.format(entry.time * 1000)}
              </time>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
