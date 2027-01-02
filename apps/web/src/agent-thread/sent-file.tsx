import type { ReactNode } from 'react';
import { dmApiPaths } from '@brain-ripple/contracts/dm';
import type { Attachment } from '@brain-ripple/contracts/dm';

import { FileLink } from '../file-view/file-viewer.tsx';
import { shownFileName } from '../removal-words.ts';

/** A file sent to an Agent, in the list under its message. Only one that is still there can be opened. */
export function SentFile({ file, note }: { file: Attachment; note?: ReactNode }) {
  const name = <>📎 {shownFileName(file)}</>;
  if (file.status !== 'ready') return <>{name}{note}</>;
  return <FileLink file={file} url={dmApiPaths.attachment(file.id)} note={note}>{name}</FileLink>;
}
