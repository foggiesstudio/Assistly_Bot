import "dotenv/config";
import express from "express";
import axios from "axios";
import fs from "node:fs/promises";
import path from "node:path";
import { detectIntent, generateSalesReply, improveReply } from "./services/aiSales.js";

// Динамический импорт PrismaClient с fallback
let PrismaClient = null;
try {
  const prismaModule = await import("@prisma/client");
  PrismaClient = prismaModule.PrismaClient;
} catch (e) {
  console.warn("Prisma client not available, using file fallback.");
}

// === Конфигурация ===
const {
  PORT = 4010,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_WEBHOOK_SECRET,
  TELEGRAM_MODE = "polling",
  PUBLIC_URL = "",
  YOOKASSA_SHOP_ID = "",
  YOOKASSA_SECRET_KEY = "",
  ADMIN_IDS: envAdmin = "",
  ADMIN_ID = "1441173568",
  BOT_USERNAME = "",
} = process.env;

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_WEBHOOK_SECRET) {
  console.error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET");
  process.exit(1);
}

const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;
const YOOKASSA_API = "https://api.yookassa.ru/v3";
const TRIAL_DAYS = 3;
const ADMIN_IDS = [...new Set([...envAdmin.split(","), ADMIN_ID].map(s => s.trim()).filter(Boolean))];
 
const STATE_FILE = path.resolve(process.cwd(), "data", "bot-state.json");
const app = express().use(express.json());
app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true });
});

let prisma;
try { prisma = new PrismaClient(); } catch { prisma = null; }

// === Хранилища ===
const sessions = new Map();               // sales drafts, dm drafts
const freeUsage = new Map();

const usernameToId = new Map();
const processedGroupSignals = new Set();
const groupHintState = new Map();
const supportReplyTargets = new Map();
const DM_FREE_LIMIT = 5;
const GROUP_FREE_HINT_LIMIT = 3;
let adminWaitingForUser = false, adminReplyChat = null;

// === Утилиты ===
const escapeHtml = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
const isGroupChatId = id => String(id).startsWith("-");
const todayKey = () => new Date().toISOString().slice(0,10);
const isAdmin = uid => ADMIN_IDS.includes(String(uid));
const cacheUsername = from => from?.username && usernameToId.set(from.username.toLowerCase(), from.id);
const hasActiveSub = u => u?.subscriptionTil && new Date(u.subscriptionTil) > new Date();
const FREE_REQUEST_LIMIT = 5;
const YOOKASSA_WEBHOOK_PATH = "/payments/yookassa/webhook";

const getSession = uid => {
  const key = String(uid);
  if (!sessions.has(key)) sessions.set(key, {
    delaySec: 10,
    awaitingInput: false, awaitingDmDraft: false, awaitingSupport: false,
    lastIncomingText: "", lastDraft: "",
    subscriptionUntil: null, trialUsed: false,
    pendingTimer: null, pendingToken: null,
    dmEnabled: false, dmUsed: 0, dmUsedDay: todayKey(),
  });
  return sessions.get(key);
};

const cancelPending = uid => {
  const s = getSession(uid);
  if (s.pendingTimer) clearTimeout(s.pendingTimer);
  s.pendingTimer = s.pendingToken = null;
};

const getFreeUsage = uid => {
  const key = String(uid);
  if (!freeUsage.has(key)) freeUsage.set(key, { count: 0 });
  return freeUsage.get(key);
};

// === Файловое состояние (fallback) ===
const readState = async () => {
  try {
    const state = JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
    return {
      users: state.users || {},
      payments: state.payments || {},
      stats: state.stats || {},
    };
  } catch {
    return { users: {}, payments: {}, stats: {} };
  }
};
const writeState = async data => { await fs.mkdir(path.dirname(STATE_FILE), { recursive: true }); await fs.writeFile(STATE_FILE, JSON.stringify(data, null, 2)); };
const fallbackUser = async (uid, uname) => {
  const id = String(uid);
  const state = await readState();
  state.users[id] = state.users[id] || {
    telegramId: id,
    username: uname,
    subscriptionTil: null,
    freeRequestsUsed: 0,
    trialUsed: false,
    dmAutoEnabled: false,
    groups: {},
    onboardingCompleted: false,
  };
  if (uname) state.users[id].username = uname;
  await writeState(state);
  return state.users[id];
};

const ensureUser = async (uid, uname) => {
  const id = String(uid);
  try {
    return await prisma.user.upsert({ where: { telegramId: id }, update: { username: uname }, create: { telegramId: id, username: uname } });
  } catch { return fallbackUser(uid, uname); }
};

const patchFallbackUser = async (uid, patch) => {
  const state = await readState();
  const key = String(uid);
  state.users[key] = state.users[key] || {
    telegramId: key,
    username: null,
    subscriptionTil: null,
    freeRequestsUsed: 0,
    trialUsed: false,
    dmAutoEnabled: false,
    groups: {},
    onboardingCompleted: false,
  };
  Object.assign(state.users[key], patch);
  await writeState(state);
  return state.users[key];
};

const getYooKassaHeaders = () => ({
  Authorization: `Basic ${Buffer.from(`${YOOKASSA_SHOP_ID}:${YOOKASSA_SECRET_KEY}`).toString("base64")}`,
});

const getPlanKeyByDays = days => String(Object.entries(PAYMENT_PLANS).find(([, plan]) => plan.days === Number(days))?.[0] || days);

const buildSubscriptionUntil = (currentUntil, days) => {
  const base = currentUntil && new Date(currentUntil) > new Date() ? new Date(currentUntil) : new Date();
  base.setDate(base.getDate() + Number(days));
  return base;
};

const getStatsDate = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

const bumpDailyStats = async patch => {
  const date = getStatsDate();
  if (!prisma) {
    const state = await readState();
    const key = date.toISOString().slice(0, 10);
    const entry = state.stats[key] || { date: key, messages: 0, aiReplies: 0, newUsers: 0 };
    entry.messages += patch.messages?.increment || 0;
    entry.aiReplies += patch.aiReplies?.increment || 0;
    entry.newUsers += patch.newUsers?.increment || 0;
    state.stats[key] = entry;
    await writeState(state);
    return;
  }
  try {
    await prisma.dailyStats.upsert({
      where: { date },
      update: patch,
      create: {
        date,
        messages: patch.messages?.increment || 0,
        aiReplies: patch.aiReplies?.increment || 0,
        newUsers: patch.newUsers?.increment || 0,
      },
    });
  } catch {}
};

