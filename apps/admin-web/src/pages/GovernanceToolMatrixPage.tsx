import { useEffect, useMemo, useState } from 'react';
import { Link as RouterLink } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Autocomplete from '@mui/material/Autocomplete';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormGroup from '@mui/material/FormGroup';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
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
import { api, type GovCell, type GovChangeResult, type GovMatrix, type GovMatrixView, type GovRole } from '../api';
import { SectionTabs } from '../components/Sections';
import { ROLES, ROLE_LABEL, effective, emptyCell, grantsAnything, normalize, sameMatrix, upstreamOf, type Effective } from '../governance/matrix';

/*
 * The tool matrix (docs/governance.md): which agent may use which MCP tool as the service identity (no person behind
 * the task) or under which users (roles for the agent, or named people). Edits collect in a draft; saving shows what
 * changes. Removing access is committed at once; granting access becomes a pull request that an owner reviews.
 */

const PATTERN = /^[a-z0-9_*-]{1,100}$/;

function Marks({ e, compact }: { e: Effective; compact?: boolean }) {
  if (!e.rules.length) return <Typography variant="caption" color="text.disabled">no rule</Typography>;
  if (!e.service && !e.roles.length && !e.people.length) return <Chip size="small" label="denied" variant="outlined" sx={{ height: 20, fontSize: 11 }} />;
  return (
    <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: compact ? 'nowrap' : 'wrap', alignItems: 'center' }}>
      {e.service && (
        <Tooltip title="Service identity: allowed without a signed-in person (schedules, delegations)">
          <Chip size="small" color="success" label="S" sx={{ height: 20, fontSize: 11, fontWeight: 700 }} />
        </Tooltip>
      )}
      {e.roles.length > 0 && (
        <Tooltip title={`Under a user with role ${e.roles.map((r) => ROLE_LABEL[r]).join(', ')}`}>
          <Chip size="small" color="primary" variant="outlined" label={e.roles.length === 3 ? 'all roles' : e.roles.map((r) => ROLE_LABEL[r][0]).join(' ')} sx={{ height: 20, fontSize: 11 }} />
        </Tooltip>
      )}
      {e.people.length > 0 && (
        <Tooltip title={`Named: ${e.people.join(', ')}`}>
          <Chip size="small" variant="outlined" label={`+${e.people.length}`} sx={{ height: 20, fontSize: 11 }} />
        </Tooltip>
      )}
    </Stack>
  );
}

