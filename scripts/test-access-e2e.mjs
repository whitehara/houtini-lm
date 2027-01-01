#!/usr/bin/env node
/**
 * Cloudflare Access mode over HTTP: jobs, conversations and blobs are owned by
 * the verified identity, not the MCP session. Uses a local JWKS server and
 * fake-openai-backend.mjs, so it needs neither Cloudflare nor a real LLM.
 *
 * Usage: node scripts/test-access-e2e.mjs
 */
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { startFakeBackend } from './fake-openai-backend.mjs';
import { getFreePort, startServer, post, initializeSession } from './http-test-helpers.mjs';

const TEAM = 'https://example.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const HEADER = 'Cf-Access-Jwt-Assertion';
const UUID_RE_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

let failed = 0;
function ok(name, cond, detail) {
  process.stdout.write(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? ` — ${detail}` : ''}\n`);
  if (!cond) failed++;
}

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', use: 'sig', alg: 'RS256' }] });
const certs = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(jwks);
});
await new Promise((r) => certs.listen(0, '127.0.0.1', r));

const sign = (claims) => new SignJWT(claims)
  .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
  .setIssuer(TEAM).setAudience(AUD).setIssuedAt().setExpirationTime('10m')
  .sign(privateKey);
const auth = async (claims) => ({ [HEADER]: await sign(claims) });

const accessEnv = {
  MCP_AUTH_MODE: 'cloudflare-access',
  CF_ACCESS_TEAM_DOMAIN: TEAM,
  CF_ACCESS_AUD: AUD,
  CF_ACCESS_CERTS_URL: `http://127.0.0.1:${certs.address().port}/certs`,
  HOUTINI_LM_CONVERSATION_OWNER_HEADER: '',
};

const backend = await startFakeBackend();
const port = await getFreePort();
const { child, ready } = startServer(backend.url, port, accessEnv);
const base = `http://127.0.0.1:${port}`;

async function session(headers) {
  const { sessionId } = await initializeSession(base, '/mcp', headers);
  let id = 100;
  return {
    sessionId,
    async call(name, args, override = headers) {
      const rpc = ++id;
      const res = await post(base, '/mcp', { jsonrpc: '2.0', id: rpc, method: 'tools/call', params: { name, arguments: args } }, sessionId, override);
      const result = res.messages.find((m) => m.id === rpc)?.result;
      return { status: res.status, isError: !!result?.isError, text: result?.content?.[0]?.text ?? '' };
    },
    close: () => fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId, ...headers } }),
  };
}

try {
  await ready;
  const alice = await auth({ sub: 'user-a', email: 'a@example.com' });
  const bob = await auth({ sub: 'user-b', email: 'a@example.com' });

  ok('healthz from loopback needs no token', (await fetch(`${base}/healthz`)).status === 200);
  const anon = await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  ok('initialize without a token is 403', anon.status === 403, `got ${anon.status}`);
  const nameless = await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, undefined, await auth({}));
  ok('a valid token with neither sub nor email is 403', nameless.status === 403, `got ${nameless.status}`);

  const a1 = await session(alice);
  const submitted = await a1.call('custom_prompt', { instruction: 'say hi', async: true, max_tokens: 64 });
  const jobId = submitted.text.match(UUID_RE_G)?.[0];
  ok('job submitted', !submitted.isError && !!jobId, submitted.text);
  const started = await a1.call('chat', { message: 'hi', start_conversation: true, max_tokens: 64 });
  const convId = started.text.match(UUID_RE_G)?.at(-1);
  ok('conversation started', !started.isError && !!convId, started.text);
  const blob = await a1.call('blobs', { action: 'create', data: 'hello' });
  const blobId = blob.text.match(UUID_RE_G)?.[0];
  ok('blob created', !blob.isError && !!blobId, blob.text);

  const b = await session(bob);
  ok('another sub cannot get the job', (await b.call('jobs', { action: 'get', job_id: jobId })).isError);
  ok('another sub cannot see it in jobs list', !(await b.call('jobs', { action: 'list' })).text.includes(jobId));
  ok('another sub cannot see the conversation', !(await b.call('conversations', { action: 'list' })).text.includes(convId));
  ok('another sub cannot see the blob', !(await b.call('blobs', { action: 'list' })).text.includes(blobId));
  const borrowed = await a1.call('jobs', { action: 'get', job_id: jobId }, bob);
  ok("another sub on the owner's session id cannot get the job", borrowed.isError, borrowed.text);

  await a1.close();
  const a2 = await session(alice);
  ok('a new session of the same sub can get the job', a2.sessionId !== a1.sessionId
    && !(await a2.call('jobs', { action: 'get', job_id: jobId, wait_ms: 5000 })).isError);
  ok('the conversation survives the session DELETE', (await a2.call('conversations', { action: 'list' })).text.includes(convId));
  ok('the blob survives the session DELETE', (await a2.call('blobs', { action: 'list' })).text.includes(blobId));

  const emailOnly = await auth({ email: 'c@example.com' });
  const c1 = await session(emailOnly);
  const cJob = (await c1.call('custom_prompt', { instruction: 'say hi', async: true, max_tokens: 64 })).text.match(UUID_RE_G)?.[0];
  const c2 = await session(emailOnly);
  ok('without sub the email owns the job', !!cJob && !(await c2.call('jobs', { action: 'get', job_id: cJob })).isError);

  const conflict = startServer(backend.url, await getFreePort(), { ...accessEnv, HOUTINI_LM_CONVERSATION_OWNER_HEADER: 'x-forwarded-user' });
  const startError = await conflict.ready.then(() => '', (err) => err.message);
  conflict.child.kill();
  ok('owner header together with Access mode fails startup', startError.includes('cannot be set with MCP_AUTH_MODE'), startError);

  // MCP_AUTH_MODE unset (npm/source installs). undefined removes the variable from the child's env.
  const noAccess = Object.fromEntries(Object.keys({ ...process.env, ...accessEnv })
    .filter((name) => name === 'MCP_AUTH_MODE' || name.startsWith('CF_ACCESS_'))
    .map((name) => [name, undefined]));

  const stray = startServer(backend.url, await getFreePort(), { ...noAccess, CF_ACCESS_AUD: AUD });
  const strayError = await stray.ready.then(() => '', (err) => err.message);
  stray.child.kill();
  ok('CF_ACCESS_* without MCP_AUTH_MODE fails startup', strayError.includes('CF_ACCESS_AUD set but MCP_AUTH_MODE is not'), strayError);

  for (const [label, mode, warning] of [
    ['unset', undefined, 'MCP_AUTH_MODE is unset: Access JWT verification is OFF'],
    ['disabled', 'disabled', 'MCP_AUTH_MODE=disabled: Access JWT verification is OFF'],
  ]) {
    const openPort = await getFreePort();
    const open = startServer(backend.url, openPort, { ...noAccess, MCP_AUTH_MODE: mode });
    let stderr = '';
    open.child.stderr.on('data', (chunk) => { stderr += chunk; });
    try {
      await open.ready;
      const session = await initializeSession(`http://127.0.0.1:${openPort}`);
      ok(`MCP_AUTH_MODE ${label} serves without a token and warns`, !!session.sessionId && stderr.includes(warning), stderr);
    } finally {
      open.child.kill();
    }
  }
} finally {
  child.kill();
  certs.close();
  await backend.close();
}

if (failed > 0) process.exit(1);
