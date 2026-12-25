import "@fontsource-variable/inter";
import "./popup.css";
import { createRoot } from "react-dom/client";
import { Popup } from "./Popup";
import { openPage } from "./page";

/** The part of the interface of browsers for extensions that this one uses. */
declare const chrome: {
  tabs: {
    query(filter: {
      active: true;
      currentWindow: true;
    }): Promise<{ url?: string }[]>;
    create(tab: { url: string }): Promise<unknown>;
    update(tab: { url: string }): Promise<unknown>;
  };
};

const light = window.matchMedia("(prefers-color-scheme: light)");
const follow = () => {
  document.documentElement.setAttribute(
    "data-theme",
    light.matches ? "light" : "dark",
  );
};
follow();
light.addEventListener("change", follow);

const root = document.getElementById("root");
if (!root) throw new Error("Missing root in extension.html");
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
createRoot(root).render(
  <Popup
    page={openPage(tab?.url)}
    open={async (url) => {
      await chrome.tabs.create({ url });
      window.close();
    }}
    openApp={async (url) => {
      // The browser asks before it starts the app. The page of the tab stays where it is.
      await chrome.tabs.update({ url });
      window.close();
    }}
  />,
);
