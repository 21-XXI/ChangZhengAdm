import { AgentRouter, ExternalLlmAdapter, discoverBackends, backendsPath } from './adapter.ts';
import type { BackendConfig, BackendInfo } from './adapter.ts';
import { ExternalConsole } from './console.ts';
import type { PluginContext } from '../../kernel/plugin/types.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface AgentRouterServices {
  open: (cwd: string) => AgentRouter;
  adapter: (
    cwd: string,
    backend: string,
    sandbox?: string,
    approve?: (sandbox: string) => Promise<void>,
    approveNetwork?: () => Promise<void>,
  ) => ExternalLlmAdapter;
  list: (cwd: string) => BackendInfo[];
  backends: (cwd: string) => Record<string, BackendConfig>;
  path: (cwd: string) => string;
  console: ExternalConsole;
}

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
  id: 'agent-router',
  setup(ctx: PluginContext, config: Record<string, unknown>) {
    const cwd = typeof config.cwd === 'string' && config.cwd ? config.cwd : process.env.HARNESS_WORKSPACE ?? process.cwd();
    const console = new ExternalConsole({ routerFor: () => new AgentRouter(cwd) });
    ctx.provide('agentRouter.console', console);
    // 卸载时终止仍在跑的外部进程
    ctx.effect(() => {
      for (const run of console.list()) if (run.status === 'running') console.stop(run.id);
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/console',
      handler: async (request, response) => {
        const res = response as ServerResponse;
        try {
          const body = await readJson(request as IncomingMessage);
          const run = console.start({
            backend: String(body.backend ?? ''),
            prompt: String(body.prompt ?? ''),
            cwd,
            allowNetwork: body.allowNetwork === true,
            allowWrite: body.allowWrite === true,
            interactive: body.interactive === true,
          });
          sendJson(res, 201, { run });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/external/console',
      handler: (_request, response) => {
        sendJson(response as ServerResponse, 200, { runs: console.list() });
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/external/console/:id',
      handler: (request, response) => {
        const res = response as ServerResponse;
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        const run = console.snapshot(id);
        if (!run) return sendJson(res, 404, { error: '没有这个控制台运行' });
        sendJson(res, 200, { run });
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/console/:id/input',
      handler: async (request, response) => {
        const res = response as ServerResponse;
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        try {
          const body = await readJson(request as IncomingMessage);
          console.input(id, String(body.text ?? ''));
          sendJson(res, 200, { ok: true });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/console/:id/close-input',
      handler: (request, response) => {
        const res = response as ServerResponse;
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        try {
          console.closeInput(id);
          sendJson(res, 200, { ok: true });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/external/console/:id/stop',
      handler: (request, response) => {
        const res = response as ServerResponse;
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const id = url.pathname.split('/').filter(Boolean)[3] ?? '';
        if (!console.stop(id)) return sendJson(res, 404, { error: '没有正在运行的任务' });
        sendJson(res, 200, { ok: true });
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/external/console/:id/stream',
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
          unsubscribe = console.subscribe(id, (event) => {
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

    ctx.provide<AgentRouterServices>('agentRouter', {
      open: (cwd) => new AgentRouter(cwd),
      adapter: (cwd, backend, sandbox, approve, approveNetwork) =>
        new ExternalLlmAdapter(new AgentRouter(cwd), backend, sandbox, 20, approve, approveNetwork),
      list: (cwd) => new AgentRouter(cwd).list(),
      backends: (cwd) => discoverBackends(cwd),
      path: backendsPath,
      console,
    });
  },
};
