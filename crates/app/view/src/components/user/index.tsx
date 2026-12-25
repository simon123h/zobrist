import { User } from "lucide-react";
import type { Component } from "../../component";
import { UserPage } from "./UserPage";

export const user = {
  name: "User",
  page: {
    icon: User,
    view: ({ app, active }) => (
      <UserPage
        active={active ?? true}
        onAccountChange={() => app.tell("accountsChanged", undefined)}
        onZobristChange={() => app.tell("zobristAccountChanged", undefined)}
      />
    ),
  },
  hears: { connectAccount: (_, app) => app.showPage() },
} as const satisfies Component;
