import "@lkup/ui/styles.css";
import "@lkup/ui/print.css";
import "./app.css";
import { I18nProvider } from "@lingui/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { activateLocale, detectLocale, i18n } from "./i18n.ts";
import { ensureEd25519 } from "./lib/ed25519-polyfill.ts";
import { applyAppearance, readAppearance } from "./lib/theme.ts";
import { router } from "./router.tsx";
import { AppErrorBoundary } from "./shell/ErrorScreen.tsx";
import { SyncProvider } from "./sync/context.tsx";
import { TestHooks } from "./sync/test-hooks.tsx";

async function start(): Promise<void> {
  // index.html already did this before the first paint; repeated here as the single source. The wall
  // board keeps its own dark theme (index.html set it; contracts §160.5).
  if (window.location.pathname !== "/board") applyAppearance(readAppearance());
  await activateLocale(detectLocale());
  // Before the client database opens: a WebView without WebCrypto Ed25519 gets the JS one (§3).
  await ensureEd25519();
  const root = document.getElementById("root");
  if (!root) throw new Error("#root is missing from index.html");
  createRoot(root).render(
    <StrictMode>
      <I18nProvider i18n={i18n}>
        {/* Contracts §45: what throws outside the router still ends on the error screen. */}
        <AppErrorBoundary>
          <SyncProvider>
            <RouterProvider router={router} />
            <TestHooks />
          </SyncProvider>
        </AppErrorBoundary>
      </I18nProvider>
    </StrictMode>,
  );
}

void start();
