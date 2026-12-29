// The speed limit: at most speedLimit.perMinute checks started per visitor (web routes) or per person (POST /check)
// in one fixed minute. Only starting a check counts; reading, explaining again and leaving don't.
// Feedback messages and tests of rules use the same machinery with an hour as the window, in buckets of their own.
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import type pg from "pg";
import { pool } from "./db.js";
import { speedLimit } from "./limits.js";

// Fixed, so the same address always gives the same bucket, on every copy of the app.
const KEY_LABEL = "ai-output-checker speed limit v1";
// Without GATE_SECRET every copy of the app makes its own key, so the limit is per copy. That is acceptable:
// without the secret our own server is down anyway, and OpenRouter keeps its daily limits.
const fallbackKey = randomBytes(32);
let derived: { secret: string; key: Buffer } | null = null;

function hmacKey(): Buffer {
  const secret = process.env.GATE_SECRET?.trim();
  if (!secret) return fallbackKey;
  if (derived?.secret !== secret) {
    derived = { secret, key: Buffer.from(hkdfSync("sha256", secret, "", KEY_LABEL, 32)) };
  }
  return derived.key;
}

// What is stored instead of the address or the name: it can be compared, never read back.
function bucket(kind: "visitor" | "person" | "feedback" | "test", value: string): string {
  return createHmac("sha256", hmacKey()).update(`${kind}:${value}`).digest("hex");
}

// The first four groups of an IPv6 address (its /64): one home or one server usually has the whole /64,
// so a visitor can't get a fresh limit by changing the last part.
function ipv6Prefix(address: string): string | null {
  const [head = "", tail, extra] = address.toLowerCase().split("::");
  if (extra !== undefined) return null;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // An IPv4 tail (::ffff:1.2.3.4) takes two groups; it never matters for the /64 part.
  const groups = left.length + right.length + right.filter((g) => g.includes(".")).length;
  const missing = tail === undefined ? 0 : 8 - groups;
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  return full.slice(0, 4).map((g) => Number.parseInt(g || "0", 16).toString(16)).join(":");
}

// The visitor as an address, or the /64 of an IPv6 address. null if there is no usable address.
export function visitorAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  let address = raw.trim().replace(/%.*$/, "");
  // An IPv4 address seen through an IPv6 socket.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) address = mapped;
  const version = isIP(address);
  if (version === 4) return address;
  if (version === 6) return ipv6Prefix(address);
  return null;
}

// On Vercel the visitor's address is in x-forwarded-for, which Vercel overwrites itself, so a visitor can't fake it
// (https://vercel.com/docs/headers/request-headers). Everywhere else headers are ignored and the socket is the visitor.
// null if there is no usable address.
export function knownAddress(req: Request): string | null {
  const raw = process.env.VERCEL
    ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]
    : req.socket.remoteAddress;
  return visitorAddress(raw);
}
// Without a usable address everyone shares one bucket: stricter, never a way around the limit.
const addressOf = (req: Request) => knownAddress(req) ?? "unknown";

export const visitorOf = (req: Request) => bucket("visitor", addressOf(req));
// The same visitor in a bucket of its own, so messages and checks never use up each other.
export const feedbackVisitorOf = (req: Request) => bucket("feedback", addressOf(req));

// And again for tests of rules: they never use up the checks.
export const testVisitorOf = (req: Request) => bucket("test", addressOf(req));

export const personOf = (keyName: string) => bucket("person", keyName);

// windowStart is the window that was counted in, for giveBack().
export type SpeedCheck = { ok: true; windowStart: Date } | { ok: false; retryAfterSeconds: number };

type Limit = { max: number; window: "minute" | "hour" };

// Older windows are deleted. It must be longer than the longest window (an hour), or a running one would be deleted
// and its count would start again.
export const OLD_WINDOW = "interval '2 hours'";

// Counts one more for this bucket in the current window, in one statement, so copies of the app running at the same
// time can't both see room for one more. The same statement deletes old windows (an index scan).
export async function take(bucketId: string, { max, window }: Limit, db: pg.Pool | pg.PoolClient = pool): Promise<SpeedCheck> {
  const { rows } = await db.query<{ counted: boolean; window_start: Date; retry_after: number }>(
    `WITH old AS (
       DELETE FROM speed_limits WHERE window_start < now() - ${OLD_WINDOW}
     ), hit AS (
       INSERT INTO speed_limits AS s (bucket, window_start, count) VALUES ($1, date_trunc($3, now(), 'UTC'), 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET count = s.count + 1 WHERE s.count < $2
       RETURNING 1
     )
     SELECT EXISTS (SELECT 1 FROM hit) AS counted, date_trunc($3, now(), 'UTC') AS window_start,
            ceil(extract(epoch FROM date_trunc($3, now(), 'UTC') + ('1 ' || $3)::interval - now()))::int AS retry_after`,
    [bucketId, max, window],
  );
  const row = rows[0]!;
  return row.counted ? { ok: true, windowStart: row.window_start } : { ok: false, retryAfterSeconds: Math.max(1, row.retry_after) };
}

// Undoes one successful take(), in the window it was counted in, also when a new one has begun. count can't be 0, so
// the last one deletes the row. The row is locked first, so a take() at the same moment is never lost.
export async function giveBack(bucketId: string, windowStart: Date): Promise<void> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const row = [bucketId, windowStart];
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const { rows } = await client.query<{ count: number }>(
      "SELECT count FROM speed_limits WHERE bucket = $1 AND window_start = $2 FOR UPDATE",
      row,
    );
    if (rows[0]) {
      await client.query(
        rows[0].count > 1
          ? "UPDATE speed_limits SET count = count - 1 WHERE bucket = $1 AND window_start = $2"
          : "DELETE FROM speed_limits WHERE bucket = $1 AND window_start = $2",
        row,
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch((rollbackErr: Error) => (broken = rollbackErr));
    throw err;
  } finally {
    client.release(broken);
  }
}

// One started check.
export const takeStart = (bucketId: string) => take(bucketId, { max: speedLimit.perMinute, window: "minute" });
