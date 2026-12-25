import { Check, ChevronRight, type LucideIcon } from "lucide-react";
import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import styles from "./Menu.module.css";

const { menu: menuList, atPoint, leading, signColumn, described } = styles;

export type MenuAction = {
  name: string;
  /** A chess sign before the name. The signs of a menu stand in a column. */
  sign?: string;
  /** A line under the name that says what the entry does. */
  note?: string;
  icon?: LucideIcon;
  trailingIcon?: LucideIcon;
  shortcut?: string;
  checked?: boolean;
  disabled: boolean;
  /** The menu stays open after this entry, so that several can be chosen. */
  staysOpen?: boolean;
  run: () => void;
};

type MenuLeaf = MenuAction | { separator: string };
export type Submenu = {
  name: string;
  /** Shown in place of the name, which stays the label for a screen reader. */
  text?: string;
  shortcut?: string;
  entries: readonly MenuLeaf[];
};
export type MenuEntries = readonly (MenuLeaf | Submenu)[];
/** Entries of the menu itself under a heading. The heading is no command. */
export type MenuGroup = { group: string; entries: readonly MenuLeaf[] };

export type MenuPoint = { x: number; y: number };

type Placement =
  | { titles: RefObject<HTMLDivElement | null> }
  | {
      point: MenuPoint;
      submenu?: string | null;
      onSubmenu?: (name: string | null) => void;
    };

function entryLabel({ sign, name }: MenuAction) {
  return sign ? `${sign} ${name}` : name;
}

function placeInWindow(element: HTMLElement, x: number, y: number) {
  const { width, height } = element.getBoundingClientRect();
  element.style.left = `${Math.max(0, Math.min(x, innerWidth - width))}px`;
  element.style.top = `${Math.max(0, Math.min(y, innerHeight - height))}px`;
}

