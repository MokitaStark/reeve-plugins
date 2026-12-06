import crypto from "node:crypto";

function decodeXMLEntities(text) {
  return String(text || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  return m ? decodeXMLEntities(m[1]) : "";
}

function isBlockedHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    return true;
  }
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
    return true;
  }
  return false;
}

async function fetchPublicText(rawUrl) {
  const parsed = new URL(String(rawUrl || "").trim());
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("仅支持 http/https 订阅地址");
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(`出于 SSRF 防护禁止访问本机或私网地址：${parsed.hostname}`);
  }
  const resp = await fetch(parsed.toString(), {
    headers: { "User-Agent": "Reeve-Aide-Connectors-Plugin/1.0" },
  });
  if (!resp.ok) {
    throw new Error(`拉取失败：HTTP ${resp.status}`);
  }
  return await resp.text();
}

export function parseRSSItems(xmlText, limit = 10) {
  const src = String(xmlText || "");
  const maxItems = Math.max(1, Math.min(50, Number(limit) || 10));
  const items = [];

  const rssRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = rssRegex.exec(src)) !== null && items.length < maxItems) {
    const block = match[1];
    const title = extractTag(block, "title");
    if (!title) continue;
    items.push({
      format: "rss",
      id: extractTag(block, "guid") || extractTag(block, "link") || title,
      title,
      link: extractTag(block, "link"),
      summary: extractTag(block, "description").slice(0, 400),
      publishedAt: extractTag(block, "pubDate"),
    });
  }
  if (items.length > 0) {
    return items;
  }

  const atomRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  while ((match = atomRegex.exec(src)) !== null && items.length < maxItems) {
    const block = match[1];
    const title = extractTag(block, "title");
    if (!title) continue;
    const hrefMatch = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
    const link = hrefMatch ? hrefMatch[1].trim() : "";
    items.push({
      format: "atom",
      id: extractTag(block, "id") || link || title,
      title,
      link,
      summary: (extractTag(block, "summary") || extractTag(block, "content")).slice(0, 400),
      publishedAt: extractTag(block, "updated") || extractTag(block, "published"),
    });
  }
  return items;
}

export function parseICSEvents(icsText, limit = 20) {
  const maxItems = Math.max(1, Math.min(50, Number(limit) || 20));
  const normalized = String(icsText || "").replace(/\r\n/g, "\n");
  const unfolded = [];
  for (const line of normalized.split("\n")) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }
  const events = [];
  let inEvent = false;
  let fields = {};
  for (const line of unfolded) {
    const trimmed = line.trim();
    if (trimmed === "BEGIN:VEVENT") {
      inEvent = true;
      fields = {};
      continue;
    }
    if (trimmed === "END:VEVENT") {
      if (inEvent && fields.SUMMARY && events.length < maxItems) {
        events.push({
          uid: fields.UID || `${fields.SUMMARY}:${fields.DTSTART || ""}`,
          summary: fields.SUMMARY,
          start: fields.DTSTART || "",
          end: fields.DTEND || "",
          location: fields.LOCATION || "",
          description: (fields.DESCRIPTION || "").replace(/\\n/g, "\n"),
          url: fields.URL || "",
        });
      }
      inEvent = false;
      continue;
    }
    if (!inEvent) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).split(";")[0].trim().toUpperCase();
    const value = line.slice(idx + 1).trim();
    if (!(key in fields)) {
      fields[key] = value;
    }
  }
  return events;
}

