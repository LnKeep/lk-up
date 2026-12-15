import { describe, expect, it } from "vitest";
import { canShareFileNatively, safeShareName, shareFileNatively } from "./share";

describe("shareFileNatively (the share sheet for WebViews without Web Share)", () => {
  const fake = () => {
    const writes: unknown[] = [];
    const shares: unknown[] = [];
    return {
      writes,
      shares,
      filesystem: {
        writeFile: async (o: unknown) => {
          writes.push(o);
          return { uri: "file:///cache/share/x" };
        },
      },
      share: {
        share: async (o: unknown) => {
          shares.push(o);
          return {};
        },
      },
      toBase64: async (b: Blob) => btoa(await b.text()),
    };
  };

  it("writes the file to the cache and shares its uri", async () => {
    const f = fake();
    const out = await shareFileNatively(
      new Blob(["a,b\n1,2"], { type: "text/csv" }),
      "lkup-parts.csv",
      {
        native: true,
        ...f,
      },
    );
    expect(out).toBe("shared");
    expect(f.writes[0]).toMatchObject({
      path: "share/lkup-parts.csv",
      directory: "CACHE",
      recursive: true,
      data: btoa("a,b\n1,2"),
    });
    expect(f.shares[0]).toEqual({ title: "lkup-parts.csv", files: ["file:///cache/share/x"] });
  });

  it("a dismissed sheet is cancelled, other failures throw", async () => {
    const f = fake();
    const cancelled = {
      ...f,
      share: {
        share: async () => {
          throw new Error("Share canceled");
        },
      },
    };
    expect(await shareFileNatively(new Blob(["x"]), "k.pdf", { native: true, ...cancelled })).toBe(
      "cancelled",
    );
    const broken = {
      ...f,
      share: {
        share: async () => {
          throw new Error("no activity");
        },
      },
    };
    await expect(
      shareFileNatively(new Blob(["x"]), "k.pdf", { native: true, ...broken }),
    ).rejects.toThrow("no activity");
  });

  it("names stay inside the cache folder", () => {
    expect(safeShareName("../../etc/passwd")).toBe("passwd");
    expect(safeShareName("WO-12 (Filler 3).pdf")).toBe("WO-12 (Filler 3).pdf");
    expect(safeShareName("")).toBe("file");
    expect(canShareFileNatively({ native: false })).toBe(false);
    expect(canShareFileNatively({ native: true })).toBe(true);
  });
});
