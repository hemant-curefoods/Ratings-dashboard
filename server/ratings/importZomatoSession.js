// Pushes the cookies saved by server/ratings/zomato_login.py into ratings_zomato_sessions,
// then confirms they work. zomato_login.py runs this automatically after a login.
//
//   node --env-file=.env server/ratings/importZomatoSession.js            (refuses a different Zomato user)
//   node --env-file=.env server/ratings/importZomatoSession.js --replace  (deliberately switch users)
//
// Like the Timing login, one email can be two Zomato users (email one-time code vs Google
// sign-in) with different outlet access, so the saved session pins its Zomato user ID.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { pool } from "./db.js";
import { getSession, saveSession, recordCheck, getZomatoUser, getZomatoOutlets } from "./zomatoSession.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COOKIES_FILE = path.join(__dirname, "sessions", "zomato_karan_cookies.json");

try {
  const cookies = JSON.parse(fs.readFileSync(COOKIES_FILE, "utf-8")).filter(c => c.domain.includes("zomato.com"));
  const previous = await getSession();
  const pinnedId = previous?.userId ?? null;
  await saveSession({ cookies });

  const restore = async reason => {
    if (previous) await saveSession(previous);
    throw new Error(`${reason} (previous session kept)`);
  };

  const user = await getZomatoUser();
  const expected = (process.env.zomato_karan_username || "").trim().replace(/^["']+|["']+$/g, "").toLowerCase();
  if (!user || (expected && user.email?.toLowerCase() !== expected)) {
    await restore(`logged in as ${user?.email || "nobody"}, expected ${expected} — log in again with the karan account`);
  }

  const outlets = await getZomatoOutlets();
  if (pinnedId && String(user.id) !== String(pinnedId) && !process.argv.includes("--replace")) {
    await restore(`this is Zomato user ${user.id} "${user.name}" with ${outlets.length} outlets, not the saved user ${pinnedId}. Log in with "Continue with Email" (one-time code), not Google. To switch on purpose, re-run with --replace`);
  }
  await saveSession({ cookies, userId: user.id });
  await recordCheck({ status: "connected", outletCount: outlets.length });
  // The cookies now live in the database; don't leave a live session lying around on disk.
  fs.rmSync(COOKIES_FILE, { force: true });
  console.log(`karan Zomato session imported for ${user.email} (Zomato user ${user.id} "${user.name}") — connected, ${outlets.length} outlets visible.`);
} catch (err) {
  console.error(`karan Zomato session import FAILED: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
