import { ApiError } from "./subsonic.js";
import { MusicDrive, entry, mediaUrl, notFound, numericId, parse115JSON, playbackReason, responseMessage, upstream } from "./music-drive.js";
import { openSuccess } from "./open115-tokens.js";

const expiredAccess = new Set([99, 401, 40140123, 40140124, 40140125, 40140126]);

function numericCode(value) {
  if ((typeof value === "number" || typeof value === "string") && /^-?\d{1,9}$/.test(value)) return Number(value);
}

export class Open115 extends MusicDrive {
  constructor(env, fetcher) {
    super(env, fetcher, "Cumulody/0.1");
    if (!env.OPEN115_TOKENS) throw new ApiError(0, "Configure the Open115 token storage binding.", 503);
    this.tokens = env.OPEN115_TOKENS.get(env.OPEN115_TOKENS.idFromName("personal-drive"));
  }

  async token(rejected = "") {
    const response = await this.tokens.fetch("https://tokens.internal/token", { method: "POST", body: rejected });
    const result = await response.json();
    if (!response.ok) throw new ApiError(0, result.error, response.status);
    return result;
  }

  async api(path, params, method = "GET", explainRejection = false) {
    const url = new URL("/open/" + path, "https://proapi.115.com");
    let body;
    if (method === "GET") {
      url.search = new URLSearchParams(params);
    } else {
      body = new FormData();
      for (const [name, value] of Object.entries(params)) body.append(name, value);
    }
    this.grant ??= await this.token();
    let retriedHandshake = false;
    let refreshedToken = false;
    for (;;) {
      const { accessToken, generation } = this.grant;
      let response;
      try {
        response = await this.fetcher(url, {
          method, body, redirect: "manual", cache: "no-store",
          headers: { authorization: "Bearer " + accessToken, "user-agent": this.userAgent }
        });
      } catch {
        throw upstream("No HTTP response from Open115 " + url.pathname + ".");
      }
      if (response.status === 525) {
        await response.body?.cancel();
        if (method === "GET" && !retriedHandshake) {
          retriedHandshake = true;
          await new Promise(resolve => setTimeout(resolve, 500));
          continue;
        }
        const ray = response.headers.get("cf-ray") ?? "";
        const trace = /^[a-f\d]{16}(?:-[a-z]{3})?$/i.test(ray) ? ", cf-ray " + ray : "";
        const attempts = retriedHandshake ? " after one retry" : "";
        throw upstream("Open115 " + url.pathname + " TLS handshake failed (HTTP 525)" + attempts +
          " at " + new Date().toISOString() + trace + ".");
      }
      let reply;
      try { reply = parse115JSON(await response.text()); } catch { /* Report HTTP or malformed JSON below. */ }
      if (response.ok && openSuccess(reply)) return reply;
      const code = numericCode(reply?.code);
      const errno = numericCode(reply?.errno);
      const failure = code || errno;
      if (response.status === 429 || failure === 40140117) throw new ApiError(0, "Open115 rate-limited " + url.pathname + ". Retry later.", 503);
      if (!refreshedToken && (response.status === 401 || expiredAccess.has(failure))) {
        refreshedToken = true;
        this.grant = await this.token(generation);
        continue;
      }
      if (response.status === 404 || failure === 430004) throw notFound();
      const fields = ["HTTP " + response.status];
      if (code !== undefined) fields.push("code " + code);
      if (errno !== undefined && (explainRejection || !code)) fields.push("errno " + errno);
      let message = "Open115 " + url.pathname + " failed (" + fields.join(", ") + ").";
      if (explainRejection) {
        const reason = playbackReason(responseMessage(reply ?? {}), [accessToken, params.pick_code]);
        message += /[\p{L}]/u.test(reason) ? " 115 message: " + reason : " 115 supplied no readable reason.";
      }
      throw upstream(message);
    }
  }

  async page(cid, offset, limit) {
    const data = await this.api("ufile/files", { cid, offset, limit, cur: 1, show_dir: 1, stdir: 1, o: "file_name", asc: 1 });
    return this.checkedPage(data, cid, offset);
  }

  directoryEntry(row) {
    if (!["0", "1"].includes(String(row?.fc)) || (row.aid != null && String(row.aid) !== "1")) return null;
    // Open115 uses fid for both files and folders, pid for their parent.
    return entry({ ...row, cid: String(row.fc) === "0" ? row.fid : row.pid, s: row.fs });
  }

  async song(fid) {
    const { data } = await this.api("folder/get_info", { file_id: fid });
    const file = Array.isArray(data) ? data[0] : data;
    if (!file || String(file.file_id) !== fid || String(file.file_category) !== "1" ||
        typeof file.pick_code !== "string" || !file.pick_code || !Array.isArray(file.paths)) throw notFound();
    const parents = file.paths.map(folder => String(folder.file_id)).filter(id => id !== fid);
    const parent = String(file.parent_id ?? parents.at(-1));
    if (!parents.includes(this.root) || !numericId.test(parent) || parent !== parents.at(-1)) throw notFound();
    const item = entry({ fc: "1", fid, cid: parent, n: file.file_name, s: file.size_byte });
    if (!item) throw notFound();
    return { item, pickcode: file.pick_code };
  }

  async listedPickcode({ id, parent }) {
    let offset = 0;
    for (;;) {
      const { rows, count } = await this.page(parent.slice(2), offset, 500);
      const row = rows.find(row => {
        const item = this.directoryEntry(row);
        return item?.id === id && item.parent === parent;
      });
      if (typeof row?.pc === "string" && row.pc.trim()) return row.pc;
      offset += rows.length;
      if (row || !rows.length || offset >= count) break;
    }
    throw upstream("Directory pickcode: UNAVAILABLE. The parent listing did not supply a pickcode for this track.");
  }

  async probeDirectoryStream(song, request) {
    const pickcode = await this.listedPickcode(song.item);
    const comparison = pickcode === song.pickcode ? "MATCH" : "DIFFERENT";
    try {
      const response = await this.stream({ item: song.item, pickcode }, request, true);
      response.headers.set("X-Cumulody-Pickcode-Comparison", comparison);
      return response;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(error.code, "Directory pickcode: " + comparison + ". " + error.message, error.httpStatus);
    }
  }

  async stream(song, request, explainRejection = false) {
    const { data } = await this.api("ufile/downurl", { pick_code: song.pickcode }, "POST", explainRejection);
    const link = data?.[song.item.id.slice(2)];
    if (!link || (link.pick_code && link.pick_code !== song.pickcode)) throw notFound();
    const url = mediaUrl(link.url?.url);
    return this.serveMedia(url, null, song.item, request);
  }
}
