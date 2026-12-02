import { encode, decode } from './admin-crypto.mjs';

const iterations = 600000;
const aad = context => new TextEncoder().encode(JSON.stringify(['github-token-v1', context.origin, context.path, context.repository, context.username]));
async function keyFor(passphrase, salt) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: decode(salt), iterations }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function sealToken(token, passphrase, context) {
  if (passphrase.length < 16 || new Set(passphrase).size < 6 || /^\d+$/.test(passphrase)) throw new Error('Для токена нужна отдельная парольная фраза от 16 символов. Используйте несколько случайных слов или пароль из менеджера паролей.');
  if (!token || token.length > 4096) throw new Error('Проверьте токен GitHub.');
  const salt = encode(crypto.getRandomValues(new Uint8Array(16))), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFor(passphrase, salt);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(context) }, key, new TextEncoder().encode(token));
  return { format: 1, iterations, salt, iv: encode(iv), data: encode(new Uint8Array(encrypted)) };
}
export async function unsealToken(record, passphrase, context) {
  try {
    if (record.format !== 1 || record.iterations !== iterations || decode(record.salt).length !== 16 || decode(record.iv).length !== 12 || record.data.length > 16384) throw new Error('Invalid vault');
    const key = await keyFor(passphrase, record.salt);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(record.iv), additionalData: aad(context) }, key, decode(record.data)));
  } catch { throw new Error('Не удалось разблокировать токен. Проверьте парольную фразу или замените сохранённый токен.'); }
}

export function tokenControls(database, context, form) {
  const $ = id => document.getElementById(id);
  let stored, unlocked = '', temporary = false, busy = false, externalBusy = false, unlocking = false, replacing = false, timer, generation = 0;
  const operation = (mode, action) => new Promise((resolve, reject) => {
    const transaction = database.transaction('documents', mode);
    const request = action(transaction.objectStore('documents'));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = transaction.onerror = () => reject(new Error('Не удалось сохранить защищённый токен в браузере.'));
  });
  function clearFields() { for (const name of ['token', 'vaultPassword', 'vaultConfirm', 'vaultUnlock']) form.elements[name].value = ''; }
  function touch() { clearTimeout(timer); if (unlocked) timer = setTimeout(lock, 15 * 60 * 1000); }
  function lock() { generation++; unlocked = ''; temporary = false; clearTimeout(timer); clearFields(); sync(); }
  function sync() {
    const entry = replacing || !stored;
    $('github-new-token').hidden = !entry;
    $('github-vault-create').hidden = !entry || !form.elements.rememberToken.checked;
    $('github-vault-unlock').hidden = entry || Boolean(unlocked);
    $('github-replace-token').hidden = !stored || entry;
    $('github-forget-token').hidden = !stored;
    $('github-lock-token').hidden = !unlocked;
    $('github-vault-status').textContent = unlocked ? temporary ? 'Токен в памяти до закрытия этого окна.' : 'Сохранённый токен разблокирован для этой вкладки.' : stored && !entry ? 'Токен сохранён зашифрованным. Введите парольную фразу для разблокировки.' : 'Токен можно использовать повторно до истечения его срока в GitHub.';
    for (const id of ['github-new-token', 'github-vault-create', 'github-vault-unlock']) {
      const box = $(id);
      for (const input of box.querySelectorAll('input')) input.disabled = busy || box.hidden;
    }
    form.elements.token.required = entry;
    form.elements.vaultPassword.required = form.elements.vaultConfirm.required = entry && form.elements.rememberToken.checked;
    for (const id of ['github-unlock-token', 'github-replace-token', 'github-forget-token', 'github-lock-token']) $(id).disabled = busy;
    form.querySelector('button[type=submit]').disabled = busy || (!entry && !unlocked);
  }
  form.elements.rememberToken.addEventListener('change', sync);
  $('github-unlock-token').addEventListener('click', async () => {
    const ticket = generation; unlocking = true; busy = true; sync(); $('github-status').textContent = 'Разблокируем токен…';
    try { const token = await unsealToken(stored, form.elements.vaultUnlock.value, context); if (ticket === generation && !document.hidden) { unlocked = token; temporary = false; replacing = false; touch(); } $('github-status').textContent = ''; }
    catch (error) { $('github-status').textContent = error.message; }
    finally { form.elements.vaultUnlock.value = ''; unlocking = false; busy = externalBusy; if (document.hidden && !busy) lock(); sync(); }
  });
  $('github-replace-token').addEventListener('click', () => { lock(); replacing = true; sync(); });
  $('github-lock-token').addEventListener('click', lock);
  $('github-forget-token').addEventListener('click', async () => {
    try { await operation('readwrite', store => store.delete('github-token')); stored = null; replacing = false; lock(); }
    catch (error) { $('github-status').textContent = error.message; }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden && !busy) lock(); });
  addEventListener('pagehide', lock);
  for (const event of ['pointerdown', 'keydown']) addEventListener(event, () => { if (unlocked) touch(); }, { passive: true });
  return {
    lock,
    async open() { const next = await operation('readonly', store => store.get('github-token')); if (next?.data !== stored?.data) lock(); stored = next; replacing = false; clearFields(); sync(); },
    setBusy(value) { externalBusy = value; busy = externalBusy || unlocking; if (!busy && document.hidden) lock(); sync(); },
    close() { clearFields(); if (temporary) lock(); },
    async acquire() {
      if (unlocked && !replacing) { touch(); return { token: unlocked, authenticated: async () => {} }; }
      if (stored && !replacing) throw new Error('Сначала разблокируйте сохранённый токен.');
      const token = form.elements.token.value.trim(), remember = form.elements.rememberToken.checked, ticket = generation;
      let encrypted;
      if (!token) throw new Error('Введите токен GitHub.');
      if (remember) {
        if (form.elements.vaultPassword.value !== form.elements.vaultConfirm.value) throw new Error('Парольные фразы не совпадают.');
        encrypted = await sealToken(token, form.elements.vaultPassword.value, context);
      }
      clearFields();
      let accepted = false;
      return { token, authenticated: async () => {
        if (accepted) return;
        if (encrypted) { await operation('readwrite', store => store.put(encrypted, 'github-token')); stored = encrypted; }
        if (ticket === generation && !document.hidden) { unlocked = token; temporary = !remember; }
        replacing = false; accepted = true; touch(); sync();
      } };
    }
  };
}
