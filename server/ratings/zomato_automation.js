// Daily Zomato ratings fetch (cron entry point, 6:00 AM IST). Separate from the Swiggy
// mail pipeline (daily_automation.js) and writes ONLY to zomato_order_reviews — never to
// zomato_outlet_master.
//
//   node server/ratings/zomato_automation.js                 (normal daily run)
//   node server/ratings/zomato_automation.js 2026-11-01 2026-11-29   (manual backfill range)
//
// Does what the partner dashboard does for Order History → Download data → Order history,
// with the karan session (zomatoSession.js) for all ~3,092 outlets:
//   set-csrf → download/query → poll download/status → fetch the zip → parse the CSV.
//
// Ratings arrive days after the order (an order placed Sep 1 can be rated Sep 5), and the
// report is filtered by ORDER date. So each run re-downloads the last LOOKBACK_DAYS order
// dates and upserts by order_id: a rating that appeared or changed since the last run is
// written, unchanged rows are left alone. Only orders with a rating or a review are stored.
//
// New restaurant_ids (not in zomato_outlet_master) follow the Swiggy rule: their reviews
// are still stored (hidden until the outlet is mapped), and they're reported in Settings →
// Health Check via system_alerts until someone adds them to the master table.

import XLSX from "xlsx";
import { pool } from "./db.js";
import { zrequest, getSession, getZomatoOutlets, recordCheck } from "./zomatoSession.js";

// Measured 2026-11-30: orders 1 day old are ~8% rated, 2 days ~10%, and the rate settles at
// ~11–12% from day 3–4 on. 10 days leaves plenty of room for late ratings.
const LOOKBACK_DAYS = 10;

// Same category strings every time — the Health Check page looks rows up by exact category.
const FETCH_ALERT = "Ratings & Insights Zomato Fetch";
const NEW_OUTLET_ALERT = "Ratings & Insights Zomato New Outlets";
const MARKER_KEY = "zomato_last_success_date";
const LOCK_KEY = "zomato_run_lock";
const STALE_LOCK_MS = 2 * 60 * 60 * 1000;

const API = "https://api.zomato.com/merchant-gw";

// Writes straight to system_alerts (no email), same as daily_automation.js.
async function markAlert(category, severity, message, details) {
  const existing = await pool.query(`SELECT id FROM system_alerts WHERE category = $1 AND resolved_at IS NULL`, [category]);
  if (existing.rows.length > 0) {
    await pool.query(
      `UPDATE system_alerts SET occurrence_count = occurrence_count + 1, severity = $2, message = $3, details = $4 WHERE id = $1`,
      [existing.rows[0].id, severity, message, details],
    );
  } else {
    await pool.query(`INSERT INTO system_alerts (category, severity, message, details) VALUES ($1, $2, $3, $4)`, [category, severity, message, details]);
  }
}

async function clearAlert(category) {
  await pool.query(`UPDATE system_alerts SET resolved_at = NOW() WHERE category = $1 AND resolved_at IS NULL`, [category]);
}

// YYYY-MM-DD in IST regardless of the host's timezone.
function getISTDateString(offsetDays = 0) {
  return new Date(Date.now() + 5.5 * 3600 * 1000 + offsetDays * 86400 * 1000).toISOString().slice(0, 10);
}

async function getState(key) {
  const res = await pool.query("SELECT value FROM pipeline_state WHERE key = $1", [key]);
  return res.rows[0]?.value ?? null;
}

