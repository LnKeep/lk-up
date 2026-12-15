// Contracts §47: mentions are text — `@[Name](person id)` — parsed and rendered by pure
// functions. Parse and render round-trip; malformed markup is left alone; a property over random
// bodies with random mentions: splitting gives the parts back and parsing the people once each.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ulid } from "../src/ids.ts";
import {
  type Mention,
  type MentionPart,
  mentionExcerpt,
  mentionMarkup,
  mentionName,
  parseMentions,
  plainMentions,
  splitMentions,
} from "../src/mentions.ts";

const TOM = "01K00000000000000000000P01";
const MIA = "01K00000000000000000000P02";

describe("mentions (contracts §47)", () => {
  it("renders and parses `@[Name](id)`, each person once, in order", () => {
    const body = `Please look, ${mentionMarkup({ name: "Tom Tech", person_id: TOM })} and ${mentionMarkup({ name: "Mia", person_id: MIA })}. ${mentionMarkup({ name: "Tom", person_id: TOM })} again`;
    expect(body).toBe(`Please look, @[Tom Tech](${TOM}) and @[Mia](${MIA}). @[Tom](${TOM}) again`);
    expect(parseMentions(body)).toEqual([
      { name: "Tom Tech", person_id: TOM },
      { name: "Mia", person_id: MIA },
    ]);
    expect(splitMentions(body)).toEqual([
      "Please look, ",
      { name: "Tom Tech", person_id: TOM },
      " and ",
      { name: "Mia", person_id: MIA },
      ". ",
      { name: "Tom", person_id: TOM },
      " again",
    ]);
    expect(plainMentions(body)).toBe("Please look, @Tom Tech and @Mia. @Tom again");
  });

  it("leaves malformed or foreign markup alone", () => {
    for (const body of [
      "no mentions here",
      "@Tom plain",
      "@[Tom]",
      "@[Tom](not-an-id)",
      "@[Tom](01K00000000000000000000P0)", // 25 characters
      "@[](01K00000000000000000000P01)",
      "@[Tom\nTech](01K00000000000000000000P01)",
      "[Tom](01K00000000000000000000P01)",
      "",
    ]) {
      expect(parseMentions(body), body).toEqual([]);
      expect(splitMentions(body), body).toEqual(body === "" ? [] : [body]);
      expect(plainMentions(body), body).toBe(body);
    }
  });

  it("a stray `@[` before a mention stays text: a name never spans another `@[`", () => {
    const body = `@[a@[A](${TOM}) and @[@[B](${MIA})`;
    expect(splitMentions(body)).toEqual([
      "@[a",
      { name: "A", person_id: TOM },
      " and @[",
      { name: "B", person_id: MIA },
    ]);
    expect(mentionName("x@[y")).toBe("x@ [y");
    expect(parseMentions(mentionMarkup({ name: "x@[y", person_id: TOM }))).toEqual([
      { name: "x@ [y", person_id: TOM },
    ]);
  });

  it("keeps a name usable in the markup: no `]`, no line breaks, at most 200 characters", () => {
    expect(mentionName("Tom ] Tech\r\nJr")).toBe("Tom   Tech Jr");
    expect(mentionName("   ")).toBe("?");
    expect(mentionName("x".repeat(300))).toHaveLength(200);
    const body = mentionMarkup({ name: "Ada ]] Lovelace", person_id: MIA });
    expect(parseMentions(body)).toEqual([{ name: "Ada   Lovelace", person_id: MIA }]);
  });

  it("makes the notification's excerpt: plain, one line, cut with an ellipsis", () => {
    expect(
      mentionExcerpt(`  ${mentionMarkup({ name: "Tom", person_id: TOM })},\n\n  the belt\tslips  `),
    ).toBe("@Tom, the belt slips");
    const long = mentionExcerpt("a".repeat(200));
    expect(long).toHaveLength(120);
    expect(long.endsWith("…")).toBe(true);
    expect(mentionExcerpt("short", 10)).toBe("short");
  });

  it("property: any body of text and mentions splits back to its parts and parses each person once", () => {
    // Text between mentions: anything, `@[` included — a name never spans another `@[`, so a
    // stray opener before a mention stays text whatever the parts around it.
    const text = fc.string({
      minLength: 1,
      maxLength: 12,
      unit: fc.constantFrom("a", "b", " ", "\n", "]", "(", ")", "@", "[", "é"),
    });
    const name = fc
      .string({
        minLength: 1,
        maxLength: 20,
        unit: fc.constantFrom("A", "b", " ", "(", ")", "[", "@", "ñ"),
      })
      .map((s) => s.trim())
      .filter((s) => s !== "");
    // A small pool of people, so the same person is often mentioned twice.
    const pool = Array.from({ length: 6 }, (_, i) => ulid(1_700_000_000_000 + i * 1000));
    const person = fc.constantFrom(...pool);
    const mention: fc.Arbitrary<Mention> = fc.record({ name, person_id: person });
    const parts = fc.array(fc.oneof(text, mention), { maxLength: 8 });
    fc.assert(
      fc.property(parts, (list: MentionPart[]) => {
        const body = list.map((p) => (typeof p === "string" ? p : mentionMarkup(p))).join("");
        // the expected parts: adjacent text merged, mention names as `mentionName` wrote them
        const expected: MentionPart[] = [];
        for (const p of list) {
          const part =
            typeof p === "string" ? p : { name: mentionName(p.name), person_id: p.person_id };
          const last = expected[expected.length - 1];
          if (typeof part === "string" && typeof last === "string") {
            expected[expected.length - 1] = last + part;
          } else {
            expected.push(part);
          }
        }
        expect(splitMentions(body)).toEqual(expected);
        const ids = parseMentions(body).map((m) => m.person_id);
        const unique = [
          ...new Set(list.flatMap((p) => (typeof p === "string" ? [] : [p.person_id]))),
        ];
        expect(ids).toEqual(unique);
        expect(parseMentions(plainMentions(body))).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});
