// Contracts §51: the extra names and addresses of the certificate while the server runs. One
// object per server: the readout for Settings → Server and `/health` (the setting, the environment's
// list, what was refused, the SAN set the leaf carries, its expiry), and the setter behind
// `PATCH /api/admin/server`, which stores the list in `config.json`, reissues the leaf when the SAN
// set changes (the CA and the fingerprint never change, so phones keep their pin) and hands the
// new key and chain to the listener. The LAN addresses follow the network the same way: `setLanIps`,
// called by `network-watch.ts` when this computer's addresses change (contracts §200).

import { ensureLeaf, readCa, writeExtraSans } from "./bootstrap.ts";
import {
  buildSanEntries,
  certificateNotAfter,
  MAX_EXTRA_SANS,
  parseExtraSans,
  type SanEntry,
} from "./certs.ts";

/** What the listener needs to serve a certificate. */
export interface TlsMaterial {
  keyPem: string;
  /** Leaf followed by the CA certificate. */
  certChainPem: string;
}

/** The address part of `GET /api/admin/server` (contracts §51). */
export interface AddressesReadout {
  /** The Addresses setting (`config.json`), as stored. */
  extra_sans: string[];
  /** `LKUP_EXTRA_SANS` as given (read-only for the page). */
  extra_sans_env: string[];
  /** Entries refused from the environment (the setting is validated before it is stored). */
  extra_sans_invalid: string[];
  /** The SAN set of the certificate the listener serves. */
  san: SanEntry[];
  /** Expiry of that certificate, unix ms. */
  certificate_not_after: number;
  /** A reissued certificate is written but the listener has not swapped to it yet. */
  certificate_pending: boolean;
}

export type SetExtraSansResult =
  | { ok: true; reissued: boolean; readout: AddressesReadout }
  | { ok: false; error: "too_many" | "invalid_address"; invalid: string[] };

export interface AddressBook {
  readout(): AddressesReadout;
  /**
   * Validates every entry (a host name per RFC 1123 or an IP literal, at most `MAX_EXTRA_SANS`),
   * stores the list, reissues the leaf when the SAN set changed. A refused list stores nothing.
   */
  setExtraSans(list: readonly string[]): Promise<SetExtraSansResult>;
  /**
   * The computer's LAN addresses changed (contracts §200): reissues the leaf for the new set and
   * resolves with the readout once the listener serves it. The extra addresses stay as they are.
   */
  setLanIps(list: readonly string[]): Promise<AddressesReadout>;
}

export interface AddressBookOptions {
  dataDir: string;
  instanceId: string;
  hostname: string;
  lanIps: readonly string[];
  /** What `bootstrap` found: the setting, the environment's list, what it refused, the leaf. */
  initial: {
    san: readonly SanEntry[];
    extraSans: readonly string[];
    extraSansEnv: readonly string[];
    extraSansInvalid: readonly string[];
    leafNotAfter: Date;
  };
  /**
   * The listener swaps to the new certificate; resolves once it is served. Absent when there is
   * no listener (tests): the new certificate counts as served at once.
   */
  applyTls?: (tls: TlsMaterial) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
}

export function createAddressBook(opts: AddressBookOptions): AddressBook {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const envParsed = parseExtraSans([...opts.initial.extraSansEnv]);
  let extraSans = [...opts.initial.extraSans];
  let lanIps = [...opts.lanIps];
  let servedSan: SanEntry[] = [...opts.initial.san];
  let notAfter = opts.initial.leafNotAfter.getTime();
  let pending = false;
  // One change at a time: a second PATCH waits for the first to have written its files.
  let chain: Promise<unknown> = Promise.resolve();
  // The listener's last swap, settled or not (never rejects): two swaps must not share the port.
  let swap: Promise<void> = Promise.resolve();

  const readout = (): AddressesReadout => ({
    extra_sans: [...extraSans],
    extra_sans_env: [...opts.initial.extraSansEnv],
    extra_sans_invalid: [...envParsed.invalid],
    san: [...servedSan],
    certificate_not_after: notAfter,
    certificate_pending: pending,
  });

  /** Makes the leaf cover the names and addresses known now; `reissued` when it had to be a new one. */
  async function reissue(): Promise<{ reissued: boolean; readout: AddressesReadout }> {
    await swap;
    const san = buildSanEntries(opts.hostname, opts.instanceId, lanIps, [
      ...envParsed.entries,
      ...parseExtraSans(extraSans).entries,
    ]);
    const { leaf, reissued } = await ensureLeaf(
      opts.dataDir,
      readCa(opts.dataDir),
      san,
      opts.hostname,
      now(),
      log,
    );
    if (reissued) {
      notAfter = certificateNotAfter(leaf.certPem).getTime();
      const tls: TlsMaterial = {
        keyPem: leaf.keyPem,
        certChainPem: `${leaf.certPem.trim()}\n${readCa(opts.dataDir).certPem.trim()}\n`,
      };
      if (opts.applyTls) {
        pending = true;
        swap = opts.applyTls(tls).then(
          () => {
            servedSan = san;
            pending = false;
            log(`certificate in use covers ${san.map((e) => e.value).join(", ")}`);
          },
          (err: unknown) => {
            pending = false;
            log(
              `warning: the new certificate is written but not served yet (${
                err instanceof Error ? err.message : String(err)
              }); it applies at the next start`,
            );
          },
        );
      } else {
        servedSan = san;
      }
    }
    return { reissued, readout: readout() };
  }

  async function apply(list: readonly string[]): Promise<SetExtraSansResult> {
    const trimmed = list.map((s) => s.trim()).filter((s) => s.length > 0);
    if (trimmed.length > MAX_EXTRA_SANS) {
      return { ok: false, error: "too_many", invalid: trimmed.slice(MAX_EXTRA_SANS) };
    }
    const parsed = parseExtraSans(trimmed);
    if (parsed.invalid.length > 0) {
      return { ok: false, error: "invalid_address", invalid: parsed.invalid };
    }
    const values = parsed.entries.map((e) => e.value);
    writeExtraSans(opts.dataDir, values);
    extraSans = values;
    return { ok: true, ...(await reissue()) };
  }

  return {
    readout,
    setExtraSans(list) {
      const run = chain.then(() => apply(list));
      chain = run.catch(() => undefined);
      return run;
    },
    setLanIps(list) {
      const run = chain.then(async () => {
        lanIps = [...list];
        await reissue();
        await swap;
        return readout();
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
