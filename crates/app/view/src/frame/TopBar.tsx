import {
  ArrowLeftRight,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  type LucideIcon,
  Menu as MenuIcon,
  MessageSquareWarning,
  MoveDiagonal,
  PanelBottomClose,
  PanelLeft,
  PanelLeftClose,
  PanelRightClose,
  PanelTopClose,
  Pin,
  Plus,
  Rows2,
  X,
} from "lucide-react";
import {
  type MouseEvent,
  type PointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  activePair,
  type Change,
  documentKey,
  focusOf,
  type Pair,
  pairOf,
  type Shown,
  sameTab,
  stripOf,
  type TabKey,
  tabName,
} from "../board/tabs";
import { Answered } from "../component";
import { IconButton } from "../controls/IconButton";
import {
  Menu,
  type MenuAction,
  type MenuEntries,
  type MenuGroup,
  type MenuPoint,
} from "../controls/Menu";
import { ask } from "../ipc";
import { pageEntry } from "./IconBar";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import styles from "./TopBar.module.css";
import { useTabDrag } from "./tabDrag";

const {
  applicationMenu,
  shortcutsDialog,
  topBar,
  leftPart,
  collapsed,
  name,
  tabStrip,
  tabList,
  scrollButtons,
  closableTab,
  tabButton,
  dot,
  closeButton,
  tabLabel,
  leftHalf,
  rightHalf,
  inView,
  splitControl,
  newTab,
  feedbackDialog,
} = styles;

const openSplit = "Open in split view";

function sideName(pair: Pair, first: boolean) {
  if (pair.stacked) return first ? "Top" : "Bottom";
  return first ? "Left" : "Right";
}

function action(name: string, icon: LucideIcon, run: () => void): MenuAction {
  return { name, icon, run, disabled: false };
}

/** Whether the tabs need more room than the strip has without its scroll buttons. */
function tabsOverflow(tabs: HTMLElement, buttons: HTMLElement | null) {
  return tabs.scrollWidth > tabs.clientWidth + (buttons?.offsetWidth ?? 0);
}

/** A side of a pane or tab, or a fresh tab in the strip. */
export type DropTarget = { beside?: TabKey; side: 0 | 1; newTab?: boolean };

type ApplicationMenu = "File" | "View" | "Help";

/** The commands of other controls of the frame that the Application menu offers again. */
type ApplicationCommands = {
  onOpenTab: () => void;
  /** Shows Files, where the player opens a file. */
  onOpenFiles: () => void;
  iconBarOpen: boolean;
  onToggleIconBar: () => void;
  splitAction: MenuAction;
  onShowTour: () => void;
};

/** The groups of the Application menu. No entry has a command of its own. */
export function applicationMenus({
  onOpenTab,
  onOpenFiles,
  iconBarOpen,
  onToggleIconBar,
  splitAction,
  onShowTour,
  onShowShortcuts,
  version,
}: ApplicationCommands & {
  onShowShortcuts: () => void;
  version: string | undefined;
}): readonly { name: ApplicationMenu; entries: MenuGroup["entries"] }[] {
  return [
    {
      name: "File",
      entries: [
        { name: "New board", disabled: false, run: onOpenTab },
        { name: "Open…", disabled: false, run: onOpenFiles },
      ],
    },
    {
      name: "View",
      entries: [
        {
          name: "Icon bar",
          checked: iconBarOpen,
          disabled: false,
          run: onToggleIconBar,
        },
        { separator: "split" },
        splitAction,
      ],
    },
    {
      name: "Help",
      entries: [
        { name: "Guided tour", disabled: false, run: onShowTour },
        { name: "Keyboard shortcuts", disabled: false, run: onShowShortcuts },
        ...(version === undefined
          ? []
          : [
              { separator: "version" },
              { name: `Version ${version}`, disabled: true, run: () => {} },
            ]),
      ],
    },
  ];
}

export function ApplicationMenus(commands: ApplicationCommands) {
  const titles = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [shortcutsShown, setShortcutsShown] = useState(false);
  const [version, setVersion] = useState<string>();
  useEffect(() => {
    void ask({ type: "Version" }).then((answer) => setVersion(answer.version));
  }, []);
  const menus = applicationMenus({
    ...commands,
    onShowShortcuts: () => setShortcutsShown(true),
    version,
  });
  return (
    <div className={applicationMenu} ref={titles}>
      <button
        type="button"
        ref={trigger}
        title="Application menu"
        aria-label="Application menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <MenuIcon />
      </button>
      {open && (
        <Menu
          name="Application menu"
          entries={menus.map(({ name, entries }) => ({ group: name, entries }))}
          placement={{ titles }}
          onClose={(reason) => {
            if (reason === "dismiss") trigger.current?.focus();
            setOpen(false);
          }}
        />
      )}
      {shortcutsShown && (
        <dialog
          className={shortcutsDialog}
          aria-label="Keyboard shortcuts"
          ref={(dialog) => {
            if (!dialog || dialog.open) return;
            // Settings folds the reference. Here it is all that the dialog shows.
            dialog.querySelector("details")?.setAttribute("open", "");
            dialog.showModal();
          }}
          onClose={() => setShortcutsShown(false)}
        >
          <form method="dialog">
            <KeyboardShortcuts />
            <button type="submit" className="actionButton">
              Close
            </button>
          </form>
        </dialog>
      )}
    </div>
  );
}

