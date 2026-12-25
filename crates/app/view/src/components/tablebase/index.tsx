import type { Component } from "../../component";
import { Tablebase } from "./Tablebase";

export const tablebase = {
  name: "Endgame tablebase",
  beside: {
    view: ({ game }) => <Tablebase key={game.id} game={game} />,
    tile: {
      name: "Endgame tablebase",
      limit: 1,
      minimum: { width: 210, height: 110 },
      zone: "Board",
    },
  },
} as const satisfies Component;
