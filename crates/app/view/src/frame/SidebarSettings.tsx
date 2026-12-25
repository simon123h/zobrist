import { useSyncExternalStore } from "react";
import styles from "./PageArea.module.css";

const { library, sidebarChoice } = styles;
const key = "zobrist.sidebarOpensAtStart";

export function sidebarOpensAtStart() {
  try {
    return window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();

function chooseSidebarAtStart(open: boolean) {
  try {
    if (open) window.localStorage.setItem(key, "true");
    else window.localStorage.removeItem(key);
  } catch {
    // When storage is unavailable the sidebar starts collapsed.
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export function SidebarSettings() {
  const open = useSyncExternalStore(
    subscribe,
    sidebarOpensAtStart,
    sidebarOpensAtStart,
  );
  return (
    <section className={library} aria-label="Sidebar">
      <h2>Sidebar</h2>
      <p>
        The button at the top left opens and collapses the sidebar at any time.
      </p>
      <label className={sidebarChoice}>
        <input
          type="checkbox"
          checked={open}
          onChange={(event) =>
            chooseSidebarAtStart(event.currentTarget.checked)
          }
        />
        Open the sidebar when Zobrist starts
      </label>
    </section>
  );
}
