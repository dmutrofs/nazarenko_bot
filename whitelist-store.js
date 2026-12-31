import { createClient } from "@libsql/client";
import { RULE_DEFAULTS } from "./rules-defaults.js";

// This module holds everything the bot reads from Turso: the whitelists and the
// prompt rules of both characters.

// Definitions of every editable list. "set" lists hold only IDs, "map" lists also
// keep the label (a note for the prompt / a display name) as the Map value.
export const LIST_DEFS = {
  allowed_chats: {
    title: "Дозволені чати",
    description: "Групові чати, де працюють боти (ALLOWED_CHAT_IDS).",
    kind: "chat",
    type: "set",
    labelTitle: "Назва чату (для себе)",
    labelRequired: false,
    maxLabel: 120,
  },
  trusted_users: {
    title: "Довірені користувачі",
    description: "Дружній тон, збільшені ліміти автовідповідей (TRUSTED_USER_IDS).",
    kind: "user",
    type: "set",
    labelTitle: "Ім'я (для себе)",
    labelRequired: false,
    maxLabel: 120,
  },
  boss_fear_users: {
    title: "Ті, чия згадка Босса лякає Вову",
    description: "Якщо ці користувачі згадують Артема Босса, бот перепрошує (BOSS_FEAR_USER_IDS).",
    kind: "user",
    type: "set",
    labelTitle: "Ім'я (для себе)",
    labelRequired: false,
    maxLabel: 120,
  },
  polite_users: {
    title: "Ввічливі користувачі",
    description: "Додатковий список для дружнього тону (POLITE_USER_IDS).",
    kind: "user",
    type: "set",
    labelTitle: "Ім'я (для себе)",
    labelRequired: false,
    maxLabel: 120,
  },
  user_notes: {
    title: "Нотатки про користувачів",
    description: "Нотатка потрапляє в промпт Вови, коли пише цей користувач (USER_NOTES).",
    kind: "user",
    type: "map",
    labelTitle: "Нотатка для промпту",
    labelRequired: true,
    maxLabel: 500,
  },
  st_enemy_users: {
    title: "Вороги Віталі Сторожука",
    description: "Бот Віталі ставиться до них як до ворогів (ST_ENEMY_USERS).",
    kind: "user",
    type: "map",
    labelTitle: "Ім'я",
    labelRequired: true,
    maxLabel: 120,
  },
};

// Characters whose prompts are built from editable rules.
// "conditions" are the situations a rule can be limited to (the bot passes the current state).
export const CHARACTER_DEFS = {
  vova: {
    title: "Вова Назаренко",
    conditions: {
      "": "Завжди",
      "aggr:0": "Лише при агресії 0 (добрий режим)",
      "aggr:1": "Лише при агресії 1 (звичайний режим)",
      "aggr:2": "Лише при агресії 2 (дуже злий режим)",
      "fear:1": "Лише коли Босс лякає Вову (згадка від довірених)",
      "fear:0": "Лише коли Босс не лякає Вову",
    },
  },
  st: {
    title: "Віталя Сторожук",
    conditions: { "": "Завжди" },
  },
  nd: {
    title: "Надя Донецкая",
    conditions: { "": "Завжди" },
  },
};

const MAX_RULE_TEXT = 4000;
const MAX_RULE_NUM = 999;

function condMatches(cond, ctx) {
  if (!cond) return true;
  const [key, val] = cond.split(":");
  if (key === "aggr") return String(ctx.aggression ?? 1) === val;
  if (key === "fear") return (ctx.fear ? "1" : "0") === val;
  return false;
}

function renderPrompt(rows, ctx) {
  return rows
    .filter((r) => r.enabled && condMatches(r.cond, ctx))
    .sort((a, b) => a.num - b.num || a.id - b.id)
    .map((r) => (r.num === 0 ? r.text : `${r.num}. ${r.text}`))
    .join("\n");
}

export class ValidationError extends Error {}

