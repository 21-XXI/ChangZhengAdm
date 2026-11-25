/**
 * 网络工具：web_fetch / web_search。
 *
 * 安全边界：
 * - 只接受 http(s)；
 * - 默认拒绝本机与私有网段（SSRF），重定向逐跳校验；
 * - 超时 + 响应大小/字符上限；
 * - web_search 需要一个外部搜索后端（HARNESS_SEARCH_URL），没配就明确报错。
 */

import { lookup } from 'node:dns/promises';
import { HarnessError } from '../../../kernel/ids.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';

const MAX_TEXT_CHARS = 60_000;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export function isPrivateAddress(address: string): boolean {
  const value = address.trim().toLowerCase();
  if (!value) return true;
  if (value.includes(':')) {
    if (value === '::1' || value === '::') return true;
    if (value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80')) return true;
    return false;
  }
  const parts = value.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** 解析并校验目标：默认只允许公网地址 */
export async function assertPublicUrl(raw: string, allowPrivate = false): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HarnessError('URL_INVALID', `URL 不合法：${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HarnessError('URL_BLOCKED', `只支持 http(s)：${parsed.protocol}`);
  }
  if (allowPrivate) return parsed;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || isPrivateAddress(hostname)) {
    throw new HarnessError('URL_BLOCKED', `禁止访问本机/私有地址：${hostname}`);
  }
  let addresses: Array<{ address: string }> = [];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new HarnessError('URL_UNRESOLVED', `无法解析主机：${hostname}`);
  }
  if (addresses.length === 0) throw new HarnessError('URL_UNRESOLVED', `无法解析主机：${hostname}`);
  if (addresses.some((item) => isPrivateAddress(item.address))) {
    throw new HarnessError('URL_BLOCKED', `目标解析到私有地址：${hostname}`);
  }
  return parsed;
}

export interface WebFetchOptions {
  /** 测试/本地网关用：允许访问私有地址 */
  allowPrivate?: boolean;
  timeoutMs?: number;
}

/** 手动跟重定向：每一跳都重新做 SSRF 校验 */
async function fetchGuarded(
  raw: string,
  options: WebFetchOptions & { signal: AbortSignal },
): Promise<Response> {
  let current = raw;
  const maxRedirects = 3;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await assertPublicUrl(current, options.allowPrivate === true);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    options.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? TIMEOUT_MS);
    try {
      const response = await fetch(target, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5',
          'user-agent': 'mini-harness/0.1',
        },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new HarnessError('HTTP_REDIRECT_NO_LOCATION', `重定向缺少 location：${current}`);
        current = new URL(location, target).href;
        continue;
      }
      return response;
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
    }
  }
  throw new HarnessError('HTTP_TOO_MANY_REDIRECTS', '重定向层数过多');
}

export function createWebFetchTool(options: WebFetchOptions = {}): ToolDef<{ url: string; maxChars?: number }> {
  return defineTool<{ url: string; maxChars?: number }>({
    name: 'web_fetch',
    description: '抓取一个公开 http(s) 页面并返回正文文本（HTML 原样，不做渲染）。默认拒绝本机与私有网段。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) 地址' },
        maxChars: { type: 'number', description: '最多返回多少字符，默认 20000' },
      },
      required: ['url'],
    },
    isConcurrencySafe: () => true,
    async run(args, ctx) {
      const maxChars = Math.max(500, Math.min(MAX_TEXT_CHARS, args.maxChars ?? 20_000));
      const response = await fetchGuarded(args.url, { ...options, signal: ctx.signal });
      const contentLength = Number(response.headers.get('content-length') ?? 0);
      if (contentLength > MAX_BYTES) {
        throw new HarnessError('HTTP_TOO_LARGE', `响应过大：${contentLength} 字节`);
      }
      const text = await response.text();
      if (response.status >= 400) {
        throw new HarnessError(`HTTP_${response.status}`, `请求失败（${response.status}）：${text.slice(0, 300)}`);
      }
      return {
        url: response.url || args.url,
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        text: text.slice(0, maxChars),
        truncated: text.length > maxChars,
      };
    },
    render(_args, value) {
      const v = value as { url: string; status: number; contentType: string; text: string; truncated: boolean };
      return `GET ${v.url} → ${v.status} ${v.contentType}\n${v.text}${v.truncated ? '\n…（已截断）' : ''}`;
    },
  });
}

export interface WebSearchOptions {
  /** 搜索后端：GET ${url}?q=...&limit=...，返回数组或 {results:[...]} */
  searchUrl?: string;
  allowPrivate?: boolean;
  timeoutMs?: number;
}

export function createWebSearchTool(options: WebSearchOptions & { env?: NodeJS.ProcessEnv } = {}): ToolDef<{ query: string; limit?: number }> {
  const env = options.env ?? process.env;
  const searchUrl = options.searchUrl ?? env.HARNESS_SEARCH_URL;
  return defineTool<{ query: string; limit?: number }>({
    name: 'web_search',
    description: '用外部搜索后端检索网页。需要配置 HARNESS_SEARCH_URL；未配置时明确报错，不会假装搜到。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词' },
        limit: { type: 'number', description: '最多几条，默认 5' },
      },
      required: ['query'],
    },
    isConcurrencySafe: () => true,
    async run(args, ctx) {
      if (!searchUrl) {
        throw new HarnessError('SEARCH_UNAVAILABLE', '未配置搜索后端：设置 HARNESS_SEARCH_URL 后可用');
      }
      const endpoint = new URL(searchUrl);
      endpoint.searchParams.set('q', args.query ?? '');
      endpoint.searchParams.set('limit', String(Math.max(1, Math.min(10, args.limit ?? 5))));
      const response = await fetchGuarded(endpoint.href, {
        allowPrivate: options.allowPrivate,
        timeoutMs: options.timeoutMs,
        signal: ctx.signal,
      });
      const text = await response.text();
      if (response.status >= 400) {
        throw new HarnessError(`HTTP_${response.status}`, `搜索后端失败（${response.status}）：${text.slice(0, 300)}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new HarnessError('SEARCH_INVALID', '搜索后端返回的不是 JSON');
      }
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { results?: unknown }).results)
          ? (parsed as { results: unknown[] }).results
          : [];
      const results = list.slice(0, Math.max(1, Math.min(10, args.limit ?? 5))).map((item) => {
        const record = (item ?? {}) as Record<string, unknown>;
        return {
          title: String(record.title ?? ''),
          url: String(record.url ?? record.link ?? ''),
          snippet: String(record.snippet ?? record.description ?? '').slice(0, 500),
        };
      });
      return { query: args.query, results };
    },
    render(_args, value) {
      const v = value as { query: string; results: Array<{ title: string; url: string; snippet: string }> };
      if (v.results.length === 0) return `没有搜到结果：${v.query}`;
      return v.results.map((item) => `- ${item.title}\n  ${item.url}\n  ${item.snippet}`).join('\n');
    },
  });
}
