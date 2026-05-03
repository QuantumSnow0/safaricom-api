import "dotenv/config";
import cors from "cors";
import express from "express";
import pg from "pg";

const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.VERCEL &&
  databaseUrl.includes("@db.") &&
  databaseUrl.includes(".supabase.co")
) {
  console.warn(
    "[safaricom-api] DATABASE_URL uses direct db.*.supabase.co — often fails on Vercel. " +
      "Replace with Supabase Connect → Transaction pooler (host …pooler.supabase.com, port 6543)."
  );
}
const pool = new Pool({
  connectionString: databaseUrl,
  ssl:
    process.env.DATABASE_SSL === "false"
      ? false
      : { rejectUnauthorized: false },
});

const app = express();
app.use(cors());
app.use(express.json());

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 50;
const isProd = process.env.NODE_ENV === "production";

function dbErrorPayload(err, fallbackMessage) {
  const body = { error: fallbackMessage };
  if (!isProd && err?.code) body.code = err.code;
  if (!isProd && err?.message) body.detail = err.message;
  return body;
}

function parseIntParam(value, fallback) {
  const n = parseInt(String(value), 10);
  return Number.isFinite(n) ? n : fallback;
}

app.get("/estates", async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    const add = (fragment, ...values) => {
      for (const v of values) {
        params.push(v);
        fragment = fragment.replace("?", `$${params.length}`);
      }
      conditions.push(fragment);
    };

    const regionRaw = req.query.region_name?.toString().trim() ?? "";
    const clusterRaw = req.query.cluster_name?.toString().trim() ?? "";
    const listAllInRegionCluster = Boolean(regionRaw && clusterRaw);

    if (listAllInRegionCluster) {
      add(
        "lower(trim(region_name::text)) = lower(trim(?::text))",
        regionRaw
      );
      add(
        "lower(trim(cluster_name::text)) = lower(trim(?::text))",
        clusterRaw
      );
    } else {
      if (regionRaw) add("region_name ilike ?", `%${regionRaw}%`);
      if (clusterRaw) add("cluster_name ilike ?", `%${clusterRaw}%`);
    }

    if (
      req.query.available_for_sale !== undefined &&
      req.query.available_for_sale !== ""
    ) {
      const v = String(req.query.available_for_sale).toLowerCase();
      if (v === "true" || v === "1") add("available_for_sale = ?", true);
      else if (v === "false" || v === "0") add("available_for_sale = ?", false);
    }

    if (req.query.q) {
      const like = `%${String(req.query.q)}%`;
      add(
        "(estate_name ilike ? or cluster_name ilike ? or region_name ilike ?)",
        like,
        like,
        like
      );
    }

    if (req.query.bbox) {
      const parts = String(req.query.bbox).split(",").map(Number);
      if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
        const [a, b, c, d] = parts;
        const minLon = Math.min(a, c);
        const maxLon = Math.max(a, c);
        const minLat = Math.min(b, d);
        const maxLat = Math.max(b, d);
        add(
          "longitude between ? and ? and latitude between ? and ?",
          minLon,
          maxLon,
          minLat,
          maxLat
        );
      }
    }

    const where =
      conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";

    const selectCols = `
      select
        estate_id,
        estate_name,
        created_at,
        latitude,
        longitude,
        region_name,
        cluster_name,
        contractor_name,
        no_of_houses,
        occupancy,
        region_id,
        available_for_sale,
        cluster_id
      from public.fiber_estates
      ${where}
    `;

    if (listAllInRegionCluster) {
      const dataSql = `${selectCols} order by estate_name`;
      const { rows } = await pool.query(dataSql, params);
      const total = rows.length;
      return res.json({
        data: rows,
        total,
        page: 1,
        limit: null,
        totalPages: 1,
        mode: "all_in_region_cluster",
      });
    }

    const limit = Math.min(
      Math.max(parseIntParam(req.query.limit, DEFAULT_LIMIT), 1),
      MAX_LIMIT
    );
    const page = Math.max(parseIntParam(req.query.page, 1), 1);
    const offset = (page - 1) * limit;

    const pageParams = [...params, limit, offset];
    const limIdx = pageParams.length - 1;
    const offIdx = pageParams.length;
    const dataSql = `${selectCols} order by estate_id limit $${limIdx} offset $${offIdx}`;

    const countSql = `select count(*)::int as total from public.fiber_estates ${where}`;
    const countParams = params;

    const [dataResult, countResult] = await Promise.all([
      pool.query(dataSql, pageParams),
      pool.query(countSql, countParams),
    ]);

    const total = countResult.rows[0]?.total ?? 0;

    res.json({
      data: dataResult.rows,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json(dbErrorPayload(err, "Failed to load estates"));
  }
});

app.get("/estates/:estateId", async (req, res) => {
  const estateId = req.params.estateId;
  if (!/^\d+$/.test(estateId)) {
    return res.status(400).json({ error: "Invalid estate_id" });
  }
  try {
    const { rows } = await pool.query(
      `select
        estate_id,
        estate_name,
        created_at,
        latitude,
        longitude,
        region_name,
        cluster_name,
        contractor_name,
        no_of_houses,
        occupancy,
        region_id,
        available_for_sale,
        cluster_id
      from public.fiber_estates
      where estate_id = $1`,
      [estateId]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Not found" });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json(dbErrorPayload(err, "Failed to load estate"));
  }
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/", (_req, res) => {
  res.json({ service: "safaricom-api", health: "/health", estates: "/estates" });
});

const port = parseIntParam(process.env.PORT, 3000);
if (!process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`Listening on http://localhost:${port}`);
  });
}

export default app;
