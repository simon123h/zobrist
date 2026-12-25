import { UserRoundCheck } from "lucide-react";
import type { Component } from "../../component";
import { ChessComImport } from "./ChessComImport";
import { LichessImport } from "./LichessImport";
import { MyGamesPage } from "./MyGamesPage";

export const myGames = {
  name: "My games",
  page: {
    icon: UserRoundCheck,
    view: ({ app, active }) => (
      <MyGamesPage app={app} active={active ?? true} />
    ),
  },
  imports: [
    { place: "Lichess", part: "Your games", view: LichessImport },
    { place: "Chess.com", part: "Your games", view: ChessComImport },
  ],
} as const satisfies Component;
