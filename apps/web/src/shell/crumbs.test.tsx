import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { type Crumb, CrumbsProvider, useCrumbChain, useCrumbs } from "./crumbs.tsx";

afterEach(cleanup);

let reads = 0;

/** What the shell reads: the chain as text, and how many times it was handed a new object. */
function Shellish() {
  const chain = useCrumbChain();
  reads += 1;
  return (
    <p data-testid="chain">
      {chain === null ? "none" : chain.map((c) => `${c.label}=${c.to}`).join(" > ")}
    </p>
  );
}

function Page({ crumbs }: { crumbs: readonly Crumb[] | null }) {
  useCrumbs(crumbs);
  return <h1>Page</h1>;
}

const ASSETS: Crumb = { label: "Assets", to: "/assets" };
const HALL: Crumb = { label: "Hall A", to: "/locations/1" };

describe("useCrumbs (contracts §182.2)", () => {
  it("gives the shell the chain the page named, root first", () => {
    render(
      <CrumbsProvider>
        <Shellish />
        <Page crumbs={[ASSETS, HALL]} />
      </CrumbsProvider>,
    );
    expect(screen.getByTestId("chain").textContent).toBe("Assets=/assets > Hall A=/locations/1");
  });

  it("null or empty means the route's own parent: no chain", () => {
    render(
      <CrumbsProvider>
        <Shellish />
        <Page crumbs={null} />
      </CrumbsProvider>,
    );
    expect(screen.getByTestId("chain").textContent).toBe("none");
    cleanup();
    render(
      <CrumbsProvider>
        <Shellish />
        <Page crumbs={[]} />
      </CrumbsProvider>,
    );
    expect(screen.getByTestId("chain").textContent).toBe("none");
  });

  it("drops the chain when the page unmounts", () => {
    function App() {
      const [open, setOpen] = useState(true);
      return (
        <CrumbsProvider>
          <Shellish />
          {open ? <Page crumbs={[ASSETS]} /> : null}
          <button type="button" onClick={() => setOpen(false)}>
            leave
          </button>
        </CrumbsProvider>
      );
    }
    render(<App />);
    expect(screen.getByTestId("chain").textContent).toBe("Assets=/assets");
    act(() => screen.getByRole("button", { name: "leave" }).click());
    expect(screen.getByTestId("chain").textContent).toBe("none");
  });

  it("an equal chain in a new array is the same chain: no render loop, no new object", () => {
    let seen: readonly Crumb[] | null = null;
    function Spy() {
      seen = useCrumbChain();
      return null;
    }
    function App() {
      const [n, setN] = useState(0);
      return (
        <CrumbsProvider>
          <Spy />
          <Shellish />
          <Page crumbs={[{ ...ASSETS }, { ...HALL }]} />
          <button type="button" onClick={() => setN(n + 1)}>
            again {n}
          </button>
        </CrumbsProvider>
      );
    }
    render(<App />);
    const first = seen;
    reads = 0;
    act(() => screen.getByRole("button", { name: "again 0" }).click());
    act(() => screen.getByRole("button", { name: "again 1" }).click());
    expect(seen).toBe(first);
    expect(screen.getByTestId("chain").textContent).toBe("Assets=/assets > Hall A=/locations/1");
    // The provider's own state did not change, so only the re-rendering parent renders the probe.
    expect(reads).toBeLessThanOrEqual(2);
  });

  it("a new chain replaces the old one", () => {
    function App() {
      const [crumbs, setCrumbs] = useState<readonly Crumb[]>([ASSETS]);
      return (
        <CrumbsProvider>
          <Shellish />
          <Page crumbs={crumbs} />
          <button type="button" onClick={() => setCrumbs([ASSETS, HALL])}>
            deeper
          </button>
        </CrumbsProvider>
      );
    }
    render(<App />);
    act(() => screen.getByRole("button", { name: "deeper" }).click());
    expect(screen.getByTestId("chain").textContent).toBe("Assets=/assets > Hall A=/locations/1");
  });

  it("is a no-op outside the shell", () => {
    render(<Page crumbs={[ASSETS]} />);
    expect(screen.getByRole("heading", { name: "Page" })).toBeTruthy();
  });
});
