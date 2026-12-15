import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button, Input } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { type FormEvent, useState } from "react";
import { normalizeInviteCode, type SessionState, sessionText } from "./session.ts";

// The administrator's invite code, typed once (contracts §129, "Pairing and session"): the field and
// the Connect button of the Overview's prompt and of Settings → This PC. The shell pairs (`pair`), the
// session event follows, and what went wrong is said in the words of `session.ts`.

export function InviteForm({
  session,
  onSession,
}: {
  session: SessionState;
  onSession: (session: SessionState) => void;
}) {
  const [invite, setInvite] = useState("");
  const [inviteError, setInviteError] = useState<string | null>(null);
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
          disabled={pairing}
        />
        <Button type="submit" variant="primary" disabled={pairing}>
          <Trans>Connect</Trans>
        </Button>
      </form>
      {detail !== null && (
        <p className="win-error" role="alert">
          {detail}
        </p>
      )}
    </>
  );
}
