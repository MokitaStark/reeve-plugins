#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const errors = [];

const HOST_PLUGIN_CONTRACT_VERSION = 1;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,59}$/;
const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONFIG_KEY_RE = /^[a-z][a-zA-Z0-9_-]{0,47}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const ALLOWED_KINDS = new Set(["worker", "config", "theme", "genui-style"]);
const ALLOWED_CONFIG_TYPES = new Set(["string", "number", "boolean", "select"]);
const ICON_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const MAX_SVG_BYTES = 256 * 1024;
const MAX_IMAGE_ICON_BYTES = 512 * 1024;
const MAX_BITMAP_DIMENSION = 4096;
const MAX_BITMAP_PIXELS = 16000000;
const MAX_SVG_ELEMENTS = 2000;
const MAX_SVG_USE_ELEMENTS = 32;
const MAX_CONFIG_STRING_BYTES = 4096;
const LOCALE_TAG_RE = /^[a-z]{2}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/;
const ALLOWED_LOCALE_FIELDS = new Set(["title", "description", "detail"]);
const MAX_LOCALE_FILE_BYTES = 32 * 1024;
const MAX_LOCALE_TITLE_BYTES = 120;
const MAX_LOCALE_DESC_BYTES = 1000;
const MAX_LOCALE_DETAIL_BYTES = 16 * 1024;
const MAX_DETAIL_DOC_BYTES = 128 * 1024;
const MAX_PREVIEWS_COUNT = 4;
const MAX_DEPENDENCIES_COUNT = 16;
const MAX_LOCALES_COUNT = 8;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const AUTH_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const AUTH_ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ALLOWED_AUTH_TYPES = new Set(["cli_session", "oauth2", "token"]);
const BLOCKED_JS_PROTOTYPE_KEYS = new Set([
  "constructor", "prototype", "__proto__", "tostring", "valueof",
  "hasownproperty", "isprototypeof", "propertyisenumerable", "tolocalestring",
  "__definegetter__", "__definesetter__", "__lookupgetter__", "__lookupsetter__",
]);
const SENSITIVE_CONFIG_TOKENS = new Set([
  "PAT", "KEY", "APIKEY", "AUTHKEY", "PRIVKEY",
  "TOKEN", "SECRET", "PASSWORD", "PASSWD", "PASSCODE", "PASSPHRASE",
  "JWT", "COOKIE", "COOKIES", "DSN", "BEARER", "WEBHOOK",
  "CREDENTIAL", "CREDENTIALS",
]);
const SENSITIVE_CONFIG_CONN_PATTERNS = [
  "DATABASE_URL", "DB_URL", "POSTGRES_URL", "POSTGRESQL_URL", "MYSQL_URL",
  "REDIS_URL", "MONGO_URI", "MONGODB_URI", "MONGO_URL", "MONGODB_URL",
  "AMQP_URL", "BROKER_URL", "CONNECTION_STRING", "CONN_STR",
];
const BLOCKED_AUTH_ENV_EXACT = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "TEMP", "TMP", "PWD", "LANG", "TZ",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "GOPATH", "GOROOT", "GOMODCACHE", "GOCACHE", "GOENV", "GOFLAGS", "GOPROXY",
  "ENV", "IFS", "SSLKEYLOGFILE", "NODE_EXTRA_CA_CERTS", "REEVE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "COMSPEC", "WINDIR", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
  "SYSTEMROOT", "HOMEDRIVE", "HOMEPATH", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE",
  "CHROME_PATH",
]);
const BLOCKED_AUTH_ENV_PREFIXES = [
  "DYLD_", "LD_", "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_", "BUN_",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "BASH_ENV",
  "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG", "REEVE_", "LC_", "XDG_", "SSL_CERT_",
];
const ALLOWED_CLI_AUTH_PROVIDERS = {
  wrangler: { binaries: ["wrangler"], args: [["login"]] },
  gh: {
    binaries: ["gh"],
    args: [
      ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https", "--skip-ssh-key"],
      ["auth", "login", "--web", "--hostname", "github.com"],
      ["auth", "login", "--web"],
      ["auth", "login"],
    ],
  },
  vercel: { binaries: ["vercel"], args: [["login"]] },
  supabase: { binaries: ["supabase"], args: [["login"]] },
  gcloud: { binaries: ["gcloud"], args: [["auth", "login"], ["auth", "application-default", "login"]] },
  railway: { binaries: ["railway"], args: [["login", "--browserless"], ["login"]] },
  flyctl: { binaries: ["flyctl", "fly"], args: [["auth", "login"]] },
  firebase: { binaries: ["firebase"], args: [["login", "--no-localhost"], ["login"]] },
  eas: { binaries: ["eas"], args: [["login"]] },
};

function isAllowedAuthEnvName(raw) {
  const name = String(raw || "").trim();
  if (!AUTH_ENV_RE.test(name)) return false;
  if (BLOCKED_AUTH_ENV_EXACT.has(name)) return false;
  return !BLOCKED_AUTH_ENV_PREFIXES.some((p) => name.startsWith(p));
}

function isBlockedJsPrototypeKey(raw) {
  return BLOCKED_JS_PROTOTYPE_KEYS.has(String(raw || "").trim().toLowerCase());
}

function splitConfigIdentifierTokens(raw) {
  const s = String(raw || "").trim();
  if (!s) return [];
  const chars = Array.from(s);
  const tokens = [];
  let cur = "";
  const flush = () => {
    if (cur) {
      tokens.push(cur.toUpperCase());
      cur = "";
    }
  };
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "_" || ch === "-" || ch === "." || /\s/.test(ch)) {
      flush();
      continue;
    }
    const isUpper = ch >= "A" && ch <= "Z";
    if (cur && isUpper) {
      const prev = chars[i - 1];
      const next = i + 1 < chars.length ? chars[i + 1] : "";
      const prevLowerOrDigit = (prev >= "a" && prev <= "z") || (prev >= "0" && prev <= "9");
      const prevUpper = prev >= "A" && prev <= "Z";
      const nextLower = next >= "a" && next <= "z";
      if (prevLowerOrDigit || (prevUpper && nextLower)) {
        flush();
      }
    }
    cur += ch;
  }
  flush();
  return tokens;
}

function isSensitiveConfigIdentifier(raw) {
  const tokens = splitConfigIdentifierTokens(raw);
  if (tokens.length === 0) return false;
  const joined = tokens.join("_");
  for (const pat of SENSITIVE_CONFIG_CONN_PATTERNS) {
    if (joined === pat || joined.endsWith("_" + pat)) return true;
  }
  return tokens.some((tok) => SENSITIVE_CONFIG_TOKENS.has(tok));
}

