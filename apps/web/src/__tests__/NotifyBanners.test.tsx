// Contracts §175 in the shell: the banners the notification stream puts at the top of the open app
// (a link with the line and the site's name, a tap, one id one banner, only what is new since the
// screen was shown, newest first and three at a time, eight seconds, ✕, a swipe), and the bell that
// counts a streamed id once with the replica's rows. The stream itself is `sync/notify-live.test.ts`;
// here a fake opener hands the host its frames. Contracts §175.5 and §175.6 on top: a banner that is
// put up chimes and vibrates (never for a backlog frame or a repeated id), the two switches of the
// screen (banners off: counted, no banner, no alert), and a station's frame, which mounts the same
// host for the signed-in person and takes it down at Sign out.

import { I18nProvider } from "@lingui/react";
import { schemaRegistry, testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { unreadCount } from "../lib/notifications.tsx";
import { resetNotifyAlert, saveNotifySwitches } from "../lib/notify-alert.ts";
import { BANNER_MS, notifyStore, STREAM_COUNT_MS } from "../lib/notify-banners.ts";
import { clearSessionToken } from "../lib/session.ts";
import { setStationDevice, writeStationInfo } from "../lib/station.ts";
import { Shell } from "../shell/Shell.tsx";
import { type SyncContextValue, SyncProvider, useSync } from "../sync/context.tsx";
import type { NotifyFrame, NotifyLiveHandlers, NotifyOpen } from "../sync/notify-live.ts";
import { createRig, type Rig } from "./sync-rig.tsx";

/** A stream the test drives: what the host asked for, and the frames it hands over. */
function fakeStream() {
  let handlers: NotifyLiveHandlers | null = null;
  let closes = 0;
  const open: NotifyOpen = (h) => {
    handlers = h;
    return {
      close() {
        closes += 1;
        handlers = null;
      },
    };
  };
  return {
    open,
    isOpen: () => handlers !== null,
    closes: () => closes,
    shown: () => act(() => handlers?.onShown()),
    send: (frame: NotifyFrame) => act(() => handlers?.onFrame(frame)),
  };
}

let sequence = 0;
function frame(extra: Partial<NotifyFrame> = {}): NotifyFrame {
  sequence += 1;
  const id = extra.id ?? `n-${sequence}`;
  return {
    id,
    kind: "wo_assigned",
    title: "Plant One",
    text: `WO-${sequence} assigned to you: Pump ${sequence}`,
    link: `/work-orders/${id}`,
    created_at: Date.now(),
    site_id: null,
    ...extra,
  };
}

/** A notification row the server wrote, pulled into the rig's replica. */
async function row(rig: Rig, id: string, readAt: number | null = null): Promise<void> {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("notification", id, "create", {
      person_id: rig.person.actor_id,
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: id,
      params: { number: "WO-1", title: "Pump" },
      read_at: readAt,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** The app's own sync context (its provider pulls only when asked: `live: null`, no timer). */
const app: { sync: SyncContextValue | null } = { sync: null };

function Probe() {
  app.sync = useSync();
  return null;
}

/** A row the server wrote, brought into the app's replica by one round of its own loop. */
async function pulled(rig: Rig, id: string, readAt: number | null = null): Promise<void> {
  await row(rig, id, readAt);
  await act(async () => {
    await app.sync?.syncNow();
  });
}

function App({ rig, stream }: { rig: Rig; stream: ReturnType<typeof fakeStream> | null }) {
  return (
    <I18nProvider i18n={i18n}>
      <SyncProvider
        runtime={{
          db: rig.db,
          transport: rig.transport,
          policies: schemaRegistry(),
          live: null,
          notify: stream?.open ?? null,
          timerMs: 0,
          clock: rig.clock,
        }}
      >
        <Probe />
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route path="/" element={<Shell />}>
              <Route index element={<h1>Home</h1>} />
              <Route path="notifications" element={<h1>Notification list</h1>} />
              <Route path="work-orders/:id" element={<h1>Work order page</h1>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </SyncProvider>
    </I18nProvider>
  );
}

const banners = () => screen.queryAllByTestId("notify-banner");
const bell = () => {
  const badge = within(screen.getByTestId("rail-bell")).queryByTestId("count-badge");
  return badge ? Number(badge.textContent) : 0;
};

async function shell(seed: number, stream: ReturnType<typeof fakeStream> | null) {
  const rig = await createRig(seed, { role: "technician", systemWrites: true });
  const view = render(<App rig={rig} stream={stream} />);
  await screen.findByRole("heading", { name: "Home" });
  return { rig, view };
}

describe("notify banners (contracts §175.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    notifyStore.reset();
  });
  afterEach(() => {
    vi.useRealTimers();
    clearSessionToken();
    notifyStore.reset();
  });

  it("shows a frame as a link with the line and the site's name; a tap opens it, marks the row read and removes the banner", async () => {
    const stream = fakeStream();
    const { rig } = await shell(901, stream);
    expect(stream.isOpen()).toBe(true);
    expect(screen.getByRole("region", { name: "New notifications" })).toBeTruthy();
    const f = frame({
      id: rig.stand.system.newId(),
      text: "WO-12 assigned to you: Replace the belt",
    });
    await pulled(rig, f.id);
    await stream.send(f);
    const [banner] = banners();
    if (!banner) throw new Error("no banner");
    expect(within(banner).getByText("Plant One")).toBeTruthy();
    const link = within(banner).getByRole("link", {
      name: /WO-12 assigned to you: Replace the belt/,
    });
    expect(link.getAttribute("href")).toBe(`/work-orders/${f.id}`);
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "Work order page" })).toBeTruthy();
    expect(banners()).toHaveLength(0);
    await waitFor(() =>
      expect(typeof rig.authority.store.get("notification", f.id)?.fields.read_at).toBe("number"),
    );
  });

  it("a frame with no link opens the notifications list; a tap on a row the replica lacks leaves it unread", async () => {
    const stream = fakeStream();
    const { rig } = await shell(902, stream);
    const f = frame({ link: null });
    await stream.send(f);
    const link = within(banners()[0] as HTMLElement).getByRole("link");
    expect(link.getAttribute("href")).toBe("/notifications");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "Notification list" })).toBeTruthy();
    expect(rig.authority.store.get("notification", f.id)).toBeUndefined();
  });

  it("one id twice is one banner, even after it was dismissed", async () => {
    const stream = fakeStream();
    await shell(903, stream);
    const f = frame();
    await stream.send(f);
    await stream.send(f);
    expect(banners()).toHaveLength(1);
    fireEvent.click(within(banners()[0] as HTMLElement).getByRole("button", { name: "Dismiss" }));
    expect(banners()).toHaveLength(0);
    await stream.send(f);
    expect(banners()).toHaveLength(0);
    expect(bell()).toBe(1);
  });

  it("a frame older than the moment the screen was shown has no banner but is counted; a new return to the app moves that moment", async () => {
    const stream = fakeStream();
    await shell(904, stream);
    await stream.send(frame({ created_at: Date.now() - 60_000 }));
    expect(banners()).toHaveLength(0);
    expect(bell()).toBe(1);
    // within two seconds before the screen was shown still counts as new
    await stream.send(frame({ created_at: Date.now() - 1_000 }));
    expect(banners()).toHaveLength(1);
    expect(bell()).toBe(2);
    // the page comes back to the front: what was created before that is not new
    const before = Date.now() - 10_000;
    await stream.shown();
    await stream.send(frame({ created_at: before }));
    expect(banners()).toHaveLength(1);
    expect(bell()).toBe(3);
  });

  it("stacks newest first, three at a time, and a fourth is a «+1 more» line to the list", async () => {
    const stream = fakeStream();
    await shell(905, stream);
    const fs = [frame(), frame(), frame(), frame()];
    for (const f of fs) await stream.send(f);
    expect(banners().map((b) => b.textContent)).toEqual([
      expect.stringContaining(fs[3]?.text ?? ""),
      expect.stringContaining(fs[2]?.text ?? ""),
      expect.stringContaining(fs[1]?.text ?? ""),
    ]);
    const more = screen.getByTestId("notify-more");
    expect(more.textContent).toBe("+1 more");
    expect(more.getAttribute("href")).toBe("/notifications");
    expect(bell()).toBe(4);
    // the oldest shows once a newer one is gone
    fireEvent.click(within(banners()[0] as HTMLElement).getByRole("button", { name: "Dismiss" }));
    expect(banners()).toHaveLength(3);
    expect(banners().at(-1)?.textContent).toContain(fs[0]?.text ?? "");
    expect(screen.queryByTestId("notify-more")).toBeNull();
  });

  it("a banner leaves after eight seconds, but not while it is pressed, hovered or focused", async () => {
    const stream = fakeStream();
    await shell(906, stream);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await stream.send(frame());
    expect(banners()).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(BANNER_MS - 1_000);
    });
    expect(banners()).toHaveLength(1);
    // pressed: the clock stops, whatever the time
    const banner = banners()[0] as HTMLElement;
    fireEvent.pointerDown(banner, { clientX: 5 });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(banners()).toHaveLength(1);
    fireEvent.pointerUp(banner, { clientX: 5 });
    // released: what was left (one second) runs
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(banners()).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(banners()).toHaveLength(0);

    await stream.send(frame());
    const second = banners()[0] as HTMLElement;
    fireEvent.pointerEnter(second);
    act(() => {
      vi.advanceTimersByTime(BANNER_MS * 2);
    });
    expect(banners()).toHaveLength(1);
    fireEvent.pointerLeave(second);
    act(() => {
      vi.advanceTimersByTime(BANNER_MS + 100);
    });
    expect(banners()).toHaveLength(0);

    await stream.send(frame());
    const third = banners()[0] as HTMLElement;
    fireEvent.focus(within(third).getByRole("link"));
    act(() => {
      vi.advanceTimersByTime(BANNER_MS * 2);
    });
    expect(banners()).toHaveLength(1);
    fireEvent.blur(within(third).getByRole("link"));
    act(() => {
      vi.advanceTimersByTime(BANNER_MS + 100);
    });
    expect(banners()).toHaveLength(0);
    // and it never took focus
    expect(document.activeElement).toBe(document.body);
  });

  it("a sideways swipe past a third of the banner dismisses it; a short drag does not, and is not a tap", async () => {
    const stream = fakeStream();
    await shell(907, stream);
    await stream.send(frame());
    const banner = banners()[0] as HTMLElement;
    const link = within(banner).getByRole("link");
    // 20 px: the banner stays, and the click that follows the drag opens nothing
    fireEvent.pointerDown(banner, { clientX: 100 });
    fireEvent.pointerMove(banner, { clientX: 120 });
    fireEvent.pointerUp(banner, { clientX: 120 });
    fireEvent.click(link);
    expect(banners()).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Work order page" })).toBeNull();
    // far enough
    fireEvent.pointerDown(banner, { clientX: 100 });
    fireEvent.pointerMove(banner, { clientX: 260 });
    fireEvent.pointerUp(banner, { clientX: 260 });
    expect(banners()).toHaveLength(0);
  });

  it("an unknown kind is neither shown nor counted", async () => {
    const stream = fakeStream();
    await shell(908, stream);
    await stream.send(frame({ kind: "from_the_future" }));
    expect(banners()).toHaveLength(0);
    expect(bell()).toBe(0);
  });

  it("a banner whose row arrives read from another device leaves", async () => {
    const stream = fakeStream();
    const { rig } = await shell(909, stream);
    const id = rig.stand.system.newId();
    await stream.send(frame({ id }));
    expect(banners()).toHaveLength(1);
    await pulled(rig, id, Date.now());
    await waitFor(() => expect(banners()).toHaveLength(0));
    expect(bell()).toBe(0);
  });

  it("nothing outlives the page: unmounting closes the stream and empties the banners and the count", async () => {
    const stream = fakeStream();
    const { view } = await shell(910, stream);
    await stream.send(frame());
    expect(banners()).toHaveLength(1);
    view.unmount();
    expect(stream.closes()).toBe(1);
    expect(banners()).toHaveLength(0);
    expect(notifyStore.getSnapshot()).toEqual({ banners: [], streamed: [] });
  });

  it("opens no stream where the runtime has none", async () => {
    await shell(911, null);
    expect(banners()).toHaveLength(0);
    expect(screen.getByRole("region", { name: "New notifications" })).toBeTruthy();
  });
});

