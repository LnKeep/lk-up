import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button, Input } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { type FormEvent, useState } from "react";
import { normalizeInviteCode, type SessionState, sessionText } from "./session.ts";

// The administrator's invite code, typed once (contracts §129, "Pairing and session"; §197): the
// field and the Connect button of the Overview's prompt and of Settings → This PC, and "Read the
// first invite", which asks the system for the one-time code the server wrote at its first start
// (`pair_with_first_invite`: pkexec reads /var/lib/lkup/first-invite.txt, one prompt, then the
// pairing). The shell pairs (`pair`), the session event follows, and what went wrong is said in
// the words of `session.ts`.

export function InviteForm({
  session,
  onSession,
}: {
  session: SessionState;
  onSession: (session: SessionState) => void;
}) {
  const [invite, setInvite] = useState("");
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const pairing = session.phase === "pairing";

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setInviteError(null);
    const code = normalizeInviteCode(invite);
    if (code === null) {
      setInviteError("invite_malformed");
      return;
    }
    try {
      onSession(await invoke<SessionState>("pair", { code }));
      setInvite("");
    } catch (error) {
      setInviteError(String(error));
    }
  }

  async function readFirstInvite(): Promise<void> {
    setInviteError(null);
    setReading(true);
    try {
      onSession(await invoke<SessionState>("pair_with_first_invite"));
    } catch (error) {
      setInviteError(String(error));
    } finally {
      setReading(false);
    }
  }

  // A refusal of the stored session or a failed pairing, as the session line words it.
  const detail = sessionText(
    inviteError === null ? session : { ...session, phase: "needs_invite", error: inviteError },
  ).detail;

  return (
    <>
      <form className="win-invite" onSubmit={(event) => void submit(event)}>
        <Input
          value={invite}
          onChange={(e) => setInvite(e.target.value)}
          placeholder="XXXX-XXXX"
          aria-label={t`Invite code`}
          autoComplete="off"
          spellCheck={false}
          disabled={pairing || reading}
        />
        <Button type="submit" variant="primary" disabled={pairing || reading}>
          <Trans>Connect</Trans>
        </Button>
      </form>
      <div className="win-actions">
        <Button
          variant="secondary"
          size="sm"
          disabled={pairing || reading}
          onClick={() => void readFirstInvite()}
        >
          {reading ? (
            <Trans>Reading the first invite…</Trans>
          ) : (
            <Trans>Read the first invite</Trans>
          )}
        </Button>
        <p className="win-muted">
          <Trans>
            The code the server printed at its first start; the system asks for your password once.
          </Trans>
        </p>
      </div>
      {detail !== null && (
        <p className="win-error" role="alert">
          {detail}
        </p>
      )}
    </>
  );
}
