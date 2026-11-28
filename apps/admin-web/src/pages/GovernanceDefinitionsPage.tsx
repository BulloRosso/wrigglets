import { Fragment, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { ConfirmDialog, EmptyState, ErrorAlert, Loading, PageHeader, RelativeTime } from '@cw/ui';
import { api, type GovToolDefinition } from '../api';

/*
 * Tool definitions (OWASP ASI04, docs/governance.md): every MCP tool is used only in the definition a person approved.
 * The gateway sends the fingerprint of the definition it showed the agent with every decision; a new tool or a changed
 * definition (a "rug pull") is denied until approved. The Agent Governance Toolkit's MCPSecurityScanner checks every
 * definition for hidden instructions, injection, impersonation and lookalike names (rules: governance/scanner.yaml).
 * Approving gives access (a pull request); revoking takes it away (applied at once).
 */

const STATUS = {
  approved: { label: 'approved', color: 'success' },
  new: { label: 'new — not approved', color: 'warning' },
  changed: { label: 'changed since approval', color: 'error' },
} as const;

/** Word-level difference of two texts: removed words struck through, added words highlighted. */
function WordDiff({ before, after }: { before: string; after: string }) {
  const a = before.split(/(\s+)/);
  const b = after.split(/(\s+)/);
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: Array<{ t: string; k: 'same' | 'del' | 'add' }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push({ t: a[i++]!, k: 'same' }), j++;
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ t: a[i++]!, k: 'del' });
    else out.push({ t: b[j++]!, k: 'add' });
  }
  while (i < n) out.push({ t: a[i++]!, k: 'del' });
  while (j < m) out.push({ t: b[j++]!, k: 'add' });
  return (
    <Box sx={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.6 }}>
      {out.map((x, k) => (
        <Box key={k} component="span" sx={x.k === 'del' ? { bgcolor: 'error.light', color: 'error.contrastText', textDecoration: 'line-through' } : x.k === 'add' ? { bgcolor: 'warning.light', fontWeight: 600 } : undefined}>
          {x.t}
        </Box>
      ))}
    </Box>
  );
}

function Row({ t, selected, toggle }: { t: GovToolDefinition; selected: boolean; toggle: () => void }) {
  const [open, setOpen] = useState(t.status !== 'approved' || t.critical);
  return (
    <Fragment>
      <TableRow hover sx={{ '& > td': { borderBottom: open ? 'none' : undefined } }} data-tool={t.name}>
        <TableCell padding="checkbox">
          <Checkbox size="small" checked={selected} onChange={toggle} />
        </TableCell>
        <TableCell onClick={() => setOpen(!open)} sx={{ cursor: 'pointer', fontFamily: 'monospace', fontSize: 13 }}>
          {t.name}
        </TableCell>
        <TableCell>
          <Chip size="small" color={STATUS[t.status].color} label={STATUS[t.status].label} sx={{ height: 20 }} />
        </TableCell>
        <TableCell>
          {t.findings.length === 0 ? (
            <Typography variant="caption" color="text.secondary">
              no findings
            </Typography>
          ) : (
            <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
              {t.findings.map((f, i) => (
                <Chip key={i} size="small" variant="outlined" color={f.severity === 'critical' ? 'error' : 'warning'} label={`${f.severity}: ${f.type.replace(/_/g, ' ')}`} sx={{ height: 20 }} />
              ))}
            </Stack>
          )}
        </TableCell>
        <TableCell sx={{ fontSize: 12 }}>
          {t.approved ? (
            <>
              {t.approved.approvedBy}
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                <RelativeTime iso={t.approved.approvedAt} />
              </Typography>
            </>
          ) : (
            '—'
          )}
        </TableCell>
      </TableRow>
      <TableRow>
        <TableCell colSpan={5} sx={{ py: 0 }}>
          <Collapse in={open} unmountOnExit>
            <Box sx={{ p: 1.5, mb: 1, bgcolor: 'action.hover', borderRadius: 1 }}>
              {t.findings.map((f, i) => (
                <Typography key={i} variant="body2" sx={{ color: f.severity === 'critical' ? 'error.main' : 'warning.dark', fontSize: 13 }}>
                  {f.severity === 'critical' ? '✗' : '!'} {f.message}
                </Typography>
              ))}
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: t.findings.length ? 1 : 0 }}>
                {t.status === 'changed' && t.approved ? 'Description: approved → now (struck = removed, highlighted = added)' : 'Description as the upstream serves it'} · fingerprint <code>{t.fingerprint.slice(0, 16)}…</code>
                {t.approved && t.status === 'changed' && (
                  <>
                    {' '}
                    (approved <code>{t.approved.sha256.slice(0, 16)}…</code>)
                  </>
                )}
              </Typography>
              {t.status === 'changed' && t.approved ? <WordDiff before={t.approved.description} after={t.description} /> : <Box sx={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{t.description}</Box>}
            </Box>
          </Collapse>
        </TableCell>
      </TableRow>
    </Fragment>
  );
}

