import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { handle, Open115Tokens } from "../src/worker.js";

function objectContext(records) {
  let queue = Promise.resolve();
  return { storage: { get: key => records.get(key), put: (key, value) => records.set(key, value) },
    blockConcurrencyWhile(work) { const next = queue.then(work); queue = next.catch(() => {}); return next; } };
}
function tokenCall(broker, rejected = "") {
  return broker.fetch(new Request("https://internal/token", { method: "POST", body: rejected }));
}

test("token rotation is serialized, persisted across restarts and replaced by a new dashboard seed", async t => {
  const records = new Map();
  const calls = [];
  const env = { DRIVE115_REFRESH_TOKEN: "initial" };
  t.mock.method(globalThis, "fetch", async (address, init) => {
    assert.equal(address, "https://passportapi.115.com/open/refreshToken");
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "POST");
    assert.ok(init.body instanceof URLSearchParams);
    calls.push(init.body.get("refresh_token"));
    const id = calls.length;
    return Response.json({ state: 1, data: { access_token: "a" + id, refresh_token: "r" + id, expires_in: "7200" } });
  });
  let broker = new Open115Tokens(objectContext(records), env);
  const get = async rejected => (await tokenCall(broker, rejected)).json();
  const [a, b] = await Promise.all([get(), get()]);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), ["accessToken", "generation"]);
  broker = new Open115Tokens(objectContext(records), env);
  assert.deepEqual(await get(), a);
  const [c, d] = await Promise.all([get(a.generation), get(a.generation)]);
  assert.deepEqual(c, d);
  assert.equal(c.accessToken, "a2");
  records.get("grant").refreshAt = Date.now() - 1;
  assert.equal((await get()).accessToken, "a3");
  env.DRIVE115_REFRESH_TOKEN = "replacement";
  assert.equal((await get()).accessToken, "a4");
  assert.deepEqual(calls, ["initial", "r1", "r2", "replacement"]);
});

test("refresh throttling and revocation preserve the saved grant and do not disclose upstream bodies", async t => {
  const env = { DRIVE115_REFRESH_TOKEN: "private-refresh" };
  const storage = new Map();
  let code = 40140117;
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => {
    calls++;
    return Response.json({ state: false, code, message: env.DRIVE115_REFRESH_TOKEN, data: { access_token: "private-access" } });
  });
  const broker = new Open115Tokens(objectContext(storage), env);
  const first = await tokenCall(broker);
  assert.equal(first.status, 503);
  assert.match((await first.json()).error, /rate-limited/);
  await tokenCall(broker);
  assert.equal(calls, 1);
  code = 40140116;
  env.DRIVE115_REFRESH_TOKEN = "changed";
  const result = await (await tokenCall(broker)).json();
  assert.match(result.error, /newly authorized/);
  assert.doesNotMatch(result.error, /private-|changed/);
  assert.equal(storage.size, 0);
});

const fid = "3470111331028305643";
const song = "s-" + fid;
const root = { cid: "42", name: "Music" };
const album = { cid: "83", name: "Album" };
const row = { fid, pid: "83", aid: "1", fn: "Music.flac", fc: "1", fs: 10, pc: "pick" };
const file = { file_id: fid, file_name: row.fn, file_category: 1, size_byte: 10, pick_code: row.pc,
  paths: [{ file_id: "42" }, { file_id: "83" }] };
