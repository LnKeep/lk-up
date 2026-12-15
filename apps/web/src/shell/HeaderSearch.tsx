// The search field of the desktop header (contracts §42): typing and Enter open `/search?q=`,
// which answers from the replica — offline too. Phones reach the same page from the top of More;
// the field is hidden there by the shell's CSS.

import { useLingui } from "@lingui/react/macro";
import { type FormEvent, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";

export function HeaderSearch() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const location = useLocation();
  const [value, setValue] = useState("");

  // The field mirrors the page's query while on /search and clears when leaving it.
  useEffect(() => {
    if (location.pathname === "/search") {
      setValue(new URLSearchParams(location.search).get("q") ?? "");
    } else setValue("");
  }, [location.pathname, location.search]);

  function submit(event: FormEvent): void {
    event.preventDefault();
    const q = value.trim();
    if (q === "") return;
    navigate(`/search?q=${encodeURIComponent(q)}`);
  }

  return (
    <search className="header-search" aria-label={t`Search everything`}>
      <form onSubmit={submit}>
        <input
          type="search"
          className="ui-control ui-input header-search__input"
          aria-label={t`Find anything`}
          placeholder={t`Search assets, work orders, parts…`}
          value={value}
          autoComplete="off"
          onChange={(e) => setValue(e.target.value)}
          data-testid="header-search"
        />
      </form>
    </search>
  );
}
