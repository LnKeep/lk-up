import { afterEach, describe, expect, it } from "vitest";
import {
  blobViewUrl,
  buildProbePdf,
  CHUNK_SIZE,
  chunkCount,
  chunksOf,
  formatBytes,
  formatRate,
  formatReport,
  PROBE_BLOB_BYTES,
  ProbeHttpError,
  randomBytes,
  sha256Hex,
  uploadBlob,
} from "./probe.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

const latin1 = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => String.fromCharCode(b)).join("");

describe("chunking", () => {
  it("splits 9 MB into 4 + 4 + 1 MiB chunks with running indices", () => {
    const data = new Uint8Array(PROBE_BLOB_BYTES);
    const chunks = [...chunksOf(data)];
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(chunks.map((c) => c.bytes.byteLength)).toEqual([CHUNK_SIZE, CHUNK_SIZE, 1024 * 1024]);
    expect(chunkCount(PROBE_BLOB_BYTES)).toBe(3);
    expect(chunkCount(CHUNK_SIZE)).toBe(1);
    expect(chunkCount(0)).toBe(0);
  });

  it("yields nothing for empty input and refuses a zero chunk size", () => {
    expect([...chunksOf(new Uint8Array(0))]).toEqual([]);
    expect(() => [...chunksOf(new Uint8Array(1), 0)]).toThrow(RangeError);
  });

  it("chunks are views over the same buffer", () => {
    const data = randomBytes(2500);
    const chunks = [...chunksOf(data, 1000)];
    expect(chunks.map((c) => c.bytes.byteLength)).toEqual([1000, 1000, 500]);
    expect(chunks[2]?.bytes[499]).toBe(data[2499]);
  });
});

describe("hashing", () => {
  it("hashes with SHA-256 as lowercase hex", async () => {
    await expect(sha256Hex(new Uint8Array(0))).resolves.toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    await expect(sha256Hex(new TextEncoder().encode("abc"))).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("fills random bytes beyond the 64 KiB per-call limit", () => {
    const bytes = randomBytes(70_000);
    expect(bytes.byteLength).toBe(70_000);
    // 70 000 zero bytes from a CSPRNG is not going to happen.
    expect(bytes.some((b) => b !== 0)).toBe(true);
    expect(bytes.subarray(65_536).some((b) => b !== 0)).toBe(true);
  });
});

describe("buildProbePdf", () => {
  it("is a one-page PDF with a consistent xref table", () => {
    const pdf = buildProbePdf("LineKeeper Up probe", ["line one", "line (two) \\ end"]);
    const text = latin1(pdf);
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text.endsWith("%%EOF\n")).toBe(true);
    expect(text).toContain("/Type /Catalog");
    expect(text).toContain("/Count 1");
    expect(text).toContain("(LineKeeper Up probe) Tj");
    expect(text).toContain("(line \\(two\\) \\\\ end) Tj");
    expect(pdf.byteLength).toBeLessThan(2048);

    const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
    const entries = [...text.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(entries).toHaveLength(5);
    entries.forEach((offset, i) => {
      expect(text.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    });
    const length = Number(/\/Length (\d+) >>\nstream\n/.exec(text)?.[1]);
    const streamStart = text.indexOf("stream\n") + "stream\n".length;
    expect(text.slice(streamStart + length, streamStart + length + 10)).toBe("\nendstream");
  });

  it("replaces non-ASCII with a question mark instead of breaking the content stream", () => {
    const text = latin1(buildProbePdf("Título", ["ñ"]));
    expect(text).toContain("(T?tulo) Tj");
    expect(text).toContain("(?) Tj");
  });
});

describe("uploadBlob", () => {
  afterEach(() => {
    clearSessionToken();
  });

  interface Call {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
  }

  function fakeFetch(calls: Call[], failStep?: string): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: (init?.headers as Record<string, string>) ?? {},
        body: init?.body,
      });
      if (failStep && url.endsWith(failStep)) {
        return new Response(JSON.stringify({ error: "hash_mismatch" }), { status: 409 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
  }

  it("PUTs every chunk with the bearer token, then POSTs complete", async () => {
    setSessionToken("tok-1");
    const bytes = randomBytes(2500);
    const sha = await sha256Hex(bytes);
    const calls: Call[] = [];
    const progress: number[] = [];
    const result = await uploadBlob(bytes, "application/octet-stream", {
      fetch: fakeFetch(calls),
      chunkSize: 1000,
      onProgress: (sent) => progress.push(sent),
    });
    expect(result.sha).toBe(sha);
    expect(result.size).toBe(2500);
    expect(result.chunks).toBe(3);
    expect(result.bytesPerSecond).toBeGreaterThan(0);
    expect(progress).toEqual([1000, 2000, 2500]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `PUT /blobs/${sha}/chunks/0`,
      `PUT /blobs/${sha}/chunks/1`,
      `PUT /blobs/${sha}/chunks/2`,
      `POST /blobs/${sha}/complete`,
    ]);
    for (const call of calls) expect(call.headers.Authorization).toBe("Bearer tok-1");
    expect(calls[0]?.headers["Content-Type"]).toBe("application/octet-stream");
    expect((calls[2]?.body as Uint8Array | undefined)?.byteLength).toBe(500);
    expect(JSON.parse(String(calls[3]?.body))).toEqual({
      size: 2500,
      mime: "application/octet-stream",
    });
  });

  it("reports the failing step with the HTTP status", async () => {
    const bytes = randomBytes(10);
    const calls: Call[] = [];
    await expect(
      uploadBlob(bytes, "application/pdf", { fetch: fakeFetch(calls, "/complete") }),
    ).rejects.toMatchObject({ name: "ProbeHttpError", status: 409 });
    try {
      await uploadBlob(bytes, "application/pdf", { fetch: fakeFetch(calls, "/complete") });
    } catch (error) {
      expect(error).toBeInstanceOf(ProbeHttpError);
      expect((error as Error).message).toMatch(/^complete: HTTP 409 .*hash_mismatch/);
    }
  });
});

describe("formatting", () => {
  it("builds the blob view URL with the token in the query", () => {
    expect(blobViewUrl("abc", "t/k=n")).toBe("/blobs/abc?token=t%2Fk%3Dn");
  });

  it("formats sizes and rates", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(9 * 1024 * 1024)).toBe("9.0 MiB");
    expect(formatRate(1.5 * 1024 * 1024)).toBe("1.5 MiB/s");
  });

  it("writes one line per row after the header", () => {
    const report = formatReport({ shell: "web", server: "https://x:8420" }, [
      { id: "health", title: "API fetch", state: "pass", message: "v0.1.0 12 ms" },
      { id: "ws", title: "WebSocket", state: "fail", message: "" },
    ]);
    expect(report.split("\n")).toEqual([
      "LineKeeper Up connection check",
      "shell: web",
      "server: https://x:8420",
      "",
      "[PASS] API fetch — v0.1.0 12 ms",
      "[FAIL] WebSocket",
    ]);
  });
});
