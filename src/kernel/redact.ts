/**
 * 落盘脱敏：在写 session JSONL / Episode / Lesson 之前，把常见凭据替换掉。
 *
 * 纪律：
 * - 只处理“像凭据”的长 token，不动普通文本；
 * - 在序列化之前对字段值做替换，所以不会破坏 JSON 结构；
 * - 内存里的当前事件保持原样（UI 仍然能看到刚发生的事），只有落盘副本被脱敏。
 */

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{20,}\b/g;
const ANTHROPIC_KEY = /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g;
const GITHUB_TOKEN = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const SLACK_TOKEN = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const KEY_VALUE =
  /\b([A-Za-z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE[_-]?KEY)[A-Za-z0-9_]*)\s*([=:])\s*["']?([^\s"',}]{8,})/gi;
const JSON_VALUE =
  /("(?:[^"]*(?:api[_-]?key|token|secret|password|passwd)[^"]*)"\s*:\s*")[^"]*(")/gi;

export function redactSecrets(input: string): string {
  if (!input) return input;
  let text = input;
  text = text.replace(PRIVATE_KEY, '[REDACTED:private-key]');
  text = text.replace(ANTHROPIC_KEY, '[REDACTED:api-key]');
  text = text.replace(OPENAI_KEY, '[REDACTED:api-key]');
  text = text.replace(GITHUB_TOKEN, '[REDACTED:github-token]');
  text = text.replace(SLACK_TOKEN, '[REDACTED:slack-token]');
  text = text.replace(AWS_KEY, '[REDACTED:aws-key]');
  text = text.replace(JWT, '[REDACTED:jwt]');
  text = text.replace(BEARER, '$1 [REDACTED:bearer]');
  text = text.replace(JSON_VALUE, '$1[REDACTED]$2');
  text = text.replace(KEY_VALUE, (_match, name: string, sep: string) => `${name}${sep}[REDACTED]`);
  return text;
}

/** 递归脱敏一个 JSON 兼容值（不修改入参） */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactDeep(item);
    return out as T;
  }
  return value;
}
