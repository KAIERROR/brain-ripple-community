import { useContext } from 'react';

import { WorkspaceNamesContext } from './takeover-note.tsx';

/** Shown where the company's own name is not known: before anyone is signed in, and until GET /api/me has answered. */
export const defaultCompanyName = 'Bell Tech';

/** The company's name above the sidebar and the 「更多」 list; never empty. */
export function CompanyName() {
  const name = useContext(WorkspaceNamesContext).company?.trim() ?? '';
  return <div className="org">{name === '' ? defaultCompanyName : name}</div>;
}

