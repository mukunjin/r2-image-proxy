/**
 * R2 图片代理 Worker
 *
 * 防护策略：
 * 1. Host 校验：仅允许 img.mukunjin.com
 * 2. Referer 白名单：mukunjin.com 及其子域，或空 Referer
 * 3. KV 文件清单索引：路径不在清单内直接 404，不触达 R2（防随机路径刷 Class B 操作）
 * 4. 清单内文件才读 R2，响应带长期缓存头
 *
 * 清单维护：
 * - POST /__refresh（带 x-refresh-token）手动重建
 * - Cron 每 6 小时自动重建
 */

const INDEX_KEY = "file-index";
const INDEX_TTL_MS = 60 * 1000; // 清单内存缓存 60s

// 允许的 Referer 前缀（博客域名及其子域）
const ALLOWED_REFERERS = ["https://mukunjin.com", "https://www.mukunjin.com"];

// 模块级内存缓存：{ data: {filename: size}, at: timestamp }
let cachedIndex = null;

/** 读取文件清单（内存缓存优先，过期后从 KV 拉取） */
async function getIndex(env) {
  if (cachedIndex && Date.now() - cachedIndex.at < INDEX_TTL_MS) {
    return cachedIndex.data;
  }
  let data = {};
  try {
    const kvVal = await env.FILE_INDEX.get(INDEX_KEY);
    if (kvVal) data = JSON.parse(kvVal);
  } catch {
    // KV 读取失败时按空清单处理（只会多拦截，不会造成 R2 误读）
  }
  cachedIndex = { data, at: Date.now() };
  return data;
}

/** 用 R2.list() 重建文件清单并写入 KV */
async function rebuildIndex(env) {
  const index = {};
  let cursor;
  do {
    const listed = await env.IMAGES.list({ cursor });
    for (const obj of listed.objects) {
      index[obj.key] = obj.size;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  await env.FILE_INDEX.put(INDEX_KEY, JSON.stringify(index));
  cachedIndex = { data: index, at: Date.now() };
  return index;
}

/** 校验 Referer：空 Referer 放行，否则必须命中白名单前缀 */
function checkReferer(request) {
  const referer = (request.headers.get("Referer") || "").trim();
  if (!referer) return true;
  // 必须精确匹配域名，或命中 域名/ 前缀，防止 mukunjin.com.evil.com 之类的伪造域名绕过
  return ALLOWED_REFERERS.some(
    (prefix) => referer === prefix || referer.startsWith(prefix + "/")
  );
}

/** 规范化请求路径：返回桶内 key，非法返回 null */
function normalizePath(url) {
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null; // 非法百分号编码，直接拒绝
  }
  path = path.replace(/^\/+/, "");
  if (!path || path.includes("..")) return null;
  return path;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ① Host 校验
    if (url.hostname !== "img.mukunjin.com") {
      return new Response("Forbidden", { status: 403 });
    }

    // ② 手动刷新清单端点
    if (url.pathname === "/__refresh" && request.method === "POST") {
      if (request.headers.get("x-refresh-token") !== env.REFRESH_TOKEN) {
        return new Response("Forbidden", { status: 403 });
      }
      await rebuildIndex(env);
      return new Response("OK", { status: 200 });
    }

    // ③ Referer 白名单
    if (!checkReferer(request)) {
      return new Response("Forbidden", { status: 403 });
    }

    // ④ 路径规范化
    const key = normalizePath(url);
    if (key === null) {
      return new Response("Not Found", { status: 404 });
    }

    // ⑤ KV 清单检查：不存在 → 404，不触达 R2（防刷核心）
    // 必须用 hasOwnProperty，避免 toString/constructor 等原型链属性绕过检查
    const index = await getIndex(env);
    if (!Object.prototype.hasOwnProperty.call(index, key)) {
      return new Response("Not Found", { status: 404 });
    }

    // ⑥ 清单内文件，从 R2 读取
    const object = await env.IMAGES.get(key);
    if (!object) {
      // 清单滞后（文件可能已被删除）：直接 404，等待下次清单重建
      return new Response("Not Found", { status: 404 });
    }

    // ⑦ 返回图片 + 长期缓存头
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("Content-Type", object.httpMetadata?.contentType || "application/octet-stream");
    return new Response(object.body, { headers });
  },

  /** Cron：每 6 小时自动重建清单 */
  async scheduled(_event, env) {
    await rebuildIndex(env);
  },
};