async function setState(key, value) {
  await pool.query(
    `INSERT INTO pipeline_state (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value],
  );
}

async function takeLock() {
  const held = await getState(LOCK_KEY);
  if (held && Date.now() - Number(held) < STALE_LOCK_MS) return false;
  await setState(LOCK_KEY, String(Date.now()));
  return true;
}

// Order History → Download data → Order history, for every outlet karan can see.
async function downloadOrderHistory(startDate, endDate) {
  const { userId } = await getSession();
  const csrf = (await zrequest(`${API}/set-csrf`, { method: "POST" })).csrf;
  const headers = { "x-zomato-mx-csrf-token": csrf, "x-zomato-source-identifier": "merchant-dashboard" };
  const resIds = (await getZomatoOutlets()).map(o => o.res_id);

  const query = await zrequest(`${API}/web/order/history/download/query`, {
    method: "POST", headers,
    body: { uuid: String(userId), start_date: startDate, end_date: endDate, res_id: resIds.join(","), download_type: "all_orders" },
  });
  if (!query?.query_id) throw new Error(`download not started: ${JSON.stringify(query).slice(0, 300)}`);

  const started = Date.now();
  for (;;) {
    await new Promise(r => setTimeout(r, 5000));
    const status = await zrequest(
      `${API}/web/order/history/download/status?uuid=${userId}&query_id=${encodeURIComponent(query.query_id)}&download_type=all_orders`,
      { headers },
    );
    if (status.download_status === "finished" && status.download_link) {
      const res = await fetch(status.download_link, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`report zip download failed: HTTP ${res.status}`);
      const zip = XLSX.CFB.read(Buffer.from(await res.arrayBuffer()), { type: "buffer" });
      const csv = zip.FileIndex.find(f => /\.csv$/i.test(f.name));
      if (!csv) throw new Error("report zip has no CSV inside");
      return { csv: Buffer.from(csv.content).toString("utf8"), outletCount: resIds.length };
    }
    if (/fail|error/i.test(status.download_status || "")) throw new Error(`report generation failed: ${JSON.stringify(status).slice(0, 300)}`);
    if (Date.now() - started > 15 * 60 * 1000) throw new Error("report not ready after 15 minutes");
  }
}

const text = v => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim());
const num = v => (text(v) === null || isNaN(Number(text(v))) ? null : Number(text(v)));

// "02:07 PM, November 19 2026" (IST) → ISO timestamp with the IST offset.
function parsePlacedAt(v) {
  const m = text(v)?.match(/^(\d{1,2}):(\d{2})\s*(AM|PM),\s*([A-Za-z]+)\s+(\d{1,2})\s+(\d{4})$/);
  if (!m) return null;
  const month = new Date(`${m[4]} 1, 2000`).getMonth();
  if (isNaN(month)) return null;
  const hour = (Number(m[1]) % 12) + (m[3] === "PM" ? 12 : 0);
  const pad = n => String(n).padStart(2, "0");
  return `${m[6]}-${pad(month + 1)}-${pad(m[5])}T${pad(hour)}:${m[2]}:00+05:30`;
}

// "1 x 2 Medium Veg Pizzas @ 549, 2 x Thums Up" → ["2 Medium Veg Pizzas @ 549", "Thums Up"].
// Splits only on a comma followed by "<qty> x ", so commas inside an item name survive;
// the quantity is dropped and a name repeated in one order is kept once.
export function splitItems(itemsInOrder) {
  const names = (text(itemsInOrder) ?? "")
    .split(/,\s*(?=\d+\s*x\s)/i)
    .map(part => text(part.replace(/^\d+\s*x\s+/i, "")))
    .filter(Boolean);
  return [...new Set(names)];
}

// Yields each CSV record as an array of fields, one at a time (quoted fields may hold
// commas, "" escapes and newlines). Parsing the ~190k-row report with XLSX.read built the
// whole sheet in memory and ran the EC2 container out of heap; this keeps one row at a time.
function* csvRecords(csv) {
  let field = "", record = [], quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (csv[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { record.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && csv[i + 1] === "\n") i++;
      record.push(field); field = "";
      yield record; record = [];
    } else field += ch;
  }
  if (field !== "" || record.length) { record.push(field); yield record; }
}

function* csvObjects(csv) {
  const records = csvRecords(csv.replace(/^﻿/, ""));
  const header = records.next().value || [];
  for (const rec of records) {
    if (rec.length === 1 && rec[0] === "") continue;
    const row = {};
    header.forEach((h, i) => { row[h.trim()] = rec[i] ?? null; });
    yield row;
  }
}

function parseRows(csv) {
  const byKey = new Map();
  let ratedOrders = 0, totalOrders = 0;
  for (const r of csvObjects(csv)) {
    totalOrders++;
    const orderId = text(r["Order ID"]);
    const restaurantId = text(r["Restaurant ID"]);
    if (!orderId || !restaurantId) continue;
    const rating = num(r["Rating"]);
    const review = text(r["Review"]);
    if (rating === null && review === null) continue;
    ratedOrders++;
    const items = splitItems(r["Items in order"]);
    for (const item of items.length ? items : ["(no item name)"]) {
      byKey.set(`${orderId}::${restaurantId}::${item}`, [
        orderId, restaurantId, parsePlacedAt(r["Order Placed At"]), item,
        rating, num(r["KPT duration (minutes)"]), num(r["Rider wait time (minutes)"]), review,
      ]);
    }
  }
  return { totalOrders, ratedOrders, rated: [...byKey.values()] };
}

// Insert new rated orders; update an existing one only if something actually changed.
async function upsertReviews(rows) {
  let inserted = 0, updated = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000);
    const res = await pool.query(`
      INSERT INTO zomato_order_reviews
        (order_id, restaurant_id, order_placed_at, item_name, rating, kpt_duration_minutes, rider_wait_time_minutes, review)
      VALUES ${chunk.map((_, j) => `(${Array.from({ length: 8 }, (_, k) => `$${j * 8 + k + 1}`).join(",")})`).join(",")}
      ON CONFLICT (order_id, restaurant_id, item_name) DO UPDATE SET
        order_placed_at = EXCLUDED.order_placed_at, rating = EXCLUDED.rating,
        kpt_duration_minutes = EXCLUDED.kpt_duration_minutes,
        rider_wait_time_minutes = EXCLUDED.rider_wait_time_minutes, review = EXCLUDED.review
      WHERE (zomato_order_reviews.order_placed_at, zomato_order_reviews.rating, zomato_order_reviews.kpt_duration_minutes,
             zomato_order_reviews.rider_wait_time_minutes, zomato_order_reviews.review)
        IS DISTINCT FROM
            (EXCLUDED.order_placed_at, EXCLUDED.rating, EXCLUDED.kpt_duration_minutes,
             EXCLUDED.rider_wait_time_minutes, EXCLUDED.review)
      RETURNING (xmax = 0) AS inserted
    `, chunk.flat());
    for (const r of res.rows) r.inserted ? inserted++ : updated++;
  }
  return { inserted, updated };
}

// restaurant_ids with reviews but no zomato_outlet_master row — reported, never auto-added.
async function reportNewOutlets() {
  const { rows } = await pool.query(`
    SELECT r.restaurant_id, COUNT(*) AS reviews
    FROM zomato_order_reviews r LEFT JOIN zomato_outlet_master o ON o.restaurant_id = r.restaurant_id
    WHERE o.restaurant_id IS NULL GROUP BY r.restaurant_id ORDER BY reviews DESC
  `);
  if (!rows.length) {
    await clearAlert(NEW_OUTLET_ALERT);
    return [];
  }
  await markAlert(
    NEW_OUTLET_ALERT, "WARNING",
    `${rows.length} Zomato restaurant_id(s) have ratings but aren't in zomato_outlet_master — their ratings are stored but hidden until the outlet is added.`,
    JSON.stringify(rows),
  );
  return rows;
}

