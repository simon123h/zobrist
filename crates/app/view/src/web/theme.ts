import { startTheme } from "../frame/Theme";

const key = "zobrist.theme";

/** Call this before the first render. Earlier versions of the web app stored other names. */
export function startWebTheme() {
  try {
    const name = window.localStorage.getItem(key);
    if (name === "Light" || name === "Dark")
      window.localStorage.setItem(key, name.toLowerCase());
  } catch {
    // Without storage there is no earlier choice.
  }
  startTheme({ followSystem: true });
}
