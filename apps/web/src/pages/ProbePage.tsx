import { Trans, useLingui } from "@lingui/react/macro";
import { getPinned, hasNativeTrust } from "@lkup/mobile";
import { Board, Button, Cell, Lamp, type LampState, PageHeader } from "@lkup/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { fetchHealth } from "../lib/health.ts";
import {
  blobViewUrl,
  buildProbePdf,
  formatBytes,
  formatRate,
  formatReport,
  OCTET_STREAM,
  PDF_MIME,
  PROBE_BLOB_BYTES,
  type ProbeRow,
  probeEventSource,
  probeWebSocket,
  type RowState,
  randomBytes,
  uploadBlob,
} from "../lib/probe.ts";
import { apiUrl, getServerBase, wsUrl } from "../lib/server.ts";
import { getSessionToken } from "../lib/session.ts";

type RowId = "health" | "upload" | "pdf" | "ws" | "sse";

const ORDER: readonly RowId[] = ["health", "upload", "pdf", "ws", "sse"];

const LIVE_TIMEOUT_MS = 5000;

function lampFor(state: RowState): { state: LampState; lit: boolean; blink?: boolean } {
  switch (state) {
    case "pass":
      return { state: "run", lit: true };
    case "warn":
      return { state: "warn", lit: true };
    case "fail":
      return { state: "stop", lit: true };
    case "running":
      return { state: "warn", lit: true, blink: true };
    default:
      return { state: "run", lit: false };
  }
}

/**
 * `/probe` (plan 5.3; contracts §4, scenario 10): the four kinds of traffic against the configured
 * server — `GET /api/health`, a 9 MB chunked upload, a PDF opened from `GET /blobs/<sha>`, and the
 * live channel (`/sync/ws`, then `/sync/sse` when the socket fails). Rows b-d need a session.
 * "Copy report" puts a text summary on the clipboard for the owner to send back.
 */
