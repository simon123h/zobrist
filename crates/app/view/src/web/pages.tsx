import { Monitor, ShieldCheck, User as UserIcon } from "lucide-react";
import {
  type ComponentProps,
  Fragment,
  type ReactNode,
  use,
  useRef,
  useState,
} from "react";
import { pieceSets } from "../board/BoardSettings";
import { type Component, Site } from "../component";
import { Entry } from "../controls/Cards";
import cards from "../controls/Cards.module.css";
import { answersOnTheirWay, errorText } from "../ipc";
import { AccountDetails } from "./Accounts";
import { Administration } from "./Administration";
import type { Client, User } from "./api";
import { keeperOfBoards, openBoards } from "./boards";
import { hasUnfinishedComment } from "./drafts";
import styles from "./pages.module.css";
import { SignOutQuestion } from "./SignOutQuestion";

const { content, title, card, name, description, refusal, action } = cards;
const { plan, licenses } = styles;

type Pages = NonNullable<ComponentProps<typeof Site>["value"]>;

function pageOf(name: string): Component["page"] & object {
  // The frame keeps a page that is out of sight. Opening it again asks the server again.
  function View({ active }: { active?: boolean }) {
    return active && use(Site)?.pages[name];
  }
  return { icon: name === "User" ? UserIcon : ShieldCheck, view: View };
}

/** The pages of the website that the frame lists beside its own. `sitePages` brings their content. */
export const user = { name: "User", page: pageOf("User") } as const;
export const administration = {
  name: "Administration",
  page: pageOf("Administration"),
} as const;

/** Puts the parts of the website that belong to an account into the frame. */
export function sitePages({
  api,
  account,
  signingOut,
  feedback,
  privacy,
}: {
  api: Client;
  account: User;
  signingOut: SigningOut;
  feedback: ReactNode;
  /** Nothing without a log of what players use. */
  privacy: ReactNode;
}): Pages {
  return {
    pages: {
      User: <UserPage api={api} user={account} signingOut={signingOut} />,
      // The class brings the controls of the website, which these two are made of.
      Feedback: <div className="page">{feedback}</div>,
      Administration: account.administrator ? (
        <div className="page">
          <Administration api={api} />
        </div>
      ) : null,
    },
    settings: {
      ...(privacy ? { Privacy: privacy } : {}),
      Licenses: <Licenses />,
    },
  };
}

/** The licenses of the pieces ask for the names of their authors. */
function Licenses() {
  return (
    <section className={licenses} aria-label="Licenses">
      <h2>Licenses</h2>
      <p>
        Authors and licenses of the pieces:
        {pieceSets.map(([set, name]) => (
          <Fragment key={set}>
            {" "}
            <a
              href={`/pieces/${set}/LICENSE.txt`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {name}
            </a>
          </Fragment>
        ))}
      </p>
    </section>
  );
}

/** What the page User shows about signing out. */
type SigningOut = { start: () => void; busy: boolean; notice: string };

/** The page User of the website, with the cards of the one in the desktop app. */
export function UserPage({
  api,
  user,
  signingOut: { start, busy, notice },
}: {
  api: Client;
  user: User;
  signingOut: SigningOut;
}) {
  return (
    <div className={content}>
      <section aria-labelledby="zobrist-account">
        <h2 className={title} id="zobrist-account">
          Zobrist account
        </h2>
        <div className={card}>
          <Entry
            icon={<UserIcon aria-hidden="true" />}
            end={
              <button
                type="button"
                className={action}
                disabled={busy}
                onClick={start}
              >
                Sign out
              </button>
            }
          >
            <p className={name}>
              Signed in as <bdi>{user.name}</bdi>
            </p>
            {user.email && user.email !== user.name && (
              <p className={description}>{user.email}</p>
            )}
            <div className={plan}>
              <AccountDetails api={api} />
            </div>
            {notice && (
              <p role="alert" className={refusal}>
                {notice}
              </p>
            )}
          </Entry>
        </div>
      </section>
      <section aria-labelledby="this-browser">
        <h2 className={title} id="this-browser">
          In this browser
        </h2>
        <div className={card}>
          <Entry icon={<Monitor aria-hidden="true" />}>
            <p className={name}>Open games and settings</p>
            <p className={description}>
              This browser keeps your open games until you sign out, and your
              settings after that too. Games that you save are in your account.
            </p>
          </Entry>
        </div>
      </section>
    </div>
  );
}

/** Why the player cannot sign out yet, or how many games of the account would lose changes. */
export async function signOutObstacle(
  account: string,
): Promise<string | number> {
  // The press on the button can have sent the text of a field.
  await answersOnTheirWay("boards");
  const { games, keeper } = await openBoards();
  if (keeper.saving())
    return "A game is still being saved. Try again in a moment.";
  if (hasUnfinishedComment(games.numbers()))
    return "You have not finished a comment. Go back to its game and save or cancel it before you sign out.";
  return keeper.unsavedBeforeSignOut(account);
}

/**
 * Signs the player out of the frame. The page around the frame calls this, because the page User
 * can go while a game is still being saved, and the games may only go together with the session.
 */
export function useSignOut({
  api,
  account,
  signOut,
  reopen,
}: {
  api: Client;
  account: string;
  /** Shows the sign-in page to a player who came with an access code. */
  signOut: () => void;
  /** Draws the open games again, after some of them were saved or opened here. */
  reopen: () => void;
}) {
  const [unsaved, setUnsaved] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  /** Whether the frame still shows the games as they were before the question. */
  const [outdated, setOutdated] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  async function leave() {
    // The games leave the browser first, because the form leaves this page.
    await keeperOfBoards()?.signOut();
    if (!api.nonce) return signOut();
    api.notifySignOut();
    form.current?.submit();
  }

  async function start() {
    setBusy(true);
    setNotice("");
    const { games } = await openBoards();
    const open = games.numbers().length;
    const found = await signOutObstacle(account);
    if (found === 0) return leave();
    if (typeof found === "string") setNotice(found);
    else {
      setUnsaved(found);
      // The games of closed tabs open here before the question.
      setOutdated(games.numbers().length !== open);
    }
    setBusy(false);
  }

  async function save() {
    setOutdated(true);
    const reason = await keeperOfBoards()?.saveAll().catch(errorText);
    // What changed since the question needs an answer of its own.
    const found = await signOutObstacle(account);
    if (typeof found === "string") return reason ?? found;
    if (found) setUnsaved(found);
    return reason ?? (found ? "A game has changed since." : undefined);
  }

  const signingOut: SigningOut = { start: () => void start(), busy, notice };
  return {
    signingOut,
    /** Stands beside the frame, so that nothing in the frame can hide or close it. */
    question: (
      <>
        <form
          ref={form}
          action="/auth/logout"
          method="post"
          autoComplete="off"
          hidden
        >
          {api.nonce && <input type="hidden" name="nonce" value={api.nonce} />}
        </form>
        {unsaved !== undefined && (
          <SignOutQuestion
            unsaved={unsaved}
            save={save}
            signOut={() => void leave()}
            stay={() => {
              setUnsaved(undefined);
              if (outdated) reopen();
            }}
          />
        )}
      </>
    ),
  };
}
