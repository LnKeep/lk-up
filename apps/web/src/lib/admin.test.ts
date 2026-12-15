import { afterEach, describe, expect, it } from "vitest";
import { fakeFetch } from "../__tests__/admin-rig.tsx";
import { isSyncError } from "../sync/transport.ts";
import { AdminApi, isOpenInvite } from "./admin.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

describe("AdminApi", () => {
  afterEach(() => {
    clearSessionToken();
  });

  it("calls the admin endpoints with the bearer token and typed bodies", async () => {
    setSessionToken("tok-1");
    const seen: Array<Record<string, string>> = [];
    const fake = fakeFetch((call) => {
      switch (`${call.method} ${call.path}`) {
        case "POST /api/admin/invites":
          return { status: 201, body: { code: "ABCD-EFGH", expires_at: 10 } };
        case "GET /api/admin/invites?person_id=p%2F1":
          return { status: 200, body: { invites: [{ id: "h1", person_id: "p/1" }] } };
        case "DELETE /api/admin/invites/h1":
          return { status: 204 };
        case "GET /api/admin/nodes":
          return { status: 200, body: { nodes: [{ node_id: "n1" }] } };
        case "POST /api/admin/nodes/n1/revoke":
          return { status: 200, body: { node_id: "n1", revoked_at: 5 } };
        case "POST /api/admin/nodes/n1/forget":
          return { status: 200, body: { node_id: "n1", forgotten_at: 6 } };
        default:
          return undefined;
      }
    });
    const api = new AdminApi({
      fetch: (input, init) => {
        seen.push((init?.headers ?? {}) as Record<string, string>);
        return fake.fetch(input, init);
      },
    });
    expect(await api.createInvite("p/1", 3600)).toEqual({ code: "ABCD-EFGH", expires_at: 10 });
    expect(fake.calls[0]?.body).toEqual({ person_id: "p/1", expires_in_s: 3600 });
    await api.createInvite("p/1");
    expect(fake.calls[1]?.body).toEqual({ person_id: "p/1" });
    expect(await api.listInvites("p/1")).toEqual([{ id: "h1", person_id: "p/1" }]);
    expect(await api.deleteInvite("h1")).toBeUndefined();
    expect(await api.listNodes()).toEqual([{ node_id: "n1" }]);
    expect(await api.revokeNode("n1")).toEqual({ node_id: "n1", revoked_at: 5 });
    expect(await api.forgetNode("n1")).toEqual({ node_id: "n1", forgotten_at: 6 });
    for (const headers of seen) expect(headers.Authorization).toBe("Bearer tok-1");
    expect(seen[0]?.["content-type"]).toBe("application/json");
    expect(seen[2]?.["content-type"]).toBeUndefined();
  });

  it("passkeys: the options carry the proof and the page's host, the registration its name, the remove its own path (contracts §121.10)", async () => {
    setSessionToken("tok-1");
    const options = { challenge: "Y2g", rp: { id: "plant.lan", name: "LineKeeper Up" } };
    const registration = {
      id: "Y3JlZA",
      client_data_json: "Y2Q",
      authenticator_data: "YWQ",
      public_key: "cGs",
      public_key_alg: -7,
      transports: ["internal"],
    };
    const fake = fakeFetch((call) => {
      switch (`${call.method} ${call.path}`) {
        case "POST /api/session/second-factor/passkeys/options":
          return { status: 200, body: options };
        case "POST /api/session/second-factor/passkeys":
          return {
            status: 201,
            body: { passkey: { id: "Y3JlZA", name: "Laptop", rp_id: "plant.lan", created_at: 9 } },
          };
        case "POST /api/session/second-factor/passkeys/a%2Fb/remove":
          return { status: 204 };
        case "PATCH /api/admin/second-factor":
          return { status: 200, body: { policy: "optional", passkey_rp_id: "plant.lan" } };
        default:
          return undefined;
      }
    });
    const api = new AdminApi({ fetch: fake.fetch });
    expect(await api.passkeyOptions({ password: "pw", code: "123456" }, "plant.lan")).toEqual(
      options,
    );
    expect(fake.calls[0]?.body).toEqual({ password: "pw", code: "123456", rp_id: "plant.lan" });
    expect(await api.addPasskey("Laptop", registration)).toEqual({
      id: "Y3JlZA",
      name: "Laptop",
      rp_id: "plant.lan",
      created_at: 9,
      last_used_at: null,
    });
    expect(fake.calls[1]?.body).toEqual({ name: "Laptop", ...registration });
    await api.removePasskey("a/b", { password: "pw", recovery_code: "AAAA-BBBB-CCCC" });
    expect(fake.calls[2]?.body).toEqual({ password: "pw", recovery_code: "AAAA-BBBB-CCCC" });
    await api.setPasskeyAddress("plant.lan");
    await api.setPasskeyAddress(null);
    expect(fake.calls[3]?.body).toEqual({ passkey_rp_id: "plant.lan" });
    expect(fake.calls[4]?.body).toEqual({ passkey_rp_id: null });
  });

  it("turns error bodies into SyncError with the server's code", async () => {
    const fake = fakeFetch((call) =>
      call.path.endsWith("/nodes")
        ? { status: 403, body: { error: "forbidden" } }
        : { status: 404, body: { error: "person_not_found" } },
    );
    const api = new AdminApi({ fetch: fake.fetch });
    const notFound = await api.createInvite("nobody").catch((e: unknown) => e);
    expect(isSyncError(notFound, "person_not_found")).toBe(true);
    expect((notFound as { status: number }).status).toBe(404);
    const forbidden = await api.listNodes().catch((e: unknown) => e);
    expect(isSyncError(forbidden, "forbidden")).toBe(true);
    const noBody = new AdminApi({ fetch: async () => new Response(null, { status: 500 }) });
    const plain = await noBody.listNodes().catch((e: unknown) => e);
    expect(isSyncError(plain, "http_500")).toBe(true);
  });

  it("isOpenInvite: not used and not expired", () => {
    const base = {
      id: "h",
      person_id: "p",
      created_at: 0,
      expires_at: 100,
      used_at: null,
      used_by_node: null,
    };
    expect(isOpenInvite(base, 50)).toBe(true);
    expect(isOpenInvite(base, 100)).toBe(false);
    expect(isOpenInvite({ ...base, used_at: 10 }, 50)).toBe(false);
  });
});
