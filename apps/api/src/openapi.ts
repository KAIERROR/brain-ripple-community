import { z } from 'zod';
import {
  channelCreate, channelList, channelMemberAdd, channelMemberList, channelMemberRecord, channelRecord, chatApiError,
  dmFileUpload, dmList, dmMessageCreate, dmMessageEdit, dmMessagePage, dmMessageRecord, dmOpen, dmRecord, markRead, messageCreate,
  messageEdit, messagePage, messageRecord, messageRemovalCreate, messageRemovalDecision, messageRemovalList,
  messageRemovalRecord, topicList, unreadEntry, unreadSummary,
} from '@brain-ripple/contracts/chat';
import { graphApiError, workGraph, workItemClaim, workItemTransitions } from '@brain-ripple/contracts/work-graph';
import {
  agentCreate, agentDetail, agentList, agentPositionUpdate, agentRecord, agentTemplateList, agentUpdate, d1ReviewDecision,
  d1ReviewList, d1ReviewPaths, d1ReviewRecord, groupCreate, groupList, groupRecord,
} from '@brain-ripple/contracts/agents';
import {
  aboveTierResolve, aboveTierRow, aboveTierRowList, invitationAccepted, invitationCreate, invitationCreated, invitationList,
  memberDetailList, memberTierList, memberWithTier, tierChangeConfirm, tierChangeList, tierChangeRecord, tierSettings, tierSettingsUpdate, tierUpdate,
  lateChanges, workspaceAdminResult, workspaceAdminTransfer, workspaceLeave,
} from '@brain-ripple/contracts/members';
import {
  memberRequestApply, memberRequestChannelPreview, memberRequestComment, memberRequestCommentCreate, memberRequestCreate,
  memberRequestDetail, memberRequestList, memberRequestOwn, memberRequestReview, memberRequestSnooze,
} from '@brain-ripple/contracts/member-requests';
import {
  accessRequestCreate, accessRequestDecided, accessRequestDecision, accessRequestList, accessRequestOwn,
} from '@brain-ripple/contracts/access-requests';
import { storageUsage } from '@brain-ripple/contracts/attachments';
import { auditRecordPage } from '@brain-ripple/contracts/audit-records';
import { joinNoticeAccept, joinNoticeView, meView } from '@brain-ripple/contracts/auth';
import {
  dispatchCardRecord, dispatchResult, dispatchReview, dispatchRollup, rollupNoteUpdate,
} from '@brain-ripple/contracts/dispatch';
import { messageSearchResult } from '@brain-ripple/contracts/search';
import {
  refSearchResult, refShare, refShareCheck, refShareCheckResult, refShareResult, refShareRevokeResult,
} from '@brain-ripple/contracts/refs';
import {
  agentApiPaths, agentLimitsMe, agentPauseCreate, agentPauseCreated, agentPauseList, approvalDecision, approvalList, approvalRecord, computerUseGrantList, desktopProofNeeded, mcpChangeConfirm, mcpChangeRecord, mcpChangeRequest, mcpChangeResult, mcpServerOffResult, decisionCardAnswer, decisionCardList, decisionCardRecord,
  decisionCardRelease, decisionCardReleaseResult,
  staffMessagePage, staffPlanCancelResult, staffPlanConfirm, staffPlanConfirmResult, staffPlanList, staffPlanRecord,
  staffRequest, staffRequestResult, stopCount, stopRequest, stopResult,
  taskList, taskListQuery, taskRecord, taskTimeline,
} from '@brain-ripple/contracts/a2a';
import { changeDraftApplied, changeDraftApply, changeDraftList, changeDraftView } from '@brain-ripple/contracts/change-drafts';
import { decisionApiPaths, decisionDetail, decisionListQuery, decisionViewPage } from '@brain-ripple/contracts/decisions';
import {
  bridgeBatchHeader, bridgeList, bridgePair, bridgePairResult, bridgeRecord, claimResponse, completeRequest, eventsRequest,
  eventsResponse, heartbeatRequest, heartbeatResponse,
} from '@brain-ripple/contracts/bridge';

import {
  attachmentRecord, attachmentRetention, dmApiPaths, dmLimits, dmPastAgentList, dmSend, dmSendResult, dmThreadPage, instructionResult,
  levelRaiseDecision,
  levelRaiseList, levelRaiseRecord, taskInstruction, taskStreamPage,
} from '@brain-ripple/contracts/dm';
import {
  kbChangesRequest, kbChangesResponse, kbClaimResponse, kbCompleteRequest, kbDocArchive, kbDocDetail, kbDocMove, kbDocRestore, kbDocSave,
  kbDocMoved, kbDocRename, kbDocRenamed, kbDocSaved, kbDocTrash, kbTrashList,
  kbImportPreview, kbImportPreviewApply, kbImportPreviewCreate, kbImportStale, kbImportUnconfirmed,
  kbRevision, kbRevisionList, kbMoveMoreReaders,
  kbSearchResult, kbShareLevelSuggestion, kbShareConflict, kbShareSpaceList, kbShareToCompanyRequest, kbShareToCompanyResult,
  kbSourceCreate, kbSourceList, kbSourceRecord, kbSourceUpdate, kbSpaceList, kbSpaceRecord, kbSpaceUpdate,
  kbIndexRetried, kbLinkConfirm, kbLinkConfirmed, kbLinkRepairList, kbLinkRetried,
  kbSyncRun, kbSyncRunList, kbTree, kbUnansweredReport, kbFrozenPersonalSpaces, departedTenants, aiExcludeSettings, aiExcludeUpdate,
} from '@brain-ripple/contracts/kb';
import {
  driveLinkRequest, driveLinkStart, driveReadResult, driveSearchRequest, driveSearchResult, driveStatus, driveUnlinked,
} from '@brain-ripple/contracts/drive';

import {
  skillCreate, skillInstall, skillList, skillRecord, skillRefusal, skillRestore, skillVersionList,
} from '@brain-ripple/contracts/skills';
import {
  agentConversationList, agentConversationRead, agentConversationRecord, agentFiling, agentFolderCreate, agentFolderList,
  agentFolderOrder, agentFolderRecord, agentFolderRefusal, agentFolderRename, sidebarPrefs, sidebarPrefsUpdate,
} from '@brain-ripple/contracts/sidebar';
import {
  tableColumn, tableColumnCreate, tableColumnUpdate, tableCreate, tableDetail, tableList, tableRefusal, tableRow,
  tableQaInsert, tableQaPage, tableQaQuery, tableRowList, tableRowsCreate, tableRowsPage, tableRowsQuery, tableRowUpdate,
  tableStaleRowError, tableUpdate,
} from '@brain-ripple/contracts/tables';

const json = (schema: object) => ({ 'application/json': { schema } });
const error = (description: string) => ({
  description, content: json({ $ref: '#/components/schemas/ApiError' }),
});
const failure = {
  400: error('Invalid request'), 401: error('Sign-in required'),
  404: error('Object unavailable'), 409: error('State or relation conflict'),
  413: error('Request too large'), 500: error('Internal error'),
};
const tooBusy = { 429: error('Too many large Bridge requests at once; retry after the Retry-After seconds') };
const pathId = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
const scalarQuery = (name: string, schema: object) => ({ name, in: 'query', schema });
const string = { type: 'string' };
const timestamp = { type: 'string', format: 'date-time' };

export function openApi() {
  const paths: Record<string, object> = {};
  const schemas: Record<string, object> = { ApiError: z.toJSONSchema(graphApiError) };

  for (const [resource, entity] of Object.entries(workGraph)) {
    const path = '/api/' + resource;
    const create = z.toJSONSchema(entity.input);
    const state = 'status' in entity ? entity.status.options : undefined;
    const recordProperties = Object.fromEntries(Object.entries(create.properties ?? {}).map(([name, property]) =>
      [name, create.required?.includes(name) ? property : { anyOf: [property, { type: 'null' }] }]));
    // A work item's level is asked for when it is made, never sent back (app.ts publicGraphRow).
    delete recordProperties.data_level;
    if (resource === 'decisions') recordProperties.superseded_by = { type: ['string', 'null'] };
    if (state) recordProperties.status = { type: 'string', enum: state };
    if (resource === 'work-items') {
      Object.assign(recordProperties, {
        claimed_by_user_id: { type: ['string', 'null'] }, claimed_agent_id: { type: ['string', 'null'] },
        claimed_at: { anyOf: [timestamp, { type: 'null' }] }, claim_source: { enum: ['self', null] },
      });
    }

    schemas[entity.kind] = {
      type: 'object',
      properties: {
        ...recordProperties, id: string, tenant_id: string, created_by: string,
        created_at: timestamp, updated_at: timestamp,
      },
      required: [...Object.keys(recordProperties), 'id', 'tenant_id', 'created_by', 'created_at', 'updated_at'],
      additionalProperties: false,
    };
    const item = { $ref: '#/components/schemas/' + entity.kind };
    const response = { description: 'Object', content: json(item) };
    paths[path] = {
      post: {
        summary: 'Create ' + entity.kind,
        requestBody: { required: true, content: json(create) },
        responses: { 201: response, ...failure },
      },
      get: {
        summary: 'List ' + resource,
        parameters: [
          scalarQuery('after', string), scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 100, default: 50 }),
          ...(state ? [scalarQuery('status', { type: 'string', enum: state })] : []),
          ...('owner' in entity ? [scalarQuery('owner_id', string)] : []),
          ...(resource === 'work-items' ? [scalarQuery('claimable', { type: 'string', enum: ['1'] })] : []),
        ],
        responses: { 200: { description: 'Page', content: json({
          type: 'object', required: ['items', 'next_after'],
          properties: { items: { type: 'array', items: item }, next_after: { type: ['string', 'null'] } },
        }) }, ...failure },
      },
    };
    paths[path + '/{id}'] = {
      get: { summary: 'Get ' + entity.kind, parameters: [pathId], responses: { 200: response, ...failure } },
    };
    if (state) {
      const status = { type: 'string', enum: state };
      const schema = resource === 'decisions'
        ? { oneOf: [
            { type: 'object', required: ['status'], additionalProperties: false,
              properties: { status: { type: 'string', enum: state.filter((value) => value !== 'superseded') } } },
            { type: 'object', required: ['status', 'superseded_by'], additionalProperties: false,
              properties: { status: { const: 'superseded' }, superseded_by: string } },
          ] }
        : { type: 'object', required: ['status'], properties: { status }, additionalProperties: false };
      paths[path + '/{id}/status'] = {
        patch: {
          summary: 'Change ' + entity.kind + ' status', parameters: [pathId],
          requestBody: { required: true, content: json(schema) },
          responses: { 200: response, ...failure, 403: error('Core or inner tier; goals and decisions: creator, owner or core') },
          ...(resource === 'work-items' ? { 'x-status-transitions': workItemTransitions } : {}),
        },
      };
    }
    if (resource === 'work-items') {
      paths[path + '/{id}/claim'] = { post: {
        summary: 'Claim an open work item for yourself; who and when come from the server. 404 when the '
          + 'item is above your level; 403 when you may not assign work to the Agent or it may not hold the level; 409 '
          + 'when someone holds it or it is not open; 503 when permissions cannot be checked',
        parameters: [pathId], requestBody: { required: true, content: json(z.toJSONSchema(workItemClaim)) },
        responses: { 200: response, ...failure } } };
      paths[path + '/{id}/release'] = { post: {
        summary: 'Release a claimed work item back to open (the claimer or the owner)',
        parameters: [pathId], requestBody: { required: true, content: json({ type: 'object', additionalProperties: false }) },
        responses: { 200: response, ...failure } } };
    }
  }

  Object.assign(paths, chatPaths(), agentPaths(), orchestrationPaths(), knowledgePaths(), skillPaths(), sidebarPaths(),
    tablePaths(), dispatchReviewPaths());
  schemas.ChatError = z.toJSONSchema(chatApiError);

  return {
    openapi: '3.1.0', info: { title: 'Brain Ripple API', version: '1.1.0' },
    servers: [{ url: '/' }],
    security: [{ session: [] }], paths,
    components: { schemas, securitySchemes: {
      session: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' },
      bridgeToken: { type: 'http', scheme: 'bearer', description: 'Bridge token, shown once at pairing; stored as HMAC only' },
    } },
  };
}

function chatPaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const chatFailure = {
    400: chatError('Invalid request'), 401: chatError('Sign-in required'), 403: chatError('Readable but not allowed'),
    404: chatError('Conversation unavailable'), 409: chatError('Conflict'), 413: chatError('Request too large'),
    500: chatError('Internal error'), 503: chatError('Authorization temporarily unavailable'),
  };
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const page = [
    scalarQuery('before', string), scalarQuery('after', string),
    scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 100, default: 50 }),
  ];
  const limited = { 429: chatError('More than 20 posts in 10 seconds (channels and DMs combined)') };
  const uploadLimited = {
    422: chatError('UPLOAD_LIMIT_MEMBER: the uploader reached their 24-hour limit; UPLOAD_LIMIT_WORKSPACE: the workspace has no room left. Task, DM and channel files and document versions count together; no usage is returned'),
    429: chatError('More than 20 uploads in 60 seconds (task, DM and channel files combined)'),
  };
  const keyRefused = { 400: chatError('Invalid request; KEY_IN_TEXT: the text goes to an Agent and holds what looks like a key or a password (nothing is stored)') };
  const manyInvitations = { 429: chatError('more than 60 requests per minute from one network address (Retry-After)') };
  const peerLeft = { 409: chatError('Conflict; DM_PEER_LEFT when the other person has left the workspace (the DM is read-only)') };
  const archived = { 409: chatError('Conflict; CHANNEL_ARCHIVED when the channel is archived (it stays readable)') };
  // client_key: the same message sent again is answered with the first one, and makes nothing.
  const sentBefore = (schema: z.ZodType) => ({ 200: ok(schema, 'Already received with this client_key: the earlier message') });
  const sentDifferently = '; SENT_DIFFERENTLY when this client_key was already received, not edited or deleted since, and what is stored is not the same';
  const requestLimit = { 429: chatError('More than 20 member request changes in a minute') };
  const commentIdParam = { name: 'commentId', in: 'path', required: true, schema: { type: 'string' } };
  const requestChannelParam = { name: 'channelId', in: 'path', required: true, schema: { type: 'string' } };
  const fileIdParam = { name: 'fileId', in: 'path', required: true, schema: { type: 'string' } };
  return {
    '/api/members': { get: { summary: 'List tenant members', responses: { 200: ok(memberTierList), ...chatFailure } } },
    '/api/members/details': { get: { summary: 'List members with email, departments and, for guests, their channels (core only; a channel the caller may not see is left out)',
      responses: { 200: ok(memberDetailList), ...chatFailure } } },
    '/api/members/{id}': { delete: { summary: 'Revoke a member (core only; a core member by the workspace admin only, never the admin)',
      parameters: [pathId], responses: { 204: { description: 'Revoked' }, ...chatFailure } } },
    '/api/members/{id}/tier': { put: { summary: 'Change a member tier (core only; into or out of core by the workspace admin only, at once)',
      parameters: [pathId], requestBody: body(tierUpdate), responses: { 200: ok(memberWithTier), ...chatFailure } } },
    '/api/member-requests': {
      get: { summary: 'List requests to raise a tier, newest first, 50 a page (core: all of them; anyone else: their own, without tiers or emails; guests: 404)',
        parameters: [scalarQuery('before', string), scalarQuery('state', { type: 'string', enum: ['open', 'closed'] })],
        responses: { 200: ok(memberRequestList), ...chatFailure } },
      post: { summary: 'Ask to raise a tier (outer for themselves; inner for themselves or somebody else; it grants nothing)',
        requestBody: body(memberRequestCreate), responses: { 201: ok(memberRequestOwn, 'Asked'), ...chatFailure, ...requestLimit } },
    },
    '/api/member-requests/{id}': { get: { summary: 'One request with its comments (core, or the person who asked)',
      parameters: [pathId], responses: { 200: ok(memberRequestDetail), ...chatFailure } } },
    '/api/member-requests/{id}/comments': { post: { summary: 'Comment on an open request (core, or the person who asked; both read all of them)',
      parameters: [pathId], requestBody: body(memberRequestCommentCreate),
      responses: { 201: ok(memberRequestComment, 'Added'), ...chatFailure, ...requestLimit } } },
    '/api/member-requests/{id}/comments/{commentId}': { delete: { summary: 'Remove a comment (its author or core; also on a closed request)',
      parameters: [pathId, commentIdParam], responses: { 204: { description: 'Removed' }, ...chatFailure, ...requestLimit } } },
    '/api/member-requests/{id}/channels/{channelId}/preview': { get: { summary: 'What the person would see in this channel (core, for a channel they own)',
      parameters: [pathId, requestChannelParam], responses: { 200: ok(memberRequestChannelPreview), ...chatFailure } } },
    '/api/member-requests/{id}/apply': { post: { summary: 'Change the tier, or add the person to one channel instead (core; refused when what the decision depends on changed: no tier or channel changes, and a request whose facts changed is closed)',
      parameters: [pathId], requestBody: body(memberRequestApply), responses: { 200: ok(memberRequestReview), ...chatFailure, ...requestLimit } } },
    '/api/member-requests/{id}/decline': { post: { summary: 'Decline (core)', parameters: [pathId],
      responses: { 200: ok(memberRequestReview), ...chatFailure, ...requestLimit } } },
    '/api/member-requests/{id}/withdraw': { post: { summary: 'Withdraw (the person who asked)', parameters: [pathId],
      responses: { 200: ok(memberRequestOwn), ...chatFailure, ...requestLimit } } },
    '/api/member-requests/{id}/later': { post: { summary: 'Leave it out of the caller\'s open list for 24 hours (core)', parameters: [pathId],
      responses: { 200: ok(memberRequestSnooze), ...chatFailure, ...requestLimit } } },
    '/api/change-drafts': { get: { summary: 'The caller\'s own open changes that their staff agent prepared, newest first, and the ones that ended lately without a press (core and inner; 404 when the server has this off)',
      responses: { 200: ok(changeDraftList), ...chatFailure } } },
    '/api/change-drafts/{id}': { get: { summary: 'One prepared change, everything on it read now (the person it was prepared for)',
      parameters: [pathId], responses: { 200: ok(changeDraftView), ...chatFailure } } },
    '/api/change-drafts/{id}/apply': { post: { summary: 'Make the prepared change with the caller\'s own permissions (refused when what the card showed changed; an invitation\'s link is in this answer only)',
      parameters: [pathId], requestBody: body(changeDraftApply), responses: { 200: ok(changeDraftApplied), ...chatFailure, ...requestLimit } } },
    '/api/change-drafts/{id}/cancel': { post: { summary: 'Drop a prepared change (the person it was prepared for)', parameters: [pathId],
      responses: { 204: { description: 'Cancelled' }, ...chatFailure, ...requestLimit } } },
    '/api/access-requests': {
      get: { summary: 'List requests to see a channel or a personal document, newest first, 50 a page (mine: the caller\'s own; to_me: open ones for what the caller owns now; guests: 404)',
        parameters: [scalarQuery('view', { type: 'string', enum: ['mine', 'to_me'] }), scalarQuery('before', string)],
        responses: { 200: ok(accessRequestList), ...chatFailure } },
      post: { summary: 'Ask the owner to see a channel or a personal document (the same answer whether or not it exists; it grants nothing)',
        requestBody: body(accessRequestCreate), responses: { 201: ok(accessRequestOwn, 'Asked'), ...chatFailure, ...requestLimit } },
    },
    '/api/access-requests/{id}/withdraw': { post: { summary: 'Withdraw (the person who asked)', parameters: [pathId],
      responses: { 200: ok(accessRequestOwn), ...chatFailure, ...requestLimit } } },
    '/api/access-requests/{id}/decision': { post: { summary: 'Grant or decline (the owner now; a grant checks the person\'s access again and a request that no longer fits is set aside with 409; a no is kept on the owner\'s side and the person who asked sees the request open until it expires)',
      parameters: [pathId], requestBody: body(accessRequestDecision), responses: { 200: ok(accessRequestDecided), ...chatFailure, ...requestLimit } } },
    '/api/workspace/admin': { post: { summary: 'Hand the workspace admin over to another core member (the admin only; at once)',
      requestBody: body(workspaceAdminTransfer), responses: { 200: ok(workspaceAdminResult), ...chatFailure } } },
    '/api/workspace/above-tier-rows': { get: { summary: 'List people still in a channel their tier does not read (the one-time sweep; the workspace admin only; the name only of a channel the admin reads)',
      responses: { 200: ok(aboveTierRowList), ...chatFailure } } },
    '/api/workspace/above-tier-rows/resolve': { post: { summary: 'Take the person out of the channel, or keep them as an exception (the workspace admin only; 404 when the row is no longer above the tier)',
      requestBody: body(aboveTierResolve), responses: { 200: ok(aboveTierRow), ...chatFailure } } },
    '/api/workspace/storage-usage': { get: { summary: 'Who uses the workspace\'s room, as files and as document versions (the core tier only; bytes per person, no file or document names; user_id null for versions from a sync or an import). Files in direct messages, with a person or with an agent, are not in these numbers, so together they can be less than what the workspace keeps. Personal data: names and ids of members',
      responses: { 200: ok(storageUsage), ...chatFailure } } },
    '/api/workspace/late-changes': { get: { summary: 'How many permission changes the permission service has not taken for more than five minutes, and since when (the workspace admin only)',
      responses: { 200: ok(lateChanges), ...chatFailure } } },
    '/api/workspace/leave': { post: { summary: 'Leave the workspace (the admin hands over first; 409 when nobody can take over; 409 SUCCESSOR_CHANGED when expected_successor_id is not the one chosen now)',
      requestBody: { ...body(workspaceLeave), required: false }, responses: { 204: { description: 'Left' }, ...chatFailure } } },
    '/api/tier-changes': { get: { summary: 'List open company-agent position and scope changes, the workspace admin, and (admin only) who would take over on leaving',
      responses: { 200: ok(tierChangeList), ...chatFailure } } },
    ...Object.fromEntries(['confirm', 'reject', 'withdraw'].map((action) => [
      '/api/tier-changes/{id}/' + action, { post: { summary: action + ' a company-agent position or scope change', parameters: [pathId],
        ...(action === 'confirm' && { requestBody: { ...body(tierChangeConfirm), required: false } }),
        responses: { 200: ok(tierChangeRecord), ...chatFailure } } },
    ])),
    '/api/notice': { get: { summary: 'Whether the caller accepted the current join notice', responses: { 200: ok(joinNoticeView), ...chatFailure } } },
    '/api/notice/acceptance': { post: { summary: 'Accept the current join notice (409 for an older version)',
      requestBody: body(joinNoticeAccept), responses: { 200: ok(joinNoticeView), ...chatFailure } } },
    '/api/tier-settings': {
      get: { summary: 'Read tier labels and visibility', responses: { 200: ok(tierSettings), ...chatFailure } },
      put: { summary: 'Set tier labels and visibility (core only; admin_user_id is refused)', requestBody: body(tierSettingsUpdate),
        responses: { 200: ok(tierSettings), ...chatFailure } },
    },
    '/api/invitations': {
      get: { summary: 'List visible pending invitations', responses: { 200: ok(invitationList), ...chatFailure, ...manyInvitations } },
      post: { summary: 'Create a copyable invitation link', requestBody: body(invitationCreate),
        responses: { 201: ok(invitationCreated, 'Created'), ...chatFailure, ...manyInvitations,
          400: chatError('Bad request; INVITATION_CHANNEL_LEVEL with error.channel_ids when listed channels are above the invited tier (nothing is created)') } },
    },
    '/api/invitations/{id}': { delete: { summary: 'Cancel a pending invitation', parameters: [pathId],
      responses: { 204: { description: 'Canceled' }, ...chatFailure, ...manyInvitations } } },
    '/api/invitations/{id}/accept': { post: { summary: 'Accept an invitation matching the verified session email', parameters: [pathId],
      responses: { 200: ok(invitationAccepted), ...chatFailure, ...manyInvitations } } },
    '/api/channels': {
      get: { summary: 'List readable channels', responses: { 200: ok(channelList), ...chatFailure } },
      post: { summary: 'Create channel (creator becomes owner)', requestBody: body(channelCreate),
        responses: { 201: ok(channelRecord, 'Created'), ...chatFailure } },
    },
    '/api/channels/{id}': { get: { summary: 'Get channel', parameters: [pathId], responses: { 200: ok(channelRecord), ...chatFailure } } },
    '/api/channels/{id}/members': {
      get: { summary: 'List channel members', parameters: [pathId], responses: { 200: ok(channelMemberList), ...chatFailure } },
      post: { summary: 'Add member (self for public channels, anyone for owners)', parameters: [pathId],
        requestBody: body(channelMemberAdd),
        responses: { 200: ok(channelMemberRecord, 'Already a member'), 201: ok(channelMemberRecord, 'Added'), ...chatFailure } },
    },
    '/api/channels/{id}/topics': { get: { summary: 'List topics with unread counts', parameters: [pathId], responses: { 200: ok(topicList), ...chatFailure } } },
    '/api/channels/{id}/messages': {
      get: { summary: 'List messages oldest to newest', parameters: [pathId, scalarQuery('topic', string), ...page],
        responses: { 200: ok(messagePage), ...chatFailure } },
      post: { summary: 'Post message (members only). @ of your own 幕僚 makes it a 幕僚 request; the reply comes back to the topic', parameters: [pathId], requestBody: body(messageCreate),
        responses: { ...sentBefore(messageRecord), 201: ok(messageRecord, 'Created'), ...chatFailure,
          409: chatError(archived[409].description + sentDifferently), ...limited, ...keyRefused } },
    },
    '/api/messages/{id}': { patch: { summary: 'Edit own message', parameters: [pathId], requestBody: body(messageEdit),
      responses: { 200: ok(messageRecord), ...chatFailure, ...archived, ...keyRefused } } },
    '/api/messages/{id}/removal': { post: { summary: 'Ask to remove a channel message (core; at once for a single core member)',
      parameters: [pathId], requestBody: body(messageRemovalCreate),
      responses: { 201: ok(messageRemovalRecord, 'Requested or removed'), ...chatFailure, ...limited } } },
    '/api/message-removals': { get: { summary: 'Open removal requests (core)', responses: { 200: ok(messageRemovalList), ...chatFailure } } },
    '/api/message-removals/{id}/decision': { post: { summary: 'Confirm, reject (a second core member) or withdraw (the requester)',
      parameters: [pathId], requestBody: body(messageRemovalDecision),
      responses: { 200: ok(messageRemovalRecord), ...chatFailure, ...limited } } },
    '/api/channels/{id}/read': { post: { summary: 'Move read position forward', parameters: [pathId], requestBody: body(markRead),
      responses: { 200: ok(unreadEntry), ...chatFailure } } },
    '/api/dms': {
      get: { summary: 'List my direct messages', responses: { 200: ok(dmList), ...chatFailure } },
      post: { summary: 'Get or open a 1:1 direct message', requestBody: body(dmOpen),
        responses: { 200: ok(dmRecord, 'Existing'), 201: ok(dmRecord, 'Created'), ...chatFailure } },
    },
    '/api/dms/{id}/messages': {
      get: { summary: 'List direct messages oldest to newest', parameters: [pathId, ...page], responses: { 200: ok(dmMessagePage), ...chatFailure } },
      post: { summary: 'Send direct message', parameters: [pathId], requestBody: body(dmMessageCreate),
        responses: { ...sentBefore(dmMessageRecord), 201: ok(dmMessageRecord, 'Created'), ...chatFailure,
          409: chatError(peerLeft[409].description + sentDifferently), ...limited } },
    },
    '/api/dm-messages/{id}': {
      patch: { summary: 'Edit own direct message (the old text is not kept)', parameters: [pathId], requestBody: body(dmMessageEdit),
        responses: { 200: ok(dmMessageRecord), ...chatFailure, ...peerLeft, ...limited } },
      delete: { summary: 'Delete own direct message (returns the tombstone; again → the same tombstone)', parameters: [pathId],
        responses: { 200: ok(dmMessageRecord), ...chatFailure, ...limited } },
    },
    '/api/dms/{id}/files': { post: { summary: 'Upload a file to send (multipart field "file"; rejected files are not stored)',
      parameters: [pathId],
      requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'],
        properties: { file: { type: 'string', format: 'binary' } } } } } },
      responses: { 201: ok(dmFileUpload, 'Ready or rejected'), ...chatFailure, ...peerLeft, ...uploadLimited } } },
    '/api/dms/{id}/files/{fileId}': {
      get: { summary: 'Download a sent file (both people) or your own unsent file', parameters: [pathId, fileIdParam],
        responses: { 200: { description: 'The file', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
          ...chatFailure } },
      delete: { summary: 'Delete your own unsent file (a sent file goes with its message)', parameters: [pathId, fileIdParam],
        responses: { 204: { description: 'Deleted' }, ...chatFailure, ...limited } },
    },
    '/api/channels/{id}/files': { post: { summary: 'Upload a file to send in the channel (multipart field "file"; rejected files are not stored)',
      parameters: [pathId],
      requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'],
        properties: { file: { type: 'string', format: 'binary' } } } } } },
      responses: { 201: ok(dmFileUpload, 'Ready or rejected'), ...chatFailure, ...archived, ...uploadLimited } } },
    '/api/channels/{id}/files/{fileId}': {
      get: { summary: 'Download a sent file (readers of the channel) or your own unsent file', parameters: [pathId, fileIdParam],
        responses: { 200: { description: 'The file', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
          ...chatFailure } },
      delete: { summary: 'Delete your own unsent file (a sent file goes with its message)', parameters: [pathId, fileIdParam],
        responses: { 204: { description: 'Deleted' }, ...chatFailure, ...limited } },
    },
    '/api/dms/{id}/read': { post: { summary: 'Move read position forward', parameters: [pathId], requestBody: body(markRead),
      responses: { 200: ok(unreadEntry), ...chatFailure } } },
    '/api/unread': { get: { summary: 'Unread and mention counts per conversation', responses: { 200: ok(unreadSummary), ...chatFailure } } },
    '/api/search/messages': { get: {
      summary: 'Search messages in my channels and person DMs, newest first',
      parameters: [
        { ...scalarQuery('q', string), required: true }, scalarQuery('scope', { type: 'string', enum: ['all', 'channels', 'dms'] }),
        scalarQuery('channel_id', string), scalarQuery('person_id', string), scalarQuery('from', timestamp),
        scalarQuery('to', timestamp), scalarQuery('cursor', string),
        scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 50, default: 20 }),
      ],
      responses: { 200: ok(messageSearchResult), ...chatFailure, 429: chatError('More than 60 searches per minute') },
    } },
    '/api/audit-records': { get: {
      summary: 'Audit records the workspace admin can see, newest first (workspace admin only)',
      parameters: [
        scalarQuery('action', { type: 'array', maxItems: 50, items: string }),
        scalarQuery('exclude_action', { type: 'array', maxItems: 50, items: string }),
        scalarQuery('actor_id', string), scalarQuery('object_id', string), scalarQuery('from', timestamp), scalarQuery('to', timestamp),
        scalarQuery('result', { type: 'string', enum: ['blocked'] }), scalarQuery('cursor', string),
        scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 100, default: 50 }),
      ],
      responses: { 200: ok(auditRecordPage), ...chatFailure, 429: chatError('More than 30 requests per minute') },
    } },
    '/api/refs/search': { get: {
      summary: 'Work items, decisions and documents I can read, to @ in a message (at most 20)',
      parameters: [{ ...scalarQuery('q', string), required: true }, scalarQuery('type', { type: 'string', enum: ['work', 'decision', 'doc'] })],
      responses: { 200: ok(refSearchResult), ...chatFailure },
    } },
    '/api/refs/share-check': { post: {
      summary: 'Whether someone in a conversation I am in cannot read these documents (yes or no for each one I can read)',
      requestBody: body(refShareCheck), responses: { 200: ok(refShareCheckResult), ...chatFailure },
    } },
    '/api/refs/share': { post: {
      summary: 'Share my personal document @-ed in my sent message with the conversation; whether someone was left out as their tier is too low',
      requestBody: body(refShare), responses: { 200: ok(refShareResult), ...chatFailure },
    } },
    '/api/kb/docs/{id}/shares/{userId}': { delete: {
      summary: 'Take back the share a person has of my personal document (by @ or frontmatter), if any; 404 unless I own it',
      parameters: [pathId, { name: 'userId', in: 'path', required: true, schema: string }],
      responses: { 200: ok(refShareRevokeResult), ...chatFailure },
    } },
  };
}

function agentPaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const failure = {
    400: chatError('Invalid request'), 401: chatError('Sign-in required'), 403: chatError('Visible but not allowed'),
    404: chatError('Unavailable or not usable'), 409: chatError('Conflict'), 429: chatError('Too many agent or group writes'),
    500: chatError('Internal error'), 503: chatError('Permission service unavailable; the write was not made (retryable)'),
  };
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const userId = { name: 'userId', in: 'path', required: true, schema: { type: 'string' } };
  return {
    '/api/me': { get: { summary: 'My user, tenant and tenant role (member.role)', responses: { 200: ok(meView), ...failure } } },
    '/api/agent-templates': { get: { summary: 'Built-in agent templates', responses: { 200: ok(agentTemplateList), ...failure } } },
    '/api/agents': {
      get: { summary: 'Agents I may use, with my_use', parameters: [scalarQuery('kind', { type: 'string', enum: ['staff', 'personal', 'team'] })],
        responses: { 200: ok(agentList), ...failure } },
      post: { summary: 'Create a personal agent, or a team agent (core). A team agent starts at outer; a higher position opens a promotion request (no other core member: 409)', requestBody: body(agentCreate),
        responses: { 201: ok(agentDetail, 'Created'), ...failure } },
    },
    '/api/agents/{id}': {
      get: { summary: 'Agent detail; system_prompt and grants for owner and admins only', parameters: [pathId],
        responses: { 200: ok(agentDetail), ...failure } },
      patch: { summary: 'Update a personal agent (owner) or a team agent (core). Clearing or changing a channel scope (alone) is 202: a second core member confirms',
        parameters: [pathId], requestBody: body(agentUpdate),
        responses: { 200: ok(agentDetail), 202: ok(tierChangeRecord, 'Scope change requested'), ...failure } },
    },
    '/api/agents/{id}/position': { put: { summary: 'Set a company agent position (core). Demotion 200 at once; promotion 202 waits for a second core member',
      parameters: [pathId], requestBody: body(agentPositionUpdate),
      responses: { 200: ok(agentRecord, 'Demoted (or unchanged)'), 202: ok(tierChangeRecord, 'Promotion requested'), ...failure } } },
    [d1ReviewPaths.list]: { get: { summary: 'D1 migration review list (core); pending first', responses: { 200: ok(d1ReviewList), ...failure } } },
    [d1ReviewPaths.decide('{id}')]: { post: { summary: 'Confirm or drop a D1 review item (core, audited); a widened drop needs a remedy that takes it away (else 400); decided items 409',
      parameters: [pathId], requestBody: body(d1ReviewDecision), responses: { 200: ok(d1ReviewRecord), ...failure } } },
    [d1ReviewPaths.decideGroup('{key}')]: { post: { summary: 'Sign a D1 group <rule>:<tier> at once (core); one batch id, audited per row; drop takes exclude or position',
      parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }], requestBody: body(d1ReviewDecision),
      responses: { 200: ok(d1ReviewList), ...failure } } },
    '/api/groups': {
      get: { summary: 'List groups (admins)', responses: { 200: ok(groupList), ...failure } },
      post: { summary: 'Create group (admins)', requestBody: body(groupCreate), responses: { 201: ok(groupRecord, 'Created'), ...failure } },
    },
    '/api/groups/{id}/members': { post: { summary: 'Add group member (admins)', parameters: [pathId],
      requestBody: { required: true, content: json({ type: 'object', required: ['user_id'], additionalProperties: false, properties: { user_id: string } }) },
      responses: { 200: ok(groupRecord, 'Already a member'), 201: ok(groupRecord, 'Added'), ...failure } } },
    '/api/groups/{id}/members/{userId}': { delete: { summary: 'Remove group member (admins)', parameters: [pathId, userId],
      responses: { 200: ok(groupRecord), ...failure } } },
  };
}

function orchestrationPaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const failure = {
    400: chatError('Invalid request'), 401: chatError('Sign-in or Bridge token required'), 403: chatError('Not allowed'),
    404: chatError('Unavailable'), 409: chatError('Already final or not pending'), 429: chatError('Too many requests'),
    500: chatError('Internal error'), 503: chatError('Authorization temporarily unavailable'),
  };
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const keyRefused = { 400: chatError('Invalid request; KEY_IN_TEXT: the text holds what looks like a key or a password (nothing is stored)') };
  const bridge = { security: [{ bridgeToken: [] }] };
  const page = [
    scalarQuery('before', string), scalarQuery('after', string),
    scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 100, default: 50 }),
  ];
  const sentDifferently = { 409: chatError('Conflict; SENT_DIFFERENTLY when the message already received is not the same, or it cannot be told') };
  return {
    '/api/staff/messages': { get: { summary: 'My 幕僚 conversation (oldest first within the page)', parameters: page,
      responses: { 200: ok(staffMessagePage), ...failure } } },
    '/api/staff/requests': { post: { summary: 'Ask my 幕僚; up to five distinct @Agent mentions are dispatched (hop 2); without one it routes by capability or asks back (routing)',
      requestBody: body(staffRequest), responses: {
        200: ok(staffRequestResult, 'Already received with this client_key: the earlier request with its tasks, without routing'),
        201: ok(staffRequestResult, 'Accepted'), ...failure, ...sentDifferently, ...keyRefused } } },
    [agentApiPaths.staffPlans]: { get: { summary: 'My 幕僚 plans, newest first; status=proposed lists open cards only',
      parameters: [scalarQuery('status', { type: 'string', enum: ['proposed'] }), scalarQuery('since', string),
        scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 50, default: 20 })],
      responses: { 200: ok(staffPlanList), ...failure } } },
    [agentApiPaths.staffPlan('{id}')]: { get: { summary: 'One of my 幕僚 plans', parameters: [pathId],
      responses: { 200: ok(staffPlanRecord), ...failure } } },
    [agentApiPaths.staffPlanConfirm('{id}')]: { post: { summary: 'Confirm a card: every Agent is checked again; the level may only go lower (higher → 400); expired or decided → 409; nobody left → 422 NO_TARGET and the card is cancelled',
      parameters: [pathId], requestBody: body(staffPlanConfirm),
      responses: { 200: ok(staffPlanConfirmResult), 422: chatError('Nobody left to dispatch to'), ...failure } } },
    [agentApiPaths.staffPlanCancel('{id}')]: { post: { summary: 'Cancel a card (no body); decided or expired → 409', parameters: [pathId],
      responses: { 200: ok(staffPlanCancelResult), ...failure } } },
    '/api/tasks': { get: { summary: 'Tasks I asked for, newest first', parameters: [
      scalarQuery('status', string), scalarQuery('state', { type: 'string', enum: ['open', 'final'] }),
      scalarQuery('agent_id', string), scalarQuery('request_id', z.toJSONSchema(taskListQuery.shape.request_id.unwrap())),
      scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 100, default: 50 }),
    ], responses: { 200: ok(taskList), ...failure } } },
    '/api/tasks/{id}': { get: { summary: 'Task (original asker only; an Agent they cannot use now is hidden)', parameters: [pathId], responses: { 200: ok(taskRecord), ...failure } } },
    '/api/tasks/{id}/timeline': { get: { summary: 'Handoff timeline of a task: the chain above it and what it handed on; Agents the asker cannot use are hidden (original asker only)',
      parameters: [pathId], responses: { 200: ok(taskTimeline), ...failure } } },
    '/api/tasks/{id}/cancel': { post: { summary: 'Cancel a task and its open descendants (original asker only)', parameters: [pathId],
      responses: { 200: ok(taskRecord), ...failure } } },
    '/api/approvals': { get: { summary: 'Approval cards I can see', parameters: [scalarQuery('status', { type: 'string',
      enum: ['pending', 'approved', 'rejected', 'expired', 'stopped', 'kept', 'resubmitted'] })], responses: { 200: ok(approvalList), ...failure } } },
    '/api/approvals/{id}': { post: { summary: 'Decide an A3 card (use level approve); keep_draft pauses the task on_hold with its output kept',
      parameters: [pathId], requestBody: body(approvalDecision), responses: { 200: ok(approvalRecord), ...failure } } },
    [agentApiPaths.resubmitApproval('{id}')]: { post: { summary: 'Resubmit a kept A3 card of my on_hold task as a new card (once; again → 409)',
      parameters: [pathId], responses: { 201: ok(approvalRecord, 'New pending card'), ...failure } } },
    [agentApiPaths.decisionCards]: { get: { summary: 'My decision cards (timeouts applied first)', parameters: [scalarQuery('status', { type: 'string',
      enum: ['pending', 'answered', 'expired', 'stopped'] })], responses: { 200: ok(decisionCardList), ...failure } } },
    [agentApiPaths.answerDecisionCard('{id}')]: { post: { summary: 'Answer a decision card (original asker only); the task goes on',
      parameters: [pathId], requestBody: body(decisionCardAnswer), responses: { 200: ok(decisionCardRecord), ...failure } } },
    // 核准（可改字） on a held-reply or held-question card. Web session only (a Bearer token gets 401); not the owner's card or
    // another company's 404; any other card (a question card without its Agents too), ended or past due 409, as in an
    // archived channel (CHANNEL_ARCHIVED); 400 while the owner's Computer Use may run, and for a key in the text
    // (KEY_IN_TEXT); refused now → 200 with `refused`.
    // The card stays.
    [agentApiPaths.releaseDecisionCard('{id}')]: { post: { summary: 'Approve a held Agent reply or question, the text may be edited (card owner, web session only)',
      parameters: [pathId], requestBody: body(decisionCardRelease), responses: { 200: ok(decisionCardReleaseResult), ...failure, ...keyRefused } } },
    [agentApiPaths.computerUseGrants]: { get: { summary: 'My live grants: one agent, conversation and app or own MCP tool each; 24 hours',
      responses: { 200: ok(computerUseGrantList), ...failure } } },
    [agentApiPaths.computerUseProofNeeded]: { get: { summary: 'Whether my approves need a desktop proof now: while my Computer Use may run',
      responses: { 200: ok(desktopProofNeeded), ...failure } } },
    [agentApiPaths.computerUseGrant('{id}')]: { delete: { summary: 'Take back one of my live grants (an app or an MCP tool)',
      parameters: [pathId], responses: { 204: { description: 'Ended' }, ...failure } } },
    [agentApiPaths.mcpChanges]: { post: { summary: 'Ask to accept my MCP server\'s tools, or to mark one read only; confirmed on my Mac within 5 minutes',
      requestBody: body(mcpChangeRequest), responses: { 201: ok(mcpChangeRecord), ...failure } } },
    [agentApiPaths.mcpChangeConfirm('{id}')]: { post: { summary: 'Apply an MCP change once, with a desktop proof over its id and time; checked again first',
      parameters: [pathId], requestBody: body(mcpChangeConfirm), responses: { 200: ok(mcpChangeResult), ...failure } } },
    [agentApiPaths.mcpServerOff('{id}')]: { post: { summary: 'Turn my MCP server off for all my Macs, with its tools, marks, grants and unconfirmed changes',
      parameters: [pathId], responses: { 200: ok(mcpServerOffResult), ...failure } } },
    [decisionApiPaths.list]: { get: { summary: 'Decisions: current (proposed, decided) by default; view=history adds superseded and withdrawn',
      parameters: [scalarQuery('view', { type: 'string', enum: ['current', 'history'], default: 'current' }),
        scalarQuery('space_id', string), scalarQuery('after', string),
        scalarQuery('limit', z.toJSONSchema(decisionListQuery.shape.limit, { io: 'input' }))],
      responses: { 200: ok(decisionViewPage), ...failure } } },
    [decisionApiPaths.detail('{id}')]: { get: { summary: 'A decision with what it replaced and what replaced it', parameters: [pathId],
      responses: { 200: ok(decisionDetail), ...failure } } },
    '/api/stop': { post: { summary: 'Emergency stop (core tier only): mine, or tenant; everything stops within 10 s',
      requestBody: body(stopRequest), responses: { 200: ok(stopResult), ...failure } } },
    [agentApiPaths.stopCount]: { get: { summary: 'How many tasks a tenant-wide stop would stop now (core tier only)',
      responses: { 200: ok(stopCount), ...failure } } },
    // Agent to Agent pauses (owner: the Agent owner; channel: the channel owner; tenant: core) and own usage.
    [agentApiPaths.agentPauses]: {
      get: { summary: 'The pauses of one channel (its owner only), oldest first',
        parameters: [{ ...scalarQuery('channel_id', string), required: true }], responses: { 200: ok(agentPauseList), ...failure } },
      post: { summary: 'Pause Agent to Agent messages in a scope (already paused: 200 with the same id)',
        requestBody: body(agentPauseCreate),
        responses: { 201: ok(agentPauseCreated, 'Paused'), 200: ok(agentPauseCreated, 'Already paused'), ...failure } } },
    [agentApiPaths.agentPause('{id}')]: { delete: { summary: 'Lift a pause (the same authority as adding it)',
      parameters: [pathId], responses: { 204: { description: 'Lifted' }, ...failure } } },
    [agentApiPaths.agentLimitsMe]: { get: { summary: 'The caller\'s own Agent message counts today and this hour (Asia/Taipei day), and days in a row at a limit (core also sees the company pool\'s)',
      responses: { 200: ok(agentLimitsMe), ...failure } } },
    '/api/bridges': {
      get: { summary: 'My paired Bridges', responses: { 200: ok(bridgeList), ...failure } },
      post: { summary: 'Pair a Bridge; the token is returned once', requestBody: body(bridgePair),
        responses: { 201: ok(bridgePairResult, 'Paired'), ...failure } },
    },
    '/api/bridges/{id}': { delete: { summary: 'Revoke a Bridge; its running work returns to the queue', parameters: [pathId],
      responses: { 200: ok(bridgeRecord), ...failure } } },
    '/api/bridge/heartbeat': { post: { ...bridge, summary: 'Bridge heartbeat (every 3 s)', requestBody: body(heartbeatRequest),
      responses: { 200: ok(heartbeatResponse), ...failure, ...tooBusy } } },
    '/api/bridge/claim': { post: { ...bridge, summary: 'Claim the next task (long poll up to 25 s)',
      requestBody: { required: true, content: json({ type: 'object', additionalProperties: false }) },
      responses: { 200: ok(claimResponse), ...failure, ...tooBusy } } },
    '/api/bridge/tasks/{id}/events': { post: { ...bridge, summary: 'Report events of a claimed task; a batch sent again under its number is carried out once',
      parameters: [pathId, { name: bridgeBatchHeader, in: 'header', required: false, schema: { type: 'string', format: 'uuid' },
        description: 'The number of this batch, the same on every try of it. Without it, each try counts as a new batch' }],
      requestBody: body(eventsRequest), responses: { 200: ok(eventsResponse), ...failure,
        409: chatError('BATCH_MISMATCH: the number was used for another batch; otherwise already final'), ...tooBusy } } },
    '/api/bridge/tasks/{id}/complete': { post: { ...bridge, summary: 'Finish a claimed task', parameters: [pathId],
      requestBody: body(completeRequest), responses: { 204: { description: 'Recorded' }, ...failure, ...tooBusy } } },
    [dmApiPaths.pastAgents]: { get: { summary: 'Agents I wrote to and cannot use now (id and last message time only, newest first)',
      responses: { 200: ok(dmPastAgentList), ...failure } } },
    [dmApiPaths.limits('{id}')]: { get: { summary: 'Automatic limits for a new DM message to this agent', parameters: [pathId],
      responses: { 200: ok(dmLimits), ...failure } } },
    [dmApiPaths.messages('{id}')]: {
      get: { summary: 'My DM thread with this agent', parameters: [pathId, ...page], responses: { 200: ok(dmThreadPage), ...failure } },
      post: { summary: 'Send a DM: one task at the computed limits (「進階」 only lowers); skill_id must be mine and installed here',
        parameters: [pathId], requestBody: body(dmSend), responses: {
          200: ok(dmSendResult, 'Already received with this client_key, or the latest attempt made with retry_of has not ended: that message and its task'),
          201: ok(dmSendResult, 'Task created'), ...failure, ...sentDifferently, ...keyRefused } },
    },
    [dmApiPaths.attachments('{id}')]: { post: { summary: 'Upload an attachment (multipart: file, data_level); a refused file is 201 with status rejected and is not stored',
      parameters: [pathId], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'],
        properties: { file: { type: 'string', format: 'binary' }, data_level: { type: 'string', enum: ['public', 'internal', 'confidential', 'secret'] } } } } } },
      responses: { 201: ok(attachmentRecord, 'Stored or rejected'), 413: chatError('Body too large'), ...failure,
        422: chatError('UPLOAD_LIMIT_MEMBER or UPLOAD_LIMIT_WORKSPACE: an upload limit is reached (no usage is returned)'),
        429: chatError('More than 20 uploads in 60 seconds (task, DM and channel files combined)') } } },
    [dmApiPaths.attachmentRetention]: { get: { summary: 'How long attachments stay: sent ones sent_days after their task finished (default 365), unsent ones 24 hours',
      responses: { 200: ok(attachmentRetention), ...failure } } },
    [dmApiPaths.attachment('{id}')]: {
      get: { summary: 'Attachment bytes (uploader only; attachment, nosniff, CSP sandbox)', parameters: [pathId],
        responses: { 200: { description: 'The file' }, ...failure } },
      delete: { summary: 'Delete an unsent attachment (sent: 409)', parameters: [pathId], responses: { 204: { description: 'Deleted' }, ...failure } },
    },
    [dmApiPaths.instructions('{id}')]: { post: { summary: '補充指示 for a running task (asker only): live for Claude, restart for Codex',
      parameters: [pathId], requestBody: body(taskInstruction), responses: { 202: ok(instructionResult, 'Accepted'), ...failure, ...keyRefused } } },
    [dmApiPaths.events('{id}')]: { get: { summary: 'Steps and text pieces after a seq (asker only; realtime catch-up); empty while the asker may not use the Agent or that cannot be confirmed',
      parameters: [pathId, scalarQuery('after', { type: 'integer', minimum: 0, default: 0 }),
        scalarQuery('limit', { type: 'integer', minimum: 1, maximum: 500, default: 200 })],
      responses: { 200: ok(taskStreamPage), ...failure } } },
    [dmApiPaths.levelRaises]: { get: { summary: 'My level raise cards', parameters: [scalarQuery('status', { type: 'string',
      enum: ['pending', 'approved', 'rejected', 'expired'] })], responses: { 200: ok(levelRaiseList), ...failure } } },
    [dmApiPaths.decideLevelRaise('{id}')]: { post: { summary: 'Decide a level raise (original asker only, card buttons only; via reaction is 400); approve re-checks access and the run (else 409)',
      parameters: [pathId], requestBody: body(levelRaiseDecision), responses: { 200: ok(levelRaiseRecord), ...failure } } },
    '/api/bridge/tasks/{id}/attachments/{attachmentId}': { get: { ...bridge, summary: 'Attachment bytes of a task this Bridge is running',
      parameters: [pathId, { name: 'attachmentId', in: 'path', required: true, schema: string }],
      responses: { 200: { description: 'The file' }, ...failure } } },
  };
}


