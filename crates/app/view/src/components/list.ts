import type { Component } from "../component";
import { comments } from "./comments";
import { databases } from "./databases";
import { engines } from "./engines";
import { evaluation } from "./evaluation";
import { events } from "./events";
import { files } from "./files";
import { myGames } from "./mygames";
import { notation } from "./notation";
import { tablebase } from "./tablebase";
import { tactics } from "./tactics";
import { user } from "./user";

/** The one list of components. Its order is the order of the icon bar and of Home. */
export const components = [
  files,
  databases,
  events,
  notation,
  engines,
  evaluation,
  comments,
  tablebase,
  user,
  myGames,
  tactics,
] as const satisfies readonly Component[];

type Listed = (typeof components)[number];
/** A page of the frame, or the page of a component. */
export type PageName =
  | "Home"
  | "Opening repertoire"
  | "Feedback"
  | "Settings"
  | Extract<Listed, { page: object }>["name"];
