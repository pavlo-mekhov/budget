import type { FirebaseApp } from 'firebase/app';
import {
  arrayRemove,
  collection,
  deleteDoc,
  deleteField,
  doc,
  FieldPath,
  getDoc,
  getDocsFromServer,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';

import { GROUP_VALIDATORS, isValidGroup, myParty, readableGroup, type Group, type GroupDocs, type GroupKind, type JoinLink } from '@/lib/groups';
import { rejectedWriteMessage } from '@/lib/write-errors';

import { loadFunctions, loadStorage } from './firebase-lazy';
import type { WriteNotices } from './firestore-store';
import type { GroupStore, Joined } from './group-store';

const FUNCTIONS_REGION = 'northamerica-northeast2';
const CALL_TIMEOUT_MS = 60_000;
const BATCH_LIMIT = 450;
const SUBCOLLECTIONS = ['expenses', 'settlements', 'bills', 'joinLinks'] as const;

/** Firestore refuses `undefined`. */
const clean = <T extends object>(obj: T): T => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;

/** A callable's error as a sentence: the functions word theirs for the user. */
function callableMessage(e: unknown, fallback: string): string {
  const code = (e as { code?: string })?.code ?? '';
  if (code === 'functions/unavailable' || code === 'functions/deadline-exceeded' || code === 'functions/internal') return fallback;
  return e instanceof Error && e.message ? e.message : fallback;
}

/** Shared groups against Firestore (groups/{id}) and the join-link functions. */
export function createFirestoreGroups(db: Firestore, uid: string, notices: WriteNotices = {}, app?: FirebaseApp): GroupStore {
  const inBackground = (write: Promise<unknown>, action: string) =>
    write.catch((e) => {
      console.error('Write failed', e);
      const message = rejectedWriteMessage(e, action);
      if (message) notices.onRejected?.(message);
    });

  const call = async <T>(name: string, data: object, fallback: string): Promise<T> => {
    if (!app) throw new Error('This needs a signed-in account.');
    try {
      const { getFunctions, httpsCallable } = await loadFunctions();
      const { data: result } = await httpsCallable(getFunctions(app, FUNCTIONS_REGION), name, { timeout: CALL_TIMEOUT_MS })(data);
      return result as T;
    } catch (e) {
      throw new Error(callableMessage(e, fallback));
    }
  };

  return {
    watchGroups(cb, onError) {
      // The rules let a user list only the groups they're in, so the query must say so.
      return onSnapshot(
        query(collection(db, 'groups'), where('memberUids', 'array-contains', uid)),
        (s) => cb(s.docs.map((d) => ({ ...readableGroup(d.data() as Omit<Group, 'id'>), id: d.id }))),
        (e) => {
          console.error('Watching groups failed', e);
          onError?.('Couldn’t load your shared groups. Check your connection and reload.');
          cb([]);
        }
      );
    },

    watchGroupDocs<K extends GroupKind>(groupId: string, kind: K, cb: (rows: GroupDocs[K][]) => void, onError?: (message: string) => void) {
      const valid = GROUP_VALIDATORS[kind] as (d: GroupDocs[K]) => boolean;
      return onSnapshot(
        collection(db, 'groups', groupId, kind),
        (s) => cb(s.docs.map((d) => ({ ...(d.data() as Omit<GroupDocs[K], 'id'>), id: d.id }) as GroupDocs[K]).filter(valid)),
        (e) => {
          console.error(`Watching ${kind} failed`, e);
          onError?.('Couldn’t load this group. Check your connection and reload.');
        }
      );
    },

    async createGroup(group) {
      const ref = doc(collection(db, 'groups'));
      const data: Omit<Group, 'id'> = { ...group, name: group.name.trim(), createdBy: uid, createdAt: Date.now(), memberUids: [uid] };
      if (!isValidGroup(data)) throw new Error('That group can’t be saved: check its name and who’s in it.');
      inBackground(setDoc(ref, data), 'make the group');
      return ref.id;
    },

    async updateGroup(groupId, patch) {
      inBackground(updateDoc(doc(db, 'groups', groupId), clean(patch)), 'save the group');
    },

    async addParty(groupId, partyId, party) {
      inBackground(updateDoc(doc(db, 'groups', groupId), { [`parties.${partyId}`]: clean(party) }), 'add them');
    },

    async updateParty(groupId, partyId, patch) {
      const fields = Object.fromEntries(Object.entries(clean(patch)).map(([k, v]) => [`parties.${partyId}.${k}`, v]));
      inBackground(updateDoc(doc(db, 'groups', groupId), fields), 'save them');
    },

    async removeMember(group, member) {
      const partyIds = Object.entries(group.parties)
        .filter(([, p]) => p.uid === member)
        .map(([id]) => id);
      // Their bank links go with them, while the remover is still in it to write them (the rules): a link left behind
      // would have their rows taken for linked if they came back, filed whole, or put back wrongly when unlinked. From
      // the server, so none not loaded here is missed.
      const linked = (await Promise.all((['expenses', 'settlements'] as const).map((kind) => getDocsFromServer(collection(db, 'groups', group.id, kind))))).flatMap((s) =>
        s.docs.filter((d) => d.get(new FieldPath('bankLinks', member)) != null)
      );
      // Someone taken out mustn't walk back in through a link still open (one for their own place, made before they
      // joined through another): every open link is withdrawn with them. Links are quick to make again. Someone who
      // leaves may come back as themselves, so the links others are waiting on stay.
      const open = member !== uid ? (await getDocsFromServer(query(collection(db, 'groups', group.id, 'joinLinks'), where('status', '==', 'open')))).docs : [];
      // The links go in the same batch as the member, so a refused write takes neither (the rules read the group as it
      // was before the batch, the member still in it); only links beyond one batch's room go first, on their own.
      const unlink = (b: ReturnType<typeof writeBatch>, d: (typeof linked)[number]) => b.update(d.ref, new FieldPath('bankLinks', member), deleteField());
      const early = linked.slice(0, Math.max(0, linked.length - Math.max(0, BATCH_LIMIT - 1 - open.length)));
      for (let i = 0; i < early.length; i += BATCH_LIMIT) {
        const first = writeBatch(db);
        early.slice(i, i + BATCH_LIMIT).forEach((d) => unlink(first, d));
        await first.commit();
      }
      const batch = writeBatch(db);
      linked.slice(early.length).forEach((d) => unlink(batch, d));
      // Who they were stays on the group (formerMembers; the rules insist): joinGroup lets them back only as that
      // person, never through a link for someone else they saw while they were in it.
      const was = myParty(group, member);
      batch.update(doc(db, 'groups', group.id), {
        memberUids: arrayRemove(member),
        ...Object.fromEntries(partyIds.map((id) => [`parties.${id}.uid`, null])),
        ...(was ? { [`formerMembers.${member}`]: was } : {}),
      });
      open.forEach((d) => batch.update(d.ref, { status: 'revoked' }));
      // Awaited: leaving takes the group off the user's list, and the screen goes back once the server agrees.
      await batch.commit();
    },

    async deleteGroup(groupId) {
      // Everything under it first (a member can delete those), then the group (only its maker): from the server, so
      // nothing not loaded on this device is left behind. Receipts' files first, while the rules still let a member
      // at them: every file in its folder, a deleted cost's too (kept for its Undo), which no cost names any more.
      // A file that can't be deleted stops it here, the group still there to try again: once it's gone, nobody can.
      if (app) {
        const { deleteObject, getStorage, listAll, ref } = await loadStorage();
        try {
          const { items } = await listAll(ref(getStorage(app), `groups/${groupId}/receipts`));
          await Promise.all(
            items.map((item) =>
              deleteObject(item).catch((e: unknown) => {
                if ((e as { code?: string })?.code !== 'storage/object-not-found') throw e;
              })
            )
          );
        } catch (e) {
          console.error('Deleting the receipts failed', e);
          throw new Error('Couldn’t delete its receipts. Check your connection and try again.');
        }
      }
      for (const kind of SUBCOLLECTIONS) {
        const docs = (await getDocsFromServer(collection(db, 'groups', groupId, kind))).docs;
        for (let i = 0; i < docs.length; i += BATCH_LIMIT) {
          const batch = writeBatch(db);
          docs.slice(i, i + BATCH_LIMIT).forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
      }
      await deleteDoc(doc(db, 'groups', groupId));
    },

    async writeGroupDocs(groupId, writes) {
      for (const w of writes) {
        if ('put' in w) {
          const { id: _, ...data } = w.put as GroupDocs[GroupKind];
          if (!(GROUP_VALIDATORS[w.kind] as (d: unknown) => boolean)(data)) throw new Error('That can’t be saved: check the amounts, the day and who’s in it.');
        }
      }
      for (let i = 0; i < writes.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        for (const w of writes.slice(i, i + BATCH_LIMIT)) {
          if ('put' in w && (w.kind === 'expenses' || w.kind === 'settlements')) {
            // Only the user's own bank link is theirs to write. Another member's, linked on their phone since this copy
            // was read (a sheet left open, an Undo), stays as the server has it: every other field is put whole, and
            // of the links bankLinks.<uid> alone.
            const { id, bankLinks, ...data } = w.put;
            const rest = clean(data);
            batch.set(doc(db, 'groups', groupId, w.kind, id), { ...rest, bankLinks: { [uid]: bankLinks?.[uid] ?? deleteField() } }, { mergeFields: [...Object.keys(rest), new FieldPath('bankLinks', uid)] });
          } else if ('put' in w) {
            const { id, ...data } = w.put as GroupDocs[GroupKind];
            batch.set(doc(db, 'groups', groupId, w.kind, id), clean(data));
          } else batch.delete(doc(db, 'groups', groupId, w.kind, w.delete));
        }
        inBackground(batch.commit(), 'save to the group');
      }
    },

    createJoinLink: (groupId, partyId) => call('createGroupLink', { groupId, partyId }, 'Couldn’t make the link. Check your connection and try again.'),

    watchJoinLinks(groupId, cb) {
      return onSnapshot(
        collection(db, 'groups', groupId, 'joinLinks'),
        (s) => cb(s.docs.map((d) => ({ ...(d.data() as Omit<JoinLink, 'id'>), id: d.id }))),
        (e) => {
          console.error('Watching join links failed', e);
          cb([]);
        }
      );
    },

    async revokeJoinLink(groupId, token) {
      inBackground(updateDoc(doc(db, 'groups', groupId, 'joinLinks', token), { status: 'revoked' }), 'withdraw the link');
    },

    async getJoinLink(groupId, token) {
      try {
        const d = await getDoc(doc(db, 'groups', groupId, 'joinLinks', token));
        return d.exists() ? { ...(d.data() as Omit<JoinLink, 'id'>), id: d.id } : null;
      } catch (e) {
        console.error('Reading the link failed', e);
        return null;
      }
    },

    joinGroup: (groupId, token) => call<Joined>('joinGroup', { groupId, token }, 'Couldn’t join. Check your connection and try again.'),

    async uploadReceipt(groupId, expenseId, file) {
      if (!app) throw new Error('This needs a signed-in account.');
      const { getStorage, ref, uploadBytes } = await loadStorage();
      try {
        await uploadBytes(ref(getStorage(app), `groups/${groupId}/receipts/${expenseId}`), file.blob, { contentType: file.contentType });
      } catch (e) {
        console.error('Uploading the receipt failed', e);
        throw new Error('Couldn’t upload the receipt. Check your connection and try again.');
      }
    },

    async receiptUrl(groupId, expenseId) {
      if (!app) return null;
      try {
        const { getDownloadURL, getStorage, ref } = await loadStorage();
        return await getDownloadURL(ref(getStorage(app), `groups/${groupId}/receipts/${expenseId}`));
      } catch (e) {
        console.error('Opening the receipt failed', e);
        return null;
      }
    },

    async canUploadReceipts() {
      try {
        return (await getDoc(doc(db, 'receiptReaders', uid))).exists();
      } catch {
        return false;
      }
    },
  };
}
