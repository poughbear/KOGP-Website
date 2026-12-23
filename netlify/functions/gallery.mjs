import { createClient } from "@supabase/supabase-js";

const PAGE_SIZE = 100;
const CURSOR_LIMIT = 512;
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

  let cursor;
  try {
    cursor = decodeCursor(new URL(request.url).searchParams.get("cursor"));
  } catch {
    return jsonResponse({ error: "Invalid gallery cursor" }, 400, { "Cache-Control": "no-store" });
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
    let query = supabase
      .from("gallery_uploads")
      .select("id, storage_path, caption, approved_at, created_at")
      .eq("status", "approved")
      .order("approved_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .order("id", { ascending: false });

    if (cursor) {
      const { approvedAt, createdAt, id } = cursor;
      if (approvedAt === null) {
        query = query.is("approved_at", null)
          .or(`created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.lt.${id})`);
      } else {
        query = query.or(`approved_at.lt.${approvedAt},approved_at.is.null,and(approved_at.eq.${approvedAt},created_at.lt.${createdAt}),and(approved_at.eq.${approvedAt},created_at.eq.${createdAt},id.lt.${id})`);
      }
    }
    const { data: rows, error: rowsError } = await query.limit(PAGE_SIZE + 1);

    if (rowsError) {
      console.error("Approved gallery query failed", { code: rowsError.code });
      return jsonResponse({ error: "Gallery is temporarily unavailable" }, 503);
    }

    const sourceRows = (rows || []).slice(0, PAGE_SIZE);
    const nextCursor = (rows || []).length > PAGE_SIZE
      ? encodeCursor(sourceRows[sourceRows.length - 1])
      : null;
    const validRows = sourceRows.filter(isValidGalleryRow);

    if (validRows.length === 0) {
      return jsonResponse({ photos: [], nextCursor }, 200);
    }

    const paths = validRows.map((row) => row.storage_path);
    const { data: signedObjects, error: signingError } = await supabase.storage
      .from("gallery")
      .createSignedUrls(paths, SIGNED_URL_LIFETIME_SECONDS);

    if (signingError) {
      console.error("Gallery URL signing failed", { name: signingError.name });
      return jsonResponse({ error: "Gallery is temporarily unavailable" }, 503);
    }

    const signedUrlsByPath = new Map(
      (signedObjects || [])
        .filter((item) => item?.path && item?.signedUrl && !item.error)
        .map((item) => [item.path, item.signedUrl])
    );

    const photos = validRows.flatMap((row) => {
      const imageUrl = signedUrlsByPath.get(row.storage_path);
      if (!imageUrl) return [];

      return [{
        id: row.id,
        imageUrl,
        caption: normalizeCaption(row.caption),
        approvedAt: row.approved_at || row.created_at
      }];
    });

    return jsonResponse({ photos, nextCursor }, 200);
  } catch (error) {
    console.error("Gallery function failed", { name: error?.name || "Error" });
    return jsonResponse({ error: "Gallery is temporarily unavailable" }, 503);
  }
};

// Cursors describe the last source row, not the signed subset. The final
// ID ordering breaks timestamp ties; null approvals sort after all dates.
function decodeCursor(value) {
  if (value === null) return null;
  if (!value || value.length > CURSOR_LIMIT || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid cursor");
  const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  const timestamp = (s) => typeof s === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(s) &&
    Number.isFinite(Date.parse(s));
  if (!cursor || !(cursor.approvedAt === null || timestamp(cursor.approvedAt)) ||
      !timestamp(cursor.createdAt) ||
      typeof cursor.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cursor.id)) {
    throw new Error("Invalid cursor");
  }
  return cursor;
}

function encodeCursor(row) {
  const token = Buffer.from(JSON.stringify({
    approvedAt: row.approved_at ?? null, createdAt: row.created_at, id: row.id
  })).toString("base64url");
  decodeCursor(token);
  return token;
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

