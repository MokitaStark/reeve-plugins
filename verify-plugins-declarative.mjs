// 声明式扩展（theme / genui-style / aide-avatar）严格字段与色板校验模块。
// 与 Go 后端 plugin_dev.go 和 service/aide_avatars.go 保持同源白名单。

export const ALLOWED_THEME_PALETTE_TOKENS = new Set([
  "background", "gradientFrom", "gradientTo", "ambientGlow", "ambientGlowSecondary",
  "text", "surface", "surfaceHover", "surfacePressed", "border", "textMuted",
  "accent", "accentHover", "accentPressed", "accentText", "focus", "selection",
  "success", "warning", "danger",
]);

const ALLOWED_GENUI_STYLE_TOKEN_KEYS = new Set([
  "cardRadius", "blockRadius", "controlRadius", "badgeRadius", "borderWidth",
  "tableStriped", "monoEmphasis",
  "chartBarRadius", "chartAreaOpacity", "density", "shadow", "chartCurve", "recommendStyle",
]);

const GENUI_STYLE_TOKEN_RANGES = {
  cardRadius: [0, 28],
  blockRadius: [0, 28],
  controlRadius: [0, 999],
  badgeRadius: [0, 999],
  borderWidth: [0, 4],
  chartBarRadius: [0, 16],
  chartAreaOpacity: [0, 1],
};

const ALLOWED_GENUI_PALETTE_KEYS = new Set([
  "cardBg", "cardBorder", "subSurfaceBg", "subSurfaceBorder",
  "accent", "primaryBg", "primaryText", "mutedText",
  "badgeBg", "badgeText", "tableHeaderBg", "tableStripeBg", "chartColors",
]);

const AIDE_AVATAR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ALLOWED_AIDE_AVATAR_TOP_KEYS = new Set([
  "manifestVersion", "contractVersion", "id", "name", "version", "kind",
  "description", "author", "icon", "engines", "avatars",
]);
const ALLOWED_AIDE_AVATAR_ITEM_KEYS = new Set([
  "id", "name", "defaultShape", "pokeLines", "palettes", "anatomy",
]);
const REQ_AVATAR_COLORS = [
  "bg", "outline", "body", "belly", "head", "muzzle", "paw", "pawTip", "eye", "accent",
];
const OPT_AVATAR_COLORS = new Set([
  "marking", "earInner", "accessory", "blush", "desk", "laptopBody", "screenGlow", "propInk",
]);

export function validateThemeManifest(manifest, pluginId, hexColorRe, errors) {
  if (!Array.isArray(manifest.themes) || manifest.themes.length < 1 || manifest.themes.length > 20) {
    errors.push(`主题插件 ${pluginId} themes 必须包含 1~20 套主题`);
    return;
  }
  for (const th of manifest.themes) {
    if (!th?.id || !th?.name) {
      errors.push(`主题插件 ${pluginId} 存在缺少 id 或 name 的主题项`);
    }
    for (const mode of ["light", "dark"]) {
      const pal = th?.[mode];
      if (!pal || typeof pal !== "object" || !pal.background || !pal.text) {
        errors.push(`主题插件 ${pluginId} (${th?.id}) 的 ${mode} 色板缺少 background 或 text`);
        continue;
      }
      for (const [tk, val] of Object.entries(pal)) {
        if (!ALLOWED_THEME_PALETTE_TOKENS.has(tk)) {
          errors.push(`主题插件 ${pluginId} (${th?.id}) ${mode} 存在未知令牌: ${tk}`);
        }
        if (typeof val !== "string" || !hexColorRe.test(val)) {
          errors.push(`主题插件 ${pluginId} (${th?.id}) ${mode}.${tk} 色值无效: ${val}`);
        }
      }
    }
  }
}

export function validateGenUIStyleManifest(manifest, pluginId, pluginIdRe, hexColorRe, errors) {
  if (!Array.isArray(manifest.styles) || manifest.styles.length < 1 || manifest.styles.length > 20) {
    errors.push(`生成式 UI 风格插件 ${pluginId} styles 必须包含 1~20 套风格`);
    return;
  }
  const seenStyles = new Set();
  for (const st of manifest.styles) {
    const sid = String(st?.id || "").trim();
    const sname = String(st?.name || "").trim();
    if (!pluginIdRe.test(sid) || seenStyles.has(sid) || !sname || Buffer.byteLength(sname, "utf8") > 120) {
      errors.push(`生成式 UI 风格插件 ${pluginId} 存在无效或重复风格项: ${sid}`);
      continue;
    }
    seenStyles.add(sid);
    if (st.tokens && typeof st.tokens === "object") {
      for (const [tk, val] of Object.entries(st.tokens)) {
        if (!ALLOWED_GENUI_STYLE_TOKEN_KEYS.has(tk)) {
          errors.push(`风格 ${pluginId}/${sid} 存在未知 token 字段: ${tk}`);
          continue;
        }
        if (tk in GENUI_STYLE_TOKEN_RANGES) {
          const [min, max] = GENUI_STYLE_TOKEN_RANGES[tk];
          if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
            errors.push(`风格 ${pluginId}/${sid} token ${tk} 超出允许范围 [${min}, ${max}]: ${val}`);
          }
        } else if (tk === "tableStriped" || tk === "monoEmphasis") {
          if (typeof val !== "boolean") {
            errors.push(`风格 ${pluginId}/${sid} token ${tk} 必须为布尔值`);
          }
        } else if (tk === "density" && !["", "compact", "normal", "relaxed"].includes(String(val))) {
          errors.push(`风格 ${pluginId}/${sid} density 仅支持 compact/normal/relaxed: ${val}`);
        } else if (tk === "shadow" && !["", "none", "subtle", "elevated"].includes(String(val))) {
          errors.push(`风格 ${pluginId}/${sid} shadow 仅支持 none/subtle/elevated: ${val}`);
        } else if (tk === "chartCurve" && !["", "monotone", "linear"].includes(String(val))) {
          errors.push(`风格 ${pluginId}/${sid} chartCurve 仅支持 monotone/linear: ${val}`);
        } else if (tk === "recommendStyle" && !["", "top_bar", "border", "filled"].includes(String(val))) {
          errors.push(`风格 ${pluginId}/${sid} recommendStyle 仅支持 top_bar/border/filled: ${val}`);
        }
      }
    }
    for (const mode of ["light", "dark"]) {
      const pal = st?.[mode];
      if (!pal || typeof pal !== "object") continue;
      for (const [pk, val] of Object.entries(pal)) {
        if (!ALLOWED_GENUI_PALETTE_KEYS.has(pk)) {
          errors.push(`风格 ${pluginId}/${sid} ${mode} 存在未知色板字段: ${pk}`);
        } else if (pk === "chartColors") {
          if (!Array.isArray(val) || val.length > 8 || val.some((c) => typeof c !== "string" || !hexColorRe.test(c))) {
            errors.push(`风格 ${pluginId}/${sid} ${mode}.chartColors 最多 8 项且须为合法十六进制色值`);
          }
        } else if (val !== "" && (typeof val !== "string" || !hexColorRe.test(val))) {
          errors.push(`风格 ${pluginId}/${sid} ${mode}.${pk} 色值无效: ${val}`);
        }
      }
    }
  }
}

