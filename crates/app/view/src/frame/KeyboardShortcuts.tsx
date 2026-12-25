import styles from "./PageArea.module.css";

const { shortcuts, shortcutGroups } = styles;

export function KeyboardShortcuts() {
  const mac = navigator.platform.startsWith("Mac");
  const primary = mac ? "Command" : "Ctrl";
  // Only Close and Copy also accept Meta. Game commands require Control even on macOS.
  const control = mac ? "Control" : "Ctrl";
  const groups = [
    {
      title: "Active tab",
      rows: [
        ["Close game or document", `${primary}+W`],
        ["Save game, even from a comment", `${control}+S`],
        ["Open game data", "F2"],
        ["Undo game edit", `${control}+Z`],
        ["Redo game edit", `${control}+Y`, `${control}+Shift+Z`],
        ["Restore maximized tile", "Esc"],
      ],
    },
    {
      title: "Focused board",
      rows: [
        ["Previous or next move", "←", "→"],
        ["Starting position", "Home"],
        ["End of current line", "End"],
        ["Choose between continuations", "↓"],
        ["Move through menu choices", "↑", "↓"],
        ["Choose or dismiss", "Enter", "Esc"],
      ],
    },
    {
      title: "Current move in visible notation",
      rows: [
        ["Comment after move", "C", `${primary}+A`],
        ["Comment before move", "Shift+C", `${primary}+Shift+A`],
        ["Choose a move symbol", "!", "?"],
        ["Choose a position symbol", "="],
      ],
    },
    {
      title: "Comments",
      rows: [
        ["Save inline comment", "Enter"],
        ["Insert a line break", "Shift+Enter"],
        ["Cancel inline comment", "Esc"],
        ["Apply in Comments tile", `${control}+Enter`],
      ],
    },
    {
      title: "Database rows",
      rows: [
        ["Select previous or next row", "↑", "↓"],
        ["Extend selection", "Shift+↑", "Shift+↓"],
        ["Copy selected rows", `${primary}+C`],
        ["Open focused game", "Enter"],
      ],
    },
    {
      title: "Game preview",
      rows: [
        ["Previous or next move", "←", "→"],
        ["Step within preview pane", "↑", "↓"],
        ["First or last position", "Home", "End"],
        ["Close preview", "Esc"],
      ],
    },
    {
      title: "Files",
      rows: [
        ["Close file search", "Esc"],
        ["Open only match in PGN search", "Enter"],
      ],
    },
    {
      title: "Tile and preview dividers",
      rows: [
        ["Resize adjacent panes", "←", "→", "↑", "↓"],
        ["Resize in larger steps", "Shift+Arrow"],
        ["Move to a limit", "Home", "End"],
      ],
    },
  ] as const;

  return (
    <details className={shortcuts} open>
      <summary>Keyboard shortcuts</summary>
      <p>
        Focus the board or notation to annotate a move outside training mode. In
        text fields, arrows and undo or redo edit the text. F2 and move
        annotations are inactive.
      </p>
      <div className={shortcutGroups}>
        {groups.map(({ title, rows }) => (
          <section key={title}>
            <h2>{title}</h2>
            <dl>
              {rows.map(([action, ...keys]) => (
                <div key={action}>
                  <dt>{action}</dt>
                  <dd>
                    {keys.map((key) => (
                      <kbd key={key}>{key}</kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </details>
  );
}
