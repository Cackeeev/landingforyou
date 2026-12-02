import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { publishedContent } from '../src/publication.mjs';
const directory = mkdtempSync(resolve(tmpdir(), 'pages-publish-'));
mkdirSync(resolve(directory, 'shared'));
for (const name of ['publication', 'publication-merge', 'content', 'validate']) cpSync(new URL('../src/' + name + '.mjs', import.meta.url), resolve(directory, 'shared', name + '.mjs'));
for (const name of ['admin-publish', 'admin-crypto', 'admin-request']) cpSync(new URL('../public/' + name + '.mjs', import.meta.url), resolve(directory, name + '.mjs'));
const { publishToGitHub } = await import(pathToFileURL(resolve(directory, 'admin-publish.mjs')));
after(() => rmSync(directory, { recursive: true, force: true }));

// The published module uses the same shared files copied by the Pages builder.
const fixture = () => publishedContent(JSON.parse(readFileSync(new URL('./fixtures/content.json', import.meta.url))));
const blob = value => {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  return { sha: createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex'), encoding: 'base64', content: bytes.toString('base64') };
};
function mockGitHub(t, base, remote) {
  const original = blob(base), state = { document: blob(remote), writes: [], historic: 0, head: 'head', move: false, denied: false, blobs: new Map() };
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const path = new URL(url).pathname.split('/repos/owner/site')[1], method = options.method || 'GET';
    const body = options.body && JSON.parse(options.body); let data;
    if (state.denied) return new Response('{}', { status: 401 });
    if (method !== 'GET') state.writes.push({ path, body });
    if (path === '/git/ref/heads/main') data = { object: { sha: state.head } };
    else if (path === '/contents/src/seed.json') data = state.document;
    else if (path === '/git/blobs/' + original.sha) { state.historic++; if (state.missingHistory) return new Response('{}', { status: 404 }); data = original; }
    else if (path.startsWith('/git/commits/') && method === 'GET') data = { tree: { sha: 'existing-tree' } };
    else if (path === '/git/blobs') { const bytes = Buffer.from(body.content, 'base64'); const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex'); state.blobs.set(sha, bytes); data = { sha }; }
    else if (path === '/git/trees') { assert.equal(body.base_tree, 'existing-tree'); state.tree = body.tree; data = { sha: 'new-tree' }; }
    else if (path === '/git/commits') { assert.deepEqual(body.parents, [state.head]); data = { sha: 'next-head' }; }
    else if (path === '/git/refs/heads/main') {
      assert.equal(body.force, false);
      if (state.move) { state.move = false; state.head = 'moved-head'; return new Response('{}', { status: 422 }); }
      const seed = state.tree.find(row => row.path === 'src/seed.json'); state.document = { sha: seed.sha, encoding: 'base64', content: state.blobs.get(seed.sha).toString('base64') }; state.head = body.sha; data = {};
    } else throw new Error('Unexpected mock request ' + path);
    return Response.json(data);
  });
  return state;
}
function send(base, local, extra = {}) {
  return publishToGitHub({ repository: 'owner/site', branch: 'main', baselineSha: blob(base).sha, content: local, files: [], token: 'TEST_ONLY', ...extra });
}
test('legacy stale drafts recover the historic baseline and preserve independent remote edits', async t => {
  const base = fixture(), local = structuredClone(base), remote = structuredClone(base);
  local.projects[0].description = 'Локальное описание'; remote.projects[0].task = 'Задача из GitHub';
  const git = mockGitHub(t, base, remote); git.move = true;
  const result = await send(base, local);
  assert.equal(git.historic, 1);
  assert.equal(result.content.projects[0].description, local.projects[0].description);
  assert.equal(result.content.projects[0].task, remote.projects[0].task);
  assert.equal(JSON.parse(Buffer.from(git.document.content, 'base64')).projects[0].task, remote.projects[0].task);
});
test('conflicts perform no writes, resolve explicitly, and recheck a newly changed remote version', async t => {
  const base = fixture(), local = structuredClone(base), remote = structuredClone(base);
  local.projects[0].description = 'Наш текст'; remote.projects[0].description = 'Другой текст';
  const git = mockGitHub(t, base, remote);
  const first = await send(base, local); assert.equal(first.conflicts.length, 1); assert.equal(git.writes.length, 0);
  const resolution = { remoteSha: first.remoteSha, localKey: first.localKey, choices: { '/projects/baltic/description': 'local' } };
  remote.projects[0].description = 'Третья версия'; git.document = blob(remote);
  assert.equal((await send(base, local, { resolution })).conflicts.length, 1); assert.equal(git.writes.length, 0);
  resolution.remoteSha = git.document.sha;
  const accepted = await send(base, local, { resolution }); assert.equal(accepted.content.projects[0].description, 'Наш текст');
});
test('a lost response is recovered without a duplicate commit; rejected credentials are not remembered', async t => {
  const base = fixture(), local = structuredClone(base); local.settings.footerText = 'Новое';
  const git = mockGitHub(t, base, local);
  const result = await send(base, local); assert.equal(result.seedSha, git.document.sha); assert.equal(git.writes.length, 0);
  git.denied = true; let remembered = false;
  await assert.rejects(send(base, local, { authenticated: async () => { remembered = true; } }), error => error.status === 401);
  assert.equal(remembered, false);
});
test('unavailable historic content falls back to explicit choices instead of overwriting the repository', async t => {
  const base = fixture(), local = structuredClone(base), remote = structuredClone(base);
  local.projects[0].description = 'Локально'; remote.projects[0].description = 'Удалённо';
  const git = mockGitHub(t, base, remote); git.missingHistory = true;
  const result = await send(base, local);
  assert.ok(result.conflicts.some(row => row.path === '/projects/baltic/description'));
  assert.equal(git.writes.length, 0);
});
