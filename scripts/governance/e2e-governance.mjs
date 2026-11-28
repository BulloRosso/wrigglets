#!/usr/bin/env node
// Runtime test of the data governance extension (docs/governance.md, ADR-0055): install from the console API on top of
// Liquid Enterprise, tool matrix seeded from today's allow-lists, observe records without blocking, removing access
// applies at once, enforce blocks and hides tools, the user identity is decided by the person's roles, an unreachable
// governance server blocks (fail closed), granting access waits for the reviewed merge on the Git host, the audit
// ledger stays intact. Takes the screenshots of docs/governance.md with --shots.
//
//   node scripts/governance/e2e-governance.mjs [--shots] [--fresh]
//     --fresh   uninstall a present governance extension (with its data) first
// Prerequisites: running stack with Liquid Enterprise installed, images built with `node scripts/stack.mjs build --governance`,
// an agent "max" allowed to use demo__fx_rate; scripts/sofa-company `npm install` for screenshots.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { ADMIN, adminSession, env, gitHost, log, results, root, sleep, until } from '../liquid/lib.mjs';

const args = new Set(process.argv.slice(2));
const SHOTS = args.has('--shots');
const AGENT = 'max';
const TOOL = 'demo__fx_rate';
const ARGS = { from: 'EUR', to: 'USD' };
const { check, metric, write } = results('governance');

/* ------------------------------------------------------------------------------- the agent's side of the gateway */

