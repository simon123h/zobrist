import { ChevronDown, type LucideIcon } from "lucide-react";
import { type ReactNode, type Ref, useRef, useState } from "react";
import { Menu, type MenuEntries } from "./Menu";
import styles from "./PageToolbar.module.css";

const { bar, trigger, primary, popup } = styles;

/** The row at the top of a page, with what the page can do. */
export function PageToolbar({
  name,
  ref,
  children,
}: {
  name: string;
  ref?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  return (
    <div role="toolbar" aria-label={name} className={bar} ref={ref}>
      {children}
    </div>
  );
}

/** A button of the bar that opens a menu below it. */
export function ToolbarMenu({
  name,
  current,
  icon: Icon,
  disabled = false,
  entries,
}: {
  name: string;
  /** The current choice, which the button shows in place of its name. */
  current?: string;
  /** Marks the first thing to do on the page. */
  icon?: LucideIcon;
  disabled?: boolean;
  entries: MenuEntries;
}) {
  const titles = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className={popup} ref={titles}>
      <button
        type="button"
        ref={button}
        className={Icon ? `${trigger} ${primary}` : trigger}
        aria-label={current && `${name}: ${current}`}
        title={current && `${name}: ${current}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {Icon && <Icon aria-hidden="true" />}
        <span>{current ?? name}</span>
        <ChevronDown aria-hidden="true" />
      </button>
      {open && (
        <Menu
          name={name}
          entries={entries}
          placement={{ titles }}
          onClose={(reason) => {
            if (reason === "dismiss") button.current?.focus();
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

/** A menu of the bar that shows and changes one choice. */
export function ToolbarChoice<Value>({
  name,
  choices,
  value,
  choose,
}: {
  name: string;
  choices: readonly (readonly [Value, string])[];
  value: Value;
  choose: (value: Value) => void;
}) {
  const current = choices.find(([choice]) => choice === value)?.[1];
  return (
    <ToolbarMenu
      name={name}
      {...(current && { current })}
      entries={choices.map(([choice, text]) => ({
        name: text,
        checked: choice === value,
        disabled: false,
        run: () => choose(choice),
      }))}
    />
  );
}
