// Creates the Zomato Ratings tables (zomato_tables_migration.sql) and loads
// zomato_outlet_master from the "Zomato" tab of the master sheet — the same columns the
// Swiggy outlet_master holds:
//   Res_id → restaurant_id, main_brand → brand_name, sub_brand_name → sub_brand,
//   standardized_city → city, store_name → kitchen (normalised, see normaliseKitchen)
// zone is left NULL for every outlet for now.
//
//   node --env-file=.env server/ratings/loadZomatoOutletMaster.js "<path to master sheet .xlsx>"
//
// Re-runnable: the sheet is the source of truth, so re-running updates mapped columns.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import XLSX from "xlsx";
import { pool } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clean = v => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim());
const resId = v => clean(v)?.replace(/\.0+$/, "") ?? null;

// "Kondapur - Millet Express - Online" → "Kondapur Millet Express":
// drop the word "Online", turn _ , - into spaces, collapse whitespace. Also strips the
// sheet's stray garbage (Excel "_x0081_" escapes and non-printable characters), e.g.
// "â_x0081_ Bandra - Arambam - Online" → "Bandra Arambam".
export const normaliseKitchen = v =>
  clean(
    String(v ?? "")
      .replace(/_x[0-9a-f]{4}_/gi, " ")
      .replace(/[^\x20-\x7e]/g, " ")
      .replace(/online/gi, " ")
      .replace(/[_,-]/g, " ")
      .replace(/\s+/g, " "),
  );

const file = process.argv[2];
try {
  if (!file) throw new Error("usage: loadZomatoOutletMaster.js <master sheet .xlsx>");
  await pool.query(fs.readFileSync(path.join(__dirname, "zomato_tables_migration.sql"), "utf-8"));

  const sheet = XLSX.readFile(file).Sheets["Zomato"];
  if (!sheet) throw new Error(`no "Zomato" tab in ${file}`);
  const rows = new Map();
  for (const r of XLSX.utils.sheet_to_json(sheet, { defval: null })) {
    const id = resId(r.Res_id);
    if (!id) continue;
    rows.set(id, [id, clean(r.main_brand), clean(r.standardized_city), normaliseKitchen(r.store_name), null, clean(r.sub_brand_name)]);
  }

  const values = [...rows.values()];
  for (let i = 0; i < values.length; i += 500) {
    const chunk = values.slice(i, i + 500);
    await pool.query(`
      INSERT INTO zomato_outlet_master (restaurant_id, brand_name, city, kitchen, zone, sub_brand)
      VALUES ${chunk.map((_, j) => `(${Array.from({ length: 6 }, (_, k) => `$${j * 6 + k + 1}`).join(",")})`).join(",")}
      ON CONFLICT (restaurant_id) DO UPDATE SET
        brand_name = EXCLUDED.brand_name, city = EXCLUDED.city, kitchen = EXCLUDED.kitchen,
        zone = EXCLUDED.zone, sub_brand = EXCLUDED.sub_brand
    `, chunk.flat());
  }
  console.log(`zomato_outlet_master: ${values.length} outlets loaded from the sheet.`);
} catch (err) {
  console.error(`loadZomatoOutletMaster FAILED: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
