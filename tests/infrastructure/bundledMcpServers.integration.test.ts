import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');
const VENDOR_FAST = join(REPO_ROOT, 'vendor', 'mcp', 'fast', 'mcp-server.mjs');
const VENDOR_CONTEXT = join(REPO_ROOT, 'vendor', 'mcp', 'context', 'server.js');

const tempDirs: string[] = [];

interface JsonRpcResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}

function runMcpStdio(
  scriptPath: string,
  requests: readonly Record<string, unknown>[],
  extraEnv: Record<string, string> = {},
): Promise<{ responses: Map<number, JsonRpcResponse>; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
    });
    const responses = new Map<number, JsonRpcResponse>();
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const expectedIds = new Set(
      requests
        .map((r) => r.id)
        .filter((id): id is number => typeof id === 'number'),
    );

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        child.kill();
        reject(err);
      } else {
        resolvePromise({ responses, stderr: stderrBuf });
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timeout waiting for MCP responses from ${scriptPath}. stderr:\n${stderrBuf}`));
    }, 15_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === 'number') {
            responses.set(msg.id, msg);
            if ([...expectedIds].every((id) => responses.has(id))) {
              // Gracefully close stdin so SQLite closes cleanly before exit
              child.stdin.end();
            }
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => finish(err));

    child.on('close', () => {
      if ([...expectedIds].every((id) => responses.has(id))) {
        finish();
      } else {
        finish(new Error(`${scriptPath} closed before answering all requests. stderr:\n${stderrBuf}`));
      }
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Bundled MCP servers end-to-end stdio smoke', () => {
  it('runs vendored agy-fast v0.4.1 standalone with quick_outline (incl. Lua/Makefile), symbol search, symbol slicing and failFast checks', async () => {
    const sampleDir = await mkdtemp(join(tmpdir(), 'kc-fast-v041-'));
    tempDirs.push(sampleDir);
    await writeFile(
      join(sampleDir, 'helper.lua'),
      'local M = {}\nfunction M.compute(x)\n  return x * 2\nend\nreturn M\n',
      'utf8',
    );
    await writeFile(
      join(sampleDir, 'Makefile'),
      'APP := demo\nbuild:\n\t@echo building $(APP)\n',
      'utf8',
    );

    const { responses, stderr } = await runMcpStdio(VENDOR_FAST, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'kiro-context-test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'quick_outline',
          arguments: {
            cwd: REPO_ROOT,
            paths: ['src/infrastructure/mcp/KiroMcpConfigAdapter.ts'],
            mode: 'skeleton',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'batch_search',
          arguments: {
            cwd: REPO_ROOT,
            queries: [{ type: 'symbol', pattern: 'ToolSavingsAggregator', path: 'src' }],
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'read_slices',
          arguments: {
            cwd: REPO_ROOT,
            symbols: ['src/infrastructure/mcp/ToolSavingsAggregator.ts::parseHumanBytes'],
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'run_checks',
          arguments: {
            cwd: REPO_ROOT,
            failFast: true,
            commands: [{ name: 'node-version', command: 'node -v' }],
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'quick_outline',
          arguments: {
            cwd: sampleDir,
            paths: ['helper.lua', 'Makefile'],
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'batch_search',
          arguments: {
            cwd: sampleDir,
            queries: [{ type: 'text', pattern: 'compute', fileType: 'lua' }],
          },
        },
      },
    ]);

    expect(stderr.trim()).toBe('');

    const init = responses.get(1)?.result as { serverInfo?: { name: string; version: string } };
    expect(init?.serverInfo).toEqual({ name: 'agy-fast', version: '0.4.1' });

    const tools = (responses.get(2)?.result as { tools?: Array<{ name: string }> })?.tools ?? [];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['batch_search', 'quick_outline', 'read_slices', 'apply_edits', 'run_checks']),
    );

    const outlineText = (responses.get(3)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(outlineText).toContain('Skeleton:');
    expect(outlineText).toContain('KiroMcpConfigAdapter');

    const symbolText = (responses.get(4)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(symbolText).toContain('[definitions]');
    expect(symbolText).toContain('ToolSavingsAggregator');

    const sliceText = (responses.get(5)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(sliceText).toContain('parseHumanBytes');

    const checksText = (responses.get(6)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(checksText).toContain('1/1 passed');

    const v041OutlineText = (responses.get(7)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(v041OutlineText).toContain('M.compute');
    expect(v041OutlineText).toContain('build');

    const luaSearchText = (responses.get(8)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(luaSearchText).toContain('helper.lua');
  });

  it('runs vendored agy-dart context v1.22.17 standalone with isolated SQLite DB, ctx_execute, PEM redaction, ctx_doctor, and ctx_stats', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'kc-ctx-int-'));
    tempDirs.push(tmpDir);
    const dbPath = join(tmpDir, 'context.db');

    const { responses, stderr } = await runMcpStdio(
      VENDOR_CONTEXT,
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'kiro-context-test', version: '1.0.0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'ctx_execute',
            arguments: {
              language: 'javascript',
              cwd: REPO_ROOT,
              code: 'console.log("ok-standalone", 21 * 2); console.log("-----BEGIN PRIVATE KEY-----\\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\\n-----END PRIVATE KEY-----");',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'ctx_stats',
            arguments: {},
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'ctx_doctor',
            arguments: { cwd: REPO_ROOT },
          },
        },
      ],
      { AGY_DART_DB_PATH: dbPath, AGY_DART_WORKSPACE: REPO_ROOT },
    );

    expect(stderr.trim()).toBe('');

    const init = responses.get(1)?.result as { serverInfo?: { name: string; version: string } };
    expect(init?.serverInfo).toEqual({ name: 'agy-dart-context', version: '1.22.17' });

    const tools = (responses.get(2)?.result as { tools?: Array<{ name: string }> })?.tools ?? [];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'ctx_execute',
        'ctx_index',
        'ctx_search',
        'ctx_batch',
        'ctx_stats',
        'ctx_doctor',
        'ctx_resume',
        'ctx_purge',
      ]),
    );

    const execText = (responses.get(3)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    expect(execText).toContain('ok-standalone 42');
    // PEM private-key block redaction must scrub the key body
    expect(execText).not.toContain('MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA');

    const statsText = (responses.get(4)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    const statsJson = JSON.parse(statsText) as { stats?: { keptOutBytes?: number } };
    expect(typeof statsJson.stats?.keptOutBytes).toBe('number');

    const doctorText = (responses.get(5)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
    const doctorJson = JSON.parse(doctorText) as { doctor?: { status?: string; allOk?: boolean } };
    expect(doctorJson.doctor?.status).toBe('HEALTHY');
    expect(doctorJson.doctor?.allOk).toBe(true);
  });
});
