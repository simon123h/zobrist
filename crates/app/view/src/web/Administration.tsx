import { useEffect, useState } from "react";
import { searchText } from "../controls/searchText";
import { Accounts, clock } from "./Accounts";
import { type Client, type Destination, type Feedback, message } from "./api";
import { Log } from "./Log";
import { Overview } from "./Overview";

const parts = [
  "Overview",
  "Sign-ups",
  "Accounts",
  "Feedback",
  "Log",
  "Email",
] as const;

/** Everything that only administrators see. The server refuses these requests to anyone else. */
export function Administration({ api }: { api: Client }) {
  const [part, setPart] = useState<(typeof parts)[number]>("Overview");
  return (
    <>
      <nav className="parts" aria-label="Administration">
        {parts.map((name) => (
          <button
            key={name}
            type="button"
            className="actionButton"
            aria-current={part === name ? "page" : undefined}
            onClick={() => setPart(name)}
          >
            {name}
          </button>
        ))}
      </nav>
      {part === "Overview" && <Overview api={api} open={setPart} />}
      {(part === "Sign-ups" || part === "Accounts") && (
        <Accounts key={part} api={api} signUps={part === "Sign-ups"} />
      )}
      {part === "Feedback" && <Inbox api={api} />}
      {part === "Log" && <Log api={api} />}
      {part === "Email" && <Emails api={api} />}
    </>
  );
}

function Inbox({ api }: { api: Client }) {
  const [items, setItems] = useState<Feedback[]>();
  const [warning, setWarning] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    api
      .feedback(request.signal)
      .then(({ items, warning }) => {
        setItems(items);
        setWarning(warning ?? "");
      })
      .catch((error) => {
        if (!request.signal.aborted) setError(message(error));
      });
    return () => request.abort();
  }, [api]);

  async function mark(item: Feedback, done: boolean) {
    setBusy(true);
    setError("");
    try {
      const marked = await api.markFeedback(item, done);
      setItems((items) =>
        items?.map((item) => (item.id === marked.id ? marked : item)),
      );
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {[error, warning].filter(Boolean).map((text) => (
        <p className="notice" role="alert" key={text}>
          {text}
        </p>
      ))}
      {!items && !error && (
        <p className="notice" role="status">
          Loading feedback…
        </p>
      )}
      {items && <FeedbackList items={items} busy={busy} mark={mark} />}
    </>
  );
}

export type Filter = {
  state: "open" | "done" | "all";
  app: Feedback["app"] | "all";
  term: string;
};

export function filtered(items: Feedback[], { state, app, term }: Filter) {
  const wanted = searchText(term.trim());
  return items.filter(
    (item) =>
      (state === "all" || item.done === (state === "done")) &&
      (app === "all" || item.app === app) &&
      [item.text, item.account.name, item.account.email ?? item.account.id]
        .map(searchText)
        .some((text) => text.includes(wanted)),
  );
}

const apps = { web: "Web", desktop: "Desktop" };

export function FeedbackList({
  items,
  busy,
  mark,
}: {
  items: Feedback[];
  busy: boolean;
  mark: (item: Feedback, done: boolean) => void;
}) {
  const [filter, setFilter] = useState<Filter>({
    state: "open",
    app: "all",
    term: "",
  });
  const shown = filtered(items, filter);
  return (
    <>
      <search className="filters">
        <select
          aria-label="State"
          value={filter.state}
          onChange={(event) =>
            setFilter({
              ...filter,
              state: event.target.value as Filter["state"],
            })
          }
        >
          <option value="open">Open</option>
          <option value="done">Done</option>
          <option value="all">Open and done</option>
        </select>
        <select
          aria-label="App"
          value={filter.app}
          onChange={(event) =>
            setFilter({ ...filter, app: event.target.value as Filter["app"] })
          }
        >
          <option value="all">All apps</option>
          <option value="web">{apps.web}</option>
          <option value="desktop">{apps.desktop}</option>
        </select>
        <input
          type="search"
          aria-label="Search feedback"
          placeholder="Search feedback"
          autoComplete="off"
          value={filter.term}
          onChange={(event) =>
            setFilter({ ...filter, term: event.target.value })
          }
        />
      </search>
      <p className="notice" role="status">
        {items.length === 0
          ? "No feedback yet."
          : `${shown.length} of ${items.length} shown`}
      </p>
      <ul className="inbox">
        {shown.map((item) => (
          <li key={item.id}>
            <div className="sender">
              <strong>{item.account.name}</strong>
              <span>{item.account.email ?? item.account.id}</span>
              <span>
                {apps[item.app]}
                {item.version && ` ${item.version}`}
              </span>
              <time dateTime={new Date(item.time * 1000).toISOString()}>
                {clock.format(item.time * 1000)}
              </time>
              {item.notEmailed && <span className="missing">Not emailed</span>}
            </div>
            <p>{item.text}</p>
            <button
              type="button"
              className="actionButton"
              disabled={busy}
              onClick={() => mark(item, !item.done)}
            >
              {item.done ? "Reopen" : "Mark as done"}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function Emails({ api }: { api: Client }) {
  const [destination, setDestination] = useState<Destination>();
  const [changes, setChanges] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    api
      .destination(request.signal)
      .then(setDestination)
      .catch((error) => {
        if (!request.signal.aborted) setError(message(error));
      });
    return () => request.abort();
  }, [api]);

  async function change(answer: Promise<Destination>) {
    setBusy(true);
    setError("");
    try {
      setDestination(await answer);
      setChanges((changes) => changes + 1);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {destination === undefined && !error && (
        <p className="notice" role="status">
          Loading email settings…
        </p>
      )}
      {destination !== undefined && (
        <EmailSettings
          // Each change starts a new form, which no longer holds the key.
          key={changes}
          destination={destination}
          busy={busy}
          start={(to, key) => void change(api.sendEmails(to, key))}
          stop={() => void change(api.stopEmails())}
        />
      )}
    </>
  );
}

export function EmailSettings({
  destination,
  busy,
  start,
  stop,
}: {
  destination: Destination;
  busy: boolean;
  start: (to: string, key: string) => void;
  stop: () => void;
}) {
  return (
    <form
      className="feedback"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const entered = new FormData(form);
        start(
          String(entered.get("to")).trim(),
          String(entered.get("key")).trim(),
        );
      }}
    >
      <p role="status">
        {destination
          ? `Each new feedback is emailed to ${destination.to}.`
          : "Feedback is not emailed. You find it only on this page."}
      </p>
      <label>
        Email address
        <input
          name="to"
          type="email"
          required
          defaultValue={destination?.to}
          disabled={busy}
        />
      </label>
      <label>
        Key from Resend
        <input
          name="key"
          type="password"
          autoComplete="off"
          required
          disabled={busy}
        />
      </label>
      <p>
        Create the key in Resend with the permission "Sending access". Resend
        must have verified the domain of the address. Zobrist first sends a test
        email and keeps the key only if that works. It never shows the key
        again.
      </p>
      <div className="choices">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Working…" : destination ? "Change" : "Turn on"}
        </button>
        {destination && (
          <button
            type="button"
            className="actionButton"
            disabled={busy}
            onClick={stop}
          >
            Turn off
          </button>
        )}
      </div>
    </form>
  );
}
