import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const BUILTIN_ENV_VARS = new Set([
  'NODE_ENV',
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'CI',
  'TZ',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'DEBUG',
  'MODE',
  'DEV',
  'PROD',
  'SSR',
  'BASE_URL',
  'GOPATH',
  'GOROOT',
  'GOOS',
  'GOARCH',
  'CARGO_MANIFEST_DIR',
  'CARGO_PKG_VERSION',
  'CARGO_PKG_NAME',
  'PYTHONPATH',
  'VIRTUAL_ENV',
  'npm_package_version',
  'npm_lifecycle_event',
]);
const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-].+|change[_-]?me.*|replace[_-]?me.*|todo.*|fixme.*|xxx+|placeholder.*|example.*|sample.*|dummy.*|mock.*|test[_-]?only.*|<[^>]+>|\$\{[^}]+\}|put[_-].+[_-]here|insert[_-].+|sk-xxx+|ghp_xxx+|akiaxxx+|0{8,}|12345678\d*)$/i;

const ENV_KEY_VALID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function shannonEntropy(raw) {
  const s = String(raw || '');
  if (!s) return 0;
  const freq = new Map();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return Math.round(entropy * 1000) / 1000;
}

export function countCharClasses(str) {
  let classes = 0;
  if (/[a-z]/.test(str)) classes += 1;
  if (/[A-Z]/.test(str)) classes += 1;
  if (/[0-9]/.test(str)) classes += 1;
  if (/[^A-Za-z0-9]/.test(str)) classes += 1;
  return classes;
}

export function isLikelyPlaceholder(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return true;
  if (PLACEHOLDER_VALUE_RE.test(s)) return true;
  if (/^(?:replace|your|changeme|example|dummy|sample|placeholder|fake|mock|test)[_-]/i.test(s)) {
    return true;
  }
  if (/^[xX*#._-]{4,}$/.test(s)) return true;
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$/i.test(s)) return true;
  return false;
}

export function maskSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '[REDACTED]';
  if (s.includes('BEGIN') && s.includes('PRIVATE KEY')) {
    return '[REDACTED_PRIVATE_KEY]';
  }
  if (s.length <= 12) {
    return '[REDACTED]';
  }
  const head = s.slice(0, 4);
  const tail = s.slice(-2);
  if (head.length + tail.length >= s.length * 0.45) {
    return '[REDACTED]';
  }
  return `${head}****...****${tail}`;
}