export function GovernanceDefinitionsPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['governance-definitions'], queryFn: api.governanceDefinitions, refetchInterval: 15_000 });
  const [filter, setFilter] = useState<'attention' | 'all'>('attention');
  const [selected, setSelected] = useState<string[]>([]);
  const [action, setAction] = useState<'approve' | 'revoke' | undefined>();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['governance-definitions'] });
    void qc.invalidateQueries({ queryKey: ['governance-overview'] });
  };
  const scan = useMutation({ mutationFn: api.scanGovernanceDefinitions, onSuccess: (d) => qc.setQueryData(['governance-definitions'], (old: object | undefined) => ({ ...old, ...d })) });
  const pinCurrent = useMutation({ mutationFn: api.pinCurrentGovernanceDefinitions, onSuccess: refresh });
  const approve = useMutation({ mutationFn: (reason: string) => api.approveGovernanceDefinitions(selected, reason), onSuccess: () => (setAction(undefined), setSelected([]), refresh()) });
  const revoke = useMutation({ mutationFn: (reason: string) => api.revokeGovernanceDefinitions(selected, reason), onSuccess: () => (setAction(undefined), setSelected([]), refresh()) });
  const d = q.data;
  const rows = useMemo(() => (d?.tools ?? []).filter((t) => filter === 'all' || t.status !== 'approved' || t.critical), [d, filter]);
  const count = (s: GovToolDefinition['status']) => (d?.tools ?? []).filter((t) => t.status === s).length;
  const selCritical = (d?.tools ?? []).filter((t) => selected.includes(t.name) && t.critical);
  return (
    <>
      <PageHeader
        overline="Data governance"
        title="Tool definitions"
        subtitle="Every MCP tool is used only in the definition a person approved; the toolkit's scanner checks each one for poisoning"
        actions={
          <Stack direction="row" spacing={1}>
            <Button variant="outlined" onClick={() => scan.mutate()} disabled={scan.isPending}>
              Scan now
            </Button>
            <Button color="error" disabled={!selected.length || !d?.pinning} onClick={() => setAction('revoke')}>
              Revoke ({selected.length})
            </Button>
            <Button variant="contained" disabled={!selected.length || !d?.pinning} onClick={() => setAction('approve')}>
              Approve ({selected.length})
            </Button>
          </Stack>
        }
      />
      {q.isLoading && <Loading />}
      <ErrorAlert error={q.error ?? scan.error ?? pinCurrent.error} title="Tool definitions" />
      {d && (
        <Stack spacing={1.5} sx={{ mb: 2 }}>
          {!d.pinning && (
            <Alert severity="warning" action={<Button onClick={() => pinCurrent.mutate()} disabled={pinCurrent.isPending}>Pin current definitions</Button>}>
              Pinning is off: any tool definition an upstream serves reaches the agents. Pinning the current definitions approves what runs today (trust on first use) and blocks every new or changed definition until a person approves it.
            </Alert>
          )}
          {d.error && <Alert severity="error">The scanner could not run: {d.error}</Alert>}
          {d.pending.map((p) => (
            <Alert key={p.id} severity="warning">
              Waiting for review: {p.title} (<RelativeTime iso={p.createdAt} />){p.pr && <> — <Link href={p.pr.url} target="_blank" rel="noreferrer">pull request #{p.pr.number}</Link></>}
            </Alert>
          ))}
          {approve.data?.applied === 'proposal' && <Alert severity="warning">Approval proposed for review{approve.data.proposal?.pr && <>: <Link href={approve.data.proposal.pr.url} target="_blank" rel="noreferrer">pull request #{approve.data.proposal.pr.number}</Link></>}. The definitions apply after an owner merged it.</Alert>}
          {revoke.data?.applied === 'direct' && <Alert severity="success">Revoked and applied (commit {revoke.data.commit?.slice(0, 10)}).</Alert>}
          <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Chip color="success" label={`approved ${count('approved')}`} />
            <Chip color="warning" label={`new ${count('new')}`} />
            <Chip color="error" label={`changed ${count('changed')}`} />
            <Chip variant="outlined" color="error" label={`critical findings ${(d.tools ?? []).filter((t) => t.critical).length}`} />
            <Typography variant="caption" color="text.secondary">
              scanned <RelativeTime iso={d.at} />
              {d.ruleset && <> · rule set {d.ruleset}</>}
            </Typography>
            <TextField select size="small" value={filter} onChange={(e) => setFilter(e.target.value as 'attention' | 'all')} sx={{ ml: 'auto', minWidth: 220 }}>
              <MenuItem value="attention">Needs attention</MenuItem>
              <MenuItem value="all">All tools ({d.tools.length})</MenuItem>
            </TextField>
          </Stack>
        </Stack>
      )}
      {d && (
        <Card variant="outlined">
          {rows.length === 0 ? (
            <EmptyState title="Nothing needs attention" text="Every tool runs in its approved definition and the scanner reports no findings." />
          ) : (
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell padding="checkbox" />
                  <TableCell>Tool</TableCell>
                  <TableCell>Definition</TableCell>
                  <TableCell>Scanner (Agent Governance Toolkit)</TableCell>
                  <TableCell>Approved by</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((t) => (
                  <Row key={t.name} t={t} selected={selected.includes(t.name)} toggle={() => setSelected((s) => (s.includes(t.name) ? s.filter((x) => x !== t.name) : [...s, t.name]))} />
                ))}
              </TableBody>
            </Table>
          )}
        </Card>
      )}
      <ConfirmDialog
        open={action === 'approve'}
        title={`Approve ${selected.length} definition${selected.length === 1 ? '' : 's'}`}
        text={`Approving gives agents access to these definitions: it becomes a pull request with the scanner's findings, applied after an owner merged it.${selCritical.length ? ` The scanner reports critical findings for ${selCritical.map((t) => t.name).join(', ')}: explain why it is safe (at least 10 characters).` : ''}`}
        confirmLabel="Open pull request"
        confirmColor="warning"
        comment={{ label: 'Reason (shown in the pull request)', required: selCritical.length > 0 }}
        busy={approve.isPending}
        error={approve.error}
        onConfirm={(reason) => approve.mutate(reason)}
        onClose={() => setAction(undefined)}
      />
      <ConfirmDialog
        open={action === 'revoke'}
        title={`Revoke ${selected.length} approval${selected.length === 1 ? '' : 's'}`}
        text="Revoking takes access away: committed and applied at once. Agents can no longer use these tools until a definition is approved again."
        confirmLabel="Revoke"
        confirmColor="error"
        comment={{ label: 'Reason' }}
        busy={revoke.isPending}
        error={revoke.error}
        onConfirm={(reason) => revoke.mutate(reason)}
        onClose={() => setAction(undefined)}
      />
    </>
  );
}
