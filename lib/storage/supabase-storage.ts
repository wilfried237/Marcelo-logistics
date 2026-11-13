import "server-only";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import type { DocumentStorage, RetentionStorage } from "@/lib/services/documents";
import { createDocumentStorage } from "./document-storage";

export const DOCUMENT_BUCKET = "customer-documents";

/**
 * Private Supabase Storage bucket accessed with the service role, ONLY after
 * the caller passed application and RLS ownership checks. Clients never get
 * direct bucket access; downloads use 60-second signed URLs. Removal failures
 * throw (Supabase reports them in the result); see document-storage.ts for the
 * verified behaviour of each operation.
 */
export function supabaseDocumentStorage(): DocumentStorage & RetentionStorage {
  return createDocumentStorage(createSupabaseAdminClient, DOCUMENT_BUCKET);
}
