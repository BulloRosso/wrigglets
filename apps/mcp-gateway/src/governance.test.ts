import { describe, expect, it } from 'vitest';
import { governanceOutcome, identityOf } from './governance.js';

describe('identityOf', () => {
  it('is the user for an interactive task with a person', () => {
    expect(identityOf({ interactive: true, requestedBy: { upn: 'Ben@Example.com', oid: 'u1' } })).toEqual({ type: 'user', upn: 'ben@example.com', oid: 'u1' });
  });
  it('is the service identity without a person, for schedules and delegations, and outside a step', () => {
    expect(identityOf(undefined)).toEqual({ type: 'service' });
    expect(identityOf({ interactive: false, requestedBy: { upn: 'ben@example.com', oid: 'u1' } })).toEqual({ type: 'service' });
    expect(identityOf({ interactive: true, requestedBy: { upn: 'system', oid: 'system' } })).toEqual({ type: 'service' });
  });
});

describe('governanceOutcome', () => {
  const allow = { allow: true, reason: '', rule: 'x', error: false };
  const deny = { allow: false, reason: 'no', rule: 'x', error: false };
  const error = { allow: false, reason: 'down', rule: '', error: true };
  it('never blocks in observe mode', () => {
    expect(governanceOutcome('observe', allow)).toEqual({ block: false, audit: 'allow' });
    expect(governanceOutcome('observe', deny)).toEqual({ block: false, audit: 'would_deny' });
    expect(governanceOutcome('observe', error)).toEqual({ block: false, audit: 'error' });
  });
  it('blocks denies and errors in enforce mode (fail closed)', () => {
    expect(governanceOutcome('enforce', allow)).toEqual({ block: false, audit: 'allow' });
    expect(governanceOutcome('enforce', deny)).toEqual({ block: true, audit: 'deny' });
    expect(governanceOutcome('enforce', error)).toEqual({ block: true, audit: 'error' });
  });
});
