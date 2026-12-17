import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createArchiveCompat} from '../src/harness-workflow/archive-compat.ts';
import {HistoryRepository, canonical} from '../src/harness-history/repository.ts';

const shaFile = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const shaStr = (s: string) => createHash('sha256').update(s).digest('hex');
const root = process.env.AW_ARCHIVE_COMPAT_TEST_ROOT || process.env.AW_TEST_ROOT || os.tmpdir();
fs.mkdirSync(root, {recursive: true});
const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sharedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', foreignId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const archive = 'archive-fixture', sid = '0000000000000001', helper = '0000000000000002', large = '0000000000000003', base = 'catalog:compat-fixture', ns = base + ':' + archive;
const imageName = 'a'.repeat(64) + '.png';
const projection = (id: string, name: string) => ({projectId: id, name, description: '', manifestRevision: '1', manifestSource: 'fixture', manifestSourceHash: null});
function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-')), target = path.join(dir, 'workspace.sqlite');
  const db = new DatabaseSync(target);
  HistoryRepository.initialize(db, fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8'));
  const repo = new HistoryRepository(db);
  const data = new Map<string, any[]>();
  repo.transaction(() => {
    repo.project(projection(projectId, 'Cohavero'));
    repo.project(projection(sharedId, 'Shared'));
    repo.artifact({namespace: base + ':collections', id: archive}, 'native_original', {
      legacyCollection: {id: archive, original_root: path.join(dir, 'trusted-originals'), coverage_json: JSON.stringify({sourceArchive: 'legacy-fixture', complete: true, indexSessions: 3, importedSessions: 3})},
    });
    repo.artifact({namespace: base + ':' + archive + ':images', id: imageName}, 'image', {
      legacyImage: {archive, name: imageName, relative_path: 'images/' + imageName, sha256: 'a'.repeat(64), bytes: 12},
    });
    for (const [id, kind, texts] of [[sid, 'main', Array.from({length: 121}, (_, i) => i % 2 ? 'CAFÉ Needle ' + i : 'Message ' + i)], [helper, 'helper', ['helper row', 'second helper']], [large, 'helper', ['😀'.repeat(100001), 'small', 'next']]] as [string, string, string[]][]) {
      const meta = {archive, id, project: 'Legacy', kind, messages: texts.length, title: 'Fixture ' + id, dates: '', label: 'Fixture archive', catalog: true, sharedHistory: {projects: ['Shared'], evidence: ['explicit fixture link']}};
      const conversation = {namespace: ns, id};
      repo.conversation({ref: conversation, projectId, entityId: null, title: meta.title});
      repo.sharedConversation(sharedId, conversation, {source: 'catalog-shared-history', sourceCollection: archive, sourceSessionId: id, sharedHistory: meta.sharedHistory});
      repo.artifact({namespace: ns + ':sessions', id}, 'native_original', {legacySession: {archive, id, project: 'Legacy', kind, messages: texts.length, metadata_json: JSON.stringify(meta)}, metadata: meta});
      const rows = texts.map((text, index) => ({id: id + '-row-' + index, role: index % 2 ? 'assistant' : 'user', author: 'Fixture', createdAt: '', text, images: index === 0 ? [imageName] : [], unknownField: {kept: index}}));
      data.set(id, rows);
      for (const [index, row] of rows.entries()) {
        const ref = {namespace: ns + ':' + id, id: row.id};
        const blocks: any[] = [{type: 'text', text: row.text}, ...row.images.map((img: string) => ({type: 'attachment', artifact: {namespace: ns + ':images', id: img}}))];
        repo.putMessage({ref, conversation, position: index, kind: row.role as 'user' | 'assistant', authorId: row.author, sourceCreatedAt: null, receivedAt: null}, {ref: {...ref, version: 1}, blocks, editedAt: null, completeness: 'unknown'});
        repo.recordOccurrence({sourceNamespace: ns + ':records', occurrenceId: `${id}:${index}:${shaStr(canonical(row))}`, message: {...ref, version: 1}, sourceSurface: 'history_catalog', sourceSessionId: id, sourceMessageId: row.id, sourceOrdinal: index, observedAt: null, identityEvidence: 'source-primary-key:' + id + ':' + index, payload: {legacyRecord: row, parserVersion: 'legacy-sqlite-v0.1.1', sourceKey: id + ':' + index}});
      }
    }
  });
  db.exec(fs.readFileSync(new URL('../src/harness-history/delta-schema.sql', import.meta.url), 'utf8'));
  return {db, repo, data, target, api: createArchiveCompat(db)};
}
function tombstone(db: DatabaseSync, table: string, key: unknown[]) {
  db.prepare('INSERT INTO history_tombstones VALUES(?,?,?,?,?,?,?,?,1,NULL)').run('fixture', table, canonical(key), typeof key[0] === 'string' ? key[0] : null, typeof key[1] === 'string' ? key[1] : null, 1, 'fixture', 'fixture');
}

