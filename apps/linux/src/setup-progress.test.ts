import { beforeAll, describe, expect, it } from "vitest";
import { activateLocale } from "./i18n.ts";
import {
  type AdminNode,
  type AdminPerson,
  evaluate,
  firstTaskDescription,
  firstTaskTitle,
  inviteUsable,
  looksLikeEmail,
  NO_FACTS,
  type PlantInfo,
  passwordProblem,
  pickFirstTask,
  SEED_ORG_NAME,
  SEED_SITE_NAME,
  SETUP_STEPS,
  type SetupFacts,
  type SetupInputs,
  type SetupStep,
  setupErrorText,
  setupFacts,
  stepAfter,
  stepBefore,
  stepNumber,
  timeZoneOptions,
  type WorkOrderSummary,
} from "./setup-progress.ts";

// A port of SetupProgressTests.swift (apps/mac/LKUpKit) plus one test per rule (contracts §129):
// the eight steps, the facts from the admin API's answers, the first task, the forms' checks.

beforeAll(async () => {
  await activateLocale("en");
});

function node(over: Partial<AdminNode> = {}): AdminNode {
  return {
    node_id: "N1",
    kind: "phone",
    label: "iPhone",
    created_at: 2,
    last_seen_at: 3,
    revoked_at: null,
    forgotten_at: null,
    ...over,
  };
}

function person(
  id: string,
  role: string | null,
  over: Partial<Omit<AdminPerson, "person_id" | "role">> & {
    phone?: Partial<AdminNode> | true;
  } = {},
): AdminPerson {
  const { phone, ...rest } = over;
  return {
    person_id: id,
    name: id,
    email: null,
    role,
    site_ids: ["S"],
    created_at: 1,
    has_password: false,
    has_pin: false,
    nodes: phone ? [node(phone === true ? {} : phone)] : [],
    ...rest,
  };
}

function plant(
  name: string,
  over: { siteName?: string; completedAt?: number | null } = {},
): PlantInfo {
  return {
    org: { id: "O", name, currency: null, setup_completed_at: over.completedAt ?? null },
    sites: [
      {
        id: "S",
        name: over.siteName ?? SEED_SITE_NAME,
        code: null,
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
      },
    ],
  };
}

function order(id: string, title: string, status = "open", createdAt = 1): WorkOrderSummary {
  return {
    work_order_id: id,
    number: `WO-${id}`,
    title,
    description: null,
    status,
    priority: "medium",
    type: "corrective",
    site_id: "S",
    assignee_id: "T",
    created_at: createdAt,
    updated_at: createdAt,
    closed_at: null,
  };
}

const TITLE = "Check in from your phone";

function inputs(over: Partial<SetupInputs> = {}): SetupInputs {
  return {
    serverRunning: true,
    trustedInBrowsers: null,
    session: { person_id: "A", role: "admin", has_password: false },
    people: [person("A", "admin")],
    plant: plant(SEED_ORG_NAME),
    workOrders: [],
    backups: { last_snapshot_at: null },
    setupTaskId: null,
    firstTaskTitle: TITLE,
    ...over,
  };
}

/** Everything the plant needs, so a test can break one rule at a time. */
const ALL_DONE: SetupFacts = {
  serverRunning: true,
  trustedInBrowsers: true,
  adminHasPassword: true,
  adminEmail: "ann@plant.example",
  orgName: "Acme Plastics",
  siteName: "Main plant",
  hasManager: true,
  hasTechnician: true,
  technicianPhoneConnected: true,
  firstTaskStatus: "done",
  hasSnapshot: true,
  setupCompletedAt: 5,
};