function player(endpoint, params = {}, init = {}) {
  const query = new URLSearchParams({ u: "u", s: "salt", t: createHash("md5").update("pwdsalt").digest("hex"), f: "json", ...params });
  return new Request("https://player.example/rest/" + endpoint + "?" + query, init);
}
function openFixture({ detail = file, invalidFirst = false, signed = "https://cdn.115.com/track" } = {}) {
  const tokens = [], calls = [];
  const env = { DRIVE115_REFRESH_TOKEN: "initial", DRIVE115_COOKIE: "old", DRIVE115_ROOT_CID: "42",
    SUBSONIC_USER: "u", SUBSONIC_PASSWORD: "pwd", OPEN115_TOKENS: {
      idFromName: name => name, get: () => ({ fetch: (_, init) => {
        tokens.push(init.body);
        return Response.json({ accessToken: init.body ? "renewed" : "first", generation: init.body ? "g2" : "g1" });
      } })
    } };
  const fetcher = async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({ url, init, headers });
    assert.equal(headers.get("cookie"), null);
    if (url.hostname === "proapi.115.com") {
      assert.ok(headers.get("authorization")?.startsWith("Bearer "));
      if (invalidFirst && headers.get("authorization") === "Bearer first") return Response.json({ state: false, code: 40140125 });
      if (url.pathname === "/open/ufile/files") {
        const cid = url.searchParams.get("cid"), offset = Number(url.searchParams.get("offset"));
        const path = cid === "83" ? [root, album] : [root];
        const rows = cid === "83" ? [row] : offset === 0 ? [{ fc: "0", fid: "83", pid: "42", fn: "Album" }] : [{ ...row, pid: "42" }];
        return Response.json({ state: true, path, count: cid === "83" ? 1 : 2, offset, data: rows });
      }
      if (url.pathname === "/open/folder/get_info") {
        assert.equal(url.searchParams.get("file_id"), fid);
        return Response.json({ state: true, data: detail });
      }
      assert.equal(url.pathname, "/open/ufile/downurl");
      assert.equal(init.method, "POST");
      const outgoing = new Request(url, init);
      assert.match(outgoing.headers.get("content-type"), /^multipart\/form-data;\s*boundary=.+/i);
      assert.deepEqual([...await outgoing.formData()], [["pick_code", "pick"]]);
      return Response.json({ state: true, data: { [fid]: { url: { url: signed } } } });
    }
    assert.equal(url.hostname, "cdn.115.com");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("user-agent"), calls.find(c => c.url.pathname === "/open/ufile/downurl").headers.get("user-agent"));
    assert.equal(headers.get("range"), "bytes=5-5");
    return new Response("x", { status: 206, headers: { "content-range": "bytes 5-5/10", "content-length": "1" } });
  };
  return { env, fetcher, calls, tokens };
}

test("Open115 lists folders and files, retains song IDs, and streams the requested Range without CDN credentials", async () => {
  const f = openFixture({ detail: [file], invalidFirst: true });
  const run = request => handle(request, f.env, f.fetcher);
  const index = (await (await run(player("getIndexes"))).json())["subsonic-response"].indexes;
  assert.equal(index.index[0].artist[0].id, "d-83");
  assert.equal(index.child[0].id, song);
  assert.deepEqual(f.tokens, ["", "g1"]);
  const dir = (await (await run(player("getMusicDirectory", { id: "d-83" }))).json())["subsonic-response"].directory;
  assert.equal(dir.child[0].size, 10);
  const item = (await (await run(player("getSong", { id: song }))).json())["subsonic-response"].song;
  assert.deepEqual(item, dir.child[0]);
  const audio = await run(player("stream", { id: song }, { headers: { range: "bytes=5-5" } }));
  assert.equal(audio.status, 206);
  assert.equal(audio.headers.get("content-range"), "bytes 5-5/10");
  assert.equal(await audio.text(), "x");
});

test("out-of-root songs, stale IDs and unrelated download hosts fail before any media fetch", async () => {
  for (const options of [{ detail: { ...file, paths: [{ file_id: "9" }] } }, { detail: { ...file, file_id: "1" } },
    { signed: "https://other.example/track" }]) {
    const f = openFixture(options);
    const result = await handle(player("stream", { id: song }), f.env, f.fetcher);
    assert.equal((await result.json())["subsonic-response"].status, "failed");
    assert.ok(f.calls.every(call => call.url.hostname === "proapi.115.com"));
    if (options.detail) assert.equal(f.calls.length, 1);
  }
});

function directoryProbe() {
  return player("stream", { id: song, c: "cumulody-probe", comparePickcode: "1" },
    { method: "POST", headers: { range: "bytes=5-5" } });
}