export function ProbePage() {
  const { t } = useLingui();
  const titles: Record<RowId, string> = {
    health: t`API fetch (GET /api/health)`,
    upload: t`Chunked upload (9 MB to /blobs)`,
    pdf: t`PDF view (GET /blobs/<sha>)`,
    ws: t`WebSocket (/sync/ws)`,
    sse: t`SSE fallback (/sync/sse)`,
  };
  const stateLabels: Record<RowState, string> = {
    pending: t`PENDING`,
    running: t`RUNNING`,
    pass: t`PASS`,
    warn: t`WARN`,
    fail: t`FAIL`,
    skip: t`SKIPPED`,
  };
  const [rows, setRows] = useState<Record<RowId, RowResult>>(initialRows);
  const [running, setRunning] = useState(false);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [pdfAnswer, setPdfAnswer] = useState<"yes" | "no" | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [healthVersion, setHealthVersion] = useState<string | null>(null);
  const [copied, setCopied] = useState<"done" | "failed" | null>(null);
  const runId = useRef(0);

  useEffect(() => {
    void getPinned().then(setPinned);
  }, []);

  const update = useCallback((id: RowId, state: RowState, message: string) => {
    setRows((current) => ({ ...current, [id]: { ...current[id], state, message } }));
  }, []);

  const run = useCallback(async () => {
    runId.current += 1;
    const myRun = runId.current;
    const live = (): boolean => runId.current === myRun;
    setRunning(true);
    setRows(initialRows());
    setPdfUrl(null);
    setFrameLoaded(false);
    setPdfAnswer(null);
    setCopied(null);

    // (a) fetch
    update("health", "running", "");
    const startedHealth = performance.now();
    try {
      const health = await fetchHealth();
      if (!live()) return;
      setHealthVersion(health.version);
      update(
        "health",
        "pass",
        `v${health.version} ${health.mode} ${health.instance_id} ${Math.round(performance.now() - startedHealth)} ms`,
      );
    } catch (error) {
      if (!live()) return;
      update("health", "fail", describe(error));
      setRunning(false);
      return;
    }

    const token = getSessionToken();
    if (!token) {
      const why = t`Sign in first: this check needs a session.`;
      update("upload", "skip", why);
      update("pdf", "skip", why);
      update("ws", "skip", why);
      setRunning(false);
      return;
    }

    // (b) chunked upload
    update("upload", "running", t`Generating 9 MB…`);
    try {
      const bytes = randomBytes(PROBE_BLOB_BYTES);
      const result = await uploadBlob(bytes, OCTET_STREAM, {
        onProgress: (sent, total) => {
          if (live()) update("upload", "running", `${formatBytes(sent)} / ${formatBytes(total)}`);
        },
      });
      if (!live()) return;
      update(
        "upload",
        "pass",
        `${result.chunks} chunks, ${formatBytes(result.size)} in ${(result.ms / 1000).toFixed(1)} s (${formatRate(result.bytesPerSecond)}), sha ${result.sha.slice(0, 12)}…`,
      );
    } catch (error) {
      if (!live()) return;
      update("upload", "fail", describe(error));
    }

    // (c) PDF
    update("pdf", "running", t`Uploading the probe PDF…`);
    try {
      const pdf = buildProbePdf("LineKeeper Up probe", [
        `Server: ${getServerBase() || "(same origin)"}`,
        `Generated: ${new Date().toISOString()}`,
        "If you can read this, the PDF came through GET /blobs/<sha>.",
      ]);
      const result = await uploadBlob(pdf, PDF_MIME);
      if (!live()) return;
      setPdfUrl(blobViewUrl(result.sha, token));
      update("pdf", "running", t`Loaded below. Did the PDF show?`);
    } catch (error) {
      if (!live()) return;
      update("pdf", "fail", describe(error));
    }

    // (d) live channel
    update("ws", "running", "");
    let socketOk = false;
    try {
      const result = await probeWebSocket(
        wsUrl(`/sync/ws?token=${encodeURIComponent(token)}`),
        LIVE_TIMEOUT_MS,
      );
      if (!live()) return;
      if (result.frameMs !== null) {
        socketOk = true;
        update(
          "ws",
          "pass",
          `open ${Math.round(result.openMs)} ms, first frame ${Math.round(result.frameMs)} ms: ${JSON.stringify(result.frame)}`,
        );
      } else {
        socketOk = true;
        update(
          "ws",
          "warn",
          `open ${Math.round(result.openMs)} ms (TLS accepted), no frame within ${LIVE_TIMEOUT_MS / 1000} s`,
        );
      }
    } catch (error) {
      if (!live()) return;
      update("ws", "fail", describe(error));
    }

    if (!socketOk) {
      update("sse", "running", "");
      try {
        const result = await probeEventSource(
          apiUrl(`/sync/sse?token=${encodeURIComponent(token)}`),
          LIVE_TIMEOUT_MS,
        );
        if (!live()) return;
        update(
          "sse",
          result.frameMs !== null ? "pass" : "warn",
          result.frameMs !== null
            ? `open ${Math.round(result.openMs)} ms, first frame ${Math.round(result.frameMs)} ms: ${JSON.stringify(result.frame)}`
            : `open ${Math.round(result.openMs)} ms, no frame within ${LIVE_TIMEOUT_MS / 1000} s`,
        );
      } catch (error) {
        if (!live()) return;
        update("sse", "fail", describe(error));
      }
    } else {
      update("sse", "skip", t`Not needed: the WebSocket works.`);
    }
    setRunning(false);
  }, [t, update]);

  const answerPdf = useCallback(
    (answer: "yes" | "no") => {
      setPdfAnswer(answer);
      update(
        "pdf",
        answer === "yes" ? "pass" : "fail",
        `${frameLoaded ? "iframe onload fired" : "iframe onload did not fire"}; person says ${answer === "yes" ? "the PDF showed" : "the PDF did not show"}`,
      );
    },
    [frameLoaded, update],
  );

  const rowList: ProbeRow[] = ORDER.map((id) => ({ id, title: titles[id], ...rows[id] }));
  const report = formatReport(
    {
      when: new Date().toISOString(),
      shell: hasNativeTrust() ? "native" : "web",
      agent: globalThis.navigator?.userAgent ?? "",
      server: getServerBase() || (globalThis.location?.origin ?? ""),
      pinned: pinned ?? "(none)",
      session: getSessionToken() ? "yes" : "no",
      server_version: healthVersion ?? "?",
    },
    rowList,
  );

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopied("done");
    } catch {
      setCopied("failed");
    }
  }, [report]);

  const hasSession = getSessionToken() !== null;

  return (
    <>
      <PageHeader
        title={t`Connection check`}
        description={t`Runs the four kinds of traffic against the server.`}
        actions={
          <Button type="button" variant="primary" onClick={() => void run()} disabled={running}>
            {running ? <Trans>Running…</Trans> : <Trans>Run the check</Trans>}
          </Button>
        }
      />

      <p className="ui-muted probe__context">
        <Trans>
          Server: <code className="ui-mono">{getServerBase() || globalThis.location?.origin}</code>
        </Trans>
        {!hasSession ? (
          <>
            {" · "}
            <Link to="/sign-in">
              <Trans>Sign in first for the upload, PDF and live-channel rows.</Trans>
            </Link>
          </>
        ) : null}
      </p>

      <Board columns={1} className="probe__board">
        {rowList.map((row) => {
          const id = row.id as RowId;
          const lamp = lampFor(row.state);
          return (
            <Cell key={id} label={row.title} data-testid={`probe-${id}`} data-state={row.state}>
              <div className="probe__row">
                <Lamp state={lamp.state} lit={lamp.lit} blink={lamp.blink} />
                <span className="probe__state">{stateLabels[row.state]}</span>
                <span className="probe__message ui-mono">{row.message}</span>
              </div>
              {id === "pdf" && pdfUrl ? (
                <div className="probe__pdf">
                  <iframe
                    className="probe__frame"
                    title={t`Probe PDF`}
                    src={pdfUrl}
                    onLoad={() => setFrameLoaded(true)}
                  />
                  <div className="probe__actions">
                    <Button type="button" size="sm" onClick={() => window.open(pdfUrl, "_blank")}>
                      <Trans>Open in a new window</Trans>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={pdfAnswer === "yes" ? "primary" : "secondary"}
                      onClick={() => answerPdf("yes")}
                    >
                      <Trans>Yes, it showed</Trans>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={pdfAnswer === "no" ? "danger" : "secondary"}
                      onClick={() => answerPdf("no")}
                    >
                      <Trans>No, it did not</Trans>
                    </Button>
                  </div>
                </div>
              ) : null}
            </Cell>
          );
        })}
      </Board>

      <section className="probe__report">
        <div className="probe__actions">
          <Button type="button" onClick={() => void copy()}>
            <Trans>Copy report</Trans>
          </Button>
          {copied === "done" ? (
            <span className="ui-muted">
              <Trans>Copied. Send it back with the phone model.</Trans>
            </span>
          ) : copied === "failed" ? (
            <span className="ui-muted">
              <Trans>Clipboard blocked; select the text below.</Trans>
            </span>
          ) : null}
        </div>
        <textarea
          className="ui-control ui-textarea probe__text ui-mono"
          readOnly
          value={report}
          rows={ORDER.length + 9}
          aria-label={t`Report`}
        />
      </section>
    </>
  );
}

interface RowResult {
  state: RowState;
  message: string;
}

function initialRows(): Record<RowId, RowResult> {
  const rows = {} as Record<RowId, RowResult>;
  for (const id of ORDER) rows[id] = { state: "pending", message: "" };
  return rows;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
