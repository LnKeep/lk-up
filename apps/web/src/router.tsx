import { createBrowserRouter, Navigate, type RouteObject, ScrollRestoration } from "react-router";
import { AssetDetailPage } from "./pages/AssetDetailPage.tsx";
import { AssetFormPage } from "./pages/AssetFormPage.tsx";
import { AssetImportPage } from "./pages/AssetImportPage.tsx";
import { AssetLabelsPage } from "./pages/AssetLabelsPage.tsx";
import { AssetsFromTemplatePage } from "./pages/AssetsFromTemplatePage.tsx";
import { AssetsPage } from "./pages/AssetsPage.tsx";
import { BoardPage } from "./pages/BoardPage.tsx";
import { CalendarPage } from "./pages/CalendarPage.tsx";
import { CertificatesPage } from "./pages/CertificatesPage.tsx";
import { ComponentDetailPage } from "./pages/ComponentDetailPage.tsx";
import { ComponentFormPage } from "./pages/ComponentFormPage.tsx";
import { ConnectPage } from "./pages/ConnectPage.tsx";
import { ContractorPage } from "./pages/ContractorPage.tsx";
import { DashboardPage } from "./pages/DashboardPage.tsx";
import { DocumentDetailPage } from "./pages/DocumentDetailPage.tsx";
import { DocumentNewPage } from "./pages/DocumentNewPage.tsx";
import { DocumentsPage } from "./pages/DocumentsPage.tsx";
import { DowntimeImportPage } from "./pages/DowntimeImportPage.tsx";
import { FeatureStatusPage } from "./pages/FeatureStatusPage.tsx";
import { FreeTasksPage } from "./pages/FreeTasksPage.tsx";
import { InspectionNewPage } from "./pages/InspectionNewPage.tsx";
import { InspectionPage } from "./pages/InspectionPage.tsx";
import { LocationDetailPage } from "./pages/LocationDetailPage.tsx";
import { LocationFormPage } from "./pages/LocationFormPage.tsx";
import { LocationLabelsPage } from "./pages/LocationLabelsPage.tsx";
import { MeterPage } from "./pages/MeterPage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { NotificationsPage } from "./pages/NotificationsPage.tsx";
import { PartDetailPage } from "./pages/PartDetailPage.tsx";
import { PartFormPage } from "./pages/PartFormPage.tsx";
import { PartImportPage } from "./pages/PartImportPage.tsx";
import { PartLabelsPage } from "./pages/PartLabelsPage.tsx";
import { PartsPage } from "./pages/PartsPage.tsx";
import { PasswordResetPage } from "./pages/PasswordResetPage.tsx";
import { PmImportPage } from "./pages/PmImportPage.tsx";
import { PmPage } from "./pages/PmPage.tsx";
import { PmNewPage, PmSchedulePage } from "./pages/PmSchedulePage.tsx";
import { ProbePage } from "./pages/ProbePage.tsx";
import { ProcedureDetailPage, ProcedureNewPage } from "./pages/ProcedurePage.tsx";
import { ProceduresPage } from "./pages/ProceduresPage.tsx";
import { PurchaseOrderPage } from "./pages/PurchaseOrderPage.tsx";
import { PurchaseOrdersPage } from "./pages/PurchaseOrdersPage.tsx";
import { RemarkNewPage } from "./pages/RemarkNewPage.tsx";
import { ReportBuilderPage } from "./pages/ReportBuilderPage.tsx";
import { ReportDashboardPage } from "./pages/ReportDashboardPage.tsx";
import { ReportPage } from "./pages/ReportPage.tsx";
import { ReportsPage } from "./pages/ReportsPage.tsx";
import { RequestDetailPage } from "./pages/RequestDetailPage.tsx";
import { RequestNewPage } from "./pages/RequestNewPage.tsx";
import { RequestsPage } from "./pages/RequestsPage.tsx";
import { RestrictedDocumentNewPage } from "./pages/RestrictedDocumentNewPage.tsx";
import { RestrictedDocumentPage } from "./pages/RestrictedDocumentPage.tsx";
import { ScanPage } from "./pages/ScanPage.tsx";
import { SearchPage } from "./pages/SearchPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { SignInPage } from "./pages/SignInPage.tsx";
import { SsoReturnPage } from "./pages/SsoReturnPage.tsx";
import { StationPage } from "./pages/StationPage.tsx";
import { StockCountPage } from "./pages/StockCountPage.tsx";
import { StockCountsPage } from "./pages/StockCountsPage.tsx";
import { SurveyPage } from "./pages/SurveyPage.tsx";
import { SyncPage } from "./pages/SyncPage.tsx";
import { AboutPage } from "./pages/settings/AboutPage.tsx";
import { ApiTokensPage } from "./pages/settings/ApiTokensPage.tsx";
import { AppearancePage } from "./pages/settings/AppearancePage.tsx";
import { AssetTemplatesPage } from "./pages/settings/AssetTemplatesPage.tsx";
import { AutomationPage } from "./pages/settings/AutomationPage.tsx";
import { AutomationsPage } from "./pages/settings/AutomationsPage.tsx";
import { BudgetsPage } from "./pages/settings/BudgetsPage.tsx";
import { CategoriesPage } from "./pages/settings/CategoriesPage.tsx";
import { CustomFieldsPage } from "./pages/settings/CustomFieldsPage.tsx";
import { DevicesPage } from "./pages/settings/DevicesPage.tsx";
import { DocumentThemePage } from "./pages/settings/DocumentThemePage.tsx";
import { DowntimeReasonsPage } from "./pages/settings/DowntimeReasonsPage.tsx";
import { ElectronicRecordsPage } from "./pages/settings/ElectronicRecordsPage.tsx";
import { ExportPage } from "./pages/settings/ExportPage.tsx";
import { FailureCodesPage } from "./pages/settings/FailureCodesPage.tsx";
import { HoldReasonsPage } from "./pages/settings/HoldReasonsPage.tsx";
import { LkDevicesPage } from "./pages/settings/LkDevicesPage.tsx";
import { MailTemplatesPage } from "./pages/settings/MailTemplatesPage.tsx";
import { ModulesPage } from "./pages/settings/ModulesPage.tsx";
import { MyNotificationsPage } from "./pages/settings/MyNotificationsPage.tsx";
import { MySecurityPage } from "./pages/settings/MySecurityPage.tsx";
import { NotificationSettingsPage } from "./pages/settings/NotificationSettingsPage.tsx";
import { OrganizationPage } from "./pages/settings/OrganizationPage.tsx";
import { PeopleImportPage } from "./pages/settings/PeopleImportPage.tsx";
import { PeoplePage } from "./pages/settings/PeoplePage.tsx";
import { PersonPage } from "./pages/settings/PersonPage.tsx";
import { ReportSchedulesPage } from "./pages/settings/ReportSchedulesPage.tsx";
import { RolePage } from "./pages/settings/RolePage.tsx";
import { RolesPage } from "./pages/settings/RolesPage.tsx";
import { SecurityPage } from "./pages/settings/SecurityPage.tsx";
import { ServerPage } from "./pages/settings/ServerPage.tsx";
import { ShiftsPage } from "./pages/settings/ShiftsPage.tsx";
import { SignInSettingsPage } from "./pages/settings/SignInSettingsPage.tsx";
import { SkillsPage } from "./pages/settings/SkillsPage.tsx";
import { StoreroomsPage } from "./pages/settings/StoreroomsPage.tsx";
import { TeamsPage } from "./pages/settings/TeamsPage.tsx";
import { TemplatesPage } from "./pages/settings/TemplatesPage.tsx";
import { VendorPage } from "./pages/settings/VendorPage.tsx";
import { VendorsPage } from "./pages/settings/VendorsPage.tsx";
import { WebhookPage } from "./pages/settings/WebhookPage.tsx";
import { WebhooksPage } from "./pages/settings/WebhooksPage.tsx";
import { ToolsPage } from "./pages/ToolsPage.tsx";
import { TrustPage } from "./pages/TrustPage.tsx";
import { WhatsNewPage } from "./pages/WhatsNewPage.tsx";
import { WorkOrderDetailPage } from "./pages/WorkOrderDetailPage.tsx";
import { WorkOrderEditPage, WorkOrderNewPage } from "./pages/WorkOrderFormPage.tsx";
import { WorkOrderImportPage } from "./pages/WorkOrderImportPage.tsx";
import { WorkOrdersPage } from "./pages/WorkOrdersPage.tsx";
import { RouteErrorScreen } from "./shell/ErrorScreen.tsx";
import { ReportLayout } from "./shell/ReportLayout.tsx";
import { Shell } from "./shell/Shell.tsx";