describe("evaluate: the Mac's three tests", () => {
  it("a fresh server has only the server step done", () => {
    const facts = setupFacts(inputs());
    const progress = evaluate(facts);
    expect(progress.states.server).toBe("done");
    expect(progress.doneCount).toBe(1);
    expect(progress.total).toBe(8);
    expect(progress.complete).toBe(false);
    // The OS trust store was not asked (null): the certificate step is not the next thing to do.
    expect(progress.states.certificate).toBe("unknown");
    expect(progress.firstIncomplete).toBe("admin");
  });

  it("every step is done when the facts say so", () => {
    const progress = evaluate(ALL_DONE);
    expect(progress.complete).toBe(true);
    expect(progress.doneCount).toBe(8);
    expect(progress.firstIncomplete).toBeNull();
  });

  it("partial facts leave the right steps open", () => {
    const facts = setupFacts(
      inputs({
        trustedInBrowsers: false,
        // A password without an email is not a usable web login.
        session: { person_id: "A", role: "admin", has_password: true },
        people: [person("A", "admin"), person("T", "technician", { phone: { revoked_at: 4 } })],
        plant: plant("  "),
        workOrders: [order("W", TITLE, "in_progress")],
        backups: { last_snapshot_at: 9 },
      }),
    );
    const progress = evaluate(facts);
    expect(progress.states.certificate).toBe("todo");
    expect(progress.states.admin).toBe("todo");
    expect(progress.states.plant).toBe("todo");
    expect(progress.states.people).toBe("todo");
    expect(progress.states.phones).toBe("todo"); // a revoked phone does not count
    expect(progress.states.first_task).toBe("todo");
    expect(progress.states.backup).toBe("todo"); // a snapshot alone is not the finished setup
    expect(progress.firstIncomplete).toBe("certificate");
  });

  it("steps have a stable order and neighbours", () => {
    expect(SETUP_STEPS.map(stepNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(stepBefore("server")).toBeNull();
    expect(stepAfter("server")).toBe("certificate");
    expect(stepAfter("backup")).toBeNull();
  });
});

describe("evaluate: one rule per step", () => {
  const broken: Record<SetupStep, Partial<SetupFacts>> = {
    server: { serverRunning: false },
    certificate: { trustedInBrowsers: false },
    admin: { adminHasPassword: false },
    plant: { orgName: SEED_ORG_NAME },
    people: { hasTechnician: false },
    phones: { technicianPhoneConnected: false },
    first_task: { firstTaskStatus: "in_progress" },
    backup: { setupCompletedAt: null },
  };

  for (const step of SETUP_STEPS) {
    it(`${step} turns todo with its own fact broken, and nothing else changes`, () => {
      const progress = evaluate({ ...ALL_DONE, ...broken[step] });
      expect(progress.states[step]).toBe("todo");
      expect(progress.doneCount).toBe(7);
      expect(progress.firstIncomplete).toBe(step);
    });
  }

  it("the administrator needs a password and an email, not either", () => {
    expect(evaluate({ ...ALL_DONE, adminEmail: null }).states.admin).toBe("todo");
    expect(evaluate({ ...ALL_DONE, adminEmail: "   " }).states.admin).toBe("todo");
    expect(evaluate({ ...ALL_DONE, adminHasPassword: false }).states.admin).toBe("todo");
  });

  it("the plant step is done once the org is named, whatever it is called", () => {
    expect(evaluate({ ...ALL_DONE, orgName: null }).states.plant).toBe("todo");
    expect(evaluate({ ...ALL_DONE, orgName: "  " }).states.plant).toBe("todo");
    expect(evaluate({ ...ALL_DONE, orgName: "Acme" }).states.plant).toBe("done");
  });

  it("people need both a manager and a technician", () => {
    expect(evaluate({ ...ALL_DONE, hasManager: false }).states.people).toBe("todo");
    expect(evaluate({ ...ALL_DONE, hasTechnician: false }).states.people).toBe("todo");
  });

  it("a task that is done or closed finishes the first-task step; on hold does not", () => {
    for (const status of ["done", "closed"] as const) {
      expect(evaluate({ ...ALL_DONE, firstTaskStatus: status }).states.first_task).toBe("done");
    }
    for (const status of ["open", "in_progress", "on_hold", null] as const) {
      expect(evaluate({ ...ALL_DONE, firstTaskStatus: status }).states.first_task).toBe("todo");
    }
  });

  it("the backup step needs the snapshot and the stamp together", () => {
    expect(evaluate({ ...ALL_DONE, hasSnapshot: false }).states.backup).toBe("todo");
    expect(evaluate({ ...ALL_DONE, setupCompletedAt: null }).states.backup).toBe("todo");
  });

  it("the certificate step is unknown while the native-roots check says nothing", () => {
    expect(evaluate({ ...ALL_DONE, trustedInBrowsers: null }).states.certificate).toBe("unknown");
    // Unknown is not done: the checklist is not complete, but it is not asking for anything either.
    const progress = evaluate({ ...ALL_DONE, trustedInBrowsers: null });
    expect(progress.complete).toBe(false);
    expect(progress.doneCount).toBe(7);
    expect(progress.firstIncomplete).toBeNull();
  });

  describe("the certificate step from the native-roots check (trusted_in_os), through the facts", () => {
    /** A plant that is finished in every other step, so the OS trust is the only thing that varies. */
    function finished(trustedInBrowsers: boolean | null): SetupInputs {
      return inputs({
        trustedInBrowsers,
        session: { person_id: "A", role: "admin", has_password: true },
        people: [
          person("A", "admin", { email: "ann@plant.example" }),
          person("M", "manager"),
          person("T", "technician", { phone: true }),
        ],
        plant: plant("Acme Plastics", { completedAt: 5 }),
        workOrders: [order("W", TITLE, "done")],
        backups: { last_snapshot_at: 7 },
      });
    }

    it("true: the system store accepts the server, the step is done and the setup is 8 of 8", () => {
      const progress = evaluate(setupFacts(finished(true)));
      expect(progress.states.certificate).toBe("done");
      expect(progress.doneCount).toBe(8);
      expect(progress.complete).toBe(true);
      expect(progress.firstIncomplete).toBeNull();
    });

    it("false: a certificate error is a task, 7 of 8, and the assistant resumes there", () => {
      const progress = evaluate(setupFacts(finished(false)));
      expect(progress.states.certificate).toBe("todo");
      expect(progress.doneCount).toBe(7);
      expect(progress.complete).toBe(false);
      expect(progress.firstIncomplete).toBe("certificate");
    });

    it("null: not checked is 7 of 8 and the assistant skips the step", () => {
      const progress = evaluate(setupFacts(finished(null)));
      expect(progress.states.certificate).toBe("unknown");
      expect(progress.doneCount).toBe(7);
      expect(progress.complete).toBe(false);
      expect(progress.firstIncomplete).toBeNull();
      // With a later step open, the first incomplete one is that step, not the unchecked certificate.
      const only = [person("A", "admin", { email: "ann@plant.example" })];
      const open = evaluate(setupFacts({ ...finished(null), people: only }));
      expect(open.firstIncomplete).toBe("people");
    });

    it("false comes before the later open steps, true and null do not", () => {
      const open = (trusted: boolean | null) =>
        evaluate(setupFacts(inputs({ trustedInBrowsers: trusted }))).firstIncomplete;
      expect(open(false)).toBe("certificate");
      expect(open(true)).toBe("admin");
      expect(open(null)).toBe("admin");
    });
  });

  it("no facts at all: every step is open, the lamp step first", () => {
    const progress = evaluate(NO_FACTS);
    expect(progress.doneCount).toBe(0);
    expect(progress.firstIncomplete).toBe("server");
  });
});

describe("setupFacts: from the admin API's answers", () => {
  it("reads the administrator from the session, the rest from the lists", () => {
    const facts = setupFacts(
      inputs({
        session: { person_id: "A", role: "admin", has_password: true },
        people: [
          person("A", "admin", { email: "ann@plant.example" }),
          person("M", "manager", { email: "max@plant.example" }),
          person("T", "technician", { phone: true }),
        ],
        plant: plant("Acme Plastics", { siteName: "Main plant", completedAt: 5 }),
        workOrders: [order("W", TITLE, "done")],
        backups: { last_snapshot_at: 7 },
        trustedInBrowsers: true,
      }),
    );
    expect(facts).toEqual({ ...ALL_DONE, firstTaskStatus: "done" });
    expect(evaluate(facts).complete).toBe(true);
  });

  it("falls back to the people list for the password, and to nothing without answers", () => {
    const fromList = setupFacts(
      inputs({
        session: null,
        people: [person("A", "admin", { has_password: true })],
      }),
    );
    // Without a session the app does not know which row is its own: no administrator facts.
    expect(fromList.adminHasPassword).toBe(false);
    const empty = setupFacts(
      inputs({ session: null, people: null, plant: null, workOrders: null, backups: null }),
    );
    expect(empty).toEqual({ ...NO_FACTS, serverRunning: true });
  });

  it("ignores a person's phone that was revoked or forgotten", () => {
    for (const phone of [{ revoked_at: 4 }, { forgotten_at: 4 }, { kind: "browser" }]) {
      const facts = setupFacts(inputs({ people: [person("T", "technician", { phone })] }));
      expect(facts.hasTechnician).toBe(true);
      expect(facts.technicianPhoneConnected).toBe(false);
    }
  });

  it("counts a phone of the technician only, not of the manager", () => {
    const facts = setupFacts(inputs({ people: [person("M", "manager", { phone: true })] }));
    expect(facts.hasManager).toBe(true);
    expect(facts.technicianPhoneConnected).toBe(false);
  });

  it("an unknown task status from a newer server is not a finished task", () => {
    const facts = setupFacts(inputs({ workOrders: [order("W", TITLE, "archived")] }));
    expect(facts.firstTaskStatus).toBeNull();
  });
});

describe("pickFirstTask", () => {
  // `GET /api/admin/work-orders` is newest first.
  const newer = order("W2", TITLE, "open", 20);
  const older = order("W1", TITLE, "done", 10);
  const other = order("W3", "Grease the press", "open", 30);

  it("takes the remembered task, even when its title was edited", () => {
    const edited = order("W9", "Something else", "in_progress", 5);
    expect(pickFirstTask([other, newer, older, edited], "W9", TITLE)?.work_order_id).toBe("W9");
  });

  it("without an id, takes the oldest work order with the assistant's title", () => {
    expect(pickFirstTask([other, newer, older], null, TITLE)?.work_order_id).toBe("W1");
  });

  it("falls back to the title when the remembered task is gone", () => {
    expect(pickFirstTask([other, newer], "GONE", TITLE)?.work_order_id).toBe("W2");
    expect(pickFirstTask([other], null, TITLE)).toBeNull();
  });
});

describe("the first task and the time zones", () => {
  it("the first task has a title the technician can read", () => {
    expect(firstTaskTitle()).toBe("Check in from your phone");
    expect(firstTaskDescription()).toContain("Press Start, then Done");
  });

  it("time zones: the engine's list plus the required ones, once each, sorted", () => {
    expect(timeZoneOptions(["Europe/Paris", "America/Chicago"], "UTC", "Europe/Paris", "")).toEqual(
      ["America/Chicago", "Europe/Paris", "UTC"],
    );
  });
});

describe("the forms' checks", () => {
  it("looksLikeEmail wants a login the server accepts", () => {
    expect(looksLikeEmail("ann@plant.example")).toBe(true);
    expect(looksLikeEmail(" ann@plant.example ")).toBe(true);
    expect(looksLikeEmail("ann@plant")).toBe(false);
    expect(looksLikeEmail("ann plant@x.example")).toBe(false);
    expect(looksLikeEmail("@plant.example")).toBe(false);
    expect(looksLikeEmail("")).toBe(false);
  });

  it("passwordProblem follows the server's policy", () => {
    expect(passwordProblem("short", "short")).toBe("too_short");
    expect(passwordProblem("a".repeat(201), "a".repeat(201))).toBe("too_long");
    expect(passwordProblem("long enough", "long enough!")).toBe("differs");
    expect(passwordProblem("long enough", "long enough")).toBeNull();
  });

  it("an invite is worth showing again with more than a minute left", () => {
    expect(inviteUsable(200_000, 100_000)).toBe(true);
    expect(inviteUsable(150_000, 100_000)).toBe(false);
    expect(inviteUsable(50_000, 100_000)).toBe(false);
  });

  it("setupErrorText puts the shell's codes into words", () => {
    expect(setupErrorText("transport: connection refused")).toBe(
      "The server could not be reached. Check the lamp and try again.",
    );
    expect(setupErrorText("password_too_short")).toBe("The password needs at least 8 characters.");
    expect(setupErrorText("rejected: not_allowed")).toBe(
      "The server refused the change (not_allowed).",
    );
    expect(setupErrorText("rejected")).toBe("The server refused the change.");
    expect(setupErrorText("own_password")).toContain("My security");
    expect(setupErrorText("http_500")).toBe("The server answered with an error (http_500).");
    // The settings of the Status tab (W4).
    expect(setupErrorText("not_authorized")).toContain("did not ask for a password");
    expect(setupErrorText("port_invalid")).toBe("The port must be a whole number from 1 to 65535.");
    expect(setupErrorText("autostart_locked")).toBe("Not available in a development build.");
    expect(setupErrorText("autostart_failed: access denied")).toBe(
      "The desktop did not let this app change whether it starts at sign-in (access denied).",
    );
    expect(setupErrorText("autostart_failed")).toBe(
      "The desktop did not let this app change whether it starts at sign-in.",
    );
    // Forgetting the old server (contracts §134).
    expect(setupErrorText("not_applicable")).toBe(
      "There is nothing to forget: the server is the one this app was set up with.",
    );
    expect(setupErrorText("forget_failed: access denied")).toBe(
      "The old server could not be forgotten (access denied).",
    );
    expect(setupErrorText("forget_failed")).toBe("The old server could not be forgotten.");
  });
});
