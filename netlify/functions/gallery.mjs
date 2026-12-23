import { createClient } from "@supabase/supabase-js";
import { createHash, randomUUID } from "node:crypto";

const PAGE_SIZE = 100;
const QUERY_BATCH_SIZE = 1000;
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SIGNED_URL_LIFETIME_SECONDS = 60 * 60;
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=60",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff"
};

export default async (request) => {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET" });
  }

  const params = new URL(request.url).searchParams;
  const seed = params.get("seed") ?? randomUUID();
  const cursor = params.get("cursor");
  if (!UUID_PATTERN.test(seed) || (cursor !== null && (!params.has("seed") || !UUID_PATTERN.test(cursor)))) {
    return jsonResponse({ error: "Invalid gallery pagination" }, 400, { "Cache-Control": "no-store" });
  }

  const supabaseUrl = normalizeSupabaseUrl(process.env.SUPABASE_URL);
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY?.trim();

  if (!supabaseUrl || !supabaseSecretKey) {
    return jsonResponse({ error: "Gallery service is not configured" }, 503);
  }

  const supabase = createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });

  try {
    // Shuffle the complete approved catalog by a per-visit seed rather than
    // shuffling only the newest page. Scan metadata in bounded batches; sign
    // image URLs only for the requested 100 photos.
    const approvedRows = [];
    let lastId = null;
    for (;;) {
      let query = supabase.from("gallery_uploads")
        .select("id, storage_path, caption, approved_at, created_at")
        .eq("status", "approved")
        .order("id", { ascending: true });
      if (lastId) query = query.gt("id", lastId);
      const { data: rows, error: rowsError } = await query.limit(QUERY_BATCH_SIZE);
      if (rowsError) {
        console.error("Approved gallery query failed", { code: rowsError.code });
        return jsonResponse({ error: "Gallery is temporarily unavailable" }, 503);
      }
      if (!rows?.length) break;
      approvedRows.push(...rows);
      const endId = rows[rows.length - 1].id;
      if (endId === lastId) throw new Error("Gallery query did not advance");
      lastId = endId;
      if (rows.length < QUERY_BATCH_SIZE) break;
    }
    const cursorRank = cursor ? randomRank(seed, cursor) : null;
    const remaining = approvedRows
      .map(row => ({ row, rank: randomRank(seed, row.id) }))
      .filter(({ row, rank }) => cursorRank === null || rank > cursorRank ||
        (rank === cursorRank && row.id > cursor))
      .sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.row.id.localeCompare(b.row.id));
    // Some approved records may point to files that no longer exist.
    // Continue in the same random order until we have 100 signed photos or
    // have examined the entire remaining collection.
    const photos = [];
    let examined = 0;
    while (examined < remaining.length && photos.length < PAGE_SIZE) {
      const batch = remaining.slice(examined, examined + PAGE_SIZE).map(item => item.row);
      const validRows = batch.filter(isValidGalleryRow);
      let signedUrlsByPath = new Map();
      if (validRows.length) {
        const paths = validRows.map(row => row.storage_path);
        const { data: signedObjects, error: signingError } = await supabase.storage
          .from("gallery")
          .createSignedUrls(paths, SIGNED_URL_LIFETIME_SECONDS);
        if (signingError) {
          console.error("Gallery URL signing failed", { name: signingError.name });
          return jsonResponse({ error: "Gallery is temporarily unavailable" }, 503);
        }
        signedUrlsByPath = new Map((signedObjects || [])
          .filter(item => item?.path && item?.signedUrl && !item.error)
          .map(item => [item.path, item.signedUrl]));
      }
      for (const row of batch) {
        examined++;
        const imageUrl = signedUrlsByPath.get(row.storage_path);
        if (imageUrl && isValidGalleryRow(row)) {
          photos.push({
            id: row.id, imageUrl,
            caption: normalizeCaption(row.caption),
            approvedAt: row.approved_at || row.created_at
          });
        }
        if (photos.length === PAGE_SIZE) break;
      }
    }
    const nextCursor = examined < remaining.length ? remaining[examined - 1].row.id : null;

    return jsonResponse({ photos, nextCursor }, 200);
  } catch (error) {
    console.error("Gallery function failed", { name: error?.name || "Error" });
    return jsonResponse({ error: "Gallery is temporarily unavailable" }, 503);
  }
};

// Stable random order within a visit; the cursor stays valid even if that
// approved row is subsequently removed. Each fresh seed gives a new sample.
function randomRank(seed, id) {
  return createHash("sha256").update(seed).update(":").update(id).digest("hex");
}

function normalizeSupabaseUrl(value) {
  try {
    const url = new URL(value?.trim());
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function isValidGalleryRow(row) {
  return Boolean(
    row &&
    typeof row.id === "string" &&
    typeof row.storage_path === "string" &&
    /^uploads\/\d{4}\/\d{2}\/[0-9a-f-]+\.(?:jpe?g|png|webp|heic|heif)$/i.test(row.storage_path) &&
    typeof row.created_at === "string"
  );
}

function normalizeCaption(value) {
  if (typeof value !== "string") return null;
  const caption = value.trim().replace(/\s+/g, " ").slice(0, 300);
  return caption || null;
}

function jsonResponse(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders }
  });
}