function knowledgePaths() {
  const errors = { ...failure, 403: error('Core tier required'), 503: error('Authorization temporarily unavailable') };
  const documentLimited = {
    422: error('UPLOAD_LIMIT_MEMBER, UPLOAD_LIMIT_WORKSPACE or DOCUMENT_LIMIT_MEMBER (all the versions this person made): no room for another version, nothing was stored (no usage is returned)'),
    429: error('More than 30 document changes in 60 seconds (save, restore, archive, trash, move, rename, share and link repair combined)'),
  };
  const ok = (schema: z.ZodType) => ({ description: 'OK', content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const source = scalarQuery('source_id', string);
  const bridge = { security: [{ bridgeToken: [] }] };
  const previewId = { name: 'previewId', in: 'path', required: true, schema: string };
  const previewLimit = { 429: error('More than 10 combined preview creation, read or apply requests per person in a minute') };
  const closed = { ...ok(kbImportStale),
    description: 'PREVIEW_STALE with its reason, or PREVIEW_EXPIRED or NOT_AWAITING with only the error: preview again' };
  return {
    '/api/kb/sources': {
      get: { summary: 'List vaults (core only)', responses: { 200: ok(kbSourceList), ...errors } },
      post: { summary: 'Add a vault (core only)', requestBody: body(kbSourceCreate), responses: { 201: ok(kbSourceRecord), ...errors } },
    },
    '/api/kb/sources/{id}': {
      get: { summary: 'Read vault settings (core only)', parameters: [pathId], responses: { 200: ok(kbSourceRecord), ...errors } },
      patch: { summary: 'Change vault settings (core only)', parameters: [pathId],
        requestBody: body(kbSourceUpdate), responses: { 200: ok(kbSourceRecord), ...errors } },
    },
    '/api/kb/sources/{id}/sync': { post: { summary: 'Request an immediate sync (core only)', parameters: [pathId],
      responses: { 202: ok(kbSyncRun), ...errors } } },
    '/api/kb/sources/{id}/import': { post: { summary: 'Import the repo once; Postgres holds the documents afterwards (core only)',
      parameters: [pathId], responses: { 202: ok(kbSyncRun), ...errors } } },
    '/api/kb/sources/{id}/runs': { get: { summary: 'List sync runs (core only)', parameters: [pathId],
      responses: { 200: ok(kbSyncRunList), ...errors } } },
    '/api/kb/sources/{id}/spaces': { get: { summary: 'List vault spaces (core only)', parameters: [pathId],
      responses: { 200: ok(kbSpaceList), ...errors } },
    put: { summary: 'Set space access; the folder is in the body (core only; 409 ABOVE_OWNER_LEVEL when it holds more than its new owner may read, 409 PREVIEW_REQUIRED when it waits for its first setting)', parameters: [pathId],
      requestBody: body(kbSpaceUpdate), responses: { 200: ok(kbSpaceRecord), ...errors } } },
    '/api/kb/sources/{id}/import-previews': { post: { summary: 'Preview who would read what after the first setting of folders (core only)',
      parameters: [pathId], requestBody: body(kbImportPreviewCreate),
      responses: { 201: ok(kbImportPreview), ...errors, ...previewLimit, 409: error('NOT_AWAITING: a folder is missing or already set up') } } },
    '/api/kb/sources/{id}/import-previews/{previewId}': { get: { summary: 'Count your own open preview again (core only)',
      parameters: [pathId, previewId], responses: { 200: ok(kbImportPreview), ...errors, ...previewLimit, 409: closed } } },
    '/api/kb/sources/{id}/import-previews/{previewId}/apply': { post: {
      summary: 'Set up every folder of your own preview, or none (core only; 400 while your Computer Use may run: nothing was changed and the preview stays open)', parameters: [pathId, previewId],
      requestBody: body(kbImportPreviewApply), responses: { 200: ok(kbSpaceList), ...errors, ...previewLimit, 409: closed,
        422: { ...ok(kbImportUnconfirmed), description: 'Items are not confirmed; nothing was changed and the preview stays open' } } } },
    '/api/kb/tree': { get: { summary: 'List readable documents', parameters: [source], responses: { 200: ok(kbTree), ...errors } } },
    '/api/kb/docs/{id}': { get: { summary: 'Read a permitted document and its links', parameters: [pathId],
      responses: { 200: ok(kbDocDetail), ...errors } } },
    '/api/kb/docs/{id}/share-to-company': { post: { summary: 'Share a document of your personal space to a company space',
      parameters: [pathId], requestBody: body(kbShareToCompanyRequest),
      responses: { 200: ok(kbShareToCompanyResult), 201: ok(kbShareToCompanyResult), ...errors, ...documentLimited,
        409: { ...ok(kbShareConflict), description: 'The company copy was edited since it was last shared; nothing was written' } } } },
    '/api/kb/docs/{id}/share-to-company/suggest-level': { post: { summary: 'Suggest a level before sharing',
      parameters: [pathId], responses: { 200: ok(kbShareLevelSuggestion), ...errors,
        429: error('More than 10 level suggestions per person in a minute') } } },
    '/api/kb/docs/{id}/share-to-company/spaces': { get: { summary: 'Company spaces and levels you may share to',
      parameters: [pathId], responses: { 200: ok(kbShareSpaceList), ...errors } } },
    '/api/kb/docs/{id}/revisions': { get: { summary: 'Versions of a permitted document, newest first',
      parameters: [pathId], responses: { 200: ok(kbRevisionList), ...errors } } },
    '/api/kb/docs/{id}/revisions/{rev}': { get: { summary: 'One version of a permitted document, with its text',
      parameters: [pathId, { name: 'rev', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
      responses: { 200: ok(kbRevision), ...errors } } },
    '/api/kb/docs/{id}/body': { put: { summary: 'Save a document from the editor (409 when someone saved since base_rev)',
      parameters: [pathId], requestBody: body(kbDocSave), responses: { 200: ok(kbDocSaved), ...errors, ...documentLimited } } },
    '/api/kb/docs/{id}/restore': { post: { summary: 'Restore an older version as a new version (history stays)',
      parameters: [pathId], requestBody: body(kbDocRestore), responses: { 200: ok(kbDocSaved), ...errors, ...documentLimited } } },
    '/api/kb/docs/{id}/archive': { post: { summary: 'Archive (edit right) or leave the archive (manage right)',
      parameters: [pathId], requestBody: body(kbDocArchive), responses: { 200: ok(kbDocSaved), ...errors, ...documentLimited } } },
    '/api/kb/docs/{id}/trash': { post: { summary: 'Move to the trash (edit right); it then opens as 404',
      parameters: [pathId], requestBody: body(kbDocTrash), responses: { 200: ok(kbDocSaved), ...errors, ...documentLimited } } },
    '/api/kb/docs/{id}/untrash': { post: { summary: 'Take out of the trash (manage right)',
      parameters: [pathId], requestBody: body(kbDocTrash), responses: { 200: ok(kbDocSaved), ...errors, ...documentLimited } } },
    '/api/kb/docs/{id}/move': { post: { summary: 'Move to another space of the same source (edit right here, add right there); under a new file name, links follow as in a rename',
      parameters: [pathId], requestBody: body(kbDocMove), responses: { 200: ok(kbDocMoved), ...errors, ...documentLimited,
        409: { ...ok(z.union([kbMoveMoreReaders, chatApiError])), description: 'State conflict; or, with more_readers, the move may let more people read the document and confirm_more_readers was not sent. Nothing was written' } } } },
    '/api/kb/docs/{id}/rename': { post: { summary: 'Rename inside the space; links in documents the caller may edit follow',
      parameters: [pathId], requestBody: body(kbDocRename), responses: { 200: ok(kbDocRenamed), ...errors, ...documentLimited } } },
    '/api/kb/link-repairs': { get: { summary: 'Documents whose links or search index were not updated, as far as the caller may know',
      responses: { 200: ok(kbLinkRepairList), ...errors } } },
    '/api/kb/docs/{id}/links/retry': { post: { summary: 'Write the new names into the links of one document and work its links out again',
      parameters: [pathId], responses: { 200: ok(kbLinkRetried), ...errors, ...documentLimited,
        409: error('The source is held by a sync, an import or a rename; nothing was changed') } } },
    '/api/kb/docs/{id}/links/confirm': { post: { summary: 'Say that the text is right as it is; closes the repairs the caller was looking at',
      parameters: [pathId], requestBody: body(kbLinkConfirm), responses: { 200: ok(kbLinkConfirmed), ...errors,
        409: error('The document changed since, or its links are not worked out yet; nothing was closed') } } },
    '/api/kb/docs/{id}/index/retry': { post: { summary: 'Set the failed tries of the search index of one document back to none; nothing records such a failure yet',
      parameters: [pathId], responses: { 200: ok(kbIndexRetried), ...errors } } },
    '/api/kb/trash': { get: { summary: 'Trashed documents the caller may manage, newest first',
      parameters: [source], responses: { 200: ok(kbTrashList), ...errors } } },
    '/api/kb/search': { get: { summary: 'Search readable documents', parameters: [
      { ...scalarQuery('q', string), required: true }, source, scalarQuery('limit', { type: 'integer' }),
    ], responses: { 200: ok(kbSearchResult), ...errors } } },
    '/api/kb/unanswered': { get: { summary: 'Knowledge questions without a source, last 7 days, no asker (core only)',
      responses: { 200: ok(kbUnansweredReport), ...errors } } },
    '/api/kb/frozen-personal-spaces': { get: { summary: 'Departed members\' frozen personal spaces: document counts and purge days only (core only)',
      responses: { 200: ok(kbFrozenPersonalSpaces), ...errors } } },
    '/api/departed': { get: { summary: 'Workspaces the caller left within the export grace: name, the end of the grace, how many parts the export has and their plan (sign-in only)',
      responses: { 200: ok(departedTenants), ...failure, 429: chatError('Asked for too often, or a list is being made: one at a time per person and two in all, counted together with the start of a part; retry after the Retry-After seconds') } } },
    '/api/departed/{tenantId}/export': { get: { summary: 'The caller\'s own personal documents as a zip, in parts, within the export grace; anything else 404; 60 parts per hour',
      parameters: [{ name: 'tenantId', in: 'path', required: true, schema: string },
        scalarQuery('part', { type: 'integer', minimum: 1, default: 1 }),
        { ...scalarQuery('plan', { type: 'string', pattern: '^[0-9a-f]{16}$' }),
          description: 'The plan of the list, of the x-export-plan header or of the info file. Only part 1 may be asked for without it' }],
      responses: { 200: { description: 'One .md per document, folders kept, and an info file that says which part this is', content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } },
        ...failure, 409: chatError('EXPORT_CHANGED: the documents changed, or plan is missing for a part after the first; start again from part 1'),
        429: chatError('Too many parts or requests in an hour, another part is being made, or a list is being made (counted together with /api/departed); retry after the Retry-After seconds') } } },
    '/api/kb/exclude': {
      get: { summary: 'Files the AI never reads: defaults and admin additions (core only)', responses: { 200: ok(aiExcludeSettings), ...errors } },
      put: { summary: 'Replace the admin additions (core only, audited)', requestBody: body(aiExcludeUpdate),
        responses: { 200: ok(aiExcludeSettings), ...errors } },
    },
    '/api/bridge/kb/claim': { post: { ...bridge, summary: 'Claim the sync assigned to the Bridge owner',
      requestBody: body(z.strictObject({})), responses: { 200: ok(kbClaimResponse), ...errors, ...tooBusy } } },
    '/api/bridge/kb/runs/{id}/changes': { post: { ...bridge, summary: 'Stage changed Markdown files', parameters: [pathId],
      requestBody: body(kbChangesRequest), responses: { 200: ok(kbChangesResponse), ...errors, ...tooBusy } } },
    '/api/bridge/kb/runs/{id}/complete': { post: { ...bridge, summary: 'Publish or fail the sync', parameters: [pathId],
      requestBody: body(kbCompleteRequest), responses: { 204: { description: 'Completed' }, ...errors, ...tooBusy } } },
    '/api/drive': { get: { summary: 'Google Drive link status', responses: { 200: ok(driveStatus), ...errors } } },
    '/api/drive/link': {
      post: { summary: 'Start linking Google Drive (drive.readonly)', requestBody: body(driveLinkRequest),
        responses: { 200: ok(driveLinkStart), ...errors } },
      delete: { summary: 'Unlink Google Drive and delete the stored tokens; 200 when Google did not confirm the revocation',
        responses: { 200: ok(driveUnlinked), 204: { description: 'Unlinked' }, ...errors } },
    },
    '/api/bridge/tasks/{id}/drive/search': { post: { ...bridge, summary: 'Search the asker\'s Drive (Agent DM tasks only)',
      parameters: [pathId], requestBody: body(driveSearchRequest), responses: { 200: ok(driveSearchResult), ...errors, ...tooBusy } } },
    '/api/bridge/tasks/{id}/drive/files/{fileId}': { post: { ...bridge, summary: 'Read one file of the asker\'s Drive as text',
      parameters: [pathId, { name: 'fileId', in: 'path', required: true, schema: string }],
      requestBody: body(z.strictObject({})), responses: { 200: ok(driveReadResult), ...errors, ...tooBusy } } },
  };
}

function skillPaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const refusal = {
    description: 'Invalid input, or refused: error.code is ' + skillRefusal.options.join(' | ') + ' (reason in message)',
    content: json({ type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message', 'retryable'],
      properties: { code: { type: 'string', enum: ['BAD_REQUEST', ...skillRefusal.options] }, message: string, retryable: { type: 'boolean' } } } } }),
  };
  const errors = {
    400: refusal, 401: chatError('Sign-in required'), 404: chatError('Not your skill, or not your own 幕僚/personal agent'),
    429: chatError('Too many writes'), 500: chatError('Internal error'),
  };
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  return {
    '/api/skills': {
      get: { summary: 'My skills', responses: { 200: ok(skillList), ...errors } },
      post: { summary: 'Create a skill from SKILL.md (version 1)', requestBody: body(skillCreate),
        responses: { 201: ok(skillRecord, 'Created'), ...errors } },
    },
    '/api/skills/{id}': {
      get: { summary: 'My skill', parameters: [pathId], responses: { 200: ok(skillRecord), ...errors } },
      put: { summary: 'Save a new version from SKILL.md', parameters: [pathId], requestBody: body(skillCreate),
        responses: { 200: ok(skillRecord), ...errors } },
      delete: { summary: 'Delete the skill and uninstall it everywhere', parameters: [pathId],
        responses: { 204: { description: 'Deleted' }, ...errors } },
    },
    '/api/skills/{id}/versions': { get: { summary: 'Versions, newest first (length and hash)', parameters: [pathId],
      responses: { 200: ok(skillVersionList), ...errors } } },
    '/api/skills/{id}/restore': { post: { summary: 'Copy an old version as the new latest version', parameters: [pathId],
      requestBody: body(skillRestore), responses: { 200: ok(skillRecord), ...errors } } },
    '/api/skills/{id}/agents': { put: { summary: 'Set the agents carrying this skill (my own 幕僚 and personal agents only)',
      parameters: [pathId], requestBody: body(skillInstall), responses: { 200: ok(skillRecord), ...errors } } },
  };
}

function sidebarPaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const refusal = (description: string, codes: readonly string[]) => ({
    description,
    content: json({ type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message', 'retryable'],
      properties: { code: { type: 'string', enum: codes }, message: string, retryable: { type: 'boolean' } } } } }),
  });
  const errors = {
    400: refusal('Invalid input, or refused: error.code is ' + agentFolderRefusal.exclude(['stale_order']).options.join(' | '),
      ['BAD_REQUEST', ...agentFolderRefusal.exclude(['stale_order']).options]),
    401: chatError('Sign-in required'),
    404: chatError('Not your folder, or an agent you cannot see (the same answer as one that does not exist)'),
    429: chatError('Too many writes'), 500: chatError('Internal error'),
  };
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const agentId = { name: 'agentId', in: 'path', required: true, schema: string };
  return {
    '/api/me/sidebar': {
      get: { summary: 'My pinned sidebar categories (the default order until I save mine)', responses: { 200: ok(sidebarPrefs), ...errors } },
      put: { summary: 'Replace my pinned categories (last write wins; only_if_unsaved: only while nothing is saved)',
        requestBody: body(sidebarPrefsUpdate),
        responses: { 200: ok(sidebarPrefs), 409: chatError('only_if_unsaved, and a list was already saved: nothing changed'),
          ...errors } },
    },
    '/api/agent-folders': {
      get: { summary: 'My Agent folders in order (置頂 and 封存 always there; once per person, the first read also makes 個人 Agent and 公司 Agent with the agents I can use then)',
        responses: { 200: ok(agentFolderList), ...errors } },
      post: { summary: 'Add a folder (last, empty)', requestBody: body(agentFolderCreate),
        responses: { 201: ok(agentFolderRecord, 'Created'), ...errors } },
    },
    '/api/agent-folders/order': {
      put: { summary: 'Reorder my folders: every folder of mine exactly once', requestBody: body(agentFolderOrder),
        responses: { 200: ok(agentFolderList), 409: refusal('The order did not list exactly my folders: stale_order', ['stale_order']), ...errors } },
    },
    '/api/agent-folders/{id}': {
      patch: { summary: 'Rename my folder (not 置頂 or 封存)', parameters: [pathId], requestBody: body(agentFolderRename),
        responses: { 200: ok(agentFolderRecord), ...errors } },
      delete: { summary: 'Delete my folder; its agents go back to no folder (not 置頂 or 封存)', parameters: [pathId],
        responses: { 204: { description: 'Deleted' }, ...errors } },
    },
    '/api/agent-folders/agents/{agentId}': {
      put: { summary: 'Put an agent I can see in one of my folders (out of any other); the 幕僚 goes only in 置頂 or 封存 (staff_folder)',
        parameters: [agentId], requestBody: body(agentFiling), responses: { 200: ok(agentFolderList), ...errors } },
      delete: { summary: 'Take an agent out of its folder (nothing to do is still 204)', parameters: [agentId],
        responses: { 204: { description: 'Done' }, ...errors } },
    },
    '/api/agent-conversations': {
      get: { summary: 'Each Agent I can use now (my 幕僚 first): last stored message, preview of at most 80 characters, unread replies (99, then unread_more)',
        responses: { 200: ok(agentConversationList), ...errors } },
    },
    '/api/agent-conversations/{agentId}/read': {
      post: { summary: 'Move my read position in that Agent\'s DM forward (to message_id, or to its last message); it never moves back',
        parameters: [agentId], requestBody: body(agentConversationRead), responses: { 200: ok(agentConversationRecord), ...errors } },
    },
  };
}

function dispatchReviewPaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const common = {
    400: chatError('Invalid input'), 401: chatError('Sign-in required'),
    404: chatError('Not a party of this card (or work item), another company\'s, or nothing there yet: one answer'),
    500: chatError('Internal error'),
  };
  const keyRefused = { 400: chatError('Invalid input; KEY_IN_TEXT: the note holds what looks like a key or a password (nothing is stored)') };
  return {
    '/api/dispatch-cards/{id}/review': { post: {
      summary: '驗收 (accept) or 退回修改 (send back, note required); the current reviewer when a person', parameters: [pathId],
      requestBody: body(dispatchReview), responses: { 200: ok(dispatchCardRecord), ...common, ...keyRefused,
        403: chatError('Not the current reviewer (also the executor)'),
        409: chatError('CARD_CHANGED: moved since read; NOT_SUBMITTED: not waiting for review'),
        422: chatError('REASON_REQUIRED: sending back needs a note'), 429: chatError('Too many writes') } } },
    '/api/dispatch-cards/{id}/result': { get: {
      summary: 'The accepted result of a card (its parties only; 404 until accepted)', parameters: [pathId],
      responses: { 200: ok(dispatchResult), ...common } } },
    '/api/work-items/{id}/rollup': { get: {
      summary: 'A parent work item\'s 成果總整理: the note and each child card, { visible: false } when the reader cannot read it',
      parameters: [pathId], responses: { 200: ok(dispatchRollup), ...common } } },
    '/api/work-items/{id}/rollup/note': { put: {
      summary: 'Write or clear the rollup note (an inner or core person who can read the note and either owns the parent work or dispatched one of its child cards that they can read)',
      parameters: [pathId], requestBody: body(rollupNoteUpdate), responses: { 200: ok(dispatchRollup), ...common, ...keyRefused,
        403: chatError('A reader who may not write the note'), 409: chatError('CARD_CHANGED: the note moved since read'),
        429: chatError('Too many writes') } } },
  };
}

