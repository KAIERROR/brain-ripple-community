import { CSPProvider } from '@base-ui/react/csp-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';

import './ui.css';

/** Asks once and shows what came back: no silent second try, and no waiting for the browser to say it is online. */
export function newQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: 'always' } } });
}

/**
 * What the screens built from this folder need around them: a store for the answers they asked for, made anew for each
 * signed-in person, and parts that add no style element of their own (the page's policy refuses them; ui.css has the rules).
 */
export function QueryAndParts({ children }: { children: ReactNode }) {
  const [client] = useState(newQueryClient);
  return (
    <CSPProvider disableStyleElements>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </CSPProvider>
  );
}

