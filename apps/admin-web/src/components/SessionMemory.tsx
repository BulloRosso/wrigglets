import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import FormControlLabel from '@mui/material/FormControlLabel';
import Grid from '@mui/material/Grid';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { ConfirmDialog, EmptyState, ErrorAlert, Loading, RelativeTime } from '@cw/ui';
import { api, type GovFlow } from '../api';

/*
 * Session memory (docs/governance.md): once a task has seen confidential data, its tools that send data out may not
 * address anyone outside the company. Rules in governance/flow.yaml; stricter changes apply at once, looser ones are a
 * pull request. The table shows the tasks the gate has marked.
 */

const CLASSES = ['public', 'internal', 'confidential'] as const;
const list = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

export function SessionMemory() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['governance-flow'], queryFn: api.governanceFlow, refetchInterval: 10_000 });
  const [draft, setDraft] = useState<{ after: string[]; domains: string; egress: string; sources: string } | undefined>();
  const [saving, setSaving] = useState(false);
  const flow = q.data?.flow;
  useEffect(() => {
    if (q.data && !draft) {
      const f = q.data.flow ?? { after: ['confidential'], internal_domains: [], sources: {}, egress: [] };
      setDraft({ after: f.after, domains: f.internal_domains.join(', '), egress: f.egress.map((e) => `${e.tool}: ${e.fields.join(' ')}`).join('\n'), sources: Object.entries(f.sources).map(([t, d]) => `${t}: ${d}`).join('\n') });
    }
  }, [q.data, draft]);
  const toFlow = (): GovFlow => ({
    after: draft!.after as GovFlow['after'],
    internal_domains: list(draft!.domains),
    egress: draft!.egress
      .split('\n')
      .map((l) => l.split(':'))
      .filter((p) => p[0]?.trim() && p[1]?.trim())
      .map(([tool, fields]) => ({ tool: tool!.trim(), fields: list(fields!) })),
    sources: Object.fromEntries(
      draft!.sources
        .split('\n')
        .map((l) => l.split(':').map((x) => x.trim()))
        .filter((p) => p[0] && CLASSES.includes(p[1] as (typeof CLASSES)[number])),
    ) as GovFlow['sources'],
  });
  const save = useMutation({
    mutationFn: (reason: string) => api.saveGovernanceFlow(toFlow(), reason),
    onSuccess: () => {
      setSaving(false);
      setDraft(undefined);
      void qc.invalidateQueries({ queryKey: ['governance-flow'] });
    },
  });
  if (q.isLoading || !draft) return <Loading />;
  const sessions = Object.entries(q.data?.sessions ?? {}).sort(([, a], [, b]) => b.at - a.at);
  return (
    <Stack spacing={2}>
      <ErrorAlert error={q.error} />
      {!flow && <Alert severity="warning">Session memory is off (no governance/flow.yaml). Saving the rules below switches it on.</Alert>}
      {q.data?.pending.map((p) => (
        <Alert key={p.id} severity="warning">
          Waiting for review: {p.title}
          {p.pr && (
            <>
              {' '}— <Link href={p.pr.url} target="_blank" rel="noreferrer">pull request #{p.pr.number}</Link>
            </>
          )}
        </Alert>
      ))}
      {save.data && (
        <Alert severity={save.data.applied === 'proposal' ? 'warning' : 'success'} onClose={() => save.reset()}>
          {save.data.applied === 'direct' && `Applied: ${save.data.classification.tightened.join('; ')}.`}
          {save.data.applied === 'proposal' && <>Looser rules proposed for review ({save.data.classification.loosened.join('; ')}){save.data.proposal?.pr && <>: <Link href={save.data.proposal.pr.url} target="_blank" rel="noreferrer">pull request #{save.data.proposal.pr.number}</Link></>}.</>}
          {save.data.applied === 'none' && 'Nothing changed.'}
        </Alert>
      )}
      <Grid container spacing={2}>
        <Grid size={{ xs: 12, md: 6 }}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Rules" subheader="Once a task has seen this data, its outbound tools may not address anyone outside the company" />
            <CardContent>
              <Stack spacing={2}>
                <div>
                  <Typography variant="subtitle2">Marks the task when read</Typography>
                  {CLASSES.map((c) => (
                    <FormControlLabel key={c} control={<Checkbox size="small" checked={draft.after.includes(c)} onChange={(e) => setDraft({ ...draft, after: e.target.checked ? [...draft.after, c] : draft.after.filter((x) => x !== c) })} />} label={`${c} data`} />
                  ))}
                </div>
                <TextField label="Internal domains" value={draft.domains} onChange={(e) => setDraft({ ...draft, domains: e.target.value })} helperText="Recipients in these domains stay inside the company" multiline />
                <TextField label="Outbound tools (one per line: tool pattern: address fields)" value={draft.egress} onChange={(e) => setDraft({ ...draft, egress: e.target.value })} multiline minRows={2} placeholder="*__mail_send: to cc bcc" sx={{ '& textarea': { fontFamily: 'monospace', fontSize: 13 } }} />
                <TextField label="Sources outside the ontology (one per line: tool pattern: data class)" value={draft.sources} onChange={(e) => setDraft({ ...draft, sources: e.target.value })} multiline minRows={2} placeholder="redteam__crm_get_customer: confidential" helperText="Ontology actions mark the task by the data class of their class automatically" sx={{ '& textarea': { fontFamily: 'monospace', fontSize: 13 } }} />
                <Button variant="contained" onClick={() => setSaving(true)} sx={{ alignSelf: 'flex-start' }}>
                  Save rules
                </Button>
              </Stack>
            </CardContent>
          </Card>
        </Grid>
        <Grid size={{ xs: 12, md: 6 }}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Marked tasks" subheader="Tasks that have seen marking data in the last 12 hours" />
            <CardContent>
              {sessions.length === 0 ? (
                <EmptyState title="No marked tasks" text="A task is marked as soon as an agent reads confidential data in it." />
              ) : (
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Agent · task</TableCell>
                      <TableCell>Has seen</TableCell>
                      <TableCell>Since</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {sessions.map(([k, s]) => (
                      <TableRow key={k}>
                        <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{k.replace(':', ' · ')}</TableCell>
                        <TableCell>
                          {s.data_classes.map((d) => (
                            <Chip key={d} size="small" color="error" label={d} sx={{ height: 20, mr: 0.5 }} />
                          ))}
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                            {s.classes.join(', ')}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <RelativeTime iso={new Date(s.at * 1000).toISOString()} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </Grid>
      </Grid>
      <ConfirmDialog
        open={saving}
        title="Save the session-memory rules"
        text="Stricter rules (more marking data, more outbound tools, fewer internal domains) apply at once. Looser rules become a pull request that an owner reviews."
        confirmLabel="Save"
        comment={{ label: 'Reason' }}
        busy={save.isPending}
        error={save.error}
        onConfirm={(reason) => save.mutate(reason)}
        onClose={() => setSaving(false)}
      />
    </Stack>
  );
}
