import type { LucideIcon } from "lucide-react";
import { IconButton } from "../controls/IconButton";
import type { MenuAction } from "../controls/Menu";
import styles from "./NotationTools.module.css";

const { notationTools, group } = styles;

export function NotationTools({
  groups,
}: {
  groups: readonly (MenuAction & { icon: LucideIcon })[][];
}) {
  return (
    <div className={notationTools}>
      {groups.map((buttons) => (
        <div key={buttons[0]?.name} className={group}>
          {buttons.map(({ name, icon, disabled, run }) => (
            <IconButton
              key={name}
              name={name}
              icon={icon}
              disabled={disabled}
              onClick={run}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
