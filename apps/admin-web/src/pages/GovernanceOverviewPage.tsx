import { useState } from 'react';
import { Link as RouterLink } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Chip from '@mui/material/Chip';
import Grid from '@mui/material/Grid';
import Link from '@mui/material/Link';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import FormControlLabel from '@mui/material/FormControlLabel';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { ConfirmDialog, ErrorAlert, KeyValueList, Loading, PageHeader, RelativeTime } from '@cw/ui';
import { api, type GovMode } from '../api';
import { ProcessStepper, Section } from '../components/Sections';

/*
 * Data governance at a glance (docs/governance.md): the mode, whether the gate has the rules of the applied revision,
 * what it decided in the last 24 hours, the integrity of the audit ledger, changes waiting for review, and which risks
 * of the OWASP Top 10 for agentic applications this covers today.
 */

const MODES: Array<{ id: GovMode; label: string; text: string }> = [
  { id: 'off', label: 'Off', text: 'The gateway does not ask the governance server; only the allow-lists apply.' },
  { id: 'observe', label: 'Observe', text: 'Every tool call is decided and recorded, nothing is blocked. Use it to check the matrix against real traffic.' },
  { id: 'enforce', label: 'Enforce', text: 'A deny blocks the call; an unreachable governance server blocks too (fail closed). Agents only see the tools they may use.' },
];
const RANK: Record<GovMode, number> = { off: 0, observe: 1, enforce: 2 };

/** OWASP Top 10 for agentic applications: what this platform covers today (self-assessment, docs/governance.md). */
const OWASP: Array<{ id: string; risk: string; now: string; status: 'covered' | 'partial' | 'gap' }> = [
  { id: 'ASI01', risk: 'Agent goal hijack', now: 'Exfiltration guard before every harness tool call (platform); result scanning planned', status: 'partial' },
  { id: 'ASI02', risk: 'Tool misuse and exploitation', now: 'Tool matrix decided before every MCP call; allow-lists, limits, read-only planning (platform)', status: 'covered' },
  { id: 'ASI03', risk: 'Identity and privilege abuse', now: 'Per identity: service vs. the signed-in person and their roles; ontology access per class, domain and data class; per-agent OIDC clients (platform)', status: 'partial' },
  { id: 'ASI04', risk: 'Agentic supply chain', now: 'Tool definitions pinned by fingerprint and scanned by the toolkit; pinned images and versions (platform)', status: 'partial' },
  { id: 'ASI05', risk: 'Unexpected code execution', now: 'One container per agent, gateway as the only tool path (platform)', status: 'partial' },
  { id: 'ASI06', risk: 'Memory and context poisoning', now: 'Reviewed wiki and config proposals (platform); result scanning planned', status: 'partial' },
  { id: 'ASI07', risk: 'Insecure inter-agent communication', now: 'Brokered A2A with directed discovery sets (platform); signed delegation planned', status: 'partial' },
  { id: 'ASI08', risk: 'Cascading failures', now: 'Kill switch, rate limits, loop prevention (platform)', status: 'covered' },
  { id: 'ASI09', risk: 'Human-agent trust exploitation', now: 'Plan approval, four eyes, reviewed rule changes (platform and this extension)', status: 'covered' },
  { id: 'ASI10', risk: 'Rogue agents', now: 'Hash-chained decision ledger; trust scores and quarantine planned', status: 'partial' },
];

function ModeDialog({ open, current, onClose }: { open: boolean; current: GovMode; onClose: () => void }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<GovMode>(current);
  const [reason, setReason] = useState('');
  const change = useMutation({
    mutationFn: () => api.setGovernanceMode(mode, reason),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['governance-overview'] });
      onClose();
    },
  });
  const lower = RANK[mode] < RANK[current];
  return (
    <ConfirmDialog
      open={open}
      title="Change the governance mode"
      text={lower ? 'Lowering the mode loosens control: it becomes a pull request that an owner reviews.' : 'Raising the mode is applied at once and recorded with your name.'}
      confirmLabel={mode === current ? 'No change' : lower ? 'Open pull request' : 'Apply now'}
      busy={change.isPending}
      error={change.error}
      onConfirm={() => (mode === current ? onClose() : change.mutate())}
      onClose={onClose}
    >
      <RadioGroup value={mode} onChange={(e) => setMode(e.target.value as GovMode)}>
        {MODES.map((m) => (
          <FormControlLabel key={m.id} value={m.id} control={<Radio />} label={<><b>{m.label}</b> — {m.text}</>} sx={{ mb: 1 }} />
        ))}
      </RadioGroup>
      <TextField fullWidth label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} multiline minRows={2} sx={{ mt: 1 }} />
    </ConfirmDialog>
  );
}

