import type { RouteHandler } from "../../http";
import pool from "../../../infrastructure/database/pool.ts";

const actions = [
  "view",
  "like",
  "whatsapp",
  "linkedin",
  "facebook",
  "native",
  "copy",
];
const headers = { "Cache-Control": "no-store" };

const handle: RouteHandler = async ({ request, url }) => {
  const scope = url.searchParams.get("scope");
  const resource = url.searchParams.get("resource");
  const locale = url.searchParams.get("locale");
  const action = url.searchParams.get("action");
  const write = request.method === "POST";
  if (
    !scope ||
    !["dev", "design", "production", "local"].includes(scope) ||
    !resource ||
    !/^[a-z0-9_-]{1,128}$/i.test(resource) ||
    (locale !== "fr" && locale !== "en") ||
    (write &&
      (!action ||
        !actions.includes(action) ||
        request.headers.get("x-editorial-event") !== "1"))
  ) {
    return Response.json({ error: "INVALID_EVENT" }, { status: 400, headers });
  }
  const key = [scope, resource, locale];
  try {
    // PostgreSQL serializes concurrent increments on the same resource row.
    const result = write
      ? await pool.query(
          `
          INSERT INTO konektag.editorial_engagement AS e (scope, resource, locale, counts)
          VALUES ($1, $2, $3, jsonb_build_object($4::text, 1))
          ON CONFLICT (scope, resource, locale) DO UPDATE
          SET counts = e.counts || jsonb_build_object($4::text, COALESCE((e.counts->>$4::text)::bigint, 0) + 1)
          RETURNING counts`,
          [...key, action],
        )
      : await pool.query(
          "SELECT counts FROM konektag.editorial_engagement WHERE scope=$1 AND resource=$2 AND locale=$3",
          key,
        );
    const counts = result.rows[0]?.counts ?? {};
    const channels = Object.fromEntries(
      actions.slice(2).map((name) => [name, counts[name] ?? 0]),
    );
    return Response.json(
      {
        views: counts.view ?? 0,
        likes: counts.like ?? 0,
        shares: Object.values<number>(channels).reduce((a, b) => a + b, 0),
        channels,
      },
      { headers },
    );
  } catch {
    return Response.json(
      { error: "COUNTERS_UNAVAILABLE" },
      { status: 503, headers },
    );
  }
};
export const GET = handle;
export const POST = handle;
