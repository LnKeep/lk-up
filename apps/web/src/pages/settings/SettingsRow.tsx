// One row of the Settings list (contracts §185.1): a 56 px link with the title, the description as a
// second line (a phone hides it; the search still reads it), the current value muted at the end and
// «›». A row that holds a control (Language) has no link: the control stands in place of the value.

import type { ReactNode } from "react";
import { Link } from "react-router";
import "./SettingsRow.css";

export interface SettingsRowProps {
  /** Where the row goes; a row with `children` has none. */
  to?: string;
  title: ReactNode;
  description?: ReactNode;
  /** What is set now, muted at the end of the row. */
  value?: ReactNode;
  testId?: string;
  /** A control in place of the link's value and «›». */
  children?: ReactNode;
}

export function SettingsRow({ to, title, description, value, testId, children }: SettingsRowProps) {
  const text = (
    <span className="settings-row__text">
      <span className="settings-row__title">{title}</span>
      {description ? <span className="settings-row__desc">{description}</span> : null}
    </span>
  );
  if (children !== undefined && children !== null) {
    return (
      <div className="settings-row" data-testid={testId}>
        {text}
        <span className="settings-row__control">{children}</span>
      </div>
    );
  }
  if (to === undefined) {
    return (
      <div className="settings-row" data-testid={testId}>
        {text}
        {value ? <span className="settings-row__value">{value}</span> : null}
      </div>
    );
  }
  return (
    <Link to={to} className="settings-row settings-row--link" data-testid={testId}>
      {text}
      {value ? <span className="settings-row__value">{value}</span> : null}
      <span className="settings-row__chev" aria-hidden="true">
        ›
      </span>
    </Link>
  );
}
