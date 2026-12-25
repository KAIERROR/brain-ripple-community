import type { AppWritable } from '../app-writable-check.ts';

// Two permissive UPDATE policies, ORed by Postgres:
//   kb_edit_app (094): USING and WITH CHECK tenant_id = br_tenant() AND br_kb_can_edit(tenant_id, id);
//   kb_organize_app (098): USING br_kb_can_manage(tenant_id, id), WITH CHECK br_kb_can_add(tenant_id, space_id,
//     data_level) and trashed_by = br_user() when trashed.
// Because either policy alone passes a row, trigger kb_docs_organize_guard (BEFORE UPDATE, skipped only for the
// knowledge sync writer) holds each change to its own rule, comparing the old and new row: text, path, space and
// level changes, archiving and trashing need br_kb_can_edit on the old row; a space, path or level change also needs
// the path's first folder to be the space's folder, data_level = max(declared, space floor) and br_kb_can_add;
// tenant, source, share and declared level never change; the trash time is the database's.
const edit = 'policies kb_edit_app (br_kb_can_edit) and kb_organize_app (br_kb_can_manage, WITH CHECK br_kb_can_add), ' +
  'trigger kb_docs_organize_guard: changing it needs br_kb_can_edit on the old row';
const organize = 'policy kb_organize_app (USING br_kb_can_manage, WITH CHECK br_kb_can_add(space_id, data_level)) and ' +
  'trigger kb_docs_organize_guard (edit right on the old row; folder, level and add right checked on the new row)';
const exported = 'names the column of the same name of kb_revisions: the export gives the version of the moment the caller ' +
  'left, as data, and never reads this column of kb_docs; which documents it returns depends on the space\'s owner, ' +
  'member_departures, the held mark and departed_rev only';
const ofThatDay = 'reads it from kb_revisions, the version of the moment the caller left, never from kb_docs, ';
const departedRev = 'departed_rev, which only leaving and coming back set (trigger kb_docs_departed_rev_update)';
const heldMark = 'only the database sets kb_docs.held (trigger kb_docs_hold_update computes it again, also when the ' +
  'app names the column), so a change of this column can hide a document and never show one; ';
const counted = heldMark + 'the caller learns numbers, ';
const frozen = 'a document moves into a personal space only by its owner (br_kb_can_add in the trigger), who is gone ' +
  'when the space is frozen, and leaves one only through br_kb_can_edit, which says no for a frozen space';

const moved = 'finds the one version the move itself wrote (this rev, origin move, the document\'s own title and text) ' +
  'to give it the new space; a version of other text is never matched, and the space passed br_kb_can_add in the trigger';

const shareSource = 'copies it from the caller\'s own personal document (only its owner may edit that one, ' +
  'br_kb_can_edit) into the company copy, and compares title and body with the copy to see if a new version is needed; ' +
  'a colleague\'s edit of the copy only makes the next share write a version (theirs stays in kb_revisions). Who ' +
  'may share, the space and the level do not depend on it';

const intoWaiting = 'a new space_id never names a waiting folder (br_kb_can_add)';
const previewed = 'finds the documents of one folder that waits for its setup, for numbers and hashes only and for the ' +
  'core tier only; ' + intoWaiting;
const sameAsNow = 'compared with the new version only when the workspace is full and the version goes to the trash: it ' +
  'passes if it is the document as it is now (184). That spares this version the workspace total, never the ' +
  'person\'s 24 hours; who may add a version is up to policy kb_edit_app on kb_revisions';

const repairRow = 'finds the document of a failure or a repair by its version, for the background work only (br_kb_writer ' +
  'and the lock of the runner); a new version makes the count start over, and nobody gains a right by that';
const repairListed = 'leaves the document out of the core\'s number and of the yes or no about links that were not ' +
  'updated; whoever may change it could as well repair the document, and no right depends on it';
const repairTime = 'only the updated_at of kb_link_attempts or kb_link_repairs, which no role may write; never that of a document';

