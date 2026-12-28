import "@lkup/ui/styles.css";
import "./app.css";
import { I18nProvider } from "@lingui/react";
import { invoke } from "@tauri-apps/api/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { activateLocale, chosenLocale, desktopLanguages, i18n } from "./i18n.ts";
import type { AppPrefs } from "./os-trust.ts";

/** The language saved on the Settings tab (`settings.json`), or null: the desktop's, or no shell (a browser). */
async function savedLanguage(): Promise<string | null> {
  try {
    return (await invoke<AppPrefs>("app_prefs")).language;
  } catch {
    return null;
  }
}

async function start(): Promise<void> {
  await activateLocale(chosenLocale(await savedLanguage(), desktopLanguages()));
  const root = document.getElementById("root");
  if (!root) throw new Error("#root is missing from index.html");
  createRoot(root).render(
    <StrictMode>
      <I18nProvider i18n={i18n}>
        <App />
      </I18nProvider>
    </StrictMode>,
  );
}

void start();
