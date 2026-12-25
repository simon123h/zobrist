import { Database } from "lucide-react";
import type { Component } from "../../component";
import { DatabasePane, DatabaseTools, RepertoireHints } from "./DatabasePane";
import {
  convertPgn,
  DatabaseDocument,
  DatabasesPage,
  databaseWritten,
  openDatabase,
  trainRepertoire,
} from "./DatabasesPage";
import { LichessStudies } from "./LichessStudies";
import { PgnImport } from "./PgnImport";
import {
  cloudAt,
  cloudSession,
  explorerAt,
  positionSearch,
} from "./positionSearch";
import { TrainingToday } from "./TrainingToday";

export const databases = {
  name: "Databases",
  beside: {
    view: DatabasePane,
    databaseTools: DatabaseTools,
    repertoireHints: RepertoireHints,
    copySelection: (source, target) => {
      const current = positionSearch(source);
      const next = positionSearch(target);
      const local = current
        .comparing()
        ?.filter((path) => !explorerAt(path) && !cloudAt(path));
      // A new board needs its own explicit permission to send a position.
      next.compare(
        local?.length || current.comparing()?.length === 0 ? local : undefined,
      );
      next.select(current.selected());
      next.setRanges(current.ranges());
    },
    startComparison: (target) => {
      const view = positionSearch(target);
      if (!view.comparing()) view.compare([]);
    },
    tile: {
      name: "Database",
      limit: Number.POSITIVE_INFINITY,
      minimum: { width: 270, height: 150 },
      zone: "Notation",
    },
  },
  page: {
    icon: Database,
    view: ({ app, documentPath, active, selectBeforeOpen, ...options }) =>
      documentPath ? (
        <DatabaseDocument
          path={documentPath}
          app={app}
          selectBeforeOpen={!!selectBeforeOpen}
        />
      ) : (
        <DatabasesPage app={app} active={active ?? true} {...options} />
      ),
  },
  today: TrainingToday,
  imports: [
    { place: "Lichess", part: "Studies", view: LichessStudies },
    { place: "PGN file", part: "File", view: PgnImport },
  ],
  hears: {
    zobristAccountChanged: () => cloudSession.accountChanged(),
    trainRepertoire: (detail) => trainRepertoire(detail),
    convertPgn: ({ path }, app) => convertPgn(path, app),
    databaseWritten: ({ path }) => databaseWritten(path),
    openDatabase: (detail, app) => openDatabase(detail, app),
  },
} as const satisfies Component;
