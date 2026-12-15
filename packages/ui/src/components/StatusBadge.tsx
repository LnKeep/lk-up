import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "../cx.ts";
import { Lamp, type LampState } from "./Lamp.tsx";
import "./StatusBadge.css";

export type StatusTone = LampState | "neutral";

export interface StatusBadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  /** run / stop / warn color the word with the `*-text` token; neutral is an unlit lamp and ink. */
  tone?: StatusTone;
  children: ReactNode;
}

/** A lamp followed by a state word, e.g. `<StatusBadge tone="run">Running</StatusBadge>`. */
export function StatusBadge({ tone = "neutral", className, children, ...rest }: StatusBadgeProps) {
  return (
    <span className={cx("ui-badge", `ui-badge--${tone}`, className)} data-tone={tone} {...rest}>
      <Lamp state={tone === "neutral" ? "run" : tone} lit={tone !== "neutral"} />
      <span className="ui-badge__text">{children}</span>
    </span>
  );
}
