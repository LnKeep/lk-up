import { EntityStore } from "@lkup/sync";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// Contracts §57: the view shares the replica's records, so a screen that wrote into a record it
// read would write the confirmed replica. Every record is frozen in the web tests: such a write
// throws here instead.
EntityStore.freezeStates = true;

// `findBy*` and `waitFor` give up after 1 s by default; with parallel tracks building on the same
// Mac (load 10+) a sync round in a rig takes longer and the tests failed on the timeout, not on the
// behaviour. A passing test does not wait any longer for this.
configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  try {
    localStorage.clear();
    // Contracts §182.1, §182.3: the paged lists' window and the visit stack live here.
    sessionStorage.clear();
  } catch {
    // jsdom without storage
  }
});
