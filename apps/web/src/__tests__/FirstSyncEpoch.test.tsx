// "Waiting for the first sync" across a server restore (contracts §45 item 2, §31): a new epoch
// empties the replica for a moment (no epoch on the node until the bootstrap lands). That is not a
// first sync — an open page must stay mounted, or the Server page loses its "Restored from …" note.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFirstSyncPending } from "../sync/first-sync.ts";

const view = vi.hoisted(() => ({
  node: { epoch: null as string | null },
  ready: true,
  signedIn: true,
}));

vi.mock("../sync/context.tsx", () => ({
  useSync: () => ({ ready: view.ready, error: null, signedIn: view.signedIn, node: view.node }),
}));

function Probe() {
  return <p data-testid="probe">{useFirstSyncPending() ? "waiting" : "page"}</p>;
}

describe("useFirstSyncPending across an epoch change", () => {
  beforeEach(() => {
    view.node = { epoch: null };
    view.ready = true;
    view.signedIn = true;
  });

  it("waits on a node that never synced, not after it held an epoch once", () => {
    const { rerender } = render(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("waiting");

    view.node.epoch = "EPOCH-1"; // the first bootstrap landed
    rerender(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("page");

    view.node.epoch = null; // a restore on the server: the replica is emptied, the bootstrap not back
    rerender(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("page");

    view.node.epoch = "EPOCH-2";
    rerender(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("page");
  });

  it("a different node (a new database after a sign-out wipe) waits again", () => {
    view.node = { epoch: "EPOCH-1" };
    const { rerender } = render(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("page");
    view.node = { epoch: null };
    rerender(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("waiting");
  });

  it("never waits before the runtime is ready or while nobody is signed in", () => {
    view.ready = false;
    const { rerender } = render(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("page");
    view.ready = true;
    view.signedIn = false;
    rerender(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("page");
  });
});
