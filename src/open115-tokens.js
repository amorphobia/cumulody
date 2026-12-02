import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "./subsonic.js";

export function openSuccess(reply) {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return false;
  if (Object.hasOwn(reply, "state")) return [true, 1, "1"].includes(reply.state);
  return [0, "0"].includes(reply.code);
}

const invalidRefresh = new Set([40140114, 40140115, 40140116, 40140119, 40140120]);
const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

// Only reachable through the internal Durable Object binding. One owner per Worker.
export class Open115Tokens {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/token") return new Response(null, { status: 404 });
    const rejected = await request.text(); // Generation of a rejected access token, or empty.
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const grant = await this.currentGrant(rejected);
        return json({ accessToken: grant.accessToken, generation: grant.generation });
      } catch (error) {
        if (error instanceof ApiError) return json({ error: error.message }, error.httpStatus);
        return json({ error: "Open115 token service is unavailable." }, 503);
      }
    });
  }

  async currentGrant(rejected) {
    const seed = this.env.DRIVE115_REFRESH_TOKEN?.trim();
    if (!seed) throw new ApiError(0, "Configure DRIVE115_REFRESH_TOKEN.", 503);
    const fingerprint = createHash("sha256").update(seed).digest("hex");
    const saved = await this.ctx.storage.get("grant");
    const current = saved?.fingerprint === fingerprint ? saved : undefined;
    if (current && current.refreshAt > Date.now() && current.generation !== rejected) return current;

    if (this.backoff?.fingerprint === fingerprint && this.backoff.until > Date.now()) throw this.backoff.error;
    const refreshToken = current?.refreshToken ?? seed;
    const response = await fetch("https://passportapi.115.com/open/refreshToken", {
      method: "POST", body: new URLSearchParams({ refresh_token: refreshToken }),
      redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10000)
    });
    const reply = await response.json().catch(() => null);
    const code = Number(reply?.code || reply?.errno);
    if (response.status === 429 || code === 40140117 || invalidRefresh.has(code)) {
      const invalid = invalidRefresh.has(code);
      const error = new ApiError(0, invalid ? "Open115 rejected the refresh token. Configure a newly authorized DRIVE115_REFRESH_TOKEN."
        : "Open115 rate-limited token refresh. Retry later.", 503);
      const seconds = Number(response.headers.get("retry-after"));
      const delay = invalid ? Infinity : Math.max(60, Number.isFinite(seconds) ? seconds : 0);
      this.backoff = { fingerprint, error, until: Date.now() + delay * 1000 };
      throw error;
    }
    const data = reply?.data;
    if (!response.ok || !openSuccess(reply) || typeof data?.access_token !== "string" || !data.access_token.trim()) {
      const detail = Number.isSafeInteger(code) ? ", code " + code : "";
      throw new ApiError(0, "Open115 token refresh failed (HTTP " + response.status + detail + ").", 502);
    }
    const ttl = Number(data.expires_in);
    const lifetime = Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 : 7200000;
    const grant = {
      fingerprint, accessToken: data.access_token, refreshToken: data.refresh_token?.trim() || refreshToken,
      generation: randomUUID(), refreshAt: Date.now() + lifetime - Math.min(60000, lifetime / 10)
    };
    // Persist the whole rotated pair before another request can use it or refresh again.
    await this.ctx.storage.put("grant", grant);
    return grant;
  }
}
