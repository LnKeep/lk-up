// The avatar menu of the desktop's rail (contracts §182.6, mockup J): the person's initials in a
// disc — the name and «role · site» beside it from 1280 px — open a popover with the personal
// things that used to crowd the rail: My notifications, Appearance, the language, Sign-in security
// (not for operators, as Settings has it), Sync with its one-line state, and Sign out last. A
// phone has the same in the More sheet.

import { useLingui } from "@lingui/react/macro";
import { NavIcon } from "@lkup/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { useSync } from "../sync/context.tsx";
import { LanguageSwitch } from "./LanguageSwitch.tsx";
import { type Me, useMe } from "./me.ts";
import { syncWord } from "./sync-word.ts";

/** The initials disc, or the `people` icon while the replica has no name for the person. */
export function Avatar({ me, className }: { me: Me; className?: string }) {
  return (
    <span className={className ? `avatar ${className}` : "avatar"} aria-hidden="true">
      {me.initials ?? <NavIcon name="people" />}
    </span>
  );
}

export function AvatarMenu({ onSignOut }: { onSignOut: () => void }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const me = useMe();
  const role = me.role;
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // A tap on a link inside the popover navigates, so it closes itself.
  useEffect(() => {
    const el = panel.current;
    if (!open || !el) return;
    const onClick = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest("a")) setOpen(false);
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [open]);

  const who = me.name ?? me.roleWord ?? t`Account`;
  const detail = me.name ? me.detail : me.site;

  return (
    <div className="avatar-menu">
      <button
        ref={button}
        type="button"
        className="avatar-menu__button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t`Account menu`}
        data-testid="avatar-menu"
        onClick={() => setOpen((was) => !was)}
      >
        <Avatar me={me} />
        <span className="avatar-menu__who">
          <b>{who}</b>
          {detail ? <small>{detail}</small> : null}
        </span>
      </button>
      {open ? (
        <>
          {/* A pointer affordance only: Escape closes the popover for the keyboard. */}
          <div
            className="avatar-menu__backdrop"
            aria-hidden="true"
            onClick={() => setOpen(false)}
          />
          <div
            id={panelId}
            ref={panel}
            className="avatar-menu__panel on-board"
            role="dialog"
            aria-label={t`Account menu`}
            data-testid="avatar-menu-panel"
          >
            <div className="avatar-menu__head">
              <Avatar me={me} />
              <span className="avatar-menu__who avatar-menu__who--head">
                <b>{who}</b>
                {detail ? <small>{detail}</small> : null}
              </span>
            </div>
            <Link to="/settings/my-notifications" className="avatar-menu__row">
              <NavIcon name="notifications" />
              <span>{t`My notifications`}</span>
            </Link>
            <Link to="/settings/appearance" className="avatar-menu__row">
              <NavIcon name="appearance" />
              <span>{t`Appearance`}</span>
            </Link>
            <div className="avatar-menu__row avatar-menu__row--lang" data-testid="avatar-language">
              <span>{t`Language`}</span>
              <LanguageSwitch />
            </div>
            {role !== null && role !== "operator" ? (
              <Link
                to="/settings/my-security"
                className="avatar-menu__row"
                data-testid="avatar-security"
              >
                <NavIcon name="trust" />
                <span>{t`Sign-in security`}</span>
              </Link>
            ) : null}
            <Link to="/sync" className="avatar-menu__row" data-testid="avatar-sync">
              <NavIcon name="sync" />
              <span>{t`Sync`}</span>
              <small>{syncWord(sync.state, i18n.locale)}</small>
            </Link>
            <hr className="avatar-menu__rule" />
            <button
              type="button"
              className="avatar-menu__row avatar-menu__row--out"
              data-testid="avatar-sign-out"
              onClick={() => {
                setOpen(false);
                onSignOut();
              }}
            >
              <NavIcon name="sign-out" />
              <span>{t`Sign out`}</span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
