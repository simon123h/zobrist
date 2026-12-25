import { useState } from "react";
import {
  clock,
  enteredSize,
  isNamed,
  Limit,
  Person,
  SHOWN,
  shownOf,
} from "./Accounts";
import type { Account, AccountDecision, Register } from "./api";

const states = { waiting: "Waiting", active: "Approved", blocked: "Blocked" };
const methods = { google: "Google", email: "Email" };

export type SignUpFilter = { state: Account["state"] | "all"; term: string };

/** Everybody who signed up, the newest first. */
export function SignUps({
  register,
  busy,
  decide,
  initial = { state: "waiting", term: "" },
}: {
  register: Register;
  busy: boolean;
  decide: (account: Account, decision: AccountDecision) => void;
  initial?: SignUpFilter;
}) {
  const [{ state, term }, setFilter] = useState(initial);
  const signUps = register.accounts.filter(
    (account) => account.signedUp || account.state === "waiting",
  );
  const matches = signUps
    .filter(
      (account) =>
        (state === "all" || account.state === state) && isNamed(account, term),
    )
    .toSorted(
      (a, b) =>
        (b.signedUp?.time ?? 0) - (a.signedUp?.time ?? 0) ||
        a.id.localeCompare(b.id),
    );
  return (
    <>
      <search className="filters">
        <select
          aria-label="State"
          value={state}
          onChange={(event) =>
            setFilter({
              state: event.target.value as SignUpFilter["state"],
              term,
            })
          }
        >
          {Object.entries(states).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
          <option value="all">All sign-ups</option>
        </select>
        <input
          type="search"
          aria-label="Search sign-ups"
          placeholder="Search sign-ups"
          autoComplete="off"
          value={term}
          onChange={(event) => setFilter({ state, term: event.target.value })}
        />
      </search>
      <p className="notice" role="status">
        {signUps.length === 0
          ? "Nobody has signed up yet."
          : shownOf(matches.length, signUps.length)}
      </p>
      <ul className="accounts">
        {matches.slice(0, SHOWN).map((account) => (
          <SignUp
            // A new answer of the server replaces what was typed.
            key={`${account.id} ${account.state}`}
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

function SignUp({
  account,
  plan,
  busy,
  decide,
}: {
  account: Account;
  plan: number;
  busy: boolean;
  decide: (decision: AccountDecision) => void;
}) {
  const { signedUp, state } = account;
  return (
    <li>
      <Person account={account} />
      <span className="state" data-state={state}>
        {states[state]}
      </span>
      <span className="contact">
        {signedUp ? (
          <>
            <time dateTime={new Date(signedUp.time * 1000).toISOString()}>
              {clock.format(signedUp.time * 1000)}
            </time>
            , {methods[signedUp.method]}
          </>
        ) : (
          "Date unknown"
        )}
      </span>
      {state !== "active" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            decide({
              state: "active",
              storageBytes: enteredSize(
                new FormData(event.currentTarget),
                "limit",
              ),
            });
          }}
        >
          <Limit
            // A declined account has no storage of its own yet.
            own={
              state === "blocked" && !account.byPlan && account.storageBytes
                ? account.storageBytes
                : undefined
            }
            plan={plan}
            busy={busy}
          />
          <button type="submit" className="primary decision" disabled={busy}>
            Approve
          </button>
          {state === "waiting" && (
            <button
              type="button"
              className="actionButton decision"
              disabled={busy}
              onClick={() => decide({ state: "blocked", storageBytes: 0 })}
            >
              Decline
            </button>
          )}
        </form>
      )}
    </li>
  );
}
