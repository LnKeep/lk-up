// The Views menu of a list (contracts §56, decision 8): the built-in views of the list, then the
// person's saved ones in their order — each applies its query to the URL — and Save view…, with
// rename, delete and move up / down on the saved ones. Saved views are synced per person: their
// owner sees them on every device, offline too, and nobody else ever receives them.

import { Trans, useLingui } from "@lingui/react/macro";
import type { SavedViewList } from "@lkup/schema";
import { Button, Dialog, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import {
  type ListQuery,
  parseListQuery,
  type QuerySpec,
  serializeListQuery,
} from "../../lib/list-query.ts";
import {
  createViewWrite,
  nextPosition,
  reorderWrites,
  type SavedView,
  saveProblem,
  useSavedViews,
} from "../../lib/saved-views.ts";
import { useSync } from "../../sync/context.tsx";
import { ListPopover } from "./FilterPanel.tsx";
import type { BuiltInView } from "./types.ts";

type DialogState =
  | { kind: "save" }
  | { kind: "rename"; view: SavedView }
  | { kind: "delete"; view: SavedView };

/** The name of the view the list shows now (a built-in first), or null. */
export function activeViewName(
  current: string,
  builtIns: readonly BuiltInView[],
  views: readonly SavedView[],
  spec: QuerySpec,
): string | null {
  const norm = (q: string) => serializeListQuery(parseListQuery(q, spec), spec);
  return (
    builtIns.find((v) => norm(v.query) === current)?.name ??
    views.find((v) => norm(v.query) === current)?.name ??
    null
  );
}

export function ViewsMenu({
  list,
  spec,
  query,
  builtIns,
  onApply,
}: {
  list: SavedViewList;
  spec: QuerySpec;
  query: ListQuery;
  builtIns: readonly BuiltInView[];
  onApply: (next: ListQuery) => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const views = useSavedViews(list);
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameId = useId();
  const current = serializeListQuery(query, spec);
  const active = activeViewName(current, builtIns, views, spec);
  const norm = (q: string) => serializeListQuery(parseListQuery(q, spec), spec);

  const apply = (q: string) => {
    onApply(parseListQuery(q, spec));
    setOpen(false);
  };
  const openDialog = (next: DialogState) => {
    setOpen(false);
    setProblem(null);
    setName(next.kind === "rename" ? next.view.name : "");
    setDialog(next);
  };
  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      setDialog(null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!dialog || dialog.kind === "delete") return;
    const why = saveProblem(name, dialog.kind === "save" ? current : dialog.view.query);
    if (why === "name") {
      setProblem(t`Give the view a name.`);
      return;
    }
    if (why === "long") {
      setProblem(t`These filters are too long to save as a view.`);
      return;
    }
    const personId = sync.personId;
    if (!personId) return;
    if (dialog.kind === "save") {
      await run(() =>
        sync.write(createViewWrite(personId, list, name, current, nextPosition(views))),
      );
    } else {
      const view = dialog.view;
      await run(() =>
        sync.write({
          entity: "saved_view",
          entity_id: view.id,
          kind: "update",
          payload: { name: name.trim().replace(/\s+/g, " ") },
        }),
      );
    }
  }
  const move = (view: SavedView, delta: -1 | 1) => {
    const writes = reorderWrites(views, view.id, delta);
    // One unit: the renumbered positions land together or not at all (contracts §56).
    if (writes.length > 0) void sync.writeMany(writes);
  };

  return (
    <div className="list-views">
      <Button
        size="sm"
        className="list-bar__views"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
      >
        <Trans>Views</Trans>
      </Button>
      {active ? (
        <span className="list-views__active" data-testid="active-view">
          {active}
        </span>
      ) : null}
      {open ? (
        <ListPopover
          label={t`Views`}
          title={<Trans>Views</Trans>}
          onClose={() => setOpen(false)}
          testId="views-panel"
          footer={
            <Button size="sm" variant="primary" onClick={() => openDialog({ kind: "save" })}>
              <Trans>Save view…</Trans>
            </Button>
          }
        >
          {builtIns.length > 0 ? (
            <ul className="list-views__list" aria-label={t`Built-in views`}>
              {builtIns.map((v) => (
                <li key={v.id}>
                  <button
                    type="button"
                    className="list-views__apply"
                    aria-pressed={norm(v.query) === current}
                    onClick={() => apply(v.query)}
                  >
                    {v.name}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <h3 className="list-views__heading">
            <Trans>Saved views</Trans>
          </h3>
          {views.length === 0 ? (
            <p className="ui-muted list-views__empty">
              <Trans>Save the filters you use often; they follow you to every device.</Trans>
            </p>
          ) : (
            <ul className="list-views__list" aria-label={t`Saved views`} data-testid="saved-views">
              {views.map((v, index) => {
                const viewName = v.name;
                return (
                  <li key={v.id} className="list-views__row" data-view={v.id}>
                    <button
                      type="button"
                      className="list-views__apply"
                      aria-pressed={norm(v.query) === current}
                      onClick={() => apply(v.query)}
                    >
                      {v.name}
                    </button>
                    <span className="list-views__tools">
                      <button
                        type="button"
                        className="list-views__tool"
                        aria-label={t`Move ${viewName} up`}
                        disabled={index === 0}
                        onClick={() => move(v, -1)}
                      >
                        <span aria-hidden="true">↑</span>
                      </button>
                      <button
                        type="button"
                        className="list-views__tool"
                        aria-label={t`Move ${viewName} down`}
                        disabled={index === views.length - 1}
                        onClick={() => move(v, 1)}
                      >
                        <span aria-hidden="true">↓</span>
                      </button>
                      <button
                        type="button"
                        className="list-views__tool"
                        aria-label={t`Rename ${viewName}`}
                        onClick={() => openDialog({ kind: "rename", view: v })}
                      >
                        <Trans>Rename</Trans>
                      </button>
                      <button
                        type="button"
                        className="list-views__tool"
                        aria-label={t`Delete ${viewName}`}
                        onClick={() => openDialog({ kind: "delete", view: v })}
                      >
                        <Trans>Delete</Trans>
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </ListPopover>
      ) : null}
      {dialog?.kind === "delete" ? (
        <Dialog
          title={<Trans>Delete the view “{dialog.view.name}”?</Trans>}
          closeLabel={t`Cancel`}
          busy={busy}
          onClose={() => setDialog(null)}
          data-testid="view-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    sync.write({
                      entity: "saved_view",
                      entity_id: dialog.view.id,
                      kind: "delete",
                      payload: {},
                    }),
                  )
                }
              >
                <Trans>Delete view</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDialog(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>The filters stay on the list; only the saved view goes, on every device.</Trans>
          </p>
          {problem ? (
            <p className="ui-field__error" role="alert">
              {problem}
            </p>
          ) : null}
        </Dialog>
      ) : dialog ? (
        <Dialog
          title={dialog.kind === "save" ? <Trans>Save view</Trans> : <Trans>Rename view</Trans>}
          closeLabel={t`Cancel`}
          busy={busy}
          onClose={() => setDialog(null)}
          data-testid="view-dialog"
          actions={
            <>
              <Button type="submit" form={`${nameId}-form`} variant="primary" disabled={busy}>
                {dialog.kind === "save" ? <Trans>Save</Trans> : <Trans>Rename</Trans>}
              </Button>
              <Button disabled={busy} onClick={() => setDialog(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form id={`${nameId}-form`} onSubmit={(e) => void submit(e)} aria-label={t`View name`}>
            <Field label={t`Name`} htmlFor={nameId} error={problem ?? undefined}>
              <Input
                id={nameId}
                value={name}
                maxLength={60}
                autoComplete="off"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
          </form>
        </Dialog>
      ) : null}
    </div>
  );
}