function inAgent(agent, script, input = '') {
  const r = spawnSync('docker', ['exec', '-i', `cw-agent-${agent}`, 'node', '-e', script], { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`agent ${agent}: ${r.stderr.trim()}`);
  return r.stdout;
}
const MCP = `(body) => fetch(process.env.MCP_GATEWAY_URL, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.MCP_GATEWAY_TOKEN, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body }).then((r) => r.text())`;
function mcp(method, params, agent = AGENT) {
  const out = inAgent(agent, `let b='';process.stdin.on('data',(c)=>(b+=c)).on('end',()=>(${MCP})(b).then((t)=>process.stdout.write(t)).catch((e)=>{console.error(String(e));process.exit(1)}))`, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  return JSON.parse(out.replace(/^event: message\s*data: /m, '').trim());
}
const call = (agent = AGENT, tool = TOOL, args = ARGS) => {
  const r = mcp('tools/call', { name: tool, arguments: args }, agent);
  const text = r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? r);
  return { text, denied: /Denied by data governance/.test(text), ok: !r.result?.isError && !r.error };
};
const listed = (agent = AGENT) => (mcp('tools/list', {}, agent).result?.tools ?? []).map((t) => t.name);
/** What runAgentStep registers at the gateway: the task and who requested it (interactive = a signed-in person). */
function stepContext(ctx, agent = AGENT) {
  inAgent(agent, `fetch(process.env.MCP_GATEWAY_URL.replace(/\\/mcp$/, '/step-context'), { method: 'PUT', headers: { authorization: 'Bearer ' + process.env.MCP_GATEWAY_TOKEN, 'content-type': 'application/json' }, body: process.argv[1] }).then((r) => { if (r.status !== 204) { console.error('HTTP ' + r.status); process.exit(1); } })`.replace('process.argv[1]', JSON.stringify(JSON.stringify(ctx ?? {}))));
}

/* ------------------------------------------------------------------------------- screenshots */

let shots;
async function snap(name, url, opts = {}) {
  if (!SHOTS) return;
  if (!shots) {
    const { Shots } = await import('../sofa-company/shots.mjs');
    process.env.ADMIN_EMAIL = env.BOOTSTRAP_ADMIN_EMAIL;
    process.env.ADMIN_PASSWORD = env.BOOTSTRAP_ADMIN_PASSWORD;
    shots = await new Shots(path.join(root, 'docs', 'images', 'governance')).open();
  }
  const file = await shots.snap(env.BOOTSTRAP_ADMIN_EMAIL, `${ADMIN}${url}`, name, { width: 1440, height: 900, wait: 2000, ...opts });
  log(`screenshot ${path.relative(root, file)}`);
}

/* ------------------------------------------------------------------------------- scenario */

const docker = (...a) => spawnSync('docker', a, { encoding: 'utf8' });
let api;
const status = () => api('GET', '/extensions/governance');
const matrix = () => api('GET', '/governance/matrix');
const decisions = (q = '') => api('GET', `/governance/decisions?agent=${AGENT}&limit=20${q}`);
const rulesLoaded = () =>
  until('rules loaded into the governance server', async () => {
    const o = await api('GET', '/governance/overview');
    return o.server?.status === 'ok' && o.pushed && o.server.revision === o.pushed.revision ? o : undefined;
  }, 60_000, 1000);
/** The gateway polls its configuration every few seconds; the control plane also pushes after a change. */
const gatewayMode = async (mode) => {
  const t = Date.now();
  await until(`gateway in mode ${mode}`, async () => {
    if (mode === 'enforce') return !listed().includes(TOOL) || call().denied ? true : undefined; // only meaningful once access was removed
    return true;
  }, 30_000, 1000);
  return Date.now() - t;
};

async function main() {
  ({ api } = await adminSession());
  const liquid = await api('GET', '/extensions/liquid');
  check('Liquid Enterprise is installed (required)', liquid.phase === 'installed', liquid.phase);

  /* install */
  let st = await status();
  if (st.phase !== 'not_installed' && args.has('--fresh')) {
    await api('POST', '/extensions/governance/uninstall', { purgeData: true });
    st = await until('governance uninstalled', async () => ((x) => (x.phase === 'not_installed' ? x : undefined))(await status()), 120_000, 1500);
  }
  if (st.phase !== 'installed') {
    check('install is offered after Liquid', !st.blockedReason, st.blockedReason ?? 'not blocked');
    await snap('01-extensions-before', '/extensions');
    const t0 = Date.now();
    await api('POST', '/extensions/governance/install', { seedDemo: false });
    st = await until('governance installed', async () => ((x) => (x.phase === 'installed' && x.available ? x : x.phase === 'failed' ? Promise.reject(new Error(JSON.stringify(x.operation))) : undefined))(await status()), 300_000, 1500);
    metric('installMs', Date.now() - t0);
  }
  check('governance installed with its service running', st.available && st.services.every((s) => s.state === 'running'), st.services.map((s) => `${s.name}:${s.state}`).join(', '));
  check('Liquid cannot be uninstalled while governance is installed', await api('POST', '/extensions/liquid/uninstall', { purgeData: false }).then(() => false, (e) => /require/i.test(String(e))));
  await snap('02-extensions-installed', '/extensions');

  /* policies of a newer version reach an existing config repository only by review */
  const upgrade = (await api('GET', '/liquid/proposals')).find((p) => p.status === 'pending' && /^Governance policies of version/.test(p.title));
  if (upgrade) {
    check('changed policies of this version are proposed for review, not committed', upgrade.paths.every((p) => p.startsWith('governance/policy/')), upgrade.paths.join(', '));
    const v = await api('POST', `/liquid/proposals/${upgrade.id}/revalidate`); // a proposal left from an earlier run gets fresh checks
    check('the policy update passes liquid/validate (opa check + opa test on the governance server)', v.validation.ok === true, v.validation.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? ''}`).join('; ') || 'ok');
    await gitHost().approveAndMerge(api, upgrade.id, 'policy update approved by the runtime test');
  }
  // merged on the Git host → main synced and applied by the reconciler → loaded by the gate
  await until('access policy applied', async () => {
    const f = await api('GET', '/governance/files');
    return f.main === f.applied && f.files.some((x) => x.path === 'governance/policy/tools.rego' && x.content.includes('access.denied')) ? true : undefined;
  }, 120_000, 2000);
  check('access policy in force', true);

  /* seed */
  const o0 = await rulesLoaded();
  let m = await matrix();
  const allow = (await api('GET', `/agents/${AGENT}/tools`)).allowedTools;
  check('tool matrix seeded from the allow-list (service and every role)', allow.every((p) => m.tools.agents[AGENT]?.[p]?.service === true && m.tools.agents[AGENT][p].roles.length === 3), Object.keys(m.tools.agents[AGENT] ?? {}).join(', '));
  if (m.mode !== 'observe') {
    // left over from an earlier run (the rule files stay in the config repository on uninstall): lowering is reviewed
    const down = await api('PUT', '/governance/mode', { mode: 'observe', reason: 'runtime test: start from observe' });
    if (down.applied === 'proposal') await gitHost().approveAndMerge(api, down.proposal.id, 'runtime test');
    await until('mode observe', async () => ((await api('GET', '/governance/overview')).mode === 'observe' ? true : undefined), 120_000, 2000);
    m = await api('GET', '/governance/matrix');
  }
  check('mode starts at observe', m.mode === 'observe');
  check('policy and tests are in the config repository', (await api('GET', '/governance/files')).files.some((f) => f.path === 'governance/policy/tools.rego'));
  const defs = await until('tool definitions pinned', async () => ((d) => (d.pinning ? d : undefined))(await api('GET', '/governance/definitions')), 60_000, 2000);
  check('tool definitions are pinned on install (trust on first use)', defs.pinning && defs.tools.some((x) => x.name === TOOL && x.status === 'approved'), `${defs.tools.filter((x) => x.status === 'approved').length} of ${defs.tools.length} approved`);
  check('the allow-list editor defers to the tool matrix', await api('PUT', `/agents/${AGENT}/tools`, { allowedTools: allow }).then(() => false, (e) => /tool matrix/i.test(String(e))));

  /* observe: decided and recorded, nothing blocked */
  stepContext(undefined);
  let r = call();
  check('observe: the call goes through', r.ok && !r.denied, r.text.slice(0, 120));
  let d = await until('decision recorded', async () => (await decisions(`&q=${TOOL}`)).find((e) => e.action === TOOL && e.data.kind === 'tool_call'), 20_000, 1000);
  check('observe: the decision is in the ledger (service identity, allowed)', d.outcome === 'allowed' && d.data.identity === 'service', `${d.outcome} by rule ${d.matched_rule}`);

  /* tighten: remove the service identity's access to the tool → committed at once */
  m = await matrix();
  const tightened = structuredClone(m.tools);
  tightened.agents[AGENT][TOOL] = { service: false, roles: ['user', 'approver', 'admin'], people: [] };
  const preview = await api('POST', '/governance/matrix/preview', { tools: tightened });
  check('preview: removing access is classified as tightening', preview.classification.kind === 'tighten' && preview.classification.removed.some((x) => x.tool === TOOL && x.who === 'service identity'), preview.classification.kind);
  check('preview: replay shows the recent call would be denied', preview.replay.changes?.some((x) => x.tool === TOOL && x.identity === 'service' && x.after === 'deny'), JSON.stringify(preview.replay).slice(0, 200));
  let t = Date.now();
  const saved = await api('PUT', '/governance/matrix', { tools: tightened, reason: 'runtime test: only people may convert currencies' });
  check('removing access is applied directly (commit on main)', saved.applied === 'direct' && !!saved.commit, saved.commit);
  await rulesLoaded();
  metric('tightenAppliedMs', Date.now() - t);
  r = call();
  check('observe: still not blocked, recorded as would deny', r.ok && !r.denied);
  d = await until('would_deny recorded', async () => (await decisions('&outcome=would_deny')).find((e) => e.action === TOOL), 20_000, 1000);
  check('observe: ledger says would_deny with the reason', d.outcome === 'would_deny' && /service identity/.test(d.data.reason), d.data.reason);

  /* enforce: raising the mode is direct */
  t = Date.now();
  const modeUp = await api('PUT', '/governance/mode', { mode: 'enforce', reason: 'runtime test' });
  check('raising the mode is applied directly', modeUp.applied === 'direct' && modeUp.to === 'enforce');
  metric('enforceAfterMs', await gatewayMode('enforce') + (Date.now() - t));
  r = call();
  check('enforce: the service identity is blocked', r.denied, r.text.slice(0, 160));
  check('enforce: the tool is not listed for the service identity', !listed().includes(TOOL));
  await snap('03-overview-enforce', '/governance');

  /* user identity: roles of the signed-in person decide */
  const me = await api('GET', '/me');
  stepContext({ taskId: 'gov-e2e-1', requestedBy: { upn: me.user.upn, name: me.user.name, oid: me.user.oid }, interactive: true, phase: 'run' });
  r = call();
  check('enforce: allowed under a user with a role (platform admin holds every agent role)', r.ok && !r.denied, r.text.slice(0, 120));
  check('enforce: listed for that user', listed().includes(TOOL));
  stepContext({ taskId: 'gov-e2e-2', requestedBy: { upn: 'nobody@example.com', name: 'Nobody', oid: 'nobody' }, interactive: true, phase: 'run' });
  r = call();
  check('enforce: denied under a person without a role for the agent', r.denied, r.text.slice(0, 160));
  stepContext({ taskId: 'gov-e2e-3', requestedBy: { upn: me.user.upn, name: me.user.name, oid: me.user.oid }, interactive: false, phase: 'run' });
  check('enforce: a non-interactive task counts as the service identity', call().denied);
  stepContext(undefined);
  d = (await decisions('&outcome=allowed')).find((e) => e.action === TOOL && e.data.identity === 'user');
  check('ledger: the allowed user call names the person and the roles', !!d && d.data.upn === me.user.upn.toLowerCase() && d.data.roles.length === 3, d && `${d.data.upn} ${d.data.roles}`);

  /* fail closed */
  docker('stop', 'cw-ext-governance-governance-server');
  r = call();
  check('enforce: governance server down → blocked (fail closed)', r.denied && /not reachable/.test(r.text), r.text.slice(0, 160));
  docker('start', 'cw-ext-governance-governance-server');
  await until('governance server back', async () => ((await status()).available ? true : undefined), 90_000, 1500);
  await rulesLoaded();

  await snap('04-tool-matrix', '/governance/tools', { before: async (p) => p.getByRole('button', { name: 'demo', exact: true }).first().click() });
  await snap('05-cell-editor', '/governance/tools', {
    before: async (p) => {
      await p.getByRole('button', { name: 'demo', exact: true }).first().click();
      await p.locator(`[data-cell="${AGENT}|${TOOL}"]`).click();
      await sleep(600);
    },
  });
  await snap('06-rules-per-agent', `/governance/tools?tab=rules`);

  /* loosen: give the service identity its access back → pull request, applies after the merge */
  m = await matrix();
  const loosened = structuredClone(m.tools);
  loosened.agents[AGENT][TOOL] = { service: true, roles: ['user', 'approver', 'admin'], people: [] };
  if (SHOTS) {
    // the review dialog with the draft: grant in the cell editor, then "Review and save"
    await snap('07-review-grant', '/governance/tools', {
      before: async (p) => {
        await p.getByRole('button', { name: 'demo', exact: true }).first().click();
        await p.locator(`[data-cell="${AGENT}|${TOOL}"]`).click();
        await p.getByRole('dialog').getByRole('switch').first().check();
        await p.getByRole('button', { name: 'Apply to draft' }).click();
        await p.getByRole('button', { name: 'Review and save' }).click();
        await p.getByText('What would change for recent calls').waitFor({ timeout: 20_000 });
        await sleep(800);
      },
    });
  }
  const proposed = await api('PUT', '/governance/matrix', { tools: loosened, reason: 'runtime test: scheduled currency reports need the rate again' });
  check('granting access becomes a proposal with a pull request', proposed.applied === 'proposal' && !!proposed.proposal?.id && proposed.classification.kind === 'loosen', proposed.proposal?.pr?.url);
  check('the proposal passed liquid/validate (schemas, opa check, opa test)', proposed.proposal.validation.ok === true);
  const pending = await matrix();
  check('the matrix shows the pending review', pending.pending.some((p) => p.id === proposed.proposal.id));
  check('before the merge: still blocked', call().denied);
  await snap('08-pending-review', '/governance/tools');
  t = Date.now();
  await gitHost().approveAndMerge(api, proposed.proposal.id, 'approved by the runtime test');
  await until('merged grant applied', async () => (call().denied ? undefined : true), 120_000, 2000);
  metric('grantAfterMergeMs', Date.now() - t);
  check('after the merge: the service identity may call the tool again', call().ok);
  check('after the merge: the allow-list still follows the matrix', (await api('GET', `/agents/${AGENT}/tools`)).allowedTools.includes(TOOL));

  /* ontology access: which classes an agent may read or change (enforce mode) */
  const OA = 'sofa-horst';
  const CUST = 'crm__list_customers';
  const CAMP = 'crm__list_campaigns';
  stepContext(undefined, OA);
  check('ontology access: before any rule the agent reads customers', !call(OA, CUST, {}).denied && listed(OA).includes(CUST));
  let acc = await api('GET', '/governance/access');
  check('ontology access: the classes of the ontology are known', !!acc.ontology?.classes.Customer && acc.ontology.actions.list_customers?.target === 'Customer');
  const denyCustomers = structuredClone(acc.access);
  denyCustomers.agents[OA] = { classes: { Customer: { read: 'deny', write: 'deny' } }, domains: {}, data_classes: {} };
  const ap = await api('POST', '/governance/access/preview', { access: denyCustomers });
  check('ontology access: denying a class is tightening', ap.classification.kind === 'tighten' && ap.classification.removed.some((x) => x.agent === OA && x.action === 'list_customers'), `${ap.classification.removed.length} actions`);
  const as = await api('PUT', '/governance/access', { access: denyCustomers, reason: 'runtime test: customers only through the sales team' });
  check('ontology access: applied directly', as.applied === 'direct' && !!as.commit);
  await rulesLoaded();
  r = call(OA, CUST, {});
  check('ontology access: reading Customer is denied', r.denied && /may not read Customer/.test(r.text), r.text.slice(0, 160));
  check('ontology access: other classes of the same domain still readable', !call(OA, CAMP, {}).denied);
  check('ontology access: the denied tool is not listed', !listed(OA).includes(CUST) && listed(OA).includes(CAMP));
  await snap('14-ontology-access', '/governance/access', { before: async (p) => p.getByRole('button', { name: 'crm', exact: true }).first().click() });
  await snap('15-access-entry', '/governance/access', {
    before: async (p) => {
      await p.getByRole('button', { name: 'crm', exact: true }).first().click();
      await p.locator(`[data-cell="${OA}|Customer"]`).click();
      await sleep(500);
    },
  });
  // only under a user: giving the service identity nothing, people with a role read again → more access → review
  acc = await api('GET', '/governance/access');
  const userOnly = structuredClone(acc.access);
  userOnly.agents[OA].classes.Customer.read = 'user';
  const au = await api('PUT', '/governance/access', { access: userOnly, reason: 'runtime test: customers when a person asks' });
  check('ontology access: deny → only under a user is a pull request', au.applied === 'proposal' && au.proposal.validation.ok === true, au.proposal?.pr?.url);
  await gitHost().approveAndMerge(api, au.proposal.id, 'approved by the runtime test');
  stepContext({ taskId: 'gov-e2e-oa', requestedBy: { upn: me.user.upn, name: me.user.name, oid: me.user.oid }, interactive: true, phase: 'run' }, OA);
  await until('user-only access applied', async () => (call(OA, CUST, {}).denied ? undefined : true), 120_000, 2000);
  check('ontology access: under a user with a role the agent reads customers', !call(OA, CUST, {}).denied);
  stepContext(undefined, OA);
  r = call(OA, CUST, {});
  check('ontology access: as the service identity it still may not', r.denied && /only when a signed-in person/.test(r.text), r.text.slice(0, 160));
  // a default per data class: sofa-tom may read but not change confidential data (less access → applied at once)
  acc = await api('GET', '/governance/access');
  const tomDefault = structuredClone(acc.access);
  tomDefault.agents['sofa-tom'] = { classes: {}, domains: {}, data_classes: { confidential: { read: 'allow', write: 'deny' } } };
  const td = await api('PUT', '/governance/access', { access: tomDefault, reason: 'runtime test: no changes to confidential data by sofa-tom' });
  check('ontology access: a data-class default that takes access away is applied directly', td.applied === 'direct' && td.classification.removed.every((x) => x.agent === 'sofa-tom' && x.kind === 'write'), `${td.classification.removed.length} actions`);
  await snap('16-access-defaults', '/governance/access?tab=defaults');
  await snap('17-access-user-only', '/governance/access', { before: async (p) => p.getByRole('button', { name: 'crm', exact: true }).first().click() });
  // back to no restriction for the other suites (more access → review)
  acc = await api('GET', '/governance/access');
  const cleared = structuredClone(acc.access);
  delete cleared.agents[OA];
  delete cleared.agents['sofa-tom'];
  const ac = await api('PUT', '/governance/access', { access: cleared, reason: 'runtime test: clean up' });
  check('ontology access: removing the restriction is a pull request', ac.applied === 'proposal');
  await gitHost().approveAndMerge(api, ac.proposal.id, 'approved by the runtime test');
  await until('restriction removed', async () => (call(OA, CUST, {}).denied ? undefined : true), 120_000, 2000);

  /* back to observe: lowering the mode is a reviewed change too */
  const modeDown = await api('PUT', '/governance/mode', { mode: 'observe', reason: 'runtime test: back to observe' });
  check('lowering the mode becomes a proposal', modeDown.applied === 'proposal' && !!modeDown.proposal?.id);
  await gitHost().approveAndMerge(api, modeDown.proposal.id, 'approved by the runtime test');
  await until('mode observe applied', async () => ((await api('GET', '/governance/overview')).mode === 'observe' ? true : undefined), 120_000, 2000);
  check('mode observe after the merge', (await rulesLoaded()).mode === 'observe');

  /* ledger */
  const v = await api('POST', '/governance/ledger/verify');
  check('ledger: hash chain and signatures intact', v.valid === true && v.entries > 5, `${v.entries} entries`);
  const all = await api('GET', '/governance/decisions?limit=500');
  for (const type of ['policy_updated', 'rules_change_committed', 'rules_change_proposed', 'mode_change_requested']) check(`ledger: has ${type}`, all.some((e) => e.event_type === type));
  await snap('09-decisions', '/governance/decisions');
  await snap('10-decision-detail', '/governance/decisions?type=policy_violation', { before: async (p) => { await p.locator('tbody tr').first().click(); await sleep(500); } });
  await snap('11-configuration', '/governance/config');
  await snap('12-overview', '/governance', { height: 1300 }); // tall enough to show the nav group "Data governance"
  await snap('13-agent-safety-tab', `/agents/${AGENT}?tab=security&tab.sub=safety`);
}

main()
  .then(() => write(true))
  .catch((err) => {
    log(String(err?.stack ?? err));
    write(false, err);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const agent of [AGENT, 'sofa-horst']) {
      try {
        stepContext(undefined, agent);
      } catch {
        /* the agent may be gone */
      }
    }
    await shots?.close();
  });
