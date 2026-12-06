#!/usr/bin/env tsx
/**
 * Turns a Plausible CSV export (Settings → Imports & Exports → Export to CSV,
 * unzipped) into SQL that loads it into one site's rollups:
 *
 *   tsx scripts/import-plausible-csv.ts --dir <unzipped export> \
 *     --site-id <OpenAnalytics site id> --out import.sql [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *   everyapp db query --file import.sql --yes
 *
 * Plausible exports daily aggregates, so the import fills the same tables the
 * rollup task writes: visit_daily_rollups (totals), visit_daily_dimension_rollups
 * (the Overview cards) and visit_hourly_rollups. It writes no raw page views,
 * so filtered views, goals and funnels start when OpenAnalytics starts tracking;
 * the unfiltered Overview covers the imported days, as Plausible's own imports do.
 *
 * The rollup task rebuilds a day from raw page views when the day is backfilled
 * or marked dirty, which would wipe imported rows. The SQL therefore records the
 * imported days as already rolled up and backfilled (visit_rollup_state), and it
 * refuses days on or after the site's first tracked page view.
 *
 * Mapping notes:
 * - Plausible files each day in the site's timezone; it is filed under the same
 *   UTC day here.
 * - Each day's totals go in one hourly row at 12:00 UTC, so a day lands whole in
 *   its local-day bucket in any timezone within ±11h; hourly charts of imported
 *   days show the day at noon.
 * - Visitors are Plausible's daily uniques, matching OpenAnalytics' daily
 *   visitor hash.
 * - Channels are classified with OpenAnalytics' own rules from the referrer
 *   host and UTM tags, and referrers use its canonical source host.
 * - Locations import the country only: the export has region codes and city
 *   geoname ids but not the names OpenAnalytics stores.
 * - Custom events, props and time on page are not imported.
 *
 * Re-running for the same range replaces what an earlier run imported.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { canonicalSourceHost } from "@/lib/analytics/source-host";
import { classifyTrafficChannel } from "@/lib/analytics/traffic-channel-rules";
import { RollupDimension } from "@/lib/edge/analytics/providers/d1/internal/rollup-dimensions";

const ONE_DAY_MS = 86_400_000;
const HOURS_PER_DAY = 24;
const IMPORT_HOUR = 12;
const ROWS_PER_INSERT = 200;

interface Args {
  dir: string;
  siteId: string;
  out: string;
  from: number | null;
  to: number | null;
}

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`Expected --name value pairs, got ${key ?? "nothing"}`);
    }
    values.set(key.slice(2), value);
  }
  const required = (name: string): string => {
    const value = values.get(name);
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const day = (name: string): number | null =>
    values.has(name) ? dayOf(required(name)) : null;
  return {
    dir: required("dir"),
    siteId: required("site-id"),
    out: required("out"),
    from: day("from"),
    to: day("to"),
  };
}

/** A YYYY-MM-DD date as days since the Unix epoch. */
function dayOf(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!match) throw new Error(`Not a YYYY-MM-DD date: ${date}`);
  return (
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) /
    ONE_DAY_MS
  );
}

function isoDay(day: number): string {
  return new Date(day * ONE_DAY_MS).toISOString().slice(0, 10);
}

/** RFC 4180 CSV with a header row, as ClickHouse's CSVWithNames writes it. */
function readCsv(file: string): Array<Record<string, string>> {
  const text = fs.readFileSync(file, "utf8");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((cells) =>
    cells.some((cell) => cell !== ""),
  );
  if (!header) return [];
  return body.map((cells) =>
    Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ""])),
  );
}

/** The export's file for `name`, with or without a date-range suffix. */
function exportFile(dir: string, name: string): string | null {
  const match = fs
    .readdirSync(dir)
    .find(
      (file) =>
        file === `${name}.csv` ||
        (file.startsWith(`${name}_`) && file.endsWith(".csv")),
    );
  return match ? path.join(dir, match) : null;
}

function rowsOf(dir: string, name: string): Array<Record<string, string>> {
  const file = exportFile(dir, name);
  if (!file) {
    console.warn(`No ${name} file in the export; skipping it.`);
    return [];
  }
  return readCsv(file);
}

function count(value: string | undefined): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
}

