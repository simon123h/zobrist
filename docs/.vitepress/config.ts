import { defineConfig } from "vitepress";

const description =
  "How to install and use Zobrist, a chess database for Windows, Mac and Linux.";

export default defineConfig({
  title: "Zobrist",
  description,
  lang: "en",
  outDir: "../target/docs",
  cacheDir: "../target/docs-cache",
  sitemap: { hostname: "https://docs.zobrist.app" },
  head: [["link", { rel: "icon", type: "image/svg+xml", href: "/logo.svg" }]],
  themeConfig: {
    logo: "/logo.svg",
    nav: [
      { text: "Install", link: "/install" },
      { text: "First game", link: "/first-game" },
      {
        text: "Guide",
        items: [
          { text: "Databases", link: "/databases" },
          { text: "Engines", link: "/engines" },
          { text: "My games", link: "/my-games" },
          { text: "Openings", link: "/repertoire" },
          { text: "Settings", link: "/settings" },
        ],
      },
      { text: "Changelog", link: "/changelog" },
    ],
    sidebar: [
      {
        text: "Get started",
        items: [
          { text: "Install Zobrist", link: "/install" },
          { text: "Open your first game", link: "/first-game" },
        ],
      },
      {
        text: "Your games",
        items: [
          { text: "Keep games in a database", link: "/databases" },
          { text: "Analyse with an engine", link: "/engines" },
          { text: "Learn from your own games", link: "/my-games" },
          { text: "Train your openings", link: "/repertoire" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Settings and shortcuts", link: "/settings" },
          { text: "Changelog", link: "/changelog" },
        ],
      },
    ],
    socialLinks: [
      { icon: "github", link: "https://github.com/echo8134/zobrist" },
    ],
    footer: {
      message:
        'Zobrist is free software under the <a href="https://github.com/echo8134/zobrist/blob/main/LICENSE">GNU General Public License</a>.',
    },
    // The index lies on the site itself, so a search sends nothing to another service.
    search: { provider: "local" },
  },
});