/** Edits one rule (pattern) of one agent in the draft. */
function RuleDialog({
  open,
  agent,
  tool,
  pattern: initialPattern,
  draft,
  people,
  onApply,
  onClose,
}: {
  open: boolean;
  agent: string;
  /** Opened from a tool cell: offers the deciding rule or a rule for this tool only. */
  tool?: string;
  /** Opened for a rule (or a new pattern when not in the draft). */
  pattern?: string;
  draft: GovMatrix;
  people: string[];
  onApply: (next: GovMatrix) => void;
  onClose: () => void;
}) {
  const cells = draft.agents[agent] ?? {};
  const eff = tool ? effective(draft, agent, tool) : undefined;
  const deciding = eff?.rules.length === 1 ? eff.rules[0] : undefined;
  const choices = tool ? [...new Set([...(deciding && deciding !== tool ? [deciding] : []), tool])] : [initialPattern ?? ''];
  const [target, setTarget] = useState(choices[0] ?? '');
  const [pattern, setPattern] = useState(initialPattern ?? '');
  const [cell, setCell] = useState<GovCell>(emptyCell());
  const p = tool ? target : pattern;
  useEffect(() => {
    if (!open) return;
    const first = tool ? (cells[tool] ? tool : (choices[0] ?? tool)) : (initialPattern ?? '');
    setTarget(first);
    setPattern(initialPattern ?? '');
    const base = cells[first] ?? (tool && eff && eff.rules.length ? { service: eff.service, roles: eff.roles, people: eff.people } : emptyCell());
    setCell({ ...base, roles: [...base.roles], people: [...base.people] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agent, tool, initialPattern]);
  useEffect(() => {
    if (!open || !tool) return;
    const base = cells[target] ?? (eff && eff.rules.length ? { service: eff.service, roles: eff.roles, people: eff.people } : emptyCell());
    setCell({ ...base, roles: [...base.roles], people: [...base.people] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);
  const exists = !!cells[p];
  const valid = PATTERN.test(p);
  const apply = (remove = false) => {
    const next: GovMatrix = JSON.parse(JSON.stringify(draft)) as GovMatrix;
    const a = (next.agents[agent] ??= {});
    if (remove) delete a[p];
    else a[p] = { service: cell.service, roles: ROLES.filter((r) => cell.roles.includes(r)), people: [...new Set(cell.people.map((x) => x.trim().toLowerCase()).filter(Boolean))] };
    onApply(normalize(next));
    onClose();
  };
  const toggleRole = (r: GovRole) => setCell((c) => ({ ...c, roles: c.roles.includes(r) ? c.roles.filter((x) => x !== r) : [...c.roles, r] }));
  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        {agent}
        {tool ? ` · ${tool}` : p ? ` · rule ${p}` : ' · new rule'}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 0.5 }}>
          {tool && (
            <>
              <Typography variant="body2" color="text.secondary">
                {eff?.rules.length ? (
                  <>
                    Decided now by rule <code>{eff.rules.join(', ')}</code>.
                  </>
                ) : (
                  'No rule matches this tool: it is denied.'
                )}
              </Typography>
              {choices.length > 1 && (
                <RadioGroup value={target} onChange={(e) => setTarget(e.target.value)}>
                  {choices.map((c) => (
                    <FormControlLabel key={c} value={c} control={<Radio size="small" />} label={c === tool ? <>A rule for this tool only{cells[c] ? '' : ' (new)'}</> : <>Change rule <code>{c}</code> (all tools it matches)</>} />
                  ))}
                </RadioGroup>
              )}
            </>
          )}
          {!tool && !initialPattern && <TextField label="Pattern" value={pattern} onChange={(e) => setPattern(e.target.value.trim())} placeholder="crm__* or erp__get_inventory" helperText="<upstream>__<tool>, * matches any characters; the most specific pattern decides" error={!!pattern && !valid} autoFocus />}
          <FormControlLabel control={<Switch checked={cell.service} onChange={(e) => setCell((c) => ({ ...c, service: e.target.checked }))} />} label={<><b>Service identity</b> — allowed when no person is behind the task (schedules, delegations from other agents)</>} />
          <Box>
            <Typography variant="subtitle2">Under a user with one of these roles for {agent}</Typography>
            <FormGroup row>
              {ROLES.map((r) => (
                <FormControlLabel key={r} control={<Checkbox size="small" checked={cell.roles.includes(r)} onChange={() => toggleRole(r)} />} label={ROLE_LABEL[r]} />
              ))}
            </FormGroup>
          </Box>
          <Autocomplete
            multiple
            freeSolo
            options={people}
            value={cell.people}
            onChange={(_, v) => setCell((c) => ({ ...c, people: (v as string[]).map((x) => x.trim().toLowerCase()).filter((x) => /^[^@\s]+@[^@\s]+$/.test(x)) }))}
            renderInput={(params) => <TextField {...params} label="Named people (e-mail)" helperText="Allowed under these users whatever their roles" />}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        {exists && (
          <Button color="error" onClick={() => apply(true)} sx={{ mr: 'auto' }}>
            Remove rule
          </Button>
        )}
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={!valid} onClick={() => apply(false)}>
          Apply to draft
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function ReviewDialog({ open, draft, onClose, onSaved }: { open: boolean; draft: GovMatrix; onClose: () => void; onSaved: (r: GovChangeResult) => void }) {
  const [reason, setReason] = useState('');
  const preview = useQuery({ queryKey: ['governance-preview', JSON.stringify(draft)], queryFn: () => api.previewGovernanceMatrix(draft), enabled: open, staleTime: 60_000 });
  const save = useMutation({ mutationFn: () => api.saveGovernanceMatrix(draft, reason), onSuccess: onSaved });
  const c = preview.data?.classification;
  const loosen = c?.kind === 'loosen';
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>Review the change</DialogTitle>
      <DialogContent>
        {preview.isLoading && <Loading label="Comparing with the rules in force…" />}
        <ErrorAlert error={preview.error} title="Could not compare the draft" />
        {c && (
          <Stack spacing={2}>
            {c.kind === 'none' && <Alert severity="info">The draft gives every agent the same access as the rules in force.</Alert>}
            {c.kind === 'tighten' && <Alert severity="success">This change only removes access. It is committed to the config repository and applied at once.</Alert>}
            {loosen && <Alert severity="warning">This change grants access. It becomes a pull request on the Git host and applies after an owner approved and merged it.</Alert>}
            {c.granted.length > 0 && (
              <Box>
                <Typography variant="subtitle2">Access granted ({c.granted.length})</Typography>
                <Table size="small">
                  <TableBody>
                    {c.granted.slice(0, 40).map((g) => (
                      <TableRow key={`g-${g.agent}-${g.tool}`}>
                        <TableCell>{g.agent}</TableCell>
                        <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{g.tool.replace(/zz/g, '*')}</TableCell>
                        <TableCell sx={{ fontSize: 12 }}>{g.who}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Box>
            )}
            {c.removed.length > 0 && (
              <Box>
                <Typography variant="subtitle2">Access removed ({c.removed.length})</Typography>
                <Table size="small">
                  <TableBody>
                    {c.removed.slice(0, 40).map((g) => (
                      <TableRow key={`r-${g.agent}-${g.tool}`}>
                        <TableCell>{g.agent}</TableCell>
                        <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{g.tool.replace(/zz/g, '*')}</TableCell>
                        <TableCell sx={{ fontSize: 12 }}>{g.who}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Box>
            )}
            <Box>
              <Typography variant="subtitle2">What would change for recent calls</Typography>
              {preview.data?.replay.error ? (
                <Typography variant="body2" color="text.secondary">{preview.data.replay.error}</Typography>
              ) : preview.data?.replay.changes.length ? (
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Agent</TableCell>
                      <TableCell>Tool</TableCell>
                      <TableCell>Identity</TableCell>
                      <TableCell>Now → then</TableCell>
                    </TableRow>
                  </TableHead>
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
                  None of the last {preview.data?.replay.calls ?? 0} distinct calls would be decided differently.
                </Typography>
              )}
            </Box>
            {c.kind !== 'none' && <TextField label={loosen ? 'Reason (shown in the pull request)' : 'Reason (in the commit message)'} value={reason} onChange={(e) => setReason(e.target.value)} multiline minRows={2} required={loosen} />}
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

function Grid({ view, draft, edit }: { view: GovMatrixView; draft: GovMatrix; edit: (agent: string, tool?: string, pattern?: string) => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const byUpstream = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const t of view.known) m.set(upstreamOf(t.name), [...(m.get(upstreamOf(t.name)) ?? []), t.name]);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [view.known]);
  const desc = useMemo(() => new Map(view.known.map((t) => [t.name, t.description])), [view.known]);
  if (!view.agents.length) return <EmptyState title="No agents" text="Create an agent first." />;
  return (
    <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: '70vh' }}>
      <Table size="small" stickyHeader>
        <TableHead>
          <TableRow>
            <TableCell sx={{ position: 'sticky', left: 0, zIndex: 3, bgcolor: 'background.paper', minWidth: 140 }}>Agent</TableCell>
            {byUpstream.map(([u, tools]) =>
              open[u] ? (
                tools.map((t, i) => (
                  <TableCell key={t} sx={{ minWidth: 96, verticalAlign: 'bottom', borderLeft: i === 0 ? 1 : 0, borderColor: 'divider' }}>
                    {i === 0 && (
                      <Button size="small" startIcon={<ExpandMoreOutlined />} onClick={() => setOpen((o) => ({ ...o, [u]: false }))} sx={{ display: 'flex', mb: 0.5, textTransform: 'none', fontWeight: 700 }}>
                        {u}
                      </Button>
                    )}
                    <Tooltip title={desc.get(t) ?? t}>
                      <Typography variant="caption" sx={{ fontFamily: 'monospace', display: 'block', wordBreak: 'break-all', lineHeight: 1.2 }}>
                        {t.slice(u.length + 2)}
                      </Typography>
                    </Tooltip>
                  </TableCell>
                ))
              ) : (
                <TableCell key={u} sx={{ minWidth: 120, borderLeft: 1, borderColor: 'divider' }}>
                  <Button size="small" startIcon={<ChevronRightOutlined />} onClick={() => setOpen((o) => ({ ...o, [u]: true }))} sx={{ textTransform: 'none', fontWeight: 700 }}>
                    {u}
                  </Button>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', pl: 1 }}>
                    {tools.length} tools
                  </Typography>
                </TableCell>
              ),
            )}
          </TableRow>
        </TableHead>
        <TableBody>
          {view.agents.map((a) => (
            <TableRow key={a} hover>
              <TableCell sx={{ position: 'sticky', left: 0, zIndex: 1, bgcolor: 'background.paper', fontWeight: 600 }}>
                <Link component={RouterLink} to={`/agents/${a}`} underline="hover" color="inherit">
                  {a}
                </Link>
              </TableCell>
              {byUpstream.map(([u, tools]) =>
                open[u] ? (
                  tools.map((t, i) => (
                    <TableCell key={t} onClick={() => edit(a, t)} sx={{ cursor: 'pointer', borderLeft: i === 0 ? 1 : 0, borderColor: 'divider' }} data-cell={`${a}|${t}`}>
                      <Marks e={effective(draft, a, t)} compact />
                    </TableCell>
                  ))
                ) : (
                  <TableCell key={u} onClick={() => edit(a, undefined, `${u}__*`)} sx={{ cursor: 'pointer', borderLeft: 1, borderColor: 'divider' }} data-cell={`${a}|${u}__*`}>
                    <Summary draft={draft} agent={a} tools={tools} />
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

function Summary({ draft, agent, tools }: { draft: GovMatrix; agent: string; tools: string[] }) {
  const effs = tools.map((t) => effective(draft, agent, t));
  const service = effs.filter((e) => e.service).length;
  const user = effs.filter((e) => e.roles.length || e.people.length).length;
  if (!service && !user) return <Typography variant="caption" color="text.disabled">none</Typography>;
  return (
    <Stack direction="row" spacing={0.5}>
      <Tooltip title={`${service} of ${tools.length} tools allowed as the service identity`}>
        <Chip size="small" color={service ? 'success' : 'default'} variant={service === tools.length ? 'filled' : 'outlined'} label={`S ${service}/${tools.length}`} sx={{ height: 20, fontSize: 11 }} />
      </Tooltip>
      <Tooltip title={`${user} of ${tools.length} tools allowed under some users`}>
        <Chip size="small" color={user ? 'primary' : 'default'} variant="outlined" label={`U ${user}/${tools.length}`} sx={{ height: 20, fontSize: 11 }} />
      </Tooltip>
    </Stack>
  );
}

function Rules({ view, draft, edit }: { view: GovMatrixView; draft: GovMatrix; edit: (agent: string, tool?: string, pattern?: string) => void }) {
  const [agent, setAgent] = useState(view.agents[0] ?? '');
  const cells = Object.entries(draft.agents[agent] ?? {});
  const covered = (p: string) => view.known.filter((t) => effective(draft, agent, t.name).rules.includes(p)).length;
  return (
    <Card variant="outlined">
      <CardContent>
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center', mb: 2 }}>
          <TextField select size="small" label="Agent" value={agent} onChange={(e) => setAgent(e.target.value)} sx={{ minWidth: 200 }}>
            {view.agents.map((a) => (
              <MenuItem key={a} value={a}>
                {a}
              </MenuItem>
            ))}
          </TextField>
          <Button variant="outlined" onClick={() => edit(agent)} disabled={!agent}>
            Add rule
          </Button>
          <Typography variant="body2" color="text.secondary">
            The most specific pattern decides; a tool no pattern matches is denied.
          </Typography>
        </Stack>
        {cells.length === 0 ? (
          <EmptyState title="No rules" text={`${agent} may not use any MCP tool.`} />
        ) : (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Pattern</TableCell>
                <TableCell>Decides for</TableCell>
                <TableCell>Service identity</TableCell>
                <TableCell>Roles</TableCell>
                <TableCell>Named people</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {cells.map(([p, c]) => (
                <TableRow key={p} hover>
                  <TableCell sx={{ fontFamily: 'monospace' }}>{p}</TableCell>
                  <TableCell>{covered(p)} known tools</TableCell>
                  <TableCell>{c.service ? <Chip size="small" color="success" label="allowed" sx={{ height: 20 }} /> : <Typography variant="caption" color="text.secondary">denied</Typography>}</TableCell>
                  <TableCell>{c.roles.length ? c.roles.map((r) => ROLE_LABEL[r]).join(', ') : '—'}</TableCell>
                  <TableCell sx={{ fontSize: 12 }}>{c.people.length ? c.people.join(', ') : '—'}</TableCell>
                  <TableCell align="right">
                    <Button size="small" onClick={() => edit(agent, undefined, p)}>
                      Edit
                    </Button>
                    {!grantsAnything(c) && <Chip size="small" label="deny" variant="outlined" sx={{ ml: 1, height: 20 }} />}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

export function GovernanceToolMatrixPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['governance-matrix'], queryFn: api.governanceMatrix, refetchInterval: 15_000 });
  const [draft, setDraft] = useState<GovMatrix | undefined>();
  const [editing, setEditing] = useState<{ agent: string; tool?: string; pattern?: string } | undefined>();
  const [reviewing, setReviewing] = useState(false);
  const [result, setResult] = useState<GovChangeResult | undefined>();
  const view = q.data;
  useEffect(() => {
    if (view && !draft) setDraft(normalize(view.tools));
  }, [view, draft]);
  const dirty = !!view && !!draft && !sameMatrix(view.tools, draft);
  const people = useMemo(() => (view?.people ?? []).map((p) => p.upn), [view]);
  return (
    <>
      <PageHeader
        overline="Data governance"
        title="Tool matrix"
        subtitle="Which agent may use which MCP tool: as the service identity (no person behind the task) or under which users"
        actions={
          <Stack direction="row" spacing={1}>
            <Button disabled={!dirty} onClick={() => view && setDraft(normalize(view.tools))}>
              Discard draft
            </Button>
            <Button variant="contained" disabled={!dirty} onClick={() => setReviewing(true)}>
              Review and save
            </Button>
          </Stack>
        }
      />
      {q.isLoading && <Loading />}
      <ErrorAlert error={q.error} title="Could not load the tool matrix" />
      {view && draft && (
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
                {result.applied === 'direct' && `Applied: access removed (${result.classification.removed.length}). Committed ${result.commit?.slice(0, 10) ?? ''}.`}
                {result.applied === 'proposal' && (
                  <>
                    Pull request opened for review{result.proposal?.pr && <>: <Link href={result.proposal.pr.url} target="_blank" rel="noreferrer">#{result.proposal.pr.number}</Link></>}. The access applies after an owner merged it.
                  </>
                )}
                {result.applied === 'none' && 'Nothing to change.'}
              </Alert>
            )}
            {dirty && <Alert severity="info">Unsaved draft. Review it to see whether it applies at once or needs a pull request.</Alert>}
            {view.errors.length > 0 && <Alert severity="error">governance/tools.yaml has errors: {view.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}</Alert>}
          </Stack>
          <Stack direction="row" spacing={1} sx={{ mb: 1.5, alignItems: 'center' }} useFlexGap>
            <Typography variant="caption" color="text.secondary">Legend:</Typography>
            <Chip size="small" color="success" label="S" sx={{ height: 20 }} />
            <Typography variant="caption">service identity</Typography>
            <Chip size="small" color="primary" variant="outlined" label="U A" sx={{ height: 20 }} />
            <Typography variant="caption">roles User, Approver, Admin</Typography>
            <Chip size="small" variant="outlined" label="+2" sx={{ height: 20 }} />
            <Typography variant="caption">named people</Typography>
          </Stack>
          <SectionTabs
            tabs={[
              { id: 'matrix', label: 'Matrix', render: () => <Grid view={view} draft={draft} edit={(agent, tool, pattern) => setEditing({ agent, tool, pattern })} /> },
              { id: 'rules', label: 'Rules per agent', render: () => <Rules view={view} draft={draft} edit={(agent, tool, pattern) => setEditing({ agent, tool, pattern })} /> },
            ]}
          />
          <RuleDialog open={!!editing} agent={editing?.agent ?? ''} tool={editing?.tool} pattern={editing?.pattern} draft={draft} people={people} onApply={setDraft} onClose={() => setEditing(undefined)} />
          <ReviewDialog
            open={reviewing}
            draft={draft}
            onClose={() => setReviewing(false)}
            onSaved={(r) => {
              setReviewing(false);
              setResult(r);
              setDraft(undefined);
              void qc.invalidateQueries({ queryKey: ['governance-matrix'] });
              void qc.invalidateQueries({ queryKey: ['governance-overview'] });
            }}
          />
        </>
      )}
    </>
  );
}
