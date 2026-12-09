// Backup round trip: every column a backup is meant to carry survives export → wipe → restore.
// Rows are filled from the schema itself, so a column added later is checked without editing
// this file; columns the backup leaves out on purpose are listed in DERIVED.
import fs from "fs";
import os from "os";
import path from "path";
import { beforeEach, describe, expect, it } from "vitest";
import { eq, getTableColumns } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { faces, groups, notes, people, photos, socialAccountPosts, socialAccounts } from "@shared/schema";
import { db } from "../server/db";
import { executeImportXml, writeExportXmlToFile } from "../server/task-worker";
import { resetDb } from "./helpers/db";
import { slugToTypeId } from "../server/centrifuge/fields-map";

/** Rebuilt after a restore (vector index, clustering, chunking, kadence), so not in backups. */
const DERIVED = new Set([
  "vector_id",
  "vector_synced_at",
  "kadence",
  "kadence_generated_at",
  "cluster_id",
  // Recounted from social_follows at the end of a restore.
  "followers_count",
  "following_count",
]);

const WHEN = new Date("2025-01-02T03:04:05.000Z");

/** A value for `col` that differs from its default, so a dropped column shows up as a mismatch. */
function fill(col: PgColumn): unknown {
  switch (col.columnType) {
    case "PgText":
    case "PgVarchar":
      return `${col.name} <&> "q"`; // characters XML must escape
    case "PgInteger":
    case "PgBigInt53":
      return 7;
    case "PgReal":
    case "PgDoublePrecision":
      return 1.5;
    case "PgBoolean":
      return col.default === true ? false : true;
    case "PgTimestamp":
    case "PgTimestampString":
      return WHEN;
    case "PgDateString":
    case "PgDate":
      return "2025-01-02";
    case "PgArray":
      return ["a", "b"];
    case "PgJsonb":
    case "PgJson":
      return { k: "v" };
    default:
      throw new Error(`fill: no value for ${col.name} (${col.columnType})`);
  }
}

function fullRow(table: PgTable, overrides: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(getTableColumns(table))) {
    if (DERIVED.has(col.name)) continue;
    row[key] = key in overrides ? overrides[key] : fill(col);
  }
  return row;
}

async function readRow(table: PgTable, id: string) {
  const idCol = (getTableColumns(table) as Record<string, PgColumn>).id;
  const [row] = await db.select().from(table).where(eq(idCol, id));
  return row as Record<string, unknown> | undefined;
}

/** Columns whose value changed across the round trip, as `name: before → after`. */
function diff(table: PgTable, before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [key, col] of Object.entries(getTableColumns(table))) {
    if (DERIVED.has(col.name)) continue;
    const a = JSON.stringify(before[key]);
    const b = JSON.stringify(after[key]);
    if (a !== b) out.push(`${col.name}: ${a} → ${b}`);
  }
  return out;
}

describe("backup export → restore", () => {
  beforeEach(resetDb);

  it("restores every backed-up column of the core tables unchanged", async () => {
    const ids = {
      person: "11111111-1111-1111-1111-111111111111",
      photo: "22222222-2222-2222-2222-222222222222",
      account: "33333333-3333-3333-3333-333333333333",
      post: "44444444-4444-4444-4444-444444444444",
      face: "55555555-5555-5555-5555-555555555555",
      note: "66666666-6666-6666-6666-666666666666",
      group: "77777777-7777-7777-7777-777777777777",
    };
    const typeId = slugToTypeId("instagram");

    const seeds: Array<[PgTable, Record<string, unknown>]> = [
      [photos, fullRow(photos, { id: ids.photo, prmLocation: `post:${ids.post}` })],
      [
        people,
        fullRow(people, {
          id: ids.person,
          sex: "female",
          socialAccountUuids: [ids.account],
          jobs: [{ company: "Acme", title: "Eng" }],
          additionalEmails: ["a@example.com"],
          additionalPhones: ["555"],
          osintRuns: { emails: ["a@example.com"], phones: [], usernames: [] },
          deniedRecommendations: ["x"],
          aiBackendNotes: [],
        }),
      ],
      [
        socialAccounts,
        fullRow(socialAccounts, {
          id: ids.account,
          typeId,
          username: "round_trip_user",
          ownerUuid: ids.person,
          groupId: null, // an account belongs to a person or a group, not both
          mergedInto: null, // a merged-away account is a separate case
          mergedAt: null,
        }),
      ],
      [
        socialAccountPosts,
        fullRow(socialAccountPosts, {
          id: ids.post,
          socialAccountId: ids.account,
          postType: "post",
          imageUuid: ids.photo,
          coauthorAccountIds: [ids.account],
        }),
      ],
      [faces, fullRow(faces, { id: ids.face, photoId: ids.photo, embedding: [0.1, 0.2] })],
      [notes, fullRow(notes, { id: ids.note, personId: ids.person, imageUuid: ids.photo })],
      [groups, fullRow(groups, { id: ids.group, members: [ids.person], centerAccountId: ids.account })],
    ];

    const before: Array<[PgTable, Record<string, unknown>]> = [];
    for (const [table, row] of seeds) {
      await db.insert(table).values(row as never);
      before.push([table, (await readRow(table, row.id as string))!]);
    }

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "prm-backup-")), "backup.xml");
    await writeExportXmlToFile(file, { includeHistory: true });

    await resetDb();
    await executeImportXml(await fs.promises.readFile(file));

    const problems: string[] = [];
    for (const [table, row] of before) {
      const name = (table as unknown as Record<symbol, string>)[Symbol.for("drizzle:Name")];
      const after = await readRow(table, row.id as string);
      if (!after) {
        problems.push(`${name}: row not restored`);
        continue;
      }
      for (const d of diff(table, row, after)) problems.push(`${name}.${d}`);
    }
    expect(problems).toEqual([]);
  });
});
