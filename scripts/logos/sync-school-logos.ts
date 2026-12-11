import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DATABASE_NAME, queryLocal, queryRemote, runWrangler, sqlValue } from "./scrape-website-logos.js";
import { SCHOOL_LOGO_COLUMNS, sqlNullable, type LogoFields } from "./manual-review/catalog.js";

type LogoRow = LogoFields & { source: string; source_id: string };
type PublishedLogo = LogoRow;

const columns = ["source", "source_id", ...SCHOOL_LOGO_COLUMNS].join(", ");
const missingLogo = "(logo_key IS NULL OR TRIM(logo_key) = '')";
const reviewed = "(logo_reviewed_at IS NOT NULL OR lettermark_logo IS NOT NULL OR seal_logo IS NOT NULL OR symbol_logo IS NOT NULL)";
const batchSize = 250;
const pageSize = 5_000;

function schoolKey(row: LogoRow): string {
  return JSON.stringify([row.source, row.source_id]);
}

export function planLogoSync(remote: PublishedLogo[], local: LogoRow[]) {
  const localBySchool = new Map(local.map((row) => [schoolKey(row), row]));
  const updates: PublishedLogo[] = [];
  let alreadySynced = 0;
  let differentLocalLogo = 0;
  let missingLocally = 0;
  for (const logo of remote) {
    const current = localBySchool.get(schoolKey(logo));
    if (!current) missingLocally++;
    else if (logo.logo_reviewed_at || logo.lettermark_logo || logo.seal_logo || logo.symbol_logo) {
      if (SCHOOL_LOGO_COLUMNS.some((column) => column === "logo_key" ? Boolean(logo.logo_key && current.logo_key !== logo.logo_key) :
        (current[column] ?? null) !== (logo[column] ?? null))) updates.push(logo);
      else alreadySynced++;
    } else if (!current.logo_key || /^ *$/.test(current.logo_key)) updates.push(logo);
    else if (current.logo_key === logo.logo_key) alreadySynced++;
    else differentLocalLogo++;
  }
  return { updates, alreadySynced, differentLocalLogo, missingLocally };
}

export function buildLocalLogoUpdates(updates: PublishedLogo[]): string {
  const statements: string[] = [];
  const fields = SCHOOL_LOGO_COLUMNS.filter((column) => column !== "logo_key");
  const assignments = fields.map((column) => `${column} = published.${column}`).join(", ");
  for (let start = 0; start < updates.length; start += batchSize) {
    const batch = updates.slice(start, start + batchSize);
    const typed = batch.filter((logo) => logo.logo_reviewed_at || logo.lettermark_logo || logo.seal_logo || logo.symbol_logo);
    const legacy = batch.filter((logo) => !typed.includes(logo));
    if (typed.length) {
      const rows = typed.map((logo) => `(${[sqlValue(logo.source), sqlValue(logo.source_id),
        ...SCHOOL_LOGO_COLUMNS.map((column) => sqlNullable(logo[column]))].join(", ")})`);
      statements.push(`WITH published (${columns}) AS (VALUES\n  ${rows.join(",\n  ")}\n)
UPDATE educational_institutions AS school
SET logo_key = COALESCE(published.logo_key, school.logo_key), ${assignments}, updated_at = CURRENT_TIMESTAMP
FROM published WHERE school.source = published.source AND school.source_id = published.source_id RETURNING id;`);
    }
    if (legacy.length) {
      const rows = legacy.map((logo) => `(${sqlValue(logo.source)}, ${sqlValue(logo.source_id)}, ${sqlNullable(logo.logo_key)})`);
      statements.push(`WITH published (source, source_id, logo_key) AS (VALUES\n  ${rows.join(",\n  ")}\n)
UPDATE educational_institutions AS school
SET logo_key = published.logo_key, updated_at = CURRENT_TIMESTAMP
FROM published
WHERE school.source = published.source AND school.source_id = published.source_id
  AND (school.logo_key IS NULL OR TRIM(school.logo_key) = '')
RETURNING id;`);
    }
  }
  return statements.join("\n");
}

async function applyLocalLogoUpdates(updates: PublishedLogo[]): Promise<number> {
  if (!updates.length) return 0;
  const directory = await mkdtemp(path.join(tmpdir(), "nukleio-logo-sync-"));
  try {
    const sqlFile = path.join(directory, "update-logo-keys.sql");
    await writeFile(sqlFile, buildLocalLogoUpdates(updates), "utf8");
    const output = await runWrangler(["d1", "execute", DATABASE_NAME, "--local", "--json", "--file", sqlFile]);
    const results = JSON.parse(output) as Array<{ success?: boolean; results?: Array<{ id: string }> }>;
    if (!Array.isArray(results) || !results.length ||
        results.some((result) => !result.success || !Array.isArray(result.results))) {
      throw new Error("Wrangler did not confirm all local logo updates. Rerun the sync to check the remaining rows.");
    }
    return results.reduce((count, result) => count + (result.results?.length ?? 0), 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function loadPublishedLogos(): Promise<PublishedLogo[]> {
  const logos: PublishedLogo[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await queryRemote<PublishedLogo & { id: string }>(`SELECT id, ${columns}
FROM educational_institutions AS school
WHERE (NOT ${missingLogo} OR ${reviewed})
  ${after === undefined ? "" : `AND id > ${sqlValue(after)}`}
ORDER BY id LIMIT ${pageSize};`);
    logos.push(...page);
    if (page.length < pageSize) return logos;
    after = page.at(-1)!.id;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log("npm run logos:sync            Sync published school logos and palettes from remote D1.\n" +
      "npm run logos:sync -- --dry-run  Show what would be synced.");
    return;
  }

  console.log("Comparing published remote logos with the local school catalog…");
  const [remote, local] = await Promise.all([
    loadPublishedLogos(),
    queryLocal<LogoRow>(`SELECT ${columns} FROM educational_institutions;`, 96 * 1024 * 1024),
  ]);
  if (!local.length) throw new Error("The local school catalog is empty. Import the school records locally before syncing logos.");
  const plan = planLogoSync(remote, local);
  const count = values["dry-run"] ? plan.updates.length : await applyLocalLogoUpdates(plan.updates);
  console.log(`Remote schools with logo data: ${remote.length.toLocaleString()}`);
  console.log(`Already in sync: ${plan.alreadySynced.toLocaleString()}`);
  console.log(`${values["dry-run"] ? "Would sync in local D1" : "Synced in local D1"}: ${count.toLocaleString()}`);
  if (plan.differentLocalLogo) console.log(`Different local logo preserved: ${plan.differentLocalLogo.toLocaleString()}`);
  if (plan.missingLocally) console.log(`Remote school missing from local catalog: ${plan.missingLocally.toLocaleString()}`);
  if (!values["dry-run"] && count < plan.updates.length) {
    console.log(`Local records that changed since the initial check: ${(plan.updates.length - count).toLocaleString()}. Rerun with --dry-run to check again.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
