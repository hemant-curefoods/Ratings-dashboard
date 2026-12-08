// Zomato partner session for Ratings & Insights — the karan account (zomato_karan_username),
// which sees all ~3,092 Curefoods outlets. Kept apart from the Timing tab's santhosh
// session on purpose: its own table, so it never shows up in (or overwrites) Timing's
// connections. 2-step verification is on, so the session comes from a manual browser
// login (server/ratings/zomato_login.py → importZomatoSession.js) and lives on as
// cookies; every call merges back any Set-Cookie Zomato returns so the session keeps
// rolling forward.

import { pool } from "./db.js";

export const RATINGS_ZOMATO_ACCOUNT = "karan";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";

let tableReady = null;

export function ensureSessionTable() {
  tableReady ??= pool.query(`
    CREATE TABLE IF NOT EXISTS ratings_zomato_sessions (
      account      VARCHAR(50)  PRIMARY KEY,
      session      JSONB,
      status       VARCHAR(20)  NOT NULL DEFAULT 'unknown',
      outlet_count INT,
      last_error   TEXT,
      checked_at   TIMESTAMPTZ,
      updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    )
  `).catch(err => { tableReady = null; throw err; });
  return tableReady;
}

export async function getSession(account = RATINGS_ZOMATO_ACCOUNT) {
  await ensureSessionTable();
  const { rows } = await pool.query(`SELECT session FROM ratings_zomato_sessions WHERE account = $1`, [account]);
  return rows[0]?.session || null;
}

export async function saveSession(session, account = RATINGS_ZOMATO_ACCOUNT) {
  await ensureSessionTable();
  await pool.query(`
    INSERT INTO ratings_zomato_sessions (account, session, updated_at)
    VALUES ($1, $2, NOW())
    ON CONFLICT (account) DO UPDATE SET session = EXCLUDED.session, updated_at = NOW()
  `, [account, JSON.stringify(session)]);
}

export async function recordCheck({ status, outletCount = null, error = null }, account = RATINGS_ZOMATO_ACCOUNT) {
  await ensureSessionTable();
  await pool.query(`
    INSERT INTO ratings_zomato_sessions (account, status, outlet_count, last_error, checked_at)
    VALUES ($1, $2, $3, $4, NOW())
    ON CONFLICT (account) DO UPDATE
      SET status = EXCLUDED.status, outlet_count = EXCLUDED.outlet_count,
          last_error = EXCLUDED.last_error, checked_at = NOW()
  `, [account, status, outletCount, error]);
}

async function loadCookies() {
  const session = await getSession();
  if (!session?.cookies?.length) throw new Error("SESSION_EXPIRED: no karan Zomato session — run server/ratings/zomato_login.py");
  return session.cookies;
}

function cookieHeaderFor(cookies, host) {
  return cookies
    .filter(c => (c.domain.startsWith(".") ? host.endsWith(c.domain.slice(1)) : host === c.domain))
    .map(c => `${c.name}=${c.value}`)
    .join("; ");
}

// Fold Set-Cookie values back into the saved session.
async function mergeSetCookies(cookies, res, host) {
  const setCookies = res.headers.getSetCookie?.() || [];
  if (!setCookies.length) return;
  for (const sc of setCookies) {
    const [pair, ...attrs] = sc.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const domainAttr = attrs.find(a => a.trim().toLowerCase().startsWith("domain="));
    const domain = domainAttr ? domainAttr.split("=")[1].trim() : host;
    const existing = cookies.find(c => c.name === name && c.domain.replace(/^\./, "") === domain.replace(/^\./, ""));
    if (existing) existing.value = value;
    else cookies.push({ name, value, domain, path: "/", expires: -1 });
  }
  // Keep the rest of the session (the pinned userId) — only the cookies roll forward.
  const session = await getSession();
  await saveSession({ ...session, cookies });
}

export async function zrequest(url, { method = "GET", body, headers = {} } = {}) {
  const host = new URL(url).host;
  const cookies = await loadCookies();
  const res = await fetch(url, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      Cookie: cookieHeaderFor(cookies, host),
      Accept: "application/json",
      "User-Agent": UA,
      Referer: "https://www.zomato.com/partners/onlineordering/",
      Origin: "https://www.zomato.com",
      // merchant-gw (api.zomato.com) 403s with "invalid client id" without these
      "x-client-id": "zomato_web_merchant",
      "x-zomato-app-version": "2",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  await mergeSetCookies(cookies, res, host);
  const text = await res.text();
  // www.zomato.com sits behind Akamai, which turns away cloud/datacenter addresses.
  if (res.status === 403 && (/akamai/i.test(res.headers.get("server") || "") || text.includes("Access Denied"))) {
    throw new Error(`BLOCKED: Zomato's website firewall (Akamai) refused this network address for ${new URL(url).pathname} — the karan login is still valid`);
  }
  if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
    throw new Error(`SESSION_EXPIRED: Zomato returned HTTP ${res.status} for ${new URL(url).pathname}`);
  }
  try { return JSON.parse(text); } catch { throw new Error(`Zomato ${new URL(url).pathname}: non-JSON response (HTTP ${res.status})`); }
}

const zget = url => zrequest(url);

// Which Zomato user the saved cookies belong to (null if logged out).
export async function getZomatoUser() {
  const body = await zget("https://www.zomato.com/restaurant-onboard-diy/check-auth");
  return body?.loggedIn ? { id: body.userId, name: body.userName, email: body.userEmail } : null;
}

// All outlets the karan account can see; throws SESSION_EXPIRED if the cookies are dead.
export async function getZomatoOutlets() {
  const body = await zget("https://api.zomato.com/merchant-gw/web/restaurant/get-all-minimal-lite");
  if (!Array.isArray(body?.entities)) throw new Error("SESSION_EXPIRED: outlet list missing from Zomato response");
  return body.entities.map(e => ({ res_id: String(e.id), name: e.name, subzone: e.subzone }));
}

// Live check: refreshes the cookies, records status + outlet count. Never throws.
export async function checkSession() {
  try {
    const outlets = await getZomatoOutlets();
    await recordCheck({ status: "connected", outletCount: outlets.length });
    return { ok: true, outlets };
  } catch (err) {
    const status = err.message.startsWith("BLOCKED") ? "blocked" : err.message.startsWith("SESSION_EXPIRED") ? "expired" : "error";
    await recordCheck({ status, error: err.message }).catch(() => {});
    return { ok: false, status, error: err.message };
  }
}
