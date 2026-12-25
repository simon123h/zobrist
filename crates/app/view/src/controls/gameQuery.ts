import type { AnnotationFilters } from "../generated/AnnotationFilters";
import type { DatabaseGameQuery } from "../generated/DatabaseGameQuery";
import type { MaterialFilters } from "../generated/MaterialFilters";
import type { PieceCounts } from "../generated/PieceCounts";
import type { PositionFilters } from "../generated/PositionFilters";

export const noAnnotations: AnnotationFilters = {
  text: "",
  kinds: [],
  symbols: [],
};

export const anyPieces: PieceCounts = {
  queens: "",
  rooks: "",
  bishops: "",
  knights: "",
  pawns: "",
};

export const noMaterial: MaterialFilters = {
  white: anyPieces,
  black: anyPieces,
  bishops: "Any",
  reversed: false,
  moves: null,
};

export const noPosition: PositionFilters = {
  pieces: "",
  exact: false,
  reversed: false,
};

export const noFilters: Pick<
  DatabaseGameQuery,
  "player" | "event" | "extra" | "annotations" | "material" | "position"
> = {
  player: null,
  event: null,
  extra: {
    players: [],
    white_player: null,
    black_player: null,
    tournament: null,
    opponent: "",
    white: "",
    black: "",
    since: null,
    until: null,
    eco_from: "",
    eco_through: "",
    elo_from: null,
    elo_through: null,
    elo_of: "Both",
    results: [],
  },
  annotations: noAnnotations,
  material: noMaterial,
  position: noPosition,
};

/** All games of a database in their order there. */
export const firstPage: DatabaseGameQuery = {
  ...noFilters,
  sort: "Number",
  descending: false,
  page: 1,
};
