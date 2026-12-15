// The Record button of a voice note (contracts §161): record → stop → hear it → Save or Discard.
// Nothing is attached before Save (a link and its queued bytes are one `attach`, like a photo's, so a
// note recorded offline waits on the device and is uploaded on sync). Nothing asks for the
// microphone until the tap on Record, and the button is absent where the browser cannot record.
// The same code runs in the iPhone app's web view (its Info.plist carries the microphone string).
// With `onKeep` (contracts §165.6) Save hands the take to a form whose record does not exist yet.

import "./voice.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { CommentableEntity } from "@lkup/schema";
import { FILE_MB_BYTES } from "@lkup/schema";
import { Button } from "@lkup/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { BlobTooLargeError, useAttach, useMaxFileBytes } from "../lib/blobs.ts";
import {
  formatClock,
  micFailure,
  mustStop,
  pickVoiceType,
  recorderSupports,
  type StopReason,
  VOICE_BITS_PER_SECOND,
  VOICE_MAX_SECONDS,
  VOICE_TIMESLICE_MS,
  voiceSupported,
  voiceTypeOf,
} from "../lib/voice.ts";

type Phase = "idle" | "asking" | "recording" | "review" | "saving" | "blocked";

/** What was recorded and has not been attached yet. */
interface Take {
  blob: Blob;
  url: string;
  seconds: number;
  /** Why it ended before Stop, if it did. */
  ended: StopReason;
}

/** How often the clock is read; a take is cut at the second it reaches the cap, give or take this. */
const TICK_MS = 250;

/**
 * Where a saved take goes: onto a record (a work order, a request or an asset — attached at once),
 * or, with `onKeep` (contracts §165.6), into the form that is still being filled in — the record
 * does not exist yet, so Save hands the take over and attaches nothing.
 */
export type VoiceRecorderProps =
  | {
      /** A work order, a request or an asset. */
      entity: CommentableEntity;
      entityId: string;
      onKeep?: undefined;
    }
  | {
      entity?: undefined;
      entityId?: undefined;
      /** Save hands the take to the form instead of attaching it. */
      onKeep: (blob: Blob) => void;
    };

