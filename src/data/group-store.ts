import type { GroupDocs, GroupKind, Group, JoinLink, Party, PartyId } from '@/lib/groups';

import type { Unsubscribe } from './store';

/** One write to a group's collections: a document put whole (created, changed or put back), or deleted. */
export type GroupWrite = { [K in GroupKind]: { kind: K; put: GroupDocs[K] } | { kind: K; delete: string } }[GroupKind];

/** What a new group starts from; the store adds who made it, when, and makes them its only member. */
export type NewGroup = Pick<Group, 'name' | 'parties' | 'defaultSplit'>;

/** What joinGroup answers. */
export interface Joined {
  groupId: string;
  groupName: string;
  partyName: string;
}

/**
 * Shared groups (lib/groups.ts): every group the user is in, its costs, settlements and bills, and its join links.
 * Writes resolve once applied locally and sync in the background, as the finance stores' do; a write the server turns
 * down is said so by the store's onRejected. The join-link calls go to the Cloud Functions and need a connection.
 */
export interface GroupStore {
  /** The groups the user is a member of. [] when watching fails (onError then runs). */
  watchGroups(cb: (groups: Group[]) => void, onError?: (message: string) => void): Unsubscribe;
  /** One of a group's collections, in no order. */
  watchGroupDocs<K extends GroupKind>(groupId: string, kind: K, cb: (rows: GroupDocs[K][]) => void, onError?: (message: string) => void): Unsubscribe;

  /** A new group, with the user as its only member (their party is `me` in `parties`). Resolves with its ID. */
  createGroup(group: NewGroup): Promise<string>;
  updateGroup(groupId: string, patch: Partial<Pick<Group, 'name' | 'defaultSplit' | 'archived'>>): Promise<void>;
  /** Adds a party (a person not in the app yet, or a business). */
  addParty(groupId: string, partyId: PartyId, party: Party): Promise<void>;
  /** Renames a party, or takes it out of new costs (inactive); who it is (uid) never changes here. */
  updateParty(groupId: string, partyId: PartyId, patch: Partial<Pick<Party, 'name' | 'inactive' | 'until'>>): Promise<void>;
  /**
   * Takes `uid` out of the group: the user themselves leaving, or its maker removing someone. Their party stays, with
   * its history, as a name again (uid null), so a new link can bring them back. Someone taken out takes every open
   * link with them (withdrawn), so none they hold lets them back in. Their bank links (bankLinks[uid]) go too: whoever
   * leaves puts their rows back first.
   */
  removeMember(group: Group, uid: string): Promise<void>;
  /** Its maker deletes it, with everything in it. Can't be undone. */
  deleteGroup(groupId: string): Promise<void>;

  /**
   * Puts documents whole (by ID) and deletes others, together. Throws, before writing anything, if one isn't valid.
   * Of a cost's or payment's bank links only the user's own is written: the others' stay as stored, so a copy read
   * before another member linked theirs (a sheet left open, an Undo) doesn't take their link away.
   */
  writeGroupDocs(groupId: string, writes: GroupWrite[]): Promise<void>;

  /** A link that lets whoever opens it join as `partyId` (the createGroupLink function). Needs a connection. */
  createJoinLink(groupId: string, partyId: PartyId): Promise<{ token: string; url: string }>;
  /** The group's links, any status: for a member to see and withdraw. */
  watchJoinLinks(groupId: string, cb: (links: JoinLink[]) => void): Unsubscribe;
  revokeJoinLink(groupId: string, token: string): Promise<void>;
  /** One link, for the join screen: null where there's none. */
  getJoinLink(groupId: string, token: string): Promise<JoinLink | null>;
  /** The user takes the party the link is for (the joinGroup function). Needs a connection. */
  joinGroup(groupId: string, token: string): Promise<Joined>;

  /**
   * Stores a cost's receipt (a photo or PDF) at groups/{g}/receipts/{expenseId}, over any there. Resolves once it's
   * uploaded; the caller then saves the cost with its `receipt`. Needs a connection, and the uploader on the receipt
   * reader list (storage.rules), as for their own receipts.
   */
  uploadReceipt(groupId: string, expenseId: string, file: { blob: Blob; contentType: string }): Promise<void>;
  /** A link to view a cost's receipt; null where there's none. */
  receiptUrl(groupId: string, expenseId: string): Promise<string | null>;
  /** Whether the user may upload receipts (the reader list); false in the demo. */
  canUploadReceipts(): Promise<boolean>;
}

/** Where a join link opens: the app's join screen, with the group and the token. */
export function joinGroupUrl(origin: string, groupId: string, token: string): string {
  return `${origin}/join-group?g=${encodeURIComponent(groupId)}&t=${encodeURIComponent(token)}`;
}