export default [
  {
    table: 'kb_docs', columns: ['body'],
    readBy: {
      br_departed_export: exported,
      br_departed_export_index: ofThatDay + 'for the size of the document in the plan of the parts; which documents it ' +
        'lists never depends on this column',
      br_kb_share_to_company: shareSource,
      br_kb_move_revision_space: moved,
      br_kb_docs_organize_guard: 'compares NEW.body with OLD.body only to tell a text edit (needs the edit right) ' +
        'from leaving the archive or trash; never copies it',
      br_document_limit: sameAsNow,
      br_kb_link_passed_over: 'looks for the old name of a document that this person renamed in this transaction, in the ' +
        'texts whose links failed three times; it lists the id of such a document and answers nothing about it',
      br_kb_link_settle: 'only looks whether the text still has a link, to keep the repair of a target whose old name is ' +
        'not known; the caller may edit the document, and it answers nothing about the text',
    },
    why: edit,
  },
  {
    table: 'kb_docs', columns: ['headings'],
    readBy: {
      br_kb_share_to_company: shareSource,
      br_kb_docs_organize_guard: 'compares NEW.headings with OLD.headings only to tell a text edit from leaving the ' +
        'archive or trash; never copies it',
    },
    why: edit,
  },
  {
    table: 'kb_docs', columns: ['title'],
    readBy: {
      br_departed_export: exported,
      br_departed_export_index: ofThatDay + 'for the size of the document in the plan of the parts; which documents it ' +
        'lists never depends on this column',
      br_kb_share_to_company: shareSource,
      br_kb_move_revision_space: moved,
      br_kb_docs_organize_guard: 'compares NEW.title with OLD.title only to tell a text edit from leaving the archive ' +
        'or trash; never copies it',
      br_document_limit: sameAsNow,
    },
    why: edit,
  },
  {
    table: 'kb_docs', columns: ['archived'],
    readBy: {
      br_kb_setup_preview_people: 'the archived it names is channels.archived; an archived document of a waiting folder is ' +
        'counted like any other',
      br_kb_share_to_company: 'refuses to update a copy a colleague archived; archiving needs the edit right, ' +
        'and leaving the archive br_kb_can_manage, so the flag only ever stops a share',
      br_kb_can_edit: 'an archived document cannot be edited; archiving needs this right on the old row (trigger) and ' +
        'unarchiving needs br_kb_can_manage, which does not read archived',
      br_kb_docs_organize_guard: 'compares NEW with OLD to tell which change this is (it needs the edit right on the old row); archiving needs br_kb_can_edit, leaving the archive only the policy\'s ' +
        'br_kb_can_manage',
      br_kb_docs_move_channel_guard: 'only its error text has the word, about the channel; it reads no archived of a ' +
        'document, and channels.archived is read by br_kb_channel_takes, listed there',
      br_kb_link_counts: repairListed, br_kb_links_outdated: repairListed,
      br_kb_link_details: 'shows it to who may manage the document, next to br_kb_can_edit, which says no to trying again ' +
        'while the document is archived',
    },
    why: organize,
  },
  {
    table: 'kb_docs', columns: ['data_level'],
    readBy: {
      br_kb_docs_hold: 'trigger: marks the document held when the new level is above the space\'s ceiling; ' + heldMark +
        'the organize guard only accepts max(declared, space floor)',
      br_kb_recheck_space: 'marks the documents of one space again after its ceiling changed, the same comparison as the ' +
        'trigger; called by the tier trigger, the return of a member and the settings page only',
      br_kb_held_counts: counted + 'and for a personal space the levels, if they are core',
      br_kb_own_held: counted + 'by level, about their own personal space',
      br_kb_newly_held: 'returns the level of the documents this transaction has just held, for their audit rows; the ' +
        'level is the one the organize guard accepted',
      br_kb_allow_owner: 'the level a document has now, or the highest of its versions, is what its owner may read from here ' +
        'on; the workspace admin only, for a setting they applied in the same transaction. Raising it later ends that',
      br_kb_setup_preview_people: 'the data_level it names is channels.data_level; it reads no level of a document',
      br_kb_share_to_company: 'the existing copy\'s level is a floor for the next share (never lowered) and must ' +
        'stay within the caller\'s tier, the channel and the ceiling; the trigger pins it to max(declared, space floor)',
      br_authz_kb_doc: 'pushes the level to OpenFGA; the trigger pins a changed level to max(declared, space floor) and ' +
        'the move marks the document pending first, so OpenFGA answers about it are ignored until the push lands',
      br_kb_can_place: 'compares the old data level with the proposed one; a change requires br_kb_can_add',
      br_kb_can_read: 'compares it with the reader\'s tier; the trigger only accepts max(declared_level, space ' +
        'classification), the sync\'s own value, and br_kb_can_add requires the mover to read that level',
      br_kb_move_readers: 'the level before a move, to compare who reads the document now with who would; the level is held ' +
        'by the same trigger, and the answer only makes the move wait for a confirmation',
      br_kb_users_can_read: 'the rule of br_kb_can_read for other people of the company (each one\'s tier against the ' +
        'level); the level is held by the same trigger',
      br_kb_share_on_mention: 'skips people below the level of the caller\'s own personal document; the trigger only ' +
        'accepts max(declared_level, space classification), so lowering it here is not possible',
      br_kb_share_on_request: 'shares the caller\'s own personal document only when the person\'s tier reads its level, ' +
        'as br_kb_share_on_mention; the trigger only accepts max(declared_level, space classification)',
      br_kb_docs_organize_guard: 'checks a changed level equals max(declared, space floor) and passes it to ' +
        'br_kb_can_add (ceiling and the mover\'s clearance)',
      br_kb_docs_move_channel_guard: 'when the space changes, passes the new level to br_kb_channel_takes, which compares ' +
        'it with the level of the target folder\'s channel; it only refuses, and the organize guard accepts only ' +
        'max(declared, space floor) as the new level',
    },
    why: organize,
  },
  {
    table: 'kb_docs', columns: ['path'],
    readBy: {
      br_kb_held_paths: 'lists the paths of held documents to a core member, only in folders br_kb_can_see_space opens ' +
        'to them; it returns the value as data and decides nothing by it',
      br_kb_setup_preview_docs: 'counts the names in a waiting folder that hold a sensitive word, for the core tier: a ' +
        'number, never a name. Nobody has the edit right in a waiting folder, so only the sync changes a path there',
      br_departed_export: exported,
      br_departed_export_index: ofThatDay + 'and lists it as data; which documents it lists never depends on this column',
      br_kb_share_to_company: 'the file name of the caller\'s own original names the copy in the target ' +
        'space\'s folder; a taken name gets a number; no permission depends on it',
      br_kb_set_share_links: 'the copy\'s file name, to resolve links that name it; a link shows its target ' +
        'only to someone who may read that document',
      br_kb_docs_organize_guard: 'checks the new path\'s first folder is the new space\'s folder; the unique ' +
        '(tenant_id, source_id, path) gives 409 on a clash',
      br_document_limit: sameAsNow,
      br_kb_link_passed_over: 'compares the file name before and after the rename that this person has just written, and ' +
        'looks whether another document has the old one; who may rename is up to the trigger and kb_edit_app on kb_revisions',
      br_kb_link_settle: 'a repair is closed when the target has back the file name that the text still links to; the caller ' +
        'may edit the document of the repair, and closing changes no text and no right',
      br_kb_link_details: 'says that another document has the old file name of a target only to somebody who may read one ' +
        'that has it (br_kb_can_read); a new name only changes the reason they are told, never what they may read',
      br_kb_link_retry: 'a file name that another document has now makes the repair one for a person instead of the ' +
        'program; it only ever stops a rewrite, and it says so without a reason',
    },
    why: organize,
  },
  {
    table: 'kb_docs', columns: ['space_id'],
    readBy: {
      br_departed_export_held: 'counts the held documents of the departed caller\'s own personal space; ' + frozen,
      br_kb_docs_hold: 'trigger: finds the new space and its ceiling; ' + heldMark + 'a new space_id passed br_kb_can_add',
      br_kb_recheck_space: 'finds the documents of the space whose ceiling changed and only sets the held mark, by the ' +
        'comparison the trigger makes',
      br_kb_allow_owner: 'finds the documents that are in the folder while the workspace admin hands it over, each allowed ' +
        'for that space only; a document that leaves it is allowed no more, and a new space_id never names a waiting folder',
      br_kb_held_counts: counted + 'for each folder, if they are core; a new space_id passed br_kb_can_add',
      br_kb_held_paths: 'finds the folder of each held document, which br_kb_can_see_space must open to the core caller; ' +
        'a new space_id passed br_kb_can_add',
      br_kb_own_held: counted + 'about their own personal space; a document moves there only by its owner (br_kb_can_add)',
      br_kb_newly_held: 'returns the space of the documents this transaction has just held, for their audit rows',
      br_departed_export: 'finds the documents of the departed caller\'s own personal space; ' + frozen,
      br_departed_export_index: 'lists the same documents as br_departed_export; ' + frozen,
      br_kb_freeze_departed_personal_spaces: 'trigger: finds the documents of the folders that freeze now, to note the ' +
        'version each one has; a document moves into a personal space only by its owner (br_kb_can_add)',
      br_kb_unfreeze_returned_personal_spaces: 'trigger: finds the documents of the returned person\'s own folders, to ' +
        'forget the noted version; ' + frozen,
      br_kb_due_personal_spaces: 'counts the documents of a frozen space that is due; ' + frozen,
      br_kb_frozen_personal_spaces: 'counts the documents of each frozen space for the core tier; ' + frozen,
      br_kb_personal_purge_tenants: 'lists workspaces with a due frozen space that still holds documents; ' + frozen,
      br_kb_setup_preview_docs: previewed, br_kb_setup_preview_acls: previewed, br_kb_setup_preview_people: previewed,
      br_kb_lock_preview_places: 'finds the channels that the documents of the previewed folders are shared with, to lock ' +
        'their rows; it answers nothing; ' + intoWaiting,
      br_kb_setup_folders: 'counts the documents of each folder that waits for its setup, for the core tier; ' +
        'a new space_id never names a waiting folder (br_kb_can_add)',
      br_kb_purge_personal_space: 'deletes the documents of one due frozen space; ' + frozen,
      br_kb_share_to_company: 'the original must be in the caller\'s own personal space (a document moves there ' +
        'only by its owner, br_kb_can_add), and the copy to update is the one now in the target space',
      br_authz_kb_doc: 'pushes the space to OpenFGA; the move marks the document pending first, so OpenFGA answers ' +
        'about it are ignored until the push lands',
      br_kb_can_manage: 'finds the document\'s space: in a personal one only its owner manages; in any other, a caller ' +
        'at least at the outer tier when the space is open to the whole company, belongs to a channel or a unit they ' +
        'are a member of, or a share with the edit role reaches them; a new space_id passed the trigger\'s ' +
        'br_kb_can_add for that space',
      br_kb_can_place: 'compares the old space with the target space; a move requires br_kb_can_add',
      br_kb_can_purge: '2.6: finds the document\'s space to tell a personal one (its owner purges) from the ' +
        'rest (core only), on top of br_kb_can_manage; a new space_id passed the trigger\'s br_kb_can_add',
      br_kb_can_read: 'finds the document\'s space (members, channel, personal owner); a new space_id needs ' +
        'br_kb_can_add (add right there, the mover reads the level, level under the ceiling) in the trigger',
      br_kb_move_readers: 'finds the folder the document is in now, to compare its people with the target\'s; it changes ' +
        'nothing, and the move itself still passes the trigger\'s br_kb_can_add',
      br_kb_users_can_read: 'the rule of br_kb_can_read for other people of the company; a new space_id passed the ' +
        'trigger\'s br_kb_can_add',
      br_kb_share_on_mention: 'shares only from the caller\'s own personal space; a document moves into a personal ' +
        'space only by its owner (br_kb_can_add)',
      br_kb_share_on_request: 'shares only from the caller\'s own personal space and only what br_kb_user_can_read lets ' +
        'the caller read now; a document moves into a personal space only by its owner (br_kb_can_add)',
      br_access_target_owned: 'answers only whether the caller owns the personal document (its space is theirs); it ' +
        'returns no content, and a document moves into a personal space only by its owner (br_kb_can_add)',
      br_access_request_owners: 'finds the owner of the personal space to notify about the caller\'s own request; it ' +
        'returns only that person\'s id, never the document, and a space_id change needs br_kb_can_add',
      br_kb_share_revoke: 'takes shares back only in the caller\'s own personal space; a document moves into a ' +
        'personal space only by its owner (br_kb_can_add), and it only removes access',
      br_kb_can_read_revision: 'compares the version\'s space with the document\'s, on top of br_kb_can_read; a ' +
        'version written elsewhere needs br_kb_can_see_space of that space; a new space_id passed the trigger\'s br_kb_can_add',
      br_kb_move_revision_space: 'gives the version the move itself wrote the new space, which passed the trigger\'s ' +
        'br_kb_can_add; earlier versions keep theirs',
      br_kb_revision_level: 'stamps the document\'s space on a new version, whose insert needs br_kb_can_edit',
      br_kb_docs_organize_guard: 'reads the new space to check the folder, the level and br_kb_can_add',
      br_kb_docs_move_channel_guard: 'compares the new space with the old one to tell a move, and passes the new one to ' +
        'br_kb_channel_takes; it only refuses, on top of br_kb_can_add in the organize guard',
      br_remove_member_rows: 'finds the removed member\'s personal-space documents to drop their shares; a document ' +
        'moves into a personal space only by its owner (br_kb_can_add)',
      br_kb_link_place: 'finds the kind of the document\'s space: a document of the whole company is repaired by the core ' +
        'only, on top of br_kb_can_manage; a new space_id passed the trigger\'s br_kb_can_add',
      br_kb_link_counts: 'finds the kind of the space, to count no personal document; a document moves into a personal ' +
        'space only by its owner (br_kb_can_add)',
      br_kb_links_outdated: 'finds the kind of the space, so a personal document makes it yes for its owner only; a ' +
        'document moves into a personal space only by its owner (br_kb_can_add)',
    },
    why: organize,
  },
  {
    table: 'kb_docs', columns: ['trashed_at'],
    readBy: {
      br_kb_held_counts: counted + 'without the documents in the trash, if they are core',
      br_kb_held_paths: 'leaves the documents in the trash out of the list of held paths; it only ever shortens the list',
      br_kb_own_held: counted + 'without the documents in the trash, about their own personal space',
      br_kb_share_to_company: 'refuses a trashed original and refuses to update a trashed copy; trashing needs ' +
        'the edit right, leaving the trash br_kb_can_manage, so it only ever stops a share',
      br_kb_can_edit: 'a trashed document cannot be edited; trashing needs this right on the old row (trigger), ' +
        'leaving the trash needs br_kb_can_manage, which does not read trashed_at',
      br_kb_docs_organize_guard: 'sets the time to clock_timestamp() when trashing, keeps the old time otherwise, and ' +
        'clears trashed_by when it is NULL',
      br_kb_purge: '2.6: deletes only a trashed document; putting one in the trash needs the edit right ' +
        '(trigger) and the purge right is checked as well, so a person can only purge what they may already trash',
      br_kb_users_can_read: 'a trashed document is readable to no one, so it is never shared by @; leaving the trash ' +
        'needs br_kb_can_manage (trigger)',
      br_document_limit: 'read only when the workspace is full and a new version goes to the trash: it must be NULL, so a ' +
        'document already in the trash gets no further version past the workspace total (184); the person\'s 24 hours ' +
        'still count it, and who may add a version is up to policy kb_edit_app on kb_revisions',
      br_kb_link_counts: repairListed, br_kb_links_outdated: repairListed,
      br_kb_link_begin: 'does not start with a trashed document that waits to be tried alone, so the others go on; for the ' +
        'background work only',
      br_kb_link_details: 'shows neither the repairs of a trashed document nor the id of a trashed target, and does not say ' +
        'that a trashed one has the old name; leaving the trash needs br_kb_can_manage (trigger)',
      br_kb_link_retry: 'a trashed target is not offered for a rewrite; whether the document itself may be tried again is ' +
        'up to br_kb_can_edit, which says no in the trash',
      br_kb_link_confirm: 'closes a repair whose target is in the trash like one whose target the person may not read; the ' +
        'document itself has to pass br_kb_can_edit, and closing changes no text and no right',
    },
    why: organize,
  },
  {
    table: 'kb_docs', columns: ['trashed_by'],
    readBy: {
      br_kb_docs_organize_guard: 'sets it to br_user() when trashing, keeps it while trashed, clears it on leaving; ' +
        'the value sent is never kept',
    },
    why: organize,
  },
  {
    table: 'kb_docs', columns: ['rev'],
    readBy: {
      br_kb_freeze_departed_personal_spaces: 'trigger: copies it to departed_rev when the owner leaves, so the export gives ' +
        'that version; only the owner may edit a document of their own folder (br_kb_can_edit), and nobody once it is frozen',
      br_departed_export: 'the number of the version in kb_revisions, compared with ' + departedRev + '; never reads kb_docs.rev',
      br_departed_export_index: 'the number of the version in kb_revisions, compared with ' + departedRev +
        '; never reads kb_docs.rev',
      br_kb_move_revision_space: moved,
      br_kb_share_to_company: 'the next number of the copy\'s version (kb_revisions is unique per document and ' +
        'number, so a changed number never overwrites a version) and origin_revision_id, which only drives the ' +
        '「公司那份是舊的」 reminder to the owner of the original. a copy whose number is not its last ' +
        'shared version was edited, and the person is asked before it is replaced (409); every version stays in ' +
        'kb_revisions either way. No permission depends on it',
      br_kb_set_share_links: 'sets links_rev = rev on the copy the caller shared in this transaction, so a read ' +
        'does not build its links again; no permission depends on it',
      br_kb_link_begin: repairRow, br_kb_link_failed: repairRow, br_kb_link_recover: repairRow,
      br_kb_link_counts: 'counts a failure of the present version only; a new version is tried again by the background ' +
        'work, and no permission depends on it',
      br_kb_links_outdated: 'answers yes for a failure of the present version only; a new version is tried again by the ' +
        'background work, and no permission depends on it',
      br_kb_link_details: 'shows a failure of the present version only, and the number of the version, to who may manage ' +
        'the document',
      br_kb_link_confirm: 'refuses a confirmation of another version than the present one, under the lock of the document, ' +
        'or while links_rev is behind it; so a new version only ever keeps repairs open',
      br_kb_link_passed_over: 'finds the version that this transaction wrote, signed by this person, and the one before it; ' +
        'any other version is refused',
      br_kb_link_settle: 'closes a repair only while links_rev has caught up with it; the caller may edit the document',
      br_kb_link_retry: 'only finds the versions of the target that the repair names in kb_revisions; the number of the ' +
        'document is not read',
    },
    why: edit + '; kb.ts compares rev with the base the editor started from under the row lock (409 if it moved)',
  },
  {
    table: 'kb_docs', columns: ['updated_at'],
    readBy: {
      br_kb_docs_held_changed: 'trigger: only writes authz_sync.updated_at = now(); never reads kb_docs.updated_at',
      br_departed_export: exported,
      br_kb_share_to_company: 'only writes updated_at = now() on the copy; never reads it',
      br_kb_link_begin: repairTime, br_kb_link_end: repairTime, br_kb_link_failed: repairTime,
      br_kb_link_recover: repairTime, br_kb_link_retry: repairTime,
      br_kb_link_target_gone: repairTime, br_kb_index_retry: repairTime,
    },
    why: edit,
  },
] satisfies AppWritable[];
