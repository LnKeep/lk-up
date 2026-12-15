import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/**
 * Helpers for `/probe`, the four-traffic check the owner runs on the two phones (plan 5.3,
 * contracts §4): fetch, chunked upload, PDF view, WebSocket with SSE fallback. Pure functions on
 * top of `fetch`/WebCrypto so they are unit-tested in jsdom; the page only wires them to state.
 */

/** `PUT /blobs/:sha/chunks/:index` raw body ≤ 4 MiB (contracts §2.2). */
export const CHUNK_SIZE = 4 * 1024 * 1024;
/** The generated upload: 9 MB (three chunks: 4 + 4 + 1 MiB). */
export const PROBE_BLOB_BYTES = 9 * 1024 * 1024;
export const OCTET_STREAM = "application/octet-stream";
export const PDF_MIME = "application/pdf";

/** Pseudo-random bytes; `getRandomValues` accepts at most 64 KiB per call. */
export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  const step = 65_536;
  for (let offset = 0; offset < length; offset += step) {
    crypto.getRandomValues(out.subarray(offset, Math.min(length, offset + step)));
  }
  return out;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface Chunk {
  index: number;
  bytes: Uint8Array;
}

/** Splits `data` into `size`-byte chunks, the last one shorter. An empty input yields nothing. */
export function* chunksOf(data: Uint8Array, size = CHUNK_SIZE): Generator<Chunk> {
  if (size <= 0) throw new RangeError("chunk size must be positive");
  let index = 0;
  for (let offset = 0; offset < data.byteLength; offset += size) {
    yield { index, bytes: data.subarray(offset, Math.min(data.byteLength, offset + size)) };
    index += 1;
  }
}

export function chunkCount(length: number, size = CHUNK_SIZE): number {
  return Math.ceil(length / size);
}

/**
 * A minimal, valid one-page PDF 1.4 (Helvetica, US Letter): catalog, pages, page, content stream,
 * font, a correct xref table. About one kilobyte; every viewer opens it. Text is limited to
 * printable ASCII so the content stream needs no escaping beyond `(`, `)` and `\`.
 */
export function buildProbePdf(title: string, lines: readonly string[]): Uint8Array {
  const pdfText = (text: string): string =>
    text.replace(/[^\x20-\x7e]/g, "?").replace(/[\\()]/g, (c) => `\\${c}`);
  const content = [
    "BT",
    "/F1 24 Tf",
    "72 720 Td",
    `(${pdfText(title)}) Tj`,
    "/F1 12 Tf",
    "0 -32 Td",
    ...lines.flatMap((line, i) =>
      i === 0 ? [`(${pdfText(line)}) Tj`] : ["0 -16 Td", `(${pdfText(line)}) Tj`],
    ),
    "ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n%âãÏÓ\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${offset.toString().padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin1Bytes(body);
}

/** The PDF body is built as a Latin-1 string: one character = one byte. */
function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function byteLength(text: string): number {
  return text.length;
}

export interface UploadResult {
  sha: string;
  size: number;
  chunks: number;
  ms: number;
  bytesPerSecond: number;
}

export interface UploadOptions {
  /** Injected in tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
  chunkSize?: number;
}

export class ProbeHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(step: string, status: number, body: string) {
    super(`${step}: HTTP ${status}${body ? ` ${body.slice(0, 200)}` : ""}`);
    this.name = "ProbeHttpError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Chunked upload per contracts §2.2: `PUT /blobs/<sha>/chunks/<i>` for each chunk, then
 * `POST /blobs/<sha>/complete { size, mime }`. Requires a session (bearer token).
 */
export async function uploadBlob(
  bytes: Uint8Array,
  mime: string,
  options: UploadOptions = {},
): Promise<UploadResult> {
  const doFetch = options.fetch ?? fetch;
  const chunkSize = options.chunkSize ?? CHUNK_SIZE;
  const started = performance.now();
  const sha = await sha256Hex(bytes);
  let sent = 0;
  let count = 0;
  for (const chunk of chunksOf(bytes, chunkSize)) {
    const res = await doFetch(apiUrl(`/blobs/${sha}/chunks/${chunk.index}`), {
      method: "PUT",
      headers: { ...authHeaders(), "Content-Type": OCTET_STREAM },
      body: chunk.bytes as BodyInit,
      signal: options.signal,
    });
    if (!res.ok) throw new ProbeHttpError(`chunk ${chunk.index}`, res.status, await safeText(res));
    sent += chunk.bytes.byteLength;
    count += 1;
    options.onProgress?.(sent, bytes.byteLength);
  }
  const done = await doFetch(apiUrl(`/blobs/${sha}/complete`), {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ size: bytes.byteLength, mime }),
    signal: options.signal,
  });
  if (!done.ok) throw new ProbeHttpError("complete", done.status, await safeText(done));
  const ms = performance.now() - started;
  return {
    sha,
    size: bytes.byteLength,
    chunks: count,
    ms,
    bytesPerSecond: ms > 0 ? (bytes.byteLength * 1000) / ms : 0,
  };
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).trim();
  } catch {
    return "";
  }
}