function validateConfigDefaultValue(field, val, pluginId) {
  switch (field.type) {
    case "string":
      if (typeof val !== "string" || val.includes("\0") || Buffer.byteLength(val, "utf8") > MAX_CONFIG_STRING_BYTES) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${field.key} 的 default 必须是合法字符串（<= 4096 字节且无空字符）`);
      }
      break;
    case "number":
      if (typeof val !== "number" || !Number.isFinite(val)) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${field.key} 的 default 必须是有限数值`);
      } else {
        if (typeof field.min === "number" && val < field.min) {
          errors.push(`插件 ${pluginId} configSchema 字段 ${field.key} 的 default 小于 min (${field.min})`);
        }
        if (typeof field.max === "number" && val > field.max) {
          errors.push(`插件 ${pluginId} configSchema 字段 ${field.key} 的 default 大于 max (${field.max})`);
        }
      }
      break;
    case "boolean":
      if (typeof val !== "boolean") {
        errors.push(`插件 ${pluginId} configSchema 字段 ${field.key} 的 default 必须是布尔值`);
      }
      break;
    case "select":
      if (typeof val !== "string" || !Array.isArray(field.options) || !field.options.some((o) => String(o?.value || "").trim() === val)) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${field.key} 的 default 不在 options 范围内`);
      }
      break;
  }
}

function validateManifestConfigSchema(schema, pluginId) {
  if (schema === undefined || schema === null) return;
  if (typeof schema !== "object" || Array.isArray(schema)) {
    errors.push(`插件 ${pluginId} configSchema 必须是对象`);
    return;
  }
  if (schema.summary !== undefined && Buffer.byteLength(String(schema.summary).trim(), "utf8") > 300) {
    errors.push(`插件 ${pluginId} configSchema.summary 超过 300 字节上限`);
  }
  if (!Array.isArray(schema.fields) || schema.fields.length > 30) {
    errors.push(`插件 ${pluginId} configSchema.fields 必须为不超过 30 项的数组`);
    return;
  }
  const seenKeys = new Set();
  const seenEnvs = new Set();
  for (const f of schema.fields) {
    if (!f || typeof f !== "object") {
      errors.push(`插件 ${pluginId} configSchema.fields 包含无效项`);
      continue;
    }
    const key = String(f.key || "").trim();
    const label = String(f.label || "").trim();
    const type = String(f.type || "").trim().toLowerCase();
    const env = String(f.env || "").trim();
    if (!CONFIG_KEY_RE.test(key)) {
      errors.push(`插件 ${pluginId} configSchema 字段 key 无效: ${key}`);
    } else if (isBlockedJsPrototypeKey(key)) {
      errors.push(`插件 ${pluginId} configSchema 字段 key 禁止使用 JS 原型保留名: ${key}`);
    } else if (isSensitiveConfigIdentifier(key)) {
      errors.push(`插件 ${pluginId} configSchema 字段 key「${key}」属于密钥/凭据类命名，请改用 manifest.auth`);
    } else if (seenKeys.has(key)) {
      errors.push(`插件 ${pluginId} configSchema 字段 key 重复: ${key}`);
    } else {
      seenKeys.add(key);
    }
    if (!label || Buffer.byteLength(label, "utf8") > 80) {
      errors.push(`插件 ${pluginId} configSchema 字段 ${key} label 不能为空且不超过 80 字节`);
    }
    if (f.description !== undefined && Buffer.byteLength(String(f.description).trim(), "utf8") > 300) {
      errors.push(`插件 ${pluginId} configSchema 字段 ${key} description 超过 300 字节上限`);
    }
    if (f.placeholder !== undefined && Buffer.byteLength(String(f.placeholder).trim(), "utf8") > 120) {
      errors.push(`插件 ${pluginId} configSchema 字段 ${key} placeholder 超过 120 字节上限`);
    }
    if (env) {
      if (!isAllowedAuthEnvName(env)) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} env 无效或命中系统保留变量: ${env}`);
      } else if (isSensitiveConfigIdentifier(env)) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} 禁止绑定密钥/凭据类环境变量 ${env}，请改用 manifest.auth`);
      } else if (seenEnvs.has(env)) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} 环境变量名重复: ${env}`);
      } else {
        seenEnvs.add(env);
      }
    }
    if (!ALLOWED_CONFIG_TYPES.has(type)) {
      errors.push(`插件 ${pluginId} configSchema 字段 ${key} type 无效: ${f.type}`);
      continue;
    }
    if (type === "number") {
      if (Array.isArray(f.options) && f.options.length > 0) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} (number) 不支持 options`);
      }
      if (f.min !== undefined && (typeof f.min !== "number" || !Number.isFinite(f.min))) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} min 必须是有限数值`);
      }
      if (f.max !== undefined && (typeof f.max !== "number" || !Number.isFinite(f.max))) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} max 必须是有限数值`);
      }
      if (typeof f.min === "number" && typeof f.max === "number" && f.min > f.max) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} min 不能大于 max`);
      }
    } else if (type === "select") {
      if (f.min !== undefined || f.max !== undefined) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} (select) 不支持 min/max`);
      }
      if (!Array.isArray(f.options) || f.options.length === 0 || f.options.length > 30) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} (select) 需声明 1~30 个 options`);
      } else {
        const seenOpts = new Set();
        for (const opt of f.options) {
          const ov = String(opt?.value || "").trim();
          const ol = String(opt?.label || "").trim();
          if (!ov || Buffer.byteLength(ov, "utf8") > 128) {
            errors.push(`插件 ${pluginId} configSchema 字段 ${key} 选项 value 无效`);
          } else if (seenOpts.has(ov)) {
            errors.push(`插件 ${pluginId} configSchema 字段 ${key} 选项 value 重复: ${ov}`);
          } else {
            seenOpts.add(ov);
          }
          if (!ol || Buffer.byteLength(ol, "utf8") > 80) {
            errors.push(`插件 ${pluginId} configSchema 字段 ${key} 选项 label 无效`);
          }
        }
      }
    } else {
      if (f.min !== undefined || f.max !== undefined) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} (${type}) 不支持 min/max`);
      }
      if (Array.isArray(f.options) && f.options.length > 0) {
        errors.push(`插件 ${pluginId} configSchema 字段 ${key} (${type}) 不支持 options`);
      }
    }
    if (f.default !== undefined && f.default !== null) {
      validateConfigDefaultValue({ ...f, key, type }, f.default, pluginId);
    }
  }
}

function resolveSafePluginAssetPath(pluginDir, relRaw) {
  if (typeof relRaw !== "string") {
    return { error: "路径必须是字符串" };
  }
  const trimmed = relRaw.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { error: "路径不能为空或包含空字符" };
  }
  const normalized = trimmed.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return { error: `不允许绝对路径: ${trimmed}` };
  }
  const cleaned = path.posix.normalize(normalized);
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../")) {
    return { error: `路径越界: ${trimmed}` };
  }
  const fullPath = path.resolve(pluginDir, cleaned);
  if (!fullPath.startsWith(pluginDir + path.sep)) {
    return { error: `路径越界: ${trimmed}` };
  }
  // 逐段使用 lstat 检查，严格禁止任意路径段为符号链接
  const segments = cleaned.split("/").filter(Boolean);
  let cur = pluginDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) {
      return { error: `文件不存在: ${trimmed}` };
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      return { error: `禁止符号链接: ${trimmed}` };
    }
  }
  const finalStat = fs.lstatSync(fullPath);
  if (!finalStat.isFile()) {
    return { error: `目标必须是常规文件: ${trimmed}` };
  }
  return { cleaned, fullPath, stat: finalStat };
}

function verifyBitmapMagicHeader(ext, buf) {
  if (ext === ".png") {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    );
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === ".webp") {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function parseBitmapDimensions(ext, buf) {
  if (!verifyBitmapMagicHeader(ext, buf)) return null;
  if (ext === ".png") {
    if (buf.length < 24 || buf.subarray(12, 16).toString("ascii") !== "IHDR") return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen < 7) return null;
        return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
      }
      i += segLen;
    }
    return null;
  }
  if (ext === ".webp") {
    if (buf.length < 25) return null;
    const riffSize = buf.readUInt32LE(4);
    if (riffSize < 16 || riffSize + 8 > buf.length) return null;
    const chunk = buf.subarray(12, 16).toString("ascii");
    const chunkSize = buf.readUInt32LE(16);
    if (chunkSize === 0 || 20 + chunkSize > buf.length) return null;
    if (chunk === "VP8 ") {
      if (buf.length < 30 || chunkSize < 10 || (buf[20] & 0x01) !== 0 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L") {
      if (chunkSize < 5 || buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      if (buf.length < 38 || chunkSize !== 10 || (buf[20] & 0xc1) !== 0 || buf[21] !== 0 || buf[22] !== 0 || buf[23] !== 0) return null;
      const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
      const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
      return { width, height };
    }
  }
  return null;
}

function verifyBitmapMagicAndDimensions(ext, buf) {
  const dims = parseBitmapDimensions(ext, buf);
  if (!dims) return false;
  return (
    dims.width > 0 &&
    dims.height > 0 &&
    dims.width <= MAX_BITMAP_DIMENSION &&
    dims.height <= MAX_BITMAP_DIMENSION &&
    dims.width * dims.height <= MAX_BITMAP_PIXELS
  );
}

function normalizeLocaleTag(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  return trimmed
    .split("-")
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 2) return part.toUpperCase();
      if (part.length === 4) return part[0].toUpperCase() + part.slice(1).toLowerCase();
      return part;
    })
    .join("-");
}

function validateSingleLocaleMeta(rawLang, meta, pluginId, sourceLabel, opts = {}) {
  const lang = normalizeLocaleTag(rawLang);
  if (!LOCALE_TAG_RE.test(lang)) {
    errors.push(`插件 ${pluginId} ${sourceLabel} 语言标识无效: ${rawLang}`);
    return null;
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    errors.push(`插件 ${pluginId} ${sourceLabel} (${lang}) 必须是 JSON 对象`);
    return lang;
  }
  for (const k of Object.keys(meta)) {
    if (!ALLOWED_LOCALE_FIELDS.has(k)) {
      errors.push(`插件 ${pluginId} ${sourceLabel} (${lang}) 包含未知字段: ${k}`);
    }
    if (opts.forbidDetail && k === "detail" && String(meta[k] || "").trim() !== "") {
      errors.push(`插件 ${pluginId} ${sourceLabel} (${lang}) 禁止在列表索引中夹带长文本 detail`);
    }
  }
  const checkStr = (field, maxBytes) => {
    const val = meta[field];
    if (val === undefined || val === null) return;
    if (typeof val !== "string" || val.includes("\0")) {
      errors.push(`插件 ${pluginId} ${sourceLabel} (${lang}).${field} 必须是合法字符串`);
      return;
    }
    if (Buffer.byteLength(val.trim(), "utf8") > maxBytes) {
      errors.push(`插件 ${pluginId} ${sourceLabel} (${lang}).${field} 超过 ${maxBytes} 字节上限`);
    }
  };
  checkStr("title", MAX_LOCALE_TITLE_BYTES);
  checkStr("description", MAX_LOCALE_DESC_BYTES);
  if (!opts.forbidDetail) {
    checkStr("detail", MAX_LOCALE_DETAIL_BYTES);
  }
  return lang;
}

function validatePluginLocales(pluginDir, manifest, pluginId) {
  const allLangs = new Set();
  if (manifest.locales !== undefined && manifest.locales !== null) {
    if (typeof manifest.locales !== "object" || Array.isArray(manifest.locales)) {
      errors.push(`插件 ${pluginId} manifest.locales 必须是对象`);
    } else {
      const entries = Object.entries(manifest.locales);
      if (entries.length > MAX_LOCALES_COUNT) {
        errors.push(`插件 ${pluginId} manifest.locales 超过 ${MAX_LOCALES_COUNT} 种语言上限`);
      }
      const inlineSeen = new Set();
      for (const [lang, meta] of entries) {
        const norm = validateSingleLocaleMeta(lang, meta, pluginId, "manifest.locales");
        if (norm) {
          if (inlineSeen.has(norm)) {
            errors.push(`插件 ${pluginId} manifest.locales 存在同义重复语言键（规范化后冲突）: ${norm}`);
          }
          inlineSeen.add(norm);
          allLangs.add(norm);
        }
      }
    }
  }

  const localeDir = path.join(pluginDir, "locale");
  if (fs.existsSync(localeDir)) {
    const dirStat = fs.lstatSync(localeDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      errors.push(`插件 ${pluginId} locale/ 必须是常规目录且禁止符号链接`);
    } else {
      const fileLangSeen = new Set();
      for (const entry of fs.readdirSync(localeDir, { withFileTypes: true })) {
        const filePath = path.join(localeDir, entry.name);
        if (entry.isSymbolicLink()) {
          errors.push(`插件 ${pluginId} locale/${entry.name} 禁止符号链接`);
          continue;
        }
        if (!entry.name.endsWith(".json")) {
          continue;
        }
        if (!entry.isFile()) {
          errors.push(`插件 ${pluginId} locale/${entry.name} 必须是常规文件`);
          continue;
        }
        const rawLang = entry.name.slice(0, -".json".length);
        const st = fs.lstatSync(filePath);
        if (st.size > MAX_LOCALE_FILE_BYTES) {
          errors.push(`插件 ${pluginId} locale/${entry.name} 超过 32 KiB 上限`);
          continue;
        }
        try {
          const rawBuf = fs.readFileSync(filePath);
          const decoded = UTF8_FATAL_DECODER.decode(rawBuf);
          const parsed = JSON.parse(decoded);
          const norm = validateSingleLocaleMeta(rawLang, parsed, pluginId, `locale/${entry.name}`);
          if (norm) {
            if (fileLangSeen.has(norm)) {
              errors.push(`插件 ${pluginId} locale/ 存在同义重复语言文件（规范化后冲突）: ${norm}`);
            }
            fileLangSeen.add(norm);
            allLangs.add(norm);
          }
        } catch (err) {
          errors.push(`插件 ${pluginId} locale/${entry.name} UTF-8 或 JSON 解析失败: ${err.message}`);
        }
      }
      if (allLangs.size > MAX_LOCALES_COUNT) {
        errors.push(`插件 ${pluginId} 多语言种类总数超过 ${MAX_LOCALES_COUNT} 种上限`);
      }
    }
  }

  // 若声明了静态富详情文档 docs/DETAIL.md，一并校验防符号链接、严格 UTF-8、无空字节与体积上限
  const docsDir = path.join(pluginDir, "docs");
  if (fs.existsSync(docsDir)) {
    const docsStat = fs.lstatSync(docsDir);
    if (docsStat.isSymbolicLink() || !docsStat.isDirectory()) {
      errors.push(`插件 ${pluginId} docs/ 必须是常规目录且禁止符号链接`);
    } else {
      const detailDocPath = path.join(docsDir, "DETAIL.md");
      if (fs.existsSync(detailDocPath)) {
        const resolved = resolveSafePluginAssetPath(pluginDir, "docs/DETAIL.md");
        if (resolved.error) {
          errors.push(`插件 ${pluginId} docs/DETAIL.md 校验失败: ${resolved.error}`);
        } else if (resolved.stat.size > MAX_DETAIL_DOC_BYTES) {
          errors.push(`插件 ${pluginId} docs/DETAIL.md 超过 128 KiB 上限`);
        } else {
          const content = fs.readFileSync(resolved.fullPath);
          if (content.includes(0)) {
            errors.push(`插件 ${pluginId} docs/DETAIL.md 包含非法空字节`);
          } else {
            try {
              UTF8_FATAL_DECODER.decode(content);
            } catch {
              errors.push(`插件 ${pluginId} docs/DETAIL.md 不是有效的 UTF-8 文本`);
            }
          }
        }
      }
    }
  }
}

function validateSafeStaticSVGContent(text, pluginId, relPath) {
  const lower = text.toLowerCase();
  if (!lower.includes("<svg")) {
    errors.push(`插件 ${pluginId} SVG 预览图缺少 <svg> 根节点: ${relPath}`);
    return;
  }
  if (
    lower.includes("<!doctype") ||
    lower.includes("<!entity") ||
    lower.includes("<script") ||
    lower.includes("<foreignobject") ||
    lower.includes("<iframe") ||
    lower.includes("<object") ||
    lower.includes("<embed") ||
    lower.includes("<style") ||
    lower.includes("<animate") ||
    lower.includes("<set") ||
    lower.includes("<image") ||
    /<a[\s>]/i.test(text) ||
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("data:text/html") ||
    /\bon[a-z]+\s*=/i.test(text)
  ) {
    errors.push(`插件 ${pluginId} SVG 预览图包含禁止的脚本、动画、实体或危险元素: ${relPath}`);
    return;
  }
  // 校验所有 href / xlink:href 仅允许文档内 #id 片段引用，禁止外链或协议跳转
  const hrefRe = /\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const m of text.matchAll(hrefRe)) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (!val.startsWith("#") || val.length <= 1) {
      errors.push(`插件 ${pluginId} SVG 预览图禁止非 #id 的 href/xlink:href 引用 (${val}): ${relPath}`);
      return;
    }
  }
  // 校验所有 url(...) 仅允许文档内 #id
  const cssUrlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;
  for (const m of text.matchAll(cssUrlRe)) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!val.startsWith("#") || val.length <= 1) {
      errors.push(`插件 ${pluginId} SVG 预览图禁止外部 url() 引用 (${val}): ${relPath}`);
      return;
    }
  }
  // 限制总元素数与 <use> 数量防范 Billion Laughs DoS
  const allOpenTags = text.match(/<[a-zA-Z][\w:-]*\b/g) || [];
  if (allOpenTags.length > MAX_SVG_ELEMENTS) {
    errors.push(`插件 ${pluginId} SVG 预览图元素数超过 ${MAX_SVG_ELEMENTS} 上限: ${relPath}`);
    return;
  }
  const useTags = text.match(/<use[\s/>]/gi) || [];
  if (useTags.length > MAX_SVG_USE_ELEMENTS) {
    errors.push(`插件 ${pluginId} SVG 预览图 <use> 元素数超过 ${MAX_SVG_USE_ELEMENTS} 上限: ${relPath}`);
    return;
  }
  // 必须包含至少 1 个有效绘制图形元素（拒绝剥离后为空壳的 SVG）
  if (!/<(?:path|rect|circle|ellipse|line|polyline|polygon|text|use)[\s/>]/i.test(text)) {
    errors.push(`插件 ${pluginId} SVG 预览图缺少有效绘制图形元素（空壳 SVG）: ${relPath}`);
  }
}