// Phase 2a screen list (plan 4.2) as placeholders; `/report` has its own layout without the nav.
// Contracts §45: a render error ends on `ErrorScreen` — a page's error inside the shell (the
// pathless route keeps the navigation around it), the shell's own on the root route, `/report`'s
// inside its layout.
export const router = createBrowserRouter([
  {
    path: "/",
    // Contracts §182.1: a push or a replace opens at the top; Back and Forward restore the scroll the
    // entry had. Here, not in `Shell`: it needs a data router, and the unit rigs render `Shell` alone.
    element: (
      <>
        <ScrollRestoration getKey={(location) => location.key} />
        <Shell />
      </>
    ),
    errorElement: (
      <main className="ui-wrap error-screen__bare">
        <RouteErrorScreen />
      </main>
    ),
    children: [
      {
        errorElement: <RouteErrorScreen />,
        children: shellRoutes(),
      },
    ],
  },
  // Contracts §90.2: the shared station before sign-in — tiles or a PIN pad, no navigation.
  {
    path: "/station",
    element: (
      <ReportLayout>
        <StationPage />
      </ReportLayout>
    ),
    errorElement: (
      <ReportLayout>
        <RouteErrorScreen />
      </ReportLayout>
    ),
  },
  // Contracts §160.5: the wall board — a screen with no sign-in, opened with a board device's token
  // (`/board#t=…`); its own full-screen page, no navigation, nothing to touch.
  {
    path: "/board",
    element: <BoardPage />,
    errorElement: (
      <ReportLayout>
        <RouteErrorScreen />
      </ReportLayout>
    ),
  },
  // Contracts §99.5: the contractor's page — one work order, no account, no navigation.
  {
    path: "/c/:token",
    element: (
      <ReportLayout>
        <ContractorPage />
      </ReportLayout>
    ),
    errorElement: (
      <ReportLayout>
        <RouteErrorScreen />
      </ReportLayout>
    ),
  },
  // Contracts §107.4: the requester's «Did it help?» from the mailed link — no account, no navigation.
  {
    path: "/s/:token",
    element: (
      <ReportLayout>
        <SurveyPage />
      </ReportLayout>
    ),
    errorElement: (
      <ReportLayout>
        <RouteErrorScreen />
      </ReportLayout>
    ),
  },
  {
    path: "/report",
    element: (
      <ReportLayout>
        <ReportPage />
      </ReportLayout>
    ),
    errorElement: (
      <ReportLayout>
        <RouteErrorScreen />
      </ReportLayout>
    ),
  },
]);