test("pickcode probe uses the matching directory row for each range and reports only the comparison", async () => {
  for (const [detailCode, expected] of [["pick", "MATCH"], ["detail-private", "DIFFERENT"]]) {
    const f = openFixture({ detail: { ...file, pick_code: detailCode } });
    const offsets = [];
    const response = await handle(directoryProbe(), f.env, (url, init) => {
      if (url.pathname !== "/open/ufile/files") return f.fetcher(url, init);
      assert.equal(url.searchParams.get("cid"), "83");
      const offset = Number(url.searchParams.get("offset"));
      offsets.push(offset);
      const otherRows = [{ ...row, fid: "7", pc: "wrong-file" }, { ...row, pid: "42", pc: "wrong-parent" }];
      return Response.json({ state: true, offset, count: 3, data: offset ? [row] : otherRows, path: [root, album] });
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("x-cumulody-pickcode-comparison"), expected);
    assert.equal(await response.text(), "x");
    assert.deepEqual(offsets, [0, 2]);
    assert.equal(f.calls.filter(c => c.url.pathname === "/open/ufile/downurl").length, 1);
  }
});

test("pickcode probe reports a failed directory-code request once and preserves the upstream business error", async () => {
  for (const [detailCode, expected] of [["pick", "MATCH"], ["detail-private", "DIFFERENT"]]) {
    const f = openFixture({ detail: { ...file, pick_code: detailCode } });
    let lookups = 0;
    const response = await handle(directoryProbe(), f.env, (url, init) => {
      if (url.pathname !== "/open/ufile/downurl") return f.fetcher(url, init);
      lookups++;
      assert.equal(init.body.get("pick_code"), row.pc);
      return Response.json({ state: false, code: 590031, message: "服务异常" });
    });
    assert.equal(response.status, 502);
    const { message } = (await response.json())["subsonic-response"].error;
    assert.equal(message, "Directory pickcode: " + expected + ". Open115 /open/ufile/downurl failed (HTTP 200, code 590031). 115 message: 服务异常");
    assert.equal(lookups, 1);
  }
});

test("pickcode probe stops before download for an unrelated directory, missing track or missing directory value", async () => {
  for (const [path, data] of [[[album], [row]], [[root, album], [{ ...row, aid: "7" }]], [[root, album], [{ ...row, pc: "" }]]]) {
    const f = openFixture();
    const response = await handle(directoryProbe(), f.env, (url, init) => {
      if (url.pathname === "/open/ufile/files") return Response.json({ state: true, path, offset: 0, count: 1, data });
      return f.fetcher(url, init);
    });
    const result = (await response.json())["subsonic-response"];
    assert.equal(result.status, "failed");
    if (path.includes(root)) assert.match(result.error.message, /Directory pickcode: UNAVAILABLE/);
    else assert.equal(result.error.code, 70);
    assert.deepEqual(f.calls.map(c => c.url.pathname), ["/open/folder/get_info"]);
  }
});

test("a transient directory 525 retries the same page and leaves the auth retry available", async () => {
  const f = openFixture({ invalidFirst: true });
  const requests = [];
  const result = await handle(player("getIndexes"), f.env, (url, init) => {
    requests.push([url.href, init.headers.authorization]);
    if (requests.length === 1) return new Response(null, { status: 525 });
    return f.fetcher(url, init);
  });
  assert.equal((await result.json())["subsonic-response"].indexes.child[0].id, song);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(f.tokens, ["", "g1"]);
});

test("persistent GET and failed download POST handshakes report a bounded failure without refreshing tokens", async () => {
  for (const endpoint of ["getIndexes", "stream"]) {
    const f = openFixture();
    const failures = [];
    const result = await handle(player(endpoint, { id: song }), f.env, (url, init) => {
      if (url.pathname === "/open/folder/get_info") return f.fetcher(url, init);
      failures.push(init.method);
      const ray = endpoint === "stream" ? "untrusted-header" : "deadbeef12345678-NRT";
      return new Response("private upstream page", { status: 525, headers: { "cf-ray": ray } });
    });
    assert.equal(result.status, 502);
    const { message } = (await result.json())["subsonic-response"].error;
    assert.match(message, /TLS handshake failed \(HTTP 525\)/);
    if (endpoint === "getIndexes") {
      assert.deepEqual(failures, ["GET", "GET"]);
      assert.match(message, /after one retry at .*Z, cf-ray deadbeef12345678-NRT/);
    } else {
      assert.deepEqual(failures, ["POST"]);
      assert.doesNotMatch(message, /retry|untrusted-header/);
    }
    assert.deepEqual(f.tokens, [""]);
    assert.ok(!message.includes("private upstream page"));
  }
});

test("an authenticated probe can read a redacted Open115 download rejection without retrying it", async () => {
  const f = openFixture();
  let downloads = 0;
  let errno = "111";
  let message = "示例原因：access denied https://cdn.115.com/file?ticket=private first pick 192.0.2.1";
  const fetcher = (url, init) => {
    if (url.pathname !== "/open/ufile/downurl") return f.fetcher(url, init);
    downloads++;
    return Response.json({ state: false, code: 590031, errno, message, data: { url: "must-stay-private" } });
  };
  async function error(params) {
    const response = await handle(player("stream", { id: song, ...params }), f.env, fetcher);
    return (await response.json())["subsonic-response"].error;
  }
  assert.equal((await error({ c: "cumulody-probe", t: "invalid" })).code, 40);
  assert.equal(downloads, 0);
  const generic = "Open115 /open/ufile/downurl failed (HTTP 200, code 590031).";
  assert.equal((await error({})).message, generic);
  const result = await error({ c: "cumulody-probe" });
  assert.ok(result.message.includes("(HTTP 200, code 590031, errno 111). 115 message: 示例原因：access denied"));
  assert.doesNotMatch(result.message, /first|pick|private|cdn\.115|192\.0\.2\.1/);
  message = "";
  errno = "untrusted text";
  assert.equal((await error({ c: "cumulody-probe" })).message, generic + " 115 supplied no readable reason.");
  assert.equal(downloads, 3);
  assert.deepEqual(f.tokens, ["", "", ""]);
});
