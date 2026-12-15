// Web build embedded in the compiled binary (Bun only): the generated module imports every file of
// apps/web/dist with `{ type: "file" }`, which Bun turns into `/$bunfs/...` paths inside the executable.
import { embeddedFiles } from "./embedded-web.gen.ts";
import type { WebSource } from "./static.ts";

export function embeddedWebSource(): WebSource | null {
  const count = Object.keys(embeddedFiles).length;
  if (count === 0) {
    return null;
  }
  return {
    kind: "embedded",
    description: `embedded web build (${count} files)`,
    async open(relPath) {
      const path = embeddedFiles[relPath];
      if (path === undefined) {
        return null;
      }
      const file = Bun.file(path);
      return (await file.exists()) ? file : null;
    },
  };
}
