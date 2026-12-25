import "@fontsource-variable/inter";
import "./web.css";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BoardSettingsProvider } from "../board/BoardSettings";
import {
  ActivityQuestion,
  activityTextVersion as text,
} from "../controls/ActivityQuestion";
import { RecordActivity } from "../controls/activityEvents";
import { ActivitySettings } from "../frame/ActivitySettings";
import styles from "../frame/Frame.module.css";
import { hasChanges } from "./Analyses";
import { activityLog } from "./activityLog";
import { type Client, message, readSession, type User } from "./api";
import { leaveBoards, openBoards } from "./boards";
import { type Draft, FeedbackForm } from "./Feedback";
import {
  type LockedDraft,
  Login,
  loginMessage,
  NoAccess,
  openSession,
  type Session,
} from "./Login";
import { sitePages, useSignOut } from "./pages";
import { keepSentGame } from "./sentGame";
import { startWebTheme } from "./theme";

const { closeAnswers, closeQuestion } = styles;
const address = new URLSearchParams(location.search);
const codeRequested = address.has("access-code");
const AppFrame = lazy(() => import("./AppFrame"));
void openBoards().catch(() => {});
const initialError = loginMessage(address.get("login"));
keepSentGame();
if (initialError) history.replaceState(null, "", location.pathname);

function App() {
  const [session, setSession] = useState<
    | Session
    | {
        error: string;
        resume?: boolean;
        draft?: LockedDraft & { method: "google" | "code" };
      }
  >();
  const [google, setGoogle] = useState<boolean>();
  const api = session && "api" in session ? session.api : undefined;
  const draft = session && "draft" in session ? session.draft : undefined;
  const signOut = useCallback(() => setSession({ error: "" }), []);
  const expired = useCallback((api: Client, error: string) => {
    leaveBoards(api);
    setSession((current) => {
      if (!current || !("api" in current) || current.api !== api)
        return current;
      if (!current.editor || !hasChanges(current.editor)) return { error };
      return {
        error,
        draft: {
          owner: current.user.id,
          editor: current.editor,
          method: api.nonce ? "google" : "code",
        },
      };
    });
  }, []);
  const update = useCallback(
    (user: User) => {
      if (api && user.state !== "active") leaveBoards(api);
      setSession((current) =>
        current && "api" in current && current.api === api
          ? { ...current, user }
          : current,
      );
    },
    [api],
  );

  const locked =
    !!session &&
    "api" in session &&
    session.user.state !== "active" &&
    hasChanges(session.editor);
  useUnloadWarning(!!draft || locked);

  useEffect(() => {
    async function resume() {
      try {
        const { google, nonce, expiresAt } = await readSession();
        setGoogle(google);
        if (google) {
          const tabs = new BroadcastChannel("zobrist-session");
          tabs.postMessage("check");
          tabs.close();
        }
        if (!nonce || initialError) {
          setSession({ error: initialError, resume: !!nonce });
          return;
        }
        setSession(await openSession({ nonce, expiresAt }, expired));
      } catch (error) {
        setSession({ error: initialError || message(error) });
      }
    }
    void resume();
  }, [expired]);

  if (!session)
    return (
      <main className="login">
        <h1 className="brand">Zobrist</h1>
      </main>
    );
  if ("api" in session) {
    const { api, user } = session;
    if (user.state !== "active")
      return (
        <NoAccess
          user={user}
          nonce={api.nonce}
          dirty={locked}
          check={async () => update(await api.me())}
          signOut={signOut}
        />
      );
    return <Workspace {...session} update={update} signOut={signOut} />;
  }
  return (
    <Login
      google={google}
      code={codeRequested}
      resume={session.resume ?? false}
      error={session.error}
      recovery={draft?.method}
      signIn={async (credentials) => {
        const next = await openSession(credentials, expired, draft);
        if (!next) return false;
        setSession(next);
        return true;
      }}
    />
  );
}

function warn(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

function useUnloadWarning(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [enabled]);
}

