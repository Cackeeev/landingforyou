import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { publishedContent } from '../src/publication.mjs';
import { mergePublication, applyPublication } from '../src/publication-merge.mjs';
const fresh = () => publishedContent(JSON.parse(readFileSync(new URL('./fixtures/content.json', import.meta.url))));

test('stale drafts merge independent edits and concurrent additions without losing either version', () => {
  const base = fresh(), local = structuredClone(base), remote = structuredClone(base);
  local.projects[0].description = 'Локальное описание'; remote.projects[0].task = 'Новая задача из GitHub';
  local.projects.push({ ...local.projects[0], id: 'ours', title: 'Наш проект' });
  remote.projects.push({ ...remote.projects[0], id: 'theirs', title: 'Проект из другой вкладки' });
  const result = mergePublication(base, local, remote);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.content.projects[0].description, 'Локальное описание');
  assert.equal(result.content.projects[0].task, 'Новая задача из GitHub');
  assert.deepEqual(new Set(result.content.projects.map(row => row.id)), new Set(['baltic', 'ours', 'theirs']));
  assert.notEqual(base.projects[0].description, result.content.projects[0].description);
});
test('same-field conflicts and deletion versus edit require explicit choices', () => {
  const base = fresh(), local = structuredClone(base), remote = structuredClone(base);
  local.projects[0].description = 'Наш текст'; remote.projects[0].description = 'Чужой текст';
  const path = '/projects/baltic/description';
  assert.deepEqual(mergePublication(base, local, remote).conflicts.map(row => row.path), [path]);
  assert.equal(mergePublication(base, local, remote, { [path]: 'remote' }).content.projects[0].description, 'Чужой текст');
  assert.equal(mergePublication(base, local, remote, { [path]: 'local' }).content.projects[0].description, 'Наш текст');
  local.projects = [];
  assert.equal(mergePublication(base, local, remote).conflicts[0].path, '/projects/baltic');
  assert.equal(mergePublication(base, local, remote, { '/projects/baltic': 'local' }).content.projects.length, 0);
  assert.equal(mergePublication(base, local, remote, { '/projects/baltic': 'remote' }).content.projects.length, 1);
});
test('conflicting orders are explicit; a missing historic baseline does not silently replace remote values', () => {
  const base = fresh(); base.projects = ['a', 'b', 'c'].map(id => ({ ...base.projects[0], id, title: id }));
  const local = structuredClone(base), remote = structuredClone(base);
  local.projects.reverse(); remote.projects = [remote.projects[1], remote.projects[0], remote.projects[2]];
  assert.equal(mergePublication(base, local, remote).conflicts[0].kind, 'order');
  assert.deepEqual(mergePublication(base, local, remote, { '/projects/$order': 'local' }).content.projects.map(row => row.id), ['c', 'b', 'a']);
  local.settings.footerText = 'Наш футер'; remote.settings.footerText = 'Футер из GitHub';
  assert.ok(mergePublication(undefined, local, remote).conflicts.some(row => row.path === '/settings/footerText'));
});
test('accepted synchronization retains private records and uploaded images before Pages deploys', () => {
  const full = fresh(); full.projects.push({ ...full.projects[0], id: 'private', status: 'draft' });
  const sent = structuredClone(full); sent.projects = [sent.projects[0]];
  const accepted = structuredClone(sent); accepted.projects[0].image = '/assets/image-abc.jpg';
  const result = applyPublication(full, sent, accepted, [{ id: 'abc', mime: 'image/jpeg' }]);
  assert.equal(result.projects[0].image, '/media/abc');
  assert.equal(result.projects[1].status, 'draft');
  accepted.projects = [];
  const removed = applyPublication(full, sent, accepted);
  assert.equal(removed.projects.find(row => row.id === 'baltic').status, 'hidden');
  assert.equal(removed.projects.find(row => row.id === 'private').status, 'draft');
  const restored = structuredClone(accepted); restored.projects = [{ ...full.projects[1], status: 'published', description: 'Опубликовано из другой вкладки' }];
  const collision = applyPublication(full, sent, restored);
  assert.equal(collision.projects.find(row => row.id === 'private').description, 'Опубликовано из другой вкладки');
  assert.ok(collision.projects.some(row => row.id.startsWith('private-local-') && row.status === 'draft' && row.description === full.projects[1].description));
});
