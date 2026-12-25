import { useEffect, useEffectEvent, useState } from "react";

/**
 * A narrow window, or a phone held sideways, which is wide but too low for tiles. So turning a
 * phone keeps the view, and with it a page that lies over the board.
 */
export const phoneQuery =
  "(max-width: 760px), (max-height: 500px) and (pointer: coarse)";

/** The frame tells which game it shows 400 milliseconds after the last change. */
const settled = 500;

/**
 * Whether the window has room only for the phone view of the app. The views change once the
 * window has settled, right after `leave`.
 */
export function usePhoneView(leave: () => void) {
  const [phone, setPhone] = useState(() => matchMedia(phoneQuery).matches);
  const show = useEffectEvent((next: boolean) => {
    if (next === phone) return;
    leave();
    setPhone(next);
  });
  useEffect(() => {
    const window = matchMedia(phoneQuery);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const change = () => {
      clearTimeout(timer);
      timer = setTimeout(() => show(window.matches), settled);
    };
    window.addEventListener("change", change);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("change", change);
    };
  }, []);
  return phone;
}
