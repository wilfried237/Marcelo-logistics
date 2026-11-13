import type { SupabaseClient } from "@supabase/supabase-js";
import type { DocumentStorage, RetentionStorage } from "@/lib/services/documents";

/**
 * Supabase Storage operations for private documents, on a given client and bucket
 * (the app passes the service-role client; the tests pass local clients).
 *
 * Behaviour verified against Supabase Storage (tests/supabase/retention-storage.test.ts):
 * - remove() reports failures in its result rather than throwing, and returns NO error
 *   for a file that is already missing, or for a bucket that does not exist. So a removal
 *   is always followed by an existence check where it matters.
 * - The client's exists() answers "false" both for a missing file and for an error, so it
 *   is NOT used: existence is read from a folder listing, which reports errors.
 * - move() fails if the source is missing or the destination already exists.
 * - A listing of a bucket that does not exist is simply empty (no error), so verify()
 *   checks the bucket itself before any run relies on "file absent".
 */
export function createDocumentStorage(client: () => SupabaseClient, bucketName: string): DocumentStorage & RetentionStorage {
  const bucket = () => client().storage.from(bucketName);
  const split = (key: string) => {
    const i = key.lastIndexOf("/");
    return i < 0 ? { dir: "", name: key } : { dir: key.slice(0, i), name: key.slice(i + 1) };
  };
  return {
    async upload(key, bytes, contentType) {
      const { error } = await bucket().upload(key, bytes, { contentType, upsert: false });
      if (error) throw new Error("storage upload failed");
    },
    async remove(key) {
      const { error } = await bucket().remove([key]);
      if (error) throw new Error("storage remove failed");
    },
    async signedUrl(key, expiresInSeconds) {
      const { data, error } = await bucket().createSignedUrl(key, expiresInSeconds, { download: true });
      if (error || !data) throw new Error("signed url failed");
      return data.signedUrl;
    },
    async exists(key) {
      const { dir, name } = split(key);
      const { data, error } = await bucket().list(dir, { search: name, limit: 100 });
      if (error || !data) throw new Error("storage list failed");
      return data.some((entry) => entry.name === name && entry.id !== null);
    },
    async move(from, to) {
      const { error } = await bucket().move(from, to);
      if (error) throw new Error("storage move failed");
    },
    async verify() {
      const { data, error } = await client().storage.getBucket(bucketName);
      if (error || !data || data.public) throw new Error("storage bucket unavailable");
    },
    async listKeys(limit = 100_000) {
      const keys: string[] = [];
      const folders = [""];
      while (folders.length) {
        const prefix = folders.shift()!;
        for (let offset = 0; ; offset += 1000) {
          const { data, error } = await bucket().list(prefix, { limit: 1000, offset, sortBy: { column: "name", order: "asc" } });
          if (error || !data) throw new Error("storage list failed");
          for (const entry of data) {
            const path = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.id === null) folders.push(path);
            else keys.push(path);
          }
          if (keys.length > limit) throw new Error("storage listing too large");
          if (data.length < 1000) break;
        }
      }
      return keys;
    },
  };
}
