import { useEffect, useRef, useState } from "react";
import type { Editor } from "./Analyses";
import {
  type BrowserSession,
  type Client,
  client,
  message,
  readSession,
  type User,
} from "./api";
import { forgetGames, unsavedGames } from "./boards";

export type Session = { api: Client; user: User; editor?: Editor | undefined };
export type LockedDraft = { owner: string; editor: Editor };

export async function openSession(
  credentials: string | BrowserSession,
  expired: (api: Client, error: string) => void,
  draft?: LockedDraft,
): Promise<Session | undefined> {
  const api = client(credentials, (error) => expired(api, error));
  // Keep the same sign-out channel open from verification through the workspace.
  const stop = api.watchSignOut();
  try {
    let editor = draft?.editor;
    if (editor?.saving) {
      const { saving, ...unsaved } = editor;
      const current = await saving.catch(() => undefined);
      editor = current
        ? { current, title: current.title, pgn: current.pgn }
        : unsaved;
    }
    const user = await api.me();
    if (draft && (!user.id || user.id !== draft.owner)) {
      stop();
      return;
    }
    return { api, user, editor };
  } catch (error) {
    stop();
    throw error;
  }
}

export function loginMessage(result: string | null) {
  if (result === null) return "";
  if (result === "cancelled") return "Sign-in was cancelled.";
  if (result === "denied") return "Sign-in was denied.";
  return "Sign-in failed. Try again.";
}

/** Replaces the workspace while an account has no access. */
export function NoAccess({
  user,
  nonce,
  dirty,
  check,
  signOut,
}: {
  user: User;
  nonce: string | null;
  dirty: boolean;
  check: () => Promise<void>;
  signOut: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  return (
    <main className="login">
      <div>
        <h1 className="brand">Zobrist</h1>
        <p>
          {user.state === "waiting"
            ? "Your account is waiting for approval."
            : "Your account is blocked."}
        </p>
        <p>Signed in as {user.email ?? user.name}</p>
        {notice && <p role="alert">{notice}</p>}
        <button
          type="button"
          className="primary"
          disabled={pending}
          onClick={async () => {
            setNotice("");
            setPending(true);
            try {
              await check();
            } catch (error) {
              setNotice(message(error));
            } finally {
              setPending(false);
            }
          }}
        >
          Check again
        </button>
        <form
          action="/auth/logout"
          method="post"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const kept = await unsavedGames(user.id).catch(() => 0);
            // With a session on the server the browser itself asks about the edits of this page.
            const asks = kept > 0 || (dirty && !nonce);
            if (
              asks &&
              !window.confirm("Discard unsaved changes and sign out?")
            )
              return;
            await forgetGames().catch(() => {});
            // This submit asks no further questions here.
            if (nonce) form.submit();
            else signOut();
          }}
        >
          {nonce && <input type="hidden" name="nonce" value={nonce} />}
          <button type="submit" className="code">
            Sign out
          </button>
        </form>
      </div>
    </main>
  );
}

type Props = {
  /** Unknown until the server has answered. */
  google: boolean | undefined;
  /** The address asked for the access code field. */
  code?: boolean;
  resume?: boolean;
  error: string;
  recovery?: "google" | "code" | undefined;
  signIn: (credentials: string | BrowserSession) => Promise<boolean>;
};

export function Login({
  google,
  code: codeRequested = false,
  resume,
  recovery,
  error,
  signIn,
}: Props) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState(error);
  const [codeShown, setCodeShown] = useState(
    codeRequested || recovery === "code",
  );
  const codeField = useRef<HTMLInputElement>(null);
  const recoverGoogle = recovery === "google";
  const newTab = recoverGoogle
    ? { target: "_blank", rel: "noopener" }
    : undefined;

  // The field loses focus while a submitted code is checked, so a retry needs it back too.
  useEffect(() => {
    if (codeShown && !pending) codeField.current?.focus();
  }, [codeShown, pending]);

  async function submit(code?: string) {
    setNotice("");
    setPending(true);
    try {
      const credentials = code ?? (await readSession());
      if (typeof credentials !== "string" && !credentials.nonce) {
        setNotice("Sign in first, then return to this tab.");
      } else if (!(await signIn(credentials))) {
        setNotice(
          recoverGoogle
            ? "Sign out of the other account in the new tab, then sign in with the original account."
            : "Sign in with the same account to continue.",
        );
      }
    } catch (error) {
      setNotice(message(error));
    } finally {
      setPending(false);
    }
  }

  if (resume)
    return (
      <main className="login">
        <div>
          <h1 className="brand">Zobrist</h1>
          <p>This browser is already signed in.</p>
          <form action="/" method="get">
            <button type="submit" className="primary">
              Continue existing session
            </button>
          </form>
        </div>
      </main>
    );
  return (
    <main className="login">
      <div>
        <h1 className="brand">Zobrist</h1>
        {recovery && (
          <p>
            Keep this tab open to recover your edits.{" "}
            {recoverGoogle
              ? "Sign in with the same account in the new tab, then return here."
              : "Enter the access code for the same account."}
          </p>
        )}
        {google && recovery !== "code" && (
          <>
            <form {...newTab} action="/auth/google" method="post">
              <button type="submit" className="google" disabled={pending}>
                Sign in with Google
              </button>
            </form>
            <form {...newTab} action="/auth/email" method="post">
              <button type="submit" className="email" disabled={pending}>
                Continue with email
              </button>
            </form>
          </>
        )}
        {notice && <p role="alert">{notice}</p>}
        {recoverGoogle ? (
          <button
            type="button"
            className="primary"
            disabled={pending}
            onClick={() => void submit()}
          >
            Continue in this tab
          </button>
        ) : codeShown ? (
          <form
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              const code = String(
                new FormData(event.currentTarget).get("code"),
              ).trim();
              if (!code) {
                setNotice("Enter your access code.");
                return;
              }
              void submit(code);
            }}
          >
            <label>
              Personal access code
              <input
                ref={codeField}
                name="code"
                type="password"
                autoComplete="off"
                required
                disabled={pending}
              />
            </label>
            <button className="primary" type="submit" disabled={pending}>
              {pending ? "Signing in…" : "Sign in"}
            </button>
          </form>
        ) : (
          google === false && (
            <button
              type="button"
              className="code"
              onClick={() => setCodeShown(true)}
            >
              Use an access code
            </button>
          )
        )}
      </div>
    </main>
  );
}
