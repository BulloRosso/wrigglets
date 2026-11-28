import { useState } from 'react';
import { Link as RouterLink } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Chip from '@mui/material/Chip';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import Grid from '@mui/material/Grid';
import { ErrorAlert, KeyValueList, Loading, PageHeader } from '@cw/ui';
import { api } from '../api';

/*
 * The governance rules as files in the config repository (docs/governance.md): governance/tools.yaml (the tool matrix),
 * governance/settings.yaml (the mode) and governance/policy/*.rego (the policy and its tests). Read-only here: the
 * matrix and the mode are edited in the console, the policy only through a reviewed pull request.
 */

export function GovernanceConfigPage() {
  const qc = useQueryClient();
  const files = useQuery({ queryKey: ['governance-files'], queryFn: api.governanceFiles, refetchInterval: 15_000 });
  const overview = useQuery({ queryKey: ['governance-overview'], queryFn: api.governanceOverview, refetchInterval: 5000 });
  const apply = useMutation({ mutationFn: api.applyGovernance, onSuccess: () => void qc.invalidateQueries({ queryKey: ['governance-overview'] }) });
  const [selected, setSelected] = useState<string | undefined>();
  const d = files.data;
  const current = d?.files.find((f) => f.path === selected) ?? d?.files[0];
  const inSync = !!d && d.main === d.applied;
  return (
    <>
      <PageHeader
        overline="Data governance"
        title="Configuration"
        subtitle="The rules as files in the config repository: matrix, mode, policy and its tests"
        actions={
          <Stack direction="row" spacing={1}>
            <Button component={RouterLink} to="/liquid/proposals">
              Proposals
            </Button>
            <Button variant="outlined" onClick={() => apply.mutate()} disabled={apply.isPending}>
              Apply now
            </Button>
          </Stack>
        }
      />
      {files.isLoading && <Loading />}
      <ErrorAlert error={files.error} title="Could not load the governance files" />
      <ErrorAlert error={apply.error} title="Could not apply the rules" />
      {apply.data && (
        <Alert severity="success" sx={{ mb: 2 }} onClose={() => apply.reset()}>
          {apply.data.pushed ? `Rules ${apply.data.revision} loaded into the governance server.` : 'The governance server already has the rules of the applied revision.'}
        </Alert>
      )}
      {d && (
        <Grid container spacing={2}>
          <Grid size={{ xs: 12, md: 4 }}>
            <Stack spacing={2}>
              <Card variant="outlined">
                <CardHeader title="Revisions" />
                <CardContent>
                  <KeyValueList
                    dense
                    items={[
                      ['main', <code>{d.main.slice(0, 12)}</code>],
                      ['applied', d.applied ? <code>{d.applied.slice(0, 12)}</code> : '—'],
                      ['State', <Chip size="small" color={inSync ? 'success' : 'warning'} label={inSync ? 'in sync' : 'reconcile pending'} />],
                      ['Rules in the gate', overview.data?.server.revision ? <code>{overview.data.server.revision}</code> : '—'],
                    ]}
                  />
                </CardContent>
              </Card>
              <Card variant="outlined">
                <CardHeader title="Files" subheader="governance/ in the config repository" />
                <List dense>
                  {d.files.map((f) => (
                    <ListItemButton key={f.path} selected={f.path === current?.path} onClick={() => setSelected(f.path)}>
                      <ListItemText primary={<code>{f.path.replace(/^governance\//, '')}</code>} secondary={f.path.endsWith('.yaml') ? (f.path.endsWith('tools.yaml') ? 'edited in Tool matrix' : 'edited on the Overview (mode)') : 'pull request only'} />
                    </ListItemButton>
                  ))}
                </List>
              </Card>
              <Alert severity="info">
                Removing access and raising the mode are committed at once. Granting access, lowering the mode and every policy change go through a pull request with the check <code>liquid/validate</code> (schemas, <code>opa check</code>, <code>opa test</code>) and an owner's review.
              </Alert>
            </Stack>
          </Grid>
          <Grid size={{ xs: 12, md: 8 }}>
            {d.errors.length > 0 && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {d.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}
              </Alert>
            )}
            {current && (
              <Card variant="outlined">
                <CardHeader title={<code>{current.path}</code>} subheader="main" />
                <CardContent>
                  <Box component="pre" sx={{ m: 0, p: 1.5, bgcolor: 'action.hover', borderRadius: 1, fontSize: 12, overflow: 'auto', maxHeight: '65vh' }}>
                    {current.content}
                  </Box>
                </CardContent>
              </Card>
            )}
            {!d.files.length && <Typography color="text.secondary">No governance files in the config repository yet.</Typography>}
          </Grid>
        </Grid>
      )}
    </>
  );
}
