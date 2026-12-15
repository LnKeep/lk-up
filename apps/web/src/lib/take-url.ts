// An object URL for a voice take that a form keeps until it is sent (contracts §165.6, §166.3): made
// when the take changes, revoked when it changes again or the form goes.

import { useEffect, useState } from "react";

export function useTakeUrl(take: Blob | null): string | null {
  const [made, setMade] = useState<{ take: Blob; url: string } | null>(null);
  useEffect(() => {
    if (!take || typeof URL.createObjectURL !== "function") {
      setMade(null);
      return;
    }
    const url = URL.createObjectURL(take);
    setMade({ take, url });
    return () => URL.revokeObjectURL(url);
  }, [take]);
  return made && made.take === take ? made.url : null;
}
