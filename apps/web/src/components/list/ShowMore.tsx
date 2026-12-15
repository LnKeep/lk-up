// "Show 100 more" under a list that renders its first hundred rows (contracts §56): no
// virtualization dependency; the bar's count always tells the total.

import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { PAGE_SIZE, type Paged } from "./hooks.ts";

export function ShowMore<T>({ paged }: { paged: Paged<T> }) {
  if (paged.remaining <= 0) return null;
  const count = Math.min(PAGE_SIZE, paged.remaining);
  return (
    <p className="list-more">
      <Button onClick={paged.more} data-testid="show-more">
        <Trans>Show {count} more</Trans>
      </Button>
    </p>
  );
}