const trackBillingEvent = (event, payload = {}) => {
  console.info(`[billing] ${event}`, payload);
};

const salesAccessMiddleware = async (uid, uname) => {
  const user = await ensureUser(uid, uname).catch(() => null);
  if (hasActiveSub(user)) return { allowed: true, user };

  if (prisma && user?.id) {
    if ((user.freeRequestsUsed || 0) >= FREE_REQUEST_LIMIT) {
      return { allowed: false, reason: "доступ ограничен", user };
    }
    try {
      const updated = await prisma.user.update({
        where: { id: user.id },
        data: { freeRequestsUsed: { increment: 1 } },
      });
      return { allowed: true, user: updated };
    } catch {}
  }

  const state = await readState();
  const key = String(uid);
  state.users[key] = state.users[key] || {
    telegramId: key,
    username: uname || null,
    subscriptionTil: null,
    freeRequestsUsed: 0,
    trialUsed: false,
    dmAutoEnabled: false,
    groups: {},
    onboardingCompleted: false,
  };
  if ((state.users[key].freeRequestsUsed || 0) >= FREE_REQUEST_LIMIT) {
    return { allowed: false, reason: "доступ ограничен", user };
  }
  state.users[key].freeRequestsUsed = (state.users[key].freeRequestsUsed || 0) + 1;
  await writeState(state);
  const usage = getFreeUsage(uid);
  usage.count = state.users[key].freeRequestsUsed;
  freeUsage.set(String(uid), usage);
  return { allowed: true, user: state.users[key] };
};

const hydrateSession = async (uid, uname) => {
  const user = await ensureUser(uid, uname);
  const s = getSession(uid);
  s.subscriptionUntil = user.subscriptionTil?.toISOString?.() || null;
  s.trialUsed = !!user.trialUsed;
  s.dmEnabled = !!user.dmAutoEnabled;
  return user;
};

// === Telegram API ===
const tg = async (method, payload) => (await axios.post(`${TELEGRAM_API}/${method}`, payload)).data.result;
const sendMessage = async (chatId, text, extra = {}) => {
  if (isGroupChatId(chatId)) return null;
  try { return await tg("sendMessage", { chat_id: chatId, text, ...extra }); } catch (e) {
    if (extra.parse_mode && /parse entities/.test(e.message)) {
      delete extra.parse_mode;
      return tg("sendMessage", { chat_id: chatId, text: text.replace(/<[^>]*>/g, ""), ...extra });
    }
    throw e;
  }
};

const editMessage = async (chatId, msgId, text, extra = {}) => {
  if (isGroupChatId(chatId)) return null;
  try { return await tg("editMessageText", { chat_id: chatId, message_id: msgId, text, ...extra }); } catch (e) {
    if (!/message is not modified/.test(e.message)) throw e;
  }
};

const answerCb = (id, extra) => tg("answerCallbackQuery", { callback_query_id: id, ...extra }).catch(()=>{});

const PAYMENT_PLANS = {
  "7": { days: 7, amount: 150, label: "7 дней" },
  "30": { days: 30, amount: 450, label: "30 дней" },
  "180": { days: 180, amount: 1990, label: "180 дней" },
  "365": { days: 365, amount: 3184, label: "365 дней" },
};
const TELEGRAM_COMMANDS = [
  { command: "start", description: "Запуск бота" },
  { command: "menu", description: "Главное меню" },
  { command: "help", description: "Список команд" },
  { command: "limit", description: "Остаток бесплатных запросов" },
  { command: "sub", description: "Подписка" },
];

const persistPayment = async ({ providerId, telegramUserId, amount, duration, status = "pending", chatId = null, messageId = null, plan = null }) => {
  if (!prisma) {
    const state = await readState();
    state.payments[providerId] = {
      providerId,
      telegramUserId: String(telegramUserId),
      amount,
      duration,
      status,
      chatId,
      messageId,
      plan: String(plan || getPlanKeyByDays(duration)),
      createdAt: state.payments[providerId]?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: state.payments[providerId]?.expiresAt || null,
    };
    await writeState(state);
    return state.payments[providerId];
  }
  const user = await ensureUser(telegramUserId).catch(() => null);
  if (!user?.id) return null;

  try {
    return await prisma.payment.upsert({
      where: { providerId },
      update: { amount, duration, status, chatId, messageId, plan: String(plan || getPlanKeyByDays(duration)) },
      create: {
        userId: user.id,
        amount,
        duration,
        providerId,
        chatId,
        messageId,
        status,
        plan: String(plan || getPlanKeyByDays(duration)),
      },
    });
  } catch {
    return null;
  }
};

const findPaymentRecord = async providerId => {
  if (!prisma) {
    const state = await readState();
    const record = state.payments[providerId];
    if (!record) return null;
    return {
      ...record,
      user: state.users[record.telegramUserId] || null,
    };
  }
  try {
    return await prisma.payment.findUnique({
      where: { providerId },
      include: { user: true },
    });
  } catch {
    return null;
  }
};

