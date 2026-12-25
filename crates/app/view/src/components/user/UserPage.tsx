import { ChessKnight, Globe, Mail, Monitor, User } from "lucide-react";
import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AccountRevision } from "../../component";
import { Entry } from "../../controls/Cards";
import cardStyles from "../../controls/Cards.module.css";
import type { LichessAction } from "../../generated/LichessAction";
import type { LichessRow } from "../../generated/LichessRow";
import type { ZobristAction } from "../../generated/ZobristAction";
import type { ZobristRow } from "../../generated/ZobristRow";
import {
  ask,
  errorText,
  lichessTransferPending,
  subscribeLichessTransfer,
} from "../../ipc";
import styles from "./UserPage.module.css";

const { content, title, card, name, description, refusal, action } = cardStyles;
const { methods, google: googleArtwork, badge } = styles;

// On returning to User, the first read must follow the player's last action.
const lichessAccount = {
  read: () => ask({ type: "LichessAccount", action: "State" }),
  change: (action: LichessAction) => ask({ type: "LichessAccount", action }),
  // Files waits for the end of this sign-in on its own.
  awaited: false,
  lastAction: Promise.resolve<unknown>(undefined),
  lastState: undefined as string | undefined,
};
const zobristAccount = {
  read: () => ask({ type: "ZobristAccount", action: "State" }),
  change: (action: ZobristAction) => ask({ type: "ZobristAccount", action }),
  awaited: true,
  lastAction: Promise.resolve<unknown>(undefined),
  lastState: undefined as string | undefined,
};

/** Whether the state ends by itself, without another click of the player. */
const passing = (state: string) =>
  state === "Waiting" || state === "Finishing" || state === "SigningOut";

function useAccount<Action, Row extends LichessRow | ZobristRow>(
  source: {
    read: () => Promise<{ row: Row }>;
    change: (action: Action) => Promise<{ row: Row }>;
    /** Whether another page needs to hear when the browser ends a sign-in. */
    awaited: boolean;
    lastAction: Promise<unknown>;
    /** The state that the rest of the app last heard of. */
    lastState: string | undefined;
  },
  active: boolean,
  notify: () => void,
) {
  const revision = useContext(AccountRevision);
  const [account, setAccount] = useState<Row>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);

  function hear(state: string) {
    const known = source.lastState;
    source.lastState = state;
    if (known && known !== state) notify();
  }

  useEffect(() => {
    if (!active) {
      setAccount(undefined);
      setError("");
      return;
    }
    if (busy) return;
    const current = ++generation.current;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        await source.lastAction.catch(() => {});
        if (generation.current !== current) return;
        const { row } = await source.read();
        if (generation.current !== current) return;
        setAccount(row);
        hear(row.state);
        if (passing(row.state)) {
          timer = setTimeout(read, 150);
        } else if (row.state === "SignedIn") {
          timer = setTimeout(read, row.checkAfter * 1000);
        }
      } catch (reason) {
        if (generation.current === current) {
          setAccount(undefined);
          setError(errorText(reason));
        }
      }
    }
    void read();
    return () => {
      ++generation.current;
      clearTimeout(timer);
    };
  }, [active, busy, source, revision]);

  /** Hears the end of an action also while User is not shown. */
  async function follow(action: Promise<unknown>) {
    while (
      source.lastAction === action &&
      source.lastState &&
      passing(source.lastState)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (source.lastAction !== action) return;
      hear((await source.read()).row.state);
    }
  }

  async function change(action: Action) {
    ++generation.current;
    setBusy(true);
    setError("");
    try {
      const result = source.change(action);
      source.lastAction = result;
      const { row } = await result;
      source.lastState = row.state;
      // A failed read shows on the next visit of User.
      if (source.awaited) follow(result).catch(() => {});
      setAccount(row);
    } catch (reason) {
      setAccount(undefined);
      setError(errorText(reason));
    } finally {
      setBusy(false);
      notify();
    }
  }

  return { account, busy, error, change };
}

/** The Apple logo, which lucide does not have. */
function AppleLogo() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
    </svg>
  );
}

