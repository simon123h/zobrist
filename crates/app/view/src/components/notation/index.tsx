import type { Component } from "../../component";
import { CitationLinks } from "../../controls/CitedGames";
import { hasDraft, NotationFace } from "../../controls/Notation";

export const notation = {
  name: "Notation",
  beside: {
    view: ({ app, ...face }) => (
      <CitationLinks app={app}>
        <NotationFace {...face} />
      </CitationLinks>
    ),
    hasDraft,
    tile: {
      name: "Notation",
      limit: 1,
      minimum: { width: 230, height: 170 },
      zone: "Notation",
    },
  },
} as const satisfies Component;
