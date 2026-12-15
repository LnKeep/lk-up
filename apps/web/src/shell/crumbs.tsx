// The ancestors of the open page, for pages whose parent is a record (contracts §182.2): an asset's
// location path, a meter's machine. A page calls `useCrumbs` with them, root first; the shell reads
// them for the desktop's breadcrumb line (§182.4) and the phone's «‹ Parent» (§182.3). Pages whose
// parent is fixed by the route (`shell/parents.ts`) do not call it.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export interface Crumb {
  label: string;
  to: string;
}

type Chain = readonly Crumb[] | null;

const ChainContext = createContext<Chain>(null);
/** Null outside the shell: a page rendered alone (a unit test, the station) calls a no-op. */
const SetChainContext = createContext<((chain: Chain) => void) | null>(null);

/** The chain as a string: labels and paths, so an equal chain is the same chain (no render loop). */
function chainSignature(chain: Chain): string | null {
  if (chain === null || chain.length === 0) return null;
  return JSON.stringify(chain.map((crumb) => [crumb.label, crumb.to]));
}

function parseChain(signature: string): readonly Crumb[] {
  return (JSON.parse(signature) as Array<[string, string]>).map(([label, to]) => ({ label, to }));
}

/** Keeps the chain a page gave; the signature decides whether a new one replaces it. */
export function CrumbsProvider({ children }: { children: ReactNode }) {
  const [signature, setSignature] = useState<string | null>(null);
  const set = useCallback((chain: Chain) => setSignature(chainSignature(chain)), []);
  const chain = useMemo<Chain>(
    () => (signature === null ? null : parseChain(signature)),
    [signature],
  );
  return (
    <SetChainContext.Provider value={set}>
      <ChainContext.Provider value={chain}>{children}</ChainContext.Provider>
    </SetChainContext.Provider>
  );
}

/**
 * Gives the shell this page's ancestors, root first (the page itself is the header's title). Null
 * or empty means the route's own parent. Dropped when the page unmounts; outside the shell a no-op.
 */
export function useCrumbs(crumbs: readonly Crumb[] | null): void {
  const set = useContext(SetChainContext);
  const signature = chainSignature(crumbs);
  useEffect(() => {
    if (!set || signature === null) return;
    set(parseChain(signature));
    return () => set(null);
  }, [set, signature]);
}

/** What the open page gave through `useCrumbs`, or null (the shell reads it). */
export function useCrumbChain(): Chain {
  return useContext(ChainContext);
}
