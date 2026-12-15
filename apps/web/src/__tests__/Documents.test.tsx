// Documents with revisions on screen (contracts §27): a technician adds a manual with its first
// revision (the append queued with its bytes, then the pointer) and a pinned link; a new revision
// is one append and one update; a pinned manual opens from this device's copy on the work-order
// page while offline, and a missing one says so; online, an opened file is kept as "recent"; the
// prefetcher keeps the pinned current revision and lets an unpinned one go; sign-out empties the
// cache; `/sync` counts what is kept; operators read but do not add.

import { type Op, testkit } from "@lkup/sync";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocPrefetcher } from "../components/DocPrefetcher.tsx";
import { activateLocale } from "../i18n.ts";
import { type DocCache, memoryDocCache, setDocCache } from "../lib/doc-cache.ts";
import { onDocPrefetchRequest } from "../lib/doc-prefetch.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { DocumentDetailPage } from "../pages/DocumentDetailPage.tsx";
import { DocumentNewPage } from "../pages/DocumentNewPage.tsx";
import { DocumentsPage } from "../pages/DocumentsPage.tsx";
import { SyncPage } from "../pages/SyncPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

/** Rendered multi-step flows: generous under a loaded machine (the defaults are 5 s / 1 s). */
const SLOW_MS = 30_000;
configure({ asyncUtilTimeout: 8_000 });

const PDF = "%PDF-1.4 press manual";

