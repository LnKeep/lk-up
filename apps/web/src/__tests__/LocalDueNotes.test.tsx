// The glue of the phone's reminders for planned due times (contracts §176.1 (e)–(g)): when the
// plan is made and handed to the phone, in which language and sound, on which clock, and when
// everything of ours is taken back. The plugin and the sync context are stand-ins; the plan itself
// is `lib/due-notices.test.ts`, the phone's diff `apps/mobile/src/local-notifications.test.ts`.

import { I18nProvider } from "@lingui/react";
import type { EditableState } from "@lkup/sync";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { NOTIFY_SOUND_KEY } from "../lib/notify-alert.ts";
import { BACKGROUND_PLAN_MS, LocalDueNotes } from "../shell/LocalDueNotes.tsx";

const phone = vi.hoisted(() => ({
  native: true,
  sync: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("@lkup/mobile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lkup/mobile")>();
  return {
    ...actual,
    canNotifyLocally: () => phone.native,
    syncScheduledNotifications: phone.sync,
    cancelScheduledNotifications: phone.cancel,
  };
});

type RoundListener = (ok: boolean) => void | Promise<void>;

const ctx = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
  rounds: new Set<unknown>(),
}));

vi.mock("../sync/context.tsx", () => ({ useSync: () => ctx.value }));

const NOW = Date.parse("2026-10-22T12:00:00Z");
const ME = "P-ME";
const ANN = "P-ANN";

