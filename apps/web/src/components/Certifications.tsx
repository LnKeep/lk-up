// A person's certificates (contracts §87.1, §87.2): the list on the person page (Settings → People
// → a person) and on `/certificates/:personId` (My certificates for the person themselves, the
// target of a `certification_expiring` notification). Each certificate shows its skill, whether it
// is valid, expires soon (30 days) or has expired, its last valid day, the note and its scans
// (`attachment_link { entity: "person_certification" }`). The managers and admins of a site the
// person belongs to add, change and remove certificates and attach scans (the matrix's rule);
// the person reads their own. Every change is one op through the sync queue, offline too.

import { Trans, useLingui } from "@lingui/react/macro";
import { CERTIFICATION_NOTE_MAX, type CertificationInsert } from "@lkup/schema";
import { Button, Dialog, Field, Input, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type ChangeEvent, type FormEvent, useId, useMemo, useRef, useState } from "react";
import { BlobTooLargeError, useAttach, useBlobSrc } from "../lib/blobs.ts";
import {
  bestCertification,
  type CertRow,
  type CertState,
  certState,
  formatCalendarDate,
  mayWriteCertsOf,
  type SkillData,
  skillsInScope,
  todayIn,
  useCertifications,
  usePersonSites,
  useSkills,
} from "../lib/skills.ts";
import { useSync } from "../sync/context.tsx";
import { useActor, usePendingKeys, useReplica } from "../sync/replica.ts";
import "./skills.css";
import { onlyWithModule } from "./ModuleOnly.tsx";

/** The scans of each certification id (live attachment links), oldest first. */
function useScans(): Map<string, Array<{ id: string; sha: string; kind: string }>> {
  // Append-only rows (not editable states): live = not retracted and not a correction.
  const links = useReplica("attachment_link");
  return useMemo(() => {
    const out = new Map<string, Array<{ id: string; sha: string; kind: string }>>();
    for (const l of links) {
      if (l.cls !== "row" || l.retracted_by !== null || l.fields.retracts != null) continue;
      if (l.fields.entity !== "person_certification") continue;
      const owner = l.fields.entity_id;
      const sha = l.fields.blob_sha;
      if (typeof owner !== "string" || typeof sha !== "string") continue;
      const list = out.get(owner) ?? [];
      list.push({ id: l.entity_id, sha, kind: String(l.fields.kind ?? "other") });
      out.set(owner, list);
    }
    return out;
  }, [links]);
}

/** «Valid», «Expires soon», «Expired» with the matching lamp. */
function CertBadge({ state }: { state: CertState }) {
  const { t } = useLingui();
  const tone = state === "expired" ? "stop" : state === "expiring" ? "warn" : "run";
  const text = state === "expired" ? t`Expired` : state === "expiring" ? t`Expires soon` : t`Valid`;
  return (
    <StatusBadge tone={tone} data-testid="cert-state">
      {text}
    </StatusBadge>
  );
}

function ScanLink({ sha, n }: { sha: string; n: number }) {
  const { t } = useLingui();
  const src = useBlobSrc(sha);
  const label = t`Scan ${n}`;
  return src ? (
    <a href={src} target="_blank" rel="noreferrer" data-testid="cert-scan">
      {label}
    </a>
  ) : (
    <span className="ui-muted" data-testid="cert-scan">
      {t`${label} (uploads when online)`}
    </span>
  );
}