export function validateAideAvatarManifest(manifest, pluginId, hexColorRe, errors) {
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_AIDE_AVATAR_TOP_KEYS.has(key)) {
      errors.push(`自定义形象插件 ${pluginId} 存在未知顶层字段: ${key}`);
    }
  }
  if (!Array.isArray(manifest.avatars) || manifest.avatars.length < 1 || manifest.avatars.length > 12) {
    errors.push(`自定义形象插件 ${pluginId} avatars 必须包含 1~12 套形象定义`);
    return;
  }
  const seenAv = new Set();
  for (const av of manifest.avatars) {
    if (!av || typeof av !== "object") {
      errors.push(`自定义形象插件 ${pluginId} 存在无效 avatar 项`);
      continue;
    }
    for (const k of Object.keys(av)) {
      if (!ALLOWED_AIDE_AVATAR_ITEM_KEYS.has(k)) {
        errors.push(`自定义形象插件 ${pluginId} (${av?.id}) 存在未知字段: ${k}`);
      }
    }
    const avId = String(av.id || "").trim().toLowerCase();
    const avName = String(av.name || "").trim();
    if (!AIDE_AVATAR_ID_RE.test(avId) || seenAv.has(avId) || !avName || Array.from(avName).length > 60) {
      errors.push(`自定义形象插件 ${pluginId} 存在无效或重复形象 id/name: ${av?.id}`);
      continue;
    }
    seenAv.add(avId);
    const shape = String(av.defaultShape || "").trim().toLowerCase();
    if (shape && shape !== "squircle" && shape !== "circle") {
      errors.push(`自定义形象 ${pluginId}/${avId} defaultShape 仅支持 squircle 或 circle: ${av.defaultShape}`);
    }
    if (!Array.isArray(av.pokeLines) || av.pokeLines.length < 2 || av.pokeLines.length > 8) {
      errors.push(`自定义形象 ${pluginId}/${avId} pokeLines 必须包含 2~8 条台词`);
    } else {
      for (const line of av.pokeLines) {
        const t = String(line || "").trim();
        if (!t || Array.from(t).length > 160) {
          errors.push(`自定义形象 ${pluginId}/${avId} 存在空或超长（>160 字）台词`);
        }
      }
    }
    for (const mode of ["pastel", "ink", "night"]) {
      const pal = av?.palettes?.[mode];
      if (!pal || typeof pal !== "object") {
        errors.push(`自定义形象 ${pluginId}/${avId} 缺少 palettes.${mode}`);
        continue;
      }
      const blushStyle = String(pal.blushStyle || "").trim().toLowerCase();
      if (blushStyle && blushStyle !== "hatch" && blushStyle !== "oval") {
        errors.push(`自定义形象 ${pluginId}/${avId} palettes.${mode}.blushStyle 仅支持 hatch 或 oval`);
      }
      if (pal.outlineScale !== undefined && pal.outlineScale !== 0 && (typeof pal.outlineScale !== "number" || pal.outlineScale < 0.5 || pal.outlineScale > 1.3)) {
        errors.push(`自定义形象 ${pluginId}/${avId} palettes.${mode}.outlineScale 需在 [0.5, 1.3] 之间`);
      }
      for (const rk of REQ_AVATAR_COLORS) {
        if (typeof pal[rk] !== "string" || !hexColorRe.test(pal[rk].trim())) {
          errors.push(`自定义形象 ${pluginId}/${avId} palettes.${mode} 缺少有效颜色: ${rk}`);
        }
      }
      for (const [ck, cv] of Object.entries(pal)) {
        if (ck === "blushStyle" || ck === "outlineScale" || REQ_AVATAR_COLORS.includes(ck)) continue;
        if (!OPT_AVATAR_COLORS.has(ck)) {
          errors.push(`自定义形象 ${pluginId}/${avId} palettes.${mode} 存在未知字段: ${ck}`);
        } else if (cv !== "" && (typeof cv !== "string" || !hexColorRe.test(cv))) {
          errors.push(`自定义形象 ${pluginId}/${avId} palettes.${mode}.${ck} 色值无效: ${cv}`);
        }
      }
    }
  }
}
