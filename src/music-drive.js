import { ApiError } from "./subsonic.js";

const types = new Map(Object.entries({
  flac: "audio/flac", mp3: "audio/mpeg", m4a: "audio/mp4", m4b: "audio/mp4",
  aac: "audio/aac", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav",
  aif: "audio/aiff", aiff: "audio/aiff", ape: "audio/ape", alac: "audio/mp4",
  wv: "audio/wavpack", wma: "audio/x-ms-wma"
}));
export const redirects = new Set([301, 302, 303, 307, 308]);
export const numericId = /^[1-9]\d*$/;
export const notFound = () => new ApiError(70, "Music item not found.");
export const upstream = message => new ApiError(0, message, 502);

export function entry(row) {
  const isDir = row.fc == null ? !row.fid || row.fid === "0" : String(row.fc) === "0";
  const id = String(isDir ? row.cid : row.fid);
  const name = row.n ?? row.fn ?? row.file_name;
  if (!numericId.test(id) || typeof name !== "string") return null;
  if (isDir) return { id: "d-" + id, parent: "d-" + row.pid, isDir, title: name };
  const dot = name.lastIndexOf(".");
  const suffix = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  const contentType = types.get(suffix);
  if (!contentType) return null;
  const size = Number(row.s);
  return {
    id: "s-" + id, parent: "d-" + row.cid, isDir, title: name.slice(0, dot),
    suffix, contentType, type: "music",
    ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {})
  };
}

export function mediaUrl(value, base) {
  if (typeof value !== "string" || !value) throw upstream("115 returned an empty media URL.");
  if (!URL.canParse(value, base)) throw upstream("115 returned an invalid media URL.");
  const url = new URL(value, base);
  if (!/^(https?:)$/.test(url.protocol) || url.username || url.password || url.port ||
      !/(^|\.)(115\.com|115cdn\.com|115cdn\.net|anxia\.com)$/.test(url.hostname)) {
    throw upstream("115 returned an unrecognized media host.");
  }
  url.protocol = "https:";
  return url;
}

export function parse115JSON(body) {
  // Preserve IDs returned as bare integers beyond the safe JavaScript range.
  return JSON.parse(body, (key, value, context) =>
    typeof value === "number" && !Number.isSafeInteger(value) && context?.source ? context.source : value);
}

export function responseMessage(data) {
  const messages = [data.error, data.msg, data.error_msg, data.message]
    .filter(value => typeof value === "string" && value.trim());
  return [...new Set(messages)].join(" ");
}

// Keep human-readable Chinese and common English status words. Never echo arbitrary
// ASCII tokens (account identifiers, tickets and URL parameters can look like words).
const diagnosticWords = new Set(("115 app vip svip ip api http https web pc browser client url " +
  "account access address authentication authorization bad blocked busy cannot check code denied " +
  "download error expired failed file forbidden format from get illegal in invalid is it limit link login " +
  "mismatch missing network no not of on only or parameter permission play please region request required restricted " +
  "retry server service session sign source temporarily the time timeout to too unavailable " +
  "application authorized daily exceeded insufficient oauth quota scope token traffic " +
  "unknown unsupported user valid verification wrong your").split(" "));

