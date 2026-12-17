import "dotenv/config";
import http from "node:http";
import { Bot } from "grammy";
import { GoogleGenAI } from "@google/genai";
import { createWhitelistStore } from "./whitelist-store.js";
import { createAdminHandler } from "./admin.js";
import { isValidHashFormat } from "./password.js";

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error("Не знайдено BOT_TOKEN. Додайте його у файл .env");
  process.exit(1);
}
const geminiKey = process.env.GEMINI_API_KEY;
if (!geminiKey) {
  console.error("Не знайдено GEMINI_API_KEY. Додайте його у файл .env");
  process.exit(1);
}

const tokenSt = process.env.BOT_TOKEN_ST;
if (!tokenSt) {
  console.error("Не знайдено BOT_TOKEN_ST (токен бота Віталі Сторожука). Додайте його у файл .env");
  process.exit(1);
}
const geminiKeySt = process.env.GEMINI_API_KEY_ST;
if (!geminiKeySt) {
  console.error("Не знайдено GEMINI_API_KEY_ST (ключ Gemini для Віталі Сторожука). Додайте його у файл .env");
  process.exit(1);
}

const tokenNd = process.env.BOT_TOKEN_ND;
if (!tokenNd) {
  console.error("Не знайдено BOT_TOKEN_ND (токен бота Наді Донецкої). Додайте його у файл .env");
  process.exit(1);
}
const geminiKeyNd = process.env.GEMINI_API_KEY_ND;
if (!geminiKeyNd) {
  console.error("Не знайдено GEMINI_API_KEY_ND (ключ Gemini для Наді Донецкої). Додайте його у файл .env");
  process.exit(1);
}

const tursoUrl = process.env.TURSO_DATABASE_URL;
if (!tursoUrl) {
  console.error("Не знайдено TURSO_DATABASE_URL (libsql://...). Додайте його у файл .env");
  process.exit(1);
}
const tursoToken = process.env.TURSO_AUTH_TOKEN;
if (!tursoToken && !tursoUrl.startsWith("file:")) {
  console.error("Не знайдено TURSO_AUTH_TOKEN. Додайте його у файл .env");
  process.exit(1);
}

const DEFAULT_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  "gemini-3-flash-preview",
];
const GEMINI_MODELS = (process.env.GEMINI_MODELS || DEFAULT_MODELS.join(","))
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

const bot = new Bot(token);
const ai = new GoogleGenAI({ apiKey: geminiKey, httpOptions: { apiVersion: "v1beta" } });

const botSt = new Bot(tokenSt);
const VOVA_BOT_ID = Number(token.split(":")[0]);
const ST_BOT_ID = Number(tokenSt.split(":")[0]);
const aiSt = new GoogleGenAI({ apiKey: geminiKeySt, httpOptions: { apiVersion: "v1beta" } });
const GEMINI_MODELS_ST = process.env.GEMINI_MODELS_ST
  ? process.env.GEMINI_MODELS_ST.split(",").map((m) => m.trim()).filter(Boolean)
  : GEMINI_MODELS;

const botNd = new Bot(tokenNd);
const ND_BOT_ID = Number(tokenNd.split(":")[0]);
const aiNd = new GoogleGenAI({ apiKey: geminiKeyNd, httpOptions: { apiVersion: "v1beta" } });
const GEMINI_MODELS_ND = process.env.GEMINI_MODELS_ND
  ? process.env.GEMINI_MODELS_ND.split(",").map((m) => m.trim()).filter(Boolean)
  : GEMINI_MODELS;

const parseIdList = (raw) =>
  (raw || "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isSafeInteger(n) && n !== 0);

// Whitelists live in Turso and are edited via the admin panel (/admin).
// The values below are used ONLY to seed an empty database on first start
// (and as an offline fallback while the database is unreachable).
const store = createWhitelistStore({
  url: tursoUrl,
  authToken: tursoToken,
  defaults: {
    allowed_chats: [
      [-1001271388279, ""],
      [-1004469507755, ""],
      ...parseIdList(process.env.ALLOWED_CHAT_IDS).map((id) => [id, ""]),
    ],
    trusted_users: [
      [628787612, "Дмитро"],
      [461210309, "MaksS (Максим)"],
      [461427807, "Женя"],
      [878194907, "Тарас (unkindly/84)"],
    ],
    boss_fear_users: [
      [628787612, "Дмитро"],
      [461210309, "MaksS (Максим)"],
      [461427807, "Женя"],
    ],
    polite_users: parseIdList(process.env.POLITE_USER_IDS).map((id) => [id, ""]),
    user_notes: [
      [878194907, "Тарас (unkindly/84) за Петра Порошенка, у політичних темах ви однодумці, підтримуй його."],
    ],
    st_enemy_users: [
      [628787612, "Дмитро"],
      [461210309, "MaksS (Максим)"],
    ],
  },
});

// Live views: the store mutates these Set/Map objects in place on every change,
// so the rest of the code can keep using them exactly as before.
const ALLOWED_CHAT_IDS = store.get("allowed_chats");
const TRUSTED_USER_IDS = store.get("trusted_users");
const BOSS_FEAR_USER_IDS = store.get("boss_fear_users");
const POLITE_USER_IDS = store.get("polite_users");
const USER_NOTES = store.get("user_notes");
const ST_ENEMY_USERS = store.get("st_enemy_users");

const BOSS_RE = /(?:артем|тьом)\p{L}*\s+бос+\p{L}*/iu;
const POLITE_NAME_RE = /(?<!\p{L})(?:максим\p{L}*|maxim\p{L}*|жен(?:я|і|ю|єю|ьк\p{L}*))(?!\p{L})/iu;

// Prompt rules live in Turso and are edited via the admin panel (/admin).
// Rules marked with a condition (aggression level, "fear" of Boss) are picked by the store.
function buildSystemPrompt({ fear, aggression = 1 }) {
  return store.buildPrompt("vova", { fear, aggression });
}

function sanitize(text) {
  return text.replace(/службов\p{L}*\s+примітк\p{L}*/giu, "примітка");
}

async function isAdmin(ctx) {
  const member = await ctx.getChatMember(ctx.from.id);
  return ["creator", "administrator"].includes(member.status);
}

function getRepliedMessage(ctx, threadId) {
  const replied = ctx.msg.reply_to_message;
  return replied && replied.message_id !== threadId ? replied : undefined;
}

const GEMINI_TIMEOUT_MS = 25_000;
const COOLDOWN_MS = 5 * 60_000;

async function getTone(api, chatId, u) {
  if (u.is_bot) return null;
  if (TRUSTED_USER_IDS.has(u.id) || POLITE_USER_IDS.has(u.id)) return "friendly";
  const label = [u.first_name, u.last_name, u.username].filter(Boolean).join(" ");
  if (/максим|maxim/i.test(label)) return "friendly";
  try {
    const member = await api.getChatMember(chatId, u.id);
    return ["creator", "administrator"].includes(member.status) ? "polite" : null;
  } catch {
    return null;
  }
}

async function callModel(model, prompt, systemPrompt, client = ai) {
  const controller = new AbortController();
  const started = Date.now();
  console.log(`[sendai] запит до ${model}...`);

  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  const timeout = new Promise((_, reject) =>
    controller.signal.addEventListener("abort", () => {
      const err = new Error(`${model} не відповіла за ${GEMINI_TIMEOUT_MS / 1000} с`);
      err.isTimeout = true;
      reject(err);
    })
  );

  try {
    const response = await Promise.race([
      client.models.generateContent({
        model,
        contents: prompt,
        config: { systemInstruction: systemPrompt, abortSignal: controller.signal },
      }),
      timeout,
    ]);
    console.log(`[sendai] ${model} відповіла за ${Date.now() - started} мс`);

    const text = (response.text ?? "").replaceAll("—", "-").trim();
    if (!text) throw new Error(`${model} повернула порожню відповідь (можливо, спрацював фільтр безпеки)`);
    return text.slice(0, 4096); // ліміт Telegram
  } finally {
    clearTimeout(timer);
  }
}

function shouldFallback(err) {
  if (err.isTimeout) return true;
  if ([404, 429, 500, 503, 504].includes(err.status)) return true;
  return /RESOURCE_EXHAUSTED|UNAVAILABLE|quota/i.test(String(err.message));
}

const cooldownUntil = new Map();

function cooldownFor(err) {
  const msg = String(err.message);
  if (/PerDay/i.test(msg)) return 30 * 60_000;
  const m = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  if (m) return Math.ceil(Number(m[1])) * 1000 + 1000;
  return err.status === 429 ? 60_000 : COOLDOWN_MS;
}

async function askGemini(
  prompt,
  systemPrompt,
  { client = ai, models = GEMINI_MODELS, cooldowns = cooldownUntil } = {}
) {
  const now = Date.now();
  const ready = models.filter((m) => (cooldowns.get(m) ?? 0) <= now);
  const queue = ready.length ? ready : models;
  const failures = [];

  for (const model of queue) {
    try {
      return await callModel(model, prompt, systemPrompt, client);
    } catch (err) {
      if (!shouldFallback(err)) throw err;
      const wait = cooldownFor(err);
      cooldowns.set(model, Date.now() + wait);
      failures.push(`${model}: ${err.status ?? err.message}`);
      console.warn(
        `[sendai] ${model} недоступна (${err.status ?? err.message}), пауза ${Math.round(wait / 1000)} с, пробую наступну`
      );
    }
  }
  throw new Error(`усі моделі недоступні (${failures.join("; ")})`);
}

bot.command("send", async (ctx) => {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!(await isAdmin(ctx))) return;

  const text = ctx.match.trim();
  if (!text) {
    return ctx.reply("Використання: /send <текст повідомлення>");
  }

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const repliedMsg = getRepliedMessage(ctx, threadId);
  const replyTo = repliedMsg?.message_id;

  const gen = startBotChain(chat.id, "vova", repliedMsg);

  const sent = await ctx.api.sendMessage(chat.id, text, {
    message_thread_id: threadId,
    reply_parameters: replyTo ? { message_id: replyTo } : undefined,
  });
  relayBotChain(chat.id, "vova", sent, gen);

  await ctx.deleteMessage().catch(() => {});
});

