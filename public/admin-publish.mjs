import { publishedContent, canonical } from './shared/publication.mjs';
import { mergePublication } from './shared/publication-merge.mjs';
import { validateContent } from './shared/validate.mjs';
import { imagePaths } from './shared/content.mjs';
import { encode, decode, gitBlobSha } from './admin-crypto.mjs';
import { requestJson } from './admin-request.mjs';

export async function publishToGitHub({ repository, branch, files, content, baselineSha, baselineContent, token, signal, progress = () => {}, authenticated = async () => {}, resolution, retry = false }) {
  const root = 'https://api.github.com/repos/' + repository;
  async function github(path, method = 'GET', body) {
    const result = await requestJson(root + path, { method, signal, headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' }, ...(body ? { body: JSON.stringify(body) } : {}) }, { timeoutMs: path === '/git/blobs' ? 90000 : 30000 });
    if (!result.ok) throw Object.assign(new Error(result.status === 401 ? 'Токен GitHub недействителен или истёк. Замените сохранённый токен.' : result.status === 403 ? 'GitHub отказал в доступе. Проверьте срок токена и право Contents: Read and write для этого репозитория.' : result.status === 404 ? 'GitHub не нашёл данные. Проверьте доступ токена к репозиторию.' : 'GitHub не принял обновление. Черновик сохранён; повторите попытку.'), { status: result.status, moved: method === 'PATCH' && [409, 422].includes(result.status) });
    return result.data;
  }
  async function readSnapshot(data) {
    if (!data.content || data.encoding !== 'base64') data = await github('/git/blobs/' + data.sha);
    const bytes = decode(data.content.replace(/\s/g, ''));
    if (await gitBlobSha(bytes) !== data.sha) throw new Error('GitHub вернул неполную версию контента. Повторите попытку.');
    return publishedContent(validateContent(JSON.parse(new TextDecoder().decode(bytes))));
  }
  let base = baselineContent;
  const localKey = canonical(content);
  for (let attempt = 0; attempt < 3; attempt++) {
    progress('Проверяем токен и синхронизируем изменения с GitHub…');
    const ref = await github('/git/ref/heads/' + branch);
    await authenticated();
    const current = await github('/contents/src/seed.json?ref=' + ref.object.sha);
    const remote = await readSnapshot(current);
    if (current.sha === baselineSha) base = remote;
    else if (!base && /^[a-f0-9]{40}$/.test(baselineSha || '')) {
      try { base = await readSnapshot(await github('/git/blobs/' + baselineSha)); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    const choices = resolution?.remoteSha === current.sha && resolution.localKey === localKey ? resolution.choices : {};
    const merged = mergePublication(base, content, remote, choices);
    if (merged.conflicts.length) return { conflicts: merged.conflicts, remoteSha: current.sha, localKey, local: content, remote };
    const accepted = publishedContent(validateContent(merged.content));
    if (!retry && canonical(accepted) === canonical(remote)) return { seedSha: current.sha, commitSha: ref.object.sha, content: accepted };
    const bytes = new TextEncoder().encode(JSON.stringify(accepted, null, 2) + '\n');
    const used = new Set(imagePaths(accepted).map(path => 'public' + path));
    const upload = [...files.filter(file => file.path !== 'src/seed.json' && used.has(file.path)), { path: 'src/seed.json', data: bytes }];
    const commit = await github('/git/commits/' + ref.object.sha);
    const tree = [];
    for (const [index, file] of upload.entries()) {
      progress('Загружаем файлы в GitHub: ' + (index + 1) + ' из ' + upload.length + '…');
      const blob = await github('/git/blobs', 'POST', { encoding: 'base64', content: encode(file.data) });
      tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    progress('Отправляем согласованную версию на публикацию…');
    const nextTree = await github('/git/trees', 'POST', { base_tree: commit.tree.sha, tree });
    const next = await github('/git/commits', 'POST', { message: 'Update website content from Pages editor', tree: nextTree.sha, parents: [ref.object.sha] });
    try { await github('/git/refs/heads/' + branch, 'PATCH', { sha: next.sha, force: false }); }
    catch (error) { if (error.moved && attempt < 2) continue; throw error; }
    return { seedSha: tree.find(item => item.path === 'src/seed.json').sha, commitSha: next.sha, content: accepted };
  }
}
