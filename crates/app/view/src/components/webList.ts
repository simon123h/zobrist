import type { Component } from "../component";
import { onCloudAccount } from "../web/cloudAccount";
import { watchDrafts } from "../web/drafts";
import { administration, user } from "../web/pages";
import { newAnalysisPath } from "../web/saving";
import { comments } from "./comments";
import { databases } from "./databases";
import { engines } from "./engines";
import { evaluation } from "./evaluation";
import { files } from "./files";
import { notation } from "./notation";
import { tactics } from "./tactics";

const { analysisTools, keepAlive, tile, view } = engines.beside;

// The databases of the web app are those of the Cloud. Without the rest of the component there is
// no page for databases on a device, no comparison and no repertoire.
const { databaseTools } = databases.beside;
const cloud = {
  name: databases.name,
  beside: {
    databaseTools,
    tile: databases.beside.tile,
    view: databases.beside.view,
  },
} as const;
onCloudAccount(databases.hears.zobristAccountChanged);

/**
 * The components of the web app, in the order of the list of the desktop app. The build of the
 * web app puts this list in the place of `list.ts`, so a component without an answer in the
 * browser shows nowhere.
 */
export const components = [
  // A file of the web app holds one analysis, so a new game never joins the file on the page.
  { ...files, saveTarget: () => newAnalysisPath },
  watchDrafts(notation),
  // The web app has one engine, so there is no page to choose engines on.
  { name: engines.name, beside: { analysisTools, keepAlive, tile, view } },
  evaluation,
  cloud,
  comments,
  user,
  // Its line for today is about mistakes in own databases, and the web app has none.
  { name: tactics.name, page: tactics.page },
  administration,
] as const satisfies readonly Component[];
