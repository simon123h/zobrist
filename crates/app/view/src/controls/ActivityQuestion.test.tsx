import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ActivityQuestion } from "./ActivityQuestion";

const text =
  "If you agree, Zobrist records which pages you open, which buttons you click, what you do in Zobrist Cloud and the topics you ask the Assistant about, together with your account and on every device you sign in on. The administrator uses it to improve Zobrist and to help you when you ask for support, and can see it for 90 days. It never includes your games, openings, files or opponents, or the text of your searches and conversations. You can turn this off at any time, and Zobrist then deletes what it recorded. Please agree only if you are 16 or older.";

test("the question suggests neither answer", () => {
  const page = renderToStaticMarkup(
    <ActivityQuestion share={vi.fn()} decline={vi.fn()} />,
  );
  expect(page).toContain("Help improve Zobrist?");
  expect(page).toContain(`>${text}</p>`);
  expect(page).toContain(
    '<button type="button" class="actionButton">Share</button><button type="button" class="actionButton">Don&#x27;t share</button>',
  );
});
