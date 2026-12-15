import "@lkup/ui/styles.css";
import "./app.css";
import { I18nProvider } from "@lingui/react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { activateLocale, detectLocale, i18n } from "./i18n.ts";

/**
 * The window is remounted when the language changes: `<Trans>` follows the provider by itself, but
 * the tab titles and the status texts are built with `t` in plain functions, which only a fresh
 * render re-reads. The tabs go back to Overview; nothing else is lost (the shell keeps the state).
 */
function Root() {
  const [locale, setLocale] = useState(i18n.locale);
  useEffect(() => i18n.on("change", () => setLocale(i18n.locale)), []);
  return (
    <I18nProvider i18n={i18n}>
      <App key={locale} />
    </I18nProvider>
  );
}

async function start(): Promise<void> {
  await activateLocale(detectLocale());
  const root = document.getElementById("root");
  if (!root) throw new Error("#root is missing from index.html");
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}

void start();