const activateSubscriptionForPayment = async paymentRecord => {
  if (!paymentRecord?.user) return null;
  if (!prisma) {
    const state = await readState();
    const userKey = String(paymentRecord.user.telegramId || paymentRecord.telegramUserId);
    const currentUntil = state.users[userKey]?.subscriptionTil || paymentRecord.user.subscriptionTil;
    const until = buildSubscriptionUntil(currentUntil, paymentRecord.duration);
    state.users[userKey] = state.users[userKey] || { telegramId: userKey };
    state.users[userKey].subscriptionTil = until.toISOString();
    state.payments[paymentRecord.providerId] = {
      ...state.payments[paymentRecord.providerId],
      status: "succeeded",
      expiresAt: until.toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeState(state);
    trackBillingEvent("payment_succeeded", { providerId: paymentRecord.providerId, userId: userKey, until: until.toISOString() });
    return until;
  }
  const until = buildSubscriptionUntil(paymentRecord.user.subscriptionTil, paymentRecord.duration);

  await prisma.user.update({
    where: { id: paymentRecord.user.id },
    data: { subscriptionTil: until },
  }).catch(() => {});

  await prisma.payment.update({
    where: { providerId: paymentRecord.providerId },
    data: { status: "succeeded", expiresAt: until },
  }).catch(() => {});

  trackBillingEvent("payment_succeeded", { providerId: paymentRecord.providerId, userId: paymentRecord.user.telegramId, until: until.toISOString() });
  return until;
};

const syncPaymentStatus = async paymentObject => {
  const providerId = paymentObject?.id;
  if (!providerId) return null;

  let record = await findPaymentRecord(providerId);
  const metadata = paymentObject?.metadata || {};

  if (!record && metadata.user_id) {
    await persistPayment({
      providerId,
      telegramUserId: String(metadata.user_id),
      amount: Math.round(Number(paymentObject?.amount?.value || metadata.plan_amount || 0)),
      duration: Number(metadata.plan_days || 0),
      status: paymentObject?.status || "pending",
      plan: getPlanKeyByDays(Number(metadata.plan_days || 0)),
    });
    record = await findPaymentRecord(providerId);
  }

  if (!record) return null;

  if (paymentObject?.status && prisma) {
    await prisma.payment.update({
      where: { providerId },
      data: { status: paymentObject.status },
    }).catch(() => {});
  } else if (paymentObject?.status) {
    const state = await readState();
    if (state.payments[providerId]) {
      state.payments[providerId].status = paymentObject.status;
      state.payments[providerId].updatedAt = new Date().toISOString();
      await writeState(state);
    }
  }

  if (paymentObject?.status === "succeeded") {
    const until = await activateSubscriptionForPayment(record);
    return { record, until };
  }

  return { record, until: null };
};

// === Генерация черновиков ===
const buildDraftReply = (text, style, prevVariantId, modeKey = "normal") => {
  const t = String(text).slice(0,220).trim();
  const pool = [
    "Спасибо за сообщение. Подскажите, пожалуйста, какой следующий шаг вам сейчас удобнее обсудить?",
    "Понял вас. Давайте быстро уточним детали и предложу оптимальный вариант.",
    "Спасибо. Могу помочь дальше по этому вопросу, если уточните пару деталей.",
  ];
  const idx = prevVariantId && pool.length>1 ? (Number(prevVariantId)+1)%pool.length : Math.floor(Math.random()*pool.length);
  return { draft: pool[idx], variantId: String(idx) };
};

const formatSupportRequest = ({ from, text }) => {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(" ").trim() || "Без имени";
  const username = from?.username ? `@${from.username}` : "без username";
  return [
    "🆘 <b>Новое сообщение в поддержку</b>",
    "",
    `👤 <b>Пользователь:</b> ${escapeHtml(name)}`,
    `🆔 <b>Telegram ID:</b> <code>${escapeHtml(from?.id)}</code>`,
    `🔗 <b>Username:</b> ${escapeHtml(username)}`,
    "",
    "✉️ <b>Сообщение:</b>",
    escapeHtml(text),
    "",
    "<i>Ответьте прямо reply на это сообщение, и бот сразу отправит ответ пользователю.</i>",
  ].join("\n");
};

const sendSupportRequestToAdmins = async (msg, text) => {
  for (const adminId of ADMIN_IDS) {
    const sent = await sendMessage(adminId, formatSupportRequest({ from: msg.from, text }), { parse_mode: "HTML" }).catch(() => null);
    if (sent?.message_id) supportReplyTargets.set(`${adminId}:${sent.message_id}`, String(msg.from.id));
  }
};

const handleAdminSupportReply = async (msg) => {
  const replyMessageId = msg.reply_to_message?.message_id;
  const key = `${msg.from.id}:${replyMessageId}`;
  const targetUserId = supportReplyTargets.get(key);
  const text = msg.text?.trim();
  if (!targetUserId || !text) return false;

  await sendMessage(targetUserId, `💬 <b>Ответ поддержки:</b>\n\n${escapeHtml(text)}`, { parse_mode: "HTML" }).catch(() => null);
  await sendMessage(msg.chat.id, "✅ Ответ отправлен пользователю.").catch(() => null);
  return true;
};

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

const formatDateTime = value => {
  if (!value) return "нет";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "нет";
  return date.toLocaleString("ru-RU");
};

const getAdminDashboard = async () => {
  if (!prisma) {
    return [
      "🛠 <b>Админ-панель</b>",
      "",
      "БД Prisma сейчас недоступна.",
      "Основной runtime работает на файловом fallback-хранилище.",
    ].join("\n");
  }
  try {
    const today = startOfToday();
    const [
      totalUsers,
      newUsersToday,
      activeSubs,
      totalMessages,
      messagesToday,
      totalGroups,
      enabledGroups,
      pendingPayments,
      lastUser,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { createdAt: { gte: today } } }),
      prisma.user.count({ where: { subscriptionTil: { gt: new Date() } } }),
      prisma.messageLog.count(),
      prisma.messageLog.count({ where: { createdAt: { gte: today } } }),
      prisma.chatLink.count({ where: { type: { in: ["group", "supergroup"] } } }),
      prisma.chatLink.count({ where: { type: { in: ["group", "supergroup"] }, enabled: true } }),
      prisma.payment.count({ where: { status: "pending" } }),
      prisma.user.findFirst({ orderBy: { createdAt: "desc" }, select: { telegramId: true, username: true, createdAt: true } }),
    ]);

    const lastUserLabel = lastUser
      ? `${lastUser.username ? `@${lastUser.username}` : lastUser.telegramId} (${formatDateTime(lastUser.createdAt)})`
      : "нет";

    return [
      "🛠 <b>Админ-панель</b>",
      "",
      "📊 <b>Сводка</b>",
      `👥 Пользователей всего: <b>${totalUsers}</b>`,
      `🆕 Новых сегодня: <b>${newUsersToday}</b>`,
      `💳 Активных подписок: <b>${activeSubs}</b>`,
      `✉️ Сообщений всего: <b>${totalMessages}</b>`,
      `📨 Сообщений сегодня: <b>${messagesToday}</b>`,
      `👥 Групп подключено: <b>${enabledGroups}</b> из ${totalGroups}`,
      `⏳ Ожидают оплаты: <b>${pendingPayments}</b>`,
      "",
      "🧾 <b>Последний пользователь</b>",
      escapeHtml(lastUserLabel),
      "",
      "Выберите действие ниже.",
    ].join("\n");
  } catch (e) {
    return [
      "🛠 <b>Админ-панель</b>",
      "",
      "Не удалось собрать статистику из базы.",
      `Ошибка: <code>${escapeHtml(e.message || "unknown")}</code>`,
    ].join("\n");
  }
};

