// Restricted documents on screen (contracts §50): the Restricted section of `/documents` is fetched
// online for technicians and up and says "Available online only" offline; an operator's page shows
// nothing and asks nothing; the page of one document has the Restricted lamp, the revisions with
// Open (the PDF frame by `?token=`, nothing in the document cache), the admin's grants dialog and
// Revoke, the access change with its warning; a technician sees "You have access"; the admin adds
// one in a single multipart request. A restricted PDF has Full screen like a general one (the
// viewer itself becomes the layer: one frame, one load of the token URL); the add page, the restricted page and the access switch say that
// restricted is online only by itself (the phone check of 0.13.0, findings 1–2). The phone check
// of 0.13.2 (contracts §60.4): the bottom bar's Open opens the current PDF straight in Full screen;
// in the phone app the file comes by the bearer header into a `blob:` URL held in memory (the path
// of a general document there), one request, no "Open in a new tab".

import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { type DocCache, memoryDocCache, setDocCache } from "../lib/doc-cache.ts";
import {
  RestrictedDocsApi,
  RestrictedDocsApiContext,
  type RestrictedDocument,
} from "../lib/restricted-documents.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { DocumentDetailPage } from "../pages/DocumentDetailPage.tsx";
import { DocumentsPage } from "../pages/DocumentsPage.tsx";
import { RestrictedDocumentNewPage } from "../pages/RestrictedDocumentNewPage.tsx";
import { RestrictedDocumentPage } from "../pages/RestrictedDocumentPage.tsx";
import { type AdminRig, addPerson, createAdminRig, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const T0 = Date.UTC(2026, 8, 29, 9, 0, 0);
const DOC_ID = "01J000000000000000000RDOC1";
const REV_A = "01J000000000000000000RREVA";
const REV_B = "01J000000000000000000RREVB";

interface Call {
  method: string;
  path: string;
  json?: unknown;
  form?: Record<string, string>;
}

type Reply = { status: number; body?: unknown } | undefined;

/** A scripted `fetch` that also reads multipart bodies (the file becomes `name:size`). */
function scripted(handler: (call: Call) => Reply) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.replace(/^https?:\/\/[^/]+/, ""),
    };
    if (typeof init?.body === "string") call.json = JSON.parse(init.body);
    if (init?.body instanceof FormData) {
      call.form = {};
      for (const [k, v] of init.body.entries()) {
        call.form[k] = typeof v === "string" ? v : `${v.name}:${v.size}`;
      }
    }
    calls.push(call);
    const reply = handler(call) ?? { status: 404, body: { error: "not_found" } };
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.body === undefined ? {} : { "content-type": "application/json" },
    });
  };
  return { api: new RestrictedDocsApi({ fetch: fetchFn }), calls };
}

function doc(extra: Partial<RestrictedDocument> = {}): RestrictedDocument {
  return {
    id: DOC_ID,
    site_id: SITE_1,
    title: "Press 7 wiring",
    kind: "drawing",
    description: "Safety circuits of the press",
    access_class: "restricted",
    current_revision: {
      id: REV_B,
      file_name: "wiring-b.pdf",
      mime: "application/pdf",
      size: 2048,
      label: "Rev B",
      at: T0,
    },
    revisions: 2,
    updated_at: T0,
    ...extra,
  };
}

function detail(extra: Partial<RestrictedDocument> = {}) {
  return {
    document: doc(extra),
    revisions: [
      {
        id: REV_B,
        file_name: "wiring-b.pdf",
        mime: "application/pdf",
        size: 2048,
        label: "Rev B",
        note: "New safety relay",
        by: "01J0000000000000000000NONE",
        at: T0,
      },
      {
        id: REV_A,
        file_name: "wiring-a.dwg",
        mime: "application/acad",
        size: 1024,
        label: "Rev A",
        note: null,
        by: "01J0000000000000000000NONE",
        at: T0 - 86_400_000,
      },
    ],
  };
}

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

function renderAt(rig: AdminRig, api: RestrictedDocsApi, path: string): void {
  const routes: ReactNode = (
    <>
      <Route path="/documents" element={<DocumentsPage />} />
      <Route path="/documents/restricted/new" element={<RestrictedDocumentNewPage />} />
      <Route path="/documents/restricted/:id" element={<RestrictedDocumentPage />} />
      <Route path="/documents/:id" element={<DocumentDetailPage />} />
    </>
  );
  render(
    <RestrictedDocsApiContext.Provider value={api}>
      <rig.App path={path} routes={routes} />
    </RestrictedDocsApiContext.Provider>,
  );
}

