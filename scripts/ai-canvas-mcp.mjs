#!/usr/bin/env node
/**
 * ai-canvas-mcp — 在 MCP stdio 客户端与本机控制桥之间转发请求。
 */

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { LoopbackClient, LoopbackError } from './ai-canvas-loopback.mjs';
export { LoopbackClient };

/**
 * 令牌优先取环境变量：命令行参数会出现在本机进程列表里，固定令牌长期有效时暴露面太大。
 * 仍接受 --token，兼容已经复制出去的旧命令。
 */
export function parseCliArgs(args, env = process.env) {
  let port;
  let token = env.AI_CANVAS_MCP_TOKEN;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--port') port = Number(args[index + 1]);
    if (args[index] === '--token') token = args[index + 1];
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('必须通过 --port 提供有效的 AI Canvas MCP 会话端口');
  }
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error('必须通过 AI_CANVAS_MCP_TOKEN 环境变量提供 256 位十六进制会话令牌');
  }
  return { port, token: token.toLowerCase() };
}

export function toMcpToolResult(result) {
  if (Array.isArray(result?.content)) {
    return {
      ...result,
      content: result.content,
      isError: result.isError === true,
    };
  }
  return {
    isError: result?.isError === true,
    content: [{
      type: 'text',
      text: typeof result?.summary === 'string' ? result.summary : 'AI Canvas 未返回结果摘要',
    }],
  };
}

export function createMcpServer(client) {
  const server = new Server(
    { name: 'ai-canvas-local-control', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const result = await client.request('tools/list', {}, { signal: extra.signal });
    if (!Array.isArray(result?.tools)) throw new LoopbackError('MCP_PROTOCOL_ERROR');
    return { tools: result.tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const result = await client.request('tools/call', {
        name: request.params.name,
        arguments: request.params.arguments ?? {},
      }, { signal: extra.signal });
      if (!Array.isArray(result?.content) && typeof result?.summary !== 'string') throw new LoopbackError('MCP_PROTOCOL_ERROR');
      return toMcpToolResult(result);
    } catch (error) {
      return toMcpToolResult({
        isError: true,
        summary: error instanceof LoopbackError
          ? JSON.stringify({ errorCode: error.code, stage: error.stage, summary: error.message, retryable: false })
          : 'AI Canvas MCP 调用失败',
      });
    }
  });
  return server;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const client = new LoopbackClient(options);
  // 不预连接：客户端通常开机就拉起本进程，那时 AI Canvas 往往还没启动。
  // request() 自带惰性连接与断线重连，连不上只让当次调用报错，不会让整个 MCP 服务失败退出。
  const server = createMcpServer(client);
  const transport = new StdioServerTransport();
  // 父客户端退出后即使回环连接还活着，也要释放 socket 和在途请求。
  const shutdown = () => {
    client.close();
    void server.close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdin.once('end', shutdown);
  process.once('exit', () => client.close());
  await server.connect(transport);
}

const isDirectExecution = process.argv[1]
  && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectExecution) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
