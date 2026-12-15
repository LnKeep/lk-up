// A one-line toast ("WO-12 deleted", contracts §46). Imperative and React-free on purpose: the
// page that shows it navigates away in the same breath and unmounts, so the message lives on
// the document, not in a component tree — no host in the shell, no shared file to place it in.

import "./toast.css";

export const TOAST_MS = 4000;

/** Shows `text` at the bottom of the screen for `ms`; a new toast replaces the one before. */
export function showToast(text: string, ms = TOAST_MS): HTMLElement {
  for (const old of document.querySelectorAll(".ui-toast")) old.remove();
  const el = document.createElement("div");
  el.className = "ui-toast on-board";
  el.setAttribute("role", "status");
  el.setAttribute("data-testid", "toast");
  el.textContent = text;
  document.body.appendChild(el);
  const timer = setTimeout(() => el.remove(), ms);
  el.addEventListener("click", () => {
    clearTimeout(timer);
    el.remove();
  });
  return el;
}
