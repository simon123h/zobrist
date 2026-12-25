import { useLayoutEffect, useRef } from "react";
import styles from "./Divider.module.css";

const { divider } = styles;

/** How the divider splits its parent: into panes beside each other or below each other. */
export type Arrangement = "beside" | "below";

function arrangementOf(line: HTMLElement): Arrangement {
  return line.offsetWidth < line.offsetHeight ? "beside" : "below";
}

/**
 * A border between two panes that the player can move. The stylesheet of the parent decides
 * how the panes stand, and the shape of the divider tells which of the two sizes it changes.
 */
export function Divider({
  label,
  pane,
  range: [smallest, largest],
  onResize,
  onReset,
}: {
  label: string;
  /** The pane whose size in percent is told. */
  pane: "first" | "last";
  range: readonly [number, number];
  onResize: (arrangement: Arrangement, size: number) => void;
  onReset: (arrangement: Arrangement) => void;
}) {
  const line = useRef<HTMLHRElement>(null);
  /** The size of the pane now, also while the stylesheet alone decides it. */
  function sizeOf(element: HTMLElement, arrangement: Arrangement) {
    const sized =
      pane === "first"
        ? element.previousElementSibling
        : element.nextElementSibling;
    const box = sized?.getBoundingClientRect();
    const whole = element.parentElement?.getBoundingClientRect();
    if (!box || !whole) return smallest;
    return arrangement === "beside"
      ? (100 * box.width) / whole.width
      : (100 * box.height) / whole.height;
  }
  const limit = (size: number) =>
    Math.max(smallest, Math.min(largest, Math.round(size)));

  useLayoutEffect(() => {
    const element = line.current;
    if (!element) return;
    const describe = () => {
      const arrangement = arrangementOf(element);
      element.setAttribute(
        "aria-orientation",
        arrangement === "beside" ? "vertical" : "horizontal",
      );
      element.setAttribute(
        "aria-valuenow",
        String(limit(sizeOf(element, arrangement))),
      );
    };
    describe();
    // A pane changes its size with the divider, with its content and with the window.
    const watch = new ResizeObserver(describe);
    for (const each of element.parentElement?.children ?? [])
      watch.observe(each);
    return () => watch.disconnect();
  }, []);

  return (
    <hr
      ref={line}
      tabIndex={0}
      aria-label={label}
      aria-valuemin={smallest}
      aria-valuemax={largest}
      title="Drag or use arrow keys to resize. Double-click to reset."
      className={divider}
      onPointerDown={(event) => {
        if (event.button === 0)
          event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const element = event.currentTarget;
        if (!element.hasPointerCapture(event.pointerId)) return;
        const box = element.parentElement?.getBoundingClientRect();
        if (!box) return;
        const arrangement = arrangementOf(element);
        const share =
          arrangement === "beside"
            ? (100 * (event.clientX - box.left)) / box.width
            : (100 * (event.clientY - box.top)) / box.height;
        onResize(arrangement, limit(pane === "first" ? share : 100 - share));
      }}
      onKeyDown={(event) => {
        const element = event.currentTarget;
        const arrangement = arrangementOf(element);
        const beside = arrangement === "beside";
        const step = event.shiftKey ? 10 : 2;
        const forward = pane === "first" ? step : -step;
        const now = sizeOf(element, arrangement);
        let size: number;
        if (event.key === (beside ? "ArrowLeft" : "ArrowUp"))
          size = now - forward;
        else if (event.key === (beside ? "ArrowRight" : "ArrowDown"))
          size = now + forward;
        else if (event.key === "Home") size = smallest;
        else if (event.key === "End") size = largest;
        else return;
        event.preventDefault();
        event.stopPropagation();
        onResize(arrangement, limit(size));
      }}
      onDoubleClick={(event) => onReset(arrangementOf(event.currentTarget))}
    />
  );
}
