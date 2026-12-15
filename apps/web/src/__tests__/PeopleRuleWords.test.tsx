// The refusals of the people rules in people's words (contracts §127.6, §127.8, review2 N6): each of the
// four has its own sentence in English and in Spanish, none is the generic «The server refused this
// change.», none holds « may not » (an old phone words that as a permission).

import { cleanup, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { useReasonWords } from "../lib/attention-words.tsx";
import { parseReason } from "../lib/payload-form.ts";
import { createAdminRig } from "./admin-rig.tsx";

const CODES = ["membership_exists", "membership_fixed", "self_membership", "self_remove"] as const;

async function wordsIn(locale: "en" | "es", seed: number) {
  await activateLocale(locale);
  const rig = await createAdminRig(seed);
  const out: { words?: ReturnType<typeof useReasonWords> } = {};
  function Probe() {
    out.words = useReasonWords();
    return null;
  }
  render(
    <rig.App>
      <Probe />
    </rig.App>,
  );
  cleanup();
  return out.words as ReturnType<typeof useReasonWords>;
}

describe("the words of the people rules", () => {
  it("each of the four has its own sentence in English and in Spanish", async () => {
    // The words are read while their locale is active: `t` follows the global locale at call time.
    const read = async (locale: "en" | "es", seed: number) => {
      const words = await wordsIn(locale, seed);
      return CODES.map((code) => words("membership", parseReason(code)));
    };
    const en = await read("en", 12301);
    const es = await read("es", 12302);
    const generic = {
      en: (await wordsIn("en", 12303))("membership", parseReason("something new")),
      es: (await wordsIn("es", 12304))("membership", parseReason("something new")),
    };
    expect(generic.en).toBe("The server refused this change.");
    CODES.forEach((code, i) => {
      expect(en[i], code).not.toBe(generic.en);
      expect(es[i], code).not.toBe(generic.es);
      expect(es[i], code).not.toBe(en[i]);
      expect(en[i], code).not.toMatch(/may not/);
    });
    expect(en[2]).toBe(
      "You cannot take your own last site or lower your own role; another administrator can. Discard this change.",
    );
    expect(en[3]).toBe(
      "You cannot remove yourself; another administrator can. Discard this change.",
    );
    await activateLocale("en");
  });
});
