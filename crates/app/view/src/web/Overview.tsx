import { useEffect, useState } from "react";
import { clock, size } from "./Accounts";
import { type Client, message, type Register } from "./api";

export type FeedbackPage = Awaited<ReturnType<Client["feedback"]>>;
type Part = "Sign-ups" | "Feedback" | "Accounts";

/** The first part of the administration. It says what needs a decision, and the other parts hold the lists. */
export function Overview({
  api,
  open,
}: {
  api: Client;
  open: (part: Part) => void;
}) {
  const [register, setRegister] = useState<Register>();
  const [feedback, setFeedback] = useState<FeedbackPage>();
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    const request = new AbortController();
    const failed = (error: unknown) => {
      if (!request.signal.aborted)
        setErrors((errors) => [...errors, message(error)]);
    };
    api.accounts(request.signal).then(setRegister).catch(failed);
    api.feedback(request.signal).then(setFeedback).catch(failed);
    return () => request.abort();
  }, [api]);
  return (
    <>
      {[...new Set(errors)].map((error) => (
        <p className="notice" role="alert" key={error}>
          {error}
        </p>
      ))}
      {!register && !feedback && errors.length === 0 && (
        <p className="notice" role="status">
          Loading the overview…
        </p>
      )}
      <OverviewCards register={register} feedback={feedback} open={open} />
    </>
  );
}

export function OverviewCards({
  register,
  feedback,
  open,
}: {
  register: Register | undefined;
  feedback: FeedbackPage | undefined;
  open: (part: Part) => void;
}) {
  return (
    <div className="overview">
      {register && (
        <SignUpCard register={register} open={() => open("Sign-ups")} />
      )}
      {feedback && (
        <FeedbackCard feedback={feedback} open={() => open("Feedback")} />
      )}
      {register && (
        <StorageCard register={register} open={() => open("Accounts")} />
      )}
    </div>
  );
}

const day = (time: number) => clock.format(time * 1000);

function SignUpCard({
  register,
  open,
}: {
  register: Register;
  open: () => void;
}) {
  const waiting = register.accounts.filter(({ state }) => state === "waiting");
  // An account from before the server noted sign-ups has no date, and it is older than the others.
  const first = Math.min(
    ...waiting.map(({ signedUp }) => signedUp?.time ?? Number.NaN),
  );
  return (
    <button
      type="button"
      className="card"
      onClick={open}
      data-waiting={waiting.length > 0}
    >
      <strong>Sign-ups</strong>
      <span>
        {waiting.length === 0
          ? "Nobody waits for your decision"
          : waiting.length === 1
            ? "1 person waits for your decision"
            : `${waiting.length} people wait for your decision`}
      </span>
      {Number.isFinite(first) && <span>{`The first since ${day(first)}`}</span>}
    </button>
  );
}

function FeedbackCard({
  feedback: { items, warning },
  open,
}: {
  feedback: FeedbackPage;
  open: () => void;
}) {
  const times = items.filter(({ done }) => !done).map(({ time }) => time);
  return (
    <button
      type="button"
      className="card"
      onClick={open}
      data-waiting={times.length > 0}
    >
      <strong>Feedback</strong>
      <span>
        {times.length === 0
          ? "No open messages"
          : times.length === 1
            ? "1 open message"
            : `${times.length} open messages`}
      </span>
      {times.length > 0 && (
        <span>{`The oldest from ${day(Math.min(...times))}`}</span>
      )}
      {warning && <span>{warning}</span>}
    </button>
  );
}

function StorageCard({
  register: { accounts, assignedBytes, totalBytes },
  open,
}: {
  register: Register;
  open: () => void;
}) {
  const decided = accounts.filter(({ state }) => state !== "waiting").length;
  const used = accounts.reduce((sum, { usedBytes }) => sum + usedBytes, 0);
  return (
    <button type="button" className="card" onClick={open}>
      <strong>Storage</strong>
      <span>{`${size(assignedBytes)} of ${size(totalBytes)} given to accounts`}</span>
      <span>{`${size(used)} used by ${decided} ${decided === 1 ? "account" : "accounts"}`}</span>
    </button>
  );
}