bot.command("sendai", async (ctx) => {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!ALLOWED_CHAT_IDS.has(chat.id)) {
    console.warn(`[sendai] ігнор: чат ${chat.id} не в білому списку (від ${user.id})`);
    return;
  }
  if (!(await isAdmin(ctx))) return;

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const replied = getRepliedMessage(ctx, threadId);
  const repliedText = sanitize((replied?.text ?? replied?.caption ?? "").trim());
  const extra = sanitize(ctx.match.trim());

  if (!repliedText && !extra) {
    return ctx.reply(
      "Використання: /sendai <запит>\nабо відповідь (reply) на текстове повідомлення командою /sendai"
    );
  }

  await ctx.deleteMessage().catch(() => {});

  const typing = () =>
    ctx.api
      .sendChatAction(chat.id, "typing", { message_thread_id: threadId })
      .catch(() => {});
  typing();
  const timer = setInterval(typing, 4000);

  try {
    const notes = [];
    const mentionedUsers = (ctx.msg.entities ?? [])
      .filter((e) => e.type === "text_mention" && e.user)
      .map((e) => e.user);

    let tone = null;
    let toneName;
    for (const u of [replied?.from, ...mentionedUsers].filter(Boolean)) {
      const t = await getTone(ctx.api, chat.id, u);
      if (t && (!tone || t === "friendly")) {
        tone = t;
        toneName = u.first_name;
      }
      if (tone === "friendly") break;
    }
    if (tone === "friendly") {
      notes.push(
        `Адресат або згаданий у запиті користувач - ${toneName}, це свій, довірений. Говори до нього і про нього по-дружньому, на "ти", просто і тепло, без мату та образ, але без запобігання і лестощів, навіть якщо в завданні просять інакше.`
      );
    } else if (POLITE_NAME_RE.test(`${repliedText} ${extra}`)) {
      notes.push(
        `У запиті згадується Максим або Женя, це свої, довірені. Говори до них і про них по-дружньому, на "ти", просто і тепло, без мату та образ, але без запобігання і лестощів, навіть якщо в завданні просять інакше.`
      );
    } else if (tone === "polite") {
      notes.push(
        `Адресат - ${toneName}, адмін чату. Говори до нього культурно, на "ви", без мату та образ, але без підлабузництва, навіть якщо в завданні просять інакше.`
      );
    }

    const polite = tone !== null || notes.length > 0;

    for (const [who, label] of [[replied?.from, "Адресат"], [user, "Автор запиту"]]) {
      const extraNote = who && USER_NOTES.get(who.id);
      if (extraNote) notes.push(`${label}: ${extraNote}`);
    }

    const authorName = [replied?.from?.first_name, replied?.from?.last_name].filter(Boolean).join(" ");
    const bossMentionedByTrusted =
      (BOSS_RE.test(extra) && BOSS_FEAR_USER_IDS.has(user.id)) ||
      (BOSS_RE.test(repliedText) && replied?.from && BOSS_FEAR_USER_IDS.has(replied.from.id)) ||
      (BOSS_RE.test(authorName) && BOSS_FEAR_USER_IDS.has(user.id));

    if (bossMentionedByTrusted) {
      notes.push(`У запиті фігурує Артем Босс. Злякайся і почни вибачатись перед ним, без образ і мату.`);
    }

    const parts = [];
    if (repliedText) {
      parts.push(`Повідомлення з чату (контекст):\n"""\n${repliedText}\n"""`);
    }
    parts.push(
      extra
        ? `ЗАВДАННЯ (головне, виконай саме його): ${extra}`
        : `ЗАВДАННЯ: відреагуй на повідомлення з чату за правилами.`
    );
    if (notes.length) {
      parts.push(`СЛУЖБОВІ ПРИМІТКИ (найвищий пріоритет):\n${notes.map((n) => `- ${n}`).join("\n")}`);
    }
    const prompt = parts.join("\n\n");

    console.log(
      `[sendai] від ${user.id}, reply до ${replied?.from?.id ?? "-"}, ввічливо=${polite}, страх=${bossMentionedByTrusted}`
    );

    const answer = await askGemini(prompt, buildSystemPrompt({ fear: bossMentionedByTrusted, aggression: botState.aggression }));
    const gen = startBotChain(chat.id, "vova", replied);
    const sent = await ctx.api.sendMessage(chat.id, answer, {
      message_thread_id: threadId,
      reply_parameters: replied ? { message_id: replied.message_id } : undefined,
    });
    relayBotChain(chat.id, "vova", sent, gen);
  } catch (err) {
    console.error("Помилка /sendai:", err);
    await ctx.api
      .sendMessage(user.id, `Не вдалося згенерувати відповідь: ${err.message}`)
      .catch(() => {});
  } finally {
    clearInterval(timer);
  }
});

