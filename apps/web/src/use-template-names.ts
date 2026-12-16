import { useCallback, useEffect, useState } from 'react';

import type { AgentsApi } from './agents-api.ts';

export function useTemplateNames(api: Pick<AgentsApi, 'templates'>) {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    let active = true;
    api.templates().then(list => { if (active) setNames(new Map(list.map(template => [template.id, template.name]))); },
      () => { /* optional */ });
    return () => { active = false; };
  }, [api]);
  return useCallback((id: string) => names.get(id), [names]);
}
