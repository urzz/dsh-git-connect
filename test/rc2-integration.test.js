import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { HostConnectionService, ConnectionAuthentication } from '@deepseek-ai/dsh-client-connection';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { apply, Config, inject } from '../lib/index.js';

const require = createRequire(import.meta.url);
const { createScope } = createRequire(require.resolve('@deepseek-ai/dsh-tools'))('@deepseek-ai/dsh-scope');
const routePath = '/api/git-connect/connection-test';
const controller = () => new AbortController();

async function setup(t) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  // Only prompt rendering and the root's storage are simulated; registration,
  // scope restrictions, Connection admission and disposal use the rc.2 SDK.
  ctx.provide('systemPrompt', { tools() {} });
  new ToolsService(ctx);
  let included;
  ctx.tools.setRoot({
    include(source) { included = source; return () => { included = undefined; }; },
    get(name, scope) { return included?.get(name, scope); },
    getAll(scope) { return included?.getAll(scope) ?? []; },
  });
  new ConnectionAuthentication(ctx);
  const connection = new HostConnectionService(ctx, []);
  const handler = connection.createSharedFetchHandler('/api');
  return { ctx, connection, handler };
}

test('rc.2 registers git_host, restricts inherited tools, and removes tool and Fetch route on reload', async t => {
  const { ctx, connection, handler } = await setup(t);
  const peer = connection.browserPeer;
  const request = () => new Request('http://localhost' + routePath, { method: 'POST', body: '{}' });
  for (let cycle = 0; cycle < 2; cycle++) {
    const fiber = ctx.plugin({ inject, apply }, Config({}));
    await fiber.await();
    assert.deepEqual(ctx.tools.getAll().map(tool => tool.name), ['git_host']);
    assert.equal((await handler.fetch(request(), peer)).status, 200);
    const agent = {};
    const scope = createScope(ctx, agent);
    assert.ok(ctx.tools.get('git_host', agent));
    scope.ctx.tools.restrict({ deny: ['git_host'] });
    assert.equal(ctx.tools.get('git_host', agent), undefined);
    assert.ok(ctx.tools.get('git_host'), 'another scope keeps access');
    await scope.dispose();
    await fiber.dispose();
    assert.deepEqual(ctx.tools.getAll(), []);
    assert.equal((await handler.fetch(request(), peer)).status, 404);
  }
});

test('rc.2 exact Web Fetch route enforces trusted source, authentication and owner permissions', async t => {
  const { ctx, connection, handler } = await setup(t);
  const fiber = ctx.plugin({ inject, apply }, Config({}));
  await fiber.await();
  const owner = connection.browserPeer;
  const visitor = connection.createPeer({ principal: { kind: 'visitor' } });
  ctx['connection.authentication'].register({
    authenticate({ headers }) {
      return headers.get('authorization') === 'Bearer mock-owner' ? owner
        : headers.get('authorization') === 'Bearer mock-visitor' ? visitor : undefined;
    },
  });
  const dispatch = async (headers = {}, method = 'POST', pathname = routePath) => {
    const request = new Request('http://localhost' + pathname, {
      method, headers: { host: 'localhost', ...headers }, ...(method === 'POST' ? { body: '{}' } : {}),
    });
    const admission = connection.admit({ headers: request.headers, url: request.url, signal: request.signal });
    return 'rejection' in admission ? new Response(null, { status: admission.rejection })
      : handler.fetch(request, admission.peer);
  };
  assert.equal((await dispatch()).status, 401);
  assert.equal((await dispatch({ authorization: 'Bearer mock-visitor' })).status, 403);
  for (const headers of [
    { host: 'evil.example' }, { origin: 'https://evil.example' },
    { 'sec-fetch-site': 'cross-site' }, { origin: 'null' },
  ]) assert.equal((await dispatch({ authorization: 'Bearer mock-owner', ...headers })).status, 403);
  assert.equal((await dispatch({ authorization: 'Bearer mock-owner', origin: 'http://localhost' })).status, 200);
  assert.equal((await dispatch({ authorization: 'Bearer mock-owner' }, 'GET')).status, 404);
  assert.equal((await dispatch({ authorization: 'Bearer mock-owner' }, 'POST', routePath + '/other')).status, 404);
});

test('rc.2 git_host uses simulated origins and loopback GitHub/Gitea services', async t => {
  const { ctx } = await setup(t);
  const calls = [];
  const http = createServer((request, response) => {
    calls.push([request.url, request.headers.authorization]);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ name: 'repo', private: true }));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => { http.closeAllConnections(); http.close(); });
  const base = `http://127.0.0.1:${http.address().port}`;
  let origin = 'git@github.com:owner/repo.git';
  ctx.provide('workingDirectory', { async ensure() { return '/mock-workspace'; } });
  ctx.provide('subprocess', {
    async resolveExecutable() { return '/mock/git'; },
    spawn(spec) {
      assert.deepEqual(spec.argv, ['/mock/git', 'remote', 'get-url', 'origin']);
      spec.signal.throwIfAborted();
      return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: origin, lossy: false }) } } };
    },
  });
  const config = Config({ providers: {
    github: { baseUrl: base + '/github', tokenRef: 'mock-github' },
    gitea: { instances: [{ origin: 'https://git.example/forge', baseUrl: base + '/gitea', tokenRef: 'mock-gitea' }] },
  } });
  const fiber = ctx.plugin({ inject, apply }, config);
  await fiber.await();
  const tool = ctx.tools.get('git_host');
  const input = { action: 'repository_get', owner: 'owner', repo: 'repo' };
  const exec = { agent: {}, signal: controller().signal };
  assert.equal((await tool.execute(input, exec)).provider, 'github');
  origin = 'ssh://git@git.example/forge/owner/repo.git';
  assert.equal((await tool.execute(input, exec)).provider, 'gitea');
  assert.deepEqual(calls, [
    ['/github/repos/owner/repo', 'Bearer mock-github'],
    ['/gitea/repos/owner/repo', 'token mock-gitea'],
  ]);
  origin = 'https://unconfigured.example/owner/repo.git';
  await assert.rejects(tool.execute(input, exec), /No configured Gitea instance/);
  assert.equal(calls.length, 2);
});
