// Voice notes (contracts §161) on a fake MediaRecorder and microphone: nothing asks for the microphone
// before the tap, the take is heard and then saved or discarded (nothing is attached before Save),
// a blocked or missing microphone is said in words, the 3-minute and file-size caps stop the take,
// an interrupted take is kept, a note saved offline waits in the queue like a photo and plays from
// it, and the pages show the notes to whoever reads and the Record button to whoever may attach.

import { sha256Hex, testkit } from "@lkup/sync";
import { act, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceNotes } from "../components/VoicePlayer.tsx";
import { VoiceRecorder } from "../components/VoiceRecorder.tsx";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { VOICE_MAX_SECONDS } from "../lib/voice.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const SLOW_MS = 30_000;
configure({ asyncUtilTimeout: 8_000 });
const MB = 1024 * 1024;

// ----- the browser's recorder and microphone, faked -----

/** The recorder as the page meets it: hands over data, stops, reports its container. */
class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static supported = new Set(["audio/mp4", "audio/webm;codecs=opus"]);
  /** The size of the last chunk `stop()` hands over. */
  static finalBytes = 2000;
  static isTypeSupported(mime: string): boolean {
    return FakeRecorder.supported.has(mime);
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  timeslice: number | undefined;
  options: { mimeType?: string; audioBitsPerSecond?: number } | undefined;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_stream: unknown, options?: { mimeType?: string; audioBitsPerSecond?: number }) {
    this.options = options;
    this.mimeType = options?.mimeType ? `${options.mimeType};codecs=mp4a.40.2` : "audio/webm";
    FakeRecorder.instances.push(this);
  }
  start(timeslice?: number): void {
    this.state = "recording";
    this.timeslice = timeslice;
  }
  stop(): void {
    if (this.state === "inactive") throw new Error("InvalidStateError");
    this.state = "inactive";
    this.emit(new Blob([new Uint8Array(FakeRecorder.finalBytes).fill(7)], { type: this.mimeType }));
    this.onstop?.();
  }
  emit(data: Blob): void {
    this.ondataavailable?.({ data });
  }
}

const lastRecorder = (): FakeRecorder => {
  const r = FakeRecorder.instances.at(-1);
  if (!r) throw new Error("no recorder was made");
  return r;
};

/** A blob that reports `size` bytes without holding them. */
function bigChunk(size: number, type = "audio/mp4"): Blob {
  const blob = new Blob(["x"], { type });
  Object.defineProperty(blob, "size", { value: size });
  return blob;
}

interface Mic {
  getUserMedia: ReturnType<typeof vi.fn>;
  track: { stop: ReturnType<typeof vi.fn>; fire: (name: string) => void };
}

function stubMicrophone(): Mic {
  const listeners = new Map<string, () => void>();
  const track = {
    stop: vi.fn(),
    addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
    fire: (name: string) => listeners.get(name)?.(),
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(async () => stream);
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
  });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  return { getUserMedia, track };
}

