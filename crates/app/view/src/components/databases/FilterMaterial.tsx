import { anyPieces } from "../../controls/gameQuery";
import type { MaterialFilters } from "../../generated/MaterialFilters";
import type { PieceCounts } from "../../generated/PieceCounts";
import styles from "./FilterGames.module.css";

const { choices, wide, counts, centred, option } = styles;

const pieces = [
  ["queens", "Queens", "Q"],
  ["rooks", "Rooks", "R"],
  ["bishops", "Bishops", "B"],
  ["knights", "Knights", "N"],
  ["pawns", "Pawns", "P"],
] as const;
const sides = [
  ["white", "White"],
  ["black", "Black"],
] as const;

/** The pieces that both sides have in an ending beside any number of pawns. */
const endings = [
  ["Pawn ending", { queens: "0", rooks: "0", bishops: "0", knights: "0" }],
  ["Rook ending", { queens: "0", rooks: "1", bishops: "0", knights: "0" }],
  ["Queen ending", { queens: "1", rooks: "0", bishops: "0", knights: "0" }],
  ["Opposite bishops", { queens: "0", rooks: "0", bishops: "1", knights: "0" }],
] as const;
type Ending = (typeof endings)[number];

function bishopsOf([name]: Ending) {
  return name === "Opposite bishops" ? "Opposite" : "Any";
}

function isEnding(material: MaterialFilters, ending: Ending) {
  const [, own] = ending;
  return (
    material.bishops === bishopsOf(ending) &&
    sides.every(([side]) =>
      pieces.every(
        ([kind]) => kind === "pawns" || material[side][kind] === own[kind],
      ),
    )
  );
}

function listed(side: PieceCounts) {
  const limited = pieces.filter(([kind]) => side[kind].trim());
  return (
    limited.map(([kind, , sign]) => sign + side[kind].trim()).join(" ") || "any"
  );
}

/** The name of the material that games must reach, or none while it is not limited. */
export function activeMaterial(material: MaterialFilters) {
  const { white, black, bishops, reversed, moves } = material;
  const sidesListed = `${listed(white)} against ${listed(black)}`;
  const limited = sidesListed !== "any against any";
  if (!limited && bishops === "Any") return undefined;
  const ending = endings.find((other) => isEnding(material, other));
  const names: string[] = [];
  if (ending) {
    names.push(ending[0]);
    const pawns = [white, black].map((side) => side.pawns.trim());
    if (pawns.some(Boolean))
      names.push(
        `pawns ${pawns.map((count) => count || "any").join(" against ")}`,
      );
  } else {
    if (limited) names.push(`Material ${sidesListed}`);
    if (bishops !== "Any")
      names.push(
        bishops === "Same"
          ? "Bishops on same colour"
          : "Bishops on opposite colours",
      );
  }
  if (reversed) names.push("or reversed");
  if (moves) names.push(`for ${moves} ${moves === 1 ? "move" : "moves"}`);
  return names.join(", ");
}

export function MaterialFields({
  material,
  change,
}: {
  material: MaterialFilters;
  change: (next: Partial<MaterialFilters>) => void;
}) {
  return (
    <>
      <fieldset className={wide}>
        <legend>Common endings</legend>
        <div className={choices}>
          {endings.map((ending) => {
            const [name, own] = ending;
            const chosen = isEnding(material, ending);
            const { pawns: _, ...others } = chosen
              ? anyPieces
              : { ...anyPieces, ...own };
            return (
              <button
                key={name}
                type="button"
                aria-pressed={chosen}
                onClick={() =>
                  change({
                    white: { ...material.white, ...others },
                    black: { ...material.black, ...others },
                    bishops: chosen ? "Any" : bishopsOf(ending),
                  })
                }
              >
                {name}
              </button>
            );
          })}
        </div>
      </fieldset>
      <fieldset className={wide}>
        <legend>Pieces of each side, such as 1, 1-2 or 3+</legend>
        <div className={counts}>
          <span />
          {pieces.map(([kind, name]) => (
            <span key={kind} aria-hidden="true" className={centred}>
              {name}
            </span>
          ))}
          {sides.map(([side, sideName]) => [
            <span key={side} aria-hidden="true">
              {sideName}
            </span>,
            ...pieces.map(([kind, name]) => (
              <input
                key={side + kind}
                type="text"
                aria-label={`${sideName} ${name.toLowerCase()}`}
                placeholder="Any"
                maxLength={7}
                value={material[side][kind]}
                onChange={(event) =>
                  change({
                    [side]: { ...material[side], [kind]: event.target.value },
                  })
                }
              />
            )),
          ])}
        </div>
      </fieldset>
      <label>
        One bishop each
        <select
          value={material.bishops}
          onChange={(event) => {
            const { value } = event.target;
            if (value === "Any" || value === "Same" || value === "Opposite")
              change({ bishops: value });
          }}
        >
          <option value="Any">Not required</option>
          <option value="Same">On squares of the same colour</option>
          <option value="Opposite">On squares of opposite colours</option>
        </select>
      </label>
      <label>
        Stays for at least … moves
        <input
          type="text"
          inputMode="numeric"
          placeholder="Reached once"
          maxLength={3}
          value={material.moves ?? ""}
          onChange={({ target: { value } }) => {
            if (/^\d{0,3}$/.test(value))
              change({ moves: value ? Number(value) : null });
          }}
        />
      </label>
      <label className={`${wide} ${option}`}>
        <input
          type="checkbox"
          checked={material.reversed}
          onChange={(event) => change({ reversed: event.target.checked })}
        />
        Colours reversed too
      </label>
    </>
  );
}
