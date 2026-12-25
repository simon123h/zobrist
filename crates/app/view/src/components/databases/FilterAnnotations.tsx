import { symbols } from "../../controls/moveTools";
import type { AnnotationFilters } from "../../generated/AnnotationFilters";
import type { AnnotationKind } from "../../generated/AnnotationKind";
import styles from "./FilterGames.module.css";

const { choices, wide } = styles;

const kindNames: [AnnotationKind, string][] = [
  ["Comments", "Comments"],
  ["Variations", "Variations"],
  ["Shapes", "Arrows or colours"],
  ["Novelty", "Novelty"],
];

/** The list without this value if it holds it, and with it otherwise. */
function toggled<Value>(values: Value[], value: Value) {
  return values.includes(value)
    ? values.filter((other) => other !== value)
    : [...values, value];
}

/** The name of each filter in effect and the filters without it. */
export function activeAnnotations(annotations: AnnotationFilters) {
  const found: [string, AnnotationFilters][] = [];
  const text = annotations.text.trim();
  if (text) found.push([`Comment: ${text}`, { ...annotations, text: "" }]);
  for (const [kind, caption] of kindNames) {
    if (annotations.kinds.includes(kind))
      found.push([
        `With ${caption.toLowerCase()}`,
        { ...annotations, kinds: toggled(annotations.kinds, kind) },
      ]);
  }
  const chosen = symbols.move.filter(([symbol]) =>
    annotations.symbols.includes(symbol),
  );
  if (chosen.length > 0)
    found.push([
      `Move with ${chosen.map(([symbol]) => symbol).join(" or ")}`,
      { ...annotations, symbols: [] },
    ]);
  return found;
}

export function AnnotationFields({
  annotations,
  change,
}: {
  annotations: AnnotationFilters;
  change: (next: Partial<AnnotationFilters>) => void;
}) {
  return (
    <>
      <label className={wide}>
        Text in a comment
        <input
          type="text"
          value={annotations.text}
          onChange={(event) => change({ text: event.target.value })}
        />
      </label>
      <fieldset className={wide}>
        <legend>Games with all of these</legend>
        <div className={choices}>
          {kindNames.map(([kind, caption]) => (
            <button
              key={kind}
              type="button"
              aria-pressed={annotations.kinds.includes(kind)}
              onClick={() =>
                change({ kinds: toggled(annotations.kinds, kind) })
              }
            >
              {caption}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className={wide}>
        <legend>A move with any of these</legend>
        <div className={choices}>
          {symbols.move.map(([symbol, name]) => {
            return (
              <button
                key={symbol}
                type="button"
                title={name}
                aria-label={`${symbol} ${name}`}
                aria-pressed={annotations.symbols.includes(symbol)}
                onClick={() =>
                  change({
                    symbols: toggled(annotations.symbols, symbol),
                  })
                }
              >
                {symbol}
              </button>
            );
          })}
        </div>
      </fieldset>
    </>
  );
}
