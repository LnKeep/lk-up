import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appGroupDir,
  ConfigError,
  DEFAULT_PORT,
  loadConfig,
  platformDataDir,
  realHome,
  SERVER_JSON,
} from "./config.ts";

const cwd = resolve("/srv/lkup");
const writable = { cwd, isWritable: () => true, platform: "linux" as const, home: "/home/op" };

describe("loadConfig", () => {
  it("applies the documented defaults", () => {
    const config = loadConfig({}, writable);
    expect(config).toEqual({
      dataDir: join(cwd, "data"),
      port: DEFAULT_PORT,
      host: "0.0.0.0",
      mode: "authority",
      webDir: undefined,
      firstInvite: undefined,
      minClientVersion: "0.2.0",
      offlineLimitS: 72 * 3600,
      retentionDays: 180,
      demo: false,
      extraSans: [],
      newOrgModules: "core",
      waitForNetworkSeconds: 0,
    });
  });

  it("LKUP_EXTRA_SANS is split, trimmed and kept as given (validated where it is used)", () => {
    expect(
      loadConfig({ LKUP_EXTRA_SANS: " cmms.tail1234.ts.net, 10.0.0.7 ;not a host" }, writable)
        .extraSans,
    ).toEqual(["cmms.tail1234.ts.net", "10.0.0.7", "not a host"]);
    expect(loadConfig({ LKUP_EXTRA_SANS: "   " }, writable).extraSans).toEqual([]);
  });

  it("reads every LKUP_* variable and resolves paths against cwd", () => {
    const config = loadConfig(
      {
        LKUP_DATA_DIR: "./var/data",
        LKUP_PORT: "9443",
        LKUP_HOST: "127.0.0.1",
        LKUP_MODE: "replica",
        LKUP_WEB_DIR: "../web/dist",
        LKUP_FIRST_INVITE: "abcd-efgh",
        LKUP_MIN_CLIENT_VERSION: "0.3.0",
        LKUP_OFFLINE_LIMIT_H: "48",
        LKUP_RETENTION_DAYS: "30",
        LKUP_DEMO: "1",
        LKUP_EXTRA_SANS: "cmms.plant.lan, 10.0.0.7",
        LKUP_NEW_ORG_MODULES: "all",
        LKUP_WAIT_FOR_NETWORK: "60",
      },
      writable,
    );
    expect(config).toEqual({
      dataDir: join(cwd, "var", "data"),
      port: 9443,
      host: "127.0.0.1",
      mode: "replica",
      webDir: resolve(cwd, "../web/dist"),
      firstInvite: "ABCDEFGH",
      minClientVersion: "0.3.0",
      offlineLimitS: 48 * 3600,
      retentionDays: 30,
      demo: true,
      extraSans: ["cmms.plant.lan", "10.0.0.7"],
      newOrgModules: "all",
      waitForNetworkSeconds: 60,
    });
  });

  it("reads LKUP_WAIT_FOR_NETWORK as whole seconds 0..300; anything invalid is 0 (contracts §133)", () => {
    const wait = (value: string | undefined): number =>
      loadConfig(value === undefined ? {} : { LKUP_WAIT_FOR_NETWORK: value }, writable)
        .waitForNetworkSeconds;
    expect(wait(undefined)).toBe(0);
    expect(wait("0")).toBe(0);
    expect(wait("1")).toBe(1);
    expect(wait(" 60 ")).toBe(60);
    expect(wait("300")).toBe(300);
    for (const bad of ["301", "9999", "-1", "abc", "60s", "1.5", "1e2", "0x10", ""]) {
      expect(wait(bad), bad).toBe(0);
    }
  });

  it("reads LKUP_DEMO as a switch (contracts §33)", () => {
    for (const on of ["1", "true", "YES", "on"]) {
      expect(loadConfig({ LKUP_DEMO: on }, writable).demo, on).toBe(true);
    }
    for (const off of ["0", "false", "No", "off", ""]) {
      expect(loadConfig({ LKUP_DEMO: off }, writable).demo, off).toBe(false);
    }
    for (const bad of ["2", "demo", "y"]) {
      expect(() => loadConfig({ LKUP_DEMO: bad }, writable), bad).toThrow(/LKUP_DEMO/);
    }
  });

  it("reads LKUP_RETENTION_DAYS, 0 = never prune", () => {
    expect(loadConfig({ LKUP_RETENTION_DAYS: "0" }, writable).retentionDays).toBe(0);
    expect(loadConfig({ LKUP_RETENTION_DAYS: "365" }, writable).retentionDays).toBe(365);
    for (const bad of ["-1", "never", "30d"]) {
      expect(() => loadConfig({ LKUP_RETENTION_DAYS: bad }, writable), bad).toThrow(
        /LKUP_RETENTION_DAYS/,
      );
    }
  });

  it("reads LKUP_OFFLINE_LIMIT_H as hours, fractional allowed, 0 = no limit", () => {
    expect(loadConfig({ LKUP_OFFLINE_LIMIT_H: "0.01" }, writable).offlineLimitS).toBe(36);
    expect(loadConfig({ LKUP_OFFLINE_LIMIT_H: "0" }, writable).offlineLimitS).toBe(0);
    expect(loadConfig({ LKUP_OFFLINE_LIMIT_H: "1.5" }, writable).offlineLimitS).toBe(5400);
    for (const bad of ["-1", "abc", "1h", "1e3"]) {
      expect(() => loadConfig({ LKUP_OFFLINE_LIMIT_H: bad }, writable), bad).toThrow(
        /LKUP_OFFLINE_LIMIT_H/,
      );
    }
  });

  it("rejects a malformed LKUP_MIN_CLIENT_VERSION and accepts a pre-release", () => {
    expect(() => loadConfig({ LKUP_MIN_CLIENT_VERSION: "latest" }, writable)).toThrow(
      /LKUP_MIN_CLIENT_VERSION/,
    );
    expect(() => loadConfig({ LKUP_MIN_CLIENT_VERSION: "1.2" }, writable)).toThrow(ConfigError);
    expect(loadConfig({ LKUP_MIN_CLIENT_VERSION: "1.2.3-rc.1" }, writable).minClientVersion).toBe(
      "1.2.3-rc.1",
    );
  });

  it("treats blank values as unset", () => {
    const config = loadConfig({ LKUP_PORT: " ", LKUP_MODE: "", LKUP_WEB_DIR: "  " }, writable);
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.mode).toBe("authority");
    expect(config.webDir).toBeUndefined();
  });

  it("rejects invalid ports and modes", () => {
    expect(() => loadConfig({ LKUP_PORT: "0" }, writable)).toThrow(ConfigError);
    expect(() => loadConfig({ LKUP_PORT: "65536" }, writable)).toThrow(ConfigError);
    expect(() => loadConfig({ LKUP_PORT: "https" }, writable)).toThrow(ConfigError);
    expect(() => loadConfig({ LKUP_PORT: "80.5" }, writable)).toThrow(ConfigError);
    expect(() => loadConfig({ LKUP_MODE: "primary" }, writable)).toThrow(/LKUP_MODE/);
    expect(loadConfig({ LKUP_MODE: "Cloud" }, writable).mode).toBe("cloud");
  });

  it("falls back to the platform data dir when cwd is not writable", () => {
    const notWritable = { ...writable, isWritable: () => false };
    expect(loadConfig({}, { ...notWritable, platform: "linux" }).dataDir).toBe(
      join("/home/op", ".local", "share", "lkup"),
    );
    expect(loadConfig({}, { ...notWritable, platform: "darwin" }).dataDir).toBe(
      join("/home/op", "Library", "Application Support", "lkup"),
    );
    // An explicit LKUP_DATA_DIR is never second-guessed.
    expect(loadConfig({ LKUP_DATA_DIR: "/mnt/lkup" }, notWritable).dataDir).toBe(
      resolve("/mnt/lkup"),
    );
  });

  it("uses LOCALAPPDATA and XDG_DATA_HOME when present", () => {
    expect(
      platformDataDir("win32", "C:\\Users\\op", { LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local" }),
    ).toBe(join("C:\\Users\\op\\AppData\\Local", "lkup"));
    expect(platformDataDir("linux", "/home/op", { XDG_DATA_HOME: "/data/xdg" })).toBe(
      join("/data/xdg", "lkup"),
    );
  });
});

// Contracts §111: the Mac App Store helper reads its data folder and settings from the app group
// container instead of per-user environment variables.
describe("loadConfig with LKUP_APP_GROUP", () => {
  const GROUP = "VZ69PZ34B9.net.linekeeper.up";
  let home: string;
  let groupDir: string;
  const appGroupOptions = () => ({ ...writable, home });
  const writeServerJson = (content: unknown): string => {
    mkdirSync(groupDir, { recursive: true });
    const file = join(groupDir, SERVER_JSON);
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    return file;
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "lkup-appgroup-"));
    groupDir = join(home, "Library", "Group Containers", GROUP);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("puts the default data dir in the group container and creates it", () => {
    expect(existsSync(groupDir)).toBe(false);
    const config = loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions());
    expect(config.dataDir).toBe(join(groupDir, "lkup"));
    expect(existsSync(join(groupDir, "lkup"))).toBe(true);
    // No server.json: every other setting keeps its default.
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.host).toBe("0.0.0.0");
    expect(config.demo).toBe(false);
    expect(config.extraSans).toEqual([]);
  });

  it("takes the real home from the password database, never from $HOME", () => {
    expect(appGroupDir(GROUP)).toBe(join(userInfo().homedir, "Library", "Group Containers", GROUP));
    expect(appGroupDir(GROUP, "/Users/op")).toBe(
      join("/Users/op", "Library", "Group Containers", GROUP),
    );
  });

  it("reads port, host, demo and extraSans from server.json and ignores unknown keys", () => {
    writeServerJson({
      port: 9443,
      host: "127.0.0.1",
      demo: true,
      extraSans: ["cmms.plant.lan", " 10.0.0.7 ", ""],
      futureKey: { nested: [1, 2] },
    });
    const config = loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions());
    expect(config.port).toBe(9443);
    expect(config.host).toBe("127.0.0.1");
    expect(config.demo).toBe(true);
    expect(config.extraSans).toEqual(["cmms.plant.lan", "10.0.0.7"]);
    expect(config.dataDir).toBe(join(groupDir, "lkup"));
  });

  it("takes a file with only some keys and an empty object", () => {
    writeServerJson({ port: 8500 });
    const some = loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions());
    expect(some.port).toBe(8500);
    expect(some.host).toBe("0.0.0.0");
    writeServerJson("{}");
    expect(loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions()).port).toBe(DEFAULT_PORT);
  });

  it("lets an explicit LKUP_* variable win over server.json", () => {
    writeServerJson({ port: 9443, host: "127.0.0.1", demo: true, extraSans: ["from.file"] });
    const config = loadConfig(
      {
        LKUP_APP_GROUP: GROUP,
        LKUP_PORT: "9000",
        LKUP_HOST: "10.1.2.3",
        LKUP_DEMO: "0",
        LKUP_EXTRA_SANS: "from.env, 10.0.0.9",
      },
      appGroupOptions(),
    );
    expect(config.port).toBe(9000);
    expect(config.host).toBe("10.1.2.3");
    expect(config.demo).toBe(false);
    expect(config.extraSans).toEqual(["from.env", "10.0.0.9"]);
    // A blank variable is unset, so the file speaks.
    const blank = loadConfig(
      { LKUP_APP_GROUP: GROUP, LKUP_PORT: " ", LKUP_HOST: "", LKUP_DEMO: "", LKUP_EXTRA_SANS: " " },
      appGroupOptions(),
    );
    expect(blank.port).toBe(9443);
    expect(blank.host).toBe("127.0.0.1");
    expect(blank.demo).toBe(true);
    expect(blank.extraSans).toEqual(["from.file"]);
  });

  it("an invalid LKUP_* variable still fails when server.json has the key", () => {
    writeServerJson({ port: 9443 });
    expect(() => loadConfig({ LKUP_APP_GROUP: GROUP, LKUP_PORT: "x" }, appGroupOptions())).toThrow(
      /LKUP_PORT/,
    );
  });

  it("LKUP_DATA_DIR wins over the group data dir, and server.json is still read", () => {
    writeServerJson({ port: 9443 });
    const config = loadConfig(
      { LKUP_APP_GROUP: GROUP, LKUP_DATA_DIR: "/mnt/lkup" },
      appGroupOptions(),
    );
    expect(config.dataDir).toBe(resolve("/mnt/lkup"));
    expect(config.port).toBe(9443);
    expect(existsSync(join(groupDir, "lkup"))).toBe(false);
  });

  it("refuses a server.json that is not valid JSON, naming the file", () => {
    const file = writeServerJson("{ port: 9443 ");
    const run = () => loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions());
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(file);
    expect(run).toThrow(/not valid JSON/);
  });

  it("refuses a server.json that is not an object", () => {
    for (const content of ["[]", "7", '"x"', "null", ""]) {
      writeServerJson(content);
      expect(
        () => loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions()),
        JSON.stringify(content),
      ).toThrow(ConfigError);
    }
  });

  it("refuses wrongly typed or out-of-range keys, naming the file and the key", () => {
    const cases: Array<[string, unknown]> = [
      ["port", "8420"],
      ["port", 80.5],
      ["port", 0],
      ["port", 65536],
      ["port", -1],
      ["port", null],
      ["host", ""],
      ["host", "  "],
      ["host", 7],
      ["demo", "true"],
      ["demo", 1],
      ["demo", null],
      ["extraSans", "a.example"],
      ["extraSans", ["a.example", 7]],
      ["extraSans", null],
    ];
    for (const [key, value] of cases) {
      const file = writeServerJson({ [key]: value });
      const run = () => loadConfig({ LKUP_APP_GROUP: GROUP }, appGroupOptions());
      const label = `${key}=${JSON.stringify(value)}`;
      expect(run, label).toThrow(ConfigError);
      expect(run, label).toThrow(file);
      expect(run, label).toThrow(`"${key}"`);
    }
  });

  it("validates server.json even when the environment overrides the key", () => {
    writeServerJson({ port: 70000 });
    expect(() =>
      loadConfig({ LKUP_APP_GROUP: GROUP, LKUP_PORT: "9000" }, appGroupOptions()),
    ).toThrow(/"port"/);
  });

  it("treats a blank LKUP_APP_GROUP as unset: nothing changes", () => {
    writeServerJson({ port: 9443 });
    const config = loadConfig({ LKUP_APP_GROUP: "  " }, appGroupOptions());
    expect(config.dataDir).toBe(join(cwd, "data"));
    expect(config.port).toBe(DEFAULT_PORT);
  });

  it("without LKUP_APP_GROUP a server.json in a group container is never read", () => {
    writeServerJson({ port: 9443, host: "127.0.0.1", demo: true, extraSans: ["x.example"] });
    expect(loadConfig({}, appGroupOptions())).toEqual(loadConfig({}, writable));
  });
});

describe("realHome (the sandbox hides the real home behind the process's own container)", () => {
  it("strips a trailing Library/Containers/<id>/Data", () => {
    expect(realHome("/Users/ann/Library/Containers/net.linekeeper.up.mac.server/Data")).toBe(
      "/Users/ann",
    );
    expect(realHome("/Users/ann/Library/Containers/net.linekeeper.up.mac.server/Data/")).toBe(
      "/Users/ann",
    );
  });
  it("leaves an ordinary home alone", () => {
    expect(realHome("/Users/ann")).toBe("/Users/ann");
    expect(realHome("/home/ann/Library/Containers")).toBe("/home/ann/Library/Containers");
  });
});
