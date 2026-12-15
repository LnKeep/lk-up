# Architecture Decision Records

An ADR captures one significant, hard-to-reverse decision: what problem it
solves, what we decided, what it costs, and what we considered and rejected.
It is not a design doc or a spec — `docs/PLAN.md` is the spec. An ADR exists
so a future contributor (including a future us) can see *why* a decision was
made without re-deriving it.

## When to write one

Write an ADR for a decision that is expensive to reverse and affects more
than one package: choice of language, runtime, database, sync engine,
protocol, or a rule that constrains every future feature (e.g. "no HTTP by
default"). Do not write one for an implementation detail that a normal code
review can revisit.

## Numbering

ADRs are numbered sequentially, `ADR-001`, `ADR-002`, ... Numbers are never
reused, even if an ADR is superseded. `ADR-000-template.md` is the template,
not a real record — it keeps the sort order stable at the top of the
directory.

## Status

- **Proposed** — written, decision not yet final.
- **Accepted** — the decision is in force.
- **Superseded by ADR-NNN** — replaced by a later ADR; keep the old file,
  do not delete or rewrite history. The new ADR should link back.

## Language

- The **title** (the `# ADR-NNN: ...` heading and the index entry below) is
  always in English, so the directory is scannable without translation.
- The **body** may be in Russian for decisions that are primarily owner-facing
  (business, pricing, licensing). Decisions aimed at contributors — stack,
  protocols, code-level architecture — should be written in English, since
  that is who reads them. This mirrors the language rule in `CLAUDE.md`.

## Index

| # | Title | Status | Track |
|---|---|---|---|
| [ADR-001](./ADR-001-stack.md) | Technology stack | Accepted | G |
| [ADR-002](./ADR-002-sync-engine.md) | Sync engine — own operation log vs ready-made engines | Accepted (2026-09-25, phase-1 stand) | E |

ADR-002 records the phase 1 spike (Replicache, PowerSync, ElectricSQL, Triplit vs an own
engine, plan 5.1) and its recommendation; the owner confirms it before it becomes Accepted.