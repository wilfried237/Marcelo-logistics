import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "@/lib/db/client";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import type { RetentionStorage } from "@/lib/services/documents";
import { placeLegalHold } from "@/lib/services/legal-holds";
import { quarantineKeyFor, runRetention, type RetentionReport } from "@/lib/services/retention";
import { BUCKET, DAY, deletionState, deliveredShipmentWithFiles, policy, retentionUsers, storage } from "./retention-fixtures";
import { DATABASE_URL, adminClient } from "./env";

/*
 * Retention against the REAL local Supabase Postgres and Storage, with truly
 * parallel transactions (PGlite runs one at a time). A legal hold placed while
 * quarantined files are being removed for good waits for the document in
 * progress; every other document of the shipment is then restored, never removed.
 */
let db: Database;
let holdDb: Database;
let users: { staff: AppUser; admin: AppUser; customer: AppUser };
const created: string[] = [];

beforeAll(async () => {
  db = createPrismaClient(DATABASE_URL, 4);
  holdDb = createPrismaClient(DATABASE_URL, 2);
  users = await retentionUsers(db);
});
afterAll(async () => {
  if (created.length) await adminClient().storage.from(BUCKET).remove(created);
  await db?.$disconnect();
  await holdDb?.$disconnect();
});

describe("legal holds and deletion running at the same time (real Postgres and Storage)", () => {
  it("a hold placed during final removal waits for the document in progress; the others are restored, never removed", async () => {
    const target = await deliveredShipmentWithFiles(db, users, 4);
    const ids = target.docs.map((d) => d.id);
    for (const d of target.docs) created.push(d.key, quarantineKeyFor(d.id));
    expect(await runRetention(db, storage, { policy, execute: true, executionEnabled: true, now: target.now, documentIds: ids })).toMatchObject({ documentsQuarantined: 4 });

    const removals: number[] = [];
    let firstRemovalStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => (firstRemovalStarted = resolve));
    const slow: RetentionStorage = {
      ...storage,
      remove: async (key) => {
        removals.push(Date.now());
        if (removals.length === 1) {
          firstRemovalStarted();
          await new Promise((r) => setTimeout(r, 800)); // a slow storage call while this document's transaction holds the lock
        }
        await storage.remove(key);
      },
    };
    const afterGrace = new Date(target.now.getTime() + 31 * DAY);
    const run = runRetention(db, slow, { policy, execute: true, executionEnabled: true, now: afterGrace, documentIds: ids }) as Promise<RetentionReport>;
    await firstStarted;
    const holdStart = Date.now();
    const hold = await placeLegalHold(holdDb, users.admin, { scope: "shipment", targetId: target.id, reason: "Concurrency check: dispute opened" });
    const holdPlacedAt = Date.now();
    const report = await run;

    expect(hold.ok).toBe(true);
    expect(holdPlacedAt - holdStart).toBeGreaterThanOrEqual(500); // it waited for the retention lock
    expect(removals.filter((at) => at > holdPlacedAt)).toEqual([]); // nothing removed once the hold existed
    expect(report).toMatchObject({ documentsPurged: 1, documentsRestored: 3, documentsFailed: 0 });
    for (const d of target.docs) {
      const state = await deletionState(d.id);
      if (state === "gone") continue; // the one in progress before the hold
      expect(state).toBeNull();
      expect(await storage.exists(d.key)).toBe(true); // restored to its place in the real bucket
      expect(await storage.exists(quarantineKeyFor(d.id))).toBe(false);
    }
  });

  it("parallel runs never move or remove the same file twice, and never fail on each other", async () => {
    const target = await deliveredShipmentWithFiles(db, users, 5);
    const ids = target.docs.map((d) => d.id);
    for (const d of target.docs) created.push(d.key, quarantineKeyFor(d.id));
    const moves: string[] = [];
    const removes: string[] = [];
    const counted: RetentionStorage = {
      ...storage,
      move: async (from, to) => {
        moves.push(from);
        await storage.move(from, to);
      },
      remove: async (key) => {
        removes.push(key);
        await storage.remove(key);
      },
    };
    const parallel = (now: Date) => Promise.all([1, 2, 3].map(() => runRetention(db, counted, { policy, execute: true, executionEnabled: true, now, documentIds: ids }) as Promise<RetentionReport>));

    const quarantine = await parallel(target.now);
    expect(quarantine.reduce((n, r) => n + r.documentsFailed, 0)).toBe(0);
    expect(quarantine.reduce((n, r) => n + r.documentsQuarantined, 0)).toBe(5);
    expect(new Set(moves).size).toBe(5);
    expect(moves).toHaveLength(5);

    const purge = await parallel(new Date(target.now.getTime() + 31 * DAY));
    expect(purge.reduce((n, r) => n + r.documentsFailed, 0)).toBe(0);
    expect(purge.reduce((n, r) => n + r.documentsPurged, 0)).toBe(5);
    expect(removes).toHaveLength(5);
    expect(new Set(removes).size).toBe(5);
    for (const d of target.docs) expect(await deletionState(d.id)).toBe("gone");
  });
});
