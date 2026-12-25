import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeProfile, visitPage } from "./desktop-session";

/** Live analysis starts the default engine too, so a test that follows one program turns it off. */
export function withoutLiveAnalysis(work: string) {
  const data = join(work, "data");
  makeProfile(data);
  const settings = join(
    data,
    "io.github.echo8134.zobrist.nightly",
    "settings.json",
  );
  if (existsSync(settings)) return;
  writeFileSync(
    settings,
    JSON.stringify({
      pieceSet: "cburnett",
      boardPalette: "azure",
      showCoordinates: true,
      ratedMoves: "none",
    }),
  );
}

export function openEngines(
  work: string,
  visit: (session: WebdriverIO.Browser) => Promise<void>,
) {
  withoutLiveAnalysis(work);
  return visitPage(work, "Engines", visit);
}
