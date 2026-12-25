import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import type { Response } from "../../generated/Response";
import type { Side } from "../../generated/Side";
import { ask, errorText } from "../../ipc";

type Colors = Pick<
  Extract<Response, { type: "RepertoireColors" }>,
  "white" | "black"
>;

const choices = [
  { side: "white", name: "White" },
  { side: "black", name: "Black" },
  { side: null, name: "Both colours" },
] as const satisfies readonly { side: Side | null; name: string }[];

// Two lists can show the same games side by side, so they share the colors.
let kept: ReadonlyMap<string, Colors> = new Map();
const listeners = new Set<() => void>();

function keep(path: string, colors: Colors) {
  kept = new Map(kept).set(path, colors);
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

/** The side that each game of a repertoire for both colors is trained from. */
export function useRepertoireColors(
  path: string,
  bothColors: boolean,
  refresh: number,
  report: (problem: string) => void,
) {
  const current = () => kept.get(path);
  const colors = useSyncExternalStore(subscribe, current, current);
  const fail = useEffectEvent((cause: unknown) => report(errorText(cause)));
  useEffect(() => {
    if (!bothColors) return;
    let wanted = true;
    ask({ type: "RepertoireColors", path, change: null }).then(
      (answer) => {
        if (wanted) keep(path, answer);
      },
      (cause) => {
        if (wanted) fail(cause);
      },
    );
    return () => {
      wanted = false;
    };
  }, [path, bothColors, refresh]);

  if (!bothColors || !colors) return undefined;
  const white = new Set(colors.white);
  const black = new Set(colors.black);
  const sideOf = (number: number) =>
    white.has(number) ? "white" : black.has(number) ? "black" : null;
  return {
    choices,
    sideOf,
    nameOf: (number: number) => {
      const side = sideOf(number);
      return side === null ? "Both" : side === "white" ? "White" : "Black";
    },
    choose: (numbers: number[], side: Side | null) => {
      report("");
      ask({
        type: "RepertoireColors",
        path,
        change: { numbers, side },
      }).then(
        (answer) => keep(path, answer),
        (cause) => report(errorText(cause)),
      );
    },
  };
}