function rec(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

// The only order is due on 23 October in a UTC site: a date, so 08:00 UTC that day.
const rows: Record<string, EditableState[]> = {
  site: [rec("site", "S1", { timezone: "UTC" })],
  asset: [rec("asset", "A1", { name: "Press 4" })],
  team: [],
  pm_schedule: [],
  work_order: [
    rec("work_order", "W1", {
      site_id: "S1",
      number: "WO-7",
      title: "Replace belt",
      status: "open",
      assignee_id: ME,
      asset_id: "A1",
      due_at: Date.parse("2026-10-23T23:59:59.999Z"),
    }),
    rec("work_order", "W2", {
      site_id: "S1",
      number: "WO-8",
      title: "Check guard",
      status: "open",
      assignee_id: ANN,
      due_at: Date.parse("2026-10-24T23:59:59.999Z"),
    }),
  ],
};

const node = { view: () => ({ scan: (entity: string) => rows[entity] ?? [] }) };

function setCtx(over: Record<string, unknown> = {}) {
  ctx.value = {
    node,
    personId: ME,
    signedIn: true,
    station: null,
    clockOffsetMs: 0,
    state: { lastSyncAt: 1 },
    onBackgroundRound: (listener: RoundListener) => {
      ctx.rounds.add(listener);
      return () => {
        ctx.rounds.delete(listener);
      };
    },
    ...over,
  };
}

function mount() {
  return render(
    <I18nProvider i18n={i18n}>
      <LocalDueNotes />
    </I18nProvider>,
  );
}

/** The notes handed to the phone by call `n`. */
function notesOf(n: number): Array<Record<string, unknown>> {
  return (phone.sync.mock.calls[n]?.[0] ?? []) as Array<Record<string, unknown>>;
}

describe("LocalDueNotes (contracts §176)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await activateLocale("en");
    phone.native = true;
    phone.sync.mockReset();
    phone.sync.mockResolvedValue({ scheduled: 0, cancelled: 0 });
    phone.cancel.mockReset();
    phone.cancel.mockResolvedValue(0);
    ctx.rounds.clear();
    setCtx();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("plans on opening: the person's reminders, in their words, with the sound switch", async () => {
    mount();
    expect(phone.sync).toHaveBeenCalledTimes(1);
    expect(notesOf(0)).toEqual([
      {
        key: "wo:W1:day",
        at: Date.parse("2026-10-23T08:00:00Z"),
        title: "WO-7 is due today",
        body: "Replace belt — Press 4",
        href: "/work-orders/W1",
        what: "wo",
        when: "day",
      },
    ]);
    expect(phone.sync.mock.calls[0]?.[1]).toEqual({ sound: true });
  });

  it("words the headline in Spanish for a Spanish reader", async () => {
    await activateLocale("es");
    mount();
    expect(notesOf(0)[0]?.title).toBe("WO-7 vence hoy");
  });

  it("Sound and vibration off: the note is asked without a sound", () => {
    localStorage.setItem(NOTIFY_SOUND_KEY, "off");
    mount();
    expect(phone.sync.mock.calls[0]?.[1]).toEqual({ sound: false });
  });

  it("rings on the device's clock: server time less the offset", () => {
    setCtx({ clockOffsetMs: 90_000 });
    mount();
    expect(notesOf(0)[0]?.at).toBe(Date.parse("2026-10-23T08:00:00Z") - 90_000);
  });

  it("plans again after each round that went through, not for a render that changed nothing", () => {
    const view = mount();
    expect(phone.sync).toHaveBeenCalledTimes(1);
    view.rerender(
      <I18nProvider i18n={i18n}>
        <LocalDueNotes />
      </I18nProvider>,
    );
    expect(phone.sync).toHaveBeenCalledTimes(1);
    setCtx({ state: { lastSyncAt: 2 } });
    view.rerender(
      <I18nProvider i18n={i18n}>
        <LocalDueNotes />
      </I18nProvider>,
    );
    expect(phone.sync).toHaveBeenCalledTimes(2);
  });

  it("a background round plans before the OS task may end; a failed round does not", async () => {
    mount();
    phone.sync.mockClear();
    const [listener] = [...ctx.rounds] as RoundListener[];
    expect(listener).toBeTypeOf("function");
    await listener?.(false);
    expect(phone.sync).not.toHaveBeenCalled();

    let finish: () => void = () => undefined;
    phone.sync.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    let settled = false;
    const done = Promise.resolve(listener?.(true)).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(phone.sync).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    finish();
    await done;
    expect(settled).toBe(true);
  });

  it("a plan that hangs does not hold the OS task longer than the limit", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    mount();
    const [listener] = [...ctx.rounds] as RoundListener[];
    phone.sync.mockReturnValue(new Promise(() => undefined));
    let settled = false;
    const done = Promise.resolve(listener?.(true)).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(BACKGROUND_PLAN_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
  });

  it("another person: planned for them, and nothing of the first is asked to be cancelled", () => {
    const view = mount();
    expect(notesOf(0).map((n) => n.key)).toEqual(["wo:W1:day"]);
    setCtx({ personId: ANN });
    view.rerender(
      <I18nProvider i18n={i18n}>
        <LocalDueNotes />
      </I18nProvider>,
    );
    expect(phone.sync).toHaveBeenCalledTimes(2);
    expect(notesOf(1).map((n) => n.key)).toEqual(["wo:W2:day"]);
    expect(phone.cancel).not.toHaveBeenCalled();
  });

  it("sign-out takes back everything of ours, and so does the screen going away", () => {
    const view = mount();
    setCtx({ signedIn: false });
    view.rerender(
      <I18nProvider i18n={i18n}>
        <LocalDueNotes />
      </I18nProvider>,
    );
    expect(phone.cancel).toHaveBeenCalledTimes(1);
    expect(phone.sync).toHaveBeenCalledTimes(1);

    setCtx();
    view.rerender(
      <I18nProvider i18n={i18n}>
        <LocalDueNotes />
      </I18nProvider>,
    );
    expect(phone.sync).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(phone.cancel).toHaveBeenCalledTimes(2);
  });

  it("does nothing on the web, on a station, or without a person", () => {
    phone.native = false;
    mount().unmount();
    phone.native = true;
    setCtx({ station: { site_id: "S1" } });
    mount().unmount();
    setCtx({ signedIn: false });
    mount().unmount();
    setCtx({ personId: null });
    mount().unmount();
    setCtx({ node: null });
    mount().unmount();
    expect(phone.sync).not.toHaveBeenCalled();
    expect(phone.cancel).not.toHaveBeenCalled();
    expect(ctx.rounds.size).toBe(0);
  });
});