const adminKb = () => ({
  inline_keyboard: [
    [{ text: "🔄 Обновить", callback_data: "admin_refresh" }],
    [{ text: "🔍 Найти пользователя", callback_data: "admin_find_user" }],
    [{ text: "👤 Последние пользователи", callback_data: "admin_recent_users" }],
    [{ text: "💳 Подписки", callback_data: "admin_sub_stats" }],
    [{ text: "📨 Логи сообщений", callback_data: "admin_logs" }],
  ],
});

// === Клавиатуры ===
const homeText = () => [
  "🤖 <b>AI Sales Assistant</b>",
  "",
  "Помогаю быстро готовить ответы клиентам и лидам.",
  "",
  "Что сделать сейчас:",
  "1) Нажми ✍️ <b>Подготовить ответ клиенту</b>",
  "2) Отправь сообщение клиента",
  "3) Получи готовый ответ менеджера",
  "4) Скопируй и отправь",
  "",
  "Пример:",
  "«Сколько стоит и когда сможете начать?» ->",
  "«Спасибо за интерес. Чтобы сориентировать вас точно, уточните, пожалуйста, какой объём и какой срок запуска для вас приоритетен?»",
  "",
  "🆓 Бесплатно: 5 черновиков в день.",
  "",
  "👇 Нажми кнопку ниже и попробуй.",
].join("\n");

const homeKb = uid => ({ inline_keyboard: [
  [{ text: "✍️ Подготовить ответ клиенту", callback_data: "quick_start" }],
  [{ text: "💳 Подписка", callback_data: "menu_sub" }],
  [{ text: "⚙️ Настройки", callback_data: "menu_settings" }],
  ...(!getSession(uid).trialUsed && !hasActiveSub({subscriptionTil: getSession(uid).subscriptionUntil}) ? [[{ text: "🎁 Пробная 0 ₽", callback_data: "buy_trial" }]] : []),
]});

const quickKb = uid => {
  const s = getSession(uid);
  return { inline_keyboard: [
    [{ text: `${s.delaySec===10?"✅ ":""}⏱ 10 сек`, callback_data:"delay_10" }, { text: `${s.delaySec===20?"✅ ":""}⏱ 20 сек`, callback_data:"delay_20" }],
    [{ text: "✍️ Ввести сообщение клиента", callback_data: "quick_input" }],
    ...(s.lastIncomingText ? [[{ text: "⚡ Ответить на последнее сообщение", callback_data: "quick_use_last" }]] : []),
    [{ text: "⬅ Назад", callback_data: "menu_home" }],
  ]};
};

const subKb = uid => {
  const s = getSession(uid);
  const isSub = hasActiveSub({ subscriptionTil: s.subscriptionUntil });
  return {
    inline_keyboard: [
      [{ text: isSub ? `✅ Активна до ${s.subscriptionUntil?.slice(0, 10)}` : "🎁 Пробная 0 ₽", callback_data: "buy_trial" }],
      [{ text: "💳 7 дней — 150 ₽", callback_data: "buy_7" }],
      [{ text: "💳 30 дней — 450 ₽", callback_data: "buy_30" }],
      [{ text: "💳 180 дней — 1990 ₽", callback_data: "buy_180" }],
      [{ text: "💳 365 дней — 3184 ₽", callback_data: "buy_365" }],
      [{ text: "⬅ Назад", callback_data: "menu_home" }],
    ],
  };
};

const replyImproveKb = () => ({
  inline_keyboard: [
    [{ text: "💰 Продать", callback_data: "improve_sell" }],
    [{ text: "❗ Обработать возражение", callback_data: "improve_objection" }],
    [{ text: "🔁 Переписать", callback_data: "improve_rewrite" }],
    [{ text: "🤝 Смягчить", callback_data: "improve_soften" }],
    [{ text: "📋 Скопировать", callback_data: "copy_draft" }],
    [{ text: "🏠 Главное меню", callback_data: "menu_home" }],
  ],
});

const helpText = () => [
  "📌 <b>Команды бота</b>",
  "",
  "/start - запустить бота",
  "/menu - открыть главное меню",
  "/help - показать список команд",
  "/limit - показать остаток бесплатных запросов",
  "/sub - открыть подписку",
  "",
  "Просто отправьте сообщение клиента, и я сразу подготовлю ответ.",
].join("\n");

const getRemainingFreeRequests = async uid => {
  const user = await ensureUser(uid).catch(() => null);
  if (hasActiveSub(user)) return null;
  if (typeof user?.freeRequestsUsed === "number") {
    return Math.max(0, FREE_REQUEST_LIMIT - user.freeRequestsUsed);
  }
  const state = await readState();
  if (typeof state.users[String(uid)]?.freeRequestsUsed === "number") {
    return Math.max(0, FREE_REQUEST_LIMIT - state.users[String(uid)].freeRequestsUsed);
  }
  const usage = getFreeUsage(uid);
  return Math.max(0, FREE_REQUEST_LIMIT - usage.count);
};

