import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
export { Open115Tokens } from "./open115-tokens.js";
import { Open115 } from "./open115.js";
import { Drive115 } from "./drive115.js";
import { ApiError, authenticate, reply } from "./subsonic.js";

function itemId(params, prefix) {
  const id = params.get("id");
  if (!id) throw new ApiError(10, "Supply an item ID.");
  if (!id.startsWith(prefix) || !/^[1-9]\d*$/.test(id.slice(2))) throw new ApiError(70, "Music item not found.");
  return id.slice(2);
}

function comparePlayback(drive, pickcode, params) {
  const salt = params.get("s");
  const cookieProof = params.get("cookieProof");
  const musicProof = params.get("musicProof");
  if (!/^[a-f0-9]{32}$/.test(salt) || ![cookieProof, musicProof].every(value => /^[a-f0-9]{64}$/.test(value))) {
    throw new ApiError(10, "Invalid playback comparison.");
  }
  const expected = drive.playbackProofs(salt, pickcode);
  const matches = (a, b) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  const cookie = matches(cookieProof, expected.cookieProof);
  return cookie ? { cookie, musicRequest: matches(musicProof, expected.musicProof) } : { cookie };
}

function indexes(root) {
  const groups = new Map();
  const child = [];
  for (const item of root.child) {
    if (!item.isDir) {
      child.push(item);
      continue;
    }
    const letter = Array.from(item.title)[0]?.toUpperCase() || "#";
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push({ id: item.id, name: item.title });
  }
  const index = Array.from(groups, ([name, artist]) => ({ name, artist }));
  return { lastModified: Date.now(), ignoredArticles: "", index, child };
}

export async function handle(request, env, fetcher = globalThis.fetch.bind(globalThis)) {
  const url = new URL(request.url);
  const match = /^\/rest\/([A-Za-z0-9]+)(?:\.view)?$/.exec(url.pathname);
  if (!match) return new Response("Not found", { status: 404 });
  const endpoint = match[1];
  const params = url.searchParams;
  if (request.method !== "GET" && request.method !== "POST" &&
      !(endpoint === "stream" && request.method === "HEAD")) {
    return new Response(null, { status: 405, headers: { allow: endpoint === "stream" ? "GET, HEAD, POST" : "GET, POST" } });
  }
  try {
    if (request.method === "POST" && request.headers.get("content-type")?.split(";")[0] === "application/x-www-form-urlencoded") {
      for (const [key, value] of new URLSearchParams(await request.text())) params.set(key, value);
    }
    const format = params.get("f");
    if (endpoint === "getOpenSubsonicExtensions") {
      return reply(format, { openSubsonicExtensions: [{ name: "formPost", versions: [1] }] });
    }
    authenticate(params, env);
    if (endpoint === "ping") return reply(format);
    if (endpoint === "getMusicFolders") {
      return reply(format, { musicFolders: { musicFolder: [{ id: 1, name: "Music" }] } });
    }
    const drive = env.DRIVE115_REFRESH_TOKEN ? new Open115(env, fetcher) : new Drive115(env, fetcher);
    switch (endpoint) {
      case "getIndexes": {
        if (params.has("musicFolderId") && params.get("musicFolderId") !== "1") throw new ApiError(70, "Music folder not found.");
        return reply(format, { indexes: indexes(await drive.directory(drive.root)) });
      }
      case "getMusicDirectory":
        return reply(format, { directory: await drive.directory(itemId(params, "d-")) });
      case "getSong": {
        const { item, pickcode } = await drive.song(itemId(params, "s-"));
        if (request.method === "POST" && params.get("c") === "cumulody-probe" && params.has("cookieProof")) {
          if (drive instanceof Open115) throw new ApiError(10, "Cookie comparison is only available in Cookie mode. Run the standard Open115 probe.");
          return reply(format, { song: item, cumulodyComparison: comparePlayback(drive, pickcode, params) });
        }
        return reply(format, { song: item });
      }
      case "stream": {
        const probe = params.get("c") === "cumulody-probe";
        const song = await drive.song(itemId(params, "s-"));
        if (probe && request.method === "POST" && params.get("comparePickcode") === "1") {
          if (!(drive instanceof Open115)) throw new ApiError(10, "The directory pickcode comparison requires Open115.");
          return await drive.probeDirectoryStream(song, request);
        }
        return await drive.stream(song, request, probe);
      }
      default:
        throw new ApiError(0, "Endpoint not implemented.");
    }
  } catch (error) {
    const failure = error instanceof ApiError ? error : new ApiError(0, "Could not read the 115 response.", 502);
    return reply(params.get("f"), { error: { code: failure.code, message: failure.message } }, failure.httpStatus);
  }
}

export default { fetch: (request, env) => handle(request, env) };
