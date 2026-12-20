import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { Attachment } from '@brain-ripple/contracts/dm';

/** A removed file's name is the label itself (dm.ts attachmentRecord). */
export const shownFileName = (file: Pick<Attachment, 'name' | 'status'>) => file.status === 'removed' ? messageRemovedLabel : file.name;