export function verifyWebhookHmac({ provider, secret, payload, signature, timestamp }) {
  const sec = String(secret || "");
  const raw = String(payload || "");
  const sig = String(signature || "").trim();
  if (!sec || !sig) return false;

  let expected = "";
  if (provider === "slack") {
    const ts = String(timestamp || "").trim();
    if (!ts) return false;
    expected = "v0=" + crypto.createHmac("sha256", sec).update(`v0:${ts}:${raw}`).digest("hex");
  } else {
    expected = "sha256=" + crypto.createHmac("sha256", sec).update(raw).digest("hex");
  }
  const a = Buffer.from(sig.toLowerCase());
  const b = Buffer.from(expected.toLowerCase());
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export const tools = {
  async parse_rss(args = {}, ctx = {}) {
    const xml = String(args.xml || "").trim();
    const targetUrl = String(args.url || ctx?.config?.defaultRssUrl || ctx?.config?.DEFAULT_RSS_URL || process.env.DEFAULT_RSS_URL || "").trim();
    const source = xml || (targetUrl ? await fetchPublicText(targetUrl) : "");
    if (!source) {
      throw new Error("请提供 xml 原文或 https url 订阅地址");
    }
    const items = parseRSSItems(source, args.limit);
    return { count: items.length, items };
  },

  async parse_calendar_ics(args = {}, ctx = {}) {
    const ics = String(args.ics || "").trim();
    const targetUrl = String(args.url || ctx?.config?.defaultIcsUrl || ctx?.config?.DEFAULT_ICS_URL || process.env.DEFAULT_ICS_URL || "").trim();
    const source = ics || (targetUrl ? await fetchPublicText(targetUrl) : "");
    if (!source) {
      throw new Error("请提供 ics 原文或 https 日历订阅地址");
    }
    const events = parseICSEvents(source, args.limit);
    return { count: events.length, events };
  },

  async telegram_send_message(args = {}, ctx = {}) {
    const token = String(process.env.TELEGRAM_BOT_TOKEN || ctx?.config?.TELEGRAM_BOT_TOKEN || "").trim();
    if (!token) {
      throw new Error("未配置 TELEGRAM_BOT_TOKEN，请在插件设置中填入 Telegram Bot Token");
    }
    const body = {
      chat_id: String(args.chatId || "").trim(),
      text: String(args.text || ""),
    };
    if (args.parseMode) {
      body.parse_mode = String(args.parseMode);
    }
    const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(`Telegram 发送失败：${data.description || `HTTP ${resp.status}`}`);
    }
    return { ok: true, messageId: data.result?.message_id ?? null };
  },

  async verify_webhook_signature(args = {}) {
    const valid = verifyWebhookHmac({
      provider: String(args.provider || "reeve"),
      secret: args.secret,
      payload: args.payload,
      signature: args.signature,
      timestamp: args.timestamp,
    });
    return { valid, provider: String(args.provider || "reeve") };
  },
};

export const slots = {
  "aide-connectors-hub": {
    async render(ctx = {}) {
      const hasTelegram = Boolean(process.env.TELEGRAM_BOT_TOKEN || ctx?.config?.TELEGRAM_BOT_TOKEN);
      const hasRSS = Boolean(ctx?.config?.defaultRssUrl || ctx?.config?.DEFAULT_RSS_URL || process.env.DEFAULT_RSS_URL);
      const hasICS = Boolean(ctx?.config?.defaultIcsUrl || ctx?.config?.DEFAULT_ICS_URL || process.env.DEFAULT_ICS_URL);
      return {
        badgeText: "连接器",
        view: {
          type: "column",
          gap: 10,
          children: [
            {
              type: "card",
              title: "Cloud Aide 个人连接器生态",
              tone: "default",
              children: [
                {
                  type: "text",
                  text: "统一接入邮件、日历 (.ics)、RSS/Atom、飞书/Slack/Telegram IM 机器人与 GitHub/CI 签名 Webhook，自动汇入个人 Sparks 与每日简报。",
                  tone: "muted",
                },
                {
                  type: "row",
                  gap: 6,
                  children: [
                    { type: "badge", text: hasRSS ? "RSS 已配" : "RSS 待配", tone: hasRSS ? "success" : "muted" },
                    { type: "badge", text: hasICS ? "日历已配" : "日历待配", tone: hasICS ? "success" : "muted" },
                    { type: "badge", text: hasTelegram ? "Telegram 就绪" : "Telegram 待配", tone: hasTelegram ? "success" : "muted" },
                  ],
                },
                {
                  type: "button",
                  label: "让 Aide 整理外部订阅与 Webhook 简报",
                  tone: "accent",
                  action: {
                    type: "insert_text",
                    text: "请结合我的 Aide 个人连接器（RSS、日历、邮件与 GitHub/CI Webhook）生成今日重点信息流摘要。",
                  },
                },
              ],
            },
          ],
        },
      };
    },
  },
};
