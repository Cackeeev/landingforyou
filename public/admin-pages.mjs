import { normalizeContent, imagePaths, themeCss, projectThemes } from './shared/content.mjs';
import { validateContent } from './shared/validate.mjs';
import { publishedContent, canonical } from './shared/publication.mjs';
import { applyPublication } from './shared/publication-merge.mjs';
import { renderContent } from './shared/public-render.mjs';
import { decode, passwordKey, importKey, exportKey, encrypt, decrypt } from './admin-crypto.mjs';
import { zip } from './admin-zip.mjs';
import { requestJson } from './admin-request.mjs';
import { publishToGitHub } from './admin-publish.mjs';
import { tokenControls } from './admin-token-vault.mjs';

const base = new URL('../', import.meta.url);
const loginUrl = new URL('./', import.meta.url).href;
const editorUrl = new URL('editor.html', import.meta.url).href;
const sessionName = 'pages-editor:' + base.pathname;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const editorPage = location.pathname.endsWith('/editor.html');
let manifest, seed, stateKey, stateSalt, database, template;
let queue = Promise.resolve();
const mediaUrls = new Map();
let currentState, editorContent, editorBusy = false, publishing = false, monitoring = '';
let publicationProgress = '';
let credentials;

function record() {
  return new Promise((resolve, reject) => {
    const request = database.transaction('documents').objectStore('documents').get('draft');
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
}
function write(expected, value) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('documents', 'readwrite');
    const store = transaction.objectStore('documents');
    let conflict = false;
    const request = store.get('draft');
    request.onsuccess = () => {
      if ((request.result?.version || 0) !== expected) { conflict = true; transaction.abort(); return; }
      store.put(value, 'draft');
    };
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(Object.assign(new Error('Черновик изменился в другой вкладке.'), { conflict }));
    transaction.onerror = () => reject(new Error('Не удалось сохранить черновик. Проверьте свободное место в браузере.'));
  });
}
async function state() {
  if (!stateKey) fail(401, 'Войдите в редактор.');
  const stored = await record();
  if (!stored) {
    const value = { content: { ...normalizeContent(seed.content), revision: 1 }, media: [], baselineSeedSha: manifest.seedSha, baselineContent: publishedContent(manifest.content) };
    currentState = value; refreshPublicationUi(); return { stored, value };
  }
  if (stored.salt !== stateSalt) fail(401, 'Откройте редактор заново.');
  const value = await decrypt(stored, stateKey);
  value.content = normalizeContent(value.content);
  value.baselineContent ||= value.lastSubmittedContent || (value.baselineSeedSha === manifest.seedSha ? publishedContent(manifest.content) : undefined);
  value.media.forEach(mediaUrl); currentState = value; refreshPublicationUi();
  return { stored, value };
}
function mutate(action) {
  const work = queue.then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await state();
      const result = action(current.value);
      const version = (current.stored?.version || 0) + 1;
      const encrypted = await encrypt(current.value, stateKey);
      try { await write(version - 1, { ...encrypted, salt: stateSalt, version }); currentState = current.value; refreshPublicationUi(); return result; }
      catch (error) { if (!error.conflict) throw error; }
    }
    fail(409, 'Черновик изменился в другой вкладке. Обновите страницу.');
  });
  queue = work.catch(() => {}); return work;
}
async function login(body) {
  if (body.username !== manifest.username) fail(401, 'Неверный логин или пароль.');
  let seedKey;
  try { seedKey = await passwordKey(body.password, manifest.salt, manifest.iterations); await decrypt(manifest, seedKey); seed = { content: manifest.content }; }
  catch { fail(401, 'Неверный логин или пароль.'); }
  const stored = await record();
  stateSalt = stored?.salt || manifest.salt;
  stateKey = stateSalt === manifest.salt ? seedKey : await passwordKey(body.password, stateSalt, manifest.iterations);
  if (stored) {
    try { await decrypt(stored, stateKey); } catch { fail(401, 'Не удалось открыть локальный черновик этим паролем.'); }
  }
  sessionStorage.setItem(sessionName, JSON.stringify({ seedKey: await exportKey(seedKey), stateKey: await exportKey(stateKey), stateSalt, salt: manifest.salt }));
  return { ok: true };
}
function mediaType(bytes) {
  if ([137,80,78,71,13,10,26,10].every((value, index) => bytes[index] === value)) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  const text = new TextDecoder();
  if (text.decode(bytes.subarray(0,4)) === 'RIFF' && text.decode(bytes.subarray(8,12)) === 'WEBP') return 'image/webp';
  fail(400, 'Используйте PNG, JPEG или WebP.');
}
function mediaUrl(item) {
  if (!mediaUrls.has(item.id)) mediaUrls.set(item.id, URL.createObjectURL(new Blob([decode(item.data)], { type: item.mime })));
  return mediaUrls.get(item.id);
}
async function preview(content, media) {
  content.projects.forEach(row => { row.status = 'published'; }); content.services.forEach(row => { row.status = 'published'; });
  content.sections.forEach(row => { row.status = 'published'; }); content.navigation.forEach(row => { row.status = 'published'; });
  let html = renderContent(content, template).replace('href="/theme.css"', 'href="data:text/css,' + encodeURIComponent(themeCss(content.settings, content.projects)) + '"');
  html = html.replace(/<p class="contact-divider">.*?<\/form>/s, '');
  html = html.replace(/(href|src)="\/media\/([a-f0-9-]+)"/g, (match, attribute, id) => {
    const item = media.find(item => item.id === id); return item ? `${attribute}="${mediaUrl(item)}"` : match;
  });
  return html.replace(/(href|src)="\/(?!\/|media\/)/g, (_, attribute) => attribute + '="' + base.pathname);
}
async function api(path, options = {}) {
  try {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : {};
    if (path === '/api/login' && method === 'POST') return response(await login(body));
    if (!stateKey) fail(401, 'Войдите в редактор.');
    if (path === '/api/logout') {
      credentials?.lock();
      stateKey = null; sessionStorage.removeItem(sessionName);
      for (const url of mediaUrls.values()) URL.revokeObjectURL(url); mediaUrls.clear();
      return response({ ok: true });
    }
    if (path === '/api/admin/content' && method === 'GET') return response({ ...(await state()).value.content, csrf: 'local-draft' });
    if (path === '/api/admin/content' && method === 'PUT') return response(await mutate(value => {
      if (body.revision !== value.content.revision) fail(409, 'Контент изменился в другой вкладке. Обновите страницу перед сохранением.');
      const content = validateContent(body);
      for (const path of imagePaths(content)) if (path.startsWith('/media/') && !value.media.some(item => '/media/' + item.id === path)) fail(400, 'Изображение не найдено.');
      value.content = { ...content, revision: value.content.revision + 1 };
      return { ...value.content, csrf: 'local-draft' };
    }));
    if (path === '/api/admin/media' && method === 'GET') {
      const current = (await state()).value;
      return response([...manifest.assets, ...current.media.map(item => ({ id: item.id, name: item.name, mime: item.mime }))]);
    }
    if (path === '/api/admin/media' && method === 'POST') {
      const bytes = decode(body.data);
      if (bytes.length > 8 * 1024 * 1024) fail(413, 'Максимальный размер изображения — 8 МБ.');
      const item = { id: crypto.randomUUID(), name: body.name, mime: mediaType(bytes), data: body.data };
      await mutate(value => { value.media.push(item); });
      mediaUrl(item);
      return response({ id: item.id, name: item.name, url: '/media/' + item.id }, 201);
    }
    if (path.startsWith('/api/admin/media/') && method === 'DELETE') {
      const id = path.split('/').at(-1);
      await mutate(value => {
        if (imagePaths(value.content).includes('/media/' + id)) fail(409, 'Изображение используется на сайте.');
        value.media = value.media.filter(item => item.id !== id);
      });
      return response({ ok: true });
    }
    if (path === '/api/admin/preview') return response({ html: await preview(validateContent(body), (await state()).value.media) });
    if (path === '/api/admin/requests') return response([]);
    fail(404, 'Страница не найдена.');
  } catch (error) { return response({ error: error.message || 'Не удалось выполнить действие.' }, error.status || 400); }
}
function publication(value, includeImages = true) {
  const files = new Map();
  const content = publishedContent(value.content, path => {
    if (!path.startsWith('/media/')) return path;
    const item = value.media.find(item => '/media/' + item.id === path);
    if (!item) throw new Error('Изображение не найдено.');
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[item.mime];
    const name = 'image-' + item.id + '.' + extension;
    if (includeImages) files.set('public/assets/' + name, decode(item.data));
    return '/assets/' + name;
  });
  files.set('src/seed.json', new TextEncoder().encode(JSON.stringify(content, null, 2) + '\n'));
  return { content, files: [...files].map(([path, data]) => ({ path, data })) };
}
function needsPublication() {
  if (!currentState || !editorContent) return false;
  try {
    const candidate = publication({ ...currentState, content: editorContent }, false).content;
    const baseline = publishedContent(currentState.baselineContent || currentState.lastSubmittedContent || manifest.content);
    return canonical(candidate) !== canonical(baseline);
  } catch { return true; }
}
function refreshPublicationUi() {
  if (!editorPage || !currentState) return;
  const button = document.getElementById('pages-publish');
  const status = document.getElementById('pages-status');
  if (!button || !status) return;
  const pending = currentState.pendingDeployment;
  const changed = needsPublication();
  const failed = pending?.status === 'failed';
  button.disabled = publishing || editorBusy || (!changed && !failed);
  button.setAttribute('aria-busy', String(publishing));
  credentials?.setBusy(publishing);
  document.getElementById('github-cancel').disabled = !publishing;
  button.textContent = publishing ? 'Отправляем изменения…' : failed ? 'Повторить публикацию' : 'Опубликовать в GitHub';
  status.classList.toggle('error', failed);
  let text = changed ? 'Есть изменения для публикации на сайте.' : 'На сайте опубликована эта версия. Новых изменений нет.';
  if (pending) text = failed ? 'Не опубликовано: сборка или размещение Pages завершились ошибкой. Черновик сохранён.' : pending.status === 'unknown' ? 'GitHub принял изменения, но размещение сайта пока не подтверждено. Проверьте статус публикации.' : 'GitHub принял изменения. Ждём успешной сборки и размещения сайта…';
  else if (currentState.lastDeployment?.status === 'success') text = changed ? 'Предыдущая версия опубликована. Есть новые изменения для публикации.' : 'Опубликовано на сайте. Новых изменений нет.';
  if (publishing) text = publicationProgress || 'Подготавливаем публикацию…';
  status.replaceChildren(document.createTextNode(text));
  if (pending?.runUrl) {
    const link = document.createElement('a'); link.href = pending.runUrl; link.textContent = ' Открыть сборку'; link.target = '_blank'; link.rel = 'noopener'; status.append(link);
  }
  const check = document.getElementById('pages-check');
  if (check) check.hidden = !pending;
  if (pending && !['failed', 'unknown'].includes(pending.status)) watchDeployment(pending);
  window.pagesAdmin?.onPublicationChange?.();
}
function watchDeployment(pending) {
  if (monitoring === pending.commitSha) return;
  monitoring = pending.commitSha;
  void monitorDeployment(pending).catch(() => {}).finally(() => { if (monitoring === pending.commitSha) monitoring = ''; });
}
async function monitorDeployment(pending) {
  const commitSha = pending.commitSha;
  const stillCurrent = () => currentState?.pendingDeployment?.commitSha === commitSha;
  const finish = async (status, runUrl = '') => {
    await mutate(value => {
      if (value.pendingDeployment?.commitSha !== commitSha) return;
      if (status === 'success') { value.lastDeployment = { ...value.pendingDeployment, status, runUrl }; value.pendingDeployment = null; }
      else value.pendingDeployment = { ...value.pendingDeployment, status, runUrl: runUrl || value.pendingDeployment.runUrl };
    });
  };
  const deadline = Date.now() + 180000;
  const remaining = () => Math.max(1, Math.min(8000, deadline - Date.now()));
  while (Date.now() < deadline && stillCurrent()) {
    try {
      const url = new URL('admin-deployment.json', base); url.searchParams.set('check', Date.now());
      const result = await requestJson(url, { cache: 'no-store' }, { timeoutMs: remaining(), service: 'Сайт' });
      if (result.ok) {
        const deployed = result.data;
        if (deployed.seedSha === pending.seedSha) { await finish('success'); return; }
      }
    } catch {}
    if (!stillCurrent() || Date.now() >= deadline) break;
    try {
      const result = await requestJson('https://api.github.com/repos/' + manifest.repository + '/actions/workflows/pages.yml/runs?head_sha=' + encodeURIComponent(commitSha) + '&per_page=1', { headers: { Accept: 'application/vnd.github+json' } }, { timeoutMs: remaining() });
      if (result.ok) {
        const run = result.data.workflow_runs?.[0];
        if (run && run.status === 'completed' && run.conclusion !== 'success') { await finish('failed', run.html_url); return; }
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(4000, deadline - Date.now()))));
  }
  if (stillCurrent()) await finish('unknown');
}
function bindActions() {
  const status = document.getElementById('pages-status');
  const download = document.getElementById('pages-download');
  const publishButton = document.getElementById('pages-publish');
  const dialog = document.getElementById('github-dialog');
  const form = document.getElementById('github-form');
  const error = document.getElementById('github-status');
  credentials = tokenControls(database, { origin: location.origin, path: base.pathname, repository: manifest.repository, username: manifest.username }, form);
  let resolution;
  let submission;
  document.getElementById('github-cancel').addEventListener('click', () => submission?.abort());
  dialog.addEventListener('close', () => { submission?.abort(); credentials.close(); });
  const conflictsBox = document.getElementById('github-conflicts');
  const fieldNames = { title: 'название', label: 'подпись', description: 'описание', task: 'задача', body: 'текст', url: 'ссылка', contactUrl: 'ссылка для связи', image: 'изображение', backgroundImage: 'фоновое изображение', gallery: 'галерея', steps: 'этапы', cardTheme: 'оформление плитки', cardColor: 'цвет плитки', cardText: 'цвет текста', category: 'подпись на карточке', technologies: 'технологии', linkLabel: 'текст кнопки' };
  Object.assign(fieldNames, { siteTitle: 'заголовок вкладки', brandName: 'название сайта', logo: 'логотип', accent: 'акцентный цвет', paper: 'цвет фона', showStickers: 'стикеры', heroCtaLabel: 'текст кнопки первого экрана', heroCtaUrl: 'ссылка первого экрана', contactLabel: 'подпись кнопки связи', contactLinkLabel: 'текст ссылки в попапе', contactDialogTitle: 'заголовок попапа связи', contactActionLabel: 'кнопка блока контактов', contactMode: 'действие кнопки связи', showRequestForm: 'форма заявки', requestIntro: 'текст перед формой', requestNameLabel: 'поле имени', requestContactLabel: 'поле контакта', requestTaskLabel: 'поле задачи', requestSubmitLabel: 'кнопка заявки', footerText: 'текст футера', adminLabel: 'кнопка админки', intro: 'вводный текст', subtitle: 'подзаголовок', headline: 'заголовок первого экрана', headline2: 'вторая строка заголовка', headline3: 'третья строка заголовка', telegram: 'имя в Telegram', about: 'текст обо мне', nav: 'короткое название', type: 'тип блока', images: 'изображения' });
  const collectionNames = { projects: 'Проекты', services: 'Услуги', sections: 'Блоки', navigation: 'Меню', settings: 'Настройки' };
  function showConflicts(result) {
    const previous = resolution?.remoteSha === result.remoteSha && resolution.localKey === result.localKey ? resolution.choices : {};
    resolution = { remoteSha: result.remoteSha, localKey: result.localKey, choices: previous };
    conflictsBox.replaceChildren(); conflictsBox.hidden = false;
    const intro = document.createElement('p'); intro.textContent = 'Одни и те же данные изменены в двух версиях. Выберите нужное значение в каждом месте. Остальные правки объединятся автоматически.'; conflictsBox.append(intro);
    const rowName = (collection, id) => [...(result.local[collection] || []), ...(result.remote[collection] || [])].find(row => row.id === id)?.title || [...(result.local[collection] || []), ...(result.remote[collection] || [])].find(row => row.id === id)?.label || collectionNames[collection];
    function valueText(value, collection, kind, field) {
      if (value === undefined) return 'Удалено из опубликованной версии';
      if (kind === 'order') return value.map(id => rowName(collection, id)).join(' → ');
      if (Array.isArray(value)) return value.map((item, index) => typeof item === 'string' ? item : item.alt || 'Изображение ' + (index + 1)).join('\n');
      if (value && typeof value === 'object') return ['title', 'label', 'description', 'task', 'body', 'url'].filter(key => value[key]).map(key => value[key]).join('\n\n');
      if (typeof value === 'boolean') return value ? 'Включено' : 'Выключено';
      if (field === 'cardTheme') return projectThemes[value] || value;
      if (field === 'contactMode') return value === 'link' ? 'Ссылка' : 'Попап';
      return String(value);
    }
    function previewImage(path, option) {
      if (typeof path !== 'string' || !/^\/(assets\/[a-zA-Z0-9._-]+|media\/[a-f0-9-]+)$/.test(path)) return;
      const upload = currentState.media.find(item => path.startsWith('/assets/image-' + item.id + '.') || path === '/media/' + item.id);
      const image = document.createElement('img'); image.alt = 'Изображение этой версии'; image.src = upload ? mediaUrl(upload) : new URL(path.slice(1), base).href; option.append(image);
    }
    result.conflicts.forEach((conflict, index) => {
      const [, collection, id, field] = conflict.path.split('/');
      const box = document.createElement('fieldset'); box.className = 'publication-conflict';
      const legend = document.createElement('legend');
      legend.textContent = conflict.kind === 'order' ? collectionNames[collection] + ': порядок' : collection === 'settings' ? 'Настройки: ' + (fieldNames[id] || id) : rowName(collection, id) + (field ? ': ' + (fieldNames[field] || field) : ': материал'); box.append(legend);
      for (const [choice, label] of [['local', 'Мой черновик'], ['remote', 'Версия в GitHub']]) {
        const option = document.createElement('label');
        const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'merge-' + index; radio.value = choice; radio.required = true; radio.dataset.path = conflict.path;
        const title = document.createElement('strong'); title.textContent = label;
        const value = conflict[choice];
        const text = document.createElement('span'); text.textContent = valueText(value, collection, conflict.kind, collection === 'settings' ? id : field);
        option.append(radio, title, text);
        if (['image', 'backgroundImage', 'logo'].includes(field || id)) previewImage(value, option);
        if (Array.isArray(value) && conflict.kind !== 'order') value.forEach(item => { if (item?.image) previewImage(item.image, option); });
        if (value?.image) previewImage(value.image, option);
        box.append(option);
      }
      conflictsBox.append(box);
    });
    conflictsBox.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  async function savedFiles() {
    if (!window.pagesAdmin.saveBeforeExport) throw new Error('Подождите загрузки редактора.');
    await window.pagesAdmin.saveBeforeExport();
    const value = (await state()).value; return { value, ...publication(value) };
  }
  download.addEventListener('click', async () => {
    try {
      const { files } = await savedFiles();
      const url = URL.createObjectURL(zip(files));
      const link = document.createElement('a'); link.href = url; link.download = 'landingforyou-update.zip'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      status.textContent = 'В архиве — src/seed.json и новые изображения. Загрузите их в репозиторий для публикации.';
    } catch (error) { status.textContent = error.message; }
  });
  window.pagesAdmin.requestPublication = async () => {
    if (publishing) return;
    try {
      await window.pagesAdmin.saveBeforeExport();
      refreshPublicationUi();
      if (publishButton.disabled) return;
      resolution = null; conflictsBox.hidden = true; conflictsBox.replaceChildren();
      await credentials.open(); error.textContent = ''; dialog.showModal();
    } catch (failure) { status.textContent = failure.message; window.pagesAdmin.onPublicationChange?.(); }
  };
  publishButton.addEventListener('click', () => { if (!publishButton.disabled) void window.pagesAdmin.requestPublication(); });
  document.getElementById('pages-check')?.addEventListener('click', () => { if (currentState?.pendingDeployment) watchDeployment(currentState.pendingDeployment); });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (publishing) return; const submit = form.querySelector('button[type=submit]'); submit.disabled = true; publishing = true; submission = new AbortController(); publicationProgress = 'Сохраняем и подготавливаем изменения…'; refreshPublicationUi();
    try {
      error.textContent = 'Отправляем обновление…';
      const { value, content, files } = await savedFiles();
      if (!needsPublication() && value.pendingDeployment?.status !== 'failed') { dialog.close(); return; }
      const secret = await credentials.acquire();
      if (resolution) for (const radio of conflictsBox.querySelectorAll('input:checked')) resolution.choices[radio.dataset.path] = radio.value;
      const result = await publishToGitHub({ repository: manifest.repository, branch: manifest.branch, files, content, baselineSha: value.baselineSeedSha, baselineContent: value.baselineContent, token: secret.token, signal: submission.signal, authenticated: secret.authenticated, resolution, retry: value.pendingDeployment?.status === 'failed', progress: text => { publicationProgress = text; error.textContent = text; refreshPublicationUi(); } });
      if (result.conflicts) { showConflicts(result); error.textContent = 'Выберите значения и нажмите «Отправить обновление» ещё раз. Токен повторно вводить не нужно.'; return; }
      const saved = await mutate(current => {
        if (current.content.revision === value.content.revision) current.content = { ...applyPublication(current.content, content, result.content, current.media), revision: current.content.revision + 1 };
        current.baselineSeedSha = result.seedSha; current.baselineContent = result.content; current.lastSubmittedContent = result.content;
        current.pendingDeployment = { seedSha: result.seedSha, commitSha: result.commitSha, status: 'building', submittedAt: Date.now() };
        return { ...current.content, csrf: 'local-draft' };
      });
      window.pagesAdmin.receiveContent?.(saved);
      dialog.close();
    } catch (failure) { if (failure.status === 401) credentials.lock(); error.textContent = failure.message; }
    finally { publishing = false; submission = null; publicationProgress = ''; refreshPublicationUi(); }
  });
}