/**
 * URL of an uploaded blob for an `<iframe>` or `window.open`, which cannot send the bearer header:
 * the session token travels as `?token=` (the same allowance as `/sync/ws`; see README).
 */
export function blobViewUrl(sha: string, token: string): string {
  return apiUrl(`/blobs/${sha}?token=${encodeURIComponent(token)}`);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(Math.round(bytesPerSecond))}/s`;
}

export interface LiveProbeResult {
  /** Milliseconds until the channel was open. */
  openMs: number;
  /** Milliseconds until the first frame, or null when none arrived before the deadline. */
  frameMs: number | null;
  frame: unknown;
}

/**
 * Opens `WebSocket(url)`, sends the README `hello`, and resolves on the first JSON frame
 * (`seq` or `epoch`). Rejects when the socket errors or closes before opening, or when it never
 * opens within `timeoutMs`. A socket that opens but stays silent resolves with `frameMs: null`
 * after the deadline — TLS was accepted, which is what the probe measures.
 */
export function probeWebSocket(url: string, timeoutMs = 5000): Promise<LiveProbeResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let openMs: number | null = null;
    let settled = false;
    const socket = new WebSocket(url);
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
      try {
        socket.close();
      } catch {
        // already closed
      }
    };
    const timer = setTimeout(() => {
      finish(() => {
        if (openMs === null) reject(new Error(`WebSocket did not open within ${timeoutMs} ms`));
        else resolve({ openMs, frameMs: null, frame: null });
      });
    }, timeoutMs);
    socket.onopen = () => {
      openMs = performance.now() - started;
      try {
        socket.send(JSON.stringify({ type: "hello", since: 0, cursor: null }));
      } catch {
        // the frame, not the hello, is what we wait for
      }
    };
    socket.onmessage = (event) => {
      finish(() =>
        resolve({
          openMs: openMs ?? performance.now() - started,
          frameMs: performance.now() - started,
          frame: parseFrame(event.data),
        }),
      );
    };
    socket.onerror = () => {
      finish(() =>
        reject(new Error(openMs === null ? "WebSocket error before open" : "WebSocket error")),
      );
    };
    socket.onclose = (event) => {
      finish(() =>
        reject(
          new Error(
            `WebSocket closed${openMs === null ? " before open" : ""} (code ${event.code}${event.reason ? `, ${event.reason}` : ""})`,
          ),
        ),
      );
    };
  });
}

/**
 * The SSE fallback: `EventSource(url)` and the first `message`, `seq` or `epoch` event.
 * `EventSource` cannot set headers, so `url` must carry `?token=`.
 */
export function probeEventSource(url: string, timeoutMs = 5000): Promise<LiveProbeResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let openMs: number | null = null;
    let settled = false;
    const source = new EventSource(url);
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
      source.close();
    };
    const timer = setTimeout(() => {
      finish(() => {
        if (openMs === null) reject(new Error(`EventSource did not open within ${timeoutMs} ms`));
        else resolve({ openMs, frameMs: null, frame: null });
      });
    }, timeoutMs);
    source.onopen = () => {
      openMs = performance.now() - started;
    };
    const onFrame = (event: MessageEvent): void => {
      finish(() =>
        resolve({
          openMs: openMs ?? performance.now() - started,
          frameMs: performance.now() - started,
          frame: parseFrame(event.data),
        }),
      );
    };
    source.onmessage = onFrame;
    source.addEventListener("seq", onFrame as EventListener);
    source.addEventListener("epoch", onFrame as EventListener);
    source.onerror = () => {
      finish(() =>
        reject(new Error(openMs === null ? "EventSource error before open" : "EventSource error")),
      );
    };
  });
}

function parseFrame(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

export type RowState = "pending" | "running" | "pass" | "warn" | "fail" | "skip";

export interface ProbeRow {
  id: string;
  title: string;
  state: RowState;
  message: string;
}

/** The plain-text summary the owner pastes back (one line per row plus the context header). */
export function formatReport(header: Record<string, string>, rows: readonly ProbeRow[]): string {
  const lines = ["LineKeeper Up connection check"];
  for (const [key, value] of Object.entries(header)) lines.push(`${key}: ${value}`);
  lines.push("");
  for (const row of rows) {
    lines.push(
      `[${row.state.toUpperCase()}] ${row.title}${row.message ? ` — ${row.message}` : ""}`,
    );
  }
  return lines.join("\n");
}