function ZobristProfile({ active, onAccountChange }: AccountProps) {
  const { account, busy, error, change } = useAccount(
    zobristAccount,
    active,
    onAccountChange,
  );
  const google = useId();
  const others = useId();
  const signedOut = account
    ? account.state === "SignedOut" || account.state === "Disabled"
    : error !== "";
  const message = error || (account?.state === "SignedOut" && account.message);
  return (
    <section aria-labelledby="zobrist-account">
      <h2 className={title} id="zobrist-account">
        Zobrist account
      </h2>
      <div className={card}>
        <Entry
          icon={<User aria-hidden="true" />}
          end={
            signedOut ? (
              <fieldset
                className={methods}
                aria-label="Sign in or create an account"
              >
                {/* The artwork in the stylesheet shows these same words. */}
                <button
                  type="button"
                  className={googleArtwork}
                  disabled={busy || account?.state !== "SignedOut"}
                  aria-describedby={google}
                  onClick={() => void change("SignIn")}
                >
                  Sign in with Google
                </button>
                <button type="button" disabled aria-describedby={others}>
                  <AppleLogo />
                  Sign in with Apple
                </button>
                <button type="button" disabled aria-describedby={others}>
                  <Mail aria-hidden="true" />
                  Sign in with email
                </button>
              </fieldset>
            ) : account?.state === "Waiting" ||
              account?.state === "SigningOut" ? (
              <button
                type="button"
                className={action}
                disabled={busy}
                onClick={() => void change("Cancel")}
              >
                {account.state === "Waiting" ? "Cancel" : "Stop waiting"}
              </button>
            ) : (
              account?.state === "SignedIn" && (
                <button
                  type="button"
                  className={action}
                  disabled={busy}
                  onClick={() => void change("SignOut")}
                >
                  Sign out
                </button>
              )
            )
          }
        >
          <p className={name} role="status">
            {account?.state === "SignedIn" ? (
              <>
                Signed in as <bdi>{account.name}</bdi>
              </>
            ) : account?.state === "Waiting" ? (
              "Waiting for Google in your browser"
            ) : account?.state === "Finishing" ? (
              "Finishing sign-in…"
            ) : account?.state === "SigningOut" ? (
              "Signed out here. Waiting for WorkOS…"
            ) : (
              account && "Signed out"
            )}
          </p>
          <p className={description}>
            {signedOut && (
              <>
                <span id={google}>
                  {account?.state === "Disabled"
                    ? "Google is unavailable because sign-in is not set up in this copy of Zobrist."
                    : "Use Google to sign in or create an account."}
                </span>{" "}
                <span id={others}>Apple and email are unavailable.</span>{" "}
              </>
            )}
            Closed beta access is granted separately.
          </p>
          {message && (
            <p role="alert" className={refusal}>
              {message}
            </p>
          )}
        </Entry>
      </div>
    </section>
  );
}

type AccountProps = { active: boolean; onAccountChange: () => void };

export function UserPage({
  active,
  onAccountChange,
  onZobristChange,
}: AccountProps & { onZobristChange: () => void }) {
  const { account, busy, error, change } = useAccount(
    lichessAccount,
    active,
    onAccountChange,
  );
  const transferring = useSyncExternalStore(
    subscribeLichessTransfer,
    lichessTransferPending,
    lichessTransferPending,
  );
  const message = error || (account?.state === "Refused" && account.message);
  return (
    <div className={content}>
      <ZobristProfile active={active} onAccountChange={onZobristChange} />
      <section aria-labelledby="chess-accounts">
        <h2 className={title} id="chess-accounts">
          Connected accounts
        </h2>
        <div className={card}>
          <Entry
            icon={<ChessKnight aria-hidden="true" />}
            end={
              account?.state === "Connected" ? (
                <button
                  type="button"
                  className={action}
                  disabled={busy || transferring}
                  onClick={() => void change("Disconnect")}
                >
                  Disconnect
                </button>
              ) : account?.state === "Waiting" ? (
                <button
                  type="button"
                  className={action}
                  disabled={busy}
                  onClick={() => void change("Cancel")}
                >
                  Cancel
                </button>
              ) : (
                <button
                  type="button"
                  className={action}
                  disabled={busy || !account}
                  onClick={() => void change("Connect")}
                >
                  Connect
                </button>
              )
            }
          >
            <p>
              <span className={name}>Lichess</span>
            </p>
            {account?.state === "Connected" && (
              <p>Connected as {account.name}</p>
            )}
            {account?.state === "Waiting" && (
              <p>Waiting for Lichess in your browser</p>
            )}
            {account && (
              <p className={description}>
                {account.state === "Connected"
                  ? "Import your studies in Files. In My games, import your public games or download them as a PGN."
                  : "Connecting lets Zobrist read your public and private studies. Import them in Files and your public games in My games."}
              </p>
            )}
            {message && (
              <p role="alert" className={refusal}>
                {message}
              </p>
            )}
          </Entry>
          <Entry icon={<Globe aria-hidden="true" />}>
            <p>
              <span className={name}>Chess.com</span>{" "}
              <small className={badge}>Under construction</small>
            </p>
            <p className={description}>
              You cannot connect a Chess.com account yet. Import public games in
              My games. Zobrist is not affiliated with Chess.com.
            </p>
          </Entry>
        </div>
      </section>
      <section aria-labelledby="this-device">
        <h2 className={title} id="this-device">
          On this device
        </h2>
        <div className={card}>
          <Entry icon={<Monitor aria-hidden="true" />}>
            <p className={name}>Local profile</p>
            <p className={description}>
              Your databases and settings are stored on this device.
            </p>
          </Entry>
        </div>
      </section>
    </div>
  );
}
