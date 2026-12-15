import type { ReactNode } from "react";
import { cx } from "../cx.ts";
import "./EmptyState.css";

export interface EmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  /** A button or link. */
  action?: ReactNode;
  className?: string;
}

/** A hairline cell that says the list is empty and what to do about it. */
export function EmptyState({ title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cx("ui-empty", className)}>
      <div className="ui-empty__title">{title}</div>
      {description ? <p className="ui-empty__desc">{description}</p> : null}
      {action ? <div className="ui-empty__action">{action}</div> : null}
    </div>
  );
}