function showModal(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

/** A dialog that is open in the hidden page blocks everything but a dialog above it. */
function OfflineNotice({ retry }: { retry: () => void }) {
  return (
    <dialog
      className={closeQuestion}
      ref={showModal}
      aria-labelledby="offline-message"
      onClose={retry}
    >
      <h2 id="offline-message">Could not verify your session.</h2>
      <form method="dialog" className={closeAnswers}>
        <button type="submit" className="actionButton mainButton">
          Try again
        </button>
      </form>
    </dialog>
  );
}

function Workspace({
  api,
  user,
  update,
  signOut,
}: Session & {
  update: (user: User) => void;
  signOut: () => void;
}) {
  const [generation, setGeneration] = useState(0);
  const [status, setStatus] = useState<"ready" | "checking" | "offline">(
    "ready",
  );
  const [retry, setRetry] = useState(0);
  const [feedback, setFeedback] = useState<Draft>({ text: "" });
  const [activity] = useState(() => activityLog(api, user.id));
  const answer = useSyncExternalStore(activity.subscribe, activity.current);
  const unsaved = useSyncExternalStore(activity.subscribe, activity.unsaved);
  const [declined, setDeclined] = useState(false);
  useEffect(() => {
    void activity.read();
    // Before the listener that ends a session with an access code, which drops all entries.
    window.addEventListener("pagehide", activity.leave);
    return () => {
      window.removeEventListener("pagehide", activity.leave);
      activity.close();
    };
  }, [activity]);
  useEffect(() => api.watchErrors(window), [api]);
  useEffect(
    () =>
      api.watchAccess(async () => {
        const verified = await api.me().catch(() => undefined);
        if (verified && verified.state !== "active") update(verified);
      }),
    [api, update],
  );
  // The open games outlast the session, so its end needs no warning.
  useEffect(() => api.watchSession(() => {}), [api]);
  useEffect(() => {
    if (!api.nonce) {
      const leave = () => {
        leaveBoards(api);
        flushSync(signOut);
      };
      window.addEventListener("pagehide", leave);
      return () => window.removeEventListener("pagehide", leave);
    }
    let check: AbortController | undefined;
    function hide() {
      check?.abort();
      // Hide private content before the browser freezes a back/forward snapshot.
      flushSync(() => setStatus("checking"));
    }
    async function validate() {
      if (document.hidden) return;
      check?.abort();
      check = new AbortController();
      const { signal } = check;
      try {
        const verified = await api.me(signal);
        if (signal.aborted) return;
        if (verified.state !== "active") return update(verified);
        setStatus("ready");
      } catch {
        if (!signal.aborted) setStatus("offline");
      }
    }
    function visibility() {
      if (document.hidden) hide();
      else void validate();
    }
    const tabs = new BroadcastChannel("zobrist-session");
    tabs.onmessage = validate;
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", validate);
    window.addEventListener("focus", validate);
    document.addEventListener("visibilitychange", visibility);
    if (retry) void validate();
    return () => {
      check?.abort();
      tabs.close();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", validate);
      window.removeEventListener("focus", validate);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [api, retry, signOut, update]);
  const { signingOut, question: signOutQuestion } = useSignOut({
    api,
    account: user.id,
    signOut,
    reopen: () => setGeneration(generation + 1),
  });

  const offline = status === "offline" && (
    <OfflineNotice key={retry} retry={() => setRetry(retry + 1)} />
  );
  const question = answer === null && !declined && (
    <ActivityQuestion
      share={() => activity.change({ log: "yes", topics: true, text })}
      decline={() => {
        setDeclined(true);
        void activity.change({ log: "no", text });
      }}
    />
  );
  const privacy = answer !== undefined && (
    <ActivitySettings
      answer={answer}
      unsaved={unsaved}
      change={activity.change}
      forget={activity.forget}
    />
  );
  return (
    <RecordActivity value={activity.record}>
      {question}
      {signOutQuestion}
      {offline}
      <div hidden={status !== "ready"}>
        <AppFrame
          key={generation}
          api={api}
          account={user.id}
          site={sitePages({
            api,
            account: user,
            signingOut,
            feedback: (
              <FeedbackForm api={api} draft={feedback} setDraft={setFeedback} />
            ),
            privacy,
          })}
        />
      </div>
    </RecordActivity>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing root in web.html");
startWebTheme();
createRoot(root).render(
  <Suspense>
    <BoardSettingsProvider>
      <App />
    </BoardSettingsProvider>
  </Suspense>,
);
