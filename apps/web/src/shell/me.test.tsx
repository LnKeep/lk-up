import { testkit } from "@lkup/sync";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { createRig, type Rig, SITE_1, SITE_2 } from "../__tests__/sync-rig.tsx";
import { activateLocale } from "../i18n.ts";
import { initialsOf, useMe } from "./me.ts";

describe("initialsOf", () => {
  it("takes the first letters of the first two words, upper case", () => {
    expect(initialsOf("Tom Becker")).toBe("TB");
    expect(initialsOf("  olga  de la Cruz ")).toBe("OD");
    expect(initialsOf("Madonna")).toBe("M");
  });

  it("is null without a name, so the sheet draws the people icon", () => {
    expect(initialsOf(null)).toBeNull();
    expect(initialsOf(undefined)).toBeNull();
    expect(initialsOf("   ")).toBeNull();
  });
});

function Probe() {
  const me = useMe();
  return (
    <dl>
      {Object.entries(me).map(([key, value]) => (
        <dd key={key} data-testid={`me-${key}`}>
          {value === null ? "∅" : String(value)}
        </dd>
      ))}
    </dl>
  );
}

const read = (key: string) => screen.getByTestId(`me-${key}`).textContent;

async function rename(rig: Rig, name: string): Promise<void> {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("person", rig.person.actor_id, "update", { name }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

describe("useMe (contracts §182.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("names the person, their initials, their role word and their one site", async () => {
    const rig = await createRig(18201, { role: "manager", systemWrites: true });
    await rename(rig, "Tom Becker");
    render(
      <rig.App>
        <Probe />
      </rig.App>,
    );
    await waitFor(() => expect(read("name")).toBe("Tom Becker"));
    expect(read("initials")).toBe("TB");
    expect(read("role")).toBe("manager");
    expect(read("roleWord")).toBe("Manager");
    expect(read("site")).toBe("Site 1");
    expect(read("detail")).toBe("Manager · Site 1");
    expect(read("label")).toBe("Tom Becker · Manager");
  });

  it("says «2 sites» for a person at more than one", async () => {
    const rig = await createRig(18202, {
      role: "technician",
      siteRoles: { [SITE_1]: "technician", [SITE_2]: "technician" },
    });
    render(
      <rig.App>
        <Probe />
      </rig.App>,
    );
    await waitFor(() => expect(read("site")).toBe("2 sites"));
    expect(read("detail")).toBe("Technician · 2 sites");
  });

  it("speaks the active language", async () => {
    await activateLocale("es");
    const rig = await createRig(18203, { role: "operator" });
    render(
      <rig.App>
        <Probe />
      </rig.App>,
    );
    await waitFor(() => expect(read("roleWord")).toBe("Operador"));
  });
});
