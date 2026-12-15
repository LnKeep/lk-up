// Static serving of the web build (phase 0 contract): index.html + assets/*, SPA fallback, cache headers,
// and a built-in page when no build is available. Runtime-agnostic so it is unit-tested on Node.
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { Handler } from "hono";

export interface WebSource {
  readonly kind: "dir" | "embedded";
  /** Human-readable origin for the startup log. */
  readonly description: string;
  /** Returns the file at `relPath` (posix, no leading slash) or null when it does not exist. */
  open(relPath: string): Promise<Blob | null>;
}

/**
 * Prefixes owned by the API, sync and blob endpoints; never served as SPA routes. `/sync` itself
 * (no path after it) is the web app's sync screen, so that prefix reserves only `/sync/<path>`.
 */
export const RESERVED_PREFIXES = ["/api", "/sync", "/blobs"] as const;
const PAGE_PREFIXES: ReadonlySet<string> = new Set(["/sync"]);

export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
export const NO_CACHE = "no-cache";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

export const WEB_BUILD_NOT_FOUND_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LineKeeper Up — web build not found</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 48px 24px; color: #1a1a1a; background: #f4f4f2; }
  main { max-width: 36rem; margin: 0 auto; background: #fff; border: 1px solid #d9d9d4; padding: 24px 28px; }
  h1 { font-size: 1.25rem; margin: 0 0 12px; }
  code { background: #eeeeea; padding: 1px 4px; }
</style>
</head>
<body>
<main>
<h1>Web build not found</h1>
<p>The LineKeeper Up server is running, but no web build is available to serve.</p>
<p>Either start the server with <code>LKUP_WEB_DIR</code> pointing at a built <code>apps/web/dist</code>,
or build a release binary with the web build embedded (<code>bun run build</code>).</p>
<p>The API is up: <a href="/api/health">/api/health</a>.</p>
</main>
</body>
</html>
`;

export function isReservedPath(pathname: string): boolean {
  return RESERVED_PREFIXES.some(
    (p) =>
      (pathname === p && !PAGE_PREFIXES.has(p)) ||
      (pathname.startsWith(`${p}/`) && pathname.length > p.length + 1),
  );
}

/**
 * Turns a URL pathname into a safe relative file path ("" -> "index.html"). Returns null for anything
 * that could escape the web root (dot segments, backslashes, NUL, undecodable escapes).
 */
export function toRelativePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const segments = decoded.split("/").filter((s) => s.length > 0);
  if (segments.some((s) => s === "." || s === "..")) {
    return null;
  }
  return segments.length === 0 ? "index.html" : segments.join("/");
}

export function hasFileExtension(relPath: string): boolean {
  const last = relPath.split("/").pop() ?? "";
  return extname(last).length > 1;
}

export function cacheControlFor(relPath: string): string {
  return relPath.startsWith("assets/") ? IMMUTABLE_CACHE : NO_CACHE;
}

export function contentTypeFor(relPath: string): string {
  return CONTENT_TYPES[extname(relPath).toLowerCase()] ?? "application/octet-stream";
}

/** Serves files from a directory on disk (LKUP_WEB_DIR or a dev checkout of apps/web/dist). */
export function dirWebSource(dir: string): WebSource {
  const root = normalize(dir);
  return {
    kind: "dir",
    description: `directory ${root}`,
    async open(relPath) {
      const full = normalize(join(root, ...relPath.split("/")));
      if (full !== root && !full.startsWith(root.endsWith(sep) ? root : root + sep)) {
        return null;
      }
      try {
        const info = await stat(full);
        if (!info.isFile()) {
          return null;
        }
        const data = await readFile(full);
        return new Blob([new Uint8Array(data.buffer, data.byteOffset, data.byteLength)]);
      } catch {
        return null;
      }
    },
  };
}

function fileResponse(method: string, blob: Blob, relPath: string, status = 200): Response {
  const headers = new Headers({
    "Content-Type": contentTypeFor(relPath),
    "Cache-Control": cacheControlFor(relPath),
    "Content-Length": String(blob.size),
  });
  return new Response(method === "HEAD" ? null : blob, { status, headers });
}

function builtinPage(method: string): Response {
  const body = WEB_BUILD_NOT_FOUND_HTML;
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": NO_CACHE,
    "Content-Length": String(new TextEncoder().encode(body).byteLength),
  });
  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

function notFound(method: string): Response {
  return new Response(method === "HEAD" ? null : "Not found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": NO_CACHE },
  });
}

/**
 * Hono handler for GET/HEAD: exact file, else SPA fallback to index.html for extension-less paths
 * outside the reserved prefixes, else 404. With no web source every SPA route gets the built-in page.
 */
export function createStaticHandler(web: WebSource | null): Handler {
  return async (c) => {
    const method = c.req.method;
    const pathname = new URL(c.req.url).pathname;
    if (isReservedPath(pathname)) {
      return c.json({ error: "not_found" }, 404);
    }
    const relPath = toRelativePath(pathname);
    if (relPath === null) {
      return notFound(method);
    }
    // "/" maps to index.html and is an SPA route even though the file name has an extension.
    const spaRoute = relPath === "index.html" || !hasFileExtension(relPath);
    if (web === null) {
      return spaRoute ? builtinPage(method) : notFound(method);
    }
    const file = await web.open(relPath);
    if (file !== null) {
      return fileResponse(method, file, relPath);
    }
    if (!spaRoute) {
      return notFound(method);
    }
    const index = await web.open("index.html");
    return index === null ? builtinPage(method) : fileResponse(method, index, "index.html");
  };
}
