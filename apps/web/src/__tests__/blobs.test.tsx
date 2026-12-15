// lib/blobs.ts with the blob queue (contracts §23): `attach` works offline and queues the bytes
// with the op, `useBlobSrc` serves the queued bytes as an object URL until the loop has uploaded
// them, and `preparePhoto` downscales large photos (a no-op where the browser cannot).

import { maxFileBytes } from "@lkup/schema";
import { sha256Hex } from "@lkup/sync";
import { configure, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import {
  type AttachResult,
  BlobTooLargeError,
  PHOTO_JPEG_QUALITY,
  PHOTO_MAX_BYTES,
  preparePhoto,
  useAttach,
  useBlobSrc,
} from "../lib/blobs.ts";
import { clearSessionToken, getSessionToken } from "../lib/session.ts";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, createWorkOrder, type Rig } from "./sync-rig.tsx";

/** Rendered multi-step flows: generous under a loaded machine (the defaults are 5 s / 1 s). */
const SLOW_MS = 20_000;
configure({ asyncUtilTimeout: 5_000 });

interface Api {
  sync: SyncContextValue;
  attach: ReturnType<typeof useAttach>;
}

/** Renders the app with a probe that hands out the sync context and `useAttach`. */
async function mount(rig: Rig, photos: Array<string | null> = []) {
  const api: { current: Api | null } = { current: null };
  function Probe() {
    const sync = useSync();
    const attach = useAttach();
    api.current = { sync, attach };
    return null;
  }
  function Photo({ sha, slot }: { sha: string | null; slot: string }) {
    const src = useBlobSrc(sha);
    return <output data-testid={slot}>{src ?? "none"}</output>;
  }
  const slots = photos.map((sha, n) => ({ sha, slot: `photo-${n}` }));
  const view = render(
    <rig.App>
      <Probe />
      {slots.map(({ sha, slot }) => (
        <Photo key={slot} sha={sha} slot={slot} />
      ))}
    </rig.App>,
  );
  await waitFor(() => expect(api.current?.sync.signedIn).toBe(true));
  return { api: api as { current: Api }, view };
}

function png(n: number, seed = 1): Blob {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = (i * 17 + seed) & 0xff;
  return new Blob([bytes], { type: "image/png" });
}

async function shaOfBlob(b: Blob): Promise<string> {
  return sha256Hex(new Uint8Array(await b.arrayBuffer()));
}

describe("attach with the blob queue", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it(
    "works offline: the link op and the bytes are queued; online, the bytes reach the server",
    async () => {
      const rig = await createRig(40);
      const wo = await createWorkOrder(rig);
      rig.flags.offline = true;
      const { api } = await mount(rig);
      const file = png(3000);
      const res: AttachResult = await api.current.attach({
        entity: "work_order",
        entity_id: wo,
        kind: "photo",
        file,
      });
      expect(res.pending).toBe(true);
      expect(res.sha).toBe(await shaOfBlob(file));
      expect(res.op.payload).toMatchObject({
        blob_sha: res.sha,
        entity: "work_order",
        entity_id: wo,
        kind: "photo",
      });
      const links = async () =>
        (await rig.db.outbox()).filter((r) => r.op.entity === "attachment_link");
      expect((await links()).map((r) => [r.op.op_id, r.status])).toEqual([
        [res.op.op_id, "pending"],
      ]);
      expect((await rig.db.pendingBlobs()).map((b) => [b.sha, b.mime, b.size])).toEqual([
        [res.sha, "image/png", 3000],
      ]);
      await waitFor(() => expect(api.current.sync.state.blobs).toBe(1));
      expect(rig.transport.blobs.size).toBe(0);

      rig.flags.offline = false;
      await api.current.sync.syncNow();
      await api.current.sync.uploadBlobs();
      expect(rig.transport.blobs.get(res.sha)?.bytes.byteLength).toBe(3000);
      expect(await rig.db.pendingBlobs()).toEqual([]);
      expect((await links()).map((r) => r.status)).toEqual(["confirmed"]);
      await waitFor(() => expect(api.current.sync.state.blobs).toBe(0));
    },
    SLOW_MS,
  );

  it(
    "node_forgotten wipes the queued photos with the rest of the device (§10)",
    async () => {
      const rig = await createRig(45);
      const wo = await createWorkOrder(rig);
      rig.flags.offline = true;
      const { api } = await mount(rig);
      await api.current.attach({
        entity: "work_order",
        entity_id: wo,
        kind: "photo",
        file: png(99),
      });
      expect(await rig.db.pendingBlobs()).toHaveLength(1);
      rig.flags.offline = false;
      rig.flags.forgotten = true;
      await api.current.sync.syncNow().catch(() => undefined);
      await waitFor(async () => expect(await rig.db.pendingBlobs()).toEqual([]));
      expect(rig.transport.blobs.size).toBe(0);
      localStorage.removeItem("lkup.forgotten_notice");
    },
    SLOW_MS,
  );

  it(
    "refuses a file over the org's limit (25 MB by default) before anything is queued",
    async () => {
      const rig = await createRig(41);
      const wo = await createWorkOrder(rig);
      const { api } = await mount(rig);
      const big = new Blob([new Uint8Array(maxFileBytes(null) + 1)], { type: "application/pdf" });
      await expect(
        api.current.attach({ entity: "work_order", entity_id: wo, kind: "document", file: big }),
      ).rejects.toBeInstanceOf(BlobTooLargeError);
      expect((await rig.db.outbox()).filter((r) => r.status === "pending")).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
    },
    SLOW_MS,
  );
});

