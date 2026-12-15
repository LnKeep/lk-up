import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminApi } from "./admin.ts";
import { canSaveFiles, saveBlob } from "./download.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

describe("saveBlob (contracts §31: the recovery keys file)", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearSessionToken();
  });

  it("in a browser: an <a download> over an object URL, revoked later", async () => {
    vi.useFakeTimers();
    const urls = { createObjectURL: vi.fn(() => "blob:1"), revokeObjectURL: vi.fn() };
    const clicked: HTMLAnchorElement[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });
    const blob = new Blob(["LKUPKEYS1\n{}"], { type: "application/octet-stream" });
    expect(await saveBlob(blob, "lkup-keys-X.lkupkeys", { native: false, urls })).toBe(
      "downloaded",
    );
    click.mockRestore();
    expect(urls.createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked[0]?.download).toBe("lkup-keys-X.lkupkeys");
    expect(clicked[0]?.getAttribute("href")).toBe("blob:1");
    expect(clicked[0]?.isConnected).toBe(false);
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:1");
    expect(canSaveFiles({ native: false })).toBe(true);
  });

  it("in the native app: the share sheet with the file, or unsupported / cancelled", async () => {
    const shared: ShareData[] = [];
    const nav = {
      canShare: (data?: ShareData) => (data?.files?.length ?? 0) > 0,
      share: async (data?: ShareData) => {
        if (data) shared.push(data);
      },
    };
    const blob = new Blob(["secret"], { type: "application/octet-stream" });
    expect(canSaveFiles({ native: true, navigator: nav })).toBe(true);
    expect(await saveBlob(blob, "k.lkupkeys", { native: true, navigator: nav })).toBe("shared");
    const file = shared[0]?.files?.[0];
    expect(file?.name).toBe("k.lkupkeys");
    expect(await file?.text()).toBe("secret");
    expect(shared[0]?.title).toBe("k.lkupkeys");

    // A WebView that cannot share files and no Capacitor share either: nothing to save with.
    const none = { can: () => false, share: async () => "shared" as const };
    expect(canSaveFiles({ native: true, navigator: {}, nativeShare: none })).toBe(false);
    expect(
      await saveBlob(blob, "k.lkupkeys", { native: true, navigator: {}, nativeShare: none }),
    ).toBe("unsupported");
    const refusing = { ...nav, canShare: () => false };
    expect(canSaveFiles({ native: true, navigator: refusing, nativeShare: none })).toBe(false);
    // The Android WebView: no Web Share API, so the Capacitor plugins open the sheet.
    const plugins = { can: () => true, share: vi.fn(async () => "shared" as const) };
    expect(canSaveFiles({ native: true, navigator: {}, nativeShare: plugins })).toBe(true);
    expect(
      await saveBlob(blob, "k.lkupkeys", { native: true, navigator: {}, nativeShare: plugins }),
    ).toBe("shared");
    expect(plugins.share).toHaveBeenCalledWith(blob, "k.lkupkeys");
    // The person closed the sheet.
    const abort = {
      ...nav,
      share: async () => {
        throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      },
    };
    expect(await saveBlob(blob, "k.lkupkeys", { native: true, navigator: abort })).toBe(
      "cancelled",
    );
  });
});

describe("AdminApi backups (contracts §31)", () => {
  it("PUTs the folder and POSTs the passphrase; the file name comes from Content-Disposition", async () => {
    setSessionToken("tok-9");
    const calls: Array<{ method: string; url: string; body: unknown; auth: string }> = [];
    const api = new AdminApi({
      fetch: async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
          method: init?.method ?? "GET",
          url: String(input),
          body: JSON.parse(String(init?.body)),
          auth: headers.Authorization ?? "",
        });
        if (String(input).endsWith("/api/admin/backup/keys")) {
          return new Response("LKUPKEYS1\n{}", {
            status: 200,
            headers: { "Content-Disposition": 'attachment; filename="lkup-keys-ABC.lkupkeys"' },
          });
        }
        return new Response(JSON.stringify({ target: "/mnt/nas" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(await api.setBackupTarget("/mnt/nas")).toEqual({ target: "/mnt/nas" });
    const file = await api.saveRecoveryKeys("a long enough passphrase", "FALLBACK");
    expect(file.filename).toBe("lkup-keys-ABC.lkupkeys");
    expect(await file.blob.text()).toBe("LKUPKEYS1\n{}");
    expect(calls.map((c) => [c.method, c.url.replace(/^https?:\/\/[^/]+/, ""), c.body])).toEqual([
      ["PUT", "/api/admin/backup/target", { path: "/mnt/nas" }],
      ["POST", "/api/admin/backup/keys", { passphrase: "a long enough passphrase" }],
    ]);
    for (const c of calls) expect(c.auth).toBe("Bearer tok-9");
    // A refusal is a SyncError with the server's code.
    const refused = new AdminApi({
      fetch: async () =>
        new Response(JSON.stringify({ error: "passphrase_too_short", min_length: 12 }), {
          status: 400,
        }),
    });
    await expect(refused.saveRecoveryKeys("short", "X")).rejects.toMatchObject({
      status: 400,
      code: "passphrase_too_short",
    });
  });
});
