import { lazyDeps } from '../cli/deps.js';
import { checkConfigOrExit } from '../config/check.js';
import { log } from '../log.js';
import { runNotifier, Telegram } from './telegram.js';

const deps = lazyDeps();
checkConfigOrExit(deps.config);
if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.OWNER_TELEGRAM_CHAT_ID) {
  // Without Telegram, notifications stay in the database: read them with `countersign inbox`.
  log.warn('TELEGRAM_BOT_TOKEN or OWNER_TELEGRAM_CHAT_ID is not set; Telegram is off');
  // Stay up (so the container does not restart in a loop) until stopped.
  const idle = setInterval(() => undefined, 60 * 60 * 1000);
  process.on('SIGTERM', () => {
    clearInterval(idle);
    process.exit(0);
  });
} else {
  await startTelegram();
}

async function startTelegram(): Promise<void> {
  const tg = new Telegram({
    token: process.env.TELEGRAM_BOT_TOKEN ?? '',
    ownerChatId: process.env.OWNER_TELEGRAM_CHAT_ID ?? '',
    apiUrl: process.env.TELEGRAM_API_URL || undefined,
  });
  const controller = new AbortController();
  process.on('SIGTERM', () => controller.abort());
  log.info('notifier started');
  await runNotifier(deps, tg, controller.signal);
}