function validatePluginPreviews(pluginDir, manifest, pluginId) {
  if (manifest.previews === undefined || manifest.previews === null) return;
  if (!Array.isArray(manifest.previews)) {
    errors.push(`插件 ${pluginId} manifest.previews 必须是数组`);
    return;
  }
  if (manifest.previews.length > MAX_PREVIEWS_COUNT) {
    errors.push(`插件 ${pluginId} manifest.previews 最多允许声明 ${MAX_PREVIEWS_COUNT} 项`);
    return;
  }
  const seen = new Set();
  for (const rawRel of manifest.previews) {
    const resolved = resolveSafePluginAssetPath(pluginDir, rawRel);
    if (resolved.error) {
      errors.push(`插件 ${pluginId} previews 项无效 (${rawRel}): ${resolved.error}`);
      continue;
    }
    if (seen.has(resolved.cleaned)) {
      errors.push(`插件 ${pluginId} previews 存在重复路径: ${resolved.cleaned}`);
      continue;
    }
    seen.add(resolved.cleaned);
    const ext = path.extname(resolved.cleaned).toLowerCase();
    if (ext === ".svg") {
      if (resolved.stat.size > MAX_SVG_BYTES) {
        errors.push(`插件 ${pluginId} SVG 预览图超过 256 KiB 上限: ${resolved.cleaned}`);
        continue;
      }
      const rawBuf = fs.readFileSync(resolved.fullPath);
      if (rawBuf.includes(0)) {
        errors.push(`插件 ${pluginId} SVG 预览图包含空字节: ${resolved.cleaned}`);
        continue;
      }
      let text = "";
      try {
        text = UTF8_FATAL_DECODER.decode(rawBuf);
      } catch {
        errors.push(`插件 ${pluginId} SVG 预览图不是有效的 UTF-8 文本: ${resolved.cleaned}`);
        continue;
      }
      validateSafeStaticSVGContent(text, pluginId, resolved.cleaned);
    } else if (ICON_IMAGE_EXTS.has(ext)) {
      if (resolved.stat.size > MAX_IMAGE_ICON_BYTES) {
        errors.push(`插件 ${pluginId} 位图预览图超过 512 KiB 上限: ${resolved.cleaned}`);
        continue;
      }
      const rawBuf = fs.readFileSync(resolved.fullPath);
      if (!verifyBitmapMagicAndDimensions(ext, rawBuf)) {
        errors.push(`插件 ${pluginId} 位图预览图文件头无效或像素尺寸超过 4096x4096 (<=16M 像素) 上限: ${resolved.cleaned}`);
      }
    } else {
      errors.push(`插件 ${pluginId} previews 扩展名不受支持（仅支持 .svg/.png/.jpg/.jpeg/.webp）: ${resolved.cleaned}`);
    }
  }
}