function tablePaths() {
  const chatError = (description: string) => ({ description, content: json({ $ref: '#/components/schemas/ChatError' }) });
  const refusal = (description: string, codes: readonly string[]) => ({
    description,
    content: json({ type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message', 'retryable'],
      properties: { code: { type: 'string', enum: codes }, message: string, retryable: { type: 'boolean' } } } } }),
  });
  const conflicts = tableRefusal.exclude(['invalid_cells', 'invalid_filter', 'stale_row', 'level_changed', 'needs_level',
    'level_down', 'personal_only', 'people_looked_up']).options;
  const errors = {
    400: refusal('Invalid input: error.code is BAD_REQUEST, invalid_cells or invalid_filter',
      ['BAD_REQUEST', 'invalid_cells', 'invalid_filter']),
    401: chatError('Sign-in required'),
    403: chatError('You can read this table but not make this change, or the level is above your tier'),
    404: chatError('A table you cannot read, archived, or missing (the same answer for all three)'),
    409: refusal('Refused: error.code is ' + conflicts.join(' | '), conflicts),
    413: chatError('The row is too large'), 429: chatError('Too many requests'), 500: chatError('Internal error'),
  };
  const ok = (schema: z.ZodType, description = 'OK') => ({ description, content: json(z.toJSONSchema(schema, { io: 'output' })) });
  const body = (schema: z.ZodType) => ({ required: true, content: json(z.toJSONSchema(schema, { io: 'input' })) });
  const columnId = { name: 'columnId', in: 'path', required: true, schema: string };
  const rowId = { name: 'rowId', in: 'path', required: true, schema: string };
  const gone = { 204: { description: 'Deleted' }, ...errors };
  return {
    '/api/tables': {
      get: { summary: 'Shared tables I can read (not archived)', responses: { 200: ok(tableList), ...errors } },
      post: { summary: 'Create a table with its columns (personal, channel or whole workspace)', requestBody: body(tableCreate),
        responses: { 201: ok(tableDetail, 'Created'), ...errors } },
    },
    '/api/tables/{id}': {
      get: { summary: 'A table and its columns', parameters: [pathId], responses: { 200: ok(tableDetail), ...errors } },
      patch: { summary: 'Rename or describe; the table\'s creator, a channel owner or the core tier also changes the level ' +
        '(lowering is for the core tier) or archives (no undo). An update with data_level needs expected_data_level, the level ' +
        'the client last saw; without it the answer is 400', parameters: [pathId],
        requestBody: body(tableUpdate), responses: { 200: ok(tableDetail), ...errors,
          409: refusal('Refused and nothing is saved: error.code is ' + [...conflicts, 'level_changed'].join(' | ')
            + '. level_changed: the table is not at expected_data_level', [...conflicts, 'level_changed']) } },
    },
    '/api/tables/{id}/columns': {
      post: { summary: 'Add a column', parameters: [pathId], requestBody: body(tableColumnCreate),
        responses: { 201: ok(tableColumn, 'Created'), ...errors } },
    },
    '/api/tables/{id}/columns/{columnId}': {
      patch: { summary: 'Change a column (the kind only while the column is empty)', parameters: [pathId, columnId],
        requestBody: body(tableColumnUpdate), responses: { 200: ok(tableColumn), ...errors } },
      delete: { summary: 'Remove a column and its cells (the table\'s creator, a channel owner or the core tier)',
        parameters: [pathId, columnId], responses: gone },
    },
    '/api/tables/{id}/rows/query': {
      post: { summary: 'Rows by filters, sort and page', parameters: [pathId], requestBody: body(tableRowsQuery),
        responses: { 200: ok(tableRowsPage), ...errors } },
    },
    '/api/tables/{id}/rows': {
      post: { summary: 'Add 1 to 50 rows', parameters: [pathId], requestBody: body(tableRowsCreate),
        responses: { 201: ok(tableRowList, 'Created'), ...errors } },
    },
    '/api/tables/{id}/rows/{rowId}': {
      patch: { summary: 'Change cells (they merge into the row; null clears one) at the version I read', parameters: [pathId, rowId],
        requestBody: body(tableRowUpdate),
        responses: { 200: ok(tableRow), ...errors,
          409: { description: 'stale_row: someone changed the row first; here is the current row. Or another refusal as above.',
            content: json(z.toJSONSchema(tableStaleRowError, { io: 'output' })) } } },
      delete: { summary: 'Delete a row', parameters: [pathId, rowId], responses: gone },
    },
    ...tableBridgePaths(errors, ok, body, rowId),
  };
}

/** The Agent tools, called by the Bridge running a task, as the task's asker (contracts tableQaBridgePaths). */
function tableBridgePaths(errors: object, ok: (schema: z.ZodType, description?: string) => object,
  body: (schema: z.ZodType) => object, rowId: object) {
  const bridge = { security: [{ bridgeToken: [] }] };
  const taskId = { name: 'taskId', in: 'path', required: true, schema: string };
  const tableId = { name: 'tableId', in: 'path', required: true, schema: string };
  // The task itself is checked on every call; these add what each tool can answer beyond the people's routes.
  const ended = { 403: { description: 'FORBIDDEN: the asker may no longer use what this task has read, so the task has ended; or '
    + 'the task only makes a plan, which uses no tools' },
    409: { description: 'CONFLICT: the task has ended' } };
  const read = { ...ended, 409: { description: 'CONFLICT: the task has ended, or the table\'s level kept changing during the call. '
    + 'No row and no column comes back' } };
  const lost = 'the asker may no longer use what this task has read, or the task only makes a plan';
  const personalOnly = 'personal_only (the task may have used files on the asker\'s computer, or has read a table, document or '
    + 'file that not the whole company may read, so it writes only to the asker\'s own personal tables)';
  const noTable = 'people_looked_up (the task has looked colleagues or channels up for a change draft, so it writes to no table)';
  const created = {
    403: { description: 'FORBIDDEN (a level above the asker\'s tier, or ' + lost + '), needs_level (writes need action level A2), '
      + personalOnly + ' or ' + noTable + '; error.code says which' },
    404: { description: 'A channel the asker is not in, or a level above what this task\'s answer may show (the same answer for both)' },
    409: { description: 'CONFLICT (the task has ended) or another refusal as above; nothing was created; error.code says which' } };
  const moved = 'CONFLICT (the task has ended, or the table\'s level changed during the call) or another refusal as above; '
    + 'nothing was written; error.code says which';
  const written = {
    403: { description: 'FORBIDDEN (the asker can read this table but not write to it, or ' + lost + '), needs_level (writes need '
      + 'action level A2), level_down (the task has read data above this table\'s level), ' + personalOnly + ' or ' + noTable
      + '; error.code says which' },
    409: { description: moved } };
  const changed = { ...written, 409: { description: moved + '. stale_row comes with the current row, and raises the task to the '
    + 'table\'s level' } };
  return {
    '/api/bridge/tasks/{taskId}/tables/list': { post: { ...bridge, parameters: [taskId], requestBody: body(z.strictObject({})),
      summary: 'Tables the asker (and every member of the answer\'s channel) can read, at or below the task level; only '
        + 'company-wide tables when the answer goes to a public channel',
      responses: { 200: ok(tableList), ...errors, ...ended } } },
    '/api/bridge/tasks/{taskId}/tables/create': { post: { ...bridge, parameters: [taskId], requestBody: body(tableCreate),
      summary: 'Create a table as the asker (A2), at least at the task level', responses: { 201: ok(tableDetail, 'Created'), ...errors, ...created } } },
    '/api/bridge/tasks/{taskId}/tables/{tableId}/query': { post: { ...bridge, parameters: [taskId, tableId],
      requestBody: body(tableQaQuery), summary: 'The columns and up to 50 rows; raises the task to the table level first',
      responses: { 200: ok(tableQaPage), ...errors, ...read } } },
    '/api/bridge/tasks/{taskId}/tables/{tableId}/rows': { post: { ...bridge, parameters: [taskId, tableId],
      requestBody: body(tableQaInsert), summary: 'Add 1 to 20 rows (A2, never into a table below the task level)',
      responses: { 201: ok(tableRowList, 'Created'), ...errors, ...written } } },
    '/api/bridge/tasks/{taskId}/tables/{tableId}/rows/{rowId}': { post: { ...bridge, parameters: [taskId, tableId, rowId],
      requestBody: body(tableRowUpdate), summary: 'Change cells at the version read (A2); raises the task to the table level '
        + 'before the row comes back, also with stale_row',
      responses: { 200: ok(tableRow), ...errors, ...changed } } },
  };
}