test('legacy DTO list uses UUID and explicit shared links; adapter works on readOnly canonical DB without source catalog', () => {
  const f = fixture(); f.db.close(); const before = shaFile(f.target), db = new DatabaseSync(f.target, {readOnly: true});
  try {
    const api = createArchiveCompat(db), own = api.list(projectId), shared = api.list(sharedId);
    assert.equal(own.sessions.length, 3); assert.equal(own.sessions[0].id, sid); assert.deepEqual(shared, own);
    assert(own.sessions.every(row => row.project === projectId && row.sharedHistory.projects[0] === sharedId));
    assert.equal(own.coverage[0].sourceArchive, 'legacy-fixture'); assert.deepEqual(api.list(foreignId), {sessions: [], coverage: []});
    assert.equal(api.list('').sessions.length, 0); assert.equal(api.list('').coverage.length, 1); assert.throws(() => api.list('Legacy'), /UUID/);
    assert.equal(api.page(archive, sid, '', '', sharedId).total, 121); assert.throws(() => api.page(archive, sid, '', '', foreignId), /not found/);
  } finally {db.close();} assert.equal(shaFile(f.target), before);
});

test('archive cursors, Unicode substring search, exact raw DTO and UTF16 character limit match legacy semantics', () => {
  const f = fixture(); try {
    const all = f.data.get(sid)!;
    const last = f.api.page(archive, sid); assert.deepEqual(last.messages, all.slice(71)); assert.equal(last.before, '71'); assert.equal(last.after, null);
    const first = f.api.page(archive, sid, 'first'); assert.deepEqual(first.messages, all.slice(0, 50)); assert.equal(first.after, '+50'); assert.equal(first.before, null);
    const next = f.api.page(archive, sid, '+50'); assert.deepEqual(next.messages, all.slice(50, 100)); assert.equal(next.before, '50'); assert.equal(next.after, '+100');
    const previous = f.api.page(archive, sid, '71'); assert.deepEqual(previous.messages, all.slice(21, 71));
    const found = all.filter(row => row.text.toLocaleLowerCase().includes('café'));
    assert.deepEqual(f.api.page(archive, sid, 'first', '  cAfÉ ').messages, found.slice(0, 50)); assert.equal(f.api.page(archive, sid, '', 'missing').total, 0);
    assert.equal(f.api.page(archive, large, 'first').messages.length, 1); assert.equal(f.api.page(archive, large).messages.length, 2);
    for (const cursor of ['-1', '+122', '1.5', 'NaN', '9007199254740992']) assert.throws(() => f.api.page(archive, sid, cursor), /cursor/);
    assert.throws(() => f.api.page('../archive', sid), /Invalid/);
  } finally {f.db.close();}
});

test('active message/conversation/artifact/shared-link tombstones remove visibility without deleting preserved evidence', () => {
  const f = fixture(); try {
    tombstone(f.db, 'history_messages', [ns + ':' + sid, f.data.get(sid)![0].id]);
    assert.equal(f.api.page(archive, sid).total, 120); assert.equal(f.api.list(projectId).sessions.find(row => row.id === sid)?.messages, 120);
    tombstone(f.db, 'history_conversations', [ns, helper]); assert.throws(() => f.api.page(archive, helper), /not found/);
    tombstone(f.db, 'history_project_links', [sharedId, ns, sid]); assert(!f.api.list(sharedId).sessions.some(row => row.id === sid)); assert.throws(() => f.api.page(archive, sid, '', '', sharedId), /not found/);
    tombstone(f.db, 'history_artifacts', [base + ':collections', archive]); assert.equal(f.api.list(projectId).sessions.length, 0); assert.throws(() => f.api.image(archive, imageName), /not found/);
    assert.equal((f.db.prepare('SELECT count(*) AS n FROM history_messages').get() as any).n, 126);
    f.db.prepare("UPDATE history_tombstones SET active=0 WHERE table_name='history_artifacts'").run(); assert(f.api.list(projectId).sessions.length > 0);
  } finally {f.db.close();}
});

test('image metadata is server-only trusted import evidence; no bytes are opened and unsafe paths/hash are rejected', () => {
  const f = fixture(); try {
    const image = f.api.image(archive, imageName, sharedId); assert.equal(image.sha256, 'a'.repeat(64)); assert.equal(image.bytes, 12); assert.equal(image.mime, 'image/png');
    assert.equal(fs.existsSync(image.path), false); assert(image.path.startsWith(image.originalRoot + path.sep)); assert.throws(() => f.api.image(archive, imageName, foreignId), /not found/);
    const row = f.db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(ns + ':images', imageName) as any;
    const metadata = JSON.parse(row.metadata_json); metadata.legacyImage.relative_path = '../escape.png';
    f.db.prepare('UPDATE history_artifacts SET metadata_json=? WHERE namespace=? AND id=?').run(JSON.stringify(metadata), ns + ':images', imageName);
    assert.throws(() => f.api.image(archive, imageName), /Unsafe/);
    metadata.legacyImage.relative_path = 'images/' + imageName; metadata.legacyImage.sha256 = 'b'.repeat(64);
    f.db.prepare('UPDATE history_artifacts SET metadata_json=? WHERE namespace=? AND id=?').run(JSON.stringify(metadata), ns + ':images', imageName);
    assert.throws(() => f.api.image(archive, imageName), /evidence/);
  } finally {f.db.close();}
});