export function VoiceRecorder({ entity, entityId, onKeep }: VoiceRecorderProps) {
  const { t } = useLingui();
  const attach = useAttach();
  const maxBytes = useMaxFileBytes();
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [take, setTake] = useState<Take | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const bytes = useRef(0);
  const startedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const reason = useRef<StopReason>("stopped");
  /** The take is not wanted (Discard, leaving the page): nothing is made of what the recorder hands over. */
  const dropped = useRef(false);
  const alive = useRef(true);
  const maxBytesRef = useRef(maxBytes);
  maxBytesRef.current = maxBytes;

  const releaseMicrophone = useCallback(() => {
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null;
    for (const track of stream.current?.getTracks() ?? []) track.stop();
    stream.current = null;
  }, []);

  // Leaving the page: the recorder and the microphone stop, the take is dropped.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      dropped.current = true;
      const r = recorder.current;
      recorder.current = null;
      if (r && r.state !== "inactive") {
        try {
          r.stop();
        } catch {
          // already stopped
        }
      }
      releaseMicrophone();
    };
  }, [releaseMicrophone]);

  // The object URL of a take lives as long as the take.
  const url = take?.url ?? null;
  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  const finish = useCallback((why: StopReason) => {
    const r = recorder.current;
    if (!r || r.state === "inactive") return;
    reason.current = why;
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null;
    try {
      r.stop();
    } catch {
      // the recorder is already on its way out: its stop event follows
    }
  }, []);

  const onStopped = useCallback(() => {
    const r = recorder.current;
    recorder.current = null;
    const parts = chunks.current;
    chunks.current = [];
    releaseMicrophone();
    if (dropped.current || !alive.current) return;
    const type = voiceTypeOf(r?.mimeType || parts[0]?.type || "");
    if (parts.length === 0 || bytes.current === 0) {
      setProblem(t`Nothing was recorded.`);
      setPhase("idle");
      return;
    }
    if (type === null) {
      setProblem(t`This browser records a format the app cannot keep.`);
      setPhase("idle");
      return;
    }
    const length = Math.min(
      VOICE_MAX_SECONDS,
      Math.max(1, Math.round((Date.now() - startedAt.current) / 1000)),
    );
    const blob = new Blob(parts, { type });
    setTake({ blob, url: URL.createObjectURL(blob), seconds: length, ended: reason.current });
    setSeconds(length);
    setPhase("review");
  }, [releaseMicrophone, t]);

  async function start(): Promise<void> {
    if (phase !== "idle" && phase !== "blocked") return;
    setProblem(null);
    setSaved(false);
    setPhase("asking");
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      if (!alive.current) return;
      const why = micFailure(error);
      if (why === "blocked") {
        setPhase("blocked");
        return;
      }
      setProblem(
        why === "none" ? t`No microphone was found.` : t`The microphone could not be opened.`,
      );
      setPhase("idle");
      return;
    }
    if (!alive.current) {
      for (const track of media.getTracks()) track.stop();
      return;
    }
    stream.current = media;
    const type = pickVoiceType(recorderSupports());
    let made: MediaRecorder;
    try {
      made = new MediaRecorder(media, {
        ...(type === "" ? {} : { mimeType: type }),
        audioBitsPerSecond: VOICE_BITS_PER_SECOND,
      });
    } catch {
      try {
        made = new MediaRecorder(media);
      } catch {
        releaseMicrophone();
        setProblem(t`The recorder could not be started.`);
        setPhase("idle");
        return;
      }
    }
    chunks.current = [];
    bytes.current = 0;
    dropped.current = false;
    reason.current = "stopped";
    recorder.current = made;
    made.ondataavailable = (event: BlobEvent) => {
      if (event.data.size === 0) return;
      chunks.current.push(event.data);
      bytes.current += event.data.size;
      const stop = mustStop(0, bytes.current, maxBytesRef.current);
      if (stop) finish(stop);
    };
    made.onstop = onStopped;
    made.onerror = () => finish("interrupted");
    for (const track of media.getAudioTracks()) {
      track.addEventListener("ended", () => finish("interrupted"));
    }
    startedAt.current = Date.now();
    setSeconds(0);
    made.start(VOICE_TIMESLICE_MS);
    setPhase("recording");
    timer.current = setInterval(() => {
      const elapsed = (Date.now() - startedAt.current) / 1000;
      setSeconds(Math.min(VOICE_MAX_SECONDS, Math.floor(elapsed)));
      const stop = mustStop(elapsed, 0, Number.POSITIVE_INFINITY);
      if (stop) finish(stop);
    }, TICK_MS);
  }

  function discard(): void {
    setTake(null);
    setProblem(null);
    setPhase("idle");
  }

  async function save(): Promise<void> {
    if (!take || phase !== "review") return;
    // Contracts §165.6: the form holds the take until it is sent; the size is checked there, with
    // the photos', when the record exists.
    if (onKeep) {
      onKeep(take.blob);
      setTake(null);
      setSaved(false);
      setPhase("idle");
      return;
    }
    setPhase("saving");
    setProblem(null);
    try {
      await attach({ entity, entity_id: entityId, kind: "audio", file: take.blob });
      if (!alive.current) return;
      setTake(null);
      setSaved(true);
      setPhase("idle");
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof BlobTooLargeError) {
        const { maxMb } = e;
        setProblem(t`The voice note is larger than ${maxMb} MB.`);
      } else {
        const message = e instanceof Error ? e.message : String(e);
        setProblem(t`The voice note could not be saved: ${message}`);
      }
      setPhase("review");
    }
  }

  if (!voiceSupported()) return null;

  const limit = formatClock(VOICE_MAX_SECONDS);
  const clock = formatClock(seconds);
  const recorded = take ? formatClock(take.seconds) : "";
  const maxMb = Math.floor(maxBytes / FILE_MB_BYTES);
  return (
    <div className="voice" data-testid="voice-recorder" data-phase={phase}>
      {phase === "idle" || phase === "blocked" ? (
        <Button size="sm" onClick={() => void start()} data-testid="voice-record">
          {phase === "blocked" ? <Trans>Try again</Trans> : <Trans>Record a voice note</Trans>}
        </Button>
      ) : null}

      {phase === "asking" ? (
        <p className="voice__line ui-muted" role="status">
          <Trans>Waiting for the microphone…</Trans>
        </p>
      ) : null}

      {phase === "recording" ? (
        <div className="voice__live" data-testid="voice-live">
          <span className="voice__lamp" aria-hidden="true" />
          <span className="ui-mono" role="timer" data-testid="voice-clock">
            {clock} / {limit}
          </span>
          <Button
            size="sm"
            variant="danger"
            onClick={() => finish("stopped")}
            data-testid="voice-stop"
          >
            <Trans>Stop</Trans>
          </Button>
        </div>
      ) : null}

      {(phase === "review" || phase === "saving") && take ? (
        <div className="voice__review" data-testid="voice-review">
          {/* biome-ignore lint/a11y/useMediaCaption: a voice note has no transcript (contracts §161, Not here) */}
          <audio
            className="voice__audio"
            controls
            preload="metadata"
            src={take.url}
            aria-label={t`Voice note`}
            data-testid="voice-preview"
          />
          <p className="voice__line ui-muted">
            <Trans>Recorded {recorded}.</Trans>
            {take.ended === "limit" ? (
              <>
                {" "}
                <Trans>Stopped at {limit}, the longest voice note.</Trans>
              </>
            ) : null}
            {take.ended === "size" ? (
              <>
                {" "}
                <Trans>Stopped: the recording reached the largest file allowed ({maxMb} MB).</Trans>
              </>
            ) : null}
            {take.ended === "interrupted" ? (
              <>
                {" "}
                <Trans>The recording was interrupted.</Trans>
              </>
            ) : null}
          </p>
          <div className="voice__buttons">
            <Button
              variant="primary"
              size="sm"
              disabled={phase === "saving"}
              onClick={() => void save()}
              data-testid="voice-save"
            >
              {phase === "saving" ? <Trans>Saving…</Trans> : <Trans>Save voice note</Trans>}
            </Button>
            <Button
              size="sm"
              disabled={phase === "saving"}
              onClick={discard}
              data-testid="voice-discard"
            >
              <Trans>Discard</Trans>
            </Button>
          </div>
        </div>
      ) : null}

      {phase === "blocked" ? (
        <p className="voice__line ui-field__error" role="alert" data-testid="voice-blocked">
          <Trans>
            The microphone is blocked. Allow the microphone for this app in your phone's Settings
            (or in the browser's address bar), then try again.
          </Trans>
        </p>
      ) : null}

      {problem ? (
        <p className="voice__line ui-field__error" role="alert" data-testid="voice-problem">
          {problem}
        </p>
      ) : null}

      {saved && phase === "idle" ? (
        <p className="voice__line ui-muted" role="status" data-testid="voice-saved">
          <Trans>Voice note saved.</Trans>
        </p>
      ) : null}
    </div>
  );
}