describe("useBlobSrc", () => {
  const urlApi: { create?: typeof URL.createObjectURL; revoke?: typeof URL.revokeObjectURL } = {};
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    if ("create" in urlApi) {
      URL.createObjectURL = urlApi.create as typeof URL.createObjectURL;
      URL.revokeObjectURL = urlApi.revoke as typeof URL.revokeObjectURL;
      delete urlApi.create;
      delete urlApi.revoke;
    }
  });

  it(
    "an object URL while the bytes are queued, shared and revoked; then the server URL",
    async () => {
      let n = 0;
      const created: Blob[] = [];
      const createObjectURL = vi.fn((b: Blob) => {
        created.push(b);
        n += 1;
        return `blob:local-${n}`;
      });
      const revokeObjectURL = vi.fn();
      // jsdom has no object URLs: install fakes on the URL class, restored after the test
      urlApi.create = URL.createObjectURL;
      urlApi.revoke = URL.revokeObjectURL;
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;

      const rig = await createRig(42);
      const wo = await createWorkOrder(rig);
      rig.flags.offline = true;
      const file = png(1234, 9);
      const sha = await shaOfBlob(file);
      const first = await mount(rig);
      await first.api.current.attach({ entity: "work_order", entity_id: wo, kind: "photo", file });
      first.view.unmount();

      // two components show the same queued photo, a third shows nothing
      const { api } = await mount(rig, [sha, sha, null]);
      await waitFor(() => expect(screen.getByTestId("photo-0").textContent).toBe("blob:local-1"));
      await waitFor(() => expect(screen.getByTestId("photo-1").textContent).toBe("blob:local-1"));
      expect(screen.getByTestId("photo-2").textContent).toBe("none");
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(created[0]?.type).toBe("image/png");
      expect(await shaOfBlob(created[0] as Blob)).toBe(sha);
      expect(revokeObjectURL).not.toHaveBeenCalled();

      // uploaded: the server URL with the token, and the local URL is let go
      rig.flags.offline = false;
      await api.current.sync.syncNow();
      await api.current.sync.uploadBlobs();
      const token = getSessionToken() ?? "";
      await waitFor(() =>
        expect(screen.getByTestId("photo-0").textContent).toContain(
          `/blobs/${sha}?token=${encodeURIComponent(token)}`,
        ),
      );
      expect(screen.getByTestId("photo-1").textContent).toBe(
        screen.getByTestId("photo-0").textContent,
      );
      // the release runs in the effect cleanup, after the commit that shows the server URL
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:local-1"));
      expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    },
    SLOW_MS,
  );

  it(
    "a blob that was never queued here: the server URL; no hash or no session: null",
    async () => {
      const rig = await createRig(43);
      const sha = "a".repeat(64);
      const { view } = await mount(rig, [sha, null]);
      expect(screen.getByTestId("photo-0").textContent).toContain(`/blobs/${sha}?token=`);
      expect(screen.getByTestId("photo-1").textContent).toBe("none");
      view.unmount();
      clearSessionToken();
      render(
        <rig.App>
          <NoSession sha={sha} />
        </rig.App>,
      );
      expect((await screen.findByTestId("no-session")).textContent).toBe("none");
    },
    SLOW_MS,
  );

  it(
    "outside a SyncProvider it still answers from the session alone",
    () => {
      render(<NoSession sha={null} />);
      expect(screen.getByTestId("no-session").textContent).toBe("none");
    },
    SLOW_MS,
  );
});