try {
  if (window.top !== window.self) throw new Error('Откройте редактор в отдельной вкладке браузера.');
  if (!crypto.subtle) throw new Error('Редактору нужен HTTPS или localhost.');
  const result = await fetch(new URL('bootstrap.json', import.meta.url), { cache: 'no-store' });
  if (!result.ok) throw new Error('Не удалось загрузить настройки редактора.');
  manifest = await result.json();
  database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('pages-editor:' + base.pathname, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('documents');
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(new Error('Разрешите хранение данных сайта в браузере.'));
  });
  const session = sessionStorage.getItem(sessionName);
  if (session) {
    try {
      const keys = JSON.parse(session);
      if (keys.salt !== manifest.salt) throw new Error('deployment changed');
      await decrypt(manifest, await importKey(keys.seedKey)); seed = { content: manifest.content };
      stateKey = await importKey(keys.stateKey); stateSalt = keys.stateSalt;
    } catch { sessionStorage.removeItem(sessionName); stateKey = null; }
  }
  if (editorPage && !stateKey) location.replace(loginUrl);
  else {
    if (editorPage) {
      template = await (await fetch(new URL('site-template.html' + new URL(import.meta.url).search, import.meta.url))).text();
    }
    window.pagesAdmin = { getPublicationState: () => ({ sending: publishing, needsPublish: needsPublication() || currentState?.pendingDeployment?.status === 'failed', pending: currentState?.pendingDeployment?.status }), onEditorChange: (content, flags) => { editorContent = content; editorBusy = flags.busy || flags.uploads > 0; refreshPublicationUi(); }, fetch: api, loginUrl, editorUrl, imageUrl: path => path.startsWith('/media/') ? mediaUrls.get(path.slice(7)) || '' : path.startsWith('/assets/') ? base.pathname + path.slice(1) : path };
    if (editorPage) bindActions();
    const script = document.createElement('script'); script.src = new URL('../admin.js' + new URL(import.meta.url).search, import.meta.url); script.onload = () => { const button = document.querySelector('#login-form button'); if (button) button.disabled = false; }; document.head.append(script);
  }
} catch (error) {
  const node = document.getElementById('login-status') || document.getElementById('save-status');
  if (node) { node.textContent = error.message; node.className = 'error'; }
}