export function Menu({
  name,
  entries,
  placement,
  start,
  onClose,
}: {
  name: string;
  entries: readonly (MenuEntries[number] | MenuGroup)[];
  placement: Placement;
  /** The label of the entry that has the focus when the menu opens. */
  start?: string | undefined;
  onClose: (reason: "dismiss" | "outside") => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const second = useRef<HTMLDivElement>(null);
  const point = "point" in placement ? placement.point : undefined;
  const submenu = entries.find(
    (entry): entry is Submenu =>
      "name" in entry &&
      "entries" in entry &&
      "submenu" in placement &&
      entry.name === placement.submenu,
  );
  const ready = entries.length > 0;
  useLayoutEffect(() => {
    if (!ready) return;
    const first = Array.from(
      menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    ).find((button) => button.ariaLabel === start);
    (first ?? menu.current)?.focus();
  }, [point, ready, start]);
  useLayoutEffect(() => {
    const first = menu.current;
    if (!point || !first) return;
    const position = () => {
      placeInWindow(first, point.x, point.y);
      const child = second.current;
      const trigger = first.querySelector('[aria-expanded="true"]');
      if (child && trigger) {
        const { left, right } = first.getBoundingClientRect();
        const { width } = child.getBoundingClientRect();
        placeInWindow(
          child,
          right + width <= innerWidth ? right : left - width,
          trigger.getBoundingClientRect().top,
        );
      }
    };
    position();
    const sizes = new ResizeObserver(position);
    sizes.observe(first);
    if (second.current) sizes.observe(second.current);
    window.addEventListener("resize", position);
    first.addEventListener("scroll", position);
    return () => {
      sizes.disconnect();
      window.removeEventListener("resize", position);
      first.removeEventListener("scroll", position);
    };
  }, [point, submenu?.name]);

  // A button near the edge of its page leaves its menu too little room on one side.
  useLayoutEffect(() => {
    const element = menu.current;
    if (point || !element) return;
    element.style.translate = "";
    const { left, right } = element.getBoundingClientRect();
    const page = element.closest("main")?.getBoundingClientRect();
    const first = page?.left ?? 0;
    const last = page?.right ?? innerWidth;
    const shift = Math.max(first - left, Math.min(0, last - right));
    if (shift) element.style.translate = `${shift}px`;
  });

  useLayoutEffect(() => {
    if (submenu)
      second.current
        ?.querySelector<HTMLButtonElement>("button:enabled")
        ?.focus();
  }, [submenu?.name]);

  useLayoutEffect(() => {
    const closeOutside = (event: Event) => {
      const { target } = event;
      if (
        !(target instanceof Element) ||
        menu.current?.contains(target) ||
        second.current?.contains(target)
      )
        return;
      if (
        "titles" in placement &&
        placement.titles.current?.contains(
          target.closest('button[aria-haspopup="menu"]'),
        )
      )
        return;
      if (point && event instanceof MouseEvent) {
        // The dismissing press must not move a piece or activate the control beneath it.
        event.preventDefault();
        // Close before the new target opens its own menu, and let that request reach it.
        if (event.type !== "contextmenu") event.stopPropagation();
        // The contextmenu event already handled a right click, possibly opening another move's menu.
        if (event.type === "auxclick" && event.button === 2) return;
      }
      if (event.type !== "pointerdown") onClose("outside");
    };
    const handleKey = (event: KeyboardEvent) => {
      const focused = document.activeElement;
      const active = second.current ?? menu.current;
      switch (event.key) {
        case "Escape":
        case "ArrowLeft":
          if (submenu && "onSubmenu" in placement) {
            menu.current
              ?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
              ?.focus();
            placement.onSubmenu?.(null);
          } else if (event.key === "Escape") onClose("dismiss");
          break;
        case "ArrowRight":
          if (
            focused instanceof HTMLButtonElement &&
            menu.current?.contains(focused) &&
            focused.hasAttribute("aria-haspopup")
          )
            focused.click();
          break;
        case "ArrowDown":
        case "ArrowUp": {
          const enabled = Array.from(
            active?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? [],
          );
          const current =
            focused instanceof HTMLButtonElement
              ? enabled.indexOf(focused)
              : -1;
          const next =
            event.key === "ArrowDown"
              ? (enabled[current + 1] ?? enabled[0])
              : (enabled[current - 1] ?? enabled.at(-1));
          next?.focus();
          break;
        }
        case "Home":
        case "End":
          break;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    // A disabled menu item can lose focus. Capture these keys before the board sees them.
    document.addEventListener("keydown", handleKey, true);
    if (point) {
      document.addEventListener("pointerdown", closeOutside, true);
      document.addEventListener("auxclick", closeOutside, true);
      document.addEventListener("contextmenu", closeOutside, true);
    }
    document.addEventListener("click", closeOutside, Boolean(point));
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("keydown", handleKey, true);
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("auxclick", closeOutside, true);
      document.removeEventListener("contextmenu", closeOutside, true);
      document.removeEventListener("click", closeOutside, Boolean(point));
      document.removeEventListener("focusin", closeOutside);
    };
  }, [onClose, placement, point, submenu]);

  function list(
    label: string,
    items: typeof entries,
    ref: RefObject<HTMLDivElement | null>,
  ) {
    return (
      <div
        ref={ref}
        role="menu"
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        aria-label={label}
        tabIndex={-1}
        className={point ? `${menuList} ${atPoint}` : menuList}
      >
        {items.map(function row(entry): ReactNode {
          if ("separator" in entry) return <hr key={entry.separator} />;
          if ("group" in entry)
            return (
              <fieldset key={entry.group}>
                <legend>{entry.group}</legend>
                {entry.entries.map(row)}
              </fieldset>
            );
          if ("entries" in entry) {
            const open = () => {
              if ("onSubmenu" in placement && submenu !== entry)
                placement.onSubmenu?.(entry.name);
            };
            return (
              <button
                key={entry.name}
                type="button"
                role="menuitem"
                aria-label={entry.name}
                aria-haspopup="menu"
                aria-expanded={submenu === entry}
                tabIndex={-1}
                onPointerMove={open}
                onClick={() => {
                  if (submenu === entry)
                    second.current
                      ?.querySelector<HTMLButtonElement>("button:enabled")
                      ?.focus();
                  else open();
                }}
              >
                {entry.text ?? entry.name}
                {entry.shortcut && <span> {entry.shortcut}</span>}
                <ChevronRight aria-hidden="true" />
              </button>
            );
          }
          const semantics =
            entry.checked === undefined
              ? { role: "menuitem" }
              : { role: "menuitemcheckbox", "aria-checked": entry.checked };
          return (
            <button
              key={entry.name}
              type="button"
              {...semantics}
              aria-label={entryLabel(entry)}
              aria-description={entry.note}
              tabIndex={-1}
              disabled={entry.disabled}
              onPointerMove={() => {
                if (ref === menu && submenu && "onSubmenu" in placement)
                  placement.onSubmenu?.(null);
              }}
              onClick={() => {
                if (!entry.staysOpen) onClose("dismiss");
                entry.run();
              }}
            >
              {entry.checked && <Check aria-hidden="true" />}
              {entry.icon && (
                <entry.icon className={leading} aria-hidden="true" />
              )}
              {entry.sign && <b className={signColumn}>{entry.sign} </b>}
              {entry.note ? (
                <span className={described}>
                  {entry.name}
                  <small>{entry.note}</small>
                </span>
              ) : (
                entry.name
              )}
              {entry.trailingIcon && <entry.trailingIcon aria-hidden="true" />}
              {entry.shortcut && <span> {entry.shortcut}</span>}
            </button>
          );
        })}
      </div>
    );
  }
  const menus = (
    <>
      {list(name, entries, menu)}
      {submenu && list(submenu.name, submenu.entries, second)}
    </>
  );
  // A tile clips its contents and can establish the containing block for fixed elements.
  return point ? createPortal(menus, document.body) : menus;
}