function validateRegistryItemStep3Fields(item, manifest, manifestKind) {
  if (item.locales !== undefined && item.locales !== null) {
    if (typeof item.locales !== "object" || Array.isArray(item.locales)) {
      errors.push(`插件 ${item.id} registry.json locales 必须是对象`);
    } else {
      const entries = Object.entries(item.locales);
      if (entries.length > MAX_LOCALES_COUNT) {
        errors.push(`插件 ${item.id} registry.json locales 超过 ${MAX_LOCALES_COUNT} 种语言上限`);
      }
      const regLocaleSeen = new Set();
      for (const [lang, meta] of entries) {
        const norm = validateSingleLocaleMeta(lang, meta, item.id, "registry.json locales", { forbidDetail: true });
        if (norm) {
          if (regLocaleSeen.has(norm)) {
            errors.push(`插件 ${item.id} registry.json locales 存在同义重复语言键（规范化后冲突）: ${norm}`);
          }
          regLocaleSeen.add(norm);
        }
      }
    }
  }
  if (item.dependencies !== undefined && item.dependencies !== null) {
    validatePluginDependencies({ dependencies: item.dependencies }, item.id);
    if (manifestKind === "worker" || manifestKind === "config") {
      const regKey = JSON.stringify((item.dependencies || []).map((d) => ({
        pluginId: String(d?.pluginId || "").trim(),
        versionRange: String(d?.versionRange || "").trim(),
        optional: Boolean(d?.optional),
      })));
      const mfKey = JSON.stringify((manifest.dependencies || []).map((d) => ({
        pluginId: String(d?.pluginId || "").trim(),
        versionRange: String(d?.versionRange || "").trim(),
        optional: Boolean(d?.optional),
      })));
      if (regKey !== mfKey) {
        errors.push(`插件 ${item.id} registry.json dependencies 与清单不一致`);
      }
    }
  }
}

function validatePluginDependencies(manifest, pluginId) {
  if (manifest.dependencies === undefined || manifest.dependencies === null) return;
  if (!Array.isArray(manifest.dependencies)) {
    errors.push(`插件 ${pluginId} manifest.dependencies 必须是数组`);
    return;
  }
  if (manifest.dependencies.length > MAX_DEPENDENCIES_COUNT) {
    errors.push(`插件 ${pluginId} manifest.dependencies 最多允许声明 ${MAX_DEPENDENCIES_COUNT} 项`);
    return;
  }
  const seen = new Set();
  for (const dep of manifest.dependencies) {
    if (!dep || typeof dep !== "object" || Array.isArray(dep)) {
      errors.push(`插件 ${pluginId} manifest.dependencies 存在无效条目`);
      continue;
    }
    const depId = String(dep.pluginId || "").trim();
    if (!PLUGIN_ID_RE.test(depId)) {
      errors.push(`插件 ${pluginId} 依赖 pluginId 无效: ${dep?.pluginId}`);
      continue;
    }
    if (depId === pluginId) {
      errors.push(`插件 ${pluginId} 不能声明依赖自身`);
      continue;
    }
    if (seen.has(depId)) {
      errors.push(`插件 ${pluginId} 存在重复依赖项: ${depId}`);
      continue;
    }
    seen.add(depId);
    if (dep.versionRange !== undefined && dep.versionRange !== null && String(dep.versionRange).trim() !== "") {
      if (typeof dep.versionRange !== "string" || !isValidReeveVersionConstraint(dep.versionRange.trim())) {
        errors.push(`插件 ${pluginId} 依赖 ${depId} 的 versionRange 语法无效: ${dep.versionRange}`);
      }
    }
    if (dep.optional !== undefined && typeof dep.optional !== "boolean") {
      errors.push(`插件 ${pluginId} 依赖 ${depId} 的 optional 必须是布尔值`);
    }
  }
}

