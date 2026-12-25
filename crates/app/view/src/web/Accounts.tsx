import { useEffect, useState } from "react";
import { searchText } from "../controls/searchText";
import {
  type Account,
  type AccountDecision,
  type Client,
  type Invitation,
  message,
  type PlanLimits,
  type Register,
  type Tier,
} from "./api";
import { SignUps } from "./SignUps";

const KILOBYTE = 1024;
const MEGABYTE = KILOBYTE ** 2;
const GIGABYTE = KILOBYTE ** 3;
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

export const clock = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function size(bytes: number) {
  const units = ["KB", "MB", "GB"];
  let value = bytes / KILOBYTE;
  while (value >= KILOBYTE && units.length > 1) {
    value /= KILOBYTE;
    units.shift();
  }
  return `${number.format(value)} ${units[0]}`;
}

export const tiers: Record<Tier, string> = { free: "Free", plus: "Plus" };

/** Fetches again whenever the page opens, because each save changes the answer. */
export function AccountDetails({ api }: { api: Client }) {
  const [account, setAccount] = useState<Account>();
  const [error, setError] = useState("");
  useEffect(() => {
    const request = new AbortController();
    api
      .me(request.signal)
      .then(setAccount)
      .catch((error) => {
        if (!request.signal.aborted) setError(message(error));
      });
    return () => request.abort();
  }, [api]);
  if (error)
    return (
      <p className="notice" role="alert">
        {error}
      </p>
    );
  if (!account || account.state === "waiting") return null;
  return (
    <>
      <p>Plan: {tiers[account.tier]}</p>
      <StorageBar account={account} />
    </>
  );
}

export function StorageBar({ account }: { account: Decided }) {
  const text = `${size(account.usedBytes)} of ${size(account.storageBytes)} used`;
  return (
    <div className="storage">
      <progress
        aria-label="Storage"
        max={account.storageBytes || 1}
        value={account.usedBytes}
      >
        {text}
      </progress>
      <span>{text}</span>
    </div>
  );
}