let cache: DocCache;

describe("restricted documents (contracts §50)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    cache = memoryDocCache();
    setDocCache(cache);
    setOnline(true);
  });
  afterEach(() => {
    clearSessionToken();
    setDocCache(null);
    setOnline(true);
  });

  it("the section lists what is granted to a technician online and says online only offline", async () => {
    const rig = await createAdminRig(5001, { role: "technician", sites: [SITE_1] });
    const { api, calls } = scripted((c) =>
      c.method === "GET" && c.path === "/api/documents/restricted"
        ? { status: 200, body: { documents: [doc()] } }
        : undefined,
    );
    renderAt(rig, api, "/documents");
    const section = await screen.findByTestId("restricted-section");
    expect(within(section).getByRole("heading")?.textContent).toContain("Restricted (online only)");
    const link = await within(section).findByRole("link", { name: "Press 7 wiring" });
    expect(link.getAttribute("href")).toBe(`/documents/restricted/${DOC_ID}`);
    expect(section?.textContent).toContain("Rev B");
    // technicians do not add restricted documents
    expect(within(section).queryByRole("link", { name: "Add restricted document" })).toBeNull();

    setOnline(false);
    expect((await within(section).findByTestId("restricted-offline")).textContent).toContain(
      "Available online only.",
    );
    expect(within(section).queryByRole("link", { name: "Press 7 wiring" })).toBeNull();
    // back online: fetched again
    const before = calls.length;
    setOnline(true);
    // the list kept in state shows on the first render back online; the fetch follows in an effect
    await waitFor(() => expect(calls.length).toBe(before + 1));
    expect(await within(section).findByRole("link", { name: "Press 7 wiring" })).toBeTruthy();
    // nothing of it was kept on the device
    expect(await cache.entries()).toEqual([]);
    expect(rig.node.view().get("document", DOC_ID)).toBeUndefined();
  });

  it("an operator's Documents page shows nothing of it and asks the server nothing", async () => {
    const rig = await createAdminRig(5002, { role: "operator", sites: [SITE_1] });
    const { api, calls } = scripted(() => ({ status: 403, body: { error: "forbidden" } }));
    renderAt(rig, api, "/documents");
    expect(await screen.findByRole("heading", { name: "Documents" })).toBeTruthy();
    expect(screen.queryByTestId("restricted-section")).toBeNull();
    // the direct URL: "not found", no request either
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    expect(await screen.findByText("Document not found")).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("the admin's page: the lamp, revisions, Open in the frame by ?token=, the grants dialog and Revoke", async () => {
    const rig = await createAdminRig(5003);
    const tess = await addPerson(rig, "Tess Tech", "technician", SITE_1);
    const mona = await addPerson(rig, "Mona Manager", "manager", SITE_1);
    await addPerson(rig, "Olga Operator", "operator", SITE_1);
    let grants = [
      { person_id: mona, name: "Mona Manager", granted_by: rig.person.actor_id, granted_at: T0 },
    ];
    const { api, calls } = scripted((c) => {
      if (c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`) {
        return { status: 200, body: detail({ grants }) };
      }
      if (c.method === "POST" && c.path === `/api/admin/documents/${DOC_ID}/grants`) {
        const id = (c.json as { person_id: string }).person_id;
        grants = [...grants, { person_id: id, name: "Tess Tech", granted_by: "x", granted_at: T0 }];
        return { status: 201, body: { person_id: id, granted_at: T0 } };
      }
      if (c.method === "DELETE" && c.path === `/api/admin/documents/${DOC_ID}/grants/${mona}`) {
        grants = grants.filter((g) => g.person_id !== mona);
        return { status: 204 };
      }
      return undefined;
    });
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    expect(await screen.findByRole("heading", { name: "Press 7 wiring" })).toBeTruthy();
    expect(screen.getByTestId("restricted-lamp")?.textContent).toContain("Restricted");
    expect(screen.getByText("Safety circuits of the press")).toBeTruthy();
    const revisions = screen.getAllByTestId("restricted-revision");
    expect(revisions).toHaveLength(2);
    expect(revisions[0]?.textContent).toContain("Rev B");
    expect(revisions[0]?.textContent).toContain("New safety relay");

    // Open the PDF: the server URL with ?token= in the frame; nothing in the document cache
    fireEvent.click(within(revisions[0] as HTMLElement).getByRole("button", { name: "Open" }));
    const viewer = await screen.findByTestId("restricted-viewer");
    const frame = viewer.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe(
      `/api/documents/restricted/${DOC_ID}/revisions/${REV_B}/file?token=${encodeURIComponent(
        getSessionToken() ?? "",
      )}`,
    );
    // another type downloads from the same kind of URL
    fireEvent.click(within(revisions[1] as HTMLElement).getByRole("button", { name: "Open" }));
    const download = await screen.findByRole("link", { name: "Download wiring-a.dwg" });
    expect(download.getAttribute("href")).toContain(`/revisions/${REV_A}/file?token=`);
    expect(await cache.entries()).toEqual([]);

    // grants: Mona is listed; the dialog offers the site's technicians and managers not granted
    const grantsSection = screen.getByTestId("restricted-grants");
    expect(within(grantsSection).getAllByTestId("restricted-grant")).toHaveLength(1);
    fireEvent.click(within(grantsSection).getByRole("button", { name: "Grant access" }));
    const dialog = await screen.findByTestId("grant-dialog");
    const options = within(dialog)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["Tess Tech"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Grant access" }));
    await waitFor(() => expect(screen.queryByTestId("grant-dialog")).toBeNull());
    expect(calls.find((c) => c.method === "POST")?.json).toEqual({ person_id: tess });
    await waitFor(() =>
      expect(
        within(screen.getByTestId("restricted-grants")).getAllByTestId("restricted-grant"),
      ).toHaveLength(2),
    );
    // revoke Mona
    const monaRow = within(screen.getByTestId("restricted-grants"))
      .getAllByTestId("restricted-grant")
      .find((r) => r.textContent?.includes("Mona Manager")) as HTMLElement;
    fireEvent.click(within(monaRow).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/grants/${mona}`))).toBe(
        true,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("restricted-grants")?.textContent).not.toContain("Mona Manager"),
    );
    // the admin can upload a new revision
    expect(screen.getByRole("button", { name: "Upload new revision" })).toBeTruthy();
  });

  it("a restricted PDF opens full screen like a general one: the same frame, loaded once, nothing cached", async () => {
    const rig = await createAdminRig(5009, { role: "technician", sites: [SITE_1] });
    const { api } = scripted((c) =>
      c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`
        ? { status: 200, body: detail() }
        : undefined,
    );
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    await screen.findByRole("heading", { name: "Press 7 wiring" });
    fireEvent.click(
      within(screen.getAllByTestId("restricted-revision")[0] as HTMLElement).getByRole("button", {
        name: "Open",
      }),
    );
    const viewer = await screen.findByTestId("restricted-viewer");
    const frame = viewer.querySelector("iframe") as HTMLIFrameElement;
    const src = frame.getAttribute("src") ?? "";
    expect(src).toContain(`/revisions/${REV_B}/file?token=`);
    expect(
      within(viewer).getByRole("link", { name: "Open in a new tab" }).getAttribute("href"),
    ).toBe(src);

    // Full screen: the same viewer becomes a layer over the whole app with the name and Close;
    // its frame stays the same node with the same src — never moved, never loaded again.
    fireEvent.click(within(viewer).getByRole("button", { name: "Full screen" }));
    const full = screen.getByRole("dialog", { name: "wiring-b.pdf" });
    expect(full).toBe(viewer);
    expect(viewer.classList.contains("doc-viewer--full")).toBe(true);
    expect(within(full).getByTitle("wiring-b.pdf")).toBe(frame);
    expect(frame.isConnected).toBe(true);
    expect(frame.getAttribute("src")).toBe(src);
    expect(viewer.querySelectorAll("iframe")).toHaveLength(1);
    expect(document.activeElement).toBe(within(full).getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "wiring-b.pdf" })).toBeNull();
    expect(viewer.classList.contains("doc-viewer--full")).toBe(false);
    expect(viewer.querySelector("iframe")).toBe(frame);
    expect(document.activeElement).toBe(
      within(viewer).getByRole("button", { name: "Full screen" }),
    );
    fireEvent.click(within(viewer).getByRole("button", { name: "Full screen" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "wiring-b.pdf" })).getByRole("button", {
        name: "Close",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(viewer.querySelector("iframe")).toBe(frame);
    expect(frame.getAttribute("src")).toBe(src);
    // nothing of it was kept on the device
    expect(await cache.entries()).toEqual([]);
    expect(rig.node.view().get("document", DOC_ID)).toBeUndefined();
  });

  it("the bottom bar's Open opens the current PDF straight in Full screen: one frame, one load", async () => {
    const rig = await createAdminRig(5011, { role: "technician", sites: [SITE_1] });
    const { api } = scripted((c) =>
      c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`
        ? { status: 200, body: detail() }
        : undefined,
    );
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    await screen.findByRole("heading", { name: "Press 7 wiring" });
    expect(screen.queryByTestId("restricted-viewer")).toBeNull();
    const bar = screen.getByRole("navigation", { name: "Document actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Open" }));
    const full = await screen.findByRole("dialog", { name: "wiring-b.pdf" });
    expect(full.getAttribute("data-testid")).toBe("restricted-viewer");
    const frame = full.querySelector("iframe") as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toContain(`/revisions/${REV_B}/file?token=`);
    expect(document.activeElement).toBe(within(full).getByRole("button", { name: "Close" }));
    fireEvent.click(within(full).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // back in the page: the same frame, Full screen again from its own button
    const viewer = screen.getByTestId("restricted-viewer");
    expect(viewer.querySelector("iframe")).toBe(frame);
    fireEvent.click(within(viewer).getByRole("button", { name: "Full screen" }));
    expect(screen.getByRole("dialog", { name: "wiring-b.pdf" })).toBe(viewer);
    fireEvent.click(within(viewer).getByRole("button", { name: "Close" }));
    // the bottom bar again, with the viewer open: Full screen over the same frame
    fireEvent.click(within(bar).getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog", { name: "wiring-b.pdf" })).toBe(viewer);
    expect(viewer.querySelector("iframe")).toBe(frame);
    // a row's Open shows the revision in the page, not over it
    fireEvent.click(within(viewer).getByRole("button", { name: "Close" }));
    fireEvent.click(
      within(screen.getAllByTestId("restricted-revision")[0] as HTMLElement).getByRole("button", {
        name: "Open",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("restricted-viewer").querySelector("iframe")).toBe(frame);
  });

  it("in the phone app the PDF comes by the bearer header into memory: a blob: frame, one request, no new tab, nothing kept", async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const created: string[] = [];
    const revoked: string[] = [];
    const createObjectURL = URL.createObjectURL;
    const revokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => {
      expect(b.type).toBe("application/pdf");
      const url = `blob:capacitor://localhost/${created.length + 1}`;
      created.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      const rig = await createAdminRig(5012, { role: "technician", sites: [SITE_1] });
      const files: Array<{ url: string; auth: string | undefined; cache?: RequestCache }> = [];
      const fetchFn: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith(`/api/documents/restricted/${DOC_ID}`)) {
          return new Response(JSON.stringify(detail()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes(`/revisions/${REV_B}/file`)) {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          files.push({ url, auth: headers.Authorization, cache: init?.cache });
          return new Response("%PDF-1.4\n<< /MediaBox [0 0 612 792] >>\n%%EOF\n", {
            status: 200,
            headers: { "content-type": "application/pdf", "cache-control": "no-store" },
          });
        }
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      };
      renderAt(rig, new RestrictedDocsApi({ fetch: fetchFn }), `/documents/restricted/${DOC_ID}`);
      await screen.findByRole("heading", { name: "Press 7 wiring" });
      fireEvent.click(
        within(screen.getAllByTestId("restricted-revision")[0] as HTMLElement).getByRole("button", {
          name: "Open",
        }),
      );
      await waitFor(() =>
        expect(
          screen.getByTestId("restricted-viewer").querySelector("iframe")?.getAttribute("src"),
        ).toBe(created[0]),
      );
      const viewer = screen.getByTestId("restricted-viewer");
      const frame = viewer.querySelector("iframe") as HTMLIFrameElement;
      // the session went in the header, never in a URL the app could hand to Safari
      expect(files).toHaveLength(1);
      expect(files[0]?.url).not.toContain("token=");
      expect(files[0]?.auth).toMatch(/^Bearer /);
      expect(files[0]?.cache).toBe("no-store");
      expect(within(viewer).queryByRole("link", { name: "Open in a new tab" })).toBeNull();
      // Full screen and back: the same frame, no second request
      fireEvent.click(within(viewer).getByRole("button", { name: "Full screen" }));
      expect(screen.getByRole("dialog", { name: "wiring-b.pdf" })).toBe(viewer);
      expect(viewer.querySelector("iframe")).toBe(frame);
      fireEvent.click(within(viewer).getByRole("button", { name: "Close" }));
      expect(viewer.querySelector("iframe")).toBe(frame);
      expect(files).toHaveLength(1);
      // nothing of it on the device; the bytes go with the viewer
      expect(await cache.entries()).toEqual([]);
      expect(rig.node.view().get("document", DOC_ID)).toBeUndefined();
      cleanup();
      expect(revoked).toEqual([created[0]]);
    } finally {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      delete (globalThis as { Capacitor?: unknown }).Capacitor;
    }
  });

  it("in the phone app an image shows in memory and a .docx only names itself: no token= anywhere, one request each (contracts §61.1)", async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const created: Array<{ url: string; type: string }> = [];
    const revoked: string[] = [];
    const createObjectURL = URL.createObjectURL;
    const revokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => {
      const url = `blob:capacitor://localhost/${created.length + 1}`;
      created.push({ url, type: b.type });
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const image = {
      id: REV_B,
      file_name: "panel-7.png",
      mime: "image/png",
      size: 4096,
      label: "Rev B",
      note: null,
      by: "01J0000000000000000000NONE",
      at: T0,
    };
    const word = {
      id: REV_A,
      file_name: "lockout-steps.docx",
      mime: DOCX,
      size: 2048,
      label: "Rev A",
      note: null,
      by: "01J0000000000000000000NONE",
      at: T0 - 86_400_000,
    };
    const body = {
      document: doc({
        current_revision: {
          id: REV_B,
          file_name: image.file_name,
          mime: image.mime,
          size: image.size,
          label: image.label,
          at: T0,
        },
      }),
      revisions: [image, word],
    };
    try {
      const rig = await createAdminRig(5013, { role: "technician", sites: [SITE_1] });
      const files: Array<{ url: string; auth: string | undefined; cache?: RequestCache }> = [];
      const fetchFn: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith(`/api/documents/restricted/${DOC_ID}`)) {
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/file")) {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          files.push({ url, auth: headers.Authorization, cache: init?.cache });
          const png = url.includes(REV_B);
          return new Response(png ? "\x89PNG fake" : "PK fake docx", {
            status: 200,
            headers: { "content-type": png ? "image/png" : DOCX, "cache-control": "no-store" },
          });
        }
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      };
      renderAt(rig, new RestrictedDocsApi({ fetch: fetchFn }), `/documents/restricted/${DOC_ID}`);
      await screen.findByRole("heading", { name: "Press 7 wiring" });
      const noToken = () => expect(document.body.innerHTML).not.toContain("token=");
      noToken();

      // the bottom bar's Open: the current image straight in Full screen, from memory
      const bar = screen.getByRole("navigation", { name: "Document actions" });
      fireEvent.click(within(bar).getByRole("button", { name: "Open" }));
      const layer = await screen.findByRole("dialog", { name: "panel-7.png" });
      const img = await within(layer).findByRole("img", { name: "panel-7.png" });
      expect(img.getAttribute("src")).toBe(created[0]?.url);
      expect(created[0]?.type).toBe("image/png");
      expect(layer.querySelector("iframe")).toBeNull();
      noToken();
      fireEvent.click(within(layer).getByRole("button", { name: "Close" }));
      const viewer = screen.getByTestId("restricted-viewer");
      expect(within(viewer).getByRole("img", { name: "panel-7.png" })).toBe(img);
      expect(within(viewer).getByRole("button", { name: "Full screen" })).toBeTruthy();
      expect(within(viewer).queryByRole("link")).toBeNull();
      expect(files).toHaveLength(1);

      // a .docx: opened on the server once, named here, nothing to download or share
      fireEvent.click(
        within(screen.getAllByTestId("restricted-revision")[1] as HTMLElement).getByRole("button", {
          name: "Open",
        }),
      );
      const line = await screen.findByTestId("restricted-not-on-phone");
      expect(line.textContent).toBe(
        "This file can't be shown on the phone. Open it on a computer signed in to LineKeeper Up.",
      );
      const card = screen.getByTestId("restricted-viewer");
      expect(card.textContent).toContain("lockout-steps.docx");
      expect(card.textContent).toContain(DOCX);
      expect(card.textContent).toContain("2 kB");
      expect(within(card).queryByRole("link")).toBeNull();
      expect(within(card).queryByRole("button")).toBeNull();
      expect(document.querySelector("a[download]")).toBeNull();
      // the image's bytes went with its viewer; the .docx never became a URL
      expect(revoked).toEqual([created[0]?.url]);
      expect(created).toHaveLength(1);
      noToken();

      // every request carried the session in the header, never in a URL, and was not cached
      expect(files).toHaveLength(2);
      for (const f of files) {
        expect(f.url).not.toContain("token=");
        expect(f.auth).toMatch(/^Bearer /);
        expect(f.cache).toBe("no-store");
      }
      expect(files[1]?.url).toContain(`/revisions/${REV_A}/file`);
      expect(await cache.entries()).toEqual([]);
      expect(rig.node.view().get("document", DOC_ID)).toBeUndefined();
    } finally {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      delete (globalThis as { Capacitor?: unknown }).Capacitor;
    }
  });

  it("restricted is online only by itself: the add page, the restricted page and the access switch of a general document say so", async () => {
    const NOTE =
      "Restricted means online only — there is nothing else to switch on. It is never stored on a phone, and every opening is recorded.";
    const rig = await createAdminRig(5010);
    const created = await rig.node.localWrite({
      entity: "document",
      kind: "create",
      payload: { site_id: SITE_1, title: "Press manual", kind: "manual" },
    });
    await rig.loop.syncNow();
    const { api } = scripted((c) =>
      c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`
        ? { status: 200, body: detail({ grants: [] }) }
        : undefined,
    );
    // the page that adds one
    renderAt(rig, api, "/documents/restricted/new");
    await screen.findByTestId("restricted-form");
    expect(screen.getByTestId("online-only-note").textContent).toBe(NOTE);
    cleanup();
    // the restricted document's page: once, at the top (not again under Access)
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    await screen.findByTestId("document-access");
    expect(screen.getAllByTestId("online-only-note").map((n) => n.textContent)).toEqual([NOTE]);
    cleanup();
    // a general document: under the General / Restricted switch
    renderAt(rig, api, `/documents/${created.entity_id}`);
    const access = await screen.findByTestId("document-access");
    expect(within(access).getByTestId("online-only-note").textContent).toBe(NOTE);
    // there is no separate "online only" setting to look for
    expect(
      within(access)
        .getAllByRole("radio")
        .map((r) => r.getAttribute("value")),
    ).toEqual(["general", "restricted"]);
  });

  it("the access change warns, and General hands the document back to sync", async () => {
    const rig = await createAdminRig(5004);
    const { api, calls } = scripted((c) => {
      if (c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`) {
        return { status: 200, body: detail({ grants: [] }) };
      }
      if (c.method === "PATCH" && c.path === `/api/admin/documents/${DOC_ID}`)
        return { status: 204 };
      return undefined;
    });
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    const access = await screen.findByTestId("document-access");
    expect(within(access).getByTestId("access-warning")?.textContent).toContain(
      "Restricted removes this document from every phone; General makes it visible to everyone in the site.",
    );
    expect(
      (within(access).getByRole("radio", { name: "Restricted" }) as HTMLInputElement).checked,
    ).toBe(true);
    expect(within(access).queryByRole("button", { name: "Make it general" })).toBeNull();
    fireEvent.click(within(access).getByRole("radio", { name: "General" }));
    fireEvent.click(within(access).getByRole("button", { name: "Make it general" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH")?.json).toEqual({ access_class: "general" });
    // on to the general page, which waits for the document to arrive by sync
    expect(await screen.findByText("Document not found")).toBeTruthy();
  });

  it("the admin restricts a general document from its page: the warning, one PATCH, on to the restricted page", async () => {
    const rig = await createAdminRig(5008);
    const created = await rig.node.localWrite({
      entity: "document",
      kind: "create",
      payload: { site_id: SITE_1, title: "Press manual", kind: "manual" },
    });
    await rig.loop.syncNow();
    const id = created.entity_id;
    const { api, calls } = scripted((c) => {
      if (c.method === "PATCH" && c.path === `/api/admin/documents/${id}`) return { status: 204 };
      if (c.method === "GET" && c.path === `/api/documents/restricted/${id}`) {
        return { status: 200, body: detail({ id, title: "Press manual", grants: [] }) };
      }
      return undefined;
    });
    renderAt(rig, api, `/documents/${id}`);
    const access = await screen.findByTestId("document-access");
    expect(within(access).getByTestId("access-warning").textContent).toContain(
      "Restricted removes this document from every phone",
    );
    expect(
      (within(access).getByRole("radio", { name: "General" }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(within(access).getByRole("radio", { name: "Restricted" }));
    fireEvent.click(within(access).getByRole("button", { name: "Make it restricted" }));
    expect(await screen.findByTestId("restricted-document")).toBeTruthy();
    expect(calls.find((c) => c.method === "PATCH")?.json).toEqual({ access_class: "restricted" });
  });

  it("a technician sees 'You have access' and no admin controls; without a grant, no access", async () => {
    const rig = await createAdminRig(5005, { role: "technician", sites: [SITE_1] });
    let status = 200;
    const { api } = scripted((c) =>
      c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`
        ? status === 200
          ? { status: 200, body: detail() }
          : { status: 403, body: { error: "forbidden" } }
        : undefined,
    );
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    expect((await screen.findByTestId("restricted-you-have-access")).textContent).toContain(
      "You have access.",
    );
    expect(screen.queryByRole("button", { name: "Upload new revision" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
    expect(screen.queryByTestId("document-access")).toBeNull();

    status = 403;
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    expect(await screen.findByText("You do not have access to this document")).toBeTruthy();
  });

  it("offline, the page says online only and asks nothing", async () => {
    const rig = await createAdminRig(5006, { role: "technician", sites: [SITE_1] });
    const { api, calls } = scripted(() => ({ status: 200, body: detail() }));
    setOnline(false);
    renderAt(rig, api, `/documents/restricted/${DOC_ID}`);
    expect(await screen.findByText("Available online only")).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("the admin adds one in a single multipart request and lands on its page", async () => {
    const rig = await createAdminRig(5007);
    const { api, calls } = scripted((c) => {
      if (c.method === "POST" && c.path === "/api/admin/documents") {
        return { status: 201, body: { id: DOC_ID, revision_id: REV_A } };
      }
      if (c.method === "GET" && c.path === `/api/documents/restricted/${DOC_ID}`) {
        return { status: 200, body: detail({ grants: [] }) };
      }
      if (c.method === "GET" && c.path === "/api/documents/restricted") {
        return { status: 200, body: { documents: [] } };
      }
      return undefined;
    });
    renderAt(rig, api, "/documents");
    const add = await screen.findByRole("link", { name: "Add restricted document" });
    fireEvent.click(add);
    const form = await screen.findByTestId("restricted-form");
    // nothing chosen yet: both problems at once, no request
    fireEvent.click(within(form).getByRole("button", { name: "Add restricted document" }));
    expect(await within(form).findByText("Give the document a title.")).toBeTruthy();
    expect(within(form).getByText("Choose the file.")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Press 7 wiring" } });
    fireEvent.change(within(form).getByLabelText("Kind"), { target: { value: "drawing" } });
    fireEvent.change(within(form).getByLabelText(/Description/), {
      target: { value: "Safety circuits" },
    });
    const file = new File(["%PDF-1.4 wiring"], "wiring.pdf", { type: "application/pdf" });
    fireEvent.change(within(form).getByTestId("restricted-file"), { target: { files: [file] } });
    fireEvent.change(within(form).getByLabelText(/Revision label/), { target: { value: "Rev A" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add restricted document" }));
    expect(await screen.findByRole("heading", { name: "Press 7 wiring" })).toBeTruthy();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.form).toEqual({
      site_id: expect.any(String),
      title: "Press 7 wiring",
      kind: "drawing",
      access_class: "restricted",
      description: "Safety circuits",
      label: "Rev A",
      file: `wiring.pdf:${file.size}`,
    });
    // nothing went into the queue
    expect(await rig.db.outbox()).toEqual([]);
  });
});
