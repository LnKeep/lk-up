import { defineConfig } from "drizzle-kit";

// `bunx drizzle-kit generate --name <what>` diffs src/tables against migrations/meta and writes
// migrations/<idx>_<what>.sql. Then `bun run db:bundle` embeds the SQL into src/migrations.gen.ts.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/tables/index.ts",
  out: "./migrations",
  strict: true,
  verbose: true,
});
