import type { ComponentProps } from "react";
import { BoardSettingsForm } from "../board/BoardSettings";
import type { Site } from "../component";
import { SettingsCategories } from "../frame/SettingsCategories";
import { ThemeSettings } from "../frame/Theme";
import { Page } from "./Databases";
import styles from "./Phone.module.css";

const { account, flush } = styles;

/** The pages that the frame of the desktop lists in its icon bar, and Settings, in one page. */
export function AccountPage({
  site: { pages, settings },
  back,
}: {
  site: NonNullable<ComponentProps<typeof Site>["value"]>;
  back: () => void;
}) {
  const { User, Feedback, Administration } = pages;
  return (
    <Page title="Account" back={back}>
      <div className={account}>
        <SettingsCategories
          controls={{
            User: <div className={flush}>{User}</div>,
            Feedback: <div className={flush}>{Feedback}</div>,
            "Board appearance": <BoardSettingsForm moveHints={false} />,
            Theme: <ThemeSettings />,
            ...settings,
            ...(Administration
              ? {
                  Administration: <div className={flush}>{Administration}</div>,
                }
              : {}),
          }}
        />
      </div>
    </Page>
  );
}