/** The parts Sign-ups and Accounts, which show different accounts of the same register. */
export function Accounts({ api, signUps }: { api: Client; signUps: boolean }) {
  const [register, setRegister] = useState<Register>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    api
      .accounts(request.signal)
      .then(setRegister)
      .catch((error) => {
        if (!request.signal.aborted) setError(message(error));
      });
    return () => request.abort();
  }, [api]);

  async function change(answer: Promise<Register>) {
    setBusy(true);
    setError("");
    try {
      setRegister(await answer);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  function decide(
    account: Account,
    decision: AccountDecision | { tier: Tier },
  ) {
    if ("tier" in decision) {
      void change(api.setTier(account.id, decision.tier));
      return;
    }
    if (
      decision.state === "blocked" &&
      !window.confirm(
        account.state === "waiting"
          ? `Decline ${account.name}? They see that their account is blocked. You can still approve it later.`
          : `Block ${account.name}? They lose access at once. Nothing is deleted.`,
      )
    )
      return;
    void change(api.decide(account.id, decision));
  }

  return (
    <>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {!register && !error && (
        <p className="notice" role="status">
          Loading accounts…
        </p>
      )}
      {register && signUps && (
        <SignUps register={register} busy={busy} decide={decide} />
      )}
      {register && !signUps && (
        <>
          <NewAccounts
            // A new entry on the list empties the form.
            key={register.invited.length}
            register={register}
            site={window.location.origin}
            busy={busy}
            invite={(invited) => void change(api.invite(invited))}
            uninvite={(email) => void change(api.uninvite(email))}
          />
          <StorageByPlan
            // A new answer of the server replaces what was typed.
            key={`${register.freeBytes} ${register.plusBytes} ${register.totalBytes}`}
            limits={register}
            busy={busy}
            save={(limits) => void change(api.setLimits(limits))}
          />
          <AccountList register={register} busy={busy} decide={decide} />
        </>
      )}
    </>
  );
}

type Decided = Exclude<Account, { state: "waiting" }>;
export type AccountFilter = {
  state: Decided["state"] | "all";
  tier: Tier | "all";
  term: string;
};

/** The browser takes many seconds to show thousands of rows with their fields. */
export const SHOWN = 100;

export function AccountList({
  register,
  busy,
  decide,
  initial = { state: "all", tier: "all", term: "" },
}: {
  register: Register;
  busy: boolean;
  decide: (
    account: Account,
    decision: AccountDecision | { tier: Tier },
  ) => void;
  initial?: AccountFilter;
}) {
  const [filter, setFilter] = useState(initial);
  const accounts = register.accounts.filter(
    (account) => account.state !== "waiting",
  );
  const matches = accounts
    .filter(
      (account) =>
        (filter.state === "all" || account.state === filter.state) &&
        (filter.tier === "all" || account.tier === filter.tier) &&
        isNamed(account, filter.term),
    )
    .toSorted(
      (a, b) =>
        a.state.localeCompare(b.state) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
  return (
    <>
      <p className="notice">
        {size(register.assignedBytes)} of {size(register.totalBytes)} given to
        accounts
      </p>
      <search className="filters">
        <select
          aria-label="State"
          value={filter.state}
          onChange={(event) =>
            setFilter({
              ...filter,
              state: event.target.value as AccountFilter["state"],
            })
          }
        >
          <option value="all">All states</option>
          {Object.entries(states).map(([state, label]) => (
            <option key={state} value={state}>
              {label}
            </option>
          ))}
        </select>
        <select
          aria-label="Plan"
          value={filter.tier}
          onChange={(event) =>
            setFilter({
              ...filter,
              tier: event.target.value as AccountFilter["tier"],
            })
          }
        >
          <option value="all">All plans</option>
          {Object.entries(tiers).map(([tier, label]) => (
            <option key={tier} value={tier}>
              {label}
            </option>
          ))}
        </select>
        <input
          type="search"
          aria-label="Search accounts"
          placeholder="Search accounts"
          autoComplete="off"
          value={filter.term}
          onChange={(event) =>
            setFilter({ ...filter, term: event.target.value })
          }
        />
      </search>
      <p className="notice" role="status">
        {shownOf(matches.length, accounts.length)}
      </p>
      <ul className="accounts">
        {matches.slice(0, SHOWN).map((account) => (
          <AccountRow
            // A new answer of the server replaces what was typed.
            key={`${account.id} ${account.state} ${account.storageBytes} ${account.byPlan}`}
            account={account}
            plan={register[`${account.tier}Bytes`]}
            busy={busy}
            decide={(decision) => decide(account, decision)}
          />
        ))}
      </ul>
    </>
  );
}

const states = { active: "Active", blocked: "Blocked" };

function AccountRow({
  account,
  plan,
  busy,
  decide,
}: {
  account: Decided;
  plan: number;
  busy: boolean;
  decide: (decision: AccountDecision | { tier: Tier }) => void;
}) {
  const own = account.byPlan ? undefined : account.storageBytes;
  return (
    <li>
      <Person account={account} />
      <span className="state" data-state={account.state}>
        {account.administrator ? "Administrator" : states[account.state]}
        <select
          aria-label={`Plan of ${account.name}`}
          value={account.tier}
          disabled={busy}
          onChange={(event) => decide({ tier: event.target.value as Tier })}
        >
          {Object.entries(tiers).map(([tier, label]) => (
            <option key={tier} value={tier}>
              {label}
            </option>
          ))}
        </select>
      </span>
      <StorageBar account={account} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          decide({
            state: account.state,
            storageBytes: enteredSize(
              new FormData(event.currentTarget),
              "limit",
            ),
          });
        }}
      >
        <Limit own={own} plan={plan} busy={busy} />
        <button type="submit" className="actionButton decision" disabled={busy}>
          Save limit
        </button>
        {!account.administrator && (
          <button
            type="button"
            className="actionButton decision"
            disabled={busy}
            onClick={() =>
              decide({
                state: account.state === "blocked" ? "active" : "blocked",
                storageBytes: own,
              })
            }
          >
            {account.state === "blocked" ? "Unblock" : "Block"}
          </button>
        )}
      </form>
    </li>
  );
}

export const shownOf = (matches: number, all: number) =>
  matches > SHOWN
    ? `${SHOWN} of ${number.format(matches)} matches shown`
    : `${matches} of ${number.format(all)} shown`;

export function isNamed(account: Account, term: string) {
  const wanted = searchText(term.trim());
  return [account.name, account.email ?? account.id].some((shown) =>
    searchText(shown).includes(wanted),
  );
}

export function Person({ account }: { account: Account }) {
  return (
    <div className="person">
      <strong className="truncate">{account.name}</strong>
      <span className="contact truncate">{account.email ?? account.id}</span>
    </div>
  );
}

