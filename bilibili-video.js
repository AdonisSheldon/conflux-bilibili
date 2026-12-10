// Conflux Engine 1 · https://docs.conflux.one/architecture.html
// 同一个包注册三个首页组件。它们和全站搜索共享 BV 号、详情页和播放逻辑。
const BILI_API = "https://api.bilibili.com";
const SEARCH_PAGE = "https://search.bilibili.com/video";
const PAGE_SIZE = 20;
const BV = /^BV[0-9A-Za-z]{10}$/;

function fail(code, message, retryable = false) {
  throw ExtensionError({ code, message, retryable });
}

async function request(ctx, url, query, { session = "", ttl = 0 } = {}) {
  const headers = { "User-Agent": "ConfluxBiliVideo/1.1" };
  if (session) {
    if (!url.startsWith(BILI_API + "/")) fail("internal", "账号信息只能发送到 B 站 API。");
    headers.Cookie = "SESSDATA=" + session;
  }
  const response = await ctx.http.get(url, {
    query, headers, followRedirects: !session, cacheTtlSeconds: session ? 0 : ttl,
  });
  if (!response || typeof response.status !== "number") fail("unavailable", "未收到 B 站的 HTTP 响应。", true);
  const status = response.status;
  if (status === 412 || status === 429) fail("rate_limited", "B 站暂时限制了这个请求（HTTP " + status + "）。请稍后再试。", true);
  if (status < 200 || status >= 300) fail("unavailable", "B 站请求失败（HTTP " + status + "）。", status >= 500);
  return response.data;
}

async function api(ctx, path, query, options) {
  const raw = await request(ctx, BILI_API + path, query, options);
  let body = raw;
  if (typeof raw === "string") {
    try { body = JSON.parse(raw); } catch (_) { fail("unavailable", "B 站没有返回预期的 JSON。", true); }
  }
  if (!body || typeof body.code !== "number") fail("unavailable", "B 站响应缺少状态码。", true);
  if (body.code === 0) return body.data;
  if (path === "/x/web-interface/view" && [-404, 62002].includes(body.code)) return null;
  if ([-352, -412, -509, 412, 429].includes(body.code)) fail("rate_limited", "B 站暂时限制了这个请求（" + body.code + "）。请稍后再试。", true);
  if (body.code === -101 && (path.startsWith("/x/v3/fav/") || path === "/x/web-interface/nav" || path === "/x/player/playurl")) {
    fail("invalid_params", "请在当前入口填写或更新本人的 SESSDATA。");
  }
  fail("unavailable", "B 站返回 " + body.code + "：" + String(body.message || "此内容暂不可用"), [-500, -502, -503, -504].includes(body.code));
}

function array(value, label) {
  if (!Array.isArray(value)) fail("unavailable", label + "的数据格式有变。", true);
  return value;
}