async function main() {
  const [argStart, argEnd] = process.argv.slice(2);
  const endDate = argEnd || argStart || getISTDateString(-1);
  const startDate = argStart || getISTDateString(-LOOKBACK_DAYS);
  console.log(`[${new Date().toISOString()}] Zomato ratings fetch: order dates ${startDate} → ${endDate}`);

  if (!(await takeLock())) {
    console.log("Another Zomato run holds the lock — exiting.");
    return;
  }
  try {
    const { csv, outletCount } = await downloadOrderHistory(startDate, endDate);
    const { totalOrders, ratedOrders, rated } = parseRows(csv);
    const { inserted, updated } = await upsertReviews(rated);
    const newOutlets = await reportNewOutlets();
    await recordCheck({ status: "connected", outletCount });
    await setState(MARKER_KEY, endDate);
    await clearAlert(FETCH_ALERT);
    console.log(`Done: ${outletCount} outlets, ${totalOrders} orders, ${ratedOrders} rated (${rated.length} item rows) → ${inserted} new, ${updated} updated.` +
      (newOutlets.length ? ` ${newOutlets.length} restaurant_id(s) not in zomato_outlet_master: ${newOutlets.map(r => r.restaurant_id).join(", ")}` : ""));
  } catch (err) {
    const expired = /SESSION_EXPIRED/.test(err.message);
    if (expired) await recordCheck({ status: "expired", error: err.message }).catch(() => {});
    await markAlert(
      FETCH_ALERT, "CRITICAL",
      expired
        ? "The karan Zomato login has expired — run server/ratings/zomato_login.py and log in again (Continue with Email + one-time code)."
        : `Zomato ratings fetch failed: ${err.message}`,
      JSON.stringify({ startDate, endDate, error: err.message }),
    ).catch(() => {});
    console.error(`FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await setState(LOCK_KEY, "").catch(() => {});
  }
}

main().finally(() => pool.end());
