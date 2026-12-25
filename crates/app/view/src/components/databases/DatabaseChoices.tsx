import { type ReactNode, type RefObject, useId, useRef } from "react";
import styles from "./Comparison.module.css";

const { dropdown } = styles;

export function Choices({
  trigger,
  label,
  title = label,
  active,
  className,
  opener,
  children,
}: {
  trigger?: RefObject<HTMLButtonElement | null>;
  label: string;
  title?: string;
  active?: boolean;
  className?: string | undefined;
  opener: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const menu = useRef<HTMLFieldSetElement>(null);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-label={label}
        title={title}
        className={className}
        aria-pressed={active}
        popoverTarget={id}
        onClick={(event) => {
          const element = menu.current;
          if (!element) return;
          element.querySelector("form")?.reset();
          const { left, top, bottom } =
            event.currentTarget.getBoundingClientRect();
          // Keep the native popover outside tile clipping, even on the last row.
          const above = top > window.innerHeight - bottom;
          element.style.insetBlockStart = above ? "auto" : `${bottom}px`;
          element.style.insetBlockEnd = above
            ? `${window.innerHeight - top}px`
            : "auto";
          element.style.maxHeight = `${above ? top : window.innerHeight - bottom}px`;
          element.style.left = `min(${left}px, 100vw - var(--collection-width))`;
        }}
      >
        {opener}
      </button>
      <fieldset
        className={dropdown}
        ref={menu}
        id={id}
        popover="auto"
        aria-label={label}
      >
        {children}
      </fieldset>
    </>
  );
}
