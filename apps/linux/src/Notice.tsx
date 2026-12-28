import { t } from "@lingui/core/macro";

// The one dismissible line at the top of every tab (the Mac's NoticeView): what "Open web app" or
// "Backup now" came to, whichever tab asked.

export interface NoticeState {
  kind: "info" | "success" | "failure";
  text: string;
}

export function Notice({ notice, onDismiss }: { notice: NoticeState; onDismiss: () => void }) {
  return (
    <div
      className="win-notice win-noprint"
      data-kind={notice.kind}
      role={notice.kind === "failure" ? "alert" : "status"}
    >
      <svg
        className="win-notice__icon"
        viewBox="0 0 16 16"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {notice.kind === "info" && (
          <>
            <circle cx="8" cy="8" r="6.25" />
            <path d="M8 7.25v3.5M8 5.2v.1" />
          </>
        )}
        {notice.kind === "success" && (
          <>
            <circle cx="8" cy="8" r="6.25" />
            <path d="M5.2 8.3l2 2 3.6-4" />
          </>
        )}
        {notice.kind === "failure" && (
          <>
            <path d="M8 2.2l6.1 11H1.9z" />
            <path d="M8 6.6v3M8 11.6v.1" />
          </>
        )}
      </svg>
      <p className="win-notice__text">{notice.text}</p>
      <button
        type="button"
        className="win-notice__close"
        aria-label={t`Dismiss`}
        onClick={onDismiss}
      >
        <svg
          viewBox="0 0 16 16"
          width="12"
          height="12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}