/** The signed-in screens under the shell, in one list so the error route can wrap them all. */
function shellRoutes(): RouteObject[] {
  return [
    { index: true, element: <DashboardPage /> },
    { path: "assets", element: <AssetsPage /> },
    // Contracts §21: static segments rank above `:id`; keep these paths dot-free (SPA fallback).
    { path: "assets/new", element: <AssetFormPage /> },
    { path: "assets/import", element: <AssetImportPage /> },
    // Contracts §85.2: New assets from template… (managers).
    { path: "assets/from-template", element: <AssetsFromTemplatePage /> },
    { path: "assets/labels", element: <AssetLabelsPage /> },
    { path: "assets/:id", element: <AssetDetailPage /> },
    { path: "assets/:id/edit", element: <AssetFormPage /> },
    { path: "locations/new", element: <LocationFormPage /> },
    // Contracts §39: line and area labels (`?ids=`); `?from=scan` on a location opens the landing.
    { path: "locations/labels", element: <LocationLabelsPage /> },
    { path: "locations/:id", element: <LocationDetailPage /> },
    { path: "locations/:id/edit", element: <LocationFormPage /> },
    // Contracts §37: component instances; the list is the Components view of `/assets`.
    { path: "components/new", element: <ComponentFormPage /> },
    { path: "components/:id", element: <ComponentDetailPage /> },
    { path: "components/:id/edit", element: <ComponentFormPage /> },
    // Contracts §27: documents with revisions; `?asset=` / `?location=` / `?work_order=` link.
    { path: "documents", element: <DocumentsPage /> },
    { path: "documents/new", element: <DocumentNewPage /> },
    // Contracts §50: restricted documents, online only, never in the replica.
    { path: "documents/restricted/new", element: <RestrictedDocumentNewPage /> },
    { path: "documents/restricted/:id", element: <RestrictedDocumentPage /> },
    { path: "documents/:id", element: <DocumentDetailPage /> },
    // Contracts §168: what nobody has taken yet — work orders, requests and remarks — and Take it.
    { path: "free", element: <FreeTasksPage /> },
    { path: "work-orders", element: <WorkOrdersPage /> },
    { path: "work-orders/new", element: <WorkOrderNewPage /> },
    // Contracts §82: the history of the old CMMS from a CSV (managers).
    { path: "work-orders/import", element: <WorkOrderImportPage /> },
    // Contracts §143: the downtime history from a spreadsheet — managers.
    { path: "downtime/import", element: <DowntimeImportPage /> },
    { path: "work-orders/:id", element: <WorkOrderDetailPage /> },
    { path: "work-orders/:id/edit", element: <WorkOrderEditPage /> },
    // Contracts §63: work orders and planned PM by day (technicians and up).
    { path: "calendar", element: <CalendarPage /> },
    { path: "requests", element: <RequestsPage /> },
    // Contracts §22: report in the app (`?asset=<id>`), and one request with its triage.
    { path: "requests/new", element: <RequestNewPage /> },
    { path: "requests/:id", element: <RequestDetailPage /> },
    // Contracts §165.6: «Tell the mechanic» (`?asset=<id>`) — an operator's remark; its page is the request page.
    { path: "remarks/new", element: <RemarkNewPage /> },
    // Contracts §170.4: the operator's check of a machine (`?asset=<id>`) — one screen, one `inspection`.
    { path: "inspections/new", element: <InspectionNewPage /> },
    // Contracts §170.5: one check — who, when, every answer, the remarks a No made; managers remove it.
    { path: "inspections/:id", element: <InspectionPage /> },
    // Contracts §25: the person's notifications; tap = open the record.
    { path: "notifications", element: <NotificationsPage /> },
    { path: "pm", element: <PmPage /> },
    // Contracts §24: a new schedule, and one schedule with its generated work orders.
    { path: "pm/new", element: <PmNewPage /> },
    // Contracts §38: schedules from a CSV (manager and up, online only).
    { path: "pm/import", element: <PmImportPage /> },
    { path: "pm/:id", element: <PmSchedulePage /> },
    // Contracts §53: the procedure library (technicians and up read, managers write).
    { path: "procedures", element: <ProceduresPage /> },
    { path: "procedures/new", element: <ProcedureNewPage /> },
    { path: "procedures/:id", element: <ProcedureDetailPage /> },
    // Contracts §38: one meter with its readings and their trend.
    { path: "meters/:id", element: <MeterPage /> },
    // Contracts §35: the catalog, the storeroom and the labels; static segments before `:id`.
    { path: "parts", element: <PartsPage /> },
    { path: "parts/new", element: <PartFormPage /> },
    { path: "parts/import", element: <PartImportPage /> },
    { path: "parts/labels", element: <PartLabelsPage /> },
    // Contracts §104.7: inventory counts of a storeroom; one count by its id.
    { path: "parts/counts", element: <StockCountsPage /> },
    { path: "parts/counts/:id", element: <StockCountPage /> },
    { path: "parts/:id", element: <PartDetailPage /> },
    { path: "parts/:id/edit", element: <PartFormPage /> },
    // Contracts §106.5: the tools of the person's sites; a tool is checked out on its asset page.
    { path: "tools", element: <ToolsPage /> },
    { path: "purchase-orders", element: <PurchaseOrdersPage /> },
    { path: "purchase-orders/:id", element: <PurchaseOrderPage /> },
    // The raised Scan button of the tab bar (docs/DESIGN_NAV.md, decided 2026-09-26).
    { path: "scan", element: <ScanPage /> },
    // Contracts §42: counters and tables from the replica (manager and up), and the search over it.
    { path: "reports", element: <ReportsPage /> },
    // Contracts §91: the report builder, saved reports and dashboards (manager and up). The two
    // builder routes are keyed: going from one to the other mounts a fresh page.
    { path: "reports/new", element: <ReportBuilderPage key="new" /> },
    { path: "reports/saved/:id", element: <ReportBuilderPage key="saved" /> },
    { path: "reports/dashboards/:id", element: <ReportDashboardPage /> },
    { path: "search", element: <SearchPage /> },
    { path: "settings", element: <SettingsPage /> },
    // Admin screens (plan 5.5, 5.8, 5.11) under /settings while the navigation design is open.
    { path: "settings/server", element: <ServerPage /> },
    { path: "settings/organization", element: <OrganizationPage /> },
    // Contracts §95.1: the module switches (manager reads, admin changes).
    { path: "settings/modules", element: <ModulesPage /> },
    // Contracts §108: electronic records mode and the audit trail export.
    { path: "settings/electronic-records", element: <ElectronicRecordsPage /> },
    // Contracts §28: the org-wide asset and work-order categories (manager and up).
    { path: "settings/categories", element: <CategoriesPage /> },
    // Contracts §122.9: GL codes, the fiscal year and a site's budget per year.
    { path: "settings/budgets", element: <BudgetsPage /> },
    // Contracts §55: the org-wide failure codes and the starter set (manager and up).
    { path: "settings/failure-codes", element: <FailureCodesPage /> },
    // Contracts §69.4: teams — managers edit them, everyone who reads teams sees the list.
    { path: "settings/teams", element: <TeamsPage /> },
    // Contracts §87.1: the skills people are certified for and work orders require.
    { path: "settings/skills", element: <SkillsPage /> },
    // Contracts §87: one person's certificates (My certificates for the person).
    { path: "certificates/:personId", element: <CertificatesPage /> },
    // Contracts §88: shifts and the roster — managers edit them, everyone of the site reads them.
    { path: "settings/shifts", element: <ShiftsPage /> },
    // Contracts §100.8: the storerooms of each site — managers add, edit and remove them.
    { path: "settings/storerooms", element: <StoreroomsPage /> },
    // Contracts §77.3: work order templates — managers edit them, technicians and viewers read.
    { path: "settings/templates", element: <TemplatesPage /> },
    // Contracts §78.5: configurable hold reasons — managers.
    { path: "settings/hold-reasons", element: <HoldReasonsPage /> },
    // Contracts §84.1: vendors — managers edit and import them, technicians and viewers read.
    { path: "settings/vendors", element: <VendorsPage /> },
    { path: "settings/vendors/:id", element: <VendorPage /> },
    // Contracts §86.1: configurable downtime reasons — managers.
    { path: "settings/downtime-reasons", element: <DowntimeReasonsPage /> },
    // Contracts §85.2: asset templates — managers edit them, technicians and viewers read.
    { path: "settings/asset-templates", element: <AssetTemplatesPage /> },
    // Contracts §41: the org-wide custom fields of assets and work orders (admin).
    { path: "settings/custom-fields", element: <CustomFieldsPage /> },
    // Contracts §135.5: the look of every PDF (managers read, admins choose).
    { path: "settings/documents", element: <DocumentThemePage /> },
    // Contracts §30: CSV and JSON exports (manager and up; everything for admins).
    { path: "settings/export", element: <ExportPage /> },
    { path: "settings/roles", element: <RolesPage /> },
    // A key each, as the report builder's two routes: going from «new» to a role mounts the page afresh
    // (its form state, and for the every-screen spec a fresh heading or empty state).
    { path: "settings/roles/new", element: <RolePage key="new" /> },
    { path: "settings/roles/:id", element: <RolePage key="role" /> },
    { path: "settings/people", element: <PeoplePage /> },
    { path: "settings/people/import", element: <PeopleImportPage /> },
    { path: "settings/people/:id", element: <PersonPage /> },
    { path: "settings/devices", element: <DevicesPage /> },
    { path: "settings/security", element: <SecurityPage /> },
    { path: "settings/api", element: <ApiTokensPage /> },
    // Contracts §146.1: the LineKeeper On devices connected to machines (admin).
    { path: "settings/lk-devices", element: <LkDevicesPage /> },
    // Contracts §120.13: single sign-on with the company's accounts (admin).
    { path: "settings/sign-in", element: <SignInSettingsPage /> },
    // Contracts §25: the Telegram bot (admin) and everyone's own Telegram and switches.
    { path: "settings/notifications", element: <NotificationSettingsPage /> },
    // Contracts §92: the subject and opening paragraph of the emails per kind and language (admin).
    { path: "settings/mail-templates", element: <MailTemplatesPage /> },
    // Contracts §116.14: outgoing webhooks to an ERP, Slack or Teams, and one webhook's delivery log (admin).
    { path: "settings/webhooks", element: <WebhooksPage /> },
    { path: "settings/webhooks/:id", element: <WebhookPage /> },
    // Contracts §91.3: saved reports mailed on a schedule.
    { path: "settings/report-schedules", element: <ReportSchedulesPage /> },
    // Contracts §119.19: automation rules (managers and admins), one rule's page with its run log.
    { path: "settings/automations", element: <AutomationsPage /> },
    { path: "settings/automations/:id", element: <AutomationPage /> },
    { path: "settings/my-notifications", element: <MyNotificationsPage /> },
    // Contracts §121.12: one's own two-step sign-in and recovery codes (a role with a password).
    { path: "settings/my-security", element: <MySecurityPage /> },
    // This device's theme and lamps (localStorage, like the language).
    { path: "settings/appearance", element: <AppearancePage /> },
    // Contracts §73: the versions, What's new (also from the footer's version) and Feature status;
    // the last two need no sign-in (`PUBLIC_PATHS`).
    { path: "settings/about", element: <AboutPage /> },
    { path: "whats-new", element: <WhatsNewPage /> },
    { path: "features", element: <FeatureStatusPage /> },
    // The first-run setup lives in the server's desktop app; old links go home.
    { path: "setup", element: <Navigate to="/" replace /> },
    { path: "trust", element: <TrustPage /> },
    // Phase 1 (contracts §6): server address + trust (track D), sign-in + sync (track C).
    { path: "connect", element: <ConnectPage /> },
    { path: "probe", element: <ProbePage /> },
    { path: "sign-in", element: <SignInPage /> },
    // Contracts §65.1: the page the emailed password reset link opens (no session).
    { path: "sign-in/reset", element: <PasswordResetPage /> },
    // Contracts §120.12: where the server's callback sends the browser after the provider (no session).
    { path: "sign-in/sso", element: <SsoReturnPage /> },
    { path: "sync", element: <SyncPage /> },
    { path: "*", element: <NotFoundPage /> },
  ];
}