type Props = {
  shown: Shown;
  iconBarOpen: boolean;
  onToggleIconBar: () => void;
  splitAction: MenuAction;
  dropTarget: DropTarget | undefined;
  change: (change: Change) => void;
  onClose: (key: TabKey) => void;
  onDragTab: (key: TabKey, event: PointerEvent) => void;
  onDropTab: (key: TabKey, event: PointerEvent) => void;
  onCancelDrag: () => void;
  onOpenTab: () => void;
  onOpenFiles: () => void;
  onShowTour: () => void;
  onBeforeTabPress: () => void;
};

export function TopBar({
  shown,
  iconBarOpen,
  onToggleIconBar,
  splitAction,
  dropTarget,
  change,
  onClose,
  onDragTab,
  onDropTab,
  onCancelDrag,
  onOpenTab,
  onOpenFiles,
  onShowTour,
  onBeforeTabPress,
}: Props) {
  const { asksToClose, preview } = shown;
  const onDisk = use(Answered)("PickPgnPath");
  const focus = focusOf(shown);
  const pairInView = activePair(shown);
  const firstActive = sameTab(pairInView?.left, focus);
  const splitName = pairInView ? "Manage split view" : openSplit;
  const splitButton = useRef<HTMLDivElement>(null);
  const feedback = useRef<HTMLDialogElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const stripButtons = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLDivElement>(null);
  const marked: TabKey | undefined =
    asksToClose === undefined ? focus : { board: asksToClose };
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [
    shown.shownTab,
    shown.documentPath,
    shown.shownPage,
    shown.page,
    shown.pairs,
    asksToClose,
  ]);
  const [menu, setMenu] = useState<{
    key: TabKey | undefined;
    point?: MenuPoint;
    trigger: HTMLElement;
  }>();
  const [overflows, setOverflows] = useState(false);
  const drag = useTabDrag(onDragTab, onDropTab, onCancelDrag);
  function gestures(key?: TabKey, pair?: Pair) {
    function openMenu(trigger: HTMLElement, point?: MenuPoint) {
      const bounds = trigger.getBoundingClientRect();
      setMenu({
        key,
        trigger,
        point: point ?? { x: bounds.left, y: bounds.bottom },
      });
    }
    return {
      ...(key && !pair && drag(key)),
      onMouseDown(event: MouseEvent) {
        if (event.button === 1) event.preventDefault();
      },
      onAuxClick(event: MouseEvent) {
        if (!key || event.button !== 1) return;
        event.preventDefault();
        onClose(key);
      },
      onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
        if (
          event.key !== "ContextMenu" &&
          !(event.shiftKey && event.key === "F10")
        )
          return;
        // WebKitGTK can send the keyboard contextmenu to the element under the pointer.
        event.preventDefault();
        if (!event.repeat) openMenu(event.currentTarget);
      },
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        openMenu(
          event.currentTarget,
          event.clientX ? { x: event.clientX, y: event.clientY } : undefined,
        );
      },
    };
  }
  const halves = stripOf(shown).flatMap(
    (entry): { key: TabKey; half?: "left" | "right"; pair?: Pair }[] =>
      "left" in entry
        ? [
            { key: entry.left, half: "left", pair: entry },
            { key: entry.right, half: "right", pair: entry },
          ]
        : [{ key: entry }],
  );
  // A full strip keeps its width when a tab opens or closes. This only measures, so closing
  // another tab leaves the strip where the player scrolled it.
  useLayoutEffect(() => {
    if (strip.current)
      setOverflows(tabsOverflow(strip.current, stripButtons.current));
  }, [halves.length, shown.pairs, focus === undefined]);
  useLayoutEffect(() => {
    const tabs = strip.current;
    if (!tabs) return;
    const sizes = new ResizeObserver(() => {
      setOverflows(tabsOverflow(tabs, stripButtons.current));
      selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    sizes.observe(tabs);
    return () => sizes.disconnect();
  }, []);
  function scrollStrip(direction: -1 | 1) {
    const tabs = strip.current;
    tabs?.scrollBy({ left: (direction * tabs.clientWidth) / 2 });
  }
  const tabsInStrip = halves.map(({ key, half, pair }, place) => {
    /** One tab of the strip. A pair is two of them without a gap. */
    const frame = (id: string, content: ReactNode) => (
      <div
        key={id}
        className={[
          closableTab,
          half === "left" && leftHalf,
          half === "right" && rightHalf,
          pair && pair === pairInView && inView,
        ]
          .filter(Boolean)
          .join(" ")}
        data-strip-tab={place}
        data-half={half}
        data-drop={
          dropTarget && sameTab(dropTarget.beside, key)
            ? dropTarget.side === 0
              ? "left"
              : "right"
            : undefined
        }
        onPointerDownCapture={"board" in key ? onBeforeTabPress : undefined}
        ref={sameTab(key, marked) ? selected : undefined}
      >
        {content}
      </div>
    );
    const common = {
      type: "button",
      role: "tab",
      className: tabButton,
      "aria-selected": sameTab(key, focus),
      "aria-description":
        pair && `${sideName(pair, half === "left")} half of a split view`,
    } as const;
    const close = (title: string) => (
      <button
        type="button"
        className={closeButton}
        aria-label={`Close ${title}`}
        onClick={() => onClose(key)}
      >
        <X />
      </button>
    );
    if ("page" in key) {
      const tab = shown.pages?.find(({ id }) => id === key.page);
      if (!tab) return null;
      const title = tab.picker ? "Open…" : pageEntry(tab.page).name;
      const replaceable = tab.id === preview;
      const keep = () => change({ type: "keepPage", id: tab.id });
      return frame(
        `page ${tab.id}`,
        <>
          <button
            {...common}
            aria-label={title}
            title={replaceable ? `${title} · Preview` : title}
            data-preview={replaceable ? "" : undefined}
            {...gestures(key, pair)}
            onClick={() => change({ type: "showPageTab", id: tab.id })}
            onDoubleClick={replaceable ? keep : undefined}
          >
            <span className={tabLabel}>{title}</span>
          </button>
          {close(title)}
        </>,
      );
    }
    if ("document" in key) {
      const document = shown.documents?.find(
        (item) => documentKey(item) === key.document,
      );
      if (!document) return null;
      return frame(
        `document ${key.document}`,
        <>
          <button
            {...common}
            title={onDisk ? document.path : document.title}
            {...gestures(key, pair)}
            onClick={() => change({ type: "openDocument", document })}
          >
            <span className={tabLabel}>{document.title}</span>
          </button>
          {close(document.title)}
        </>,
      );
    }
    const tab = shown.tabs.find(({ game }) => game === key.board);
    if (!tab) return null;
    const title = tabName(tab.picture);
    const { unsaved } = tab.picture;
    return frame(
      `board ${tab.game}`,
      <>
        <button
          {...common}
          data-board-tab=""
          aria-label={unsaved ? `${title}, not saved` : undefined}
          title={
            !pair && halves.length > 1
              ? `${title} · Drag to either side`
              : title
          }
          {...gestures(key, pair)}
          onClick={() => change({ type: "showTab", game: tab.game })}
        >
          {unsaved && <span className={dot} />}
          <span className={tabLabel}>{title}</span>
        </button>
        {close(title)}
      </>,
    );
  });
  const entries: MenuEntries[number][] = [];
  if (menu) {
    const { key } = menu;
    const pair = pairOf(shown, key);
    if (key && pair) {
      const { stacked } = pair;
      entries.push(
        action("Separate views", MoveDiagonal, () =>
          change({ type: "separate", key }),
        ),
        { separator: "close" },
        action(
          stacked ? "Close top view" : "Close left view",
          stacked ? PanelTopClose : PanelLeftClose,
          () => onClose(pair.left),
        ),
        action(
          stacked ? "Close bottom view" : "Close right view",
          stacked ? PanelBottomClose : PanelRightClose,
          () => onClose(pair.right),
        ),
        { separator: "orientation" },
        action(
          stacked ? "Show side by side" : "Show stacked",
          stacked ? Columns2 : Rows2,
          () => change({ type: "toggleStack", key }),
        ),
        action("Reverse views", stacked ? ArrowUpDown : ArrowLeftRight, () =>
          change({ type: "swapSides", key }),
        ),
        { separator: "feedback" },
        action("Send feedback", MessageSquareWarning, () =>
          feedback.current?.showModal(),
        ),
      );
    } else if (!key || sameTab(key, focus)) {
      entries.push({ ...splitAction, name: openSplit, icon: Columns2 });
    } else if (pairInView) {
      for (const side of [0, 1] as const) {
        entries.push(
          action(
            `Replace ${sideName(pairInView, side === 0).toLowerCase()} view`,
            pairInView.stacked ? Rows2 : Columns2,
            () => change({ type: "placeTab", key, side }),
          ),
        );
      }
    } else {
      entries.push(
        action("New split view with current tab", Columns2, () =>
          change({ type: "pairWith", key }),
        ),
      );
    }
    if (key && !pair) {
      if ("page" in key && key.page === preview) {
        entries.push(
          action("Keep tab", Pin, () =>
            change({ type: "keepPage", id: preview }),
          ),
        );
      }
      entries.push(
        { separator: "close" },
        {
          ...action("Close tab", X, () => onClose(key)),
          ...(sameTab(key, focus) && { shortcut: "Ctrl+W" }),
        },
      );
    }
  }
  return (
    <header className={topBar}>
      <div className={iconBarOpen ? leftPart : `${leftPart} ${collapsed}`}>
        <IconButton
          name={iconBarOpen ? "Collapse the icon bar" : "Open the icon bar"}
          icon={PanelLeft}
          onClick={onToggleIconBar}
        />
        {iconBarOpen && <span className={name}>zobrist</span>}
      </div>
      <div className={tabStrip} data-new-tab-target="">
        <div
          className={tabList}
          role="tablist"
          aria-label="Open tabs"
          ref={strip}
        >
          {!focus && (
            <div
              className={closableTab}
              data-strip-tab="start"
              ref={asksToClose === undefined ? selected : undefined}
            >
              <button
                type="button"
                role="tab"
                className={tabButton}
                aria-selected="true"
                aria-label="Files"
                title="Files"
                {...gestures()}
              >
                <span className={tabLabel}>Files</span>
              </button>
            </div>
          )}
          {tabsInStrip}
        </div>
        {overflows && (
          <div className={scrollButtons} ref={stripButtons}>
            <IconButton
              name="Scroll tabs left"
              icon={ChevronLeft}
              onClick={() => scrollStrip(-1)}
            />
            <IconButton
              name="Scroll tabs right"
              icon={ChevronRight}
              onClick={() => scrollStrip(1)}
            />
          </div>
        )}
        <div className={newTab}>
          <IconButton name="New board" icon={Plus} onClick={onOpenTab} />
          {dropTarget?.newTab && <span>Open in new tab</span>}
        </div>
      </div>
      <ApplicationMenus
        onOpenTab={onOpenTab}
        onOpenFiles={onOpenFiles}
        iconBarOpen={iconBarOpen}
        onToggleIconBar={onToggleIconBar}
        splitAction={splitAction}
        onShowTour={onShowTour}
      />
      <div className={splitControl} ref={splitButton}>
        <button
          type="button"
          title={splitName}
          aria-label={splitName}
          aria-description={
            pairInView && `${sideName(pairInView, firstActive)} view active`
          }
          aria-haspopup={pairInView && "menu"}
          aria-expanded={pairInView && Boolean(menu && !menu.point)}
          disabled={!pairInView && splitAction.disabled}
          onClick={({ currentTarget }) => {
            if (!pairInView) splitAction.run();
            else
              setMenu(
                menu ? undefined : { trigger: currentTarget, key: focus },
              );
          }}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
          >
            <g transform={pairInView?.stacked ? "rotate(90 12 12)" : undefined}>
              <rect x="2.5" y="4" width="19" height="16" rx="2.4" />
              <path d="M12 4v16" />
              {pairInView && (
                <rect
                  x={firstActive ? 4.5 : 13.5}
                  y="6"
                  width="6"
                  height="12"
                  rx=".8"
                  stroke="none"
                  fill="var(--analysis-accent)"
                />
              )}
            </g>
          </svg>
        </button>
        {menu && (
          <Menu
            name="Tab actions"
            placement={
              menu.point ? { point: menu.point } : { titles: splitButton }
            }
            entries={entries}
            onClose={(reason) => {
              if (reason === "dismiss") menu.trigger.focus();
              setMenu(undefined);
            }}
          />
        )}
      </div>
      <dialog
        ref={feedback}
        className={feedbackDialog}
        aria-label="Split view feedback"
      >
        <form method="dialog">
          <strong>Split view feedback</strong>
          Your note stays in this window until you close it. Nothing is sent.
          <textarea
            aria-label="Feedback"
            rows={5}
            placeholder="What would you change?"
          />
          <button type="submit" className="actionButton">
            Close
          </button>
        </form>
      </dialog>
    </header>
  );
}