function renderAt(rig: Rig, path: string, extra: React.ReactNode = null) {
  return render(
    <rig.App path={path}>
      {extra}
      <Routes>
        <Route path="/documents" element={<DocumentsPage />} />
        <Route path="/documents/new" element={<DocumentNewPage />} />
        <Route path="/documents/:id" element={<DocumentDetailPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/sync" element={<SyncPage />} />
      </Routes>
    </rig.App>,
  );
}

async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function seed(rig: Rig, ops: (system: testkit.TestNode) => Promise<Op[]>): Promise<void> {
  await pushAccepted(rig.authority, rig.stand.system, await ops(rig.stand.system));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function seedAsset(rig: Rig, name = "Press 7", code = "A-0007"): Promise<string> {
  const id = rig.stand.system.newId();
  await seed(rig, async (s) => [
    await s.op("asset", id, "create", { site_id: SITE_1, name, code }),
  ]);
  return id;
}

/** A document with one PDF revision, linked (and maybe pinned) to a record. */
async function seedDocument(
  rig: Rig,
  opts: { title?: string; kind?: string; text?: string; link?: [string, string]; pinned?: boolean },
): Promise<{ doc: string; revision: string; sha: string }> {
  const text = opts.text ?? PDF;
  const sha = await hashOf(text);
  const s = rig.stand.system;
  const doc = s.newId();
  const revision = s.newId();
  await seed(rig, async () => {
    const ops = [
      await s.op("document", doc, "create", {
        site_id: SITE_1,
        title: opts.title ?? "Press manual",
        kind: opts.kind ?? "manual",
      }),
      await s.op("document_revision", revision, "append", {
        document_id: doc,
        blob_sha: sha,
        file_name: "press-manual.pdf",
        mime: "application/pdf",
        size: text.length,
        label: "Rev B",
      }),
      await s.op("document", doc, "update", { current_revision_id: revision }),
    ];
    if (opts.link) {
      ops.push(
        await s.op("document_link", s.newId(), "create", {
          site_id: SITE_1,
          document_id: doc,
          entity: opts.link[0],
          entity_id: opts.link[1],
          pinned: opts.pinned ?? false,
        }),
      );
    }
    return ops;
  });
  return { doc, revision, sha };
}

/** Accepted ops of `entities` in the authority's log, in order: entity, kind, payload keys. */
function accepted(rig: Rig, entities: string[]) {
  return rig.authority.log
    .filter((e) => entities.includes(e.op.entity) && e.receipt.result.status === "accepted")
    .filter((e) => e.op.actor_id === rig.person.actor_id)
    .map((e) => ({ entity: e.op.entity, kind: e.op.kind, payload: e.op.payload }));
}

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

let cache: DocCache;
let urls: string[];

describe("documents (contracts §27)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    cache = memoryDocCache();
    setDocCache(cache);
    urls = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      const url = `blob:test/${urls.length}-${b.size}`;
      urls.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL;
  });
  afterEach(() => {
    clearSessionToken();
    setDocCache(null);
    setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it(
    "a technician adds a manual: the create, the revision with its bytes, the pointer and a pinned link",
    async () => {
      const rig = await createRig(301, "technician");
      const asset = await seedAsset(rig);
      renderAt(rig, `/documents/new?asset=${asset}`);
      const form = await screen.findByRole("form", { name: "Document" });
      // title and file are required: nothing is written without them
      fireEvent.click(within(form).getByRole("button", { name: "Add document" }));
      expect(await within(form).findByText("Give the document a title.")).toBeTruthy();
      expect(within(form).getByText("Choose the file.")).toBeTruthy();
      expect(await rig.db.outbox()).toEqual([]);

      fireEvent.change(within(form).getByLabelText("Title"), {
        target: { value: " Press 7 operator manual " },
      });
      fireEvent.change(within(form).getByLabelText("Kind"), { target: { value: "manual" } });
      const file = new File([PDF], "press-7.pdf", { type: "application/pdf" });
      fireEvent.change(within(form).getByTestId("doc-file"), { target: { files: [file] } });
      fireEvent.change(within(form).getByLabelText(/^Revision label/), {
        target: { value: "Rev A" },
      });
      // ?asset= preselects the link; pin it
      expect((within(form).getByLabelText(/^Link to/) as HTMLSelectElement).value).toBe(
        `asset:${asset}`,
      );
      fireEvent.click(within(form).getByLabelText("Pin: keep it on every device offline"));
      fireEvent.click(within(form).getByRole("button", { name: "Add document" }));

      expect(
        await screen.findByRole("heading", { level: 1, name: "Press 7 operator manual" }),
      ).toBeTruthy();
      const sha = await hashOf(PDF);
      await waitFor(() =>
        expect(accepted(rig, ["document", "document_revision", "document_link"])).toHaveLength(4),
      );
      const ops = accepted(rig, ["document", "document_revision", "document_link"]);
      expect(ops.map((o) => `${o.entity} ${o.kind}`)).toEqual([
        "document create",
        "document_revision append",
        "document update",
        "document_link create",
      ]);
      expect(ops[0]?.payload).toMatchObject({
        site_id: SITE_1,
        title: "Press 7 operator manual",
        kind: "manual",
      });
      expect(ops[1]?.payload).toMatchObject({
        blob_sha: sha,
        file_name: "press-7.pdf",
        mime: "application/pdf",
        size: PDF.length,
        label: "Rev A",
      });
      const revisionId = rig.authority.log.find((e) => e.op.entity === "document_revision")?.op
        .entity_id;
      expect(ops[2]?.payload).toMatchObject({ current_revision_id: revisionId });
      expect(ops[3]?.payload).toMatchObject({ entity: "asset", entity_id: asset, pinned: true });
      // the bytes follow the ops (the blob queue, contracts §23); the uploader keeps a copy
      await waitFor(() => expect(rig.transport.blobs.get(sha)?.bytes.byteLength).toBe(PDF.length));
      expect((await cache.entries()).map((e) => [e.sha, e.reason])).toEqual([[sha, "recent"]]);
      expect(screen.getByTestId("doc-current").textContent).toContain("Rev A · press-7.pdf");
      expect(screen.getByTestId("doc-availability").textContent).toBe("On this device");
    },
    SLOW_MS,
  );

  it(
    "Upload new revision writes one append and one update; the new one is current",
    async () => {
      const rig = await createRig(302, "technician");
      const { doc } = await seedDocument(rig, {});
      renderAt(rig, `/documents/${doc}`);
      expect(await screen.findByRole("heading", { level: 1, name: "Press manual" })).toBeTruthy();
      expect(screen.getAllByTestId("doc-revision")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Upload new revision" }));
      const upload = await screen.findByRole("form", { name: "Upload new revision" });
      const file = new File(["%PDF-1.4 rev C"], "press-rev-c.pdf", { type: "application/pdf" });
      fireEvent.change(within(upload).getByLabelText("File"), { target: { files: [file] } });
      fireEvent.change(within(upload).getByLabelText(/^Revision label/), {
        target: { value: "Rev C" },
      });
      fireEvent.change(within(upload).getByLabelText(/^Note/), {
        target: { value: "New wiring diagram" },
      });
      fireEvent.click(within(upload).getByRole("button", { name: "Upload" }));
      await waitFor(() => expect(screen.getAllByTestId("doc-revision")).toHaveLength(2));
      // The revision is one op and `current_revision_id` the next: wait for both.
      await waitFor(() =>
        expect(screen.getAllByTestId("doc-revision")[0]?.textContent).toContain("Current"),
      );
      const [newest] = screen.getAllByTestId("doc-revision");
      expect(newest?.textContent).toContain("Rev C");
      expect(newest?.textContent).toContain("New wiring diagram");
      await waitFor(() =>
        expect(accepted(rig, ["document", "document_revision"]).map((o) => o.kind)).toEqual([
          "append",
          "update",
        ]),
      );
      const [append, update] = accepted(rig, ["document", "document_revision"]);
      expect(append?.payload).toMatchObject({ label: "Rev C", note: "New wiring diagram" });
      expect(Object.keys(update?.payload ?? {}).filter((k) => !k.startsWith("_"))).toEqual([
        "current_revision_id",
        "updated_at",
      ]);
    },
    SLOW_MS,
  );

  it(
    "a pinned manual opens from this device's copy on the work order page while offline",
    async () => {
      const rig = await createRig(303, "technician");
      const asset = await seedAsset(rig);
      const wo = await seedWorkOrder(rig, { asset_id: asset, assignee_id: rig.person.actor_id });
      const { sha } = await seedDocument(rig, { link: ["asset", asset], pinned: true });
      await cache.put(sha, new Blob([PDF], { type: "application/pdf" }), "pinned");
      rig.flags.offline = true;
      setOnline(false);
      renderAt(rig, `/work-orders/${wo}`);
      const section = await screen.findByTestId("docs-section");
      const row = within(section).getByTestId("doc-row");
      expect(row.textContent).toContain("Press manual");
      expect(row.textContent).toContain("from the asset");
      expect(row.textContent).toContain("Pinned");
      expect(await within(row).findByTestId("doc-offline")).toBeTruthy();
      fireEvent.click(within(row).getByRole("button", { name: "Open" }));
      const frame = (await within(row).findByTitle("press-manual.pdf")) as HTMLIFrameElement;
      expect(frame.getAttribute("src")).toMatch(/^blob:test\//);
      expect(within(row).getByTestId("doc-viewer").getAttribute("data-source")).toBe("cache");
      expect(within(row).getByRole("link", { name: "Open in a new tab" })).toBeTruthy();

      // Full screen: the viewer itself over the whole app — the same frame node, never reloaded;
      // Escape closes.
      const src = frame.getAttribute("src");
      fireEvent.click(within(row).getByRole("button", { name: "Full screen" }));
      const full = screen.getByRole("dialog", { name: "press-manual.pdf" });
      expect(full).toBe(within(row).getByTestId("doc-viewer"));
      expect(within(full).getByTitle("press-manual.pdf")).toBe(frame);
      expect(frame.getAttribute("src")).toBe(src);
      expect(document.activeElement).toBe(within(full).getByRole("button", { name: "Close" }));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "press-manual.pdf" })).toBeNull();
      expect(within(row).getByTitle("press-manual.pdf")).toBe(frame);
      expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Full screen" }));
      fireEvent.click(within(row).getByRole("button", { name: "Full screen" }));
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "press-manual.pdf" })).getByRole("button", {
          name: "Close",
        }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "offline without a copy: the document is not on this device",
    async () => {
      const rig = await createRig(304, "technician");
      const asset = await seedAsset(rig);
      await seedDocument(rig, { link: ["asset", asset] });
      rig.flags.offline = true;
      setOnline(false);
      renderAt(rig, `/assets/${asset}`);
      const section = await screen.findByTestId("docs-section");
      const row = within(section).getByTestId("doc-row");
      expect(within(row).queryByTestId("doc-offline")).toBeNull();
      fireEvent.click(within(row).getByRole("button", { name: "Open" }));
      expect((await within(row).findByTestId("doc-missing")).textContent).toBe(
        "This document is not on this device. Pin it, or open it once while online.",
      );
    },
    SLOW_MS,
  );

  it(
    "online, an opened document is downloaded with the bearer token and kept as recent",
    async () => {
      const rig = await createRig(305, "operator");
      const { doc, sha } = await seedDocument(rig, {});
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe(`/blobs/${sha}`);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers.Authorization).toMatch(/^Bearer /);
        return new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } });
      });
      vi.stubGlobal("fetch", fetchMock);
      renderAt(rig, `/documents/${doc}`);
      expect(await screen.findByRole("heading", { level: 1, name: "Press manual" })).toBeTruthy();
      expect(screen.getByTestId("doc-availability").textContent).toBe("Online only");
      // operators read documents, never write them
      expect(screen.queryByRole("button", { name: "Upload new revision" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
      const actions = screen.getByTestId("doc-actions");
      fireEvent.click(within(actions).getByRole("button", { name: "Open" }));
      await waitFor(() =>
        expect(screen.getByTestId("doc-viewer").getAttribute("data-source")).toBe("download"),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await cache.entries()).map((e) => [e.sha, e.reason])).toEqual([[sha, "recent"]]);
      await waitFor(() =>
        expect(screen.getByTestId("doc-availability").textContent).toBe("On this device"),
      );
    },
    SLOW_MS,
  );

  it(
    "the prefetcher keeps the pinned current revision and lets it go to recent when unpinned",
    async () => {
      const rig = await createRig(306, "technician");
      const asset = await seedAsset(rig);
      const other = await seedAsset(rig, "Oven", "A-0008");
      const pinned = await seedDocument(rig, { link: ["asset", asset], pinned: true });
      await seedDocument(rig, { title: "Oven drawing", text: "%PDF oven", link: ["asset", other] });
      const fetched: string[] = [];
      const fetchBlob = async (s: string) => {
        fetched.push(s);
        return new Blob([PDF], { type: "application/pdf" });
      };
      renderAt(rig, "/sync", <DocPrefetcher fetchBlob={fetchBlob} retryMs={50} />);
      await waitFor(async () =>
        expect((await cache.entries()).map((e) => [e.sha, e.reason])).toEqual([
          [pinned.sha, "pinned"],
        ]),
      );
      expect(fetched).toEqual([pinned.sha]);
      await waitFor(() =>
        expect(screen.getByTestId("doc-cache-line").textContent).toContain(
          "Documents on this device: 1 pinned, 0 recent",
        ),
      );

      // unpinned on the server: the next pass lets it go to recent, nothing is downloaded again
      const link = [...rig.authority.store.scan("document_link")].find(
        (s) => s.fields.document_id === pinned.doc,
      );
      if (!link) throw new Error("no link");
      await seed(rig, async (s) => [
        await s.op("document_link", link.entity_id, "update", { pinned: false }),
      ]);
      window.dispatchEvent(new Event("online")); // wake the provider's own loop
      await waitFor(async () =>
        expect((await cache.entries()).map((e) => [e.sha, e.reason])).toEqual([
          [pinned.sha, "recent"],
        ]),
      );
      expect(fetched).toEqual([pinned.sha]);
    },
    SLOW_MS,
  );

  it(
    "/sync counts the documents on this device and Refresh asks for a pass",
    async () => {
      const rig = await createRig(307, "technician");
      await cache.put("a".repeat(64), new Blob([new Uint8Array(1500)]), "pinned");
      await cache.put("b".repeat(64), new Blob([new Uint8Array(500)]), "recent");
      await cache.put("c".repeat(64), new Blob([new Uint8Array(500)]), "recent");
      const asked = vi.fn();
      const stop = onDocPrefetchRequest(asked);
      renderAt(rig, "/sync");
      const line = await screen.findByTestId("doc-cache-line");
      await waitFor(() =>
        expect(line.textContent).toContain("Documents on this device: 1 pinned, 2 recent (2.5 kB)"),
      );
      fireEvent.click(within(line).getByRole("button", { name: "Refresh" }));
      expect(asked).toHaveBeenCalledTimes(1);
      stop();
    },
    SLOW_MS,
  );

  it(
    "sign-out empties the documents kept on this device",
    async () => {
      const rig = await createRig(308, "technician");
      await cache.put("a".repeat(64), new Blob(["x"]), "pinned");
      const api: { current: SyncContextValue | null } = { current: null };
      function Probe() {
        api.current = useSync();
        return null;
      }
      renderAt(rig, "/sync", <Probe />);
      await waitFor(() => expect(api.current?.signedIn).toBe(true));
      await api.current?.signOut("discard");
      expect(await cache.entries()).toEqual([]);
    },
    SLOW_MS,
  );

  it(
    "node_forgotten empties them with the rest of the device (§10)",
    async () => {
      const rig = await createRig(311, "technician");
      await cache.put("a".repeat(64), new Blob(["x"]), "pinned");
      const api: { current: SyncContextValue | null } = { current: null };
      function Probe() {
        api.current = useSync();
        return null;
      }
      renderAt(rig, "/sync", <Probe />);
      await waitFor(() => expect(api.current?.signedIn).toBe(true));
      rig.flags.forgotten = true;
      await api.current?.syncNow().catch(() => undefined);
      await waitFor(async () => expect(await cache.entries()).toEqual([]));
      localStorage.removeItem("lkup.forgotten_notice");
    },
    SLOW_MS,
  );

  it(
    "Link existing on the asset page links (and pins) a document of the site",
    async () => {
      const rig = await createRig(309, "technician");
      const asset = await seedAsset(rig);
      const { doc } = await seedDocument(rig, { title: "Hydraulics" });
      renderAt(rig, `/assets/${asset}`);
      await screen.findByRole("heading", { level: 1, name: "Press 7" });
      expect(screen.getByText("No documents linked yet.")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Add document" }).getAttribute("href")).toBe(
        `/documents/new?asset=${encodeURIComponent(asset)}`,
      );
      fireEvent.click(screen.getByRole("button", { name: "Link existing" }));
      const picker = await screen.findByTestId("docs-link");
      fireEvent.change(within(picker).getByLabelText("Document"), { target: { value: doc } });
      fireEvent.click(within(picker).getByLabelText("Pin: keep it on every device offline"));
      fireEvent.click(within(picker).getByRole("button", { name: "Link" }));
      const row = await screen.findByTestId("doc-row");
      expect(row.textContent).toContain("Hydraulics");
      expect(row.textContent).toContain("Pinned");
      await waitFor(() => expect(accepted(rig, ["document_link"])).toHaveLength(1));
      expect(accepted(rig, ["document_link"])[0]?.payload).toMatchObject({
        site_id: SITE_1,
        document_id: doc,
        entity: "asset",
        entity_id: asset,
        pinned: true,
      });
    },
    SLOW_MS,
  );

  it(
    "operators read the list (search, kind filter in the bar) but get no Add document",
    async () => {
      const rig = await createRig(310, "operator");
      await seedDocument(rig, { title: "Press manual", kind: "manual" });
      await seedDocument(rig, { title: "Oven drawing", kind: "drawing", text: "%PDF oven" });
      renderAt(rig, "/documents");
      const table = await screen.findByRole("table", { name: "Documents" });
      await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
      expect(screen.queryByRole("link", { name: "Add document" })).toBeNull();
      expect(table.textContent).toContain("Rev B");
      // contracts §70.1: the kind is a filter of the list's bar now
      fireEvent.click(screen.getByTestId("filter-button"));
      const panel = screen.getByRole("dialog", { name: "Filters" });
      fireEvent.click(within(panel).getByRole("checkbox", { name: "Drawing" }));
      await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(2));
      expect(table.textContent).toContain("Oven drawing");
      fireEvent.click(within(panel).getByRole("checkbox", { name: "Drawing" }));
      await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "oven" } });
      expect(within(table).getAllByRole("row")).toHaveLength(2);
      expect(table.textContent).toContain("Oven drawing");
    },
    SLOW_MS,
  );
});