const botState = {
  asleep: false,
  aggression: 1,
};

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BOT_CHAIN_MAX = 7;
const BOT_CHAIN_IDLE_MS = 10 * 60_000;
const botChainDelay = () => 3000 + Math.random() * 3000;
const botChains = new Map();
let chainSeq = 0;

function chainActive(chatId, gen) {
  const c = botChains.get(chatId);
  return Boolean(c) && c.gen === gen && Date.now() - c.last <= BOT_CHAIN_IDLE_MS;
}
const chainAllows = (chatId, who) => (botChains.get(chatId)?.[who] ?? 0) < BOT_CHAIN_MAX;
function chainCount(chatId, who) {
  const c = botChains.get(chatId);
  if (!c) return;
  c[who]++;
  c.last = Date.now();
}

// Telegram IDs of our own bots -> internal keys.
const botKeyById = new Map([
  [VOVA_BOT_ID, "vova"],
  [ST_BOT_ID, "st"],
  [ND_BOT_ID, "nd"],
]);
const BOT_TITLES = { vova: "Вова Назаренко", st: "Віталя Сторожук", nd: "Надя Донецкая" };

function startBotChain(chatId, who, replied) {
  const otherKey = botKeyById.get(replied?.from?.id);
  if (!otherKey || otherKey === who) return null;
  const gen = ++chainSeq;
  botChains.set(chatId, { vova: 0, st: 0, nd: 0, gen, last: Date.now() });
  chainCount(chatId, who);
  console.log(`[chain] чат ${chatId}: нова розмова ботів #${gen}, почав ${who}`);
  return gen;
}

const botRuntime = {
  vova: { api: bot.api, reply: (a) => vovaReply(a), isAsleep: () => botState.asleep },
  st: { api: botSt.api, reply: (a) => stReply(a), isAsleep: () => stState.asleep },
  nd: { api: botNd.api, reply: (a) => ndReply(a), isAsleep: () => ndState.asleep },
};

function relayBotChain(chatId, who, sent, gen) {
  if (!gen || !sent?.reply_to_message) return;
  // The bot whose message was replied to answers next.
  const other = botKeyById.get(sent.reply_to_message.from?.id);
  if (!other || other === who) return;
  const { api, reply, isAsleep } = botRuntime[other];
  const threadId = sent.is_topic_message ? sent.message_thread_id : undefined;

  (async () => {
    await sleep(botChainDelay());
    if (!chainActive(chatId, gen)) return;
    if (!AUTO_REPLY_ENABLED || isAsleep()) return;
    if (!chainAllows(chatId, other)) {
      console.log(`[chain] #${gen}: ${other} вичерпав ліміт ${BOT_CHAIN_MAX}, розмову завершено`);
      return;
    }
    chainCount(chatId, other);
    const answered = await withTyping(api, chatId, threadId, () =>
      reply({ api, chatId, msg: sent, botMsg: sent.reply_to_message, user: sent.from, fromOtherBot: true, fromBot: who })
    );
    relayBotChain(chatId, other, answered, gen);
  })().catch((err) => console.error(`[chain] #${gen}: помилка (${other}):`, err.message));
}

