import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button, Field, Input, Lamp, Select } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { HealthState } from "./health.ts";
import {
  canAddPerson,
  canRevoke,
  DEFAULT_ROLE,
  inviteInstructions,
  inviteStamp,
  MAX_NAME_LENGTH,
  nodeKindLabel,
  nodeName,
  nodeStatus,
  peopleErrorText,
  type RevokeResponse,
  ROLES,
  roleLabel,
} from "./people.ts";
import { formatConnectQr, type PlantQr, qrSvg } from "./plant-qr.ts";
import { ErrorText, type InviteIssued } from "./SetupSteps.tsx";
import type { SessionState } from "./session.ts";
import type { AdminNode, AdminPerson } from "./setup-progress.ts";

// The People tab (contracts §129; the Mac's PeopleView.swift): the people with access to the server,
// each with the devices bound to them, "Add person" with a role, "Invite…" for a one-time code with its
// QR, and "Revoke" for a device. The list is the server's (`list_people`): it is read when the tab is
// shown, on "Refresh" and every few seconds while the tab is on screen, never remembered here.

/** How often the list is asked while the tab is on screen. */
const POLL_MS = 15_000;

type View =
  | { kind: "list" }
  | { kind: "add" }
  | { kind: "invite"; personName: string; invite: InviteIssued };

interface PeopleTabProps {
  session: SessionState;
  health: HealthState;
  /** The tab is the one the window shows. */
  active: boolean;
  onGoOverview: () => void;
}