export function GovernanceOverviewPage() {
  const q = useQuery({ queryKey: ['governance-overview'], queryFn: api.governanceOverview, refetchInterval: 5000 });
  const [changing, setChanging] = useState(false);
  const d = q.data;
  const mode = d?.mode ?? 'observe';
  const outcomes = d?.stats?.outcomes ?? {};
  const serverOk = d?.server.status === 'ok';
  const inSync = !!d?.pushed && d.server.revision === d.pushed.revision;
  return (
    <>
      <PageHeader
        overline="Data governance"
        title="Overview"
        subtitle="Agent Governance Toolkit: a policy gate before every MCP tool call and a hash-chained audit ledger"
        actions={
          <Button variant="contained" onClick={() => setChanging(true)} disabled={!d}>
            Change mode
          </Button>
        }
      />
      {q.isLoading && <Loading />}
      <ErrorAlert error={q.error} title="Could not load the governance status" />
      {d && (
        <Stack spacing={2}>
          <ProcessStepper steps={MODES.map((m) => m.label)} active={RANK[mode]} caption={MODES.find((m) => m.id === mode)?.text} />
          {d.lastError && <Alert severity="error">Rules not applied (<RelativeTime iso={d.lastError.at} />): {d.lastError.message}. The governance server keeps the last good rules.</Alert>}
          {!serverOk && <Alert severity={mode === 'enforce' ? 'error' : 'warning'}>The governance server is {d.server.status}{d.server.error ? `: ${d.server.error}` : ''}. {mode === 'enforce' ? 'Every MCP tool call is denied until it is back (fail closed).' : 'Nothing is blocked in this mode.'}</Alert>}
          {d.pending.map((p) => (
            <Alert key={p.id} severity="warning">
              Waiting for review: {p.title}
              {p.pr && (
                <>
                  {' '}— <Link href={p.pr.url} target="_blank" rel="noreferrer">pull request #{p.pr.number}</Link>
                </>
              )}
            </Alert>
          ))}
          <Grid container spacing={2}>
            <Grid size={{ xs: 12, md: 4 }}>
              <Card variant="outlined" sx={{ height: '100%' }}>
                <CardHeader title="Last 24 hours" subheader="Tool calls decided by the gate" />
                <CardContent>
                  <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                    <Chip color="success" label={`allowed ${outcomes.allowed ?? 0}`} />
                    <Chip color="error" label={`denied ${outcomes.denied ?? 0}`} />
                    <Chip color="warning" label={`would deny ${outcomes.would_deny ?? 0}`} />
                    {(outcomes.error ?? 0) > 0 && <Chip label={`errors ${outcomes.error}`} />}
                  </Stack>
                  <Button component={RouterLink} to="/governance/decisions" size="small" sx={{ mt: 2 }}>
                    Open decisions
                  </Button>
                </CardContent>
              </Card>
            </Grid>
            <Grid size={{ xs: 12, md: 4 }}>
              <Card variant="outlined" sx={{ height: '100%' }}>
                <CardHeader title="Policy gate" subheader="governance-server · OPA" />
                <CardContent>
                  <KeyValueList
                    dense
                    items={[
                      ['Server', <Chip size="small" color={serverOk ? 'success' : 'error'} label={d.server.status} />],
                      ['Rules', d.pushed ? <><code>{d.pushed.revision}</code> {inSync ? <Chip size="small" color="success" label="loaded" sx={{ height: 20 }} /> : <Chip size="small" color="warning" label="not loaded" sx={{ height: 20 }} />}</> : '—'],
                      ['Config revision', d.applied?.configRevision ? <code>{d.applied.configRevision.slice(0, 12)}</code> : '—'],
                      ['Matrix', d.matrix ? `${d.matrix.cells} rules for ${d.matrix.agents} agents` : '—'],
                      ['Ontology access', d.access ? (d.access.entries ? `${d.access.entries} entries for ${d.access.agents} agents` : 'no restrictions') : '—'],
                      ['Tool definitions', d.definitions ? (d.definitions.pinning ? <>{d.definitions.total - d.definitions.unapproved} of {d.definitions.total} approved{d.definitions.unapproved ? <Chip size="small" color="warning" label={`${d.definitions.unapproved} to review`} sx={{ height: 20, ml: 1 }} /> : null}{d.definitions.critical ? <Chip size="small" color="error" label={`${d.definitions.critical} critical`} sx={{ height: 20, ml: 1 }} /> : null}</> : 'pinning off') : '—'],
                      ['Applied', d.pushed ? <RelativeTime iso={d.pushed.at} /> : '—'],
                    ]}
                  />
                </CardContent>
              </Card>
            </Grid>
            <Grid size={{ xs: 12, md: 4 }}>
              <Card variant="outlined" sx={{ height: '100%' }}>
                <CardHeader title="Audit ledger" subheader="Hash chain and HMAC signature per entry" />
                <CardContent>
                  {d.ledger ? (
                    <KeyValueList
                      dense
                      items={[
                        ['Integrity', <Chip size="small" color={d.ledger.valid ? 'success' : 'error'} label={d.ledger.valid ? 'chain intact' : 'chain broken'} />],
                        ['Entries', String(d.ledger.entries)],
                        ['Rotated files', String(d.ledger.rotated.length)],
                      ]}
                    />
                  ) : (
                    <Typography variant="body2" color="text.secondary">Not available</Typography>
                  )}
                  {d.ledger && !d.ledger.valid && <Alert severity="error" sx={{ mt: 1 }}>{d.ledger.errors.slice(0, 3).join('; ')}</Alert>}
                </CardContent>
              </Card>
            </Grid>
          </Grid>
          {d.stats && Object.keys(d.stats.agents).length > 0 && (
            <Section title="Per agent" summary="Decisions in the last 24 hours">
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Agent</TableCell>
                    <TableCell align="right">Allowed</TableCell>
                    <TableCell align="right">Denied</TableCell>
                    <TableCell align="right">Would deny</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {Object.entries(d.stats.agents).map(([a, o]) => (
                    <TableRow key={a}>
                      <TableCell>
                        <Link component={RouterLink} to={`/governance/decisions?agent=${a}`}>{a}</Link>
                      </TableCell>
                      <TableCell align="right">{o.allowed ?? 0}</TableCell>
                      <TableCell align="right">{o.denied ?? 0}</TableCell>
                      <TableCell align="right">{o.would_deny ?? 0}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          )}
          <Section
            title="OWASP Top 10 for agentic applications"
            summary={
              d.owasp ? (
                <>
                  Evidence from the OWASP suite, run <RelativeTime iso={d.owasp.runAt} /> by {d.owasp.by}: {d.owasp.risks.filter((r) => r.status === 'covered').length} covered, {d.owasp.risks.filter((r) => r.status === 'partial').length} partial, {d.owasp.risks.filter((r) => r.status === 'gap').length} {d.owasp.risks.filter((r) => r.status === 'gap').length === 1 ? 'gap' : 'gaps'}{d.owasp.risks.some((r) => r.status === 'failed') ? `, ${d.owasp.risks.filter((r) => r.status === 'failed').length} FAILED` : ''}. Not a certification.
                </>
              ) : (
                'Self-assessment — run node scripts/governance/e2e-owasp.mjs for evidence'
              )
            }
            defaultOpen={!!d.owasp}
          >
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Risk</TableCell>
                  <TableCell>{d.owasp ? 'Evidence (attack scenarios run against the live platform)' : 'Today'}</TableCell>
                  <TableCell>Status</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {OWASP.map((r) => {
                  const e = d.owasp?.risks.find((x) => x.id === r.id);
                  const status = e?.status ?? r.status;
                  return (
                    <TableRow key={r.id} sx={{ verticalAlign: 'top' }}>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>
                        <b>{r.id}</b> {r.risk}
                      </TableCell>
                      <TableCell sx={{ fontSize: 13 }}>
                        {e ? (
                          <>
                            {e.checks.map((c) => (
                              <Typography key={c.name} variant="body2" sx={{ fontSize: 13, color: c.ok ? 'text.primary' : 'error.main' }}>
                                {c.ok ? '✓' : '✗'} {c.name}
                              </Typography>
                            ))}
                            {e.gaps.map((g) => (
                              <Typography key={g} variant="body2" sx={{ fontSize: 13, color: 'text.secondary' }}>
                                gap: {g}
                              </Typography>
                            ))}
                          </>
                        ) : (
                          r.now
                        )}
                      </TableCell>
                      <TableCell>
                        <Chip size="small" label={status} color={status === 'covered' ? 'success' : status === 'partial' ? 'warning' : status === 'failed' ? 'error' : 'default'} sx={{ height: 20 }} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Section>
        </Stack>
      )}
      {d && changing && <ModeDialog open={changing} current={mode} onClose={() => setChanging(false)} />}
    </>
  );
}
