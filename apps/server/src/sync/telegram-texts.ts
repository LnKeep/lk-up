// Compatibility names (contracts §42): the texts moved to `notify-texts.ts` when email joined
// Telegram as a channel. Nothing new should import from here.

export { NOTIFY_TEXTS as TELEGRAM_TEXTS } from "./notify-texts.gen.ts";
export {
  linkedText,
  NOTIFY_LINES as TELEGRAM_LINES,
  NOTIFY_LOCALES as TELEGRAM_LOCALES,
  type NotifyLocale as TelegramLocale,
  notificationLine,
  notifyLocale as telegramLocale,
  recordPath,
  renderTemplate,
  telegramMessage,
  unknownCodeText,
} from "./notify-texts.ts";
