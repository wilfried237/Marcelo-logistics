import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "@/lib/db/client";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import { createDocumentStorage } from "@/lib/storage/document-storage";
import { quarantineKeyFor, restoreDocumentForAdmin, runRetention, type RetentionReport } from "@/lib/services/retention";
import { reconcileDocuments } from "@/lib/services/reconciliation";
import { DATABASE_URL, adminClient } from "./env";
import { BUCKET, DAY, brokenStorage, deletionState, deliveredShipmentWithFiles, pdf, policy, retentionUsers, storage } from "./retention-fixtures";

/*
 * Retention against the REAL local Supabase Storage (private bucket) and database:
 * the storage behaviour the deletion design relies on, then quarantine, restore,
 * removal, failure and retry end to end. Local stack only (tests/supabase/env.ts).
 * Test files live under their own prefix and are removed at the end.
 */
const prefix = `retention-test/${randomUUID()}`;
let db: Database;
let users: { staff: AppUser; admin: AppUser; customer: AppUser };
const created: string[] = [];
const put = async (name: string) => {
  const key = `${prefix}/${name}`;
  await storage.upload(key, pdf(), "application/pdf");
  created.push(key);
  return key;
};

beforeAll(async () => {
  db = createPrismaClient(DATABASE_URL, 4);
  users = await retentionUsers(db);
});
afterAll(async () => {
  await adminClient().storage.from(BUCKET).remove(created);
  await db?.$disconnect();
});

describe("Supabase Storage behaviour the deletion design relies on (real local bucket)", () => {
  it("removes a file; the existence check confirms it is gone", async () => {
    const key = await put("remove-me.pdf");
    expect(await storage.exists(key)).toBe(true);
    await storage.remove(key);
    expect(await storage.exists(key)).toBe(false);
  });

  it("a removal error throws and leaves the file in place; a retry then succeeds", async () => {
    const key = await put("retry-me.pdf");
    await expect(brokenStorage.remove(key)).rejects.toThrow("storage remove failed");
    expect(await storage.exists(key)).toBe(true);
    await storage.remove(key);
    expect(await storage.exists(key)).toBe(false);
  });

  it("removing a file that is already missing is not an error (retries are safe)", async () => {
    await expect(storage.remove(`${prefix}/never-existed.pdf`)).resolves.toBeUndefined();
  });

  it("a missing bucket reports no removal error and an empty listing, so runs verify the bucket first and refuse to start", async () => {
    const noBucket = createDocumentStorage(adminClient, `no-such-bucket-${randomUUID().slice(0, 8)}`);
    await expect(noBucket.remove(`${prefix}/x.pdf`)).resolves.toBeUndefined(); // the trap
    expect(await noBucket.exists(`${prefix}/x.pdf`)).toBe(false); // and it looks "absent"
    await expect(noBucket.verify()).rejects.toThrow("storage bucket unavailable");
    await expect(storage.verify()).resolves.toBeUndefined();
    await expect(brokenStorage.verify()).rejects.toThrow("storage bucket unavailable");
    await expect(runRetention(db, noBucket, { policy, execute: true, executionEnabled: true, documentIds: [] })).rejects.toThrow("storage bucket unavailable");
    await expect(reconcileDocuments(db, noBucket, users.staff)).rejects.toThrow("storage bucket unavailable");
  });

  it("an existence check with failing storage throws instead of answering 'missing'", async () => {
    const key = await put("exists.pdf");
    await expect(brokenStorage.exists(key)).rejects.toThrow("storage list failed");
  });

  it("moves a file to quarantine and back; a move never overwrites and fails on a missing source", async () => {
    const key = await put("move-me.pdf");
    const quarantine = `${prefix}/quarantine-copy`;
    created.push(quarantine);
    await storage.move(key, quarantine);
    expect([await storage.exists(key), await storage.exists(quarantine)]).toEqual([false, true]);
    await expect(storage.move(key, quarantine)).rejects.toThrow("storage move failed"); // source missing
    await put("move-me.pdf");
    await expect(storage.move(key, quarantine)).rejects.toThrow("storage move failed"); // destination exists
    await storage.remove(key);
    await storage.move(quarantine, key);
    expect([await storage.exists(key), await storage.exists(quarantine)]).toEqual([true, false]);
  });

  it("lists every key, including nested folders", async () => {
    const a = await put("list/a.pdf");
    const b = await put("list/deeper/b.pdf");
    const keys = await storage.listKeys();
    expect(keys).toEqual(expect.arrayContaining([a, b]));
  });
});

describe("quarantine, restore and removal end to end (real database and bucket)", () => {
  it("quarantines, restores (admin), quarantines again, survives a storage outage at removal, then removes for good", async () => {
    const target = await deliveredShipmentWithFiles(db, users, 1);
    const [d] = target.docs;
    created.push(d.key, quarantineKeyFor(d.id));
    const run = (now: Date, store = storage) => runRetention(db, store, { policy, execute: true, executionEnabled: true, now, documentIds: [d.id] }) as Promise<RetentionReport>;

    expect(await run(target.now)).toMatchObject({ documentsQuarantined: 1, documentsFailed: 0 });
    expect(await deletionState(d.id)).toBe("quarantined");
    expect([await storage.exists(d.key), await storage.exists(quarantineKeyFor(d.id))]).toEqual([false, true]);

    expect(await restoreDocumentForAdmin(db, storage, users.admin, d.id)).toEqual({ ok: true });
    expect(await deletionState(d.id)).toBeNull();
    expect([await storage.exists(d.key), await storage.exists(quarantineKeyFor(d.id))]).toEqual([true, false]);

    expect(await run(target.now)).toMatchObject({ documentsQuarantined: 1 });
    const afterGrace = new Date(target.now.getTime() + 31 * DAY);
    // Storage down from the start: the run refuses to begin; nothing changes.
    await expect(run(afterGrace, brokenStorage)).rejects.toThrow("storage bucket unavailable");
    expect(await deletionState(d.id)).toBe("quarantined");
    // Storage failing partway (bucket reachable, file operations failing): reported, nothing removed.
    const outage = await run(afterGrace, { ...storage, exists: brokenStorage.exists, remove: brokenStorage.remove });
    expect(outage).toMatchObject({ documentsFailed: 1, documentsPurged: 0 });
    expect(outage.items[0]).toMatchObject({ outcome: "failed", stage: "check" });
    expect(await deletionState(d.id)).toBe("quarantined");
    expect(await storage.exists(quarantineKeyFor(d.id))).toBe(true);

    expect(await run(afterGrace)).toMatchObject({ documentsPurged: 1, documentsFailed: 0 });
    expect(await deletionState(d.id)).toBe("gone");
    expect(await storage.exists(quarantineKeyFor(d.id))).toBe(false);
    expect(await run(afterGrace)).toMatchObject({ documentsPurged: 0, itemsTotal: 0 });
  });

  it("reconciliation on the real bucket finds a record without a file and a file without a record, and changes nothing", async () => {
    const target = await deliveredShipmentWithFiles(db, users, 1);
    const [d] = target.docs;
    await storage.remove(d.key); // the record now has no file
    const orphan = await put("orphan.pdf");
    const report = await reconcileDocuments(db, storage, users.staff);
    expect(report.missingFiles.map((m) => m.documentId)).toContain(d.id);
    expect(report.orphanFiles.concat().map((o) => o.key)).toContain(orphan);
    expect(await storage.exists(orphan)).toBe(true);
    expect(await deletionState(d.id)).toBeNull();
  });
});
