import { Columns3 } from "lucide-react";
import { type CSSProperties, type MouseEvent, useRef, useState } from "react";
import collection from "./CollectionPage.module.css";
import page from "./DocumentPage.module.css";
import { basicColumns, type GameColumn } from "./GameRows";
import { Menu, type MenuPoint } from "./Menu";

const { resultColumn, dateColumn } = collection;
const { trigger, detail } = page;

const columns: readonly {
  key: GameColumn;
  title: string;
  width?: string | undefined;
}[] = [
  { key: "white", title: "White" },
  { key: "black", title: "Black" },
  { key: "result", title: "Result", width: resultColumn },
  { key: "date", title: "Date", width: dateColumn },
  { key: "event", title: "Event" },
  { key: "eco", title: "ECO", width: detail },
  { key: "whiteElo", title: "White Elo", width: detail },
  { key: "blackElo", title: "Black Elo", width: detail },
];

function below(element: Element): MenuPoint {
  const { left, bottom } = element.getBoundingClientRect();
  return { x: left, y: bottom };
}

/** The columns that the player chose for a list of games, and the menu that changes them. */
export function useGameColumns() {
  const [shown, setShown] = useState<readonly GameColumn[]>(basicColumns);
  const [menu, setMenu] = useState<MenuPoint>();
  return {
    visible: columns.filter(({ key }) => shown.includes(key)),
    menu,
    setMenu,
    toggle: (key: GameColumn) =>
      setShown(
        shown.includes(key)
          ? shown.filter((other) => other !== key)
          : [...shown, key],
      ),
    /** For the headings of the list. */
    openMenu: (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.clientX) setMenu({ x: event.clientX, y: event.clientY });
      else if (event.target instanceof Element) setMenu(below(event.target));
    },
  };
}

/** Makes room in the table for the columns beyond the basic ones. */
export function columnRoom(count: number) {
  return {
    "--column-change": `${(count - basicColumns.length) * 6}rem`,
  } as CSSProperties;
}

export function ColumnChooser({
  columns: { visible, menu, setMenu, toggle },
}: {
  columns: ReturnType<typeof useGameColumns>;
}) {
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        type="button"
        ref={button}
        className={trigger}
        aria-label="Choose game columns"
        title="Choose game columns"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        onClick={(event) => setMenu(below(event.currentTarget))}
      >
        <Columns3 aria-hidden="true" />
      </button>
      {menu && (
        <Menu
          name="Game columns"
          placement={{ point: menu }}
          entries={[
            {
              name: "#",
              checked: true,
              disabled: true,
              run: () => undefined,
            },
            ...columns.map(({ key, title }) => {
              const checked = visible.some((column) => column.key === key);
              return {
                name: title,
                checked,
                // The last column also holds what the player can do with a row.
                disabled: checked && visible.length === 1,
                staysOpen: true,
                run: () => toggle(key),
              };
            }),
          ]}
          onClose={(reason) => {
            setMenu(undefined);
            // The heading under the cursor may be hidden by now.
            if (reason === "dismiss")
              button.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