test('current raw occurrence comes from delta inventory; unproven competing metadata is an explicit conflict', () => {
  const f = fixture(); try {
    const original = f.db.prepare('SELECT * FROM history_source_occurrences WHERE message_namespace=? AND message_id=?').get(ns + ':' + sid, f.data.get(sid)![0].id) as any;
    const payload = JSON.parse(original.payload_json); payload.legacyRecord.unknownField = {kept: 'new metadata'};
    const current = {...original, occurrence_id: 'new-current-occurrence', payload_json: JSON.stringify(payload)};
    const columns = Object.keys(current); f.db.prepare(`INSERT INTO history_source_occurrences(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...columns.map(key => current[key]));
    assert.throws(() => f.api.page(archive, sid, 'first'), /ambiguous/);
    f.db.prepare('INSERT INTO history_delta_source_rows VALUES(?,?,?,?)').run('fixture', 'history_source_occurrences', canonical([current.source_namespace, current.occurrence_id]), 'fixture');
    assert.deepEqual(f.api.page(archive, sid, 'first').messages[0].unknownField, {kept: 'new metadata'});
    f.db.prepare('INSERT INTO history_delta_source_rows VALUES(?,?,?,?)').run('second-migration', 'history_source_occurrences', canonical([current.source_namespace, current.occurrence_id]), 'same-current');
    assert.deepEqual(f.api.page(archive, sid, 'first').messages[0].unknownField, {kept: 'new metadata'});
  } finally {f.db.close();}
});

test('ambiguity outside the requested page is still rejected; filtered-out ambiguity remains invisible', () => {
  const f=fixture();try {
    const original=f.db.prepare('SELECT * FROM history_source_occurrences WHERE message_namespace=? AND message_id=?').get(ns+':'+sid,f.data.get(sid)![0].id) as any;
    const payload=JSON.parse(original.payload_json);payload.legacyRecord.unknownField={competing:true};
    const competing={...original,occurrence_id:'ambiguous-first-row',payload_json:JSON.stringify(payload)},columns=Object.keys(competing);
    f.db.prepare(`INSERT INTO history_source_occurrences(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...columns.map(key=>competing[key]));
    assert.throws(()=>f.api.page(archive,sid),/ambiguous/); // Last 50 records exclude the first row.
    const expected=f.data.get(sid)!.filter(row=>row.text.toLocaleLowerCase().includes('needle'));
    assert.deepEqual(f.api.page(archive,sid,'first','needle').messages,expected.slice(0,50));
    assert.throws(()=>f.api.page(archive,sid,'first','message'),/ambiguous/);
    tombstone(f.db,'history_source_occurrences',[competing.source_namespace,competing.occurrence_id]);
    assert.deepEqual(f.api.page(archive,sid).messages,f.data.get(sid)!.slice(71));
  }finally{f.db.close();}
});

test('identical retained DTOs can share a message without changing cursors, order or character budget', () => {
  const f=fixture();try {
    const original=f.db.prepare('SELECT * FROM history_source_occurrences WHERE message_namespace=? AND message_id=?').get(ns+':'+sid,f.data.get(sid)![0].id) as any;
    const same={...original,occurrence_id:'identical-retained-copy'},columns=Object.keys(same);
    f.db.prepare(`INSERT INTO history_source_occurrences(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...columns.map(key=>same[key]));
    const page=f.api.page(archive,sid,'first');assert.deepEqual(page.messages,f.data.get(sid)!.slice(0,50));assert.equal(page.after,'+50');assert.equal(page.total,121);
    const next=f.api.page(archive,sid,page.after!);assert.deepEqual(next.messages,f.data.get(sid)!.slice(50,100));
    assert.equal(f.api.page(archive,large,'first').messages.length,1);
  }finally{f.db.close();}
});

test('duplicate legacy URL identities across source imports are never silently collapsed', () => {
  const f = fixture(); try {
    const c = f.db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(base + ':collections', archive) as any;
    const s = f.db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(ns + ':sessions', sid) as any;
    f.repo.artifact({namespace: 'catalog:other:collections', id: archive}, 'native_original', JSON.parse(c.metadata_json));
    f.repo.artifact({namespace: 'catalog:other:' + archive + ':sessions', id: sid}, 'source_snapshot', JSON.parse(s.metadata_json));
    f.repo.conversation({ref: {namespace: 'catalog:other:' + archive, id: sid}, projectId, entityId: null, title: 'Collision'});
    assert.throws(() => f.api.page(archive, sid), /ambiguous/); assert.throws(() => f.api.list(projectId), /ambiguous/);
  } finally {f.db.close();}
});