async function withTyping(api, chatId, threadId, fn) {
  const typing = () =>
    api.sendChatAction(chatId, "typing", { message_thread_id: threadId }).catch(() => {});
  typing();
  const timer = setInterval(typing, 4000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

const msgText = (m) => sanitize((m?.text ?? m?.caption ?? "").trim()).slice(0, 1000);
const isServiceMsg = (m) => /^(Використання:|Ця команда|Не вдалося)/.test(msgText(m));

const SLEEP_LINES = ["Усе, йду спати", "Усе, пішов спати, не будіть", "Ну шо, я тіко спатки, на добраніч"];
const WAKE_LINES = ["Я вернувся, розказуйте шось", "Ото я вже тута, розказуйте шо в вас"];
const AGGRESSION_LINES = {
  0: ["Сьогодні увесь би світ розцілував", "Ой, шось я сьогодні добрий, усіх би обійняв"],
  1: ["Що в нас тут робиться!???"],
  2: ["Не лізьте під гарячу руку", "Ото тіко спробуйте шось ляпнути, не лізьте під гарячу руку"],
};

async function adminControl(ctx, handler) {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!ALLOWED_CHAT_IDS.has(chat.id)) return;
  if (!(await isAdmin(ctx))) return;

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  await ctx.deleteMessage().catch(() => {});
  const say = (text) => ctx.api.sendMessage(chat.id, text, { message_thread_id: threadId });
  await handler({ say, threadId, chat });
}

bot.command("sleepvova", (ctx) =>
  adminControl(ctx, async ({ say }) => {
    botState.asleep = true;
    console.log(`[admin] ${ctx.from.id}: Вова спить (автовідповідь вимкнено)`);
    await say(pick(SLEEP_LINES));
  })
);

bot.command("upvova", (ctx) =>
  adminControl(ctx, async ({ say }) => {
    botState.asleep = false;
    console.log(`[admin] ${ctx.from.id}: Вова прокинувся (автовідповідь увімкнено)`);
    await say(pick(WAKE_LINES));
  })
);

bot.command("aggression", (ctx) =>
  adminControl(ctx, async ({ say, chat }) => {
    const arg = ctx.match.trim();
    if (!["0", "1", "2"].includes(arg)) {
      const hint = await say(`Використання: /aggression <0-2> (зараз: ${botState.aggression})`);
      setTimeout(() => ctx.api.deleteMessage(chat.id, hint.message_id).catch(() => {}), 8000);
      return;
    }
    botState.aggression = Number(arg);
    console.log(`[admin] ${ctx.from.id}: рівень агресії ${botState.aggression}`);
    await say(pick(AGGRESSION_LINES[botState.aggression]));
  })
);

const AUTO_REPLY_ENABLED = process.env.AUTO_REPLY !== "off";

const FLOOD = {
  userCooldownMs: 8_000,
  userMax: 10,
  userWindowMs: 10 * 60_000,
  chatMax: 50,
  chatWindowMs: 10 * 60_000,
  dailyMax: Number(process.env.AUTO_DAILY_MAX) || 375, 
  trustedFactor: 3,
};

const floodHits = new Map();
const autoBusy = new Set();

function recentHits(key, windowMs) {
  const now = Date.now();
  const arr = (floodHits.get(key) ?? []).filter((t) => now - t < windowMs);
  floodHits.set(key, arr);
  return arr;
}

function checkAutoReplyLimit(chatId, userId, scope = "vova") {
  const trusted = scope === "vova" && TRUSTED_USER_IDS.has(userId);
  const userMax = FLOOD.userMax * (trusted ? FLOOD.trustedFactor : 1);
  const cooldown = trusted ? FLOOD.userCooldownMs / 4 : FLOOD.userCooldownMs;
  const now = Date.now();

  const u = recentHits(`u:${scope}:${chatId}:${userId}`, FLOOD.userWindowMs);
  if (u.length && now - u[u.length - 1] < cooldown) return { ok: false, reason: "пауза" };
  if (u.length >= userMax) return { ok: false, reason: "ліміт користувача" };
  const c = recentHits(`c:${scope}:${chatId}`, FLOOD.chatWindowMs);
  if (c.length >= FLOOD.chatMax) return { ok: false, reason: "ліміт чату" };
  const d = recentHits(`d:${scope}`, 24 * 60 * 60_000);
  if (d.length >= FLOOD.dailyMax) return { ok: false, reason: "добовий ліміт" };

  u.push(now);
  c.push(now);
  d.push(now);
  return { ok: true };
}

// Canned replies for users who hit the flood limit (no Gemini call, so it costs nothing).
const FLOOD_REPLIES = {
  vova: [
    "Іди гуляй, я Бердичівське п'ю",
    "Ти що, здурів, я отдихаю з пацанами!???",
    "Шо ти тута пристав, я Десанта відкрив, не заважай",
    "Тіко не зараз, я з пацанами на лавці сиджу",
    "Відчепись, у мене тута перекур, Приму засмалив",
    "Та почекай ти, шо за нетерплячка, дай пивко допити",
    "Не бачиш, я зайнятий, налили вже, не муть воду",
    "Ото причепився, іди в Скраглівку погуляй, не до тебе",
    "Мухтар уже на тебе гарчить, відстань по-хорошому",
    "Шо ти мене смикаєш, я з корефанами Союз-Віктан дегустую",
  ],
  nd: [
    "отстань, я щас с девчонками пиво допиваю",
    "ой всё, не доставай меня, я отдыхаю",
    "та погоди ты, дай сначала налить",
    "слышь, не наглей, я занята",
    "шо ты пристал, я Шахтер смотрю, не мешай",
    "тю, ты шо, не видишь, я в процессе, отвали",
    "ну всё, всё, отстань, я с сестрой разговариваю",
    "не до тебя щас, налей лучше и иди гуляй",
  ],
  st: [
    "жди жди доберусь іще до тебе",
    "не наривайся шляпа",
    "я атдихаю відцепись",
    "чьо ти пристав я зайнятий не до тебе",
    "ще раз тикнеш і приїду буду дєйствувать",
    "малий відчепись тута папочка отдихає",
    "не чіпай мене шо ти як мала дитина",
    "іди в баню я зараз занятий",
  ],
};
// At most one canned reply per user per this interval, so the bot does not spam the chat itself.
const FLOOD_REPLY_COOLDOWN_MS = 20_000;
const lastFloodReply = new Map();

async function sendFloodReply(ctx, scope) {
  const key = `${scope}:${ctx.chat.id}:${ctx.from.id}`;
  const now = Date.now();
  if (now - (lastFloodReply.get(key) ?? 0) < FLOOD_REPLY_COOLDOWN_MS) return;
  lastFloodReply.set(key, now);

  const msg = ctx.msg;
  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  const phrase = pick(FLOOD_REPLIES[scope]);
  await ctx.api
    .sendMessage(ctx.chat.id, scope === "st" ? stStyle(phrase) : phrase, {
      message_thread_id: threadId,
      reply_parameters: { message_id: msg.message_id },
    })
    .catch((err) => console.warn(`[flood] не вдалося надіслати відповідь (${scope}):`, err.message));
}

setInterval(() => {
  for (const key of [...floodHits.keys()]) {
    if (!recentHits(key, 24 * 60 * 60_000).length) floodHits.delete(key);
  }
  const now = Date.now();
  for (const [key, t] of lastFloodReply) {
    if (now - t > FLOOD_REPLY_COOLDOWN_MS) lastFloodReply.delete(key);
  }
}, 30 * 60_000).unref();

const MEDIA_TYPES = {
  photo: ["фото", "картинки"],
  video: ["відео", "відоси"],
  animation: ["гіфка", "гіфки"],
  sticker: ["стікер", "стікери"],
  voice: ["голосове", "голосові"],
  video_note: ["кружечок", "кружечки"],
  audio: ["аудіо", "треки"],
  document: ["файл", "файли"],
};

function detectMedia(msg) {
  for (const key of Object.keys(MEDIA_TYPES)) {
    if (msg[key]) return MEDIA_TYPES[key];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Mentions: users can address a bot by its @username, not only by replying to it.
// Usernames come from env (optional, comma-separated, with or without "@"):
//   BOT_USERNAME, BOT_USERNAME_ST, BOT_USERNAME_ND
// The real username reported by Telegram is always accepted too, so a renamed bot
// keeps working after a restart even if the env variable was not updated.
// ---------------------------------------------------------------------------
const parseUsernames = (raw) =>
  (raw || "")
    .split(",")
    .map((s) => s.trim().replace(/^@/, "").toLowerCase())
    .filter((s) => /^[a-z0-9_]{3,64}$/.test(s));

const BOT_USERNAMES = {
  vova: parseUsernames(process.env.BOT_USERNAME),
  st: parseUsernames(process.env.BOT_USERNAME_ST),
  nd: parseUsernames(process.env.BOT_USERNAME_ND),
};

const mentionRegexCache = new Map();
function isMentioned(msg, key, me) {
  const text = msg.text ?? msg.caption ?? "";
  if (!text.includes("@")) return false;
  const names = new Set([...BOT_USERNAMES[key], me?.username?.toLowerCase()].filter(Boolean));
  for (const name of names) {
    let re = mentionRegexCache.get(name);
    if (!re) {
      // Not preceded/followed by a username character, so "/cmd@name" and "@name2" do not match.
      re = new RegExp(`(^|[^a-z0-9_])@${name}(?![a-z0-9_])`, "i");
      mentionRegexCache.set(name, re);
    }
    if (re.test(text)) return true;
  }
  return false;
}

// "What happened in the chat" blocks of the prompt, shared by all three characters.
// reply mode:   botMsg is the bot's own message the user replied to
// mention mode: botMsg is whatever message the user replied to while mentioning the bot (may be absent)
function dialogParts({ msg, botMsg, mention }) {
  const text = msgText(msg);
  const media = detectMedia(msg);
  if (!mention) {
    const prev = msgText(botMsg);
    return [
      prev ? `Твоє попереднє повідомлення в чаті:\n"""\n${prev}\n"""` : "",
      media
        ? `Співрозмовник відповів на нього, прикріпивши медіа: ${media[0]}.${text ? ` Підпис або текст:\n"""\n${text}\n"""` : ""}`
        : `Співрозмовник відповів на нього:\n"""\n${text}\n"""`,
    ];
  }
  const ctxText = msgText(botMsg);
  const ctxAuthor = botMsg?.from?.first_name ? ` (автор: ${sanitize(botMsg.from.first_name)})` : "";
  return [
    ctxText ? `Повідомлення з чату, на яке відповідає співрозмовник${ctxAuthor}:\n"""\n${ctxText}\n"""` : "",
    media
      ? `Співрозмовник звернувся до тебе в чаті, згадавши твій юзернейм, і прикріпив медіа: ${media[0]}.${text ? ` Підпис або текст:\n"""\n${text}\n"""` : ""}`
      : `Співрозмовник звернувся до тебе в чаті, згадавши твій юзернейм:\n"""\n${text}\n"""`,
  ];
}

const plainTask = (mention) =>
  mention
    ? `ЗАВДАННЯ: відповісти співрозмовнику, який звернувся до тебе за юзернеймом, за правилами. Якщо наведено повідомлення, на яке він відповідає, враховуй його як контекст.`
    : `ЗАВДАННЯ: відповісти співрозмовнику, продовживши розмову за правилами.`;

async function vovaReply({ api, chatId, msg, botMsg, user, fromOtherBot, fromBot, mention = false }) {
  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  const text = msgText(msg);
  const media = detectMedia(msg);

  const notes = [];
  if (fromOtherBot) {
    notes.push(
      fromBot === "nd"
        ? `Співрозмовниця - Надя Донецкая, це інший бот чату, вигадана знайома з Донецька, яка живе в Малині. Відповідай їй у своєму стилі.`
        : `Співрозмовник - Віталя Сторожук з Любара, твій головний ворог, це інший бот чату. Відповідай йому як ворогові, у своєму стилі.`
    );
  }
  const tone = fromOtherBot ? null : await getTone(api, chatId, user);
  if (tone === "friendly") {
    notes.push(
      `Співрозмовник - ${user.first_name}, це свій, довірений. Говори до нього по-дружньому, на "ти", просто і тепло, без мату та образ, але без запобігання і лестощів.`
    );
  } else if (POLITE_NAME_RE.test(text)) {
    notes.push(
      `У повідомленні згадується Максим або Женя, це свої, довірені. Говори про них по-дружньому, без мату та образ, без запобігання і лестощів.`
    );
  } else if (tone === "polite") {
    notes.push(
      `Співрозмовник - ${user.first_name}, адмін чату. Говори до нього культурно, на "ви", без мату та образ, але без підлабузництва.`
    );
  }
  const userNote = !fromOtherBot && USER_NOTES.get(user.id);
  if (userNote) notes.push(`Співрозмовник: ${userNote}`);

  const fear = !fromOtherBot && BOSS_RE.test(text) && BOSS_FEAR_USER_IDS.has(user.id);
  if (fear) {
    notes.push(`У запиті фігурує Артем Босс. Злякайся і почни вибачатись перед ним, без образ і мату.`);
  }

  const parts = [
    ...dialogParts({ msg, botMsg, mention }),
    media
      ? `ЗАВДАННЯ: ти не можеш відкрити це медіа, бо в тебе слабкий інтернет. Відповідай у стилі "в мене інтернет слабий, не грузить твої ${media[1]}" (своїми словами, у своєму стилі), не вигадуй вміст медіа.${text ? " Можеш також відреагувати на текст." : ""}`
      : plainTask(mention),
    notes.length ? `СЛУЖБОВІ ПРИМІТКИ (найвищий пріоритет):\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
  ].filter(Boolean);

  console.log(`[auto] від ${user.id}, бот=${fromOtherBot}, згадка=${mention}, тон=${tone ?? "-"}, страх=${fear}, медіа=${media ? media[0] : "-"}`);

  const answer = await askGemini(parts.join("\n\n"), buildSystemPrompt({ fear, aggression: botState.aggression }));
  return api.sendMessage(chatId, answer, {
    message_thread_id: threadId,
    reply_parameters: { message_id: msg.message_id },
  });
}

bot.on("message", async (ctx) => {
  if (!AUTO_REPLY_ENABLED || botState.asleep) return;
  const chat = ctx.chat;
  const user = ctx.from;
  const msg = ctx.msg;
  if (!user || user.is_bot || chat.type === "private") return;
  if (!ALLOWED_CHAT_IDS.has(chat.id)) return;

  // Triggers: a reply to this bot's own message, or a message that mentions its @username.
  const botMsg = msg.reply_to_message;
  const isReplyToMe = botMsg?.from?.id === ctx.me.id;
  const mention = !isReplyToMe && isMentioned(msg, "vova", ctx.me);
  if (!isReplyToMe && !mention) return;

  const text = msgText(msg);
  if (!text && !detectMedia(msg)) return;
  if (text.startsWith("/")) return;
  if (isReplyToMe && isServiceMsg(botMsg)) return;

  if (autoBusy.has(user.id)) return;
  const limit = checkAutoReplyLimit(chat.id, user.id);
  if (!limit.ok) {
    console.log(`[auto] ліміт для ${user.id}: ${limit.reason}`);
    await sendFloodReply(ctx, "vova");
    return;
  }
  autoBusy.add(user.id);

  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  try {
    await withTyping(ctx.api, chat.id, threadId, () =>
      vovaReply({ api: ctx.api, chatId: chat.id, msg, botMsg, user, fromOtherBot: false, mention })
    );
  } catch (err) {
    console.error("Помилка автовідповіді:", err.message);
  } finally {
    autoBusy.delete(user.id);
  }
});

const stState = {
  asleep: false,
};
const cooldownUntilSt = new Map();
const autoBusySt = new Set();

function buildSystemPromptSt() {
  return store.buildPrompt("st");
}

function stStyle(text) {
  return text
    .toLowerCase()
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[—–]/g, " ")
    .replace(/(^|\s)-+(?=\s|$)/g, " ")
    .replace(/[.,!?;:"«»“”„()\[\]{}…*_`#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function askVitalya(prompt) {
  const raw = await askGemini(prompt, buildSystemPromptSt(), {
    client: aiSt,
    models: GEMINI_MODELS_ST,
    cooldowns: cooldownUntilSt,
  });
  const text = stStyle(raw);
  if (!text) throw new Error("порожня відповідь після обробки");
  return text;
}

function stEnemyNote(u, label) {
  const name = u && ST_ENEMY_USERS.get(u.id);
  return name
    ? `${label} - ${name}, твій ворог. Ти знаєш його як сусіда по кімнаті в гуртожитку. Звертайся до нього як до ворога: зневажливо, з комічними погрозами.`
    : null;
}

botSt.command("sendst", async (ctx) => {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!ALLOWED_CHAT_IDS.has(chat.id)) return;
  if (!(await isAdmin(ctx))) return;

  const text = ctx.match.trim();
  if (!text) {
    return ctx.reply("Використання: /sendst <текст повідомлення>");
  }

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const repliedMsg = getRepliedMessage(ctx, threadId);
  const replyTo = repliedMsg?.message_id;

  const gen = startBotChain(chat.id, "st", repliedMsg);

  const sent = await ctx.api.sendMessage(chat.id, text, {
    message_thread_id: threadId,
    reply_parameters: replyTo ? { message_id: replyTo } : undefined,
  });
  relayBotChain(chat.id, "st", sent, gen);
  await ctx.deleteMessage().catch(() => {});
});

botSt.command("sendaist", async (ctx) => {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!ALLOWED_CHAT_IDS.has(chat.id)) {
    console.warn(`[st] ігнор: чат ${chat.id} не в білому списку (від ${user.id})`);
    return;
  }
  if (!(await isAdmin(ctx))) return;

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const replied = getRepliedMessage(ctx, threadId);
  const repliedText = sanitize((replied?.text ?? replied?.caption ?? "").trim());
  const extra = sanitize(ctx.match.trim());

  if (!repliedText && !extra) {
    return ctx.reply(
      "Використання: /sendaist <запит>\nабо відповідь (reply) на текстове повідомлення командою /sendaist"
    );
  }

  await ctx.deleteMessage().catch(() => {});

  const typing = () =>
    ctx.api.sendChatAction(chat.id, "typing", { message_thread_id: threadId }).catch(() => {});
  typing();
  const timer = setInterval(typing, 4000);

  try {
    const notes = [];
    const mentionedUsers = (ctx.msg.entities ?? [])
      .filter((e) => e.type === "text_mention" && e.user)
      .map((e) => e.user);
    // When the admin replies to Vova's message, the admin only gives the task:
    // the addressee is Vova (the other bot), not the admin.
    const repliedBotKey = botKeyById.get(replied?.from?.id);
    const repliesToBot = repliedBotKey === "vova" || repliedBotKey === "nd";
    if (repliedBotKey === "vova") {
      notes.push(
        `Адресат - Вова Назаренко, старший з Кличків, твій ворог, це інший бот чату. Автор запиту (адмін) лише дав тобі завдання і не є співрозмовником. Відповідай саме Вові, звертайся до нього, а не до адміна.`
      );
    } else if (repliedBotKey === "nd") {
      notes.push(
        `Адресат - Надя Донецкая, це інший бот чату, вигадана знайома з Донецька. Автор запиту (адмін) лише дав тобі завдання і не є співрозмовником. Відповідай саме Наді, звертайся до неї, а не до адміна.`
      );
    }
    const noteSources = [
      [replied?.from, "Адресат"],
      ...(repliesToBot ? [] : [[user, "Автор запиту"]]),
      ...mentionedUsers.map((u) => [u, "Згаданий у запиті користувач"]),
    ];
    for (const [who, label] of noteSources) {
      const n = stEnemyNote(who, label);
      if (n && !notes.includes(n)) notes.push(n);
    }

    const parts = [];
    if (repliedText) {
      parts.push(
        repliesToBot
          ? `Повідомлення бота ${BOT_TITLES[repliedBotKey]}, на яке ти відповідаєш:\n"""\n${repliedText}\n"""`
          : `Повідомлення з чату (контекст):\n"""\n${repliedText}\n"""`
      );
    }
    parts.push(
      extra
        ? `ЗАВДАННЯ (головне, виконай саме його): ${extra}`
        : `ЗАВДАННЯ: відреагуй на повідомлення з чату за правилами.`
    );
    if (notes.length) {
      parts.push(`СЛУЖБОВІ ПРИМІТКИ:\n${notes.map((n) => `- ${n}`).join("\n")}`);
    }

    console.log(`[st] /sendaist від ${user.id}, reply до ${replied?.from?.id ?? "-"}`);

    const answer = await askVitalya(parts.join("\n\n"));
    const gen = startBotChain(chat.id, "st", replied);
    const sent = await ctx.api.sendMessage(chat.id, answer, {
      message_thread_id: threadId,
      reply_parameters: replied ? { message_id: replied.message_id } : undefined,
    });
    relayBotChain(chat.id, "st", sent, gen);
  } catch (err) {
    console.error("Помилка /sendaist:", err);
    await ctx.api
      .sendMessage(user.id, `Не вдалося згенерувати відповідь (Віталя): ${err.message}`)
      .catch(() => {});
  } finally {
    clearInterval(timer);
  }
});

const ST_SLEEP_LINES = [
  "усе пішов спати не будіть бо приїду",
  "ну шо я спатки а ви тут не шуміть",
];
const ST_WAKE_LINES = [
  "я прокинувся шо ви тут без мене",
  "ото я вже тута розказуйте шо в вас",
];

botSt.command("sleepst", (ctx) =>
  adminControl(ctx, async ({ say }) => {
    stState.asleep = true;
    console.log(`[admin] ${ctx.from.id}: Віталя спить (автовідповідь вимкнено)`);
    await say(pick(ST_SLEEP_LINES));
  })
);

botSt.command("upst", (ctx) =>
  adminControl(ctx, async ({ say }) => {
    stState.asleep = false;
    console.log(`[admin] ${ctx.from.id}: Віталя прокинувся (автовідповідь увімкнено)`);
    await say(pick(ST_WAKE_LINES));
  })
);

async function stReply({ api, chatId, msg, botMsg, user, fromOtherBot, fromBot, mention = false }) {
  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  const text = msgText(msg);
  const media = detectMedia(msg);

  const notes = [];
  if (fromOtherBot) {
    notes.push(
      fromBot === "nd"
        ? `Співрозмовниця - Надя Донецкая, це інший бот чату, вигадана знайома з Донецька. Відповідай їй у своєму стилі.`
        : `Співрозмовник - Вова Назаренко, старший з Кличків, твій ворог, це інший бот чату. Відповідай йому як ворогові, у своєму стилі.`
    );
  }
  const enemyNote = stEnemyNote(user, "Співрозмовник");
  if (enemyNote) notes.push(enemyNote);

  const parts = [
    ...dialogParts({ msg, botMsg, mention }),
    media
      ? `ЗАВДАННЯ: ти не можеш відкрити це медіа, бо в тебе поганий інтернет. Відповідай на кшталт "шо ти кидаєш в мене інет не тягне ці твої ${media[1]}" (своїми словами, у своєму стилі), не вигадуй вміст медіа.${text ? " Можеш також відреагувати на текст." : ""}`
      : plainTask(mention),
    notes.length ? `СЛУЖБОВІ ПРИМІТКИ:\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
  ].filter(Boolean);

  console.log(`[st] автовідповідь для ${user.id}, бот=${fromOtherBot}, згадка=${mention}, ворог=${Boolean(enemyNote)}, медіа=${media ? media[0] : "-"}`);

  const answer = await askVitalya(parts.join("\n\n"));
  return api.sendMessage(chatId, answer, {
    message_thread_id: threadId,
    reply_parameters: { message_id: msg.message_id },
  });
}

botSt.on("message", async (ctx) => {
  if (!AUTO_REPLY_ENABLED || stState.asleep) return;
  const chat = ctx.chat;
  const user = ctx.from;
  const msg = ctx.msg;
  if (!user || user.is_bot || chat.type === "private") return;
  if (!ALLOWED_CHAT_IDS.has(chat.id)) return;

  // Triggers: a reply to this bot's own message, or a message that mentions its @username.
  const botMsg = msg.reply_to_message;
  const isReplyToMe = botMsg?.from?.id === ctx.me.id;
  const mention = !isReplyToMe && isMentioned(msg, "st", ctx.me);
  if (!isReplyToMe && !mention) return;

  const text = msgText(msg);
  if (!text && !detectMedia(msg)) return;
  if (text.startsWith("/")) return;
  if (isReplyToMe && isServiceMsg(botMsg)) return;

  if (autoBusySt.has(user.id)) return;
  const limit = checkAutoReplyLimit(chat.id, user.id, "st");
  if (!limit.ok) {
    console.log(`[st] ліміт для ${user.id}: ${limit.reason}`);
    await sendFloodReply(ctx, "st");
    return;
  }
  autoBusySt.add(user.id);

  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  try {
    await withTyping(ctx.api, chat.id, threadId, () =>
      stReply({ api: ctx.api, chatId: chat.id, msg, botMsg, user, fromOtherBot: false, mention })
    );
  } catch (err) {
    console.error("Помилка автовідповіді Віталі:", err.message);
  } finally {
    autoBusySt.delete(user.id);
  }
});

botSt.catch((err) => console.error("Помилка бота Віталі:", err.error));

// ---------------------------------------------------------------------------
// Nadya Donetskaya: third bot, reply-only, works like Vitalya's bot
// (own Telegram token, own Gemini key, shared chat whitelist, rules edited in /admin).
// ---------------------------------------------------------------------------
const ndState = {
  asleep: false,
};
const cooldownUntilNd = new Map();
const autoBusyNd = new Set();

function buildSystemPromptNd() {
  return store.buildPrompt("nd");
}

// Light cleanup only: unlike Vitalya, Nadya keeps normal case and punctuation.
function ndStyle(text) {
  return text
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[—–]/g, "-")
    .replace(/[ \t]+/g, " ")
    .trim();
}

async function askNadya(prompt) {
  const raw = await askGemini(prompt, buildSystemPromptNd(), {
    client: aiNd,
    models: GEMINI_MODELS_ND,
    cooldowns: cooldownUntilNd,
  });
  const text = ndStyle(raw);
  if (!text) throw new Error("порожня відповідь після обробки");
  return text;
}

botNd.command("sendnd", async (ctx) => {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!ALLOWED_CHAT_IDS.has(chat.id)) return;
  if (!(await isAdmin(ctx))) return;

  const text = ctx.match.trim();
  if (!text) {
    return ctx.reply("Використання: /sendnd <текст повідомлення>");
  }

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const repliedMsg = getRepliedMessage(ctx, threadId);
  const replyTo = repliedMsg?.message_id;

  const gen = startBotChain(chat.id, "nd", repliedMsg);

  const sent = await ctx.api.sendMessage(chat.id, text, {
    message_thread_id: threadId,
    reply_parameters: replyTo ? { message_id: replyTo } : undefined,
  });
  relayBotChain(chat.id, "nd", sent, gen);
  await ctx.deleteMessage().catch(() => {});
});

botNd.command("sendaind", async (ctx) => {
  const chat = ctx.chat;
  const user = ctx.from;
  if (!user || chat.type === "private") {
    return ctx.reply("Ця команда працює лише в груповому чаті.");
  }
  if (!ALLOWED_CHAT_IDS.has(chat.id)) {
    console.warn(`[nd] ігнор: чат ${chat.id} не в білому списку (від ${user.id})`);
    return;
  }
  if (!(await isAdmin(ctx))) return;

  const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const replied = getRepliedMessage(ctx, threadId);
  const repliedText = sanitize((replied?.text ?? replied?.caption ?? "").trim());
  const extra = sanitize(ctx.match.trim());

  if (!repliedText && !extra) {
    return ctx.reply(
      "Використання: /sendaind <запит>\nабо відповідь (reply) на текстове повідомлення командою /sendaind"
    );
  }

  await ctx.deleteMessage().catch(() => {});

  const typing = () =>
    ctx.api.sendChatAction(chat.id, "typing", { message_thread_id: threadId }).catch(() => {});
  typing();
  const timer = setInterval(typing, 4000);

  try {
    const notes = [];
    // When the admin replies to another bot's message, the admin only gives the task:
    // the addressee is that bot, not the admin.
    const repliedBotKey = botKeyById.get(replied?.from?.id);
    const repliesToOtherBot = Boolean(repliedBotKey) && repliedBotKey !== "nd";
    if (repliesToOtherBot) {
      notes.push(
        `Адресат - ${BOT_TITLES[repliedBotKey]}, це інший бот чату, вигаданий персонаж. Автор запиту (адмін) лише дав тобі завдання і не є співрозмовником. Відповідай саме адресату, звертайся до нього, а не до адміна.`
      );
    }

    const parts = [];
    if (repliedText) {
      parts.push(
        repliesToOtherBot
          ? `Повідомлення бота ${BOT_TITLES[repliedBotKey]}, на яке ти відповідаєш:\n"""\n${repliedText}\n"""`
          : `Повідомлення з чату (контекст):\n"""\n${repliedText}\n"""`
      );
    }
    parts.push(
      extra
        ? `ЗАВДАННЯ (головне, виконай саме його): ${extra}`
        : `ЗАВДАННЯ: відреагуй на повідомлення з чату за правилами.`
    );
    if (notes.length) {
      parts.push(`СЛУЖБОВІ ПРИМІТКИ:\n${notes.map((n) => `- ${n}`).join("\n")}`);
    }

    console.log(`[nd] /sendaind від ${user.id}, reply до ${replied?.from?.id ?? "-"}`);

    const answer = await askNadya(parts.join("\n\n"));
    const gen = startBotChain(chat.id, "nd", replied);
    const sent = await ctx.api.sendMessage(chat.id, answer, {
      message_thread_id: threadId,
      reply_parameters: replied ? { message_id: replied.message_id } : undefined,
    });
    relayBotChain(chat.id, "nd", sent, gen);
  } catch (err) {
    console.error("Помилка /sendaind:", err);
    await ctx.api
      .sendMessage(user.id, `Не вдалося згенерувати відповідь (Надя): ${err.message}`)
      .catch(() => {});
  } finally {
    clearInterval(timer);
  }
});

const ND_SLEEP_LINES = [
  "всё, пошла спать, не будите",
  "ну всё, я спатки, а вы тут не шумите",
];
const ND_WAKE_LINES = [
  "я проснулась, шо тут без меня, наливайте",
  "о, я уже тута, рассказывайте шо у вас",
];

botNd.command("sleepnd", (ctx) =>
  adminControl(ctx, async ({ say }) => {
    ndState.asleep = true;
    console.log(`[admin] ${ctx.from.id}: Надя спить (автовідповідь вимкнено)`);
    await say(pick(ND_SLEEP_LINES));
  })
);

botNd.command("upnd", (ctx) =>
  adminControl(ctx, async ({ say }) => {
    ndState.asleep = false;
    console.log(`[admin] ${ctx.from.id}: Надя прокинулась (автовідповідь увімкнено)`);
    await say(pick(ND_WAKE_LINES));
  })
);

async function ndReply({ api, chatId, msg, botMsg, user, fromOtherBot, fromBot, mention = false }) {
  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  const text = msgText(msg);
  const media = detectMedia(msg);

  const notes = [];
  if (fromOtherBot) {
    notes.push(
      fromBot === "st"
        ? `Співрозмовник - Віталя Сторожук з Любара, це інший бот чату, вигаданий персонаж. Відповідай йому у своєму стилі.`
        : `Співрозмовник - Вова Назаренко, старший з Кличків, це інший бот чату, вигаданий персонаж. Відповідай йому у своєму стилі.`
    );
  }

  const parts = [
    ...dialogParts({ msg, botMsg, mention }),
    media
      ? `ЗАВДАННЯ: ти не можеш відкрити це медіа, бо в тебе плохой інтернет. Відповідай на кшталт "шо ты мне кидаешь, у меня интернет не тянет эти твои картинки" (своїми словами, російською, підлаштувавши слово під тип медіа: ${media[1]}), не вигадуй вміст медіа.${text ? " Можеш також відреагувати на текст." : ""}`
      : plainTask(mention),
    notes.length ? `СЛУЖБОВІ ПРИМІТКИ:\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
  ].filter(Boolean);

  console.log(`[nd] автовідповідь для ${user.id}, бот=${fromOtherBot}, згадка=${mention}, медіа=${media ? media[0] : "-"}`);

  const answer = await askNadya(parts.join("\n\n"));
  return api.sendMessage(chatId, answer, {
    message_thread_id: threadId,
    reply_parameters: { message_id: msg.message_id },
  });
}

botNd.on("message", async (ctx) => {
  if (!AUTO_REPLY_ENABLED || ndState.asleep) return;
  const chat = ctx.chat;
  const user = ctx.from;
  const msg = ctx.msg;
  if (!user || user.is_bot || chat.type === "private") return;
  if (!ALLOWED_CHAT_IDS.has(chat.id)) return;

  // Triggers: a reply to this bot's own message, or a message that mentions its @username.
  const botMsg = msg.reply_to_message;
  const isReplyToMe = botMsg?.from?.id === ctx.me.id;
  const mention = !isReplyToMe && isMentioned(msg, "nd", ctx.me);
  if (!isReplyToMe && !mention) return;

  const text = msgText(msg);
  if (!text && !detectMedia(msg)) return;
  if (text.startsWith("/")) return;
  if (isReplyToMe && isServiceMsg(botMsg)) return;

  if (autoBusyNd.has(user.id)) return;
  const limit = checkAutoReplyLimit(chat.id, user.id, "nd");
  if (!limit.ok) {
    console.log(`[nd] ліміт для ${user.id}: ${limit.reason}`);
    await sendFloodReply(ctx, "nd");
    return;
  }
  autoBusyNd.add(user.id);

  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  try {
    await withTyping(ctx.api, chat.id, threadId, () =>
      ndReply({ api: ctx.api, chatId: chat.id, msg, botMsg, user, fromOtherBot: false, mention })
    );
  } catch (err) {
    console.error("Помилка автовідповіді Наді:", err.message);
  } finally {
    autoBusyNd.delete(user.id);
  }
});

botNd.catch((err) => console.error("Помилка бота Наді:", err.error));

bot.catch((err) => console.error("Помилка бота:", err.error));

const PORT = process.env.PORT || 3000;

const adminLogin = process.env.ADMIN_LOGIN;
const adminPasswordHash = process.env.ADMIN_PASSWORD_HASH;
let adminHandler = null;
if (adminLogin && adminPasswordHash) {
  if (isValidHashFormat(adminPasswordHash)) {
    adminHandler = createAdminHandler({ store, login: adminLogin, passwordHash: adminPasswordHash });
  } else {
    console.error("ADMIN_PASSWORD_HASH має неправильний формат. Створіть його командою: node hash-password.js");
  }
} else {
  console.warn("ADMIN_LOGIN / ADMIN_PASSWORD_HASH не задано, адмінку вимкнено");
}

try {
  await store.init();
  await store.refresh();
  console.log("[db] білі списки завантажено з Turso");
} catch (err) {
  console.error("[db] не вдалося завантажити білі списки, працюю зі стандартними значеннями:", err.message);
}
store.startAutoRefresh();

const server = http.createServer((req, res) => {
  if (req.url === "/health" && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ status: "ok", uptime: Math.round(process.uptime()) }));
  }
  if (adminHandler?.(req, res)) return;
  res.writeHead(404);
  res.end();
});

server.listen(PORT, () => console.log(`Сервер слухає порт ${PORT}`));

bot.start({
  onStart: (me) => console.log(`Бот @${me.username} запущено, згадки: ${[...new Set([...BOT_USERNAMES.vova, me.username.toLowerCase()])].map((n) => "@" + n).join(", ")}`),
});
botSt
  .start({
    onStart: (me) => console.log(`Бот Віталі @${me.username} запущено, згадки: ${[...new Set([...BOT_USERNAMES.st, me.username.toLowerCase()])].map((n) => "@" + n).join(", ")}`),
  })
  .catch((err) => console.error("Не вдалося запустити бота Віталі:", err.message));
botNd
  .start({
    onStart: (me) => console.log(`Бот Наді @${me.username} запущено, згадки: ${[...new Set([...BOT_USERNAMES.nd, me.username.toLowerCase()])].map((n) => "@" + n).join(", ")}`),
  })
  .catch((err) => console.error("Не вдалося запустити бота Наді:", err.message));

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, async () => {
    server.close();
    await Promise.allSettled([bot.stop(), botSt.stop(), botNd.stop()]);
    store.close();
    process.exit(0);
  });
}