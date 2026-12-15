import { hostname, networkInterfaces } from "node:os";

type Interfaces = ReturnType<typeof networkInterfaces>;

/** Every non-loopback IPv4 address of this machine, sorted and de-duplicated. */
export function lanIPv4Addresses(interfaces: Interfaces = networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal) {
        out.add(info.address);
      }
    }
  }
  return [...out].sort();
}

export function localHostname(): string {
  return hostname();
}