/** The certificates of `personId`, with the add / edit / remove / scan actions where allowed. */
function CertificationsSectionBody({ personId }: { personId: string }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const personSites = usePersonSites();
  const skills = useSkills();
  const all = useCertifications();
  const scans = useScans();
  const pending = usePendingKeys();
  const attach = useAttach();
  const today = todayIn(null);
  const may = mayWriteCertsOf(actor, personId, personSites);
  const [editing, setEditing] = useState<CertRow | "new" | null>(null);
  const [deleting, setDeleting] = useState<CertRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileFor = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileId = useId();

  const certs = useMemo(
    () =>
      all
        .filter((c) => c.person_id === personId && !c.deleted)
        .sort((a, b) => {
          const an = skills.byId.get(a.skill_id)?.name ?? a.skill_id;
          const bn = skills.byId.get(b.skill_id)?.name ?? b.skill_id;
          return (
            an.localeCompare(bn) ||
            (b.valid_until ?? "9999-12-31").localeCompare(a.valid_until ?? "9999-12-31")
          );
        }),
    [all, personId, skills],
  );
  const skillName = (id: string) => {
    const skill = skills.byId.get(id);
    const name = skill?.name ?? t`Unknown skill`;
    return skill?.deleted ? t`${name} (removed)` : name;
  };

  async function remove(cert: CertRow): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "person_certification",
        entity_id: cert.id,
        kind: "delete",
        payload: {},
      });
      setDeleting(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function onScan(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    const certId = fileFor.current;
    if (!file || !certId) return;
    setBusy(true);
    setError(null);
    try {
      await attach({
        entity: "person_certification",
        entity_id: certId,
        kind: file.type.startsWith("image/") ? "photo" : "document",
        file,
      });
    } catch (e) {
      setError(
        e instanceof BlobTooLargeError ? e.message : e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  const deletingName = deleting ? skillName(deleting.skill_id) : "";
  return (
    <div className="certs" data-testid="certifications">
      {certs.length === 0 ? (
        <p className="ui-muted" data-testid="certs-empty">
          {t`No certificates yet.`}
        </p>
      ) : (
        <ul className="certs__list">
          {certs.map((c) => {
            const until = c.valid_until ? formatCalendarDate(c.valid_until, i18n.locale) : null;
            const own = scans.get(c.id) ?? [];
            return (
              <li key={c.id} className="certs__item" data-testid="cert">
                <div className="certs__head">
                  <span className="certs__skill" data-testid="cert-skill">
                    {skillName(c.skill_id)}
                  </span>
                  <CertBadge state={certState(c.valid_until, today)} />
                  {pending.has(`person_certification/${c.id}`) ? (
                    <span className="ui-muted">{t`Not synced yet`}</span>
                  ) : null}
                </div>
                <span className="certs__meta" data-testid="cert-until">
                  {until ? t`Valid until ${until}` : t`Does not expire`}
                </span>
                {c.note ? <span className="certs__meta">{c.note}</span> : null}
                {own.length > 0 ? (
                  <span className="certs__scans">
                    {own.map((s, i) => (
                      <ScanLink key={s.id} sha={s.sha} n={i + 1} />
                    ))}
                  </span>
                ) : null}
                {may ? (
                  <span className="certs__actions">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      onClick={() => setEditing(c)}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      data-testid="cert-add-scan"
                      onClick={() => {
                        fileFor.current = c.id;
                        fileInput.current?.click();
                      }}
                    >
                      <Trans>Add a scan</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => setDeleting(c)}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {may ? (
        <input
          ref={fileInput}
          id={fileId}
          type="file"
          accept="image/*,application/pdf"
          className="ui-visually-hidden"
          onChange={(e) => void onScan(e)}
          disabled={busy}
          data-testid="cert-scan-input"
        />
      ) : null}
      {may && editing === null ? (
        <p className="settings__form-actions">
          <Button data-testid="cert-new" disabled={busy} onClick={() => setEditing("new")}>
            <Trans>Add a certificate</Trans>
          </Button>
        </p>
      ) : null}
      {may && editing !== null ? (
        <CertificationForm
          key={editing === "new" ? "new" : editing.id}
          personId={personId}
          cert={editing === "new" ? null : editing}
          skills={skills}
          personSites={personSites(personId)}
          onDone={() => setEditing(null)}
        />
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      {deleting ? (
        <Dialog
          title={t`Remove the ${deletingName} certificate?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="cert-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(deleting)}>
                <Trans>Remove</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Work orders that require this skill will warn when this person is assigned, unless
              another certificate of theirs covers it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

/** Add or change one certificate: the skill, the last valid day (empty = never ends), a note. */
function CertificationForm({
  personId,
  cert,
  skills,
  personSites,
  onDone,
}: {
  personId: string;
  cert: CertRow | null;
  skills: SkillData;
  /** The person's sites: their skills and the organization's are offered. */
  personSites: readonly string[];
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { skill: useId(), until: useId(), note: useId() };
  const options = useMemo(() => {
    const seen = new Map<string, { id: string; name: string }>();
    for (const s of skillsInScope(skills.live, null)) seen.set(s.id, s);
    for (const site of personSites) {
      for (const s of skillsInScope(skills.live, site)) seen.set(s.id, s);
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [skills, personSites]);
  const [skill, setSkill] = useState(cert?.skill_id ?? options[0]?.id ?? "");
  const [until, setUntil] = useState(cert?.valid_until ?? "");
  const [note, setNote] = useState(cert?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (skill === "") {
      setFailure(t`Choose a skill. Managers add skills in Settings → Skills.`);
      return;
    }
    if (until !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(until)) {
      setFailure(t`Enter the last valid day as a date.`);
      return;
    }
    const cleanNote = note.trim() === "" ? null : note.trim();
    setBusy(true);
    setFailure(null);
    try {
      if (cert === null) {
        const payload: Omit<CertificationInsert, "id" | "created_at" | "updated_at"> = {
          person_id: personId,
          skill_id: skill,
          valid_until: until === "" ? null : until,
          note: cleanNote,
        };
        await sync.write({ entity: "person_certification", kind: "create", payload });
      } else {
        const patch: Record<string, unknown> = {};
        if (skill !== cert.skill_id) patch.skill_id = skill;
        if ((until || null) !== cert.valid_until) patch.valid_until = until || null;
        if (cleanNote !== cert.note) patch.note = cleanNote;
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "person_certification",
            entity_id: cert.id,
            kind: "update",
            payload: patch,
          });
        }
      }
      onDone();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const kept = cert && !options.some((o) => o.id === cert.skill_id) ? cert.skill_id : null;
  return (
    <form
      className="settings__form settings__panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={cert ? t`Edit certificate` : t`New certificate`}
      data-testid="cert-form"
    >
      <h3 className="settings__subtitle">{cert ? t`Edit certificate` : t`New certificate`}</h3>
      <Field label={t`Skill`} htmlFor={ids.skill}>
        <Select
          id={ids.skill}
          value={skill}
          disabled={busy}
          data-testid="cert-skill-select"
          onChange={(e) => {
            setSkill(e.target.value);
            setFailure(null);
          }}
        >
          {options.length === 0 && !kept ? <option value="">{t`No skills yet`}</option> : null}
          {kept ? (
            <option value={kept}>{skills.byId.get(kept)?.name ?? t`Unknown skill`}</option>
          ) : null}
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Valid until`}
        htmlFor={ids.until}
        optional={t`optional`}
        hint={t`The last day it is valid. Empty: it does not expire.`}
      >
        <Input
          id={ids.until}
          type="date"
          value={until}
          disabled={busy}
          data-testid="cert-until-input"
          onChange={(e) => {
            setUntil(e.target.value);
            setFailure(null);
          }}
        />
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Textarea
          id={ids.note}
          rows={2}
          value={note}
          maxLength={CERTIFICATION_NOTE_MAX}
          disabled={busy}
          placeholder={t`e.g. card number, issued by`}
          data-testid="cert-note"
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      {failure ? (
        <p className="ui-field__error" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="cert-save">
          {cert ? t`Save certificate` : t`Add certificate`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

/**
 * Each person's skills as the People list shows them (contracts §87.2): per skill the deciding
 * certificate (`bestCertification`) with its state on `today`, by skill name.
 */
export function usePeopleSkills(): ReadonlyMap<
  string,
  ReadonlyArray<{ skill: string; state: CertState; until: string | null }>
> {
  const certs = useCertifications();
  const skills = useSkills();
  const today = todayIn(null);
  return useMemo(() => {
    const out = new Map<string, Array<{ skill: string; state: CertState; until: string | null }>>();
    const pairs = new Set<string>();
    for (const c of certs) {
      if (c.deleted) continue;
      const skill = skills.byId.get(c.skill_id);
      if (!skill || skill.deleted) continue;
      const key = `${c.person_id}|${c.skill_id}`;
      if (pairs.has(key)) continue;
      pairs.add(key);
      const best = bestCertification(certs, c.person_id, c.skill_id);
      if (!best) continue;
      const list = out.get(c.person_id) ?? [];
      list.push({
        skill: skill.name,
        state: certState(best.valid_until, today),
        until: best.valid_until,
      });
      out.set(c.person_id, list);
    }
    for (const list of out.values()) list.sort((a, b) => a.skill.localeCompare(b.skill));
    return out;
  }, [certs, skills, today]);
}

/** The People list's Skills cell: «Forklift · Welding (expired)», the state in words. */
export function PersonSkillsCell({
  skills,
}: {
  skills: ReadonlyArray<{ skill: string; state: CertState; until: string | null }> | undefined;
}) {
  const { t, i18n } = useLingui();
  if (!skills || skills.length === 0) return <span className="ui-muted">—</span>;
  return (
    <span className="people__skills" data-testid="person-skills">
      {skills.map((s) => {
        const name = s.skill;
        const until = s.until ? formatCalendarDate(s.until, i18n.locale) : "";
        const text =
          s.state === "expired"
            ? t`${name} (expired ${until})`
            : s.state === "expiring"
              ? t`${name} (until ${until})`
              : name;
        const tone = s.state === "expired" ? "stop" : s.state === "expiring" ? "warn" : "neutral";
        return (
          <StatusBadge key={name} tone={tone}>
            {text}
          </StatusBadge>
        );
      })}
    </span>
  );
}

/** Contracts §95.1: only while the certifications module is on. */
export const CertificationsSection = onlyWithModule("certifications", CertificationsSectionBody);
