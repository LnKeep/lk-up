// @lkup/mobile — TypeScript facade over the native shells (Capacitor 7).
// Native code lives in ios/ and android/; see README.md for the TOFU trust hooks (plan 5.3) and
// background sync (plan 5.10).
// Only TypeScript is exported: the web bundle (apps/web) imports this package and must never pull
// native code; the Capacitor plugins resolve to their web stubs there.

export {
  type BackgroundSyncEvent,
  type BackgroundSyncReason,
  cancelBackgroundSync,
  completeBackgroundSync,
  getPendingBackgroundEvent,
  hasNativeBackground,
  LkUpBackground,
  type LkUpBackgroundPlugin,
  onBackgroundSync,
  scheduleBackgroundSync,
  setPendingCount,
} from "./background-plugin";
export {
  CONNECT_QR_HOST,
  CONNECT_QR_SCHEME,
  type ConnectQr,
  compareFingerprint,
  type FingerprintMatch,
  formatConnectQr,
  normalizeInviteCode,
  parseConnectQr,
  pinnableFingerprint,
} from "./connect";
export { type HapticCue, haptic, playHaptic } from "./haptics";
export { type AppLink, LABEL_LINK_HOST, onAppLink, parseAppLink, parseConnectLink } from "./links";
export {
  cancelScheduledNotifications,
  canNotifyLocally,
  ensureLocalNotificationPermission,
  type LocalNote,
  localNotificationId,
  onLocalNotificationOpened,
  postLocalNotifications,
  type ScheduledNote,
  syncScheduledNotifications,
} from "./local-notifications";
export {
  hasNotifyService,
  hasPushRegistration,
  LkUpNotifyService,
  type LkUpNotifyServicePlugin,
  localPushState,
  type NotifyPushState,
  type NotifyServiceStart,
  type NotifyServiceState,
  type NotifyServiceStatus,
  type NotifyStopReason,
  notifyServiceStatus,
  onNotifyOpened,
  PLANT_NAME_MAX,
  type PushRegistration,
  pushRegistrationState,
  registerPush,
  requestNotifyBatteryExemption,
  setNotifyForeground,
  startNotifyService,
  stopNotifyService,
} from "./notify-service";
export { canScan, ScannerError, type ScannerFailure, scanQrText } from "./scanner";
export {
  canShareFileNatively,
  type NativeShareDeps,
  type NativeShareOutcome,
  safeShareName,
  shareFileNatively,
} from "./share";
export {
  clearPinnedFingerprint,
  getPinnedFingerprint,
  isValidFingerprint,
  PINNED_SPKI_KEY,
  setPinnedFingerprint,
} from "./trust";
export {
  type CertificateChanged,
  clearPinned,
  getPendingPrompt,
  getPinned,
  hasNativeTrust,
  LkUpTrust,
  type LkUpTrustPlugin,
  onCertificateChanged,
  onTrustPrompt,
  setPinned,
  type TrustPrompt,
} from "./trust-plugin";