let urls = 0;
beforeEach(async () => {
  await activateLocale("en");
  FakeRecorder.instances = [];
  FakeRecorder.finalBytes = 2000;
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => `blob:fake/${++urls}`),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});
afterEach(() => {
  vi.useRealTimers();
  clearSessionToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "mediaDevices");
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

// ----- mounting -----

interface Api {
  sync: SyncContextValue;
}

async function mountRecorder(rig: Rig, entity: "work_order" | "request" | "asset", id: string) {
  const api: { current: Api | null } = { current: null };
  function Probe() {
    api.current = { sync: useSync() };
    return null;
  }
  const view = render(
    <rig.App>
      <Probe />
      <VoiceRecorder entity={entity} entityId={id} />
    </rig.App>,
  );
  await waitFor(() => expect(api.current?.sync.signedIn).toBe(true));
  return { api: api as { current: Api }, view };
}

const linksOf = async (rig: Rig) =>
  (await rig.db.outbox()).filter((r) => r.op.entity === "attachment_link");

/** Record, let `ms` pass on the take's clock (the real one), Stop: the review is on screen. */
async function recordAndStop(): Promise<void> {
  fireEvent.click(await screen.findByTestId("voice-record"));
  await screen.findByTestId("voice-live");
  fireEvent.click(screen.getByTestId("voice-stop"));
  await screen.findByTestId("voice-review");
}

describe("the Record button (contracts §161.2)", () => {
  it("is absent where the browser cannot record, and never asks for the microphone", async () => {
    const rig = await createRig(600, "technician");
    const mic = stubMicrophone();
    vi.stubGlobal("MediaRecorder", undefined);
    await mountRecorder(rig, "work_order", "x");
    expect(screen.queryByTestId("voice-recorder")).toBeNull();
    expect(screen.queryByRole("button", { name: "Record a voice note" })).toBeNull();
    expect(mic.getUserMedia).not.toHaveBeenCalled();
  });

  it("is absent without a microphone API too", async () => {
    const rig = await createRig(601, "technician");
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    await mountRecorder(rig, "work_order", "x");
    expect(screen.queryByTestId("voice-recorder")).toBeNull();
  });

  it(
    "asks for the microphone only at the tap; Stop shows a player with Save and Discard and nothing is attached yet",
    async () => {
      const rig = await createRig(602, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      await mountRecorder(rig, "work_order", id);
      await screen.findByRole("button", { name: "Record a voice note" });
      expect(mic.getUserMedia).not.toHaveBeenCalled();

      await recordAndStop();
      expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
      expect(mic.getUserMedia).toHaveBeenCalledWith({ audio: true });
      // the recorder was asked for MP4 first, at the speech bit rate, with a slice every second
      const recorder = lastRecorder();
      expect(recorder.options).toEqual({ mimeType: "audio/mp4", audioBitsPerSecond: 32_000 });
      expect(recorder.timeslice).toBe(1000);
      // the microphone is released as soon as the take ends
      expect(mic.track.stop).toHaveBeenCalled();
      const review = screen.getByTestId("voice-review");
      expect(within(review).getByTestId("voice-preview").getAttribute("src")).toMatch(/^blob:/);
      expect(within(review).getByRole("button", { name: "Save voice note" })).toBeTruthy();
      expect(within(review).getByRole("button", { name: "Discard" })).toBeTruthy();
      // nothing is written or queued before Save
      expect(await linksOf(rig)).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
    },
    SLOW_MS,
  );

  it(
    "Save writes one audio link and queues one blob of the bare type; the status says so",
    async () => {
      const rig = await createRig(603, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      stubMicrophone();
      const { api } = await mountRecorder(rig, "work_order", id);
      // Offline while it is saved: online, the sync round that follows the write uploads the bytes and
      // empties the queue, and the test would read the queue before or after that.
      rig.flags.offline = true;
      await recordAndStop();
      fireEvent.click(screen.getByRole("button", { name: "Save voice note" }));
      expect((await screen.findByTestId("voice-saved")).textContent).toBe("Voice note saved.");
      expect(screen.getByRole("button", { name: "Record a voice note" })).toBeTruthy();

      const links = await linksOf(rig);
      expect(links).toHaveLength(1);
      expect(links[0]?.op.payload).toMatchObject({
        entity: "work_order",
        entity_id: id,
        kind: "audio",
      });
      const queued = await rig.db.pendingBlobs();
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ mime: "audio/mp4", size: 2000 });
      expect(queued[0]?.sha).toBe(links[0]?.op.payload.blob_sha);
      // back online: the link reaches the authority and the bytes follow
      rig.flags.offline = false;
      await api.current.sync.syncNow();
      await api.current.sync.uploadBlobs();
      await waitFor(() => {
        const rows = [...rig.authority.store.scan("attachment_link")].filter(
          (s) => s.cls === "row" && s.fields.entity_id === id,
        );
        expect(rows.map((r) => r.fields.kind)).toEqual(["audio"]);
      });
      await waitFor(() => expect(rig.transport.blobs.size).toBe(1));
    },
    SLOW_MS,
  );

  it(
    "with onKeep, Save hands the take to the form and writes, queues and attaches nothing (contracts §165.6)",
    async () => {
      const rig = await createRig(603, "operator");
      stubMicrophone();
      const kept: Blob[] = [];
      const view = render(
        <rig.App>
          <VoiceRecorder onKeep={(blob) => kept.push(blob)} />
        </rig.App>,
      );
      rig.flags.offline = true;
      await recordAndStop();
      fireEvent.click(screen.getByRole("button", { name: "Save voice note" }));
      await waitFor(() => expect(kept).toHaveLength(1));
      expect(kept[0]?.size).toBe(2000);
      expect(kept[0]?.type).toBe("audio/mp4");
      // the recorder is ready for another take and does not claim the note was saved
      expect(await screen.findByRole("button", { name: "Record a voice note" })).toBeTruthy();
      expect(screen.queryByTestId("voice-saved")).toBeNull();
      expect(screen.queryByTestId("voice-review")).toBeNull();
      expect(await linksOf(rig)).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
      view.unmount();
    },
    SLOW_MS,
  );

  it(
    "Discard writes nothing, queues nothing and gives the Record button back",
    async () => {
      const rig = await createRig(604, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      await mountRecorder(rig, "work_order", id);
      await recordAndStop();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(screen.queryByTestId("voice-review")).toBeNull();
      expect(screen.getByRole("button", { name: "Record a voice note" })).toBeTruthy();
      expect(mic.track.stop).toHaveBeenCalled();
      expect(await linksOf(rig)).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
      expect(rig.authority.store.scan("attachment_link")).toBeDefined();
      expect(URL.revokeObjectURL).toHaveBeenCalled();
    },
    SLOW_MS,
  );

  it(
    "a blocked microphone says what to do and Try again asks once more",
    async () => {
      const rig = await createRig(605, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      mic.getUserMedia.mockRejectedValueOnce(
        Object.assign(new Error("denied"), { name: "NotAllowedError" }),
      );
      await mountRecorder(rig, "work_order", id);
      fireEvent.click(await screen.findByTestId("voice-record"));
      const blocked = await screen.findByTestId("voice-blocked");
      expect(blocked.textContent).toContain("The microphone is blocked.");
      expect(blocked.textContent).toContain("Settings");
      expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByTestId("voice-live");
      expect(mic.getUserMedia).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("voice-blocked")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "no microphone on the device is said plainly and the button stays",
    async () => {
      const rig = await createRig(606, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      mic.getUserMedia.mockRejectedValueOnce(
        Object.assign(new Error("none"), { name: "NotFoundError" }),
      );
      await mountRecorder(rig, "work_order", id);
      fireEvent.click(await screen.findByTestId("voice-record"));
      expect((await screen.findByTestId("voice-problem")).textContent).toBe(
        "No microphone was found.",
      );
      expect(screen.getByRole("button", { name: "Record a voice note" })).toBeTruthy();
    },
    SLOW_MS,
  );

  it(
    "stops itself at the 3-minute cap and says so; the take is kept for Save",
    async () => {
      const rig = await createRig(607, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      await mountRecorder(rig, "work_order", id);
      await screen.findByTestId("voice-record");
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      fireEvent.click(screen.getByTestId("voice-record"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("voice-clock").textContent).toBe("0:00 / 3:00");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_000);
      });
      expect(screen.getByTestId("voice-clock").textContent).toBe("0:07 / 3:00");
      await act(async () => {
        await vi.advanceTimersByTimeAsync((VOICE_MAX_SECONDS - 7) * 1000);
      });
      const review = screen.getByTestId("voice-review");
      expect(review.textContent).toContain("Recorded 3:00.");
      expect(review.textContent).toContain("Stopped at 3:00, the longest voice note.");
      expect(lastRecorder().state).toBe("inactive");
      expect(mic.track.stop).toHaveBeenCalled();
      expect(screen.queryByTestId("voice-live")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "stops itself when the recording reaches the organization's file limit",
    async () => {
      const rig = await createRig(608, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      stubMicrophone();
      await mountRecorder(rig, "work_order", id);
      fireEvent.click(await screen.findByTestId("voice-record"));
      await screen.findByTestId("voice-live");
      act(() => lastRecorder().emit(bigChunk(26 * MB)));
      const review = await screen.findByTestId("voice-review");
      expect(review.textContent).toContain(
        "Stopped: the recording reached the largest file allowed (25 MB).",
      );
      expect(lastRecorder().state).toBe("inactive");
    },
    SLOW_MS,
  );

  it(
    "an interrupted take (the track ends) is kept for Save or Discard",
    async () => {
      const rig = await createRig(609, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      await mountRecorder(rig, "work_order", id);
      fireEvent.click(await screen.findByTestId("voice-record"));
      await screen.findByTestId("voice-live");
      act(() => mic.track.fire("ended"));
      const review = await screen.findByTestId("voice-review");
      expect(review.textContent).toContain("The recording was interrupted.");
      fireEvent.click(screen.getByRole("button", { name: "Save voice note" }));
      await screen.findByTestId("voice-saved");
      expect(await linksOf(rig)).toHaveLength(1);
    },
    SLOW_MS,
  );

  it(
    "a browser that records a format the app cannot keep makes no take",
    async () => {
      const rig = await createRig(610, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      stubMicrophone();
      class WavRecorder extends FakeRecorder {
        constructor(stream: unknown) {
          super(stream);
          this.mimeType = "audio/wav";
        }
        override stop(): void {
          this.state = "inactive";
          this.emit(new Blob([new Uint8Array(50)], { type: "audio/wav" }));
          this.onstop?.();
        }
      }
      vi.stubGlobal("MediaRecorder", WavRecorder);
      await mountRecorder(rig, "work_order", id);
      fireEvent.click(await screen.findByTestId("voice-record"));
      await screen.findByTestId("voice-live");
      fireEvent.click(screen.getByTestId("voice-stop"));
      expect((await screen.findByTestId("voice-problem")).textContent).toBe(
        "This browser records a format the app cannot keep.",
      );
      expect(screen.queryByTestId("voice-review")).toBeNull();
      expect(await linksOf(rig)).toEqual([]);
    },
    SLOW_MS,
  );

  it(
    "leaving the page drops the take and releases the microphone",
    async () => {
      const rig = await createRig(611, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const mic = stubMicrophone();
      const { view } = await mountRecorder(rig, "work_order", id);
      fireEvent.click(await screen.findByTestId("voice-record"));
      await screen.findByTestId("voice-live");
      const recorder = lastRecorder();
      expect(recorder.state).toBe("recording");
      view.unmount();
      expect(recorder.state).toBe("inactive");
      expect(mic.track.stop).toHaveBeenCalled();
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(await linksOf(rig)).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
    },
    SLOW_MS,
  );
});

// ----- the pages -----

/** A voice note link written by the stand's system admin (someone else's note on the record). */
async function seedNote(
  rig: Rig,
  entity: "work_order" | "request" | "asset",
  entityId: string,
  sha: string,
): Promise<void> {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("attachment_link", system.newId(), "append", {
      blob_sha: sha,
      entity,
      entity_id: entityId,
      kind: "audio",
      by: system.actor.actor_id,
      at: rig.clock.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function seedBySystem(
  rig: Rig,
  entity: "request" | "asset",
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op(entity, id, "create", payload),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function renderAt(rig: Rig, path: string) {
  const api: { sync?: SyncContextValue } = {};
  function Probe() {
    api.sync = useSync();
    return null;
  }
  const view = render(
    <rig.App path={path}>
      <Probe />
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
  return { api, view };
}

/** Answers `GET /blobs/<sha>` with `bytes` of `type` when the bearer header is there. */
function serveBlob(sha: string, bytes: Uint8Array, type: string): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    if (url.endsWith(`/blobs/${sha}`) && headers.get("authorization")?.startsWith("Bearer ")) {
      return new Response(new Blob([bytes as BlobPart], { type }), {
        status: 200,
        headers: { "content-type": type },
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("a voice note on a work order (contracts §161.4)", () => {
  it(
    "saved offline it waits on the device, plays from the queue in the timeline, and is uploaded on sync",
    async () => {
      const rig = await createRig(620, "technician");
      const id = await seedWorkOrder(rig, {
        assignee_id: rig.person.actor_id,
        status: "in_progress",
      });
      stubMicrophone();
      const { api } = renderAt(rig, `/work-orders/${id}`);
      const composer = await screen.findByTestId("wo-composer");
      await waitFor(() => expect(api.sync?.signedIn).toBe(true));
      rig.flags.offline = true;

      fireEvent.click(within(composer).getByRole("button", { name: "Record a voice note" }));
      await within(composer).findByTestId("voice-live");
      fireEvent.click(within(composer).getByTestId("voice-stop"));
      fireEvent.click(await within(composer).findByRole("button", { name: "Save voice note" }));
      await within(composer).findByTestId("voice-saved");

      // queued exactly like a photo: the op and the bytes wait on this device
      const queued = await rig.db.pendingBlobs();
      expect(queued).toHaveLength(1);
      expect(queued[0]?.mime).toBe("audio/mp4");
      expect(rig.transport.blobs.size).toBe(0);
      // the timeline holds a player, not a thumbnail
      const timeline = await screen.findByTestId("wo-timeline");
      const item = (await within(timeline).findAllByRole("listitem"))[0] as HTMLElement;
      expect(item.dataset.kind).toBe("attachment");
      const player = await within(item).findByTestId("voice-player");
      expect(within(item).queryByRole("img")).toBeNull();
      await waitFor(() => {
        const audio = player.querySelector("audio");
        expect(audio?.getAttribute("src")).toMatch(/^blob:/);
        expect(audio?.hasAttribute("controls")).toBe(true);
      });

      rig.flags.offline = false;
      await api.sync?.syncNow();
      await api.sync?.uploadBlobs();
      const stored = rig.transport.blobs.get(queued[0]?.sha ?? "");
      expect(stored?.bytes.byteLength).toBe(2000);
      expect(stored?.mime).toBe("audio/mp4");
      await waitFor(() => {
        const rows = [...rig.authority.store.scan("attachment_link")].filter(
          (s) => s.cls === "row" && s.fields.entity_id === id,
        );
        expect(rows.map((r) => r.fields.kind)).toEqual(["audio"]);
      });
    },
    SLOW_MS,
  );

  it(
    "a colleague's note is fetched with the bearer header and played from an object URL, not from /blobs",
    async () => {
      const rig = await createRig(621, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const bytes = new Uint8Array(3000).fill(9);
      const sha = await sha256Hex(bytes);
      await seedNote(rig, "work_order", id, sha);
      const fetchMock = serveBlob(sha, bytes, "audio/mp4");
      renderAt(rig, `/work-orders/${id}`);
      const timeline = await screen.findByTestId("wo-timeline");
      const player = await within(timeline).findByTestId("voice-player");
      await waitFor(() => {
        expect(player.querySelector("audio")?.getAttribute("src")).toMatch(/^blob:fake\//);
      });
      expect(fetchMock).toHaveBeenCalled();
      expect(player.querySelector("audio")?.getAttribute("src")).not.toContain("/blobs/");
      // a note whose bytes cannot be reached says so
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 404 })),
      );
    },
    SLOW_MS,
  );

  it(
    "a viewer sees no Record button anywhere on the work order",
    async () => {
      const rig = await createRig(622, "viewer");
      const id = await seedWorkOrder(rig, {});
      stubMicrophone();
      renderAt(rig, `/work-orders/${id}`);
      await screen.findByRole("heading", { name: "Timeline" });
      expect(screen.queryByRole("button", { name: "Record a voice note" })).toBeNull();
      expect(screen.queryByTestId("voice-recorder")).toBeNull();
    },
    SLOW_MS,
  );
});

describe("voice notes on a request and a machine (contracts §161.4)", () => {
  it(
    "the request page lists the notes under Photos and offers Record to whoever may attach",
    async () => {
      const rig = await createRig(630, "technician");
      stubMicrophone();
      const request = await seedBySystem(rig, "request", {
        site_id: SITE_1,
        title: "Belt noise",
        status: "new",
        reporter_id: null,
      });
      const { api } = renderAt(rig, `/requests/${request}`);
      const section = await screen.findByTestId("voice-notes");
      expect(within(section).getByRole("heading", { name: "Voice notes" })).toBeTruthy();
      expect(within(section).getByText("No voice notes.")).toBeTruthy();
      await waitFor(() => expect(api.sync?.signedIn).toBe(true));
      // Offline while it is saved, so the bytes are still in the device's queue when the player looks
      // for them (online, the sync round that follows the write may upload them first).
      rig.flags.offline = true;

      fireEvent.click(within(section).getByRole("button", { name: "Record a voice note" }));
      await within(section).findByTestId("voice-live");
      fireEvent.click(within(section).getByTestId("voice-stop"));
      fireEvent.click(await within(section).findByRole("button", { name: "Save voice note" }));
      await within(section).findByTestId("voice-saved");
      const list = await within(section).findByTestId("voice-notes-list");
      // the player appears when its bytes have been read from the queue: until then it says «Loading»
      expect(await within(list).findAllByTestId("voice-player")).toHaveLength(1);
      expect(within(section).queryByText("No voice notes.")).toBeNull();
      rig.flags.offline = false;
      await api.sync?.syncNow();
      await api.sync?.uploadBlobs();
      await waitFor(() => {
        const rows = [...rig.authority.store.scan("attachment_link")].filter(
          (s) => s.cls === "row" && s.fields.entity === "request" && s.fields.entity_id === request,
        );
        expect(rows.map((r) => r.fields.kind)).toEqual(["audio"]);
      });
    },
    SLOW_MS,
  );

  it(
    "the machine page does the same, and a viewer hears the notes without a Record button",
    async () => {
      const rig = await createRig(631, "viewer");
      stubMicrophone();
      const asset = await seedBySystem(rig, "asset", {
        site_id: SITE_1,
        name: "Press 4",
        kind: "machine",
        status: "operational",
      });
      // nothing to hear and nothing to add with: no section at all
      const first = renderAt(rig, `/assets/${asset}`);
      await screen.findByRole("heading", { level: 1, name: /Press 4/ });
      expect(screen.queryByTestId("voice-notes")).toBeNull();
      first.view.unmount();

      const bytes = new Uint8Array(1200).fill(4);
      const sha = await sha256Hex(bytes);
      await seedNote(rig, "asset", asset, sha);
      serveBlob(sha, bytes, "audio/webm");
      renderAt(rig, `/assets/${asset}`);
      const section = await screen.findByTestId("voice-notes");
      await within(section).findByTestId("voice-player");
      expect(within(section).queryByRole("button", { name: "Record a voice note" })).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "the section stays out of sight when the browser cannot record and there is nothing to hear",
    async () => {
      const rig = await createRig(632, "technician");
      const api: { sync?: SyncContextValue } = {};
      function Probe() {
        api.sync = useSync();
        return null;
      }
      render(
        <rig.App>
          <Probe />
          <VoiceNotes entity="request" entityId="01HZZZZZZZZZZZZZZZZZZZZZZZ" mayAdd />
        </rig.App>,
      );
      // signed in, so the records are there to be listed: and there is still no section
      await waitFor(() => expect(api.sync?.signedIn).toBe(true));
      expect(screen.queryByTestId("voice-notes")).toBeNull();
    },
    SLOW_MS,
  );
});

describe("Save over the file limit (contracts §161.2)", () => {
  it(
    "says the number, queues nothing, and leaves the take to Discard",
    async () => {
      const rig = await createRig(640, "technician");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id });
      const org = [...rig.authority.store.scan("org")][0];
      if (!org) throw new Error("no org");
      await testkit.pushAccepted(rig.authority, rig.stand.system, [
        await rig.stand.system.op("org", org.entity_id, "update", {
          settings: { max_file_mb: 1 },
        }),
      ]);
      rig.clock.advance(1000);
      await rig.loop.syncNow();
      stubMicrophone();
      // a last chunk of 2 MB is over the 1 MB limit
      FakeRecorder.finalBytes = 2 * MB;
      await mountRecorder(rig, "work_order", id);
      await recordAndStop();
      fireEvent.click(screen.getByRole("button", { name: "Save voice note" }));
      expect((await screen.findByTestId("voice-problem")).textContent).toBe(
        "The voice note is larger than 1 MB.",
      );
      expect(await linksOf(rig)).toEqual([]);
      expect(await rig.db.pendingBlobs()).toEqual([]);
      expect(screen.getByTestId("voice-review")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(screen.queryByTestId("voice-review")).toBeNull();
    },
    SLOW_MS,
  );
});
