import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireExtension } from '../extensions/api.js';
import type { ExtensionService } from '../extensions/service.js';
import type { AdminAudit } from '../registry.js';
import { GOVERNANCE_ID } from './manifest.js';
import { MODES, accessSchema, flowSchema, toolsSchema } from './matrix.js';
import type { GovernanceService } from './service.js';

/** Admin console routes of the data governance extension (behind Platform.Admin, only while installed). */
export function governanceRouter(ext: ExtensionService, gov: GovernanceService, audit: AdminAudit, by: (req: Request) => string): Router {
  const r = Router();
  const json = express.json({ limit: '1mb' });
  r.use('/governance', requireExtension(ext, GOVERNANCE_ID));

  const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err: unknown) => {
      const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : undefined;
      if (status && !(err instanceof z.ZodError)) return res.status(status).json({ error: (err as Error).message });
      next(err);
    });

  r.get('/governance/overview', handle(async (_req, res) => res.json(await gov.overview())));
  r.get('/governance/matrix', handle(async (_req, res) => res.json(await gov.matrix())));
  r.get('/governance/files', handle(async (_req, res) => res.json(await gov.files())));

  r.post(
    '/governance/matrix/preview',
    json,
    handle(async (req, res) => res.json(await gov.preview(toolsSchema.parse(req.body?.tools)))),
  );
  r.put(
    '/governance/matrix',
    json,
    handle(async (req, res) => {
      const body = z.object({ tools: toolsSchema, reason: z.string().max(2000).default('') }).parse(req.body);
      const out = await gov.changeMatrix(by(req), body.tools, body.reason);
      await audit.write({ by: by(req), action: `governance.matrix.${out.applied}`, target: 'tool matrix', details: { granted: out.classification.granted.length, removed: out.classification.removed.length, proposal: out.proposal?.id, commit: out.commit ?? undefined } });
      res.json(out);
    }),
  );
  // tool definitions (ASI04): approved fingerprints and the toolkit's scanner findings
  const toolNames = z.object({ tools: z.array(z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/)).min(1).max(200), reason: z.string().max(2000).default('') });
  r.get('/governance/definitions', handle(async (_req, res) => res.json(await gov.definitions())));
  r.post('/governance/definitions/scan', handle(async (_req, res) => res.json(await gov.scanTools(true))));
  r.post(
    '/governance/definitions/approve',
    json,
    handle(async (req, res) => {
      const body = toolNames.parse(req.body);
      const out = await gov.approveDefinitions(by(req), body.tools, body.reason);
      await audit.write({ by: by(req), action: `governance.definitions.approve.${out.applied}`, target: body.tools.join(', '), details: { proposal: 'proposal' in out ? out.proposal?.id : undefined } });
      res.json(out);
    }),
  );
  r.post(
    '/governance/definitions/revoke',
    json,
    handle(async (req, res) => {
      const body = toolNames.parse(req.body);
      const out = await gov.revokeDefinitions(by(req), body.tools, body.reason);
      await audit.write({ by: by(req), action: `governance.definitions.revoke.${out.applied}`, target: body.tools.join(', '), details: { commit: 'commit' in out ? out.commit : undefined } });
      res.json(out);
    }),
  );
  r.post(
    '/governance/definitions/pin-current',
    handle(async (req, res) => {
      const out = await gov.pinCurrent(by(req));
      await audit.write({ by: by(req), action: 'governance.definitions.pin-current', target: 'tool definitions', details: { pinned: out.pinned, flagged: out.flagged } });
      res.json(out);
    }),
  );

  // session memory
  r.get('/governance/flow', handle(async (_req, res) => res.json(await gov.flow())));
  r.put(
    '/governance/flow',
    json,
    handle(async (req, res) => {
      const body = z.object({ flow: flowSchema, reason: z.string().max(2000).default('') }).parse(req.body);
      const out = await gov.changeFlow(by(req), body.flow, body.reason);
      await audit.write({ by: by(req), action: `governance.flow.${out.applied}`, target: 'session memory', details: { loosened: out.classification.loosened, tightened: out.classification.tightened } });
      res.json(out);
    }),
  );

  r.get('/governance/access', handle(async (_req, res) => res.json(await gov.access())));
  r.post(
    '/governance/access/preview',
    json,
    handle(async (req, res) => res.json(await gov.previewAccess(accessSchema.parse(req.body?.access)))),
  );
  r.put(
    '/governance/access',
    json,
    handle(async (req, res) => {
      const body = z.object({ access: accessSchema, reason: z.string().max(2000).default('') }).parse(req.body);
      const out = await gov.changeAccess(by(req), body.access, body.reason);
      await audit.write({ by: by(req), action: `governance.access.${out.applied}`, target: 'ontology access', details: { granted: out.classification.granted.length, removed: out.classification.removed.length, proposal: 'proposal' in out ? out.proposal?.id : undefined, commit: 'commit' in out ? (out.commit ?? undefined) : undefined } });
      res.json(out);
    }),
  );
  r.put(
    '/governance/mode',
    json,
    handle(async (req, res) => {
      const body = z.object({ mode: z.enum(MODES), reason: z.string().max(2000).default('') }).parse(req.body);
      const out = await gov.setMode(by(req), body.mode, body.reason);
      await audit.write({ by: by(req), action: `governance.mode.${out.applied}`, target: `${out.from} → ${out.to}`, details: { proposal: out.proposal?.id, commit: out.commit ?? undefined } });
      res.json(out);
    }),
  );

  const q = (v: unknown) => (typeof v === 'string' && v ? encodeURIComponent(v) : undefined);
  r.get(
    '/governance/decisions',
    handle(async (req, res) => {
      const params = Object.entries({ limit: q(req.query.limit) ?? '300', agent: q(req.query.agent), outcome: q(req.query.outcome), event_type: q(req.query.type), since: q(req.query.since), q: q(req.query.q) })
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
      res.json(await gov.call('GET', `/v1/audit?${params}`));
    }),
  );
  r.post(
    '/governance/ledger/verify',
    handle(async (req, res) => {
      const v = await gov.call<{ valid: boolean; entries: number }>('GET', '/v1/audit/verify');
      await audit.write({ by: by(req), action: 'governance.ledger.verify', target: 'audit ledger', details: { valid: v.valid, entries: v.entries } });
      res.json(v);
    }),
  );
  r.post('/governance/apply', handle(async (req, res) => res.json(await gov.tick(by(req)))));

  // evidence of the OWASP Top 10 suite (scripts/governance/e2e-owasp.mjs)
  const check = z.object({ name: z.string().max(300), ok: z.boolean(), detail: z.string().max(2000).optional() });
  const owaspBody = z.object({
    runAt: z.string().max(40),
    ok: z.boolean(),
    risks: z.array(z.object({ id: z.string().regex(/^ASI\d{2}$/), risk: z.string().max(100), status: z.enum(['covered', 'partial', 'gap', 'failed']), checks: z.array(check).max(50), gaps: z.array(z.string().max(500)).max(10) })).length(10),
  });
  r.get('/governance/owasp', handle(async (_req, res) => res.json(await gov.owasp())));
  r.put(
    '/governance/owasp',
    json,
    handle(async (req, res) => {
      const body = owaspBody.parse(req.body);
      await gov.setOwasp({ ...body, by: by(req) });
      await audit.write({ by: by(req), action: 'governance.owasp', target: 'OWASP suite', details: { ok: body.ok, statuses: body.risks.map((x) => `${x.id}:${x.status}`).join(' ') } });
      res.status(204).end();
    }),
  );
  return r;
}
