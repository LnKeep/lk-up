import { describe, expect, it } from "vitest";
import { generateKeyPair } from "./crypto.ts";
import {
  parseStationRequest,
  signStationRequest,
  stationRequestText,
  verifyStationRequest,
} from "./station.ts";

describe("station requests (contracts §90)", () => {
  it("verify with the node key, for the purpose signed, and never cover a PIN", async () => {
    const keys = await generateKeyPair();
    const other = await generateKeyPair();
    const req = await signStationRequest(keys.privateKey, "sign_in", {
      node_id: "N1",
      person_id: "P1",
      at: 1000,
    });
    expect(await verifyStationRequest(keys.publicKeyB64, "sign_in", req)).toBe(true);
    expect(await verifyStationRequest(keys.publicKeyB64, "hello", req)).toBe(false);
    expect(await verifyStationRequest(other.publicKeyB64, "sign_in", req)).toBe(false);
    expect(
      await verifyStationRequest(keys.publicKeyB64, "sign_in", { ...req, person_id: "P2" }),
    ).toBe(false);
    expect(await verifyStationRequest(keys.publicKeyB64, "sign_in", { ...req, at: 1001 })).toBe(
      false,
    );
    expect(stationRequestText("sign_in", req)).not.toMatch(/pin/i);
  });

  it("parses the signed fields and refuses anything malformed", async () => {
    const keys = await generateKeyPair();
    const req = await signStationRequest(keys.privateKey, "hello", { node_id: "N1", at: 5 });
    expect(parseStationRequest({ ...req, pin: "1234" })).toEqual(req);
    expect(parseStationRequest({ ...req, at: "5" })).toBeNull();
    expect(parseStationRequest({ ...req, nonce: "short" })).toBeNull();
    expect(parseStationRequest({ ...req, person_id: 7 })).toBeNull();
    expect(parseStationRequest(null)).toBeNull();
    expect(await verifyStationRequest("not a key", "hello", req)).toBe(false);
  });
});
