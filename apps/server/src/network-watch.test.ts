// Contracts §200: the watch follows a stable change of the addresses once, and leaves the old set
// while the network is away.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Interfaces } from "./link-url.ts";
import { watchNetwork } from "./network-watch.ts";

function ipv4(address: string, internal = false) {
  return { address, internal, family: "IPv4", netmask: "", mac: "", cidr: null } as const;
}
function interfaces(map: Record<string, string>): Interfaces {
  const out: Interfaces = { lo: [ipv4("127.0.0.1", true)] };
  for (const [name, address] of Object.entries(map)) out[name] = [ipv4(address)];
  return out;
}

const HOME = interfaces({ wlan0: "192.168.1.118" });
const PLANT = interfaces({ wlan0: "192.168.0.50" });
const STEP = 1_000;

let now: Interfaces;
let calls: string[][];
let logs: string[];
let stop: () => void;
let answer: () => Promise<void>;

beforeEach(() => {
  vi.useFakeTimers();
  now = HOME;
  calls = [];
  logs = [];
  answer = async () => {};
  stop = watchNetwork({
    initial: ["192.168.1.118"],
    read: () => now,
    intervalMs: STEP,
    log: (m) => logs.push(m),
    onChange: (list) => {
      calls.push(list);
      return answer();
    },
  });
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});
const looks = (n: number) => vi.advanceTimersByTimeAsync(n * STEP);

describe("watchNetwork (contracts §200)", () => {
  it("does nothing while the addresses stay the same", async () => {
    await looks(20);
    expect(calls).toEqual([]);
  });

  it("follows another network at the second equal reading, once", async () => {
    now = PLANT;
    await looks(1);
    expect(calls).toEqual([]);
    await looks(10);
    expect(calls).toEqual([["192.168.0.50"]]);
  });

  it("follows back to the first network too", async () => {
    now = PLANT;
    await looks(2);
    now = HOME;
    await looks(2);
    expect(calls).toEqual([["192.168.0.50"], ["192.168.1.118"]]);
  });

  it("keeps the old addresses while the network is away", async () => {
    now = interfaces({});
    await looks(5);
    // Only a container's switch and a VPN are left, or the adapter has no lease yet.
    now = interfaces({ docker0: "172.17.0.1", tailscale0: "100.101.1.2" });
    await looks(5);
    now = interfaces({ wlan0: "169.254.10.20" });
    await looks(5);
    now = HOME;
    await looks(5);
    expect(calls).toEqual([]);
  });

  it("ignores an address that is gone at the next reading", async () => {
    for (let i = 0; i < 5; i++) {
      now = PLANT;
      await looks(1);
      now = HOME;
      await looks(1);
    }
    expect(calls).toEqual([]);
  });

  it("does not start a second change while the first runs, then follows the newest", async () => {
    let finish = (): void => {};
    answer = () => new Promise((resolve) => (finish = resolve));
    now = PLANT;
    await looks(2);
    now = interfaces({ wlan0: "10.0.0.7" });
    await looks(5);
    expect(calls).toEqual([["192.168.0.50"]]);
    finish();
    await looks(2);
    expect(calls).toEqual([["192.168.0.50"], ["10.0.0.7"]]);
  });

  it("tries again after a failure and says so", async () => {
    answer = async () => {
      throw new Error("disk full");
    };
    now = PLANT;
    await looks(2);
    expect(logs).toEqual([
      "warning: could not follow the network change (disk full); trying again",
    ]);
    answer = async () => {};
    await looks(10);
    expect(calls).toHaveLength(2);
  });

  it("stops", async () => {
    stop();
    now = PLANT;
    await looks(10);
    expect(calls).toEqual([]);
  });
});