export function PeopleTab({ session, health, active, onGoOverview }: PeopleTabProps) {
  const [people, setPeople] = useState<AdminPerson[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: "list" });
  const [name, setName] = useState("");
  const [role, setRole] = useState(DEFAULT_ROLE);
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [qr, setQr] = useState<PlantQr | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const requestId = useRef(0);
  const paired = session.phase === "paired";
  const green = health.lamp === "green";
  const ready = paired && active && green;

  const load = useCallback(async (): Promise<void> => {
    const id = ++requestId.current;
    setLoading(true);
    try {
      const next = await invoke<AdminPerson[]>("list_people");
      if (id !== requestId.current) return;
      setPeople(next);
      setLoadError(null);
    } catch (failure) {
      if (id !== requestId.current) return;
      setLoadError(peopleErrorText(String(failure)));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  // Ask the server when the tab is shown and every 15 s after; a hidden window waits until it is shown.
  useEffect(() => {
    if (!ready) return;
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, load]);

  // Without a session nothing of the last one stays on screen: neither the list nor an issued code.
  useEffect(() => {
    if (paired) return;
    setPeople(null);
    setView({ kind: "list" });
    setConfirming(null);
  }, [paired]);

  /** Issues a code for the person and shows it with the plant's QR. */
  async function showInvite(personId: string, personName: string): Promise<void> {
    const invite = await invoke<InviteIssued>("person_invite", { person_id: personId });
    setQr(null);
    setQrError(null);
    setView({ kind: "invite", personName, invite });
    invoke<PlantQr>("plant_qr").then(setQr, (failure: unknown) =>
      setQrError(peopleErrorText(String(failure))),
    );
  }

  async function inviteAgain(person: AdminPerson): Promise<void> {
    setError(null);
    setInviting(person.person_id);
    try {
      await showInvite(person.person_id, person.name);
    } catch (failure) {
      setError(peopleErrorText(String(failure)));
    } finally {
      setInviting(null);
    }
  }

  async function addAndInvite(event: FormEvent): Promise<void> {
    event.preventDefault();
    const personName = name.trim();
    if (!canAddPerson(personName)) return;
    setError(null);
    setAdding(true);
    try {
      const personId = await invoke<string>("create_person", {
        name: personName,
        role,
        site_id: null,
        email: null,
      });
      // What was created stays created, also when the invite fails: the person is in the list.
      setName("");
      setRole(DEFAULT_ROLE);
      setView({ kind: "list" });
      void load();
      await showInvite(personId, personName);
    } catch (failure) {
      setError(peopleErrorText(String(failure)));
    } finally {
      setAdding(false);
    }
  }

  async function revoke(nodeId: string): Promise<void> {
    setError(null);
    setRevoking(nodeId);
    try {
      await invoke<RevokeResponse>("revoke_node", { node_id: nodeId });
    } catch (failure) {
      setError(peopleErrorText(String(failure)));
    } finally {
      setRevoking(null);
      setConfirming(null);
    }
    // Also after a refusal: "gone" means the list is behind.
    await load();
  }

  function openAdd(): void {
    setError(null);
    setView({ kind: "add" });
  }

  function closeAdd(): void {
    setError(null);
    setName("");
    setRole(DEFAULT_ROLE);
    setView({ kind: "list" });
  }

  let body: ReactNode;
  if (!paired) {
    body = (
      <div className="win-card">
        <p className="win-line__text">
          <Trans>Pair this PC with the server first.</Trans>
        </p>
        <p className="win-muted">
          <Trans>
            The people come from the server through an administrator session. Enter the
            administrator's invite code on the Overview tab to pair this PC.
          </Trans>
        </p>
        <div className="win-actions">
          <Button variant="primary" onClick={onGoOverview}>
            <Trans>Open Overview</Trans>
          </Button>
        </div>
      </div>
    );
  } else if (view.kind === "invite") {
    body = (
      <InviteCard
        personName={view.personName}
        invite={view.invite}
        qr={qr}
        qrError={qrError}
        onDone={() => setView({ kind: "list" })}
      />
    );
  } else if (view.kind === "add") {
    body = (
      <form
        className="win-card win-people__form"
        onSubmit={(event) => void addAndInvite(event)}
        noValidate
      >
        <h3 className="win-card__title">
          <Trans>Add a person</Trans>
        </h3>
        <Field label={<Trans>Name</Trans>} htmlFor="people-name">
          <Input
            id="people-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t`First and last name`}
            maxLength={MAX_NAME_LENGTH}
            autoComplete="off"
            disabled={adding}
          />
        </Field>
        <Field label={<Trans>Role</Trans>} htmlFor="people-role">
          <Select
            id="people-role"
            value={role}
            onChange={(e) => setRole(ROLES.find((r) => r === e.target.value) ?? DEFAULT_ROLE)}
            disabled={adding}
          >
            {ROLES.map((value) => (
              <option key={value} value={value}>
                {roleLabel(value)}
              </option>
            ))}
          </Select>
        </Field>
        <ErrorText text={error} />
        <div className="win-footer-row">
          <Button onClick={closeAdd} disabled={adding}>
            <Trans>Cancel</Trans>
          </Button>
          <span className="win-spacer" />
          <Button type="submit" variant="primary" disabled={adding || !canAddPerson(name)}>
            <Trans>Add and invite</Trans>
          </Button>
        </div>
      </form>
    );
  } else {
    const now = Date.now();
    body = (
      <>
        <header className="win-people__head">
          <p className="win-people__lead">
            <Trans>
              People with access to this server. Each person signs in on their own phone with a
              one-time invite.
            </Trans>
          </p>
          <Button onClick={() => void load()} disabled={loading}>
            <Trans>Refresh</Trans>
          </Button>
          <Button variant="primary" onClick={openAdd}>
            <Trans>Add person</Trans>
          </Button>
        </header>
        <ErrorText text={error} />
        <ErrorText text={loadError} />
        {people === null ? (
          loadError === null && (
            <p className="win-muted">
              {green ? (
                <Trans>Reading the people from the server…</Trans>
              ) : (
                <Trans>Waiting for the server…</Trans>
              )}
            </p>
          )
        ) : people.length === 0 ? (
          <p className="win-muted">
            <Trans>No people yet.</Trans>
          </p>
        ) : (
          <ul className="win-people__list">
            {people.map((person) => (
              <li key={person.person_id}>
                <PersonCard
                  person={person}
                  ownNodeId={session.node_id}
                  now={now}
                  inviting={inviting === person.person_id}
                  confirming={confirming}
                  revoking={revoking}
                  onInvite={() => void inviteAgain(person)}
                  onAskRevoke={setConfirming}
                  onRevoke={(nodeId) => void revoke(nodeId)}
                />
              </li>
            ))}
          </ul>
        )}
      </>
    );
  }

  return <div className="win-people">{body}</div>;
}

function PersonCard({
  person,
  ownNodeId,
  now,
  inviting,
  confirming,
  revoking,
  onInvite,
  onAskRevoke,
  onRevoke,
}: {
  person: AdminPerson;
  ownNodeId: string | null;
  now: number;
  inviting: boolean;
  /** The node whose "Revoke" was pressed and waits for its confirmation. */
  confirming: string | null;
  revoking: string | null;
  onInvite: () => void;
  onAskRevoke: (nodeId: string | null) => void;
  onRevoke: (nodeId: string) => void;
}) {
  return (
    <article className="win-card">
      <div className="win-person__head">
        <h3 className="win-person__name">{person.name}</h3>
        <span className="win-badge" data-empty={person.role === null}>
          {roleLabel(person.role)}
        </span>
        <span className="win-spacer" />
        <Button size="sm" onClick={onInvite} disabled={inviting}>
          <Trans>Invite…</Trans>
        </Button>
      </div>
      {person.nodes.length === 0 ? (
        <p className="win-muted">
          <Trans>No devices yet</Trans>
        </p>
      ) : (
        <ul className="win-devices">
          {person.nodes.map((node) => (
            <DeviceLine
              key={node.node_id}
              node={node}
              ownNodeId={ownNodeId}
              now={now}
              confirming={confirming === node.node_id}
              revoking={revoking === node.node_id}
              onAskRevoke={onAskRevoke}
              onRevoke={onRevoke}
            />
          ))}
        </ul>
      )}
    </article>
  );
}

function DeviceLine({
  node,
  ownNodeId,
  now,
  confirming,
  revoking,
  onAskRevoke,
  onRevoke,
}: {
  node: AdminNode;
  ownNodeId: string | null;
  now: number;
  confirming: boolean;
  revoking: boolean;
  onAskRevoke: (nodeId: string | null) => void;
  onRevoke: (nodeId: string) => void;
}) {
  const status = nodeStatus(node, ownNodeId, now);
  return (
    <li className="win-device">
      <Lamp state={status.tone} lit={status.lit} />
      <span className="win-device__kind">{nodeKindLabel(node.kind)}</span>
      <span className="win-device__name" title={node.node_id}>
        {nodeName(node)}
      </span>
      <span className="win-device__status" data-kind={status.kind}>
        {status.text}
      </span>
      {canRevoke(node, ownNodeId) &&
        (confirming ? (
          <span className="win-device__actions">
            <Button
              variant="danger"
              size="sm"
              onClick={() => onRevoke(node.node_id)}
              disabled={revoking}
            >
              <Trans>Confirm revoke</Trans>
            </Button>
            <Button size="sm" onClick={() => onAskRevoke(null)} disabled={revoking}>
              <Trans>Cancel</Trans>
            </Button>
          </span>
        ) : (
          <span className="win-device__actions">
            <Button size="sm" onClick={() => onAskRevoke(node.node_id)}>
              <Trans>Revoke</Trans>
            </Button>
          </span>
        ))}
    </li>
  );
}

/** The issued invite: the code in big letters and a QR that also carries the plant's address. */
function InviteCard({
  personName,
  invite,
  qr,
  qrError,
  onDone,
}: {
  personName: string;
  invite: InviteIssued;
  qr: PlantQr | null;
  qrError: string | null;
  onDone: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const qrText = qr === null ? null : formatConnectQr(qr, invite.code);
  const address = qr?.url ?? "";

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy(): Promise<void> {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(invite.code);
      setCopied(true);
    } catch {
      setCopied(false);
      setCopyError(t`Could not copy the code. Select it and press Ctrl+C.`);
    }
  }

  return (
    <section className="win-card win-phone">
      <div className="win-phone__qr">
        {qrText !== null ? (
          // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG is generated locally from the QR text
          <div className="win-qr__image" dangerouslySetInnerHTML={{ __html: qrSvg(qrText) }} />
        ) : (
          <div className="win-qr__image win-qr__image--empty" />
        )}
      </div>
      <div className="win-phone__text">
        <h3 className="win-card__title">
          <Trans>Invite for {personName}</Trans>
        </h3>
        <p className="win-people__code ui-mono">{invite.code}</p>
        <p className="win-muted">{inviteInstructions(inviteStamp(invite.expires_at))}</p>
        {qr !== null && (
          <p className="win-muted">
            <Trans>The address to type: {address}</Trans>
          </p>
        )}
        <ErrorText text={qrError} />
        <ErrorText text={copyError} />
        <div className="win-footer-row">
          <Button onClick={() => void copy()}>
            <Trans>Copy code</Trans>
          </Button>
          {copied && (
            <span className="win-muted" role="status">
              <Trans>Copied</Trans>
            </span>
          )}
          <span className="win-spacer" />
          <Button variant="primary" onClick={onDone}>
            <Trans>Done</Trans>
          </Button>
        </div>
      </div>
    </section>
  );
}
