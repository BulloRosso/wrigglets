import { useEffect, useMemo, useState } from 'react';
import { Link as RouterLink } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import ChevronRightOutlined from '@mui/icons-material/ChevronRightOutlined';
import ExpandMoreOutlined from '@mui/icons-material/ExpandMoreOutlined';
import { EmptyState, ErrorAlert, Loading, PageHeader, RelativeTime } from '@cw/ui';
import { api, type GovAccessResult, type GovAccessRules, type GovAccessValue, type GovAccessView, type GovReadWrite } from '../api';
import { SectionTabs } from '../components/Sections';
import { SessionMemory } from '../components/SessionMemory';
import { DATA_CLASSES, VALUES, VALUE_LABEL, effectiveFor, emptyAgent, inherited, normalizeAccess, sameAccess } from '../governance/access';

/*
 * Ontology access (docs/governance.md): which parts of the ontology each agent may read or change. Per agent: entries for
 * classes (they decide), and defaults per domain and data class (the stricter applies). Values: allowed, only under a
 * user (a signed-in person behind the task), denied. This only takes access away; the tool matrix must allow the tool.
 * Taking access away is committed at once; giving access becomes a pull request.
 */

const COLOR: Record<GovAccessValue, 'success' | 'info' | 'error'> = { allow: 'success', user: 'info', deny: 'error' };
const SHORT: Record<GovAccessValue, string> = { allow: '✓', user: 'U', deny: '✕' };

function Pair({ read, write, explicit }: { read: GovAccessValue; write: GovAccessValue; explicit?: boolean }) {
  const chip = (k: 'R' | 'W', v: GovAccessValue) => (
    <Tooltip key={k} title={`${k === 'R' ? 'Read' : 'Change'}: ${VALUE_LABEL[v]}`}>
      <Chip size="small" color={COLOR[v]} variant={explicit ? 'filled' : 'outlined'} label={`${k} ${SHORT[v]}`} sx={{ height: 20, fontSize: 11, minWidth: 40 }} />
    </Tooltip>
  );
  return (
    <Stack direction="row" spacing={0.5}>
      {chip('R', read)}
      {chip('W', write)}
    </Stack>
  );
}

