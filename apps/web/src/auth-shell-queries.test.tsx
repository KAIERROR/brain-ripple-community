// What app.tsx puts inside the signed-in part of AuthShell, and what of it is kept when someone else signs in.
import type { ReactElement } from 'react';
import { expect, test } from 'vitest';

import { App } from './app.tsx';
import { AuthShell } from './auth-shell.tsx';
import { QueryAndParts } from './ui/query-and-parts.tsx';

type Workspace = ReactElement<object, (props: object) => ReactElement>;
type Gate = ReactElement<{ children: Workspace }>;
type Shell = ReactElement<{ children: (user: { id: string; name: string }, session: object) => Gate }>;

test('what the screens keep of their answers is made anew for the next person', () => {
  const shell = App({}) as Shell;
  expect(shell.type).toBe(AuthShell);
  const signedIn = (id: string) => shell.props.children({ id, name: id }, {});
  const [alice, bob] = [signedIn('usr_alice'), signedIn('usr_bob')];

  // The store of answers lives in QueryAndParts. React draws it anew when the key above it changes, and only then.
  for (const { props: { children: workspace } } of [alice, bob]) expect(workspace.type(workspace.props).type).toBe(QueryAndParts);
  expect([alice.key, signedIn('usr_alice').key, bob.key]).toEqual(['usr_alice', 'usr_alice', 'usr_bob']);
});

test('the audit records are asked for in the name of the person who is signed in', () => {
  const reader = (id: string) => ({ list: () => Promise.reject(new Error(id)) });
  const readers = new Map(['usr_alice', 'usr_bob'].map(id => [id, reader(id)]));
  const shell = App({ auditApi: user => readers.get(user.id) ?? reader('nobody') }) as Shell;
  for (const [id, own] of readers) expect(shell.props.children({ id, name: id }, {}).props.children.props).toHaveProperty('auditApi', own);
});