// 与 Go 端 ComputePluginDirSHA256 / ComputeEmbeddedPluginDirSHA256 逐字节一致的确定性目录 SHA-256 算法。
function computePluginDirSha256(pluginDir) {
  const entries = [];
  function walk(curDir) {
    for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
      const full = path.join(curDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`包含禁止的符号链接: ${path.relative(pluginDir, full)}`);
      }
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".backups") {
          continue;
        }
        walk(full);
        continue;
      }
      if (entry.name === ".DS_Store" || entry.name.endsWith(".test.mjs")) {
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`包含不支持的文件类型: ${path.relative(pluginDir, full)}`);
      }
      const rel = path.relative(pluginDir, full).split(path.sep).join("/");
      entries.push({ rel, full });
    }
  }
  walk(pluginDir);
  // 严格按 UTF-8 字节序排序，确保含非 BMP Emoji 与全角字符路径时与 Go ComputePluginDirSHA256 逐字节一致
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8")));
  const hash = crypto.createHash("sha256");
  const zero = Buffer.from([0]);
  for (const item of entries) {
    const data = fs.readFileSync(item.full);
    hash.update(Buffer.from(item.rel, "utf8"));
    hash.update(zero);
    hash.update(Buffer.from(String(data.length), "utf8"));
    hash.update(zero);
    hash.update(data);
  }
  return hash.digest("hex");
}

function isNonStandardOrPrivateIPv4Host(host) {
  if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) return true;
  const parts = host.split(".");
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(\d+|0x[0-9a-f]+)$/i.test(p))) {
    const nums = parts.map((p) => (p.toLowerCase().startsWith("0x") ? parseInt(p, 16) : parseInt(p, 10)));
    if (parts.length !== 4 || nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = nums;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b === 100 && nums[2] === 100 && nums[3] === 200) return true;
  }
  return false;
}

function isSafeHttpsAuthUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:" || !u.hostname) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (
      host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "0.0.0.0" ||
      host === "::1" || host === "[::1]" ||
      host === "169.254.169.254" || host === "100.100.100.200" ||
      host === "metadata.google.internal" || host.endsWith(".metadata.google.internal") ||
      host === "metadata.goog" || host === "metadata.azure.internal" ||
      host === "metadata" || host === "instance-data" || host === "instance-data.ec2.internal" ||
      isNonStandardOrPrivateIPv4Host(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function validateManifestAuth(auth, pluginId, registryAuthMethods) {
  const expectedMethods = [];
  if (auth !== undefined && auth !== null) {
    if (typeof auth !== "object" || Array.isArray(auth)) {
      errors.push(`插件 ${pluginId} manifest.auth 必须是对象`);
      return;
    }
    if (auth.summary !== undefined && Buffer.byteLength(String(auth.summary).trim(), "utf8") > 300) {
      errors.push(`插件 ${pluginId} auth.summary 超过 300 字节上限`);
    }
    if (auth.docsUrl !== undefined && String(auth.docsUrl).trim() !== "" && !isSafeHttpsAuthUrl(auth.docsUrl)) {
      errors.push(`插件 ${pluginId} auth.docsUrl 必须是安全的 https:// 地址: ${auth.docsUrl}`);
    }
    if (!Array.isArray(auth.methods) || auth.methods.length === 0 || auth.methods.length > 6) {
      errors.push(`插件 ${pluginId} auth.methods 必须包含 1~6 种授权方式`);
      return;
    }
    const seenMethods = new Set();
    for (const m of auth.methods) {
      const mid = String(m?.id || "").trim();
      const mtype = String(m?.type || "").trim();
      if (!AUTH_ID_RE.test(mid)) {
        errors.push(`插件 ${pluginId} 授权方式 id 无效: ${mid}`);
      } else if (seenMethods.has(mid)) {
        errors.push(`插件 ${pluginId} 授权方式 id 重复: ${mid}`);
      } else {
        seenMethods.add(mid);
      }
      if (!ALLOWED_AUTH_TYPES.has(mtype)) {
        errors.push(`插件 ${pluginId} 授权方式 ${mid} type 无效: ${mtype}`);
      } else if (!expectedMethods.includes(mtype)) {
        expectedMethods.push(mtype);
      }
      const mlabel = String(m?.label || "").trim();
      if (!mlabel || Buffer.byteLength(mlabel, "utf8") > 80) {
        errors.push(`插件 ${pluginId} 授权方式 ${mid} label 不能为空且不超过 80 字节`);
      }
      if (m?.setupUrl !== undefined && String(m.setupUrl).trim() !== "" && !isSafeHttpsAuthUrl(m.setupUrl)) {
        errors.push(`插件 ${pluginId} 授权方式 ${mid} setupUrl 必须是安全的 https:// 地址: ${m.setupUrl}`);
      }
      if (m?.fields !== undefined) {
        if (!Array.isArray(m.fields) || m.fields.length > 20) {
          errors.push(`插件 ${pluginId} 授权方式 ${mid} fields 需为不超过 20 项的数组`);
        } else {
          const seenKeys = new Set();
          for (const f of m.fields) {
            const fk = String(f?.key || "").trim();
            const fenv = String(f?.env || "").trim();
            if (!AUTH_ID_RE.test(fk)) {
              errors.push(`插件 ${pluginId} 授权字段 key 无效: ${mid}.${fk}`);
            } else if (seenKeys.has(fk)) {
              errors.push(`插件 ${pluginId} 授权字段 key 重复: ${mid}.${fk}`);
            } else {
              seenKeys.add(fk);
            }
            if (!isAllowedAuthEnvName(fenv)) {
              errors.push(`插件 ${pluginId} 授权字段环境变量名无效或受限: ${mid}.${fk} (${fenv})`);
            }
            const flabel = String(f?.label || "").trim();
            if (!flabel || Buffer.byteLength(flabel, "utf8") > 80) {
              errors.push(`插件 ${pluginId} 授权字段 label 不能为空且不超过 80 字节: ${mid}.${fk}`);
            }
          }
        }
      }
      if (mtype === "token" && (!Array.isArray(m?.fields) || m.fields.length === 0)) {
        errors.push(`插件 ${pluginId} token 授权方式 ${mid} 至少需声明 1 个字段`);
      }
      if (mtype === "cli_session") {
        const cli = m?.cli;
        const provider = String(cli?.provider || "").trim().toLowerCase();
        const policy = ALLOWED_CLI_AUTH_PROVIDERS[provider];
        if (!cli || !policy) {
          errors.push(`插件 ${pluginId} cli_session 方式 ${mid} provider 不在白名单内: ${cli?.provider}`);
        } else {
          if (cli.binary !== undefined && String(cli.binary).trim() !== "" && !policy.binaries.includes(String(cli.binary).trim())) {
            errors.push(`插件 ${pluginId} cli_session 方式 ${mid} binary 不在白名单内: ${cli.binary}`);
          }
          if (cli.loginArgs !== undefined) {
            if (!Array.isArray(cli.loginArgs)) {
              errors.push(`插件 ${pluginId} cli_session 方式 ${mid} loginArgs 必须是数组`);
            } else if (cli.loginArgs.length > 0) {
              const norm = cli.loginArgs.map((x) => String(x || "").trim());
              const ok = policy.args.some((cand) => cand.length === norm.length && cand.every((v, idx) => v === norm[idx]));
              if (!ok) {
                errors.push(`插件 ${pluginId} cli_session 方式 ${mid} loginArgs 不在安全白名单内: ${JSON.stringify(norm)}`);
              }
            }
          }
          if (cli.targetEnv !== undefined && String(cli.targetEnv).trim() !== "" && !isAllowedAuthEnvName(cli.targetEnv)) {
            errors.push(`插件 ${pluginId} cli_session 方式 ${mid} targetEnv 无效或受限: ${cli.targetEnv}`);
          }
        }
      }
      if (mtype === "oauth2") {
        const o = m?.oauth2;
        if (!o || typeof o !== "object") {
          errors.push(`插件 ${pluginId} oauth2 方式 ${mid} 缺少 oauth2 配置`);
        } else {
          if (!isSafeHttpsAuthUrl(o.authUrl)) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} authUrl 必须是安全的 https:// 地址: ${o.authUrl}`);
          }
          if (!isSafeHttpsAuthUrl(o.tokenUrl)) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} tokenUrl 必须是安全的 https:// 地址: ${o.tokenUrl}`);
          }
          if (o.tokenAuthMethod !== undefined && !["", "body", "basic"].includes(String(o.tokenAuthMethod).trim().toLowerCase())) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} tokenAuthMethod 无效: ${o.tokenAuthMethod}`);
          }
          if (o.tokenContentType !== undefined && !["", "form", "json"].includes(String(o.tokenContentType).trim().toLowerCase())) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} tokenContentType 无效: ${o.tokenContentType}`);
          }
          if (o.scopeSeparator !== undefined && !["", " ", ","].includes(String(o.scopeSeparator))) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} scopeSeparator 无效: ${JSON.stringify(o.scopeSeparator)}`);
          }
          if (o.redirectPort !== undefined && o.redirectPort !== 0 && (!Number.isInteger(o.redirectPort) || o.redirectPort < 1024 || o.redirectPort > 65535)) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} redirectPort 须在 1024~65535 之间: ${o.redirectPort}`);
          }
          if (!isAllowedAuthEnvName(o.accessTokenEnv)) {
            errors.push(`插件 ${pluginId} oauth2 方式 ${mid} accessTokenEnv 无效或受限: ${o.accessTokenEnv}`);
          }
          for (const optKey of ["refreshTokenEnv", "clientIdEnv", "clientSecretEnv"]) {
            if (o[optKey] !== undefined && String(o[optKey]).trim() !== "" && !isAllowedAuthEnvName(o[optKey])) {
              errors.push(`插件 ${pluginId} oauth2 方式 ${mid} ${optKey} 无效或受限: ${o[optKey]}`);
            }
          }
        }
      }
    }
    if (auth.defaultMethod !== undefined && String(auth.defaultMethod).trim() !== "" && !seenMethods.has(String(auth.defaultMethod).trim())) {
      errors.push(`插件 ${pluginId} auth.defaultMethod 未匹配任何已声明方式: ${auth.defaultMethod}`);
    }
  }
  const actualReg = Array.isArray(registryAuthMethods) ? registryAuthMethods.map((x) => String(x || "").trim()).filter(Boolean) : [];
  if (expectedMethods.length !== actualReg.length || expectedMethods.some((v, idx) => v !== actualReg[idx])) {
    errors.push(`插件 ${pluginId} registry.json authMethods (${JSON.stringify(actualReg)}) 与清单 auth.methods (${JSON.stringify(expectedMethods)}) 不一致`);
  }
}