export function maskLineWithSecret(line, rawMatch, masked) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return '';
  let safe = rawMatch ? trimmed.split(rawMatch).join(masked) : trimmed;
  // 全行多规则二次遮蔽：防止同一行包含多个不同密钥时通过 linePreview 泄露其余密钥
  for (const rule of SECRET_RULES) {
    const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`;
    const re = new RegExp(rule.regex.source, flags);
    safe = safe.replace(re, (...args) => {
      const full = args[0];
      if (rule.extractSecretGroup && typeof args[rule.extractSecretGroup] === 'string') {
        const core = args[rule.extractSecretGroup];
        if (isLikelyPlaceholder(core) || core.includes('${')) return full;
        return full.replace(core, '[REDACTED]');
      }
      if (isLikelyPlaceholder(full)) return full;
      return maskSecretValue(full);
    });
  }
  const assignRe = new RegExp(HIGH_ENTROPY_ASSIGN_RE.source, 'gi');
  safe = safe.replace(assignRe, (full, _keyName, _quote, literal) => {
    const trimmedLit = String(literal || '').trim();
    if (isLikelyPlaceholder(trimmedLit) || trimmedLit.includes('${')) return full;
    if (shannonEntropy(trimmedLit) < 3.6 || countCharClasses(trimmedLit) < 2) return full;
    return full.replace(literal, maskSecretValue(trimmedLit));
  });
  safe = safe.replace(
    /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    '$1[REDACTED]$3',
  );
  safe = safe.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  return safe.length > 140 ? `${safe.slice(0, 137)}...` : safe;
}


export function isProbablyBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function readTextFileSafe(filePath) {
  const st = await stat(filePath);
  if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
  const buf = await readFile(filePath);
  if (isProbablyBinaryBuffer(buf)) return null;
  return buf.toString('utf8');
}

function stripCommentsPreserveLines(source, ext) {
  const text = String(source || '');
  const hashCommentExts = new Set(['.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.ini', '.conf', '.cfg', '.properties', '.tf', '.tfvars']);
  const useHash = hashCommentExts.has(ext);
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

    if (ch === '\'' || ch === '"' || (!useHash && ch === '`')) {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (useHash && ch === '#') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (!useHash && ch === '/' && next === '*') {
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

    if (!useHash && ch === '/' && next === '/') {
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

function detectEcosystem(ext, fileName) {
  if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte'].includes(ext)) {
    return 'js-ts';
  }
  if (ext === '.go') return 'go';
  if (ext === '.py') return 'python';
  if (ext === '.rs') return 'rust';
  if (['.yml', '.yaml'].includes(ext) || fileName.toLowerCase().includes('compose')) return 'yaml-compose';
  if (['.sh', '.bash', '.zsh'].includes(ext)) return 'shell';
  return 'config';
}

export function extractEnvReferencesFromSource(source, filePath, options = {}) {
  const ignoreBuiltins = options.ignoreBuiltins !== false;
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath);
  const ecosystem = detectEcosystem(ext, baseName);
  const cleaned = stripCommentsPreserveLines(source, ext);
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  const refs = [];

  const record = (key, lineNo) => {
    const k = String(key || '').trim();
    if (!k || !ENV_KEY_VALID_RE.test(k)) return;
    if (ignoreBuiltins && BUILTIN_ENV_VARS.has(k)) return;
    refs.push({ key: k, line: lineNo, ecosystem });
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    if (!line.trim()) continue;

    if (ecosystem === 'js-ts') {
      const dotRe = /\b(?:process\.env|import\.meta\.env|Bun\.env)\.([A-Za-z_][A-Za-z0-9_]*)\b/g;
      let m;
      while ((m = dotRe.exec(line)) !== null) record(m[1], lineNo);

      const bracketRe = /\b(?:process\.env|import\.meta\.env|Bun\.env)\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g;
      while ((m = bracketRe.exec(line)) !== null) record(m[1], lineNo);

      const denoRe = /\bDeno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)/g;
      while ((m = denoRe.exec(line)) !== null) record(m[1], lineNo);

      const destructRe = /\{\s*([^}]{1,300})\s*\}\s*=\s*(?:process\.env|import\.meta\.env|Bun\.env)\b/g;
      while ((m = destructRe.exec(line)) !== null) {
        const parts = m[1].split(',');
        for (const rawPart of parts) {
          const item = rawPart.trim();
          if (!item || item.startsWith('...')) continue;
          const nameMatch = item.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*[:=]|$)/);
          if (nameMatch) record(nameMatch[1], lineNo);
        }
      }
    } else if (ecosystem === 'go') {
      const goRe = /\b(?:os\.Getenv|os\.LookupEnv|syscall\.Getenv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g;
      let m;
      while ((m = goRe.exec(line)) !== null) record(m[1], lineNo);
    } else if (ecosystem === 'python') {
      const pyRe = /\bos\.(?:getenv|environ\.get)\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;
      let m;
      while ((m = pyRe.exec(line)) !== null) record(m[1], lineNo);

      const pyIdxRe = /\bos\.environ\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g;
      while ((m = pyIdxRe.exec(line)) !== null) record(m[1], lineNo);
    } else if (ecosystem === 'rust') {
      const rsRe = /\b(?:std::)?env::(?:var|var_os)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g;
      let m;
      while ((m = rsRe.exec(line)) !== null) record(m[1], lineNo);

      const rsMacroRe = /\b(?:option_env|env)!\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g;
      while ((m = rsMacroRe.exec(line)) !== null) record(m[1], lineNo);
    } else if (ecosystem === 'yaml-compose' || ecosystem === 'shell' || ecosystem === 'config') {
      const interpRe = /\$\{([A-Z][A-Z0-9_]{2,})(?:[:?+-][^}]*)?\}/g;
      let m;
      while ((m = interpRe.exec(line)) !== null) record(m[1], lineNo);
    }
  }

  return refs;
}