function httpsURL(value) {
  const url = String(value || "").replace(/^\/\//, "https://").replace(/^http:\/\//i, "https://");
  return /^https:\/\//i.test(url) ? url : "";
}

function cleanTitle(value) {
  const entities = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
  return String(value || "").replace(/<\/?em(?:\s[^>]*)?>/gi, "").replace(
    /&(amp|quot|apos|lt|gt|nbsp|#39);/g, (_, name) => name === "#39" ? "'" : entities[name]
  ).trim();
}

function durationText(value) {
  if (typeof value === "string" && /^\d+(?::\d{1,2}){1,2}$/.test(value)) {
    return value.split(":").map((part, i) => i ? part.padStart(2, "0") : part).join(":");
  }
  const seconds = Math.floor(Number(value));
  if (!(seconds > 0)) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(seconds % 60).padStart(2, "0");
}

function videoItem(row) {
  const id = row.bvid || row.bv_id;
  if (!BV.test(id) || !row.title) return null;
  const author = (row.owner || row.upper || {}).name || row.author || "";
  return {
    ref: { source: "custom", id, mediaType: "movie" },
    title: cleanTitle(row.title),
    subtitle: [author, durationText(row.duration)].filter(Boolean).join(" · "),
    images: { cover: httpsURL(row.pic || row.cover) },
  };
}

function videoItems(rows) {
  const seen = new Set();
  return rows.map(videoItem).filter(item => {
    if (!item || seen.has(item.ref.id)) return false;
    seen.add(item.ref.id);
    return true;
  });
}

function pageOf(input) {
  return Math.max(1, Math.floor(Number(input.page && input.page.page)) || 1);
}

function pageResult(items, page, more) {
  return more ? { items, next: { type: "page", page: page + 1 } } : { items };
}

function slicePage(items, input) {
  const page = pageOf(input);
  const start = (page - 1) * PAGE_SIZE;
  return pageResult(items.slice(start, start + PAGE_SIZE), page, start + PAGE_SIZE < items.length);
}

// B 站全站排行榜和 UP 主“播放全部”列表。排行榜本身是有限列表，投稿用上一页末条的 avid 翻页。
async function popular(ctx, input) {
  const data = await api(ctx, "/x/web-interface/ranking/v2", { rid: 0, type: "all" }, { ttl: 300 });
  return slicePage(videoItems(array(data && data.list, "排行榜")), input);
}

function userID(value) {
  const text = String(value || "").trim();
  if (/^[1-9]\d*$/.test(text)) return text;
  const match = text.match(/^https?:\/\/(?:space\.bilibili\.com\/|m\.bilibili\.com\/space\/)([1-9]\d*)(?:[/?#]|$)/i);
  if (!match) fail("invalid_params", "请填写 UP 主的数字 UID 或 B 站空间链接。");
  return match[1];
}

async function creator(ctx, input) {
  const uid = userID((input.params || {}).uid);
  const cursor = String((input.page || {}).cursor || "");
  const data = await api(ctx, "/x/v2/medialist/resource/list", {
    type: 1, biz_id: uid, oid: cursor, otype: 2, ps: PAGE_SIZE,
    direction: "false", desc: "true", sort_field: 1,
  }, { ttl: 180 });
  const rows = array(data && (data.media_list || (data.has_more === false || data.total_count === 0 ? [] : null)), "UP 主投稿");
  const videos = rows.filter(row => String(row.id) !== cursor && Number(row.type) === 2);
  const items = videoItems(videos);
  const last = rows.length ? String(rows[rows.length - 1].id || "") : "";
  return data.has_more && last && last !== cursor
    ? { items, next: { type: "cursor", cursor: last } } : { items };
}

function folderID(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(?:ml)?([1-9]\d*)$/i) ||
    (/^https?:\/\/(?:(?:www|space|m)\.)?bilibili\.com\//i.test(text) &&
      text.match(/(?:[?&](?:fid|media_id)=|\/ml)([1-9]\d*)(?=[/?&#]|$)/i));
  if (!match) fail("invalid_params", "请填写收藏夹数字 ID、ml 编号或含 fid 的 B 站收藏夹链接。");
  return match[1];
}

function readSession(params) {
  const token = String(params.session || "").trim().replace(/^SESSDATA=/i, "");
  if (token && (!/^[\x21-\x7e]+$/.test(token) || token.includes(";"))) {
    fail("invalid_params", "账号配置只填写 SESSDATA 的值。");
  }
  return token;
}

async function folderVideos(ctx, input, fid) {
  const session = readSession(input.params || {});
  const page = pageOf(input);
  const data = await api(ctx, "/x/v3/fav/resource/list", {
    media_id: fid, pn: page, ps: PAGE_SIZE, order: "mtime",
  }, { session });
  const rows = array(data && (data.medias || (!data.has_more && data.info ? [] : null)), "收藏夹");
  const videos = rows.filter(row => Number(row.type) === 2 && !(Number(row.attr) & 1));
  return pageResult(videoItems(videos), page, Boolean(data.has_more && rows.length));
}

async function favorites(ctx, input) {
  const params = input.params || {};
  if (String(params.folder || "").trim()) return folderVideos(ctx, input, folderID(params.folder));
  const session = readSession(params);
  let uid;
  if (String(params.uid || "").trim()) {
    uid = userID(params.uid);
  } else {
    if (!session) fail("invalid_params", "请填写空间 UID 或指定收藏夹。已配置本人登录状态时可留空。");
    const account = await api(ctx, "/x/web-interface/nav", {}, { session });
    if (!account || !account.isLogin || !account.mid) fail("invalid_params", "收藏夹账号的登录状态已失效。");
    uid = String(account.mid);
  }
  const data = await api(ctx, "/x/v3/fav/folder/created/list-all", { up_mid: uid }, { session });
  const rows = array(data && (data.list || (data.count === 0 ? [] : null)), "收藏夹目录");
  const items = rows.map(row => ({
    ref: { source: "custom", id: "bili:folder:" + row.id },
    intent: "list",
    title: row.title, subtitle: row.media_count + " 个收藏",
    images: { cover: httpsURL(row.cover) },
  }));
  return slicePage(items, input);
}

// search.bilibili.com/video 在 HTML 中发布了当前页的搜索结果。只读字面数据，不执行页面脚本。
function searchData(html) {
  if (typeof html !== "string") fail("unavailable", "视频搜索页格式有变。", true);
  const envelope = html.match(/<script\b[^>]*>\s*window\.__pinia\s*=\s*\(function\s*\(([\w$,\s]*)\)\s*\{\s*return\s+([\s\S]*?)\s*;?\s*\}\s*\(([\s\S]*?)\)\)\s*;?\s*<\/script>/);
  if (!envelope) fail("unavailable", "B 站此次没有提供可读取的视频搜索结果。", true);
  try {
    const names = envelope[1].split(",").map(name => name.trim());
    const args = envelope[3].replace(/"(?:\\.|[^"\\])*"|\bvoid\s+0\b/g, part => part[0] === '"' ? part : "null");
    const values = JSON.parse("[" + args + "]");
    if (names.length !== values.length) throw new Error("search bindings");
    const bindings = Object.create(null);
    names.forEach((name, i) => { bindings[name] = values[i]; });
    const tokens = /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[A-Za-z_$][\w$]*/g;
    const json = envelope[2].replace(tokens, (token, at, source) => {
      if (!/^[A-Za-z_$]/.test(token)) return token;
      if (source[at + token.length] === ":") return JSON.stringify(token);
      if (Object.prototype.hasOwnProperty.call(bindings, token)) return JSON.stringify(bindings[token]);
      return token; // JSON.parse 只接受合法的 JSON 值。
    });
    return JSON.parse(json).searchTypeResponse.searchTypeResponse;
  } catch (_) {
    fail("unavailable", "B 站视频搜索页的数据格式有变。", true);
  }
}

async function view(ctx, bvid) {
  return api(ctx, "/x/web-interface/view", { bvid }, { ttl: 120 });
}

async function search(ctx, input) {
  const query = String(input.query || "").trim();
  if (!query) return { items: [] };
  const page = pageOf(input);
  const direct = query.match(/^(?:https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/)?(BV[0-9A-Za-z]{10})(?:[/?#].*)?$/i);
  if (direct) {
    if (page !== 1) return { items: [] };
    const data = await view(ctx, "BV" + direct[1].slice(2));
    return { items: data ? videoItems([data]) : [] };
  }
  const html = await request(ctx, SEARCH_PAGE, { keyword: query, page }, { ttl: 180 });
  const data = searchData(html);
  if (data && Number(data.numResults) === 0) return { items: [] };
  const rows = array(data && data.result, "视频搜索");
  if (rows.length && Number(data.page) !== page) fail("unavailable", "B 站返回的搜索页码与请求不一致。", true);
  return pageResult(videoItems(rows.filter(row => row.type === "video")), page, page < Number(data.numPages));
}

async function detail(ctx, input) {
  const bvid = (input.ref || {}).id;
  if (!BV.test(bvid)) return null;
  const data = await view(ctx, bvid);
  if (!data) return null;
  const result = videoItem(data);
  if (!result) return null;
  const watchURL = "https://www.bilibili.com/video/" + bvid + "/";
  result.overview = ["B 站原视频 " + watchURL, String(data.desc || "").trim()].filter(Boolean).join("\n\n");
  result.runtimeSeconds = Number(data.duration) || 0;
  if (Array.isArray(data.pages) && data.pages.length > 1) {
    result.episodes = data.pages.map(part => ({
      season: 1, episode: part.page, title: "P" + part.page + " · " + part.part,
      overview: watchURL + "?p=" + part.page,
    }));
  }
  return result;
}

async function playback(ctx, input) {
  const bvid = (input.ref || {}).id;
  if (!BV.test(bvid)) return [];
  // Conflux 把来源实例的参数传给播放扩展。https://docs.conflux.one/author/playback.html
  const session = readSession(input.params || {});
  const data = await view(ctx, bvid);
  if (!data || (input.season != null && Number(input.season) !== 1)) return [];
  const number = input.episode == null ? 1 : Number(input.episode);
  const pages = Array.isArray(data.pages) && data.pages.length ? data.pages : [{ page: 1, cid: data.cid }];
  const part = pages.find(entry => Number(entry.page) === number);
  if (!part || !part.cid) return [];
  const query = { bvid, cid: part.cid };
  if (session) {
    query.qn = 80; // 1080P，实际清晰度由 B 站返回。
    query.fnval = 1; // 请求带音轨的 MP4 单文件线路。
  }
  const stream = await api(ctx, "/x/player/playurl", query, { session });
  // 多个 durl 是连续分段，不可把第一段当作完整视频。这里只返回整段线路和它的备份。
  if (!stream || !Array.isArray(stream.durl) || stream.durl.length !== 1) return [];
  const media = stream.durl[0];
  const links = [media.url].concat(media.backup_url || []).map(url => String(url || "").replace(/^\/\//, "https://"));
  const urls = [...new Set(links.filter(url => /^https?:\/\//i.test(url)))];
  const index = (stream.accept_quality || []).map(String).indexOf(String(stream.quality));
  const quality = (stream.accept_description || [])[index]
    || ({ 6: "240P", 16: "360P", 32: "480P", 64: "720P", 80: "1080P" })[stream.quality] || "";
  return urls.map((url, i) => ({
    id: "line-" + (i + 1), name: i ? "备用线路 " + i : "B 站", description: quality, url,
  }));
}

async function openList(ctx, input) {
  const id = String((input.ref || {}).id || "");
  if (id === "bili:popular") return popular(ctx, input);
  if (id === "bili:creator") return creator(ctx, input);
  if (id === "bili:favorites") return favorites(ctx, input);
  const folder = id.match(/^bili:folder:([1-9]\d*)$/);
  return folder ? folderVideos(ctx, input, folder[1]) : { items: [] };
}

definePackage({
  id: "local.conflux.bilibili.video",
  title: "哔哩哔哩视频",
  version: "1.1.0",
  engine: 1,
  permissions: { network: ["https://api.bilibili.com", "https://search.bilibili.com"] },
  extensions: [
    {
      type: "widget", id: "popular", title: "B站热门视频", template: "ranked-list",
      description: "浏览 B 站全站排行榜，点标题展开完整榜单。",
      headerIntent: "list", ref: { source: "custom", id: "bili:popular" },
      params: [{ name: "session", title: "本人 SESSDATA（选填）", type: "text",
        description: "填入后自动使用该账号请求高清播放，留空按游客播放。" }],
      cache: { ttlSeconds: 300 }, load: popular,
    },
    {
      type: "widget", id: "creator", title: "UP 主投稿", template: "backdrop-rail",
      description: "浏览指定 UP 主的投稿。可重复添加，每个组件选一位 UP 主。",
      headerIntent: "list", ref: { source: "custom", id: "bili:creator" },
      params: [
        { name: "uid", title: "UP 主 UID 或空间链接", type: "text", required: true },
        { name: "session", title: "本人 SESSDATA（选填）", type: "text",
          description: "填入后自动使用该账号请求高清播放，留空按游客播放。" },
      ],
      cache: { ttlSeconds: 180 }, load: creator,
    },
    {
      type: "widget", id: "favorites", title: "我的收藏夹", template: "ranked-list",
      description: "填 UID 浏览该账号创建的收藏夹，或填收藏夹链接直接展示其中的视频。",
      headerIntent: "list", ref: { source: "custom", id: "bili:favorites" },
      params: [
        { name: "uid", title: "空间 UID 或空间链接", type: "text" },
        { name: "folder", title: "指定收藏夹 ID 或链接（优先使用）", type: "text" },
        { name: "session", title: "本人 SESSDATA（选填）", type: "text",
          description: "填入后可留空 UID 查看本人的收藏夹，播放时也会自动使用该账号请求高清。" },
      ],
      cache: { ttlSeconds: 0 }, load: favorites,
    },
    {
      type: "list", id: "browse", title: "B 站列表", style: "grid",
      accepts: { sources: ["custom"] }, search: { id: "videos" }, cache: { ttlSeconds: 0 }, load: openList,
    },
    {
      type: "search", id: "videos", title: "B站视频搜索",
      description: "搜索全站普通投稿，或粘贴 BV 号、视频长链接。",
      params: [{ name: "session", title: "本人 SESSDATA（选填）", type: "text",
        description: "填入后自动使用该账号请求高清播放，留空按游客播放。" }],
      cache: { ttlSeconds: 180 }, search: search,
    },
    { type: "detail", id: "video-detail", title: "B站视频详情",
      accepts: { sources: ["custom"], mediaTypes: ["movie"] }, load: detail },
    { type: "playback", id: "video-playback", title: "B站视频播放",
      accepts: { sources: ["custom"], mediaTypes: ["movie"] }, cache: { ttlSeconds: 0 }, sources: playback },
  ],
});
