import "@fontsource-variable/inter";
import "../design.css";
import "../themes.css";
import "./phone.css";
import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BoardSettingsProvider } from "../board/BoardSettings";
import { Phone } from "./Phone";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("phone.html has no element with the id root");
}
createRoot(root).render(
  <StrictMode>
    <Suspense>
      <BoardSettingsProvider>
        <Phone />
      </BoardSettingsProvider>
    </Suspense>
  </StrictMode>,
);
