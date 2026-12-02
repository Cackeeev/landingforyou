import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { normalizeContent } from '../src/content.mjs';
import { pbkdf2Sync, createDecipheriv, createHash } from 'node:crypto';

test('Pages retains the footer admin entry and redirects only to a configured HTTP(S) login', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'landingforyou-pages-'));
  try {
    for (const path of ['src', 'scripts', 'templates', 'public', 'package.json']) {
      cpSync(resolve(path), resolve(directory, path), { recursive: true });
    }
    writeFileSync(resolve(directory, 'src/seed.json'), readFileSync(new URL('./fixtures/content.json', import.meta.url)));
    const initialImages = new Set(readdirSync(resolve(directory, 'public/assets')));
    const build = (base, adminUrl = '') => spawnSync(process.execPath, ['scripts/build-pages.mjs'], {
      cwd: directory,
      env: { ...process.env, NODE_ENV: 'test', DATA_DIR: resolve(directory, 'data'), PAGES_BASE_PATH: base, ADMIN_URL: adminUrl, PAGES_ADMIN_PASSWORD: 'test-pages-password' },
      encoding: 'utf8'
    });
    for (const base of ['/landingforyou/', '/']) {
      const result = build(base);
      assert.equal(result.status, 0, result.stderr);
      const home = readFileSync(resolve(directory, 'dist/index.html'), 'utf8');
      const admin = readFileSync(resolve(directory, 'dist/admin/index.html'), 'utf8');
      assert.ok(home.includes(`href="${base}admin/">Войти в админку`));
      assert.match(admin, /id="login-form"/);
      assert.ok(admin.includes(`href="${base}admin.css?v=`));
      assert.ok(admin.includes(`href="${base}">Вернуться на сайт`));
      assert.doesNotMatch(admin, /http-equiv="refresh"|{{|test-pages-password/);
      assert.ok(existsSync(resolve(directory, 'dist/admin.css')));
      assert.ok(existsSync(resolve(directory, 'dist/admin.js')));
      assert.ok(existsSync(resolve(directory, 'dist/admin/admin-request.mjs')));
      assert.ok(existsSync(resolve(directory, 'dist/admin/admin-token-vault.mjs')));
      assert.match(admin, /Content-Security-Policy/);
      assert.match(admin, /admin-pages\.mjs\?v=[a-f0-9]{16}/);
      assert.match(readFileSync(resolve(directory, 'dist/admin/admin-pages.mjs'), 'utf8'), /publication-merge\.mjs\?v=[a-f0-9]{16}/);
      assert.ok(existsSync(resolve(directory, 'dist/admin/editor.html')));
      assert.match(readFileSync(resolve(directory, 'dist/admin/editor.html'), 'utf8'), /Опубликовать в GitHub/);
      const bootstrap = JSON.parse(readFileSync(resolve(directory, 'dist/admin/bootstrap.json'), 'utf8'));
      const deployed = JSON.parse(readFileSync(resolve(directory, 'dist/admin-deployment.json'), 'utf8'));
      const seedSource = readFileSync(resolve(directory, 'src/seed.json'));
      assert.equal(deployed.seedSha, createHash('sha1').update('blob ' + seedSource.length + '\0').update(seedSource).digest('hex'));
      assert.equal(deployed.seedSha, bootstrap.seedSha);
      assert.ok(Number.isFinite(Date.parse(deployed.builtAt)));
      assert.ok(existsSync(resolve(directory, 'dist/admin/shared/publication.mjs')));
      const key = pbkdf2Sync('test-pages-password', Buffer.from(bootstrap.salt, 'base64'), bootstrap.iterations, 32, 'sha256');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(bootstrap.iv, 'base64'));
      const encrypted = Buffer.from(bootstrap.data, 'base64');
      decipher.setAuthTag(encrypted.subarray(-16));
      const seed = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString());
      assert.equal(seed.check, 'pages-editor-v1');
      assert.equal(bootstrap.content.settings.brandName, 'Landingforyou');
      assert.equal(JSON.stringify(bootstrap).includes('test-pages-password'), false);
    }
    const result = build('/landingforyou/', 'https://admin.example/admin/?from=footer&lang=ru');
    assert.equal(result.status, 0, result.stderr);
    const admin = readFileSync(resolve(directory, 'dist/admin/index.html'), 'utf8');
    assert.match(admin, /http-equiv="refresh" content="0;url=https:\/\/admin.example\/admin\/\?from=footer&amp;lang=ru"/);
    assert.match(admin, /href="https:\/\/admin.example\/admin\/\?from=footer&amp;lang=ru"/);
    assert.doesNotMatch(admin, /Админка ещё не подключена|<form|{{/);
    for (const url of ['javascript:alert(1)', 'data:text/html,test', 'https://user:password@admin.example/admin/', '/admin/']) {
      assert.notEqual(build('/landingforyou/', url).status, 0, url);
    }
    const content = normalizeContent(JSON.parse(readFileSync(resolve(directory, 'src/seed.json'), 'utf8')));
    const database = new DatabaseSync(resolve(directory, 'data/portfolio.sqlite'));
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const privateId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const image = readFileSync(resolve(directory, 'public/assets/baltic-logo.png'));
    for (const mediaId of [id, privateId]) database.prepare('INSERT INTO media VALUES (?, ?, ?, ?)').run(mediaId, 'test.png', 'image/png', image);
    content.settings.logo = '/media/' + id;
    content.settings.accent = '#123abc';
    content.projects[0].cardTheme = 'image';
    content.projects[0].backgroundImage = '/media/' + id;
    content.projects[0].cardText = '#ffffff';
    content.projects[0].gallery = [{ image: '/media/' + id, alt: 'Галерея проекта' }];
    const block = { id: 'photo-block', type: 'gallery', title: 'Галерея блока', description: '', body: '', image: '', images: [{ image: '/media/' + id, alt: 'Фото' }], url: '', linkLabel: '', status: 'published' };
    content.sections.push(block, { ...block, id: 'secret-block', title: 'DRAFT-SECRET', status: 'draft', images: [{ image: '/media/' + privateId, alt: '' }] });
    database.prepare('UPDATE content SET body=? WHERE id=1').run(JSON.stringify(content));
    database.close();
    const exported = spawnSync(process.execPath, ['scripts/export-content.mjs'], {
      cwd: directory, env: { ...process.env, NODE_ENV: 'test', DATA_DIR: resolve(directory, 'data') }, encoding: 'utf8'
    });
    assert.equal(exported.status, 0, exported.stderr);
    const exportedText = readFileSync(resolve(directory, 'src/seed.json'), 'utf8');
    assert.doesNotMatch(exportedText, /\/media\/|DRAFT-SECRET|secret-block/);
    const published = JSON.parse(exportedText);
    assert.equal(published.settings.logo, '/assets/image-' + id + '.png');
    assert.equal(published.projects[0].gallery[0].image, published.settings.logo);
    assert.equal(published.projects[0].backgroundImage, published.settings.logo);
    assert.equal(published.sections.at(-1).images[0].image, published.settings.logo);
    assert.equal(readdirSync(resolve(directory, 'public/assets')).filter(name => name.startsWith('image-') && !initialImages.has(name)).length, 1);
    assert.equal(build('/landingforyou/').status, 0);
    assert.match(readFileSync(resolve(directory, 'dist/theme.css'), 'utf8'), /--blue: #123abc/);
    assert.ok(existsSync(resolve(directory, 'dist/assets/image-' + id + '.png')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
