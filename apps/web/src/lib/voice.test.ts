// Contracts §161.2: the recorder's rules without a microphone.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  bareType,
  formatClock,
  micFailure,
  mustStop,
  pickVoiceType,
  VOICE_CANDIDATES,
  VOICE_MAX_SECONDS,
  VOICE_SIZE_MARGIN_BYTES,
  VOICE_TYPES,
  voiceTypeOf,
} from "./voice.ts";

describe("pickVoiceType", () => {
  it("takes MP4 first when the browser offers it (Safari, the iPhone app, a recent Chrome)", () => {
    expect(pickVoiceType((m) => VOICE_CANDIDATES.includes(m as never))).toBe("audio/mp4");
    expect(pickVoiceType((m) => m === "audio/mp4")).toBe("audio/mp4");
  });

  it("falls back to WebM with Opus, plain WebM, then Ogg", () => {
    expect(pickVoiceType((m) => m !== "audio/mp4")).toBe("audio/webm;codecs=opus");
    expect(pickVoiceType((m) => m === "audio/webm")).toBe("audio/webm");
    expect(pickVoiceType((m) => m === "audio/ogg;codecs=opus")).toBe("audio/ogg;codecs=opus");
  });

  it("lets the browser choose when it names none or cannot say", () => {
    expect(pickVoiceType(() => false)).toBe("");
    expect(pickVoiceType(undefined)).toBe("");
  });

  it("every candidate is a type the server keeps", () => {
    for (const mime of VOICE_CANDIDATES) expect(voiceTypeOf(mime), mime).not.toBeNull();
  });
});

describe("bareType and voiceTypeOf", () => {
  it("strips the parameters and the case", () => {
    expect(bareType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(bareType(" Audio/MP4 ; codecs=mp4a.40.2")).toBe("audio/mp4");
    expect(bareType("")).toBe("");
  });

  it("keeps exactly the three containers the server keeps", () => {
    expect([...VOICE_TYPES]).toEqual(["audio/mp4", "audio/webm", "audio/ogg"]);
    expect(voiceTypeOf("audio/mp4;codecs=mp4a.40.2")).toBe("audio/mp4");
    expect(voiceTypeOf("audio/ogg;codecs=opus")).toBe("audio/ogg");
    for (const other of ["audio/wav", "audio/mpeg", "video/mp4", "video/webm", "", "text/html"]) {
      expect(voiceTypeOf(other), other).toBeNull();
    }
  });
});

describe("formatClock", () => {
  it("writes m:ss", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(7)).toBe("0:07");
    expect(formatClock(59.9)).toBe("0:59");
    expect(formatClock(60)).toBe("1:00");
    expect(formatClock(125)).toBe("2:05");
    expect(formatClock(VOICE_MAX_SECONDS)).toBe("3:00");
  });

  it("is safe for nonsense", () => {
    expect(formatClock(-4)).toBe("0:00");
    expect(formatClock(Number.NaN)).toBe("0:00");
    expect(formatClock(Number.POSITIVE_INFINITY)).toBe("0:00");
  });
});

describe("micFailure", () => {
  it("tells a refusal from a missing microphone from anything else", () => {
    expect(micFailure({ name: "NotAllowedError" })).toBe("blocked");
    expect(micFailure({ name: "SecurityError" })).toBe("blocked");
    expect(micFailure({ name: "NotFoundError" })).toBe("none");
    expect(micFailure({ name: "NotReadableError" })).toBe("other");
    expect(micFailure(new Error("boom"))).toBe("other");
    expect(micFailure(null)).toBe("other");
    expect(micFailure("NotAllowedError")).toBe("other");
  });
});

describe("mustStop", () => {
  const MB = 1024 * 1024;

  it("is the clock at the cap, and the size within a chunk of the file limit", () => {
    expect(mustStop(0, 0, 25 * MB)).toBeNull();
    expect(mustStop(VOICE_MAX_SECONDS - 0.01, 1000, 25 * MB)).toBeNull();
    expect(mustStop(VOICE_MAX_SECONDS, 1000, 25 * MB)).toBe("limit");
    expect(mustStop(10, MB - VOICE_SIZE_MARGIN_BYTES - 1, MB)).toBeNull();
    expect(mustStop(10, MB - VOICE_SIZE_MARGIN_BYTES, MB)).toBe("size");
    expect(mustStop(VOICE_MAX_SECONDS, 25 * MB, 25 * MB)).toBe("limit");
  });

  it("property: stops exactly when the clock or the size says so", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 400, noNaN: true }),
        fc.nat(60 * MB),
        fc.integer({ min: MB, max: 200 * MB }),
        (seconds, bytes, max) => {
          const stop = mustStop(seconds, bytes, max);
          const clock = seconds >= VOICE_MAX_SECONDS;
          const size = bytes + VOICE_SIZE_MARGIN_BYTES >= max;
          expect(stop === null).toBe(!clock && !size);
          if (clock) expect(stop).toBe("limit");
          else if (size) expect(stop).toBe("size");
        },
      ),
    );
  });
});
