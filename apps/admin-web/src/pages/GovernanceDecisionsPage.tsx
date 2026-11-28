import { Fragment, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import ExpandMoreOutlined from '@mui/icons-material/ExpandMoreOutlined';
import ChevronRightOutlined from '@mui/icons-material/ChevronRightOutlined';
import { EmptyState, ErrorAlert, Loading, PageHeader, RelativeTime } from '@cw/ui';
import { api, type GovLedgerEntry } from '../api';
import { usePaged } from '../components/Sections';

/*
 * The audit ledger of the governance server (docs/governance.md): every decision of the policy gate, every rule change
 * applied and every change proposed, newest first. Each entry carries its content hash, the hash of the entry before
 * and an HMAC signature; "Verify chain" recomputes all of them.
 */

const OUTCOME: Record<string, { label: string; color: 'success' | 'error' | 'warning' | 'default' | 'info' }> = {
  allowed: { label: 'allowed', color: 'success' },
  denied: { label: 'denied', color: 'error' },
  would_deny: { label: 'would deny', color: 'warning' },
  error: { label: 'error', color: 'default' },
  success: { label: 'recorded', color: 'info' },
};
const TYPES = [
  { id: '', label: 'All entries' },
  { id: 'policy_evaluation', label: 'Allowed calls' },
  { id: 'policy_violation', label: 'Denied calls' },
  { id: 'policy_updated', label: 'Rules applied' },
  { id: 'rules_change_committed', label: 'Access removed' },
  { id: 'rules_change_proposed', label: 'Access proposed' },
  { id: 'mode_change_requested', label: 'Mode change proposed' },
];

function Row({ e }: { e: GovLedgerEntry }) {
  const [open, setOpen] = useState(false);
  const o = OUTCOME[e.outcome] ?? { label: e.outcome, color: 'default' as const };
  const isCall = e.data.kind === 'tool_call';
  return (
    <Fragment>
      <TableRow hover onClick={() => setOpen(!open)} sx={{ cursor: 'pointer', '& > td': { borderBottom: open ? 'none' : undefined } }}>
        <TableCell padding="checkbox">
          <IconButton size="small">{open ? <ExpandMoreOutlined fontSize="small" /> : <ChevronRightOutlined fontSize="small" />}</IconButton>
        </TableCell>
        <TableCell sx={{ whiteSpace: 'nowrap' }}>
          <RelativeTime iso={e.timestamp} />
        </TableCell>
        <TableCell>{e.agent_did.replace(/^agent:/, '').replace(/^person:/, '')}</TableCell>
        <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{e.action}</TableCell>
        <TableCell sx={{ fontSize: 12 }}>{isCall ? (e.data.identity === 'user' ? e.data.upn : 'service') : '—'}</TableCell>
        <TableCell>
          <Chip size="small" label={o.label} color={o.color} sx={{ height: 20 }} />
        </TableCell>
        <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{e.matched_rule ?? ''}</TableCell>
        <TableCell sx={{ fontSize: 12 }}>{String(e.data.reason ?? e.data.summary ?? '')}</TableCell>
      </TableRow>
      <TableRow>
        <TableCell colSpan={8} sx={{ py: 0 }}>
          <Collapse in={open} unmountOnExit>
            <Box sx={{ p: 1.5, bgcolor: 'action.hover', borderRadius: 1, mb: 1 }}>
              <Typography variant="caption" color="text.secondary" component="div" sx={{ mb: 1 }}>
                {e.event_type} · entry {e.entry_id} · content hash <code>{e.content_hash.slice(0, 16)}…</code> · previous <code>{e.previous_hash ? `${e.previous_hash.slice(0, 16)}…` : '(first)'}</code>
              </Typography>
              <Box component="pre" sx={{ m: 0, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {JSON.stringify(e.data, null, 2)}
              </Box>
            </Box>
          </Collapse>
        </TableCell>
      </TableRow>
    </Fragment>
  );
}

export function GovernanceDecisionsPage() {
  const [params, setParams] = useSearchParams();
  const filter = { agent: params.get('agent') ?? '', outcome: params.get('outcome') ?? '', type: params.get('type') ?? '', q: params.get('q') ?? '' };
  const set = (k: keyof typeof filter, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const agents = useQuery({ queryKey: ['governance-matrix'], queryFn: api.governanceMatrix, staleTime: 60_000 });
  const q = useQuery({ queryKey: ['governance-decisions', filter], queryFn: () => api.governanceDecisions({ ...filter, limit: '1000' }), refetchInterval: 5000 });
  const verify = useMutation({ mutationFn: api.verifyGovernanceLedger });
  const { rows, pager } = usePaged(q.data ?? [], 50);
  return (
    <>
      <PageHeader
        overline="Data governance"
        title="Decisions"
        subtitle="The audit ledger: decisions of the policy gate and rule changes, hash-chained and signed"
        actions={
          <Button variant="outlined" onClick={() => verify.mutate()} disabled={verify.isPending}>
            Verify chain
          </Button>
        }
      />
      {verify.data && (
        <Alert severity={verify.data.valid ? 'success' : 'error'} sx={{ mb: 2 }} onClose={() => verify.reset()}>
          {verify.data.valid ? `Chain intact: ${verify.data.entries} entries in ${verify.data.file}, every hash and signature recomputed.` : `Chain broken: ${verify.data.errors.slice(0, 3).join('; ')}`}
        </Alert>
      )}
      <ErrorAlert error={verify.error} title="Could not verify the ledger" />
      <Stack direction="row" spacing={1.5} useFlexGap sx={{ mb: 2, flexWrap: 'wrap' }}>
        <TextField select size="small" label="Agent" value={filter.agent} onChange={(e) => set('agent', e.target.value)} sx={{ minWidth: 160 }}>
          <MenuItem value="">All agents</MenuItem>
          {(agents.data?.agents ?? []).map((a) => (
            <MenuItem key={a} value={a}>
              {a}
            </MenuItem>
          ))}
        </TextField>
        <TextField select size="small" label="Outcome" value={filter.outcome} onChange={(e) => set('outcome', e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All outcomes</MenuItem>
          {['allowed', 'denied', 'would_deny', 'error'].map((o) => (
            <MenuItem key={o} value={o}>
              {OUTCOME[o]!.label}
            </MenuItem>
          ))}
        </TextField>
        <TextField select size="small" label="Entries" value={filter.type} onChange={(e) => set('type', e.target.value)} sx={{ minWidth: 180 }}>
          {TYPES.map((t) => (
            <MenuItem key={t.id} value={t.id}>
              {t.label}
            </MenuItem>
          ))}
        </TextField>
        <TextField size="small" label="Search (tool, person, reason)" value={filter.q} onChange={(e) => set('q', e.target.value)} sx={{ minWidth: 260 }} />
      </Stack>
      {q.isLoading && <Loading />}
      <ErrorAlert error={q.error} title="Could not load the ledger" />
      {q.data && (
        <Card variant="outlined">
          {q.data.length === 0 ? (
            <EmptyState title="No entries" text="Decisions appear here as soon as agents call MCP tools while the mode is observe or enforce." />
          ) : (
            <>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell padding="checkbox" />
                    <TableCell>When</TableCell>
                    <TableCell>Agent / by</TableCell>
                    <TableCell>Tool / action</TableCell>
                    <TableCell>Identity</TableCell>
                    <TableCell>Outcome</TableCell>
                    <TableCell>Rule</TableCell>
                    <TableCell>Reason</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {rows.map((e) => (
                    <Row key={e.entry_id} e={e} />
                  ))}
                </TableBody>
              </Table>
              {pager}
            </>
          )}
        </Card>
      )}
    </>
  );
}
