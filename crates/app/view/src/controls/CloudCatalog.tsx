import { ChevronRight, Cloud, Info } from "lucide-react";
import { useId, useRef } from "react";
import type { CloudCreditLink } from "../generated/CloudCreditLink";
import styles from "./CloudCatalog.module.css";
import type { MenuEntries } from "./Menu";
import { ToolbarButton } from "./ToolbarButton";

const { cloudButton, infoButton, information, catalog, credit, empty } = styles;

type Collection = { id: string; name: string; description?: string };

type OpenCreditLink = (link: CloudCreditLink) => void;

// The credit is fixed here, so no address or license is ever read from what an account lists.
export const creditedArchive = "archive";
export const creditLinks = {
  source: {
    address: "https://lumbrasgigabase.com/",
    label: "Lumbra’s Gigabase",
  },
  license: {
    address: "https://creativecommons.org/licenses/by-nc/4.0/",
    label: "CC BY-NC 4.0",
  },
} as const;

export function isPlanned(collection: { name: string }): boolean {
  return collection.name.endsWith("(Planned)");
}

export function CloudButton({
  active,
  onClick,
  disabled = false,
  split,
}: {
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  /** Adds an arrow with the collections. The title says what a click on the button does. */
  split?: {
    title: string;
    entries: MenuEntries;
    onOpen: () => void;
    opensMenu: boolean;
  };
}) {
  if (split)
    return (
      <ToolbarButton
        icon={Cloud}
        label="Zobrist Cloud"
        text="Cloud"
        active={active}
        run={disabled ? undefined : onClick}
        optionsLabel="Cloud options"
        {...split}
      />
    );
  return (
    <button
      type="button"
      className={cloudButton}
      aria-label="Zobrist Cloud"
      title="Zobrist Cloud"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <Cloud aria-hidden="true" />
      <span>Cloud</span>
    </button>
  );
}

function CreditLink({
  link,
  onOpenLink,
}: {
  link: CloudCreditLink;
  onOpenLink: OpenCreditLink | undefined;
}) {
  const { address, label } = creditLinks[link];
  return (
    <a
      href={address}
      target="_blank"
      rel="noopener noreferrer"
      onClick={
        // A desktop window must never leave the app, so its host opens the page instead.
        onOpenLink &&
        ((event) => {
          event.preventDefault();
          onOpenLink(link);
        })
      }
    >
      {label}
    </a>
  );
}

/** Says what a search in the collection covers. A host puts it beside the collection's name. */
export function CloudInfo({ collection }: { collection: Collection }) {
  const id = useId();
  const text = useRef<HTMLParagraphElement>(null);
  return (
    <>
      <button
        type="button"
        className={infoButton}
        aria-label="About this collection"
        popoverTarget={id}
        onClick={({ currentTarget }) => {
          // Safari leaves a pressed button without focus, and Escape returns the earlier focus.
          currentTarget.focus();
          const element = text.current;
          if (!element) return;
          const { left, top, bottom } = currentTarget.getBoundingClientRect();
          // The native popover is outside tile clipping, so it takes the side with more room.
          const above = top > window.innerHeight - bottom;
          element.style.insetBlockStart = above ? "auto" : `${bottom}px`;
          element.style.insetBlockEnd = above
            ? `${window.innerHeight - top}px`
            : "auto";
          element.style.maxHeight = `${above ? top : window.innerHeight - bottom}px`;
          element.style.left = `max(0px, min(${left}px, 100vw - var(--notation-area-width)))`;
        }}
      >
        <Info aria-hidden="true" />
      </button>
      <p ref={text} id={id} className={information} popover="auto">
        {collection.id === creditedArchive
          ? "Search all playable games in this collection from the current position."
          : collection.description ||
            "Search the games in this collection from the current position."}
      </p>
    </>
  );
}

export function CloudCredit({
  collection,
  compact = false,
  onOpenLink,
}: {
  collection: Collection;
  /** For a host that shows CloudInfo, which already gives the description. */
  compact?: boolean;
  onOpenLink?: OpenCreditLink | undefined;
}) {
  if (collection.id === creditedArchive && compact)
    return (
      <p className={credit}>
        Games from <CreditLink link="source" onOpenLink={onOpenLink} /> by
        Michael Jansen, <CreditLink link="license" onOpenLink={onOpenLink} />.
        Filtered, converted and tagged.
      </p>
    );
  if (collection.id === creditedArchive)
    return (
      <p className={credit}>
        Games from <CreditLink link="source" onOpenLink={onOpenLink} /> by
        Michael Jansen, licensed{" "}
        <CreditLink link="license" onOpenLink={onOpenLink} />. The games were
        filtered, converted to the Zobrist format and given source and license
        tags.
      </p>
    );
  if (compact || !collection.description) return null;
  return <p className={credit}>{collection.description}</p>;
}

export function CloudCatalog({
  collections,
  onSelect,
  onOpenLink,
}: {
  collections: readonly Collection[];
  onSelect: (id: string) => void;
  onOpenLink?: OpenCreditLink | undefined;
}) {
  if (!collections.length)
    return (
      <p className={empty} role="status">
        No Zobrist Cloud collections are available.
      </p>
    );
  return (
    <ul className={catalog} aria-label="Zobrist Cloud collections">
      {collections.map((collection) => {
        const planned = isPlanned(collection);
        return (
          <li key={collection.id}>
            <button
              type="button"
              disabled={planned}
              onClick={() => onSelect(collection.id)}
            >
              <span>{collection.name}</span>
              {!planned && <ChevronRight aria-hidden="true" />}
            </button>
            <CloudCredit collection={collection} onOpenLink={onOpenLink} />
          </li>
        );
      })}
    </ul>
  );
}