// === Логика отправки черновика ===
const sendDraft = async (bot, chatId, uid, incoming, isGroup = false) => {
  const s = getSession(uid);
  const u = await ensureUser(uid);
  const isSub = hasActiveSub(u);
  
  if (!isSub && isGroup) {
    const gs = groupHintState.get(uid) || { used: 0, usedDay: todayKey() };
    if (gs.usedDay !== todayKey()) { gs.used = 0; gs.usedDay = todayKey(); }
    if (gs.used >= GROUP_FREE_HINT_LIMIT) {
      return sendMessage(chatId, `🧾 Лимит подсказок для групп исчерпан (${GROUP_FREE_HINT_LIMIT}/день). Оформи подписку.`);
    }
    gs.used++;
    groupHintState.set(uid, gs);
  }

  if (s.dmEnabled && !isSub) {
    if (s.dmUsedDay !== todayKey()) { s.dmUsed = 0; s.dmUsedDay = todayKey(); }
    if (s.dmUsed >= DM_FREE_LIMIT) {
      return sendMessage(chatId, `🧾 Лимит черновиков исчерпан (${DM_FREE_LIMIT}/день).`);
    }
    s.dmUsed++;
  }

  await sendMessage(chatId, `⏳ Думаю… пришлю через ${s.delaySec} сек.`);
  cancelPending(uid);
  const token = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  s.pendingToken = token;
  s.lastIncomingText = incoming;

  s.pendingTimer = setTimeout(async () => {
    try {
      if (s.pendingToken !== token) return;
      const intent = await detectIntent(incoming);
      const draft = await generateSalesReply(incoming, intent);
      s.lastDraft = draft;
      s.pendingTimer = s.pendingToken = null;
      await bumpDailyStats({ aiReplies: { increment: 1 } });

      const msg = `📝 <b>Готовый ответ:</b>\n\n${escapeHtml(draft)}\n\n<i>(Скопируй и отправь)</i>` +
        (isSub ? "" : `\n\n<b>Хочешь ещё варианты?</b> Подписка открывает больше генераций.`);

      await sendMessage(chatId, msg, {
        parse_mode: "HTML",
        reply_markup: isSub
          ? {
              inline_keyboard: [
                [{ text: "💰 Продать", callback_data: "improve_sell" }],
                [{ text: "❗ Обработать возражение", callback_data: "improve_objection" }],
                [{ text: "🔁 Переписать", callback_data: "improve_rewrite" }],
                [{ text: "🤝 Смягчить", callback_data: "improve_soften" }],
                [{ text: "📋 Скопировать", callback_data: "copy_draft" }],
                [{ text: "🔄 Ещё вариант", callback_data: "regen_draft" }],
                [{ text: "🏠 Главное меню", callback_data: "menu_home" }],
              ],
            }
          : {
              inline_keyboard: [
                [{ text: "💰 Продать", callback_data: "improve_sell" }],
                [{ text: "❗ Обработать возражение", callback_data: "improve_objection" }],
                [{ text: "🔁 Переписать", callback_data: "improve_rewrite" }],
                [{ text: "🤝 Смягчить", callback_data: "improve_soften" }],
                [{ text: "📋 Скопировать", callback_data: "copy_draft" }],
                [{ text: "🎁 Пробная 0 ₽", callback_data: "buy_trial" }],
                [{ text: "🏠 Главное меню", callback_data: "menu_home" }],
              ],
            }
      });
      if (prisma) {
        await prisma.messageLog.create({ data: {
          user: { connect: { telegramId: String(uid) } },
          incomingText: incoming, replyText: draft, chatTelegramId: String(chatId),
        }}).catch(()=>{});
      }
    } catch (e) {
      console.error("sendDraft timer failed:", e);
      s.pendingTimer = s.pendingToken = null;
      const fallback = buildDraftReply(incoming, "", null, "sales").draft;
      s.lastDraft = fallback;
      await sendMessage(chatId, `📝 <b>Готовый ответ:</b>\n\n${escapeHtml(fallback)}\n\n<i>(Скопируй и отправь)</i>`, {
        parse_mode: "HTML",
        reply_markup: replyImproveKb(),
      }).catch(() => null);
    }
  }, s.delaySec * 1000);
};

// === Групповые подсказки ===
const notifyGroup = async (bot, targetId, msg, text) => {
  const key = `${msg.chat.id}:${msg.message_id}:${targetId}`;
  if (processedGroupSignals.has(key)) return;
  processedGroupSignals.add(key);
  const s = getSession(targetId);
  if (!hasActiveSub({subscriptionTil: s.subscriptionUntil}) && s.trialUsed) return;
  s.lastIncomingText = text;
  await sendMessage(targetId,
    `💬 <b>В группе "${escapeHtml(msg.chat.title||'Группа')}" вам вопрос:</b>\n${escapeHtml(text)}\n\nПодготовить ответ?`,
    { parse_mode: "HTML", reply_markup: { inline_keyboard: [
      [{ text: "✅ Подготовить", callback_data: "group_prepare" }],
      [{ text: "🚫 Не надо", callback_data: "group_ignore" }],
    ]}}
  );
};

