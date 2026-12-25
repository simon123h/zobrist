import {
  BookOpen,
  Bot,
  Folder,
  Info,
  type LucideIcon,
  Puzzle,
  Settings,
  UserRoundCheck,
} from "lucide-react";
import { type PointerEvent, use } from "react";
import { Answered, Site } from "../component";
import { components, type PageName } from "../components/list";
import styles from "./IconBar.module.css";
import { useTabDrag } from "./tabDrag";

const { iconBar, collapsed, group, entry, name } = styles;

function label(page: PageName) {
  return page === "Home" ? "Files" : page;
}

const home = { page: "Home", icon: Folder } as const;
const pages: readonly { page: PageName; icon: LucideIcon }[] = [
  home,
  { page: "Feedback", icon: Info },
  ...components.flatMap((entry) =>
    "page" in entry &&
    entry.name !== "Databases" &&
    entry.name !== "Files" &&
    // These keep their places among the pages below.
    entry.name !== "My games" &&
    entry.name !== "Tactics"
      ? [{ page: entry.name, icon: entry.page.icon }]
      : [],
  ),
  { page: "Opening repertoire", icon: BookOpen },
  { page: "My games", icon: UserRoundCheck },
  { page: "Tactics", icon: Puzzle },
  { page: "Settings", icon: Settings },
];

/** The sidebar entry also supplies the title of a page tab. */
export function pageEntry(shown: PageName) {
  const entry = pages.find(({ page }) => page === shown) ?? home;
  return { ...entry, name: label(entry.page) };
}

/** The pages whose entries stand at the bottom of the icon bar. */
const lowerGroup: ReadonlySet<PageName> = new Set([
  "Feedback",
  "User",
  "Settings",
]);

/** Whether the page can show something. Every page of the desktop app can. */
function hasPage(
  page: PageName,
  answered: (type: "TrainRepertoire") => boolean,
) {
  if (page === "Opening repertoire") return answered("TrainRepertoire");
  return (
    (page !== "My games" && page !== "Tactics") ||
    components.some((component) => component.name === page)
  );
}

type Props = {
  open: boolean;
  /** Marks Feedback while the window records feedback steps. */
  recording?: boolean;
  currentPage: PageName | undefined;
  assistantOpen: boolean;
  onAssistant: () => void;
  onChoose: (page: PageName) => void;
  /** Ctrl+click asks for a tab of its own that stays. */
  onOpen: (page: PageName) => void;
  onDrag: (page: PageName, event: PointerEvent) => void;
  onDrop: (page: PageName, event: PointerEvent) => void;
  onCancelDrag: () => void;
};

export function IconBar({
  open,
  recording,
  currentPage,
  assistantOpen,
  onAssistant,
  onChoose,
  onOpen,
  onDrag,
  onDrop,
  onCancelDrag,
}: Props) {
  const answered = use(Answered);
  const site = use(Site);
  const drag = useTabDrag(onDrag, onDrop, onCancelDrag);
  const assistant = (
    <button
      type="button"
      key="Assistant"
      className={entry}
      aria-label="Assistant"
      title={open ? undefined : "Assistant"}
      aria-haspopup="dialog"
      aria-expanded={assistantOpen}
      onClick={onAssistant}
    >
      <Bot />
      <span className={name}>Assistant</span>
    </button>
  );
  const entries = (lower: boolean) => (
    <div className={group}>
      {pages
        .filter(
          ({ page }) =>
            lowerGroup.has(page) === lower &&
            hasPage(page, answered) &&
            site?.pages[page] !== null,
        )
        .flatMap(({ page, icon: Icon }) => [
          <button
            key={page}
            type="button"
            className={entry}
            aria-label={label(page)}
            title={open ? undefined : label(page)}
            aria-current={
              page ===
              (currentPage === "Databases" || currentPage === "Files"
                ? "Home"
                : currentPage)
                ? "page"
                : undefined
            }
            aria-description={
              recording && page === "Feedback" ? "Recording steps" : undefined
            }
            {...drag(page)}
            onClick={(event) =>
              event.ctrlKey || event.metaKey ? onOpen(page) : onChoose(page)
            }
          >
            <Icon />
            <span className={name}>{label(page)}</span>
          </button>,
          // The Assistant is a window over the page, not a page.
          ...(page === "Feedback" && answered("Assistant") ? [assistant] : []),
        ])}
    </div>
  );
  return (
    <nav
      aria-label="Pages"
      className={open ? iconBar : `${iconBar} ${collapsed}`}
    >
      {entries(false)}
      {entries(true)}
    </nav>
  );
}
