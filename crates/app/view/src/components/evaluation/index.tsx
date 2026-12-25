import type { Component } from "../../component";
import { EvaluationGraph } from "./EvaluationGraph";

export const evaluation = {
  name: "Evaluation graph",
  beside: {
    view: EvaluationGraph,
    tile: {
      name: "Evaluation graph",
      limit: 1,
      minimum: { width: 270, height: 136 },
      zone: "Board",
    },
  },
} as const satisfies Component;