/** The page's `AudioContext`, awake as soon as a gesture makes it: how many tones it was asked for. */
class FakeAudioContext {
  static made: FakeAudioContext[] = [];
  state = "suspended";
  currentTime = 1;
  destination = {};
  tones = 0;
  constructor() {
    FakeAudioContext.made.push(this);
  }
  async resume() {
    this.state = "running";
  }
  createOscillator() {
    this.tones += 1;
    return {
      type: "",
      frequency: { value: 0 },
      connect() {},
      disconnect() {},
      start() {},
      stop() {},
      onended: null,
    };
  }
  createGain() {
    return {
      gain: {
        setValueAtTime() {},
        linearRampToValueAtTime() {},
        exponentialRampToValueAtTime() {},
      },
      connect() {},
      disconnect() {},
    };
  }
}

describe("the chime and the vibration of a banner, and the switches (contracts §175.5, §175.6)", () => {
  const vibrate = vi.fn((_pattern: number | number[]) => true);
  const tones = () => FakeAudioContext.made.reduce((n, c) => n + c.tones, 0);
  const tap = () => fireEvent.pointerDown(document.body);

  beforeEach(async () => {
    await activateLocale("en");
    notifyStore.reset();
    resetNotifyAlert();
    FakeAudioContext.made = [];
    vibrate.mockClear();
    vi.stubGlobal("AudioContext", FakeAudioContext);
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "vibrate");
    clearSessionToken();
    notifyStore.reset();
    resetNotifyAlert();
  });

  it("a new banner chimes (after the page's first tap) and vibrates once; the same id again does neither", async () => {
    const stream = fakeStream();
    await shell(920, stream);
    tap();
    const f = frame();
    await stream.send(f);
    expect(banners()).toHaveLength(1);
    expect(tones()).toBe(2);
    expect(vibrate).toHaveBeenCalledExactlyOnceWith([200, 100, 200]);
    await stream.send(f);
    expect(tones()).toBe(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it("before any tap the banner shows and vibrates, and the chime is silent", async () => {
    const stream = fakeStream();
    await shell(921, stream);
    await stream.send(frame());
    expect(banners()).toHaveLength(1);
    expect(FakeAudioContext.made).toHaveLength(0);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it("a backlog frame (older than the moment the screen was shown) is counted without a banner, a chime or a vibration", async () => {
    const stream = fakeStream();
    await shell(922, stream);
    tap();
    await stream.send(frame({ created_at: Date.now() - 60_000 }));
    expect(banners()).toHaveLength(0);
    expect(bell()).toBe(1);
    expect(tones()).toBe(0);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("a burst is one alert, a later banner another; every banner is still shown", async () => {
    const stream = fakeStream();
    await shell(923, stream);
    tap();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await stream.send(frame());
    await stream.send(frame());
    expect(banners()).toHaveLength(2);
    expect(tones()).toBe(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(2_100);
    });
    await stream.send(frame());
    expect(tones()).toBe(4);
    expect(vibrate).toHaveBeenCalledTimes(2);
  });

  it("Sound and vibration off: the banner stays, the chime and the vibration do not come; back on, the next one does", async () => {
    const stream = fakeStream();
    await shell(924, stream);
    tap();
    saveNotifySwitches({ banners: true, sound: false });
    await stream.send(frame());
    expect(banners()).toHaveLength(1);
    expect(tones()).toBe(0);
    expect(vibrate).not.toHaveBeenCalled();
    saveNotifySwitches({ banners: true, sound: true });
    await stream.send(frame());
    expect(banners()).toHaveLength(2);
    expect(tones()).toBe(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it("Banners in the app off: the frame is counted, with no banner, no chime and no vibration; the stream stays open", async () => {
    const stream = fakeStream();
    await shell(925, stream);
    tap();
    saveNotifySwitches({ banners: false, sound: true });
    await stream.send(frame());
    await stream.send(frame());
    expect(banners()).toHaveLength(0);
    expect(bell()).toBe(2);
    expect(tones()).toBe(0);
    expect(vibrate).not.toHaveBeenCalled();
    expect(stream.isOpen()).toBe(true);
    // switched on again: what comes next shows (the two before never do)
    saveNotifySwitches({ banners: true, sound: true });
    await stream.send(frame());
    expect(banners()).toHaveLength(1);
    expect(bell()).toBe(3);
    expect(tones()).toBe(2);
  });

  it("turning Banners off while some are on show takes them down", async () => {
    const stream = fakeStream();
    await shell(926, stream);
    await stream.send(frame());
    await stream.send(frame());
    expect(banners()).toHaveLength(2);
    act(() => saveNotifySwitches({ banners: false, sound: true }));
    expect(banners()).toHaveLength(0);
    expect(bell()).toBe(2);
  });

  describe("a station's frame (contracts §90.2, §175.6)", () => {
    beforeEach(() => {
      setStationDevice(true);
      writeStationInfo({
        node_id: "",
        site_id: "site-1",
        site_name: "Plant One",
        mode: "tiles",
        idle_min: 10,
      });
    });

    it("mounts the host for the signed-in person: a banner, a chime and a vibration, and a tap opens the record", async () => {
      const stream = fakeStream();
      await shell(930, stream);
      expect(screen.getByTestId("station-signed-in")).toBeTruthy();
      expect(stream.isOpen()).toBe(true);
      expect(screen.getByRole("region", { name: "New notifications" })).toBeTruthy();
      tap();
      const f = frame({ text: "WO-7 assigned to you: Gearbox" });
      await stream.send(f);
      const [banner] = banners();
      if (!banner) throw new Error("no banner");
      expect(within(banner).getByText("WO-7 assigned to you: Gearbox")).toBeTruthy();
      expect(tones()).toBe(2);
      expect(vibrate).toHaveBeenCalledTimes(1);
      // the frame has no bell to count on; the banner is the notice, and the id is still streamed
      expect(notifyStore.getSnapshot().streamed).toEqual([f.id]);
      fireEvent.click(within(banner).getByRole("link"));
      expect(await screen.findByRole("heading", { name: "Work order page" })).toBeTruthy();
      expect(banners()).toHaveLength(0);
    });

    it("applies the tablet's own switches: Banners off, nothing shows", async () => {
      const stream = fakeStream();
      await shell(931, stream);
      saveNotifySwitches({ banners: false, sound: true });
      await stream.send(frame());
      expect(banners()).toHaveLength(0);
      expect(vibrate).not.toHaveBeenCalled();
    });

    it("Sign out takes everything down: the stream is closed, no banner, no count, nothing of that person is left", async () => {
      const stream = fakeStream();
      await shell(932, stream);
      await stream.send(frame());
      await stream.send(frame());
      expect(banners()).toHaveLength(2);
      fireEvent.click(screen.getByTestId("station-sign-out"));
      await waitFor(() => expect(stream.closes()).toBe(1));
      await waitFor(() => expect(screen.queryByTestId("station-signed-in")).toBeNull());
      expect(banners()).toHaveLength(0);
      expect(screen.queryByRole("region", { name: "New notifications" })).toBeNull();
      expect(notifyStore.getSnapshot()).toEqual({ banners: [], streamed: [] });
    });
  });
});

describe("the bell counts a streamed id once with the replica (contracts §175.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    notifyStore.reset();
  });
  afterEach(() => {
    vi.useRealTimers();
    clearSessionToken();
    notifyStore.reset();
  });

  it("is the replica's unread plus the streamed ids it does not hold, one count when the row arrives", async () => {
    const stream = fakeStream();
    const { rig } = await shell(912, stream);
    const id = rig.stand.system.newId();
    const other = rig.stand.system.newId();
    await pulled(rig, other);
    await waitFor(() => expect(bell()).toBe(1));
    await stream.send(frame({ id }));
    expect(bell()).toBe(2);
    await stream.send(frame({ id }));
    expect(bell()).toBe(2);
    // the sync brings the row: still two, not three
    await pulled(rig, id);
    await waitFor(() => expect(notifyStore.getSnapshot().streamed).toEqual([]));
    expect(bell()).toBe(2);
  });

  it("drops a streamed id after two minutes when the row never comes", async () => {
    const stream = fakeStream();
    await shell(913, stream);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await stream.send(frame());
    expect(bell()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(STREAM_COUNT_MS - 1);
    });
    expect(bell()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(bell()).toBe(0);
  });

  it("the rule alone: unread rows, plus ids the replica holds in no state", () => {
    const unread = { fields: { read_at: null } } as never;
    const read = { fields: { read_at: 1 } } as never;
    const held = new Set(["a"]);
    expect(unreadCount([unread, read], ["a", "b", "c"], (id) => held.has(id))).toBe(3);
    expect(unreadCount([], [], () => false)).toBe(0);
  });
});
