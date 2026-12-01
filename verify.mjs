#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const errors = [];

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,59}$/;
const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const ALLOWED_KINDS = new Set(["worker", "config", "theme", "genui-style"]);
const ICON_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const MAX_SVG_BYTES = 256 * 1024;
const MAX_IMAGE_ICON_BYTES = 512 * 1024;
const AUTH_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const AUTH_ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ALLOWED_AUTH_TYPES = new Set(["cli_session", "oauth2", "token"]);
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

          if (manifestKind === "worker" || manifestKind === "config") {
            validateManifestAuth(manifest.auth, item.id, item.authMethods);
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
