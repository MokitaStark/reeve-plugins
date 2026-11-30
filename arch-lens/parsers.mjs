export function stripCStyleComments(source) {
  const text = String(source || '');
  let out = '';
  let i = 0;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      const prev = i > 0 ? text[i - 1] : '';
      if (prev !== ':') {
        while (i < text.length && text[i] !== '\n') {
          out += ' ';
          i += 1;
        }
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

export function stripPythonCommentsAndDocstrings(source) {
  const text = String(source || '');
  let out = '';
  let i = 0;
  let quote = '';

  while (i < text.length) {
    const ch = text[i];
    const tri = text.slice(i, i + 3);

    if (quote) {
      if (quote.length === 3) {
        if (tri === quote) {
          out += '   ';
          quote = '';
          i += 3;
          continue;
        }
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
        continue;
      }
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote || ch === '\n') {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (tri === '"""' || tri === "'''") {
      quote = tri;
      out += '   ';
      i += 3;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

export function extractScriptBlocksForSfc(source) {
  const blocks = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(source)) !== null) {
    blocks.push(m[1]);
  }
  return blocks.length > 0 ? blocks.join('\n') : '';
}

export function extractJsTsImports(source, ext) {
  const raw = ext === '.vue' || ext === '.svelte' ? extractScriptBlocksForSfc(source) : source;
  if (!raw) return [];
  const cleaned = stripCStyleComments(raw);
  const specs = new Map();

  const record = (specifier, typeOnly) => {
    const s = String(specifier || '').trim();
    if (!s) return;
    const prev = specs.get(s);
    if (prev === undefined) {
      specs.set(s, { specifier: s, typeOnly: Boolean(typeOnly) });
    } else if (prev.typeOnly && !typeOnly) {
      // 只要有一处非 type-only 运行时导入，就标记为运行时依赖
      prev.typeOnly = false;
    }
  };

  // import [type] <clause> from 'spec'（精确匹配各种 ESM 语法，兼容无分号风格且不跨语句）
  const importFromRe =
    /\bimport\s+(type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^};=]*\})|\*\s+as\s+[A-Za-z_$][\w$]*|\{[^};=]*\}|[A-Za-z_$][\w$]*)\s+from\s*['"]([^'"\r\n]+)['"]/g;
  let m;
  while ((m = importFromRe.exec(cleaned)) !== null) {
    let typeOnly = Boolean(m[1]);
    if (!typeOnly) {
      const braceMatch = m[0].match(/\{([^}]*)\}/);
      const hasDefaultImport = /^import\s+[A-Za-z_$][\w$]*\s*,/.test(m[0]);
      if (braceMatch && !hasDefaultImport) {
        const items = braceMatch[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
          typeOnly = true;
        }
      }
    }
    record(m[2], typeOnly);
  }

  // export [type] * [as ns] from 'spec' / export [type] { ... } from 'spec'
  const exportFromRe =
    /\bexport\s+(type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^};=]*\})\s*from\s*['"]([^'"\r\n]+)['"]/g;
  while ((m = exportFromRe.exec(cleaned)) !== null) {
    record(m[2], Boolean(m[1]));
  }

  // 副作用导入：import 'spec'
  const sideEffectRe = /(?:^|[;\n])\s*import\s*['"]([^'"\r\n]+)['"]/g;
  while ((m = sideEffectRe.exec(cleaned)) !== null) {
    record(m[1], false);
  }

  // require('spec') 与动态 import('spec')
  const callRe = /\b(?:require|import)\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g;
  while ((m = callRe.exec(cleaned)) !== null) {
    record(m[1], false);
  }

  return [...specs.values()];
}

export function extractGoImports(source) {
  const cleaned = stripCStyleComments(source);
  const imports = new Set();

  // import ( ... )
  const blockRe = /\bimport\s*\(([\s\S]*?)\)/g;
  let m;
  while ((m = blockRe.exec(cleaned)) !== null) {
    const body = m[1];
    const strRe = /"([^"\r\n]+)"/g;
    let sm;
    while ((sm = strRe.exec(body)) !== null) {
      imports.add(sm[1].trim());
    }
  }

  // 单行 import [alias] "pkg"
  const singleRe = /(?:^|\n)\s*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"\r\n]+)"/g;
  while ((m = singleRe.exec(cleaned)) !== null) {
    imports.add(m[1].trim());
  }

  return [...imports];
}

export function extractPythonImports(source) {
  const cleaned = stripPythonCommentsAndDocstrings(source);
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  const results = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const fromMatch = trimmed.match(/^from\s+(\.{0,5})([A-Za-z0-9_.]*)\s+import\s+(.+)$/);
    if (fromMatch) {
      const dots = fromMatch[1] || '';
      const mod = fromMatch[2] || '';
      const importedNames = fromMatch[3]
        .replace(/[()]/g, '')
        .split(',')
        .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
        .filter((name) => name && name !== '*');
      results.push({ kind: 'from', dots, module: mod, names: importedNames });
      continue;
    }

    const importMatch = trimmed.match(/^import\s+(.+)$/);
    if (importMatch) {
      const mods = importMatch[1]
        .split(',')
        .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      for (const mod of mods) {
        results.push({ kind: 'import', dots: '', module: mod, names: [] });
      }
    }
  }

  return results;
}

export function extractRustImports(source) {
  const cleaned = stripCStyleComments(source);
  const results = [];

  // 外部模块声明：mod foo;（排除内联 mod foo { ... }）
  const modRe = /\b(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
  let m;
  while ((m = modRe.exec(cleaned)) !== null) {
    results.push({ kind: 'mod', target: m[1] });
  }

  // use crate::foo::bar
  const useRe = /\buse\s+crate::([A-Za-z0-9_:]+)/g;
  while ((m = useRe.exec(cleaned)) !== null) {
    results.push({ kind: 'crate', target: m[1] });
  }

  return results;
}

