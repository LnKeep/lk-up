// Contracts §32: the automatic address for links over real-looking interface lists (macOS with
// Tailscale, Linux with Docker, Windows with Hyper-V), and the administrator's choice winning.

import { describe, expect, it } from "vitest";
import {
  automaticLinkUrl,
  type Interfaces,
  isPrivateIPv4,
  isSharedIPv4,
  isVirtualInterface,
  linkUrlInUse,
} from "./link-url.ts";
import { serverAddresses } from "./sync/admin.ts";

type Info = NonNullable<Interfaces[string]>[number];

function v4(address: string, internal = false): Info {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

function v6(address: string): Info {
  return {
    address,
    netmask: "ffff:ffff:ffff:ffff::",
    family: "IPv6",
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: `${address}/64`,
    scopeid: 0,
  };
}

/** What the plant QR lists for these IPs on port 8434: the addresses in the certificate's order. */
function qr(ips: string[], names: string[] = ["plant-pc"]): string[] {
  return serverAddresses(
    [
      ...names.map((value) => ({ type: "dns" as const, value })),
      { type: "ip" as const, value: "127.0.0.1" },
      ...[...ips].sort().map((value) => ({ type: "ip" as const, value })),
    ],
    8434,
  );
}

describe("automatic address for links (contracts §32)", () => {
  it("macOS with Tailscale: the Wi-Fi address, not the 100.x one the QR lists first", () => {
    const interfaces: Interfaces = {
      lo0: [v4("127.0.0.1", true)],
      en0: [v6("fe80::1"), v4("192.168.1.44")],
      utun4: [v4("100.101.102.103")],
    };
    const addresses = qr(["100.101.102.103", "192.168.1.44"]);
    expect(addresses[0]).toBe("https://100.101.102.103:8434/");
    expect(automaticLinkUrl(addresses, interfaces)).toBe("https://192.168.1.44:8434");
  });

  it("Linux with Docker: skips docker0 and a compose bridge in 172.16/12", () => {
    const interfaces: Interfaces = {
      lo: [v4("127.0.0.1", true)],
      "br-3f2a9c1d7e44": [v4("172.18.0.1")],
      docker0: [v4("172.17.0.1")],
      eth0: [v4("10.20.30.40")],
      veth1a2b3c: [v4("169.254.10.10")],
    };
    const addresses = qr(["10.20.30.40", "172.17.0.1", "172.18.0.1"]);
    expect(automaticLinkUrl(addresses, interfaces)).toBe("https://10.20.30.40:8434");
    // with the plant network on 172.16/12 too, the real interface still wins over docker's
    const office: Interfaces = { ...interfaces, eth0: [v4("172.20.5.9")] };
    expect(automaticLinkUrl(qr(["172.17.0.1", "172.18.0.1", "172.20.5.9"]), office)).toBe(
      "https://172.20.5.9:8434",
    );
  });

  it("Windows with Hyper-V, WSL and VirtualBox: the Ethernet adapter", () => {
    const interfaces: Interfaces = {
      "vEthernet (Default Switch)": [v4("172.29.160.1")],
      "vEthernet (WSL)": [v4("172.24.48.1")],
      "VirtualBox Host-Only Network": [v4("192.168.56.1")],
      "VMware Network Adapter VMnet8": [v4("192.168.200.1")],
      Ethernet: [v4("192.168.10.25")],
      "Loopback Pseudo-Interface 1": [v4("127.0.0.1", true)],
    };
    const ips = ["172.29.160.1", "172.24.48.1", "192.168.56.1", "192.168.200.1", "192.168.10.25"];
    expect(automaticLinkUrl(qr(ips), interfaces)).toBe("https://192.168.10.25:8434");
  });

  it("falls back to the first address: only public or VPN addresses, or no interface list", () => {
    const vpnOnly: Interfaces = { tailscale0: [v4("100.64.0.7")], wg0: [v4("10.8.0.2")] };
    expect(automaticLinkUrl(qr(["10.8.0.2", "100.64.0.7"]), vpnOnly)).toBe("https://10.8.0.2:8434");
    const publicOnly: Interfaces = { eth0: [v4("203.0.113.9")] };
    expect(automaticLinkUrl(qr(["203.0.113.9"]), publicOnly)).toBe("https://203.0.113.9:8434");
    // an address the interfaces no longer show is not preferred, but may still be the fallback
    expect(automaticLinkUrl(qr(["192.168.1.44"]), {})).toBe("https://192.168.1.44:8434");
    // no LAN address at all: the host name comes first in the QR
    expect(automaticLinkUrl(qr([]), {})).toBe("https://plant-pc:8434");
    expect(automaticLinkUrl([], {})).toBeNull();
  });

  it("an address on a real and a virtual interface at once counts as real", () => {
    const interfaces: Interfaces = {
      bridge100: [v4("192.168.2.1")],
      en1: [v4("192.168.2.1")],
      utun2: [v4("10.0.0.2")],
    };
    expect(automaticLinkUrl(qr(["10.0.0.2", "192.168.2.1"]), interfaces)).toBe(
      "https://192.168.2.1:8434",
    );
  });

  it("classifies ranges and interface names", () => {
    for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.0.1"]) {
      expect(isPrivateIPv4(ip), ip).toBe(true);
    }
    for (const ip of [
      "172.15.0.1",
      "172.32.0.1",
      "192.169.0.1",
      "100.64.0.1",
      "8.8.8.8",
      "fd00::1",
    ]) {
      expect(isPrivateIPv4(ip), ip).toBe(false);
    }
    expect(isSharedIPv4("100.64.0.1")).toBe(true);
    expect(isSharedIPv4("100.127.255.255")).toBe(true);
    expect(isSharedIPv4("100.128.0.1")).toBe(false);
    expect(isSharedIPv4("100.63.0.1")).toBe(false);
    for (const name of [
      "utun3",
      "Tailscale",
      "docker0",
      "veth9f",
      "vEthernet (WSL)",
      "bridge100",
    ]) {
      expect(isVirtualInterface(name), name).toBe(true);
    }
    for (const name of ["en0", "eth0", "Ethernet", "Wi-Fi", "wlan0", "enp3s0"]) {
      expect(isVirtualInterface(name), name).toBe(false);
    }
  });
});

describe("the address in use (contracts §32)", () => {
  it("the org setting wins; an invalid or missing one means automatic", () => {
    const auto = "https://192.168.1.44:8434";
    expect(linkUrlInUse({ link_url: "https://cmms.plant.example" }, auto)).toBe(
      "https://cmms.plant.example",
    );
    expect(linkUrlInUse({ link_url: "http://cmms.plant.example" }, auto)).toBe(auto);
    expect(linkUrlInUse({ anonymous_reports: false }, auto)).toBe(auto);
    expect(linkUrlInUse(null, auto)).toBe(auto);
    expect(linkUrlInUse(undefined, null)).toBeNull();
  });
});
