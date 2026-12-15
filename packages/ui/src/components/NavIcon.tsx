import type { SVGProps } from "react";

export type NavIconName =
  | "home"
  | "work-orders"
  | "calendar"
  | "requests"
  | "assets"
  | "documents"
  | "pm"
  | "procedures"
  | "parts"
  | "tools"
  | "settings"
  | "more"
  | "trust"
  | "report"
  | "scan"
  | "notifications"
  | "people"
  | "sync"
  | "reports"
  | "search"
  | "sign-out"
  | "appearance"
  | "back"
  | "plus";

// 24x24 stroke icons drawn in currentColor; the tab bar and sidebar size them with CSS.
const PATHS: Record<NavIconName, string> = {
  home: "M3 11.5 12 4l9 7.5M5 10v10h5v-6h4v6h5V10",
  "work-orders":
    "M8 4h8M7 4h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM8.5 13l2.5 2.5 4.5-4.5",
  requests: "M4 6h16v14H4zM4 14h5l2 2h2l2-2h5",
  assets: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5 12 12l8-4.5M12 12v9",
  documents: "M6 3h8l5 5v13H6zM14 3v5h5M9 12h7M9 16h7",
  pm: "M4 6h16v15H4zM4 11h16M8 3v5M16 3v5",
  calendar: "M4 6h16v15H4zM4 11h16M8 3v5M16 3v5M7 15h2M11 15h2M15 15h2M7 18h2M11 18h2",
  procedures:
    "M9 3h6v3H9zM7 4.5H5V21h14V4.5h-2M8 11l1.5 1.5L12 10M8 16l1.5 1.5L12 15M14 11.5h3M14 16.5h3",
  parts: "M12 2l8.5 5v10L12 22l-8.5-5V7zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  // Contracts §106: a wrench.
  tools:
    "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z",
  settings:
    "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  trust: "M12 3l8 3v6c0 5-3.5 8.5-8 9-4.5-.5-8-4-8-9V6zM9 12l2 2 4-4",
  report: "M3 10v4h3l7 4V6l-7 4zM17 9a4 4 0 0 1 0 6",
  scan: "M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M7 12h10",
  notifications: "M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0",
  people:
    "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2.5 21v-.5A6.5 6.5 0 0 1 9 14a6.5 6.5 0 0 1 6.5 6.5v.5M16 3.3a4 4 0 0 1 0 7.4M21.5 21v-.5a6.5 6.5 0 0 0-3.5-5.8",
  sync: "M4 12a8 8 0 0 1 13.7-5.6L20 8.5M20 3.5v5h-5M20 12a8 8 0 0 1-13.7 5.6L4 15.5M4 20.5v-5h5",
  reports: "M4 20h16M7 17v-6M12 17V5M17 17v-9",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
  "sign-out": "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  // Contracts §182.3: the chevron of «‹ Parent» in the phone's rail.
  back: "M15 5l-7 7 7 7",
  appearance: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 3v18M12 7.5h6.5M12 12h9M12 16.5h6.5",
  // Contracts §186.1: the main button of a list's header, «+ New».
  plus: "M12 5v14M5 12h14",
};

export interface NavIconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: NavIconName;
}

/** Navigation icon; decorative (the link text carries the meaning). */
export function NavIcon({ name, className, ...rest }: NavIconProps) {
  const strokeWidth = name === "more" ? 3.2 : 1.8;
  return (
    <svg
      className={className ? `ui-nav-icon ${className}` : "ui-nav-icon"}
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
