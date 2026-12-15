// Contracts §51: `GET /health` — a page a plant's IT can open without an account. Rendered here as
// a string (no SPA, no script, no external asset), so it works when the web bundle is broken or
// not built; the same numbers stay JSON at `/api/health`. English only, like the API. No personal
// data: identity of the server, the addresses its certificate carries, the counters.

import type { SanEntry } from "./certs.ts";

export interface HealthPageData {
  product: string;
  version: string;
  mode: string;
  instance_id: string;
  epoch: string;
  /** `sha256:<base64>` of the CA SubjectPublicKeyInfo. */
  fingerprint: string;
  /** The SAN set of the certificate served. */
  addresses: readonly SanEntry[];
  port: number | null;
  /** Expiry of the served certificate, unix ms, when known. */
  certificate_not_after: number | null;
  seq_high: number;
  journal_exported_seq: number;
  journal_exported_at: number | null;
  /** Unix ms of the server start, or null when unknown. */
  started_at: number | null;
  last_snapshot_at: number | null;
  min_client_version: string;
  /** The moment of rendering, unix ms. */
  now: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function iso(ms: number | null): string {
  return ms === null ? "—" : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** "3 d 4 h 5 min", "12 min", "40 s". */
export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} d ${h} h ${m} min`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${s} s`;
}

function addressUrl(entry: SanEntry, port: number | null): string {
  const host = entry.type === "ip" && entry.value.includes(":") ? `[${entry.value}]` : entry.value;
  return port === null ? `https://${host}/` : `https://${host}:${port}/`;
}

const STYLE = [
  "body{margin:0;padding:24px 16px;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1c1c1e;background:#f4f4f2}",
  "main{max-width:760px;margin:0 auto}",
  "h1{font-size:22px;margin:0 0 4px}",
  "h1 small{font-weight:normal;color:#666;font-size:14px;margin-left:8px}",
  "p.lead{margin:0 0 20px;color:#555}",
  "table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #ddd}",
  "th,td{text-align:left;vertical-align:top;padding:8px 12px;border-top:1px solid #e6e6e6}",
  "th{width:34%;font-weight:600;color:#333;background:#fafafa}",
  "code{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}",
  "ul{margin:0;padding-left:18px}",
  "footer{margin-top:16px;color:#777;font-size:13px}",
  "a{color:#0b57d0}",
].join("");

/** The whole page as a string. Every value is escaped; nothing here comes from a person. */
export function renderHealthPage(d: HealthPageData): string {
  const lag = Math.max(0, d.seq_high - d.journal_exported_seq);
  const uptime = d.started_at === null ? "—" : formatUptime((d.now - d.started_at) / 1000);
  const addresses =
    d.addresses.length === 0
      ? "<li>—</li>"
      : d.addresses
          .map((entry) => {
            const url = escapeHtml(addressUrl(entry, d.port));
            return `<li><code><a href="${url}">${url}</a></code> <span class="kind">(${entry.type === "ip" ? "IP address" : "name"})</span></li>`;
          })
          .join("");
  const rows: Array<[string, string]> = [
    ["Product", `${escapeHtml(d.product)} <code>${escapeHtml(d.version)}</code>`],
    ["Mode", escapeHtml(d.mode)],
    ["Instance", `<code>${escapeHtml(d.instance_id)}</code>`],
    ["Epoch", `<code>${escapeHtml(d.epoch)}</code>`],
    ["CA fingerprint", `<code>${escapeHtml(d.fingerprint)}</code>`],
    ["Certificate addresses", `<ul>${addresses}</ul>`],
    ["Certificate valid until", `<code>${iso(d.certificate_not_after)}</code>`],
    ["Operations accepted (seq_high)", `<code>${d.seq_high}</code>`],
    [
      "Journal export",
      `<code>${d.journal_exported_seq}</code> exported, <code>${lag}</code> waiting; last at <code>${iso(d.journal_exported_at)}</code>`,
    ],
    ["Uptime", `<code>${escapeHtml(uptime)}</code>`],
    ["Last snapshot", `<code>${iso(d.last_snapshot_at)}</code>`],
    ["Oldest client accepted", `<code>${escapeHtml(d.min_client_version)}</code>`],
  ];
  const table = rows
    .map(([label, value]) => `<tr><th scope="row">${label}</th><td>${value}</td></tr>`)
    .join("");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${escapeHtml(d.product)} — health</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${escapeHtml(d.product)} <small>server health</small></h1>`,
    '<p class="lead">This page needs no sign-in and shows no plant data. The same values are JSON at <code><a href="/api/health">/api/health</a></code>; browsers install the certificate from <code><a href="/trust">/trust</a></code>.</p>',
    `<table>${table}</table>`,
    `<footer>Rendered at <code>${iso(d.now)}</code> (UTC).</footer>`,
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
