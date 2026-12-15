import { Trans } from "@lingui/react/macro";
import { Lamp } from "@lkup/ui";
import type { ReactNode } from "react";
import { LanguageSwitch } from "./LanguageSwitch.tsx";

/** Minimal frame for the public `/report` page: no navigation, one narrow column. */
export function ReportLayout({ children }: { children: ReactNode }) {
  return (
    <div className="report-layout">
      <header className="report-layout__top on-board">
        <div className="report-layout__rail ui-wrap">
          <span className="brand">
            <Lamp state="run" />
            <span className="brand__name">LineKeeper Up</span>
            <span className="brand__by">
              <Trans>by LineKeeper</Trans>
            </span>
          </span>
          <LanguageSwitch />
        </div>
      </header>
      <main id="main" className="report-layout__main ui-wrap">
        {children}
      </main>
    </div>
  );
}
