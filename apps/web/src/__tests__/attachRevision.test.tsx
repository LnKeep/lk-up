// `attachRevision` (contracts §27): offline too, the `document_revision` append is queued with its
// bytes in one transaction and followed by the `document` update of `current_revision_id`; the
// file is never downscaled; a file over the org's limit (contracts §74.1) is refused before anything is queued.

import { maxFileBytes } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { configure, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import {
  BlobTooLargeError,
  PHOTO_MAX_BYTES,
  type RevisionResult,
  useAttachRevision,
} from "../lib/blobs.ts";
import { memoryDocCache, setDocCache } from "../lib/doc-cache.ts";
import { clearSessionToken } from "../lib/session.ts";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const SLOW_MS = 20_000;
configure({ asyncUtilTimeout: 5_000 });

interface Api {
  sync: SyncContextValue;
  attachRevision: ReturnType<typeof useAttachRevision>;
}

async function mount(rig: Rig) {
  const api: { current: Api | null } = { current: null };
  function Probe() {
    api.current = { sync: useSync(), attachRevision: useAttachRevision() };
    return null;
  }
  render(
    <rig.App>
      <Probe />
    </rig.App>,
  );
  await waitFor(() => expect(api.current?.sync.signedIn).toBe(true));
  return api as { current: Api };
}

async function seedDocument(rig: Rig): Promise<string> {
  const doc = rig.stand.system.newId();
  await testkit.pushAccepted(rig.authority, rig.stand.system, [
    await rig.stand.system.op("document", doc, "create", { site_id: SITE_1, title: "Manual" }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return doc;
}

describe("attachRevision", () => {
  beforeEach(async () => {
    await activateLocale("en");
    setDocCache(memoryDocCache());
  });
  afterEach(() => {
    clearSessionToken();
    setDocCache(null);
  });

  it(
    "offline: the append with its bytes, then the pointer; a large image stays as it is",
    async () => {
      const rig = await createRig(320, "technician");
      const doc = await seedDocument(rig);
      rig.flags.offline = true;
      const api = await mount(rig);
      const size = PHOTO_MAX_BYTES + 1000;
      const scan = new File([new Uint8Array(size).fill(3)], "scan.jpg", { type: "image/jpeg" });
      const res: RevisionResult = await api.current.attachRevision({
        document_id: doc,
        file: scan,
        label: "  ",
        note: " Scanned at the machine ",
      });
      expect(res.pending).toBe(true);
      expect(res.revision.payload).toMatchObject({
        document_id: doc,
        blob_sha: res.sha,
        file_name: "scan.jpg",
        mime: "image/jpeg",
        size,
        label: null,
        note: "Scanned at the machine",
      });
      expect(res.update.payload).toMatchObject({ current_revision_id: res.revision.entity_id });
      const outbox = (await rig.db.outbox()).map((r) => [r.op.entity, r.op.kind, r.status]);
      expect(outbox).toEqual([
        ["document_revision", "append", "pending"],
        ["document", "update", "pending"],
      ]);
      expect((await rig.db.pendingBlobs()).map((b) => [b.sha, b.mime, b.size])).toEqual([
        [res.sha, "image/jpeg", size],
      ]);
    },
    SLOW_MS,
  );

  it(
    "refuses a file over the org's limit (25 MB by default) before anything is queued",
    async () => {
      const rig = await createRig(321, "technician");
      const doc = await seedDocument(rig);
      const api = await mount(rig);
      const big = new Blob([new Uint8Array(maxFileBytes(null) + 1)]);
      await expect(api.current.attachRevision({ document_id: doc, file: big })).rejects.toThrow(
        BlobTooLargeError,
      );
      expect(await rig.db.outbox()).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
    },
    SLOW_MS,
  );
});