// === Обработчики callback ===
const handleCallback = async (bot, query) => {
  const { data, message, from } = query;
  const chatId = message.chat.id, msgId = message.message_id, uid = from.id;
  await hydrateSession(uid, from.username);
  const s = getSession(uid);
  const isSub = hasActiveSub({subscriptionTil: s.subscriptionUntil});
  await answerCb(query.id);

  const actions = {
    menu_home: () => editMessage(chatId, msgId, homeText(), { parse_mode:"HTML", reply_markup: homeKb(uid) }),
    quick_start: () => editMessage(chatId, msgId, "✍️ <b>Подготовить ответ клиенту</b>\n\nПришлите сообщение клиента, и я подготовлю ответ менеджера по продажам.", { parse_mode:"HTML", reply_markup: quickKb(uid) }),
    connect_chat: () => actions.groups(),
    menu_settings: () => editMessage(chatId, msgId, "⚙️ Настройки", { parse_mode:"HTML", reply_markup: { inline_keyboard: [
      [{ text: "👥 Группы", callback_data: "groups" }], [{ text: "📩 Автоответчик (ЛС)", callback_data: "dm_auto_menu" }],
      [{ text: "🆘 Поддержка", callback_data: "support_start" }],
      [{ text: "🔄 Онбординг", callback_data: "onboarding" }], [{ text: "📜 Логи", callback_data: "menu_logs" }],
      [{ text: "⬅ Назад", callback_data: "menu_home" }]
    ]}}),
    support_start: () => {
      s.awaitingSupport = true;
      return editMessage(chatId, msgId, "🆘 <b>Поддержка</b>\n\nНапишите следующим сообщением, что случилось. Я перешлю это администраторам, и они ответят вам сюда.", {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "⬅ Назад", callback_data: "menu_settings" }]] },
      });
    },
    dm_auto_menu: async () => {
      s.dmEnabled = !s.dmEnabled;
      if (prisma) await prisma.user.update({ where: { telegramId: String(uid) }, data: { dmAutoEnabled: s.dmEnabled } }).catch(()=>{});
      else await patchFallbackUser(uid, { dmAutoEnabled: s.dmEnabled });
      editMessage(chatId, msgId, `📩 Автоответчик ${s.dmEnabled?'включён':'выключен'}.`, { reply_markup: homeKb(uid) });
    },
    menu_sub: () => editMessage(chatId, msgId, `💳 Подписка\nСтатус: ${isSub?`активна до ${s.subscriptionUntil?.slice(0,10)}`:"нет"}`, { parse_mode:"HTML", reply_markup: subKb(uid) }),
    buy_trial: async () => {
      if (s.trialUsed) return editMessage(chatId, msgId, "Пробная уже использована.");
      const until = new Date(); until.setDate(until.getDate()+TRIAL_DAYS);
      s.subscriptionUntil = until.toISOString(); s.trialUsed = true;
      if (prisma) await prisma.user.update({ where:{telegramId:String(uid)}, data:{subscriptionTil:until, trialUsed:true} }).catch(()=>{});
      else await patchFallbackUser(uid, { subscriptionTil: until.toISOString(), trialUsed: true });
      editMessage(chatId, msgId, `🎁 Пробная активирована до ${until.toISOString().slice(0,10)}`, { reply_markup: homeKb(uid) });
    },
    quick_input: () => { s.awaitingInput = true; sendMessage(chatId, "Пришлите сообщение клиента."); },
    quick_use_last: () => s.lastIncomingText && sendDraft(bot, chatId, uid, s.lastIncomingText),
    copy_draft: () => sendMessage(chatId, `📋 ${escapeHtml(s.lastDraft)}`, { parse_mode:"HTML" }),
    regen_draft: () => s.lastIncomingText && sendDraft(bot, chatId, uid, s.lastIncomingText),
    group_prepare: () => s.lastIncomingText && sendDraft(bot, chatId, uid, s.lastIncomingText, true),
    group_ignore: () => editMessage(chatId, msgId, "Ок, игнорирую."),
    groups: async () => {
      const groups = Object.values((await fallbackUser(uid)).groups||{});
      const kb = groups.map(g => ([{ text: `${g.enabled?'✅':'❌'} ${g.title}`, callback_data: `toggle_${g.id}` }]));
      kb.push([{ text: "⬅ Назад", callback_data: "menu_settings" }]);
      editMessage(chatId, msgId, "👥 Группы", { reply_markup:{inline_keyboard:kb} });
    },
    menu_logs: async () => {
      if (!prisma) return editMessage(chatId, msgId, "Логи через Prisma сейчас недоступны.", { reply_markup: { inline_keyboard: [[{ text: "⬅ Назад", callback_data: "menu_settings" }]] } });
      const logs = await prisma.messageLog.findMany({ where: { user: { telegramId: String(uid) } }, orderBy: { createdAt: "desc" }, take: 5 });
      const text = logs.map(l => `📥 ${l.incomingText}\n📤 ${l.replyText}`).join("\n\n") || "Нет логов.";
      editMessage(chatId, msgId, text, { reply_markup: { inline_keyboard: [[{ text: "⬅ Назад", callback_data: "menu_settings" }]] } });
    },
    onboarding: async () => {
      if (prisma) await prisma.user.update({ where:{telegramId:String(uid)}, data:{onboardingCompleted:false} }).catch(()=>{});
      else await patchFallbackUser(uid, { onboardingCompleted: false });
      editMessage(chatId, msgId, "Добро пожаловать! Я помогу готовить ответы клиентам.", { reply_markup:{inline_keyboard:[[{text:"🚀 Начать", callback_data:"onb_step2"}]]} });
    },
    onb_step2: () => editMessage(chatId, msgId, "1) Нажми «Подготовить ответ клиенту»\n2) Отправь сообщение клиента\n3) Получи готовый ответ", { reply_markup:{inline_keyboard:[[{text:"Готово", callback_data:"onb_done"}]]} }),
    onb_done: async () => { if (prisma) await prisma.user.update({ where:{telegramId:String(uid)}, data:{onboardingCompleted:true} }).catch(()=>{}); else await patchFallbackUser(uid, { onboardingCompleted: true }); actions.menu_home(); },
    admin_panel: async () => {
      if (!isAdmin(uid)) return;
      return editMessage(chatId, msgId, await getAdminDashboard(), { parse_mode: "HTML", reply_markup: adminKb() });
    },
    admin_refresh: async () => {
      if (!isAdmin(uid)) return;
      return editMessage(chatId, msgId, await getAdminDashboard(), { parse_mode: "HTML", reply_markup: adminKb() });
    },
    admin_recent_users: async () => {
      if (!isAdmin(uid)) return;
      if (!prisma) return editMessage(chatId, msgId, "Prisma недоступна, список пользователей временно недоступен.", { parse_mode: "HTML", reply_markup: adminKb() });
      const users = await prisma.user.findMany({
        orderBy: { createdAt: "desc" },
        take: 8,
        select: { telegramId: true, username: true, createdAt: true, subscriptionTil: true },
      }).catch(() => []);
      const text = [
        "👤 <b>Последние пользователи</b>",
        "",
        ...(users.length
          ? users.map((user, index) =>
              `${index + 1}. ${escapeHtml(user.username ? `@${user.username}` : user.telegramId)}\nID: <code>${escapeHtml(user.telegramId)}</code>\nСоздан: ${escapeHtml(formatDateTime(user.createdAt))}\nПодписка: ${escapeHtml(formatDateTime(user.subscriptionTil))}`
            )
          : ["Пока пусто."]),
      ].join("\n\n");
      return editMessage(chatId, msgId, text, { parse_mode: "HTML", reply_markup: adminKb() });
    },
    admin_sub_stats: async () => {
      if (!isAdmin(uid)) return;
      if (!prisma) return editMessage(chatId, msgId, "Prisma недоступна, статистика подписок временно недоступна.", { parse_mode: "HTML", reply_markup: adminKb() });
      const [active, expired, trialUsedCount] = await Promise.all([
        prisma.user.count({ where: { subscriptionTil: { gt: new Date() } } }).catch(() => 0),
        prisma.user.count({ where: { subscriptionTil: { lte: new Date() } } }).catch(() => 0),
        prisma.user.count({ where: { trialUsed: true } }).catch(() => 0),
      ]);
      const text = [
        "💳 <b>Подписки</b>",
        "",
        `Активных: <b>${active}</b>`,
        `Истекших: <b>${expired}</b>`,
        `Использовали trial: <b>${trialUsedCount}</b>`,
      ].join("\n");
      return editMessage(chatId, msgId, text, { parse_mode: "HTML", reply_markup: adminKb() });
    },
    admin_logs: async () => {
      if (!isAdmin(uid)) return;
      if (!prisma) return editMessage(chatId, msgId, "Prisma недоступна, логи временно недоступны.", { parse_mode: "HTML", reply_markup: adminKb() });
      const logs = await prisma.messageLog.findMany({
        orderBy: { createdAt: "desc" },
        take: 6,
        include: { user: { select: { telegramId: true, username: true } } },
      }).catch(() => []);
      const text = [
        "📨 <b>Последние логи сообщений</b>",
        "",
        ...(logs.length
          ? logs.map((log, index) => {
              const owner = log.user?.username ? `@${log.user.username}` : log.user?.telegramId || "unknown";
              const incoming = String(log.incomingText || "").slice(0, 80);
              const reply = String(log.replyText || "").slice(0, 80);
              return `${index + 1}. ${escapeHtml(owner)}\n🕒 ${escapeHtml(formatDateTime(log.createdAt))}\n📥 ${escapeHtml(incoming)}\n📤 ${escapeHtml(reply)}`;
            })
          : ["Логов пока нет."]),
      ].join("\n\n");
      return editMessage(chatId, msgId, text, { parse_mode: "HTML", reply_markup: adminKb() });
    },
  };

  if (actions[data]) return actions[data]();
  if (data.startsWith("improve_")) {
    if (!s.lastDraft) {
      return answerCb(query.id, { text: "Нет последнего ответа для улучшения", show_alert: true });
    }
    const mode = data.slice(8);
    await answerCb(query.id, { text: "Улучшаю ответ..." });
    const improved = await improveReply(s.lastDraft, mode);
    s.lastDraft = improved;
    return editMessage(chatId, msgId, `📝 <b>Обновлённый ответ:</b>\n\n${escapeHtml(improved)}\n\n<i>(Скопируй и отправь)</i>`, {
      parse_mode: "HTML",
      reply_markup: replyImproveKb(),
    });
  }
  if (data.startsWith("delay_")) { s.delaySec = parseInt(data.slice(6)); return editMessage(chatId, msgId, "⏱ Задержка обновлена", { reply_markup: quickKb(uid) }); }
  if (data.startsWith("toggle_")) {
    const gid = data.slice(7);
    const state = await readState();
    const userKey = String(uid);
    state.users[userKey] = state.users[userKey] || {
      telegramId: userKey,
      username: from.username || null,
      subscriptionTil: null,
      trialUsed: false,
      groups: {},
      onboardingCompleted: false,
    };
    const grp = state.users[userKey]?.groups?.[gid];
    if (grp) grp.enabled = !grp.enabled;
    else state.users[userKey].groups[gid] = { id: gid, enabled: true };
    await writeState(state);
    return actions.groups();
  }
  if (data.startsWith("buy_") && data !== "buy_trial") {
    const plan = PAYMENT_PLANS[data.slice(4)];
    if (!plan) return sendMessage(chatId, "Неизвестный тариф.");
    if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
      return sendMessage(chatId, "Оплата временно недоступна: не настроены ключи YooKassa.");
    }
    const returnUrl = PUBLIC_URL || `https://t.me/${BOT_USERNAME || from.username || ""}`;
    const payment = await axios.post(`${YOOKASSA_API}/payments`, {
      amount:{ value: String(plan.amount.toFixed(2)), currency:"RUB" },
      capture:true,
      confirmation:{ type:"redirect", return_url: returnUrl },
      description:`Подписка ${plan.label}`,
      metadata:{ user_id:String(uid), plan_days: String(plan.days), plan_amount: String(plan.amount) },
    }, {
      headers:{
        ...getYooKassaHeaders(),
        "Idempotence-Key": `${uid}-${plan.days}-${Date.now()}`,
      }
    }).catch(error => error);
    if (payment instanceof Error || !payment?.data?.confirmation?.confirmation_url) {
      const details = payment?.response?.data?.description || payment?.message || "unknown";
      console.error("YooKassa create payment failed:", details);
      return sendMessage(chatId, `Ошибка создания платежа.\nПричина: ${details}`);
    }
    await persistPayment({
      providerId: payment.data.id,
      telegramUserId: uid,
      amount: plan.amount,
      duration: plan.days,
      status: payment.data.status || "pending",
      chatId: String(chatId),
      messageId: msgId,
      plan: data.slice(4),
    });
    trackBillingEvent("payment_created", { providerId: payment.data.id, userId: uid, plan: data.slice(4) });
    return editMessage(chatId, msgId, `💳 Оплатите ${plan.amount} ₽ за ${plan.label}`, { reply_markup:{inline_keyboard:[
      [{ text: "Оплатить", url: payment.data.confirmation.confirmation_url }],
      [{ text: "✅ Я оплатил", callback_data: `check_${payment.data.id}` }],
    ]}});
  }
  if (data.startsWith("check_")) {
    const pid = data.slice(6);
    const payment = await axios.get(`${YOOKASSA_API}/payments/${pid}`, {
      headers: getYooKassaHeaders(),
    }).catch(()=>null);
    if (payment?.data?.status !== "succeeded") return answerCb(query.id, { text:"Оплата не завершена", show_alert:true });
    const synced = await syncPaymentStatus(payment.data);
    if (synced?.until) {
      const until = synced.until;
      s.subscriptionUntil = until.toISOString();
      return editMessage(chatId, msgId, `✅ Подписка активирована до ${until.toISOString().slice(0,10)}`, { reply_markup: homeKb(uid) });
    }
    return answerCb(query.id, { text:"Не удалось активировать подписку", show_alert:true });
  }
  // Админка
  if (data === "admin_find_user") {
    if (!isAdmin(uid)) return;
    adminWaitingForUser = true; adminReplyChat = chatId;
    return sendMessage(chatId, "Введите Telegram ID пользователя:");
  }
};

