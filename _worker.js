/* Cloudflare Pages advanced-mode worker: site API + static assets. */

const enc = new TextEncoder();
const dec = new TextDecoder();

const TERMS = { "7d": 7 * 86400, "30d": 30 * 86400, "forever": 0 };
const TERM_LABELS = { "7d": "7 дней", "30d": "30 дней", "forever": "навсегда" };
const SESSION_TTL = 30 * 86400;
const ADMIN_TTL = 7 * 86400;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  funpay_order TEXT NOT NULL,
  hwid TEXT NOT NULL,
  term TEXT NOT NULL DEFAULT '30d',
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  processed_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_funpay ON orders(funpay_order);
CREATE TABLE IF NOT EXISTS keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  license TEXT NOT NULL,
  term TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

let schemaReady = false;

const nowSec = () => Math.floor(Date.now() / 1000);

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra
    }
  });
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(value) {
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.substr(i * 2, 2), 16);
  return out;
}

function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(n) {
  const arr = new Uint8Array(n);
  crypto.getRandomValues(arr);
  return arr;
}

async function sha256hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return hex(new Uint8Array(digest));
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const iterations = 4000;
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2$${iterations}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = parseInt(parts[1], 10);
  const salt = Uint8Array.from(atob(parts[2].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const expected = parts[3];
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  return b64url(new Uint8Array(bits)) === expected;
}

function parseCookies(request) {
  const out = {};
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function cookieHeader(request, name, value, maxAge) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 16384) throw new HttpError(413, "Слишком большой запрос");
  try {
    const data = JSON.parse(text || "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new HttpError(400, "Некорректный JSON");
  }
}

async function getDb(env) {
  if (!env.DB) throw new HttpError(503, "База данных D1 не подключена (нужен binding DB)");
  if (!schemaReady) {
    await env.DB.exec(SCHEMA);
    schemaReady = true;
  }
  return env.DB;
}

async function currentUser(request, env) {
  const token = parseCookies(request).spark_session;
  if (!token) return null;
  const tokenHash = await sha256hex(token);
  const db = await getDb(env);
  const row = await db
    .prepare(
      "SELECT u.id, u.username, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"
    )
    .bind(tokenHash, nowSec())
    .first();
  return row || null;
}

async function isAdmin(request, env) {
  const token = parseCookies(request).spark_admin;
  if (!token) return false;
  const tokenHash = await sha256hex(token);
  const db = await getDb(env);
  const row = await db
    .prepare("SELECT 1 AS ok FROM admin_sessions WHERE token_hash = ? AND expires_at > ?")
    .bind(tokenHash, nowSec())
    .first();
  return !!row;
}

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

function normalizeHwid(value) {
  const hwid = String(value || "").trim().toUpperCase();
  return /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(hwid) ? hwid : null;
}

function normalizeOrderId(value) {
  const id = String(value || "").trim().replace(/^#/, "");
  return /^[A-Za-z0-9_-]{2,64}$/.test(id) ? id : null;
}

function checkTerm(term) {
  return Object.prototype.hasOwnProperty.call(TERMS, term) ? term : null;
}

async function signLicense(env, hwid, term) {
  const keyHex = String(env.LICENSE_PRIVATE_KEY_HEX || "").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    throw new HttpError(503, "Не настроен секрет LICENSE_PRIVATE_KEY_HEX");
  }
  const ttl = TERMS[term];
  if (ttl === undefined) throw new HttpError(400, "Неизвестный срок");

  const issued = nowSec();
  const expires = ttl === 0 ? 0 : issued + ttl;
  const nonce = hex(randomBytes(8));
  const payload = `v1|hwid=${hwid}|exp=${expires}|iat=${issued}|nonce=${nonce}`;

  const prefix = new Uint8Array([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32]);
  const pkcs8 = new Uint8Array(prefix.length + 32);
  pkcs8.set(prefix, 0);
  pkcs8.set(hexToBytes(keyHex), prefix.length);

  const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, key, enc.encode(payload))
  );
  return {
    license: `${b64url(enc.encode(payload))}.${b64url(signature)}`,
    expires
  };
}

async function issueAdminSession(request, env, db) {
  const token = b64url(randomBytes(32));
  const tokenHash = await sha256hex(token);
  const now = nowSec();
  await db
    .prepare("INSERT INTO admin_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)")
    .bind(tokenHash, now + ADMIN_TTL, now)
    .run();
  return cookieHeader(request, "spark_admin", token, ADMIN_TTL);
}

