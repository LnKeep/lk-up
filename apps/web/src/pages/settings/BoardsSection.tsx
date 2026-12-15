// The «Wall boards» block of Settings → Devices (contracts §160.6): a board is a screen on the shop
// floor with no sign-in (`/board`), opened with the address made here. The address holds a token that
// the server keeps only as a hash, so it is shown exactly once, right after **Add a board**, with
// **Copy**; afterwards the list shows only the board's name, site, hint and when a screen last asked.
// **Revoke** is immediate: the screen's next refresh says "not authorised". All of it needs the
// server (nothing is in the replica), so offline the block says so; a server that does not know the
// route (older than this build) leaves the block out.

import "./lk-devices.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { type BoardInfo, type MadeBoard, useAdminApi } from "../../lib/admin.ts";
import { type BoardState, boardState } from "../../lib/board.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { isSyncError } from "../../sync/transport.ts";
import { copyText } from "./ApiMcpBlock.tsx";
import { AdminTable, formatDateTime, useAdminErrorText } from "./shared.tsx";

export function BoardsSection({ sites }: { sites: Array<{ id: string; name: string }> }) {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const online = useOnline();
  const describe = useAdminErrorText();
  const nameId = useId();
  const siteId = useId();
  const urlId = useId();
  const [boards, setBoards] = useState<BoardInfo[] | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [site, setSite] = useState("");
  const [made, setMade] = useState<MadeBoard | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<BoardInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setBoards(await api.listBoards());
    } catch (e) {
      // A server older than this build does not know the route: the block is left out, not an error.
      if (isSyncError(e) && e.status === 404) setUnknown(true);
      else setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    if (online) void load();
  }, [online, load]);

  if (unknown) return null;

  function openAdd(): void {
    setName("");
    setSite(sites.length === 1 ? (sites[0]?.id ?? "") : "");
    setError(null);
    setAdding(true);
  }

  async function add(e?: FormEvent): Promise<void> {
    e?.preventDefault();
    const trimmed = name.trim();
    if (busy || trimmed === "" || site === "") return;
    setBusy(true);
    setError(null);
    try {
      setMade(await api.createBoard({ site_id: site, name: trimmed }));
      setCopied(false);
      setAdding(false);
      await load();
    } catch (err) {
      setAdding(false);
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(board: BoardInfo): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.revokeBoard(board.id);
      setRevoking(null);
      await load();
    } catch (err) {
      setRevoking(null);
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }

  const now = Date.now();
  const stateLabels: Record<BoardState, [string, "run" | "warn" | "stop"]> = {
    waiting: [t`Waiting for a screen`, "warn"],
    connected: [t`Connected`, "run"],
    silent: [t`Not heard from lately`, "warn"],
    revoked: [t`Revoked`, "stop"],
  };

  return (
    <section className="settings__section" aria-labelledby="boards-title" data-testid="boards">
      <div className="settings__section-head">
        <h2 id="boards-title" className="settings__title">
          <Trans>Wall boards</Trans>
        </h2>
      </div>
      <p className="ui-muted settings__note">
        <Trans>
          A board is a screen on the shop floor with no sign-in: the machines that are down, the
          open work orders and the new requests of one site, large, refreshed every 30 seconds.
          Anyone who has its address, or the screen, can see that list, so give it to the screen
          only.
        </Trans>
      </p>
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {!online ? (
        <p className="ui-muted settings__note" role="status" data-testid="boards-offline">
          <Trans>Boards need the server.</Trans>
        </p>
      ) : (
        <>
          {made ? (
            <div className="settings__panel" data-testid="board-issued">
              <Field
                label={t`Address for the screen`}
                htmlFor={urlId}
                hint={t`Open it once on the screen. It is not shown again — make a new board if you lose it.`}
              >
                <Input
                  id={urlId}
                  readOnly
                  value={made.url}
                  onFocus={(e) => e.currentTarget.select()}
                  data-testid="board-url"
                />
              </Field>
              <p>
                <Button
                  variant="primary"
                  onClick={() => void copyText(made.url).then(setCopied)}
                  data-testid="board-copy"
                >
                  {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
                </Button>{" "}
                <Button onClick={() => setMade(null)} data-testid="board-done">
                  <Trans>Done</Trans>
                </Button>
              </p>
            </div>
          ) : null}
          <AdminTable
            caption={t`Wall boards`}
            empty={
              boards === null && !error ? (
                t`Loading…`
              ) : (
                <span data-testid="boards-empty">
                  <Trans>No boards yet.</Trans>
                </span>
              )
            }
            rows={boards ?? []}
            rowKey={(r) => r.id}
            columns={[
              {
                key: "name",
                header: t`Name`,
                render: (r) => (
                  <span data-testid="board-row" data-state={boardState(r, now)} data-id={r.id}>
                    <strong>{r.name}</strong>
                    <span className="ui-mono lk-devices__sub ui-muted">{`lkboard_${r.hint}…`}</span>
                  </span>
                ),
              },
              {
                key: "site",
                header: t`Site`,
                render: (r) => r.site_name ?? r.site_id,
              },
              {
                key: "contact",
                header: t`Last contact`,
                render: (r) =>
                  r.last_seen_at === null
                    ? t`No contact yet`
                    : formatDateTime(r.last_seen_at, i18n.locale),
              },
              {
                key: "state",
                header: t`State`,
                phone: "meta",
                render: (r) => {
                  const [label, tone] = stateLabels[boardState(r, now)];
                  return <StatusBadge tone={tone}>{label}</StatusBadge>;
                },
              },
              {
                key: "actions",
                header: t`Actions`,
                actions: true,
                align: "end",
                render: (r) =>
                  r.revoked_at === null ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => setRevoking(r)}
                      data-testid="board-revoke"
                    >
                      <Trans>Revoke</Trans>
                    </Button>
                  ) : null,
              },
            ]}
          />
          <p>
            <Button onClick={openAdd} disabled={busy || sites.length === 0} data-testid="board-add">
              <Trans>Add a board</Trans>
            </Button>
          </p>
        </>
      )}
      {adding ? (
        <Dialog
          title={t`Add a board`}
          closeLabel={t`Cancel`}
          onClose={() => setAdding(false)}
          busy={busy}
          data-testid="board-add-dialog"
          actions={
            <>
              <Button
                variant="primary"
                disabled={busy || name.trim() === "" || site === ""}
                onClick={() => void add()}
                data-testid="board-add-confirm"
              >
                <Trans>Add a board</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setAdding(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form onSubmit={(e) => void add(e)}>
            <Field label={t`Name`} htmlFor={nameId} hint={t`For example “Hall A wall”.`}>
              <Input
                id={nameId}
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                data-testid="board-name"
              />
            </Field>
            <Field label={t`Site`} htmlFor={siteId}>
              <Select
                id={siteId}
                value={site}
                onChange={(e) => setSite(e.target.value)}
                data-testid="board-site"
              >
                <option value="">{t`Choose a site`}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </Field>
          </form>
        </Dialog>
      ) : null}
      {revoking ? (
        <Dialog
          title={t`Revoke “${revoking.name}”?`}
          closeLabel={t`Cancel`}
          onClose={() => setRevoking(null)}
          busy={busy}
          data-testid="board-revoke-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void revoke(revoking)}
                data-testid="board-revoke-confirm"
              >
                <Trans>Revoke</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setRevoking(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The screen shows “not authorised” at its next refresh. To use it again, add a board
              and open the new address on it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