/** Edits one entry (a class, a domain or a data class) of one agent. "Inherit" removes the entry. */
function EntryDialog({ target, draft, view, onApply, onClose }: { target?: { agent: string; section: 'classes' | 'domains' | 'data_classes'; key: string }; draft: GovAccessRules; view: GovAccessView; onApply: (next: GovAccessRules) => void; onClose: () => void }) {
  const [rw, setRw] = useState<{ read: GovAccessValue | 'inherit'; write: GovAccessValue | 'inherit' }>({ read: 'inherit', write: 'inherit' });
  useEffect(() => {
    if (!target) return;
    const own = (draft.agents[target.agent]?.[target.section] as Record<string, GovReadWrite | undefined> | undefined)?.[target.key];
    setRw(own ? { read: own.read, write: own.write } : { read: 'inherit', write: 'inherit' });
  }, [target, draft]);
  if (!target) return null;
  const ont = view.ontology!;
  const fallback = (k: 'read' | 'write') => (target.section === 'classes' ? inherited(draft, ont, target.agent, target.key, k) : { value: 'allow' as GovAccessValue, source: 'default' });
  const label = target.section === 'classes' ? `class ${target.key}` : target.section === 'domains' ? `domain ${target.key}` : `data class ${target.key}`;
  const apply = () => {
    const next: GovAccessRules = JSON.parse(JSON.stringify(draft)) as GovAccessRules;
    const a = (next.agents[target.agent] ??= emptyAgent());
    const sec = a[target.section] as Record<string, GovReadWrite | undefined>;
    if (rw.read === 'inherit' && rw.write === 'inherit') delete sec[target.key];
    else sec[target.key] = { read: rw.read === 'inherit' ? fallback('read').value : rw.read, write: rw.write === 'inherit' ? fallback('write').value : rw.write };
    onApply(normalizeAccess(next));
    onClose();
  };
  const select = (k: 'read' | 'write') => (
    <TextField select fullWidth label={k === 'read' ? 'Read (query actions)' : 'Change (create, update, delete, commands)'} value={rw[k]} onChange={(e) => setRw((x) => ({ ...x, [k]: e.target.value as GovAccessValue | 'inherit' }))}>
      <MenuItem value="inherit">
        {target.section === 'classes' ? `Inherit — ${VALUE_LABEL[fallback(k).value]} (${fallback(k).source})` : 'No entry — allowed'}
      </MenuItem>
      {VALUES.map((v) => (
        <MenuItem key={v} value={v}>
          {VALUE_LABEL[v]}
        </MenuItem>
      ))}
    </TextField>
  );
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        {target.agent} · {label}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {target.section === 'classes' && ont.classes[target.key] && (
            <Typography variant="body2" color="text.secondary">
              Domain {ont.classes[target.key]!.mcp_group ?? '—'}, data class {ont.classes[target.key]!.data_class}. An entry for the class decides; without it the stricter of the domain and the data-class default applies.
            </Typography>
          )}
          {select('read')}
          {select('write')}
          <Typography variant="caption" color="text.secondary">
            "Only under a user": allowed when a signed-in person is behind the task, denied for schedules and delegations. These rules only take access away; the tool matrix must allow the tool as well.
          </Typography>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={apply}>
          Apply to draft
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function ReviewDialog({ open, draft, onClose, onSaved }: { open: boolean; draft: GovAccessRules; onClose: () => void; onSaved: (r: GovAccessResult) => void }) {
  const [reason, setReason] = useState('');
  const preview = useQuery({ queryKey: ['governance-access-preview', JSON.stringify(draft)], queryFn: () => api.previewGovernanceAccess(draft), enabled: open, staleTime: 60_000 });
  const save = useMutation({ mutationFn: () => api.saveGovernanceAccess(draft, reason), onSuccess: onSaved });
  const c = preview.data?.classification;
  const loosen = c?.kind === 'loosen';
  const rows = (xs: NonNullable<typeof c>['granted']) => (
    <Table size="small">
      <TableBody>
        {xs.slice(0, 40).map((x) => (
          <TableRow key={`${x.agent}-${x.action}`}>
            <TableCell>{x.agent}</TableCell>
            <TableCell>
              {x.kind} {x.target}
            </TableCell>
            <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{x.action}</TableCell>
            <TableCell sx={{ fontSize: 12 }}>
              {VALUE_LABEL[x.from]} → {VALUE_LABEL[x.to]}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>Review the change</DialogTitle>
      <DialogContent>
        {preview.isLoading && <Loading label="Comparing with the rules in force…" />}
        <ErrorAlert error={preview.error} title="Could not compare the draft" />
        {c && (
          <Stack spacing={2}>
            {c.kind === 'none' && <Alert severity="info">The draft gives every agent the same access to every ontology action.</Alert>}
            {c.kind === 'tighten' && <Alert severity="success">This change only takes access away. It is committed to the config repository and applied at once.</Alert>}
            {loosen && <Alert severity="warning">This change gives access. It becomes a pull request on the Git host and applies after an owner approved and merged it.</Alert>}
            {c.granted.length > 0 && (
              <Box>
                <Typography variant="subtitle2">Access given ({c.granted.length} actions)</Typography>
                {rows(c.granted)}
              </Box>
            )}
            {c.removed.length > 0 && (
              <Box>
                <Typography variant="subtitle2">Access taken away ({c.removed.length} actions)</Typography>
                {rows(c.removed)}
              </Box>
            )}
            <Box>
              <Typography variant="subtitle2">What would change for recent calls</Typography>
              {preview.data?.replay.changes.length ? (
                <Table size="small">
                  <TableBody>
                    {preview.data.replay.changes.map((x) => (
                      <TableRow key={`${x.agent}-${x.tool}-${x.identity}-${x.upn ?? ''}`}>
                        <TableCell>{x.agent}</TableCell>
                        <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{x.tool}</TableCell>
                        <TableCell sx={{ fontSize: 12 }}>{x.identity === 'user' ? x.upn : 'service'}</TableCell>
                        <TableCell>
                          <Chip size="small" label={x.before} color={x.before === 'allow' ? 'success' : 'default'} sx={{ height: 20 }} /> → <Chip size="small" label={x.after} color={x.after === 'allow' ? 'success' : 'error'} sx={{ height: 20 }} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  {preview.data?.replay.error ?? `None of the last ${preview.data?.replay.calls ?? 0} distinct calls would be decided differently.`}
                </Typography>
              )}
            </Box>
            {c.kind !== 'none' && <TextField label={loosen ? 'Reason (shown in the pull request)' : 'Reason (in the commit message)'} value={reason} onChange={(e) => setReason(e.target.value)} multiline minRows={2} />}
            <ErrorAlert error={save.error} title="Could not save" />
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Back to the draft</Button>
        <Button variant="contained" color={loosen ? 'warning' : 'primary'} disabled={!c || c.kind === 'none' || save.isPending || (loosen && reason.trim().length < 3)} onClick={() => save.mutate()}>
          {loosen ? 'Open pull request' : 'Apply now'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function ByClass({ view, draft, edit }: { view: GovAccessView; draft: GovAccessRules; edit: (agent: string, section: 'classes' | 'domains', key: string) => void }) {
  const ont = view.ontology!;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const domains = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const [c, info] of Object.entries(ont.classes)) m.set(info.mcp_group ?? 'other', [...(m.get(info.mcp_group ?? 'other') ?? []), c]);
    return [...m.entries()].map(([d, cs]) => [d, cs.sort()] as const).sort(([a], [b]) => a.localeCompare(b));
  }, [ont]);
  return (
    <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: '70vh' }}>
      <Table size="small" stickyHeader>
        <TableHead>
          <TableRow>
            <TableCell sx={{ position: 'sticky', left: 0, zIndex: 3, bgcolor: 'background.paper', minWidth: 140 }}>Agent</TableCell>
            {domains.map(([d, cs]) =>
              open[d] ? (
                cs.map((c, i) => (
                  <TableCell key={c} sx={{ minWidth: 100, verticalAlign: 'bottom', borderLeft: i === 0 ? 1 : 0, borderColor: 'divider' }}>
                    {i === 0 && (
                      <Button size="small" startIcon={<ExpandMoreOutlined />} onClick={() => setOpen((o) => ({ ...o, [d]: false }))} sx={{ display: 'flex', mb: 0.5, textTransform: 'none', fontWeight: 700 }}>
                        {d}
                      </Button>
                    )}
                    <Typography variant="caption" sx={{ display: 'block', fontWeight: 600 }}>
                      {c}
                    </Typography>
                    <Typography variant="caption" color={ont.classes[c]!.data_class === 'confidential' ? 'error' : 'text.secondary'} sx={{ display: 'block' }}>
                      {ont.classes[c]!.data_class}
                    </Typography>
                  </TableCell>
                ))
              ) : (
                <TableCell key={d} sx={{ minWidth: 130, borderLeft: 1, borderColor: 'divider' }}>
                  <Button size="small" startIcon={<ChevronRightOutlined />} onClick={() => setOpen((o) => ({ ...o, [d]: true }))} sx={{ textTransform: 'none', fontWeight: 700 }}>
                    {d}
                  </Button>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', pl: 1 }}>
                    {cs.length} classes
                  </Typography>
                </TableCell>
              ),
            )}
          </TableRow>
        </TableHead>
        <TableBody>
          {view.agents.map((a) => (
            <TableRow key={a} hover>
              <TableCell sx={{ position: 'sticky', left: 0, zIndex: 1, bgcolor: 'background.paper', fontWeight: 600 }}>{a}</TableCell>
              {domains.map(([d, cs]) =>
                open[d] ? (
                  cs.map((c, i) => {
                    const e = effectiveFor(draft, ont, a, c);
                    return (
                      <TableCell key={c} onClick={() => edit(a, 'classes', c)} sx={{ cursor: 'pointer', borderLeft: i === 0 ? 1 : 0, borderColor: 'divider' }} data-cell={`${a}|${c}`}>
                        <Pair read={e.read} write={e.write} explicit={e.explicit} />
                      </TableCell>
                    );
                  })
                ) : (
                  <TableCell key={d} onClick={() => edit(a, 'domains', d)} sx={{ cursor: 'pointer', borderLeft: 1, borderColor: 'divider' }} data-cell={`${a}|domain:${d}`}>
                    <DomainSummary view={view} draft={draft} agent={a} classes={cs} />
                  </TableCell>
                ),
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function DomainSummary({ view, draft, agent, classes }: { view: GovAccessView; draft: GovAccessRules; agent: string; classes: string[] }) {
  const effs = classes.map((c) => effectiveFor(draft, view.ontology!, agent, c));
  const count = (k: 'read' | 'write') => effs.filter((e) => e[k] !== 'allow').length;
  if (!count('read') && !count('write')) return <Typography variant="caption" color="text.disabled">no restriction</Typography>;
  return (
    <Stack direction="row" spacing={0.5}>
      {count('read') > 0 && <Chip size="small" color="error" variant="outlined" label={`R limited ${count('read')}/${classes.length}`} sx={{ height: 20, fontSize: 11 }} />}
      {count('write') > 0 && <Chip size="small" color="error" variant="outlined" label={`W limited ${count('write')}/${classes.length}`} sx={{ height: 20, fontSize: 11 }} />}
    </Stack>
  );
}

function Defaults({ view, draft, edit }: { view: GovAccessView; draft: GovAccessRules; edit: (agent: string, section: 'domains' | 'data_classes', key: string) => void }) {
  const domains = [...new Set(Object.values(view.ontology!.classes).map((c) => c.mcp_group).filter((x): x is string => !!x))].sort();
  const cell = (agent: string, section: 'domains' | 'data_classes', key: string) => {
    const own = (draft.agents[agent]?.[section] as Record<string, GovReadWrite | undefined> | undefined)?.[key];
    return (
      <TableCell key={`${section}-${key}`} onClick={() => edit(agent, section, key)} sx={{ cursor: 'pointer' }} data-cell={`${agent}|${section}:${key}`}>
        {own ? <Pair read={own.read} write={own.write} explicit /> : <Typography variant="caption" color="text.disabled">no entry</Typography>}
      </TableCell>
    );
  };
  return (
    <TableContainer component={Paper} variant="outlined">
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell>Agent</TableCell>
            {DATA_CLASSES.map((d) => (
              <TableCell key={d}>Data class {d}</TableCell>
            ))}
            {domains.map((d) => (
              <TableCell key={d}>Domain {d}</TableCell>
            ))}
          </TableRow>
        </TableHead>
        <TableBody>
          {view.agents.map((a) => (
            <TableRow key={a} hover>
              <TableCell sx={{ fontWeight: 600 }}>{a}</TableCell>
              {DATA_CLASSES.map((d) => cell(a, 'data_classes', d))}
              {domains.map((d) => cell(a, 'domains', d))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

export function GovernanceAccessPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['governance-access'], queryFn: api.governanceAccess, refetchInterval: 15_000 });
  const [draft, setDraft] = useState<GovAccessRules | undefined>();
  const [editing, setEditing] = useState<{ agent: string; section: 'classes' | 'domains' | 'data_classes'; key: string } | undefined>();
  const [reviewing, setReviewing] = useState(false);
  const [result, setResult] = useState<GovAccessResult | undefined>();
  const view = q.data;
  useEffect(() => {
    if (view && !draft) setDraft(normalizeAccess(view.access));
  }, [view, draft]);
  const dirty = !!view && !!draft && !sameAccess(view.access, draft);
  return (
    <>
      <PageHeader
        overline="Data governance"
        title="Ontology access"
        subtitle="Which parts of the ontology each agent may read or change — on top of the tool matrix, never beyond it"
        actions={
          <Stack direction="row" spacing={1}>
            <Button disabled={!dirty} onClick={() => view && setDraft(normalizeAccess(view.access))}>
              Discard draft
            </Button>
            <Button variant="contained" disabled={!dirty} onClick={() => setReviewing(true)}>
              Review and save
            </Button>
          </Stack>
        }
      />
      {q.isLoading && <Loading />}
      <ErrorAlert error={q.error} title="Could not load the ontology access" />
      {view && !view.ontology && <Alert severity="error">The ontology of the enterprise core is not available, so the access rules cannot be shown.</Alert>}
      {view?.ontology && draft && (
        <>
          <Stack spacing={1.5} sx={{ mb: 2 }}>
            {view.mode !== 'enforce' && (
              <Alert severity="info">
                Mode <b>{view.mode}</b>: {view.mode === 'observe' ? 'decisions are recorded but nothing is blocked.' : 'the gateway does not ask the governance server.'} Switch to enforce on the <Link component={RouterLink} to="/governance">overview</Link>.
              </Alert>
            )}
            {view.pending.map((p) => (
              <Alert key={p.id} severity="warning">
                Waiting for review: {p.title} (<RelativeTime iso={p.createdAt} />){p.pr && <> — <Link href={p.pr.url} target="_blank" rel="noreferrer">pull request #{p.pr.number}</Link></>}
              </Alert>
            ))}
            {result && (
              <Alert severity={result.applied === 'proposal' ? 'warning' : 'success'} onClose={() => setResult(undefined)}>
                {result.applied === 'direct' && `Applied: access taken away from ${result.classification.removed.length} actions. Committed ${result.commit?.slice(0, 10) ?? ''}.`}
                {result.applied === 'proposal' && (
                  <>
                    Pull request opened for review{result.proposal?.pr && <>: <Link href={result.proposal.pr.url} target="_blank" rel="noreferrer">#{result.proposal.pr.number}</Link></>}. The access applies after an owner merged it.
                  </>
                )}
                {result.applied === 'none' && 'Nothing to change.'}
              </Alert>
            )}
            {dirty && <Alert severity="info">Unsaved draft. Review it to see whether it applies at once or needs a pull request.</Alert>}
            {view.errors.length > 0 && <Alert severity="error">The governance files have errors: {view.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}</Alert>}
          </Stack>
          <Stack direction="row" spacing={1} sx={{ mb: 1.5, alignItems: 'center' }} useFlexGap>
            <Typography variant="caption" color="text.secondary">Legend:</Typography>
            <Pair read="allow" write="allow" />
            <Typography variant="caption">read / change allowed</Typography>
            <Pair read="user" write="deny" explicit />
            <Typography variant="caption">read only under a user, change denied</Typography>
            <Typography variant="caption" color="text.secondary">· filled = set for this class, outlined = inherited</Typography>
          </Stack>
          {Object.keys(view.ontology.classes).length === 0 ? (
            <EmptyState title="No classes" text="The ontology in force has no classes." />
          ) : (
            <SectionTabs
              tabs={[
                { id: 'classes', label: 'By class', render: () => <ByClass view={view} draft={draft} edit={(agent, section, key) => setEditing({ agent, section, key })} /> },
                { id: 'defaults', label: 'Defaults per agent', render: () => <Defaults view={view} draft={draft} edit={(agent, section, key) => setEditing({ agent, section, key })} /> },
                { id: 'session', label: 'Session memory', render: () => <SessionMemory /> },
              ]}
            />
          )}
          <EntryDialog target={editing} draft={draft} view={view} onApply={setDraft} onClose={() => setEditing(undefined)} />
          <ReviewDialog
            open={reviewing}
            draft={draft}
            onClose={() => setReviewing(false)}
            onSaved={(r) => {
              setReviewing(false);
              setResult(r);
              setDraft(undefined);
              void qc.invalidateQueries({ queryKey: ['governance-access'] });
              void qc.invalidateQueries({ queryKey: ['governance-overview'] });
            }}
          />
        </>
      )}
    </>
  );
}
