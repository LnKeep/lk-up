import type { HTMLAttributes } from "react";
import { cx } from "../cx.ts";
import "./Lamp.css";

export type LampState = "run" | "stop" | "warn";

export interface LampProps extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  /** run = green, stop = red, warn = amber. */
  state: LampState;
  /** A lit lamp glows in its hue; a dim one is relief grey without a glow. Default: lit. */
  lit?: boolean;
  /** Blink (dead panel). Stops under reduced motion. */
  blink?: boolean;
  /** Accessible name. Without it the lamp is decorative and hidden from assistive tech. */
  label?: string;
}

/** A 10px andon lamp. Put it before the state word: `<Lamp state="run" /> RUNNING`. */
export function Lamp({ state, lit = true, blink = false, label, className, ...rest }: LampProps) {
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  return (
    <i
      className={cx(
        "ui-lamp",
        `ui-lamp--${state}`,
        lit ? "ui-lamp--lit" : "ui-lamp--dim",
        blink && "ui-lamp--blink",
        className,
      )}
      data-state={state}
      data-lit={lit ? "true" : "false"}
      {...a11y}
      {...rest}
    />
  );
}