export function playbackReason(text, secrets) {
  for (const value of secrets) {
    if (value) text = text.replaceAll(value, "…");
  }
  const excerpt = text.replace(/<[^>]*>/g, " ")
    .replace(/(?:https?:)?\/\/[^\s<>"'，。；！？]+/gi, "…")
    .replace(/[^\p{Script=Han}\s，。！？：；、（）…]+/gu, token => {
      const word = token.replace(/[.,!?:;]+$/, "");
      return diagnosticWords.has(word.toLowerCase()) ? word : "…";
    })
    .replace(/…(?:\s*…)+/g, "…").replace(/\s+/g, " ").trim();
  return excerpt.length > 160 ? excerpt.slice(0, 159) + "…" : excerpt;
}

export class MusicDrive {
  constructor(env, fetcher, userAgent) {
    if (!numericId.test(env.DRIVE115_ROOT_CID ?? "")) throw new ApiError(0, "Configure the 115 music folder CID.", 503);
    this.root = String(env.DRIVE115_ROOT_CID);
    this.fetcher = fetcher;
    this.userAgent = userAgent;
  }

  checkedPage(data, cid, offset) {
    // An invalid CID may silently list the drive root. Verify the actual path on every page.
    const path = data.path;
    if (!Array.isArray(path) || String(path.at(-1)?.cid) !== cid ||
        !path.some(folder => String(folder.cid) === this.root)) throw notFound();
    if (!Array.isArray(data.data) || Number(data.offset) !== offset ||
        !Number.isSafeInteger(Number(data.count)) || Number(data.count) < 0) {
      throw upstream("Unexpected 115 directory page.");
    }
    return { path, rows: data.data, count: Number(data.count) };
  }

  directoryEntry(row) {
    return entry(row);
  }

  async directory(cid) {
    const child = [];
    let offset = 0;
    for (;;) {
      const { path, rows, count } = await this.page(cid, offset, 500);
      for (const row of rows) {
        const item = this.directoryEntry(row);
        if (item?.parent === "d-" + cid) child.push(item);
      }
      offset += rows.length;
      if (offset >= count) {
        return { id: "d-" + cid, name: path.at(-1).name, child,
          ...(cid === this.root ? {} : { parent: "d-" + path.at(-2).cid }) };
      }
      if (!rows.length) throw upstream("The 115 directory changed during pagination. Retry browsing.");
    }
  }

  async serveMedia(url, lookupHeaders, item, request) {
    const origin = url.origin;
    const cookies = !lookupHeaders ? [] : typeof lookupHeaders.getSetCookie === "function"
      ? lookupHeaders.getSetCookie() : lookupHeaders.getAll("Set-Cookie");
    // 115 may issue a short-lived download cookie in addition to the signed URL.
    const ticket = cookies.map(cookie => cookie.split(";")[0].trim())
      .find(cookie => /^[a-f0-9]{32}=[a-f0-9]{32}$/i.test(cookie));
    for (let hop = 0; hop <= 5; hop++) {
      const headers = new Headers({ "user-agent": this.userAgent, "accept-encoding": "identity" });
      if (lookupHeaders) headers.set("referer", "https://115.com/");
      if (ticket && url.origin === origin) headers.set("cookie", ticket);
      for (const key of ["range", "if-range"]) {
        if (request.headers.has(key)) headers.set(key, request.headers.get(key));
      }
      let response;
      try {
        response = await this.fetcher(url, {
          headers, redirect: "manual", method: request.method === "HEAD" ? "HEAD" : "GET", signal: request.signal
        });
      } catch {
        throw upstream("No HTTP response from the 115 media host.");
      }
      if (redirects.has(response.status)) {
        await response.body?.cancel();
        url = mediaUrl(response.headers.get("location"), url);
        continue;
      }
      if (![200, 206, 416].includes(response.status) ||
          (response.status !== 416 && /text\/html|application\/json/i.test(response.headers.get("content-type") ?? ""))) {
        await response.body?.cancel();
        throw upstream(`115 media request failed (HTTP ${response.status}).`);
      }
      const output = new Headers({ "cache-control": "private, no-store" });
      for (const key of ["accept-ranges", "content-range", "etag", "last-modified"]) {
        if (response.headers.has(key)) output.set(key, response.headers.get(key));
      }
      if (response.status === 416) {
        await response.body?.cancel();
        return new Response(null, { status: 416, headers: output });
      }
      const length = response.headers.get("content-length");
      const total = response.status === 200 ? length :
        /^bytes \d+-\d+\/(\d+)$/i.exec(output.get("content-range"))?.[1];
      if (total != null && item.size != null && Number(total) !== item.size) {
        await response.body?.cancel();
        throw upstream("115 returned media with a different size from the original file.");
      }
      if (length !== null) output.set("content-length", length);
      output.set("content-type", item.contentType);
      return new Response(response.body, { status: response.status, headers: output });
    }
    throw upstream("Too many media redirects.");
  }
}
