#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname));
const errors = [];

// 1. 禁止残留敏感文件或第三方依赖目录
const forbiddenDirs = ["node_modules"];
function walkCheckForbidden(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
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

        const manifestPath = path.join(pluginDir, "reeve.plugin.json");
        if (!fs.existsSync(manifestPath)) {
          errors.push(`插件 ${item.id} 缺少 reeve.plugin.json`);
          continue;
        }
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          if (manifest.id !== item.id) {
            errors.push(`插件 ${item.id} manifest.id 不一致: ${manifest.id}`);
          }
          if (manifest.version !== item.version) {
            errors.push(`插件 ${item.id} manifest.version (${manifest.version}) 与 registry.json (${item.version}) 不一致`);
          }
          const manifestReeveVer = manifest.engines && typeof manifest.engines.reeve === "string" ? manifest.engines.reeve.trim() : "";
          const registryReeveVer = typeof item.reeveVersion === "string" ? item.reeveVersion.trim() : "";
          if (!manifestReeveVer) {
            errors.push(`插件 ${item.id} reeve.plugin.json 缺少 engines.reeve 支持版本声明`);
          }
          if (registryReeveVer && manifestReeveVer && registryReeveVer !== manifestReeveVer) {
            errors.push(`插件 ${item.id} engines.reeve (${manifestReeveVer}) 与 registry.json reeveVersion (${registryReeveVer}) 不一致`);
          }
        } catch (err) {
          errors.push(`插件 ${item.id} reeve.plugin.json 解析失败: ${err.message}`);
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
