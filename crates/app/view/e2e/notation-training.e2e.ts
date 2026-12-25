import { browser, expect } from "@wdio/globals";
import { chooseBoardTool, expectMove, play, rightClick } from "./board";
import { nativeClick } from "./native-pointer";
import { tile } from "./tiles";

const notation = () => tile("Notation");
const move = (text: string) => notation().$("ol").$(`button=${text}`);
const control = (label: string) =>
  notation().$("fieldset").$(`button=${label}`);

describe("training and variation display", () => {
  it("previews one move without walking the board and restores variation tools", async () => {
    await browser.switchToWindow("main");
    await browser.$("header").$("aria/New board").click();
    await play(browser, "e2", "e4", "e4");
    await play(browser, "e7", "e5", "e5");
    await play(browser, "g1", "f3", "Nf3");
    await move("e4").click();
    await expectMove(browser, "e4");
    await play(browser, "c7", "c5", "c5");
    await chooseBoardTool("View", "Fold variations");
    await expectMove(browser, "c5");
    await browser.keys("ArrowLeft");
    await expectMove(browser, "e4");
    await expect(move("c5")).not.toExist();
    await move("+1").click();
    await expect(move("c5")).toBeDisplayed();
    await chooseBoardTool("Training", "Hide the next moves");
    await expect(move("c5")).not.toExist();
    await expect(move("e5")).not.toExist();
    await control("Reveal next").click();
    await expect(move("e5")).toBeDisplayed();
    await expect(move("Nf3")).not.toExist();
    await expectMove(browser, "e4");
    await browser.keys("ArrowRight");
    await expectMove(browser, "e5");
    await expect(control("Reveal next")).toBeDisplayed();
    await expect(move("Nf3")).not.toExist();
    await control("Exit training").click();
    await expect(notation().$("fieldset")).not.toExist();
    await expect(move("Nf3")).toBeDisplayed();
    await rightClick(move("c5"));
    const menu = browser.$('[role="menu"][aria-label="Move tools"]');
    await expect(menu.$("aria/Promote variation")).toBeEnabled();
    await expect(menu.$("aria/Comment before")).toBeEnabled();
    await expect(menu.$("aria/Comment after")).toBeEnabled();
    await browser.keys("Escape");
    await expect(menu).not.toExist();
    await expectMove(browser, "e5");
  });

  it("writes on both sides of c5 while e5 stays selected", async () => {
    const editor = notation().$("textarea");
    await rightClick(move("c5"));
    await browser.$("aria/Comment before").click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveAttribute(
      "aria-label",
      "Comment before 1... c5",
    );
    await editor.setValue("Consider c5!?");
    await browser.keys("Enter");
    await expect(editor).not.toExist();
    await expectMove(browser, "e5");
    await rightClick(move("c5"));
    await browser.$("aria/Comment after").click();
    await expect(editor).toHaveValue("");
    await editor.setValue("Sicilian.");
    await browser.keys("Enter");
    await expect(editor).not.toExist();
    await expectMove(browser, "e5");
    const line = notation().$("ol ol");
    await expect(line.$("span=Consider c5!?")).toBeDisplayed();
    await expect(line.$("span=Sicilian.")).toBeDisplayed();
    await chooseBoardTool("View", "Fold variations");
    await browser.keys(["Control", "z"]);
    await expect(line.$("span=Sicilian.")).not.toExist();
    await expect(line.$("span=Consider c5!?")).toBeDisplayed();
    await browser.keys(["Control", "y"]);
    await expect(line.$("span=Sicilian.")).toBeDisplayed();
    await expectMove(browser, "e5");
  });

  it("restores the comment selection when cancelling a mouse close", async () => {
    const editor = notation().$("textarea");
    const active = 'header button[data-board-tab][aria-selected="true"]';
    await browser.keys("c");
    await editor.setValue("A plan");
    for (const middle of [true, false]) {
      await browser.execute(
        "arguments[0].setSelectionRange(2, 6)",
        await editor.getElement(),
      );
      if (middle) await nativeClick(browser, browser.$(active), "middle");
      else await nativeClick(browser, browser.$(`${active} + button`));
      const cancel = () =>
        browser.$('dialog[aria-labelledby="close-message"]').$("button=Cancel");
      await expect(cancel()).toBeDisplayed();
      await expect(editor).not.toBeFocused();
      // The driver's click moves the focus to the button afterwards, and the focus is lost when the button goes.
      await nativeClick(browser, cancel());
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue("A plan");
      expect(
        await browser.execute(
          "return [arguments[0].selectionStart, arguments[0].selectionEnd]",
          await editor.getElement(),
        ),
      ).toEqual([2, 6]);
    }
    await browser.keys("Escape");
    await expect(editor).not.toExist();
  });

  it("uses C and Shift+C on the current move and leaves plain keys to the field", async () => {
    const editor = notation().$("textarea");
    await browser.keys("c");
    await expect(editor).toHaveAttribute("aria-label", "Comment after 1... e5");
    await browser.keys("c!?");
    await expect(editor).toHaveValue("c!?");
    await browser.keys("Escape");
    await expect(editor).not.toExist();
    await browser.keys(["Shift", "c"]);
    await expect(editor).toHaveAttribute(
      "aria-label",
      "Comment before 1... e5",
    );
    await browser.keys("Escape");
    await expect(editor).not.toExist();
    await expectMove(browser, "e5");
  });
});
