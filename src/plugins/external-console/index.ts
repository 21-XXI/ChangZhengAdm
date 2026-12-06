/**
 * external-console：可启停的用户插件，提供 PTY 终端。
 *
 * 依赖 agent-router 的后端配置；node-pty 在 setup 时动态加载，
 * 缺少原生模块时插件加载失败，但主程序与其他插件继续运行。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PluginContext } from '../../kernel/plugin/types.ts';
import type { AgentRouterServices } from '../agent-router/index.ts';
import { PtyManager } from './pty-manager.ts';
import type { PtyProcess } from './pty-manager.ts';

async function readJson(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是对象');
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

export default {
  id: 'external-console',
  async setup(ctx: PluginContext, config: Record<string, unknown>) {
    const cwd = typeof config.cwd === 'string' && config.cwd ? config.cwd : process.env.HARNESS_WORKSPACE ?? process.cwd();
    const router = ctx.service<AgentRouterServices>('agentRouter');
    if (!router) throw new Error('external-console 依赖 agent-router 服务');

    const pty = await import('node-pty');
    const manager = new PtyManager({
      cwd,
      resolveBackend: (id) => {
        if (id === 'shell') {
          return {
            title: '本地 Shell',
            command: process.platform === 'win32' ? 'powershell.exe' : 'bash',
            args: [],
          };
        }
        return router.backends(cwd)[id] ?? null;
      },
      spawnPty: (file, args, options) => pty.spawn(file, args, options) as unknown as PtyProcess,
    });
    ctx.provide('externalConsole.pty', manager);
    ctx.effect(() => {
      for (const run of manager.list()) if (run.status === 'running') manager.stop(run.id);
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/external/pty',
      handler: (_request, response) => {
        sendJson(response as ServerResponse, 200, { runs: manager.list() });
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/pty',
      handler: async (request, response) => {
        const res = response as ServerResponse;
        try {
          const body = await readJson(request as IncomingMessage);
          const run = manager.start({
            backend: String(body.backend ?? ''),
            prompt: String(body.prompt ?? ''),
            allowNetwork: body.allowNetwork === true,
            allowWrite: body.allowWrite === true,
            confirm: body.confirm === true,
            cols: Number(body.cols),
            rows: Number(body.rows),
          });
          sendJson(res, 201, { run });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/external/pty/:id',
      handler: (request, response) => {
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        const run = manager.snapshot(id);
        if (!run) return sendJson(response as ServerResponse, 404, { error: '没有这个 PTY' });
        sendJson(response as ServerResponse, 200, { run });
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/pty/:id/input',
      handler: async (request, response) => {
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        try {
          const body = await readJson(request as IncomingMessage);
          manager.input(id, String(body.data ?? ''));
          sendJson(response as ServerResponse, 200, { ok: true });
        } catch (error) {
          sendJson(response as ServerResponse, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/pty/:id/resize',
      handler: async (request, response) => {
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        try {
          const body = await readJson(request as IncomingMessage);
          manager.resize(id, Number(body.cols), Number(body.rows));
          sendJson(response as ServerResponse, 200, { ok: true });
        } catch (error) {
          sendJson(response as ServerResponse, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/pty/:id/stop',
      handler: (request, response) => {
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        const stopped = manager.stop(id);
        sendJson(response as ServerResponse, stopped ? 200 : 404, stopped ? { ok: true } : { error: '没有正在运行的 PTY' });
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/external/pty/:id/stream',
      handler: (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        const url = new URL(req.url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        let unsubscribe: (() => void) | null = null;
        let closed = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          unsubscribe?.();
        };
        try {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.on('error', cleanup);
          res.on('close', cleanup);
          unsubscribe = manager.subscribe(id, (event) => {
            // PTY 退出/用户关页后仍可能有排队事件；写已结束的响应会抛
            // ERR_STREAM_WRITE_AFTER_END 并拖垮整个 harness。
            if (closed || res.writableEnded || res.destroyed) {
              cleanup();
              return;
            }
            try {
              res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            } catch {
              cleanup();
              return;
            }
            if ((event.type === 'status' || event.type === 'snapshot') && event.run && event.run.status !== 'running') {
              cleanup();
              if (!res.writableEnded) res.end();
            }
          });
          req.on('close', () => {
            cleanup();
            if (!res.writableEnded) res.end();
          });
        } catch (error) {
          cleanup();
          if (!res.headersSent) sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
          else if (!res.writableEnded) res.end();
        }
      },
    });
  },
};