// === Обработка сообщений ===
const handleMessage = async (bot, msg) => {
  const chatId = msg.chat.id, uid = msg.from.id, text = msg.text?.trim();
  if (!uid) return;
  cacheUsername(msg.from);
  
  // Сохраняем чат в список
  if (prisma) {
    await prisma.chatLink.upsert({
      where: { telegramChatId_userTelegramId: { telegramChatId: String(chatId), userTelegramId: String(uid) } },
      update: { title: msg.chat.title || msg.chat.username || null, type: msg.chat.type },
      create: { telegramChatId: String(chatId), userTelegramId: String(uid), title: msg.chat.title || msg.chat.username || null, type: msg.chat.type, enabled: false },
    }).catch(()=>{});
  }

  if (msg.chat.type !== "private") return;
  if (!text) return;
  await hydrateSession(uid, msg.from.username);
  await bumpDailyStats({ messages: { increment: 1 } });
  if (text.startsWith("/")) {
    const command = text.split(/\s+/)[0].toLowerCase();
    if (command === "/start" || command === "/menu") {
      return sendMessage(chatId, homeText(), { parse_mode: "HTML", reply_markup: homeKb(uid) });
    }
    if (command === "/help") {
      return sendMessage(chatId, helpText(), { parse_mode: "HTML", reply_markup: homeKb(uid) });
    }
    if (command === "/limit") {
      const remaining = await getRemainingFreeRequests(uid);
      if (remaining === null) {
        return sendMessage(chatId, "♾️ У вас активна подписка. Лимит не ограничен.");
      }
      return sendMessage(chatId, `🧾 Осталось бесплатных запросов: ${remaining} из ${FREE_REQUEST_LIMIT}`);
    }
    if (command === "/sub") {
      return sendMessage(chatId, "💳 Подписка", { parse_mode: "HTML", reply_markup: subKb(uid) });
    }
    return sendMessage(chatId, helpText(), { parse_mode: "HTML", reply_markup: homeKb(uid) });
  }
  const access = await salesAccessMiddleware(uid, msg.from.username);
  if (!access.allowed) {
    return sendMessage(chatId, access.reason);
  }
  const s = getSession(uid);
  s.awaitingInput = false;
  s.awaitingSupport = false;
  return sendDraft(bot, chatId, uid, text);
};