/** Plausible's empty markers, as OpenAnalytics' empty label. */
function label(value: string | undefined): string {
  const text = (value ?? "").trim();
  return text === "(not set)" || text === "(none)" || text === "Direct / None"
    ? ""
    : text;
}

/** The host of a stored referrer, which may lack a scheme. */
function referrerHost(referrer: string): string {
  const text = label(referrer);
  if (!text) return "";
  try {
    const host = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`,
    ).hostname;
    return canonicalSourceHost(host);
  } catch {
    return "";
  }
}

/** Sources Plausible names without a referrer URL (UTM-only visits). */
const SOURCE_NAME_HOSTS: ReadonlyMap<string, string> = new Map([
  ["google", "google.com"],
  ["bing", "bing.com"],
  ["duckduckgo", "duckduckgo.com"],
  ["linkedin", "linkedin.com"],
  ["facebook", "facebook.com"],
  ["instagram", "instagram.com"],
  ["twitter", "x.com"],
  ["x", "x.com"],
  ["reddit", "reddit.com"],
  ["youtube", "youtube.com"],
  ["chatgpt", "chatgpt.com"],
  ["perplexity", "perplexity.ai"],
  ["claude", "claude.ai"],
]);

const BROWSER_NAMES: ReadonlyMap<string, string> = new Map([
  ["Microsoft Edge", "Edge"],
  ["Samsung Browser", "Samsung Internet"],
]);

const OS_NAMES: ReadonlyMap<string, string> = new Map([
  ["Mac", "macOS"],
  ["GNU/Linux", "Linux"],
]);

/** Plausible's screen-size classes as ua-parser device types. */
const DEVICE_TYPES: ReadonlyMap<string, string> = new Map([
  ["Desktop", "desktop"],
  ["Laptop", "desktop"],
  ["Mobile", "mobile"],
  ["Tablet", "tablet"],
]);

interface Totals {
  views: number;
  visitors: number;
  sessions: number;
  bounces: number;
  durationMsSum: number;
}

interface DimensionCounts {
  views: number;
  sessions: number;
  visitors: number;
}

class DimensionRows {
  readonly rows = new Map<
    string,
    { dimension: string; day: number; value: string } & DimensionCounts
  >();

  add(
    dimension: RollupDimension,
    day: number,
    value: string,
    counts: DimensionCounts,
  ): void {
    // Bot probes put NUL and other control characters in paths; D1 and
    // SQLite reject them in SQL text, so they're dropped before keying.
    // eslint-disable-next-line no-control-regex
    value = value.replace(/[\u0000-\u001f\u007f]/g, "");
    const key = `${dimension}\u0000${day}\u0000${value}`;
    const row = this.rows.get(key) ?? {
      dimension,
      day,
      value,
      views: 0,
      sessions: 0,
      visitors: 0,
    };
    row.views += counts.views;
    row.sessions += counts.sessions;
    // Visitors of one value on one day can't be told apart across the
    // export's finer rows, so they add up (as the Overview adds days).
    row.visitors += counts.visitors;
    this.rows.set(key, row);
  }
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function insertStatements(
  table: string,
  columns: readonly string[],
  siteId: string,
  rows: ReadonlyArray<readonly (string | number)[]>,
): string[] {
  const statements: string[] = [];
  for (let index = 0; index < rows.length; index += ROWS_PER_INSERT) {
    const chunk = rows.slice(index, index + ROWS_PER_INSERT);
    const values = chunk
      .map(
        (row) =>
          `(${row.map((cell) => (typeof cell === "number" ? String(cell) : sqlString(cell))).join(", ")})`,
      )
      .join(",\n  ");
    const selected = columns
      .map((_, position) => `v.column${position + 1}`)
      .join(", ");
    statements.push(
      `INSERT INTO ${table} (site_pk, ${columns.join(", ")})\nSELECT si.site_pk, ${selected}\nFROM (VALUES\n  ${values}\n) v\nJOIN site_identities si ON si.site_id = ${sqlString(siteId)};`,
    );
  }
  return statements;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const inRange = (day: number) =>
    (args.from === null || day >= args.from) &&
    (args.to === null || day <= args.to);

  const totals = new Map<number, Totals>();
  for (const row of rowsOf(args.dir, "imported_visitors")) {
    const day = dayOf(row.date ?? "");
    if (!inRange(day)) continue;
    totals.set(day, {
      views: count(row.pageviews),
      visitors: count(row.visitors),
      sessions: count(row.visits),
      bounces: count(row.bounces),
      durationMsSum: count(row.visit_duration) * 1000,
    });
  }
  if (totals.size === 0)
    throw new Error("No days to import: check --dir, --from and --to.");
  const days = [...totals.keys()].sort((a, b) => a - b);
  const firstDay = days[0]!;
  const lastDay = days[days.length - 1]!;

  const dimensions = new DimensionRows();
  const each = (
    name: string,
    visit: (day: number, row: Record<string, string>) => void,
  ) => {
    for (const row of rowsOf(args.dir, name)) {
      const day = dayOf(row.date ?? "");
      if (totals.has(day)) visit(day, row);
    }
  };
  const sessionCounts = (row: Record<string, string>): DimensionCounts => ({
    views: count(row.pageviews),
    sessions: count(row.visits),
    visitors: count(row.visitors),
  });

  each("imported_sources", (day, row) => {
    const utmSource = label(row.utm_source);
    const utmMedium = label(row.utm_medium);
    const utmCampaign = label(row.utm_campaign);
    const host =
      referrerHost(row.referrer ?? "") ||
      SOURCE_NAME_HOSTS.get(label(row.source).toLowerCase()) ||
      "";
    const counts = sessionCounts(row);
    dimensions.add(
      RollupDimension.Channel,
      day,
      classifyTrafficChannel({
        referrerHost: host,
        utmSource,
        utmMedium,
        utmCampaign,
      }),
      counts,
    );
    dimensions.add(RollupDimension.Referrer, day, host, counts);
    dimensions.add(RollupDimension.UtmSource, day, utmSource, counts);
    dimensions.add(RollupDimension.UtmMedium, day, utmMedium, counts);
    dimensions.add(RollupDimension.UtmCampaign, day, utmCampaign, counts);
    dimensions.add(RollupDimension.UtmTerm, day, label(row.utm_term), counts);
    dimensions.add(
      RollupDimension.UtmContent,
      day,
      label(row.utm_content),
      counts,
    );
  });
  each("imported_pages", (day, row) => {
    dimensions.add(
      RollupDimension.PagePath,
      day,
      label(row.page),
      sessionCounts(row),
    );
  });
  each("imported_entry_pages", (day, row) => {
    const entrances = count(row.entrances);
    dimensions.add(RollupDimension.EntryPage, day, label(row.entry_page), {
      views: entrances,
      sessions: entrances,
      visitors: count(row.visitors),
    });
  });
  each("imported_exit_pages", (day, row) => {
    const exits = count(row.exits);
    dimensions.add(RollupDimension.ExitPage, day, label(row.exit_page), {
      views: exits,
      sessions: exits,
      visitors: count(row.visitors),
    });
  });
  each("imported_locations", (day, row) => {
    dimensions.add(
      RollupDimension.Country,
      day,
      label(row.country),
      sessionCounts(row),
    );
  });
  each("imported_devices", (day, row) => {
    const device = label(row.device);
    dimensions.add(
      RollupDimension.DeviceType,
      day,
      DEVICE_TYPES.get(device) ?? device.toLowerCase(),
      sessionCounts(row),
    );
  });
  each("imported_browsers", (day, row) => {
    const browser = label(row.browser);
    dimensions.add(
      RollupDimension.Browser,
      day,
      BROWSER_NAMES.get(browser) ?? browser,
      sessionCounts(row),
    );
  });
  each("imported_operating_systems", (day, row) => {
    const os = label(row.operating_system);
    const name = OS_NAMES.get(os) ?? os;
    const version = label(row.operating_system_version);
    dimensions.add(
      RollupDimension.OperatingSystem,
      day,
      [name, version].filter(Boolean).join(" "),
      sessionCounts(row),
    );
  });

  const site = sqlString(args.siteId);
  const sitePk = `(SELECT site_pk FROM site_identities WHERE site_id = ${site})`;
  const statements: string[] = [
    `-- Plausible import for site ${args.siteId}: ${isoDay(firstDay)} to ${isoDay(lastDay)}, ${days.length} days.`,
    `INSERT OR IGNORE INTO site_identities (site_id) SELECT id FROM sites WHERE id = ${site};`,
    // Refuse to import over tracked days: their rollups come from page views.
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM sites WHERE id = ${site}) THEN 1 ELSE json('no such site') END;`,
    `SELECT CASE WHEN (SELECT MIN(started_at) FROM visits WHERE site_pk = ${sitePk}) < ${(lastDay + 1) * ONE_DAY_MS} THEN json('tracked page views overlap the import range') ELSE 1 END;`,
    `DELETE FROM visit_hourly_rollups WHERE site_pk = ${sitePk} AND hour_bucket >= ${firstDay * HOURS_PER_DAY} AND hour_bucket < ${(lastDay + 1) * HOURS_PER_DAY};`,
    `DELETE FROM visit_daily_rollups WHERE site_pk = ${sitePk} AND day >= ${firstDay} AND day <= ${lastDay};`,
    `DELETE FROM visit_daily_dimension_rollups WHERE site_pk = ${sitePk} AND day >= ${firstDay} AND day <= ${lastDay};`,
    `DELETE FROM visit_rollup_dirty_days WHERE site_pk = ${sitePk} AND day >= ${firstDay} AND day <= ${lastDay};`,
  ];

  const dayRows = days.map((day) => {
    const t = totals.get(day)!;
    return [
      day,
      t.views,
      t.visitors,
      t.sessions,
      t.bounces,
      t.durationMsSum,
      t.views,
    ] as const;
  });
  statements.push(
    ...insertStatements(
      "visit_hourly_rollups",
      [
        "hour_bucket",
        "views",
        "visitors",
        "first_visitors",
        "last_visitors",
        "sessions",
        "bounces",
        "duration_ms_sum",
        "duration_ms_count",
      ],
      args.siteId,
      dayRows.map(
        ([
          day,
          views,
          visitors,
          sessions,
          bounces,
          duration,
          durationCount,
        ]) => [
          day * HOURS_PER_DAY + IMPORT_HOUR,
          views,
          visitors,
          visitors,
          visitors,
          sessions,
          bounces,
          duration,
          durationCount,
        ],
      ),
    ),
    ...insertStatements(
      "visit_daily_rollups",
      [
        "day",
        "views",
        "visitors",
        "sessions",
        "bounces",
        "duration_ms_sum",
        "duration_ms_count",
      ],
      args.siteId,
      dayRows.map((row) => [...row]),
    ),
    ...insertStatements(
      "visit_daily_dimension_rollups",
      ["dimension", "day", "value", "views", "sessions", "visitors"],
      args.siteId,
      [...dimensions.rows.values()].map((row) => [
        row.dimension,
        row.day,
        row.value,
        row.views,
        row.sessions,
        row.visitors,
      ]),
    ),
    // The imported days count as rolled up, backfilled and kept, so the rollup
    // task neither rebuilds nor backfills them.
    `INSERT INTO visit_rollup_state (site_pk, first_day, last_day, backfilled, legacy_hourly_until_day, updated_at)
SELECT site_pk, ${firstDay}, ${lastDay}, 1, ${lastDay}, unixepoch() FROM site_identities WHERE site_id = ${site}
ON CONFLICT(site_pk) DO UPDATE SET
  first_day = MIN(visit_rollup_state.first_day, excluded.first_day),
  last_day = MAX(visit_rollup_state.last_day, excluded.last_day),
  backfilled = 1,
  legacy_hourly_until_day = MAX(COALESCE(visit_rollup_state.legacy_hourly_until_day, excluded.legacy_hourly_until_day), excluded.legacy_hourly_until_day),
  updated_at = excluded.updated_at;`,
  );

  fs.writeFileSync(args.out, `${statements.join("\n\n")}\n`);
  const sum = (key: keyof Totals) =>
    days.reduce((total, day) => total + totals.get(day)![key], 0);
  console.log(
    JSON.stringify(
      {
        site: args.siteId,
        from: isoDay(firstDay),
        to: isoDay(lastDay),
        days: days.length,
        pageviews: sum("views"),
        visits: sum("sessions"),
        dailyVisitorsSummed: sum("visitors"),
        dimensionRows: dimensions.rows.size,
        statements: statements.length,
        out: args.out,
      },
      null,
      2,
    ),
  );
}

main();
