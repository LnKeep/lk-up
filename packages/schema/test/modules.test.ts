// Contracts §95.1: the module switches of `org.settings.modules` — every module is on unless its
// switch is exactly `false` (absent = on, so an organization made before §95 keeps everything),
// a new organization's `newOrgModules()` turns every optional module off and passes the strict
// settings schema, and a `modules` object is accepted exactly when its keys are modules and its
// values booleans.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  moduleEnabled,
  newOrgModules,
  ORG_MODULES,
  type OrgModule,
  partsEnabled,
} from "../src/tables/core.ts";
import { OrgSettingsSchema } from "../src/zod/index.ts";

const moduleKey = fc.constantFrom(...ORG_MODULES);
/** Any JSON-ish value a replica could hold under a key. */
const anyValue = fc.oneof(
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.integer(),
  fc.string(),
  fc.constant({}),
);

describe("module switches (contracts §45, §95.1)", () => {
  it("a module is on unless its switch is exactly false", () => {
    fc.assert(
      fc.property(
        fc.dictionary(moduleKey, anyValue),
        moduleKey,
        fc.dictionary(
          fc.string().filter((k) => k !== "__proto__" && k !== "modules"),
          anyValue,
        ),
        (modules, key, rest) => {
          const settings = { ...rest, modules };
          expect(moduleEnabled(settings, key)).toBe(modules[key] !== false);
        },
      ),
    );
  });

  it("absent = on: no settings, no modules, no key — every module is on", () => {
    fc.assert(
      fc.property(
        moduleKey,
        fc.oneof(fc.constant(null), fc.constant(undefined), fc.string()),
        (key, raw) => {
          expect(moduleEnabled(raw, key)).toBe(true);
          expect(moduleEnabled({}, key)).toBe(true);
          expect(moduleEnabled({ modules: null }, key)).toBe(true);
          expect(moduleEnabled({ modules: {} }, key)).toBe(true);
          // An organization of before §95 that only turned Parts off keeps the rest on.
          expect(moduleEnabled({ modules: { parts: false } }, key)).toBe(key !== "parts");
        },
      ),
    );
  });

  it("partsEnabled is moduleEnabled(…, 'parts')", () => {
    fc.assert(
      fc.property(fc.dictionary(moduleKey, anyValue), (modules) => {
        expect(partsEnabled({ modules })).toBe(moduleEnabled({ modules }, "parts"));
      }),
    );
  });

  it("a new organization starts with every optional module off, and the schema takes it", () => {
    const modules = newOrgModules();
    expect(Object.keys(modules).sort()).toEqual([...ORG_MODULES].sort());
    for (const key of ORG_MODULES) expect(moduleEnabled({ modules }, key)).toBe(false);
    expect(OrgSettingsSchema.safeParse({ modules }).success).toBe(true);
    // a fresh object each time: a caller's change never leaks into the next organization
    modules.pm = true;
    expect(newOrgModules().pm).toBe(false);
  });

  it("the schema takes module keys with booleans and refuses anything else", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.oneof(
            moduleKey,
            fc.string({ minLength: 1, maxLength: 12 }).filter((k) => k !== "__proto__"),
          ),
          anyValue,
        ),
        (modules) => {
          const ok = Object.entries(modules).every(
            ([k, v]) =>
              (ORG_MODULES as readonly string[]).includes(k) &&
              (typeof v === "boolean" || v === undefined),
          );
          expect(OrgSettingsSchema.safeParse({ modules }).success).toBe(ok);
        },
      ),
    );
  });

  it("every module has a distinct snake_case key", () => {
    expect(new Set(ORG_MODULES).size).toBe(ORG_MODULES.length);
    for (const key of ORG_MODULES as readonly OrgModule[]) expect(key).toMatch(/^[a-z][a-z_]*$/);
  });
});