function validateRule(character, { num, cond, text }) {
  const def = CHARACTER_DEFS[character];
  if (!def) throw new ValidationError("Невідомий персонаж");
  if (!Number.isInteger(num) || num < 0 || num > MAX_RULE_NUM) {
    throw new ValidationError(`Номер правила: ціле число від 0 до ${MAX_RULE_NUM} (0 - вступний рядок без номера)`);
  }
  if (!Object.hasOwn(def.conditions, cond)) throw new ValidationError("Невідома умова правила");
  let clean = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")
    .trim();
  // The number is added automatically, so drop a manually typed "12. " prefix.
  if (num !== 0) clean = clean.replace(/^\d+\.\s+/, "");
  if (!clean) throw new ValidationError("Текст правила не може бути порожнім");
  if (clean.length > MAX_RULE_TEXT) throw new ValidationError(`Текст правила не довше ${MAX_RULE_TEXT} символів`);
  return clean;
}

function cleanLabel(raw) {
  // Strip control characters, collapse whitespace.
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validate(name, value, label) {
  const def = LIST_DEFS[name];
  if (!def) throw new ValidationError("Невідомий список");
  if (!Number.isSafeInteger(value) || value === 0) {
    throw new ValidationError("ID має бути цілим числом");
  }
  if (def.kind === "chat" && value > 0) {
    throw new ValidationError("ID групового чату має бути від'ємним (наприклад -1001234567890)");
  }
  if (def.kind === "user" && value < 0) {
    throw new ValidationError("ID користувача має бути додатним числом");
  }
  const clean = cleanLabel(label);
  if (def.labelRequired && !clean) throw new ValidationError(`Поле «${def.labelTitle}» обов'язкове`);
  if (clean.length > def.maxLabel) {
    throw new ValidationError(`Поле «${def.labelTitle}» не довше ${def.maxLabel} символів`);
  }
  return clean;
}

/**
 * @param {object} opts
 * @param {string} opts.url        Turso database URL (libsql://...) or file:... for local dev
 * @param {string} [opts.authToken]
 * @param {Record<string, Array<[number, string]>>} [opts.defaults]  seed data + offline fallback
 */
export function createWhitelistStore({ url, authToken, defaults = {} }) {
  const client = createClient({ url, authToken });

  // Live, in-memory views. They are mutated IN PLACE, so references taken once at
  // startup (const TRUSTED = store.get("trusted_users")) always stay up to date.
  const live = {};
  for (const [name, def] of Object.entries(LIST_DEFS)) {
    live[name] = def.type === "map" ? new Map() : new Set();
  }
  let snapshot = {};
  for (const name of Object.keys(LIST_DEFS)) snapshot[name] = [];

  function applyEntries(grouped) {
    // Fully synchronous: no awaits between clear() and refill, so readers never see a half-empty list.
    for (const [name, def] of Object.entries(LIST_DEFS)) {
      const target = live[name];
      const entries = grouped[name] ?? [];
      target.clear();
      for (const e of entries) {
        if (def.type === "map") target.set(e.value, e.label);
        else target.add(e.value);
      }
    }
    snapshot = grouped;
  }

  // Offline fallback: until the DB answers, the bot works with the built-in defaults.
  const fallback = {};
  for (const name of Object.keys(LIST_DEFS)) {
    fallback[name] = (defaults[name] ?? []).map(([value, label]) => ({ value, label: label ?? "" }));
  }
  applyEntries(fallback);

  // Prompt rules cache. Until the DB answers, the built-in defaults are used.
  const defaultRules = {};
  for (const character of Object.keys(CHARACTER_DEFS)) {
    defaultRules[character] = RULE_DEFAULTS[character].map((r, i) => ({ id: -(i + 1), num: r.num, cond: r.cond, text: r.text, enabled: true }));
  }
  let rulesCache = structuredClone(defaultRules);
  let stFearsVova = false;

  async function setStFear(enabled) {
    if (!ready) await init();
    await client.execute({
      sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('st_fears_vova', ?)",
      args: [enabled ? "1" : "0"],
    });
    stFearsVova = enabled;
  }

  let ready = false;

  async function init() {
    if (ready) return;
    await client.batch(
      [
        `CREATE TABLE IF NOT EXISTS whitelist (
           list_name  TEXT NOT NULL,
           value      INTEGER NOT NULL,
           label      TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL,
           PRIMARY KEY (list_name, value)
         )`,
        `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS rules (
           id         INTEGER PRIMARY KEY AUTOINCREMENT,
           character  TEXT NOT NULL,
           num        INTEGER NOT NULL,
           cond       TEXT NOT NULL DEFAULT '',
           text       TEXT NOT NULL,
           enabled    INTEGER NOT NULL DEFAULT 1,
           updated_at INTEGER NOT NULL
         )`,
        `CREATE INDEX IF NOT EXISTS rules_character_num ON rules (character, num)`,
      ],
      "write"
    );

    // Seed each list once from the built-in defaults. The "seeded" flag keeps a list
    // that the admin emptied on purpose from being refilled on the next start.
    const seededRows = await client.execute(`SELECT key FROM meta WHERE key LIKE 'seeded:%'`);
    const seeded = new Set(seededRows.rows.map((r) => String(r.key)));
    const now = Date.now();
    for (const name of Object.keys(LIST_DEFS)) {
      if (seeded.has(`seeded:${name}`)) continue;
      const stmts = fallback[name].map((e) => ({
        sql: `INSERT OR IGNORE INTO whitelist (list_name, value, label, created_at) VALUES (?, ?, ?, ?)`,
        args: [name, e.value, e.label, now],
      }));
      stmts.push({ sql: `INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, args: [`seeded:${name}`, "1"] });
      await client.batch(stmts, "write");
      console.log(`[db] список ${name} заповнено початковими значеннями (${fallback[name].length})`);
    }

    // Seed the prompt rules of each character once (same "seeded" flag logic as the lists).
    for (const character of Object.keys(CHARACTER_DEFS)) {
      if (seeded.has(`seeded:rules:${character}`)) continue;
      await client.batch(
        [...ruleSeedStatements(character, now), { sql: `INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, args: [`seeded:rules:${character}`, "1"] }],
        "write"
      );
      console.log(`[db] правила ${character} заповнено початковими значеннями (${RULE_DEFAULTS[character].length})`);
    }
    ready = true;
  }

  function ruleSeedStatements(character, now) {
    return RULE_DEFAULTS[character].map((r) => ({
      sql: `INSERT INTO rules (character, num, cond, text, enabled, updated_at) VALUES (?, ?, ?, ?, 1, ?)`,
      args: [character, r.num, r.cond, r.text, now],
    }));
  }

  async function refresh() {
    if (!ready) await init();
    const res = await client.execute(`SELECT list_name, value, label FROM whitelist ORDER BY list_name, created_at, value`);
    const grouped = {};
    for (const name of Object.keys(LIST_DEFS)) grouped[name] = [];
    for (const row of res.rows) {
      const name = String(row.list_name);
      if (!grouped[name]) continue; // ignore rows of lists that no longer exist in code
      grouped[name].push({ value: Number(row.value), label: String(row.label ?? "") });
    }
    applyEntries(grouped);

    const ruleRes = await client.execute(`SELECT id, character, num, cond, text, enabled FROM rules ORDER BY character, num, id`);
    const nextRules = {};
    for (const character of Object.keys(CHARACTER_DEFS)) nextRules[character] = [];
    for (const row of ruleRes.rows) {
      const character = String(row.character);
      if (!nextRules[character]) continue;
      nextRules[character].push({
        id: Number(row.id),
        num: Number(row.num),
        cond: String(row.cond ?? ""),
        text: String(row.text),
        enabled: Number(row.enabled) === 1,
      });
    }
    const setting = await client.execute("SELECT value FROM meta WHERE key = 'st_fears_vova'");
    stFearsVova = setting.rows[0]?.value === "1";
    rulesCache = nextRules;
  }

  async function upsert(name, value, label) {
    const clean = validate(name, value, label);
    if (!ready) await init();
    await client.execute({
      sql: `INSERT INTO whitelist (list_name, value, label, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(list_name, value) DO UPDATE SET label = excluded.label`,
      args: [name, value, clean, Date.now()],
    });
    await refresh();
  }

  async function remove(name, value) {
    if (!LIST_DEFS[name]) throw new ValidationError("Невідомий список");
    if (!Number.isSafeInteger(value)) throw new ValidationError("ID має бути цілим числом");
    if (!ready) await init();
    await client.execute({ sql: `DELETE FROM whitelist WHERE list_name = ? AND value = ?`, args: [name, value] });
    await refresh();
  }

  // ---- Prompt rules ----
  function buildPrompt(character, ctx = {}) {
    const text = renderPrompt(rulesCache[character] ?? [], ctx);
    // If every rule was disabled or deleted, fall back to the defaults instead of sending an empty prompt.
    const prompt = text || renderPrompt(defaultRules[character] ?? [], ctx);
    if (character !== "st" || !stFearsVova || ctx.peer !== "vova") return prompt;
    return prompt + "\n\nПріоритетний виняток із правил про безстрашність, агресію та ворогів. Зараз тобі пише Вова Назаренко, старший з Кличків. Ти його боїшся. Ніяковій, виправдовуйся, спробуй віджартуватись або помиритися. Не погрожуй йому й не провокуй його. Збережи свій суржик і манеру письма.";
  }

  async function addRule(character, { num, cond = "", text, enabled = true }) {
    if (!CHARACTER_DEFS[character]) throw new ValidationError("Невідомий персонаж");
    if (!ready) await init();
    if (num === undefined || num === null) {
      const max = (rulesCache[character] ?? []).reduce((m, r) => Math.max(m, r.num), 0);
      num = max + 1;
    }
    const clean = validateRule(character, { num, cond, text });
    await client.execute({
      sql: `INSERT INTO rules (character, num, cond, text, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [character, num, cond, clean, enabled ? 1 : 0, Date.now()],
    });
    await refresh();
  }

  async function updateRule(character, id, { num, text, enabled }) {
    if (!CHARACTER_DEFS[character]) throw new ValidationError("Невідомий персонаж");
    if (!Number.isSafeInteger(id) || id <= 0) throw new ValidationError("Некоректний id правила");
    if (!ready) await init();
    const current = (rulesCache[character] ?? []).find((r) => r.id === id);
    if (!current) throw new ValidationError("Правило не знайдено");
    // The condition of an existing rule is not editable: delete it and add a new one instead.
    const clean = validateRule(character, { num, cond: current.cond, text });
    await client.execute({
      sql: `UPDATE rules SET num = ?, text = ?, enabled = ?, updated_at = ? WHERE id = ? AND character = ?`,
      args: [num, clean, enabled ? 1 : 0, Date.now(), id, character],
    });
    await refresh();
  }

  async function removeRule(character, id) {
    if (!CHARACTER_DEFS[character]) throw new ValidationError("Невідомий персонаж");
    if (!Number.isSafeInteger(id) || id <= 0) throw new ValidationError("Некоректний id правила");
    if (!ready) await init();
    await client.execute({ sql: `DELETE FROM rules WHERE id = ? AND character = ?`, args: [id, character] });
    await refresh();
  }

  async function resetRules(character) {
    if (!CHARACTER_DEFS[character]) throw new ValidationError("Невідомий персонаж");
    if (!ready) await init();
    await client.batch(
      [{ sql: `DELETE FROM rules WHERE character = ?`, args: [character] }, ...ruleSeedStatements(character, Date.now())],
      "write"
    );
    await refresh();
  }

  let timer = null;
  function startAutoRefresh(intervalMs = 5 * 60_000) {
    timer = setInterval(() => {
      refresh().catch((err) => console.warn("[db] не вдалося оновити білі списки:", err.message));
    }, intervalMs);
    timer.unref();
  }

  return {
    get: (name) => live[name],
    snapshot: () => snapshot,
    init,
    refresh,
    upsert,
    remove,
    getRules: (character) => rulesCache[character] ?? [],
    buildPrompt,
    getStFear: () => stFearsVova,
    setStFear,
    addRule,
    updateRule,
    removeRule,
    resetRules,
    startAutoRefresh,
    close: () => {
      if (timer) clearInterval(timer);
      client.close();
    },
  };
}