function NoSession({ sha }: { sha: string | null }) {
  const src = useBlobSrc(sha);
  return <output data-testid="no-session">{src ?? "none"}</output>;
}

describe("preparePhoto", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A browser with `createImageBitmap` and `OffscreenCanvas`, recording what was drawn. */
  function fakeCanvas(width: number, height: number, jpegBytes = 1000) {
    const drawn: Array<{ w: number; h: number }> = [];
    const encoded: Array<{ type?: string; quality?: number }> = [];
    const close = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width, height, close })),
    );
    class FakeOffscreenCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        return {
          fillStyle: "",
          fillRect: () => undefined,
          drawImage: (_b: unknown, _x: number, _y: number, w: number, h: number) => {
            drawn.push({ w, h });
          },
        };
      }
      async convertToBlob(opts: { type?: string; quality?: number }) {
        encoded.push(opts);
        return new Blob([new Uint8Array(jpegBytes)], { type: opts.type });
      }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    return { drawn, encoded, close };
  }

  it(
    "leaves small images, non-images and browsers without createImageBitmap alone",
    async () => {
      const small = png(1000);
      expect(await preparePhoto(small)).toBe(small);
      const pdf = new Blob([new Uint8Array(PHOTO_MAX_BYTES + 1)], { type: "application/pdf" });
      expect(await preparePhoto(pdf)).toBe(pdf);
      const big = png(PHOTO_MAX_BYTES + 1);
      expect(typeof globalThis.createImageBitmap).toBe("undefined"); // jsdom
      expect(await preparePhoto(big)).toBe(big);
    },
    SLOW_MS,
  );

  it(
    "an image over 2 MB becomes a JPEG 0.85 with at most 2048 px on the long side",
    async () => {
      const landscape = fakeCanvas(4000, 3000);
      const out = await preparePhoto(png(PHOTO_MAX_BYTES + 1));
      expect(out.type).toBe("image/jpeg");
      expect(out.size).toBe(1000);
      expect(landscape.drawn).toEqual([{ w: 2048, h: 1536 }]);
      expect(landscape.encoded).toEqual([{ type: "image/jpeg", quality: PHOTO_JPEG_QUALITY }]);
      expect(landscape.close).toHaveBeenCalled();

      const portrait = fakeCanvas(3000, 4000);
      await preparePhoto(png(PHOTO_MAX_BYTES + 1));
      expect(portrait.drawn).toEqual([{ w: 1536, h: 2048 }]);

      // already small enough in pixels: re-encoded at the same size
      const narrow = fakeCanvas(1200, 900);
      await preparePhoto(png(PHOTO_MAX_BYTES + 1));
      expect(narrow.drawn).toEqual([{ w: 1200, h: 900 }]);
    },
    SLOW_MS,
  );

  it(
    "keeps the original when decoding fails or the JPEG would not be smaller",
    async () => {
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => {
          throw new Error("cannot decode HEIC");
        }),
      );
      const heic = new Blob([new Uint8Array(PHOTO_MAX_BYTES + 1)], { type: "image/heic" });
      expect(await preparePhoto(heic)).toBe(heic);
      fakeCanvas(4000, 3000, PHOTO_MAX_BYTES + 5);
      const big = png(PHOTO_MAX_BYTES + 1);
      expect(await preparePhoto(big)).toBe(big);
    },
    SLOW_MS,
  );

  it(
    "attach queues the downscaled photo and hashes it; a document is queued as it is",
    async () => {
      await activateLocale("en");
      const rig = await createRig(44);
      const wo = await createWorkOrder(rig);
      const { api } = await mount(rig);
      fakeCanvas(4000, 3000, 777);
      const res = await api.current.attach({
        entity: "work_order",
        entity_id: wo,
        kind: "photo",
        file: png(PHOTO_MAX_BYTES + 1),
      });
      expect((await rig.db.pendingBlobs()).map((b) => [b.mime, b.size])).toEqual([
        ["image/jpeg", 777],
      ]);
      expect(res.sha).toBe(await sha256Hex(new Uint8Array(777)));
      const doc = await api.current.attach({
        entity: "work_order",
        entity_id: wo,
        kind: "document",
        file: png(PHOTO_MAX_BYTES + 1, 2),
      });
      expect((await rig.db.pendingBlobs()).find((b) => b.sha === doc.sha)?.size).toBe(
        PHOTO_MAX_BYTES + 1,
      );
      clearSessionToken();
    },
    SLOW_MS,
  );
});