// === Админ-продление ===
const handleAdminExtend = async (bot, query) => {
  const { data, message, from } = query;
  if (!isAdmin(from.id)) return;
  if (!prisma) return answerCb(query.id, { text: "Prisma недоступна" });
  const uid = data.split("_")[2];
  const days = data.includes("extend30") ? 30 : data.includes("extend90") ? 90 : 365;
  const user = await prisma.user.findUnique({ where: { id: Number(uid) } });
  if (!user) return answerCb(query.id, { text: "Пользователь не найден" });
  const until = new Date(user.subscriptionTil || Date.now());
  until.setDate(until.getDate() + days);
  await prisma.user.update({ where: { id: Number(uid) }, data: { subscriptionTil: until } });
  editMessage(message.chat.id, message.message_id, `✅ Подписка продлена на ${days} дней до ${until.toLocaleDateString()}`);
};

// === Сервер ===
app.post(`/webhook/${TELEGRAM_WEBHOOK_SECRET}`, async (req, res) => {
  res.sendStatus(200);
  const upd = req.body;
  if (upd.callback_query) {
    if (upd.callback_query.data.startsWith("admin_extend")) await handleAdminExtend(bot, upd.callback_query);
    else await handleCallback(bot, upd.callback_query);
  }
  if (upd.message) await handleMessage(bot, upd.message);
});

app.post(YOOKASSA_WEBHOOK_PATH, async (req, res) => {
  res.sendStatus(200);
  const paymentObject = req.body?.object;
  if (!paymentObject?.id) return;
  const synced = await syncPaymentStatus(paymentObject);
  if (synced?.record?.user?.telegramId && synced?.until) {
    const telegramId = synced.record.user.telegramId;
    getSession(telegramId).subscriptionUntil = synced.until.toISOString();
    await sendMessage(telegramId, `✅ Подписка активирована до ${synced.until.toISOString().slice(0,10)}`).catch(() => null);
  }
});

// === Запуск ===
const bot = { sendMessage, editMessage, answerCb, __origSendMessage: sendMessage };
bot.__origSendMessage = sendMessage;

app.listen(PORT, async () => {
  try {
    await tg("setMyCommands", { commands: TELEGRAM_COMMANDS });
  } catch (e) {
    console.error("Failed to set commands:", e.message);
  }
  if (TELEGRAM_MODE === "webhook" && PUBLIC_URL) {
    try {
      await tg("setWebhook", { url: `${PUBLIC_URL}/webhook/${TELEGRAM_WEBHOOK_SECRET}` });
      console.log("Webhook set");
    } catch (e) {
      console.error("Failed to set webhook:", e.message);
    }
  } else {
    console.log("Polling mode");
    let offset = 0;
    while (true) {
      try {
        const updates = await tg("getUpdates", { offset, timeout: 30 });
        for (const upd of updates) {
          offset = upd.update_id + 1;
          if (upd.callback_query) {
            if (upd.callback_query.data.startsWith("admin_extend")) await handleAdminExtend(bot, upd.callback_query);
            else await handleCallback(bot, upd.callback_query);
          }
          if (upd.message) await handleMessage(bot, upd.message);
        }
      } catch (e) { await new Promise(r=>setTimeout(r,1000)); }
    }
  }
  console.log(`Listening on ${PORT}`);
});