async function issueUserSession(request, env, db, userId) {
  const token = b64url(randomBytes(32));
  const tokenHash = await sha256hex(token);
  const now = nowSec();
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(tokenHash, userId, now + SESSION_TTL, now)
    .run();
  return cookieHeader(request, "spark_session", token, SESSION_TTL);
}

function publicOrder(row) {
  return {
    id: row.id,
    funpay_order: row.funpay_order,
    hwid: row.hwid,
    term: row.term,
    term_label: TERM_LABELS[row.term] || row.term,
    status: row.status,
    note: row.note,
    created_at: row.created_at,
    processed_at: row.processed_at,
    license: row.license || null,
    expires_at: row.expires_at || null
  };
}

async function handleApi(request, env, url) {
  if (request.method !== "GET" && !sameOrigin(request)) {
    return json({ error: "Запрос с другого сайта отклонён" }, 403);
  }
  const db = await getDb(env);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  if (path === "/api/me" && method === "GET") {
    const user = await currentUser(request, env);
    return json({ user: user ? { id: user.id, username: user.username } : null });
  }

  if (path === "/api/register" && method === "POST") {
    const body = await readJson(request);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) {
      throw new HttpError(400, "Логин: 3–24 символа, латиница, цифры и _");
    }
    if (password.length < 6 || password.length > 72) {
      throw new HttpError(400, "Пароль должен быть от 6 до 72 символов");
    }
    const existing = await db
      .prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE")
      .bind(username)
      .first();
    if (existing) throw new HttpError(409, "Такой логин уже занят");

    const passHash = await hashPassword(password);
    const res = await db
      .prepare("INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)")
      .bind(username, passHash, nowSec())
      .run();
    const userId = res.meta.last_row_id;
    const cookie = await issueUserSession(request, env, db, userId);
    return json({ user: { id: userId, username } }, 200, { "Set-Cookie": cookie });
  }

  if (path === "/api/login" && method === "POST") {
    const body = await readJson(request);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const user = await db
      .prepare("SELECT id, username, pass_hash FROM users WHERE username = ? COLLATE NOCASE")
      .bind(username)
      .first();
    if (!user || !(await verifyPassword(password, user.pass_hash))) {
      throw new HttpError(401, "Неверный логин или пароль");
    }
    const cookie = await issueUserSession(request, env, db, user.id);
    return json({ user: { id: user.id, username: user.username } }, 200, { "Set-Cookie": cookie });
  }

  if (path === "/api/logout" && method === "POST") {
    const token = parseCookies(request).spark_session;
    if (token) {
      await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256hex(token)).run();
    }
    return json({ ok: true }, 200, { "Set-Cookie": cookieHeader(request, "spark_session", "", 0) });
  }

  if (path === "/api/orders" && method === "GET") {
    const user = await currentUser(request, env);
    if (!user) throw new HttpError(401, "Нужно войти");
    const res = await db
      .prepare(
        "SELECT o.*, k.license, k.expires_at FROM orders o LEFT JOIN keys k ON k.order_id = o.id WHERE o.user_id = ? ORDER BY o.id DESC"
      )
      .bind(user.id)
      .all();
    return json({ orders: (res.results || []).map(publicOrder) });
  }

  if (path === "/api/orders" && method === "POST") {
    const user = await currentUser(request, env);
    if (!user) throw new HttpError(401, "Нужно войти");
    const body = await readJson(request);
    const funpayOrder = normalizeOrderId(body.funpay_order);
    const hwid = normalizeHwid(body.hwid);
    const term = checkTerm(body.term);
    if (!funpayOrder) throw new HttpError(400, "Укажи номер заказа FunPay");
    if (!hwid) throw new HttpError(400, "HWID должен быть вида XXXX-XXXX-XXXX");
    if (!term) throw new HttpError(400, "Выбери срок");

    const duplicate = await db
      .prepare("SELECT id FROM orders WHERE funpay_order = ?")
      .bind(funpayOrder)
      .first();
    if (duplicate) throw new HttpError(409, "Заказ с таким номером уже добавлен");

    const res = await db
      .prepare(
        "INSERT INTO orders (user_id, funpay_order, hwid, term, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)"
      )
      .bind(user.id, funpayOrder, hwid, term, nowSec())
      .run();
    return json({ ok: true, id: res.meta.last_row_id });
  }

  const orderMatch = path.match(/^\/api\/orders\/(\d+)$/);
  if (orderMatch && method === "DELETE") {
    const user = await currentUser(request, env);
    if (!user) throw new HttpError(401, "Нужно войти");
    const id = Number(orderMatch[1]);
    const row = await db
      .prepare("SELECT id, user_id, status FROM orders WHERE id = ?")
      .bind(id)
      .first();
    if (!row || row.user_id !== user.id) throw new HttpError(404, "Заказ не найден");
    if (row.status !== "pending") throw new HttpError(400, "Можно отменить только заказ в ожидании");
    await db.prepare("DELETE FROM orders WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }

  if (path === "/api/admin/login" && method === "POST") {
    if (!env.ADMIN_PASSWORD) throw new HttpError(503, "Не настроен секрет ADMIN_PASSWORD");
    const body = await readJson(request);
    const supplied = await sha256hex(String(body.password || ""));
    const expected = await sha256hex(String(env.ADMIN_PASSWORD));
    let diff = supplied.length ^ expected.length;
    for (let i = 0; i < Math.min(supplied.length, expected.length); i++) {
      diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    if (diff !== 0) throw new HttpError(401, "Неверный пароль администратора");
    const cookie = await issueAdminSession(request, env, db);
    return json({ ok: true }, 200, { "Set-Cookie": cookie });
  }

  if (path === "/api/admin/logout" && method === "POST") {
    const token = parseCookies(request).spark_admin;
    if (token) {
      await db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(await sha256hex(token)).run();
    }
    return json({ ok: true }, 200, { "Set-Cookie": cookieHeader(request, "spark_admin", "", 0) });
  }

  if (path === "/api/admin/me" && method === "GET") {
    return json({ admin: await isAdmin(request, env) });
  }

  if (path === "/api/admin/orders" && method === "GET") {
    if (!(await isAdmin(request, env))) throw new HttpError(401, "Нужен вход администратора");
    const res = await db
      .prepare(
        "SELECT o.*, u.username, k.license, k.expires_at FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN keys k ON k.order_id = o.id ORDER BY CASE WHEN o.status = 'pending' THEN 0 ELSE 1 END, o.id DESC"
      )
      .all();
    const orders = (res.results || []).map((row) => ({ ...publicOrder(row), username: row.username }));
    return json({ orders });
  }

  const adminOrderMatch = path.match(/^\/api\/admin\/orders\/(\d+)\/(issue|reject)$/);
  if (adminOrderMatch && method === "POST") {
    if (!(await isAdmin(request, env))) throw new HttpError(401, "Нужен вход администратора");
    const id = Number(adminOrderMatch[1]);
    const action = adminOrderMatch[2];
    const order = await db.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first();
    if (!order) throw new HttpError(404, "Заказ не найден");
    if (order.status === "issued") throw new HttpError(409, "Ключ по этому заказу уже выдан");

    if (action === "reject") {
      const body = await readJson(request);
      const note = String(body.note || "").trim().slice(0, 300);
      await db
        .prepare("UPDATE orders SET status = 'rejected', note = ?, processed_at = ? WHERE id = ?")
        .bind(note, nowSec(), id)
        .run();
      return json({ ok: true });
    }

    const body = await readJson(request);
    const term = checkTerm(body.term || order.term);
    if (!term) throw new HttpError(400, "Неизвестный срок");
    const hwid = normalizeHwid(order.hwid);
    if (!hwid) throw new HttpError(400, "Некорректный HWID в заказе");
    const signed = await signLicense(env, hwid, term);
    const now = nowSec();
    await db.batch([
      db
        .prepare("UPDATE orders SET status = 'issued', term = ?, note = '', processed_at = ? WHERE id = ?")
        .bind(term, now, id),
      db
        .prepare("INSERT INTO keys (order_id, user_id, license, term, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, order.user_id, signed.license, term, signed.expires, now)
    ]);
    return json({ ok: true, license: signed.license, term });
  }

  throw new HttpError(404, "Не найдено");
}

const PAGE_ROUTES = {
  "/login": "/account.html",
  "/account": "/account.html",
  "/cabinet": "/account.html",
  "/admin": "/admin.html"
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env, url);
      }
      const page = PAGE_ROUTES[url.pathname.replace(/\/+$/, "")];
      if (page) {
        const assetUrl = new URL(page, url);
        return await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET", headers: request.headers }));
      }
      const response = await env.ASSETS.fetch(request);
      const headers = new Headers(response.headers);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
      return new Response(response.body, { status: response.status, headers });
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      return json({ error: "Внутренняя ошибка сервера" }, 500);
    }
  }
};