function normalizeSlotLocation(raw) {
  switch (String(raw || "").trim().toLowerCase()) {
    case "conversation.composer.dock":
    case "composer.dock":
    case "conversation.input.dock":
      return "conversation.composer.dock";
    case "conversation.header.utilities":
    case "header.utilities":
    case "conversation.session.header.utilities":
      return "conversation.header.utilities";
    case "main":
      return "main";
    case "sidebar.nav":
    case "sidebar.panellist":
      return "sidebar.nav";
    case "right_panel":
    case "sidebar.right.pane.tab":
    case "sidebar.right":
      return "right_panel";
    case "conversation.starter":
    case "conversation.hero":
    case "starter":
      return "conversation.starter";
    case "conversation.message.footer":
    case "conversation.chat.assistant-actions":
    case "message.footer":
      return "conversation.message.footer";
    default:
      return "";
  }
}

function isValidSemverIdent(seg) {
  return /^[0-9A-Za-z-]+$/.test(seg);
}

function isValidSemverConstraintVersion(raw) {
  let trimmed = String(raw || "").trim();
  if (/^[vV]/.test(trimmed)) trimmed = trimmed.slice(1);
  if (!trimmed) return false;
  const plusIdx = trimmed.indexOf("+");
  let noBuild = trimmed;
  if (plusIdx >= 0) {
    const build = trimmed.slice(plusIdx + 1);
    if (!build || !build.split(".").every(isValidSemverIdent)) return false;
    noBuild = trimmed.slice(0, plusIdx);
  }
  const dashIdx = noBuild.indexOf("-");
  const core = dashIdx >= 0 ? noBuild.slice(0, dashIdx) : noBuild;
  if (dashIdx >= 0) {
    const pre = noBuild.slice(dashIdx + 1);
    if (!pre || !pre.split(".").every(isValidSemverIdent)) return false;
  }
  const segs = core.split(".");
  if (segs.length < 1 || segs.length > 3) return false;
  return segs.every((seg) => /^\d+$/.test(seg));
}

function isWildcardToken(seg) {
  return seg === "*" || seg === "x" || seg === "X";
}

function isValidReeveVersionConstraint(constraint) {
  const trimmed = String(constraint || "").trim();
  if (!trimmed) return false;
  if (isWildcardToken(trimmed)) return true;
  const orParts = trimmed.split("||");
  for (const rawGroup of orParts) {
    const normalized = rawGroup.trim().replaceAll(",", " ");
    if (!normalized) return false;
    const fields = normalized.split(/\s+/).filter(Boolean);
    const merged = [];
    for (let i = 0; i < fields.length; i++) {
      const tok = fields[i];
      if (["==", ">=", "<=", ">", "<", "=", "^", "~"].includes(tok) && i + 1 < fields.length) {
        merged.push(tok + fields[i + 1]);
        i++;
        continue;
      }
      merged.push(tok);
    }
    for (const tok of merged) {
      if (isWildcardToken(tok)) continue;
      let matchedOp = false;
      for (const op of [">=", "<=", "==", ">", "<", "=", "^", "~"]) {
        if (tok.startsWith(op)) {
          if (!isValidSemverConstraintVersion(tok.slice(op.length).trim())) return false;
          matchedOp = true;
          break;
        }
      }
      if (matchedOp) continue;
      let clean = tok.trim();
      if (/^[vV]/.test(clean)) clean = clean.slice(1);
      if (!clean.includes("-") && !clean.includes("+")) {
        const segs = clean.split(".");
        const wcIdx = segs.findIndex(isWildcardToken);
        if (wcIdx >= 0) {
          if (segs.length > 3) return false;
          if (!segs.slice(wcIdx).every(isWildcardToken)) return false;
          if (!segs.slice(0, wcIdx).every((s) => /^\d+$/.test(s))) return false;
          continue;
        }
      }
      if (!isValidSemverConstraintVersion(tok)) return false;
    }
  }
  return true;
}

function checkConfigActions(node, pluginId, slotId, depth = 0) {
  if (!node || typeof node !== "object" || depth > 12) return;
  if (node.action && typeof node.action === "object") {
    const t = String(node.action.type || "").trim().toLowerCase();
    if (t === "dispatch" || t === "call_tool") {
      errors.push(`插件 ${pluginId} (kind: config) 插槽 ${slotId} 不允许声明 ${t} 动作`);
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      checkConfigActions(child, pluginId, slotId, depth + 1);
    }
  }
}

// 1. 禁止残留敏感文件、符号链接或第三方依赖目录
const forbiddenDirs = ["node_modules"];
function walkCheckForbidden(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      errors.push(`发现禁止提交的符号链接: ${path.relative(root, full)}`);
      continue;
    }
    if (entry.isDirectory() && forbiddenDirs.includes(entry.name)) {
      errors.push(`发现禁止提交的目录: ${path.relative(root, full)}`);
      continue;
    }
    if (entry.isFile() && entry.name.startsWith(".env")) {
      errors.push(`发现禁止提交的环境文件: ${path.relative(root, full)}`);
    }
    if (entry.isDirectory()) {
      walkCheckForbidden(full);
    }
  }
}
walkCheckForbidden(root);

