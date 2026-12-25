import { readFileSync } from "node:fs";
import { createMarkdownRenderer, defineLoader } from "vitepress";

declare const data: Record<string, string>;
export { data };

/** The list of changes of each version, as release-plz writes it into CHANGELOG.md. */
export default defineLoader({
  watch: ["../CHANGELOG.md"],
  async load([file]) {
    const markdown = await createMarkdownRenderer(".");
    // One rendering for the whole file, because it numbers the headings that several versions share.
    const [, ...versions] = markdown
      .render(readFileSync(file, "utf8"))
      .split("<h2 ");
    return Object.fromEntries(
      versions.map((version) => {
        const [heading, changes] = version.split("</h2>");
        return [/>(\d+\.\d+\.\d+)</.exec(heading)?.[1] ?? "unreleased", changes];
      }),
    );
  },
});
