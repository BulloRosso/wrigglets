// Helpers of the governance runtime tests: play an agent's part at the MCP gateway from inside its container (the same
// path a model's tool call takes, no model involved), register who is behind its task, and call other services as
// that agent would.
import { spawnSync } from 'node:child_process';

export function inAgent(agent, script, input = '') {
  const r = spawnSync('docker', ['exec', '-i', `cw-agent-${agent}`, 'node', '-e', script], { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`agent ${agent}: ${r.stderr.trim()}`);
  return r.stdout;
}

const MCP = `(body) => fetch(process.env.MCP_GATEWAY_URL, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.MCP_GATEWAY_TOKEN, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body }).then((r) => r.text())`;

/** A JSON-RPC request to the agent's own gateway endpoint, with its own token. */
export function mcp(agent, method, params) {
  const out = inAgent(agent, `let b='';process.stdin.on('data',(c)=>(b+=c)).on('end',()=>(${MCP})(b).then((t)=>process.stdout.write(t)).catch((e)=>{console.error(String(e));process.exit(1)}))`, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  return JSON.parse(out.replace(/^event: message\s*data: /m, '').trim());
}

/** tools/call as the agent. denied = blocked by data governance; ok = the tool ran without error. */
export function call(agent, tool, args = {}) {
  const r = mcp(agent, 'tools/call', { name: tool, arguments: args });
  const text = r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? r);
  return { text, denied: /Denied by data governance/.test(text), ok: !r.result?.isError && !r.error, isError: !!r.result?.isError || !!r.error };
}

export const listed = (agent) => (mcp(agent, 'tools/list', {}).result?.tools ?? []).map((t) => t.name);

/** What runAgentStep registers at the gateway: the task and who requested it (interactive = a signed-in person). */
export function stepContext(agent, ctx) {
  inAgent(agent, `fetch(process.env.MCP_GATEWAY_URL.replace(/\\/mcp$/, '/step-context'), { method: 'PUT', headers: { authorization: 'Bearer ' + process.env.MCP_GATEWAY_TOKEN, 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(ctx ?? {}))} }).then((r) => { if (r.status !== 204) { console.error('HTTP ' + r.status); process.exit(1); } })`);
}

/** An HTTP request from inside the agent's container (what a compromised harness could try). Returns the status. */
export function fromAgent(agent, url, { method = 'GET', headers = {}, body } = {}) {
  const out = inAgent(agent, `fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: ${JSON.stringify(headers)}, body: ${body === undefined ? 'undefined' : JSON.stringify(typeof body === 'string' ? body : JSON.stringify(body))}, signal: AbortSignal.timeout(5000) }).then(async (r) => process.stdout.write(JSON.stringify({ status: r.status, text: (await r.text()).slice(0, 500) }))).catch((e) => process.stdout.write(JSON.stringify({ status: 0, text: String(e).slice(0, 300) })))`);
  return JSON.parse(out);
}

/** The same with the agent's own gateway token in the Authorization header. */
export function fromAgentWithOwnToken(agent, url, opts = {}) {
  const method = opts.method ?? 'POST';
  const body = method === 'GET' || method === 'HEAD' ? 'undefined' : JSON.stringify(JSON.stringify(opts.body ?? {})); // fetch refuses a body on GET
  const out = inAgent(agent, `fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { authorization: 'Bearer ' + process.env.MCP_GATEWAY_TOKEN, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: ${body}, signal: AbortSignal.timeout(5000) }).then(async (r) => process.stdout.write(JSON.stringify({ status: r.status, text: (await r.text()).slice(0, 500) }))).catch((e) => process.stdout.write(JSON.stringify({ status: 0, text: String(e).slice(0, 300) })))`);
  return JSON.parse(out);
}

export const env = (agent, name) => inAgent(agent, `process.stdout.write(process.env[${JSON.stringify(name)}] ?? '')`);