// 2. 校验 registry.json 与每个插件的 reeve.plugin.json
const registryPath = path.join(root, "registry.json");
const registeredDirs = new Set();
if (!fs.existsSync(registryPath)) {
  errors.push("缺少 registry.json");
} else {
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  } catch (err) {
    errors.push(`registry.json 解析失败: ${err.message}`);
  }

  if (registry) {
    if (registry.schemaVersion !== 1) {
      errors.push(`registry.json schemaVersion 应为 1，实际为 ${registry.schemaVersion}`);
    }
    if (!Array.isArray(registry.plugins) || registry.plugins.length === 0) {
      errors.push("registry.json plugins 必须为非空数组");
    } else {
      const seenIds = new Set();
      for (const item of registry.plugins) {
        if (!item.id || !item.name || !item.version || !item.path) {
          errors.push(`registry.json 插件条目缺少必填字段: ${JSON.stringify(item)}`);
          continue;
        }
        if (!PLUGIN_ID_RE.test(item.id)) {
          errors.push(`registry.json 插件 id 格式无效: ${item.id}`);
        }
        if (!SEMVER_RE.test(item.version)) {
          errors.push(`registry.json 插件 ${item.id} 版本号格式无效: ${item.version}`);
        }
        if (seenIds.has(item.id)) {
          errors.push(`registry.json 存在重复插件 ID: ${item.id}`);
        }
        seenIds.add(item.id);

        const pluginDir = path.resolve(root, item.path);
        if (!pluginDir.startsWith(root + path.sep) && pluginDir !== root) {
          errors.push(`插件 ${item.id} 路径越界: ${item.path}`);
          continue;
        }
        if (!fs.existsSync(pluginDir) || !fs.statSync(pluginDir).isDirectory()) {
          errors.push(`插件 ${item.id} 目录不存在: ${item.path}`);
          continue;
        }
        registeredDirs.add(pluginDir);

        const manifestPath = path.join(pluginDir, "reeve.plugin.json");
        if (!fs.existsSync(manifestPath)) {
          errors.push(`插件 ${item.id} 缺少 reeve.plugin.json`);
          continue;
        }
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          if (manifest.manifestVersion !== undefined && manifest.manifestVersion !== 1) {
            errors.push(`插件 ${item.id} manifestVersion 应为 1，实际为 ${manifest.manifestVersion}`);
          }
          if (manifest.contractVersion !== undefined) {
            if (!Number.isInteger(manifest.contractVersion) || manifest.contractVersion < 1 || manifest.contractVersion > HOST_PLUGIN_CONTRACT_VERSION) {
              errors.push(`插件 ${item.id} contractVersion 无效（须为 1..${HOST_PLUGIN_CONTRACT_VERSION}），实际为 ${manifest.contractVersion}`);
            }
          }
          if (item.contractVersion !== undefined) {
            if (!Number.isInteger(item.contractVersion) || item.contractVersion < 1 || item.contractVersion > HOST_PLUGIN_CONTRACT_VERSION) {
              errors.push(`插件 ${item.id} registry.json contractVersion 无效: ${item.contractVersion}`);
            } else if (manifest.contractVersion !== undefined && item.contractVersion !== manifest.contractVersion) {
              errors.push(`插件 ${item.id} registry.json contractVersion (${item.contractVersion}) 与清单 (${manifest.contractVersion}) 不一致`);
            }
          }
          if (item.sha256 !== undefined && String(item.sha256).trim() !== "" && !item.downloadUrl) {
            const expectedSha = String(item.sha256).trim().toLowerCase();
            if (!SHA256_HEX_RE.test(expectedSha)) {
              errors.push(`插件 ${item.id} registry.json sha256 必须是 64 位十六进制摘要: ${item.sha256}`);
            } else {
              const actualSha = computePluginDirSha256(pluginDir);
              if (actualSha !== expectedSha) {
                errors.push(`插件 ${item.id} 目录确定性 SHA-256 不一致：期望 ${expectedSha}，实际 ${actualSha}`);
              }
            }
          }
          if (manifest.id !== item.id) {
            errors.push(`插件 ${item.id} manifest.id 不一致: ${manifest.id}`);
          }
          if (manifest.version !== item.version) {
            errors.push(`插件 ${item.id} manifest.version (${manifest.version}) 与 registry.json (${item.version}) 不一致`);
          }
          const manifestKind = String(manifest.kind || "").trim();
          const registryKind = String(item.kind || "worker").trim();
          if (!ALLOWED_KINDS.has(manifestKind)) {
            errors.push(`插件 ${item.id} manifest.kind 无效: ${manifestKind}`);
          } else if (manifestKind !== registryKind) {
            errors.push(`插件 ${item.id} manifest.kind (${manifestKind}) 与 registry.json (${registryKind}) 不一致`);
          }

          const manifestReeveVer = manifest.engines && typeof manifest.engines.reeve === "string" ? manifest.engines.reeve.trim() : "";
          const registryReeveVer = typeof item.reeveVersion === "string" ? item.reeveVersion.trim() : "";
          if (!manifestReeveVer) {
            errors.push(`插件 ${item.id} reeve.plugin.json 缺少 engines.reeve 支持版本声明`);
          } else if (!isValidReeveVersionConstraint(manifestReeveVer)) {
            errors.push(`插件 ${item.id} engines.reeve 语法无效: ${manifestReeveVer}`);
          }
          if (!registryReeveVer) {
            errors.push(`插件 ${item.id} registry.json 缺少 reeveVersion 支持版本声明`);
          } else if (manifestReeveVer && registryReeveVer !== manifestReeveVer) {
            errors.push(`插件 ${item.id} engines.reeve (${manifestReeveVer}) 与 registry.json reeveVersion (${registryReeveVer}) 不一致`);
          }

          if (manifestKind === "worker") {
            const entry = String(manifest.entry || "").trim();
            if (!entry) {
              errors.push(`插件 ${item.id} (kind: worker) 缺少 entry 字段`);
            } else {
              const entryPath = path.resolve(pluginDir, entry);
              if (!entryPath.startsWith(pluginDir + path.sep) || !fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
                errors.push(`插件 ${item.id} 入口文件不存在或越界: ${entry}`);
              }
            }
            if (!Array.isArray(manifest.tools)) {
              errors.push(`插件 ${item.id} tools 必须是数组`);
            } else {
              if (manifest.tools.length > 100) {
                errors.push(`插件 ${item.id} 声明的工具数量超过 100 上限`);
              }
              const seenTools = new Set();
              for (const t of manifest.tools) {
                if (!t || !TOOL_NAME_RE.test(String(t.name || ""))) {
                  errors.push(`插件 ${item.id} 工具名格式无效: ${t?.name}`);
                } else if (seenTools.has(t.name)) {
                  errors.push(`插件 ${item.id} 工具名重复: ${t.name}`);
                } else {
                  seenTools.add(t.name);
                }
                if (!String(t?.description || "").trim()) {
                  errors.push(`插件 ${item.id} 工具缺少描述: ${t?.name}`);
                }
                if (t?.timeoutMs !== undefined && (!Number.isInteger(t.timeoutMs) || t.timeoutMs < 0 || t.timeoutMs > 600000)) {
                  errors.push(`插件 ${item.id} 工具 ${t?.name} timeoutMs 越界: ${t?.timeoutMs}`);
                }
              }
            }
          } else if (manifestKind === "config") {
            if (String(manifest.entry || "").trim() !== "") {
              errors.push(`插件 ${item.id} (kind: config) 不允许声明 entry`);
            }
            if (Array.isArray(manifest.tools) && manifest.tools.length > 0) {
              errors.push(`插件 ${item.id} (kind: config) 不允许声明代码 tools`);
            }
            const hasCap = (Array.isArray(manifest.skills) && manifest.skills.length > 0) ||
              (Array.isArray(manifest.slots) && manifest.slots.length > 0) ||
              (Array.isArray(manifest.mcpServers) && manifest.mcpServers.length > 0);
            if (!hasCap) {
              errors.push(`插件 ${item.id} (kind: config) 至少需声明 skills、slots 或 mcpServers 之一`);
            }
          } else if (manifestKind === "theme") {
            if (!Array.isArray(manifest.themes) || manifest.themes.length < 1 || manifest.themes.length > 20) {
              errors.push(`主题插件 ${item.id} themes 必须包含 1~20 套主题`);
            } else {
              for (const th of manifest.themes) {
                if (!th?.id || !th?.name) {
                  errors.push(`主题插件 ${item.id} 存在缺少 id 或 name 的主题项`);
                }
                for (const mode of ["light", "dark"]) {
                  const pal = th?.[mode];
                  if (!pal || typeof pal !== "object" || !pal.background || !pal.text) {
                    errors.push(`主题插件 ${item.id} (${th?.id}) 的 ${mode} 色板缺少 background 或 text`);
                    continue;
                  }
                  for (const [tk, val] of Object.entries(pal)) {
                    if (typeof val !== "string" || !HEX_COLOR_RE.test(val)) {
                      errors.push(`主题插件 ${item.id} (${th?.id}) ${mode}.${tk} 色值无效: ${val}`);
                    }
                  }
                }
              }
            }
          } else if (manifestKind === "genui-style") {
            if (!Array.isArray(manifest.styles) || manifest.styles.length < 1 || manifest.styles.length > 20) {
              errors.push(`生成式 UI 风格插件 ${item.id} styles 必须包含 1~20 套风格`);
            }
          }

          if (typeof manifest.icon === "string" && manifest.icon.trim() !== "") {
            const iconRel = manifest.icon.trim();
            const ext = path.extname(iconRel).toLowerCase();
            const iconPath = path.resolve(pluginDir, iconRel);
            if (!iconPath.startsWith(pluginDir + path.sep) || !fs.existsSync(iconPath) || !fs.statSync(iconPath).isFile()) {
              errors.push(`插件 ${item.id} 图标文件不存在或越界: ${iconRel}`);
            } else {
              const sz = fs.statSync(iconPath).size;
              if (ext === ".svg" && sz > MAX_SVG_BYTES) {
                errors.push(`插件 ${item.id} SVG 图标超过 256 KiB 上限: ${iconRel}`);
              } else if (ICON_IMAGE_EXTS.has(ext) && sz > MAX_IMAGE_ICON_BYTES) {
                errors.push(`插件 ${item.id} 位图图标超过 512 KiB 上限: ${iconRel}`);
              } else if (ext !== ".svg" && !ICON_IMAGE_EXTS.has(ext)) {
                errors.push(`插件 ${item.id} 图标扩展名不受支持: ${iconRel}`);
              }
            }
          }

          validatePluginLocales(pluginDir, manifest, item.id);
          validateRegistryItemStep3Fields(item, manifest, manifestKind);

          if (manifestKind === "worker" || manifestKind === "config") {
            validateManifestAuth(manifest.auth, item.id, item.authMethods);
            validateManifestConfigSchema(manifest.configSchema, item.id);
            validatePluginPreviews(pluginDir, manifest, item.id);
            validatePluginDependencies(manifest, item.id);
            if (Array.isArray(manifest.slots)) {
              if (manifest.slots.length > 20) {
                errors.push(`插件 ${item.id} 声明的 slots 超过 20 个上限`);
              }
              const seenSlots = new Set();
              for (const s of manifest.slots) {
                const sid = String(s?.id || "").trim();
                const loc = normalizeSlotLocation(s?.slot);
                if (!SLOT_ID_RE.test(sid)) {
                  errors.push(`插件 ${item.id} 插槽 id 无效: ${sid}`);
                }
                if (!loc) {
                  errors.push(`插件 ${item.id} 插槽 ${sid} 位置不受支持: ${s?.slot}`);
                }
                const uniqKey = `${loc}:${sid}`;
                if (seenSlots.has(uniqKey)) {
                  errors.push(`插件 ${item.id} 同一位置存在重复插槽 id: ${uniqKey}`);
                }
                seenSlots.add(uniqKey);
                if (!String(s?.title || "").trim()) {
                  errors.push(`插件 ${item.id} 插槽 ${sid} 缺少 title`);
                }
                if (s?.refreshIntervalMs !== undefined && s.refreshIntervalMs !== 0 &&
                  (!Number.isInteger(s.refreshIntervalMs) || s.refreshIntervalMs < 1000 || s.refreshIntervalMs > 600000)) {
                  errors.push(`插件 ${item.id} 插槽 ${sid} refreshIntervalMs 越界: ${s.refreshIntervalMs}`);
                }
                if (manifestKind === "config") {
                  if (!s?.view && !s?.action) {
                    errors.push(`插件 ${item.id} (kind: config) 插槽 ${sid} 必须声明静态 view 或 action`);
                  }
                  if (s?.action) {
                    const actType = String(s.action.type || "").trim().toLowerCase();
                    if (actType === "dispatch" || actType === "call_tool") {
                      errors.push(`插件 ${item.id} (kind: config) 插槽 ${sid} 不允许声明 ${actType} 动作`);
                    }
                  }
                  if (s?.view) {
                    checkConfigActions(s.view, item.id, sid);
                  }
                }
              }
            }

            if (Array.isArray(manifest.skills)) {
              if (manifest.skills.length > 50) {
                errors.push(`插件 ${item.id} 内置 skills 超过 50 个上限`);
              }
              const seenSkills = new Set();
              for (const sk of manifest.skills) {
                const name = String(sk?.name || "").trim();
                if (!name) {
                  errors.push(`插件 ${item.id} 存在缺少 name 的内置技能`);
                } else {
                  const key = name.toLowerCase();
                  if (seenSkills.has(key)) {
                    errors.push(`插件 ${item.id} 存在重复内置技能名: ${name}`);
                  }
                  seenSkills.add(key);
                }
                if (!String(sk?.content || "").trim()) {
                  errors.push(`插件 ${item.id} 内置技能 ${name} 缺少 content`);
                }
              }
            }
          }
        } catch (err) {
          errors.push(`插件 ${item.id} reeve.plugin.json 解析失败: ${err.message}`);
        }
      }

      // 校验是否存在未登记到 registry.json 的游离插件目录
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const dirPath = path.join(root, entry.name);
        if (fs.existsSync(path.join(dirPath, "reeve.plugin.json")) && !registeredDirs.has(dirPath)) {
          errors.push(`发现未登记到 registry.json 的插件目录: ${entry.name}`);
        }
      }
      console.log(`已校验 ${registry.plugins.length} 个插件清单与市场索引字段。`);
    }
  }
}

