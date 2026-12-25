import { browser, expect } from "@wdio/globals";
import { nativeKey } from "./native-key";

const entry = (name: string) => browser.$("nav").$(`aria/${name}`);
const onPage = (control: string) => browser.$("main:not([hidden])").$(control);
const message = () => onPage("textarea:not([readonly])");
const preview = () => onPage("textarea[readonly]");
const stepsChoice = () => onPage('input[id$="-steps"]');
const button = (name: string) => onPage(`button=${name}`);
const copyStatus = () => onPage('[role="status"]');
const recordedSteps = () => onPage("details");
const recordedLines = () =>
  browser
    .$("main:not([hidden])")
    .$$("details li")
    .map((line) => line.getText());
const otherFeedbackTab = () =>
  browser.$(
    'header [role="tab"][aria-label="Feedback"][aria-selected="false"]',
  );

async function openPage(name: string) {
  await entry(name).click();
  await expect(onPage("h1")).toHaveText(name);
}

async function expectIndicator() {
  await expect(entry("Feedback")).toHaveAttribute(
    "aria-description",
    "Recording steps",
  );
  expect(await entry("Feedback").getComputedLabel()).toBe("Feedback");
  expect(
    await browser.execute(
      `return getComputedStyle(document.querySelector('nav [aria-label="Feedback"]'), "::after").width;`,
    ),
  ).toBe("7px");
}

async function pressEnterOn(control: ReturnType<typeof onPage>) {
  await browser.execute("arguments[0].focus()", await control.getElement());
  await expect(control).toBeFocused();
  nativeKey("enter");
}

// WebKit lets a page write to the clipboard only after a real key or click.
async function copyWithKeyboard() {
  const copy = button("Copy feedback");
  await expect(copy).toBeEnabled();
  await pressEnterOn(copy);
  await expect(copyStatus()).toHaveText(
    "Copied to your clipboard. Paste it where you want to share it.",
  );
}

describe("feedback steps", () => {
  it("lists the recorded steps without a message, during the recording and after it", async () => {
    await openPage("Feedback");
    await expect(message()).toHaveValue("");
    await expect(recordedSteps()).not.toExist();
    await button("Record steps").click();
    await expect(button("Stop recording")).toBeDisplayed();
    await expect(recordedSteps()).not.toExist();
    await openPage("Files");
    await openPage("Feedback");

    await expect(recordedSteps()).not.toHaveAttribute("open");
    await expect(onPage("summary")).toHaveText("Recorded steps");
    await pressEnterOn(onPage("summary"));
    await expect(recordedSteps()).toHaveAttribute("open");
    await expect(onPage("details li")).toBeDisplayed();
    expect(await recordedLines()).toEqual(["1. Opened Files"]);
    await openPage("Tactics");
    await openPage("Settings");
    await openPage("Feedback");
    expect(await recordedLines()).toEqual([
      "1. Opened Files",
      "2. Opened Settings",
    ]);

    await button("Stop recording").click();
    await expect(stepsChoice()).not.toBeSelected();
    expect(await recordedLines()).toEqual([
      "1. Opened Files",
      "2. Opened Settings",
    ]);
    await expect(message()).toHaveValue("");
    await expect(preview()).toHaveValue("");
    await expect(button("Copy feedback")).toBeDisabled();

    await pressEnterOn(button("Clear steps"));
    await expect(recordedSteps()).not.toExist();
    await expect(button("Clear steps")).not.toExist();
    await expect(button("Record steps")).toBeFocused();
  });

  it("records visits between start and stop and copies them only after a choice", async () => {
    await openPage("Settings");
    await openPage("Feedback");
    await message().setValue("Example problem.");
    await expect(entry("Feedback")).not.toHaveAttribute("aria-description");
    await expect(stepsChoice()).not.toExist();
    await expect(button("Clear steps")).not.toExist();

    await button("Record steps").click();
    await expectIndicator();
    await openPage("Files");
    await openPage("Tactics");
    await browser.$("header").$("aria/New board").click();
    await expect(browser.$("main[data-game] cg-board")).toBeDisplayed();
    await browser.$("header").$("aria/Collapse the icon bar").click();
    await expect(entry("Feedback")).toHaveAttribute("title", "Feedback");
    await expectIndicator();
    await browser.$("header").$("aria/Open the icon bar").click();
    await openPage("Settings");
    await openPage("Feedback");
    await expect(stepsChoice()).not.toExist();
    await expect(preview()).toHaveValue("Example problem.");

    await button("Stop recording").click();
    await expect(entry("Feedback")).not.toHaveAttribute("aria-description");
    await openPage("Files");
    await openPage("Feedback");
    await expect(stepsChoice()).not.toBeSelected();
    await expect(preview()).toHaveValue("Example problem.");

    await stepsChoice().click();
    await expect(stepsChoice()).toBeSelected();
    const report =
      "Example problem.\n\nRecorded steps\n1. Opened Files\n2. Opened a board\n3. Opened Settings";
    await expect(preview()).toHaveValue(report);
    await copyWithKeyboard();

    await browser.execute(
      "arguments[0].focus(); arguments[0].select()",
      await message().getElement(),
    );
    await expect(message()).toBeFocused();
    nativeKey("paste");
    await expect(message()).toHaveValue(report);
    await expect(copyStatus()).toHaveText("");
  });

  it("clears the steps in every Feedback tab and starts again without them", async () => {
    await openPage("Feedback");
    await message().setValue("First example.");
    await button("Record steps").click();
    await expect(preview()).toHaveValue("First example.");
    await openPage("Files");
    await openPage("Feedback");
    await button("Stop recording").click();
    await expect(stepsChoice()).not.toBeSelected();
    await stepsChoice().click();
    await expect(preview()).toHaveValue(
      "First example.\n\nRecorded steps\n1. Opened Files",
    );
    await copyWithKeyboard();

    await browser.execute(
      'arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));',
      await entry("Feedback").getElement(),
    );
    await otherFeedbackTab().click();
    await expect(message()).toHaveValue("");
    await message().setValue("Second example.");
    await expect(stepsChoice()).not.toBeSelected();
    await expect(preview()).toHaveValue("Second example.");
    await button("Clear steps").click();
    await expect(stepsChoice()).not.toExist();
    await expect(button("Clear steps")).not.toExist();
    await expect(button("Record steps")).toBeFocused();

    await otherFeedbackTab().click();
    await expect(message()).toHaveValue("First example.");
    await expect(preview()).toHaveValue("First example.");
    await expect(stepsChoice()).not.toExist();
    await expect(copyStatus()).toHaveText("");

    await button("Record steps").click();
    await openPage("Settings");
    // The preview tab now shows Settings, so the entry returns to the second Feedback tab.
    await openPage("Feedback");
    await expect(message()).toHaveValue("Second example.");
    await button("Stop recording").click();
    await expect(stepsChoice()).not.toBeSelected();
    await stepsChoice().click();
    await expect(preview()).toHaveValue(
      "Second example.\n\nRecorded steps\n1. Opened Settings",
    );
  });
});
