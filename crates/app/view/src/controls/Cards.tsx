import type { ReactNode } from "react";
import styles from "./Cards.module.css";

const { entry, piece, words } = styles;

/** One row of a card, with what the player can do about it at its end. */
export function Entry({
  icon,
  children,
  end,
}: {
  icon: ReactNode;
  children: ReactNode;
  end?: ReactNode;
}) {
  return (
    <div className={entry}>
      <span className={piece}>{icon}</span>
      <div className={words}>{children}</div>
      {end}
    </div>
  );
}
