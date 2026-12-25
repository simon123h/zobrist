import { type ReactNode, useState } from "react";
import styles from "./PageArea.module.css";

const { settings, categoryList } = styles;

/** The categories of Settings by name, in their order. The first one is open at the start. */
export function SettingsCategories({
  controls,
}: {
  controls: Readonly<Record<string, ReactNode>>;
}) {
  const categories = Object.keys(controls);
  const [selected, select] = useState(categories[0]);
  return (
    <div className={settings}>
      <ul className={categoryList} aria-label="Categories">
        {categories.map((category) => (
          <li key={category}>
            <button
              type="button"
              aria-current={category === selected ? "true" : undefined}
              onClick={() => select(category)}
            >
              {category}
            </button>
          </li>
        ))}
      </ul>
      {/* A hidden form stays mounted, so its draft and its running request outlast the visit. */}
      {categories.map((category) => (
        <div key={category} hidden={category !== selected}>
          {controls[category]}
        </div>
      ))}
    </div>
  );
}
