import { Calendar } from "lucide-react";
import type { Component } from "../../component";
import { EventsPage } from "./EventsPage";
import { EventsToday, LiveGame } from "./LiveGame";

export const events = {
  name: "Events",
  page: { icon: Calendar, view: EventsPage },
  today: EventsToday,
  startGame: LiveGame,
} as const satisfies Component;
