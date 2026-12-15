// The empty row of a list with a way out (contracts §138.4): the words the page chose, and one
// button — Show all, Reset filters — when the page knows what would bring rows back.

import { Button } from "@lkup/ui";
import type { ReactNode } from "react";

export interface ListEmptyAction {
  label: string;
  onClick: () => void;
  testId?: string;
}

export function ListEmpty({ text, action }: { text: ReactNode; action?: ListEmptyAction }) {
  return (
    <div className="list-empty" data-testid="list-empty">
      <p className="list-empty__text">{text}</p>
      {action ? (
        <Button size="sm" onClick={action.onClick} data-testid={action.testId}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