// 3. 校验所有 Markdown 本地相对链接（禁止越界与死链）
const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
const srcRe = /<(?:img|source)\s+[^>]*?(?:src|srcset)="([^"]+)"/g;

function walkMarkdown(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(full);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      const rawText = fs.readFileSync(full, "utf8");
      const stripped = rawText.replace(/```[\s\S]*?```/g, "");
      const targets = [];
      for (const m of stripped.matchAll(linkRe)) targets.push(m[1]);
      for (const m of stripped.matchAll(srcRe)) targets.push(m[1]);

      for (const rawTarget of targets) {
        const target = rawTarget.trim().split(/\s+/)[0];
        if (!target || target.startsWith("http://") || target.startsWith("https://") || target.startsWith("mailto:") || target.startsWith("#")) {
          continue;
        }
        const relPart = target.split("#")[0];
        if (!relPart) continue;
        const resolved = path.resolve(path.dirname(full), relPart);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          errors.push(`${path.relative(root, full)} -> 越界链接: ${rawTarget}`);
          continue;
        }
        if (!fs.existsSync(resolved)) {
          errors.push(`${path.relative(root, full)} -> 缺失目标: ${rawTarget}`);
        }
      }
    }
  }
}
walkMarkdown(root);

if (errors.length > 0) {
  console.error("校验失败：");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("所有插件清单、市场索引与 Markdown 相对链接校验通过！");
