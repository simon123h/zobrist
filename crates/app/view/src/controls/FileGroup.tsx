import { ChevronDown, ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import styles from "./FileGroup.module.css";

const { group } = styles;

export function FileGroup({
  label,
  count,
  onExpand,
  tools,
  children,
}: {
  label: string;
  count: number | null;
  onExpand?: () => void;
  tools?: ReactNode;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(!!onExpand);
  if (count === 0 && !onExpand) return null;
  const open = !collapsed;
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <section className={group} aria-label={label}>
      <div>
        <h2>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => {
              if (!open) onExpand?.();
              setCollapsed(!collapsed);
            }}
          >
            <Icon aria-hidden="true" />
            {label} {count !== null && <span>{count}</span>}
          </button>
        </h2>
        {open && tools}
      </div>
      {open && children}
    </section>
  );
}