/** The limit of one account. An empty field means the limit of its plan. */
export function Limit({
  own,
  plan,
  busy,
}: {
  own: number | undefined;
  plan: number;
  busy: boolean;
}) {
  return (
    <label>
      Limit
      <input
        {...sizeField}
        name="limit"
        title={`${sizeField.title}. Leave it empty for the limit of the plan.`}
        placeholder={`${sizeEntry(plan)} by plan`}
        defaultValue={own === undefined ? "" : sizeEntry(own)}
        disabled={busy}
      />
    </label>
  );
}

const sizeField = {
  className: "limit",
  autoComplete: "off",
  pattern: "\\s*[0-9]+(\\.[0-9]+)?\\s*[MGmg][Bb]\\s*",
  title: "A size like 100 MB or 1.5 GB",
};

/** Enough digits to bring an entry back: storing whole bytes moved it by less than half of the last. */
const sizeEntry = (bytes: number) =>
  bytes < GIGABYTE
    ? `${Number((bytes / MEGABYTE).toFixed(6))} MB`
    : `${Number((bytes / GIGABYTE).toFixed(9))} GB`;

/** The bytes in a field that takes sizes, or nothing when it is empty. */
export function enteredSize(form: FormData, name: string) {
  const entry = String(form.get(name)).trim();
  if (!entry) return undefined;
  const unit = /gb$/i.test(entry) ? GIGABYTE : MEGABYTE;
  return Math.round(Number.parseFloat(entry) * unit);
}

/** Changes every account that has no limit of its own. */
export function StorageByPlan({
  limits,
  busy,
  save,
}: {
  limits: PlanLimits;
  busy: boolean;
  save: (limits: PlanLimits) => void;
}) {
  return (
    <form
      className="storageByPlan"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const entered = (name: keyof PlanLimits) =>
          enteredSize(form, name) ?? 0;
        save({
          freeBytes: entered("freeBytes"),
          plusBytes: entered("plusBytes"),
          totalBytes: entered("totalBytes"),
        });
      }}
    >
      <strong>Storage by plan</strong>
      {(
        [
          ["freeBytes", tiers.free],
          ["plusBytes", tiers.plus],
          ["totalBytes", "All accounts"],
        ] as const
      ).map(([name, label]) => (
        <label key={name}>
          {label}
          <input
            {...sizeField}
            name={name}
            required
            defaultValue={sizeEntry(limits[name])}
            disabled={busy}
          />
        </label>
      ))}
      <button type="submit" className="actionButton" disabled={busy}>
        Save
      </button>
    </form>
  );
}

/** Accounts that an administrator creates by address, before anybody has signed up with it. */
export function NewAccounts({
  register: { invited, freeBytes },
  site,
  busy,
  invite,
  uninvite,
}: {
  register: Register;
  site: string;
  busy: boolean;
  invite: (invitation: Invitation) => void;
  uninvite: (email: string) => void;
}) {
  return (
    <>
      <form
        className="newAccount"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          const entered = new FormData(event.currentTarget);
          invite({
            email: String(entered.get("email")).trim(),
            storageBytes: enteredSize(entered, "limit"),
          });
        }}
      >
        <label>
          New account for
          <input
            name="email"
            type="email"
            placeholder="Email address"
            required
            disabled={busy}
          />
        </label>
        <Limit own={undefined} plan={freeBytes} busy={busy} />
        <button type="submit" className="primary" disabled={busy}>
          Create account
        </button>
      </form>
      {invited.length > 0 && (
        <ul className="accounts" aria-label="Not signed up yet">
          {invited.map(({ email, storageBytes }) => (
            <li key={email}>
              <strong className="truncate">{email}</strong>
              <span className="state">Not signed up yet</span>
              <span className="contact">{size(storageBytes)}</span>
              <div className="choices">
                <a
                  className="actionButton decision"
                  href={mailTo(
                    email,
                    "Your Zobrist account",
                    welcome(site, email),
                  )}
                >
                  Write email
                </a>
                <button
                  type="button"
                  className="actionButton decision"
                  disabled={busy}
                  onClick={() => uninvite(email)}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** The "@" stays as it is, because not every mail program understands its encoded form. */
const mailTo = (email: string, subject: string, body: string) =>
  `mailto:${email.split("@").map(encodeURIComponent).join("@")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

const welcome = (site: string, email: string) => `Hello,

I created an account for you on Zobrist. Open ${site} and sign up with the address ${email}, by email or with Google. You choose your own password.
`;