export const SECRET_RULES = [
  {
    id: 'private-key-pem',
    label: 'PEM 私钥头',
    severity: 'critical',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    advice: '严禁将私钥提交至代码库，请改用密钥管理服务或本机安全凭据路径加载。',
  },
  {
    id: 'aws-access-key-id',
    label: 'AWS Access Key ID',
    severity: 'critical',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    advice: '立即轮换该 AWS 访问密钥，并改为环境变量或 IAM Role 注入。',
  },
  {
    id: 'github-pat',
    label: 'GitHub Personal Access Token',
    severity: 'critical',
    regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
    advice: '撤销该 GitHub Token，通过 GITHUB_TOKEN 环境变量或 gh CLI 提供。',
  },
  {
    id: 'github-fine-grained-pat',
    label: 'GitHub Fine-Grained Token',
    severity: 'critical',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
    advice: '立即撤销该 Fine-Grained PAT，避免明文硬编码在仓库中。',
  },
  {
    id: 'anthropic-api-key',
    label: 'Anthropic API Key',
    severity: 'critical',
    regex: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
    advice: '轮换 Anthropic API Key，并通过 ANTHROPIC_API_KEY 环境变量注入。',
  },
  {
    id: 'openai-api-key',
    label: 'OpenAI API Key',
    severity: 'critical',
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    advice: '轮换 OpenAI API Key，并改为从 OPENAI_API_KEY 环境变量读取。',
  },
  {
    id: 'stripe-live-key',
    label: 'Stripe 生产密钥',
    severity: 'critical',
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g,
    advice: '立即在 Stripe 控制台撤销该生产密钥并改用 STRIPE_API_KEY 环境变量。',
  },
  {
    id: 'stripe-webhook-secret',
    label: 'Stripe Webhook Secret',
    severity: 'high',
    regex: /\bwhsec_[0-9A-Za-z]{20,}\b/g,
    advice: '改由 STRIPE_WEBHOOK_SECRET 环境变量注入 Webhook 签名密钥。',
  },
  {
    id: 'slack-token',
    label: 'Slack API Token',
    severity: 'critical',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    advice: '撤销该 Slack Token，并通过 SLACK_BOT_TOKEN 环境变量加载。',
  },
  {
    id: 'slack-webhook',
    label: 'Slack Incoming Webhook',
    severity: 'high',
    regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/g,
    advice: '避免硬编码 Slack Webhook URL，请通过环境变量注入。',
  },
  {
    id: 'feishu-webhook',
    label: '飞书机器人 Webhook',
    severity: 'high',
    regex: /https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[a-f0-9-]{20,}/gi,
    advice: '将飞书 Webhook 移入 FEISHU_WEBHOOK_URL 环境变量并开启签名校验。',
  },
  {
    id: 'dingtalk-webhook',
    label: '钉钉机器人 Webhook',
    severity: 'high',
    regex: /https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[A-Za-z0-9]{20,}/gi,
    advice: '将钉钉 Webhook 移入 DINGTALK_WEBHOOK_URL 环境变量并启用加签密钥。',
  },
  {
    id: 'google-api-key',
    label: 'Google API Key',
    severity: 'high',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    advice: '为该 Google API Key 设置来源限制并改用环境变量管理。',
  },
  {
    id: 'database-url-with-password',
    label: '带明文密码的数据库连接串',
    severity: 'critical',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@'"]+:([^/\s@'"]{4,})@[^\s'"`]+/gi,
    extractSecretGroup: 1,
    advice: '禁止将数据库明文密码写入源码，改由 DATABASE_URL / REDIS_URL 环境变量注入。',
  },
  {
    id: 'jwt-token',
    label: '明文 JWT Token',
    severity: 'medium',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
    advice: '确认是否为长期有效访问令牌，测试夹具请改用动态生成或显著占位值。',
  },
];

const HIGH_ENTROPY_ASSIGN_RE =
  /\b([A-Za-z0-9_]*(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|private[_-]?key|signing[_-]?key|db[_-]?password|passwd|password|secret))\s*(?::=|[:=])\s*(['"`])([^'"`\r\n]{16,200})\2/gi;

export function scanTextForSecrets(text, relFile, maxRemaining, options = {}) {
  const strictEntropyCheck = options.strictEntropyCheck !== false;
  const findings = [];
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');

  for (let idx = 0; idx < lines.length && findings.length < maxRemaining; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    if (!line.trim()) continue;
    // 允许显式行内忽略标记（如 env-guard:ignore）
    if (/env-guard:\s*ignore/i.test(line)) continue;

    let matchedOnLine = false;

    for (const rule of SECRET_RULES) {
      if (findings.length >= maxRemaining) break;
      rule.regex.lastIndex = 0;
      let m;
      while ((m = rule.regex.exec(line)) !== null) {
        if (findings.length >= maxRemaining) break;
        const fullMatch = m[0];
        const secretCore = rule.extractSecretGroup ? m[rule.extractSecretGroup] : fullMatch;
        if (isLikelyPlaceholder(secretCore)) continue;
        // 避免把模板变量如 postgres://user:${DB_PASS}@localhost 误判
        if (secretCore.includes('${') || secretCore.includes('process.env')) continue;

        const masked = maskSecretValue(secretCore);
        findings.push({
          file: relFile,
          line: lineNo,
          ruleId: rule.id,
          label: rule.label,
          severity: rule.severity,
          maskedMatch: masked,
          linePreview: maskLineWithSecret(line, secretCore, masked),
          advice: rule.advice,
        });
        matchedOnLine = true;
      }
    }

    if (strictEntropyCheck && !matchedOnLine && findings.length < maxRemaining) {
      HIGH_ENTROPY_ASSIGN_RE.lastIndex = 0;
      let am;
      while ((am = HIGH_ENTROPY_ASSIGN_RE.exec(line)) !== null) {
        if (findings.length >= maxRemaining) break;
        const keyName = am[1];
        const literal = am[3].trim();
        if (isLikelyPlaceholder(literal)) continue;
        if (literal.includes('${') || literal.includes(' ') || /^[./~]/.test(literal)) continue;
        if (/^https?:\/\/(?:localhost|127\.0\.0\.1|example\.com)/i.test(literal)) continue;
        const entropy = shannonEntropy(literal);
        if (entropy < 3.6 || countCharClasses(literal) < 2) continue;

        const masked = maskSecretValue(literal);
        findings.push({
          file: relFile,
          line: lineNo,
          ruleId: 'high-entropy-secret-assignment',
          label: `高熵敏感字段赋值（${keyName}）`,
          severity: 'high',
          entropy,
          maskedMatch: masked,
          linePreview: maskLineWithSecret(line, literal, masked),
          advice: `避免在源码中硬编码 ${keyName}，请改为环境变量读取。`,
        });
      }
    }
  }

  return findings;
}

