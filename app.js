(() => {
  'use strict';

  const STORAGE_KEY = 'moy_bloknot_v1';
  const PBKDF2_ITERATIONS = 100000;
  const MAX_FAILED_ATTEMPTS = 5;
  const LOCKOUT_MS = 5000;

  const DEFAULT_DATA = () => ({
    version: 1,
    auth: null,
    series: [],
    notes: []
  });

  // In-memory state
  let state = loadState();
  let isUnlocked = false;
  let activeTab = 'series';
  let biometricSupported = false;
  let deferredInstallPrompt = null;
  let failedAttempts = 0;
  let lockoutUntil = 0;
  let hiddenAt = null;
  let toastTimer = null;
  let confirmResolver = null;
  let autoPromptedThisLock = false;

  // Helpers
  const $ = (id) => document.getElementById(id);

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return DEFAULT_DATA();
      const parsed = JSON.parse(raw);
      return {
        version: 1,
        auth: parsed.auth || null,
        series: Array.isArray(parsed.series) ? parsed.series : [],
        notes: Array.isArray(parsed.notes) ? parsed.notes : []
      };
    } catch {
      return DEFAULT_DATA();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch {
      showToast('Не удалось сохранить. Проверьте память телефона.');
      return false;
    }
  }

  function createId() {
    if (window.crypto && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function randomBytes(length) {
    const arr = new Uint8Array(length);
    if (window.crypto && crypto.getRandomValues) {
      crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < length; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return arr;
  }

  function bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function base64ToBytes(str) {
    const bin = atob(str);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function bytesToBase64Url(bytes) {
    return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64UrlToBytes(str) {
    const padded = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
    return base64ToBytes(padded);
  }

  function constantTimeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
  }

  // Fallback hash only if Web Crypto subtle API is unavailable
  function fallbackHashString(input) {
    let h1 = 0xdeadbeef ^ input.length;
    let h2 = 0x41c6ce57 ^ input.length;
    for (let i = 0; i < input.length; i++) {
      const ch = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  async function hashPassword(password, saltBase64, iterations = PBKDF2_ITERATIONS, algo = 'pbkdf2-sha256') {
    if (algo === 'pbkdf2-sha256' && window.crypto && crypto.subtle) {
      const enc = new TextEncoder();
      const keyMaterial = await crypto.subtle.importKey(
        'raw',
        enc.encode(password),
        'PBKDF2',
        false,
        ['deriveBits']
      );
      const salt = base64ToBytes(saltBase64);
      const bits = await crypto.subtle.deriveBits(
        {
          name: 'PBKDF2',
          salt,
          iterations,
          hash: 'SHA-256'
        },
        keyMaterial,
        256
      );
      return {
        algo: 'pbkdf2-sha256',
        iterations,
        hash: bytesToBase64(new Uint8Array(bits))
      };
    }

    // Simple fallback if browser lacks crypto.subtle
    let acc = saltBase64 + ':' + password;
    for (let i = 0; i < 200; i++) {
      acc = fallbackHashString(acc + ':' + i);
    }
    return {
      algo: 'fallback-hash',
      iterations: 200,
      hash: acc
    };
  }

  async function verifyPassword(password) {
    if (!state.auth) return false;
    const derived = await hashPassword(
      password,
      state.auth.salt,
      state.auth.iterations || PBKDF2_ITERATIONS,
      state.auth.algo || 'pbkdf2-sha256'
    );
    return constantTimeEqual(derived.hash, state.auth.hash);
  }

  // WebAuthn (Fingerprint / Platform Biometric)
  async function checkBiometricSupport() {
    try {
      if (!window.PublicKeyCredential || !navigator.credentials || !window.isSecureContext) {
        return false;
      }
      if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') {
        return false;
      }
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      return false;
    }
  }

  async function registerBiometric() {
    if (!biometricSupported) {
      throw new Error('UNSUPPORTED');
    }
    const challenge = randomBytes(32);
    const userId = randomBytes(16);
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: {
          name: 'Мой блокнот',
          id: window.location.hostname
        },
        user: {
          id: userId,
          name: 'owner',
          displayName: 'Владелец блокнота'
        },
        pubKeyCredParams: [
          { alg: -7, type: 'public-key' },   // ES256
          { alg: -257, type: 'public-key' }  // RS256
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
          residentKey: 'preferred'
        },
        timeout: 60000,
        attestation: 'none'
      }
    });
    if (!credential || !credential.rawId) {
      throw new Error('CANCELLED');
    }
    return bytesToBase64Url(new Uint8Array(credential.rawId));
  }

  async function verifyBiometric() {
    if (!biometricSupported || !state.auth || !state.auth.biometricCredentialId) {
      throw new Error('UNAVAILABLE');
    }
    const challenge = randomBytes(32);
    const credIdBytes = base64UrlToBytes(state.auth.biometricCredentialId);
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: window.location.hostname,
        allowCredentials: [
          {
            id: credIdBytes,
            type: 'public-key',
            transports: ['internal']
          }
        ],
        userVerification: 'required',
        timeout: 60000
      }
    });
    if (!assertion || !assertion.rawId) {
      throw new Error('CANCELLED');
    }
    const returnedId = bytesToBase64Url(new Uint8Array(assertion.rawId));
    return returnedId === state.auth.biometricCredentialId;
  }

  // Pluralization & Formatting
  function pluralizeRu(n, one, few, many) {
    const mod100 = Math.abs(n) % 100;
    const mod10 = mod100 % 10;
    if (mod100 > 10 && mod100 < 20) return many;
    if (mod10 > 1 && mod10 < 5) return few;
    if (mod10 === 1) return one;
    return many;
  }

  function formatDateRu(ts) {
    try {
      const date = new Date(ts);
      const now = new Date();
      const sameDay =
        date.getDate() === now.getDate() &&
        date.getMonth() === now.getMonth() &&
        date.getFullYear() === now.getFullYear();

      const timeStr = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      if (sameDay) return `Сегодня, ${timeStr}`;

      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      const isYesterday =
        date.getDate() === yesterday.getDate() &&
        date.getMonth() === yesterday.getMonth() &&
        date.getFullYear() === yesterday.getFullYear();
      if (isYesterday) return `Вчера, ${timeStr}`;

      const dateStr = date.toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'short',
        year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined
      });
      return `${dateStr}, ${timeStr}`;
    } catch {
      return '';
    }
  }

  // UI Helpers
  function showToast(message, duration = 2600) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, duration);
  }

  function showError(id, message) {
    const el = $(id);
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.textContent = message;
    el.hidden = false;
  }

  function showScreen(name) {
    $('setup-screen').hidden = name !== 'setup';
    $('lock-screen').hidden = name !== 'lock';
    $('main-screen').hidden = name !== 'main';
  }

  function openModal(id) {
    clearTimeout(toastTimer);
    $('toast').hidden = true;
    $(id).hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal(id) {
    $(id).hidden = true;
    const anyOpen = document.querySelector('.modal-backdrop:not([hidden])');
    if (!anyOpen) {
      document.body.style.overflow = '';
    }
  }

  function askConfirm({ title, message, okText = 'Удалить', cancelText = 'Отмена', isDanger = true }) {
    return new Promise((resolve) => {
      confirmResolver = resolve;
      $('confirm-title').textContent = title;
      $('confirm-message').textContent = message;
      const okBtn = $('confirm-ok');
      okBtn.textContent = okText;
      okBtn.className = isDanger ? 'btn btn-danger' : 'btn btn-primary';
      $('confirm-cancel').textContent = cancelText;
      openModal('confirm-modal');
    });
  }

  function resolveConfirm(result) {
    closeModal('confirm-modal');
    if (confirmResolver) {
      const fn = confirmResolver;
      confirmResolver = null;
      fn(result);
    }
  }

  function togglePasswordVisibility(inputId, btn) {
    const input = $(inputId);
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.setAttribute('aria-label', showing ? 'Показать пароль' : 'Скрыть пароль');
    btn.innerHTML = showing
      ? '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
      : '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>';
  }

  // Screen Rendering
  function enterSetupScreen() {
    isUnlocked = false;
    $('setup-biometric-row').hidden = !biometricSupported;
    $('setup-enable-biometric').checked = biometricSupported;
    showError('setup-error', '');
    $('setup-form').reset();
    $('setup-enable-biometric').checked = biometricSupported;
    showScreen('setup');
  }

  function enterLockScreen({ autoTryBiometric = false } = {}) {
    isUnlocked = false;
    closeAllModals();
    showError('unlock-error', '');
    $('unlock-password').value = '';
    const bioHint = $('biometric-hint');
    bioHint.hidden = true;
    bioHint.textContent = '';

    const canUseBio = Boolean(
      biometricSupported && state.auth && state.auth.biometricEnabled && state.auth.biometricCredentialId
    );
    $('biometric-unlock-block').hidden = !canUseBio;

    showScreen('lock');

    if (canUseBio && autoTryBiometric && !autoPromptedThisLock) {
      autoPromptedThisLock = true;
      setTimeout(() => {
        if (!isUnlocked && !$('lock-screen').hidden) {
          attemptBiometricUnlock({ silentCancel: true });
        }
      }, 280);
    }
  }

  function enterMainScreen() {
    isUnlocked = true;
    autoPromptedThisLock = false;
    failedAttempts = 0;
    lockoutUntil = 0;
    hiddenAt = null;
    showScreen('main');
    switchTab(activeTab);
    renderSeries();
    renderNotes();
  }

  function closeAllModals() {
    document.querySelectorAll('.modal-backdrop').forEach((m) => {
      m.hidden = true;
    });
    document.body.style.overflow = '';
  }

  async function attemptBiometricUnlock({ silentCancel = false } = {}) {
    const btn = $('btn-biometric-unlock');
    const hint = $('biometric-hint');
    btn.disabled = true;
    showError('unlock-error', '');
    hint.hidden = true;
    try {
      const ok = await verifyBiometric();
      if (ok) {
        enterMainScreen();
        return;
      }
      hint.textContent = 'Не удалось подтвердить отпечаток. Введите пароль.';
      hint.hidden = false;
    } catch (err) {
      if (!silentCancel || (err && err.name !== 'NotAllowedError')) {
        hint.textContent = 'Вход по отпечатку не выполнен. Используйте пароль ниже.';
        hint.hidden = false;
      }
    } finally {
      btn.disabled = false;
    }
  }

  // Tabs
  function switchTab(tab) {
    activeTab = tab === 'notes' ? 'notes' : 'series';
    const isSeries = activeTab === 'series';
    $('tab-series').hidden = !isSeries;
    $('tab-notes').hidden = isSeries;
    $('header-title').textContent = isSeries ? 'Сериалы' : 'Заметки';

    $('nav-series').classList.toggle('is-active', isSeries);
    $('nav-notes').classList.toggle('is-active', !isSeries);
    if (isSeries) {
      $('nav-series').setAttribute('aria-current', 'page');
      $('nav-notes').removeAttribute('aria-current');
    } else {
      $('nav-notes').setAttribute('aria-current', 'page');
      $('nav-series').removeAttribute('aria-current');
    }
  }

  // Series Rendering & CRUD
  function renderSeries() {
    const query = $('series-search').value.trim().toLowerCase();
    $('series-search-wrap').hidden = state.series.length < 5 && !query;
    $('series-search-clear').hidden = !query;

    const sorted = [...state.series].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const filtered = query
      ? sorted.filter((s) => (s.title || '').toLowerCase().includes(query))
      : sorted;

    const listEl = $('series-list');
    listEl.innerHTML = '';

    const countEl = $('series-count');
    if (state.series.length > 0) {
      countEl.hidden = false;
      if (query) {
        countEl.textContent = `Найдено: ${filtered.length}`;
      } else {
        const word = pluralizeRu(state.series.length, 'сериал', 'сериала', 'сериалов');
        countEl.textContent = `${state.series.length} ${word}`;
      }
    } else {
      countEl.hidden = true;
    }

    const emptyEl = $('series-empty');
    if (filtered.length === 0) {
      emptyEl.hidden = false;
      if (query) {
        $('series-empty-title').textContent = 'Ничего не найдено';
        $('series-empty-text').textContent = 'Попробуйте другое название или очистите поиск.';
      } else {
        $('series-empty-title').textContent = 'Пока нет сериалов';
        $('series-empty-text').textContent = 'Нажмите «Добавить сериал», чтобы запомнить сезон, серию и минуту остановки.';
      }
      return;
    }
    emptyEl.hidden = true;

    filtered.forEach((item) => {
      const card = document.createElement('article');
      card.className = 'series-card';

      const head = document.createElement('div');
      head.className = 'series-card-head';
      const title = document.createElement('h2');
      title.className = 'series-name';
      title.textContent = item.title;
      head.appendChild(title);

      const metrics = document.createElement('div');
      metrics.className = 'series-metrics';
      metrics.append(
        createMetricBox('Сезон', item.season),
        createMetricBox('Серия', item.episode),
        createMetricBox('Минута', item.minute)
      );

      const actions = document.createElement('div');
      actions.className = 'series-actions';

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'card-action-btn card-action-primary';
      nextBtn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg><span>1 серия</span>';
      nextBtn.setAttribute('aria-label', `Следующая серия: ${item.title}`);
      nextBtn.addEventListener('click', () => incrementEpisode(item.id));

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'card-action-btn card-action-secondary';
      editBtn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg><span>Изменить</span>';
      editBtn.setAttribute('aria-label', `Изменить ${item.title}`);
      editBtn.addEventListener('click', () => openSeriesModal(item.id));

      actions.append(nextBtn, editBtn);
      card.append(head, metrics, actions);
      listEl.appendChild(card);
    });
  }

  function createMetricBox(label, value) {
    const box = document.createElement('div');
    box.className = 'metric-box';
    const lbl = document.createElement('span');
    lbl.className = 'metric-label';
    lbl.textContent = label;
    const val = document.createElement('span');
    val.className = 'metric-value';
    val.textContent = String(value);
    box.append(lbl, val);
    return box;
  }

  function incrementEpisode(id) {
    const item = state.series.find((s) => s.id === id);
    if (!item) return;
    item.episode = Math.min(999, (parseInt(item.episode, 10) || 1) + 1);
    item.minute = 0;
    item.updatedAt = Date.now();
    saveState();
    renderSeries();
    showToast(`${item.title}: серия ${item.episode}`);
  }

  function openSeriesModal(id = null) {
    showError('series-form-error', '');
    if (id) {
      const item = state.series.find((s) => s.id === id);
      if (!item) return;
      $('series-modal-title').textContent = 'Изменить сериал';
      $('series-id').value = item.id;
      $('series-title').value = item.title;
      $('series-season').value = item.season;
      $('series-episode').value = item.episode;
      $('series-minute').value = item.minute;
      $('btn-delete-series').hidden = false;
    } else {
      $('series-modal-title').textContent = 'Новый сериал';
      $('series-id').value = '';
      $('series-title').value = '';
      $('series-season').value = 1;
      $('series-episode').value = 1;
      $('series-minute').value = 0;
      $('btn-delete-series').hidden = true;
    }
    openModal('series-modal');
    if (!id) {
      setTimeout(() => $('series-title').focus(), 120);
    }
  }

  function clampInt(raw, min, max, fallback) {
    const num = parseInt(raw, 10);
    if (Number.isNaN(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  // Notes Rendering & CRUD
  function renderNotes() {
    const query = $('notes-search').value.trim().toLowerCase();
    $('notes-search-clear').hidden = !query;

    const sorted = [...state.notes].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const filtered = query
      ? sorted.filter((n) => {
          const t = (n.title || '').toLowerCase();
          const c = (n.content || '').toLowerCase();
          return t.includes(query) || c.includes(query);
        })
      : sorted;

    const listEl = $('notes-list');
    listEl.innerHTML = '';

    const countEl = $('notes-count');
    if (state.notes.length > 0) {
      countEl.hidden = false;
      if (query) {
        countEl.textContent = `Найдено: ${filtered.length}`;
      } else {
        const word = pluralizeRu(state.notes.length, 'заметка', 'заметки', 'заметок');
        countEl.textContent = `${state.notes.length} ${word}`;
      }
    } else {
      countEl.hidden = true;
    }

    const emptyEl = $('notes-empty');
    if (filtered.length === 0) {
      emptyEl.hidden = false;
      if (query) {
        $('notes-empty-title').textContent = 'Ничего не найдено';
        $('notes-empty-text').textContent = 'Попробуйте другое слово или очистите строку поиска.';
      } else {
        $('notes-empty-title').textContent = 'Пока нет заметок';
        $('notes-empty-text').textContent = 'Запишите важную мысль, список покупок или идею — она всегда будет под рукой.';
      }
      return;
    }
    emptyEl.hidden = true;

    filtered.forEach((note) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'note-card';
      card.addEventListener('click', () => openNoteModal(note.id));

      const rawTitle = (note.title || '').trim();
      const rawContent = (note.content || '').trim();
      const lines = rawContent.split('\n').map((l) => l.trim()).filter(Boolean);

      const titleEl = document.createElement('h2');
      titleEl.className = 'note-title';
      titleEl.textContent = rawTitle || lines[0] || 'Без названия';
      card.appendChild(titleEl);

      const previewText = rawTitle ? rawContent : lines.slice(1).join('\n');
      if (previewText) {
        const previewEl = document.createElement('p');
        previewEl.className = 'note-preview';
        previewEl.textContent = previewText;
        card.appendChild(previewEl);
      }

      const dateEl = document.createElement('span');
      dateEl.className = 'note-date';
      dateEl.textContent = formatDateRu(note.updatedAt);
      card.appendChild(dateEl);

      listEl.appendChild(card);
    });
  }

  function openNoteModal(id = null) {
    showError('note-form-error', '');
    if (id) {
      const note = state.notes.find((n) => n.id === id);
      if (!note) return;
      $('note-modal-title').textContent = 'Заметка';
      $('note-id').value = note.id;
      $('note-title').value = note.title || '';
      $('note-content').value = note.content || '';
      $('btn-delete-note').hidden = false;
    } else {
      $('note-modal-title').textContent = 'Новая заметка';
      $('note-id').value = '';
      $('note-title').value = '';
      $('note-content').value = '';
      $('btn-delete-note').hidden = true;
    }
    openModal('note-modal');
    if (!id) {
      setTimeout(() => $('note-title').focus(), 120);
    }
  }

  // Settings
  function updateSettingsUI() {
    const statusEl = $('settings-biometric-status');
    const toggleBtn = $('btn-toggle-biometric');

    if (!biometricSupported) {
      statusEl.textContent = 'На этом устройстве или в браузере недоступно';
      toggleBtn.hidden = true;
    } else {
      toggleBtn.hidden = false;
      const enabled = Boolean(state.auth && state.auth.biometricEnabled && state.auth.biometricCredentialId);
      statusEl.textContent = enabled ? 'Включён' : 'Выключен';
      toggleBtn.textContent = enabled ? 'Выключить' : 'Включить';
    }

    const autoLockValue = state.auth && typeof state.auth.autoLockMs === 'number'
      ? String(state.auth.autoLockMs)
      : '30000';
    $('settings-autolock').value = autoLockValue;

    $('btn-install-app').hidden = !deferredInstallPrompt;

    const offlineEl = $('settings-offline-status');
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      offlineEl.textContent = 'Готово — приложение откроется и без сети';
    } else if ('serviceWorker' in navigator) {
      offlineEl.textContent = navigator.onLine ? 'Кэшируется при первом открытии…' : 'Работает без интернета';
    } else {
      offlineEl.textContent = 'Браузер не поддерживает офлайн-режим';
    }
  }

  function exportBackup() {
    const payload = {
      app: 'Мой блокнот',
      version: 1,
      exportedAt: new Date().toISOString(),
      series: state.series,
      notes: state.notes
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const datePart = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `moy-bloknot-backup-${datePart}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Копия сохранена в файл');
  }

  async function importBackupFile(file) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || (!Array.isArray(parsed.series) && !Array.isArray(parsed.notes))) {
        showToast('Это не файл копии «Моего блокнота»');
        return;
      }
      const seriesCount = Array.isArray(parsed.series) ? parsed.series.length : 0;
      const notesCount = Array.isArray(parsed.notes) ? parsed.notes.length : 0;
      const ok = await askConfirm({
        title: 'Восстановить копию?',
        message: `В файле: ${seriesCount} ${pluralizeRu(seriesCount, 'сериал', 'сериала', 'сериалов')} и ${notesCount} ${pluralizeRu(notesCount, 'заметка', 'заметки', 'заметок')}. Текущие записи будут заменены данными из файла. Пароль останется прежним.`,
        okText: 'Восстановить',
        cancelText: 'Отмена',
        isDanger: false
      });
      if (!ok) return;

      state.series = (parsed.series || []).map((s) => ({
        id: typeof s.id === 'string' ? s.id : createId(),
        title: String(s.title || 'Без названия').slice(0, 120),
        season: clampInt(s.season, 1, 99, 1),
        episode: clampInt(s.episode, 1, 999, 1),
        minute: clampInt(s.minute, 0, 999, 0),
        updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now()
      }));

      state.notes = (parsed.notes || []).map((n) => ({
        id: typeof n.id === 'string' ? n.id : createId(),
        title: String(n.title || '').slice(0, 160),
        content: String(n.content || ''),
        updatedAt: typeof n.updatedAt === 'number' ? n.updatedAt : Date.now()
      }));

      saveState();
      renderSeries();
      renderNotes();
      showToast('Записи восстановлены');
    } catch {
      showToast('Не удалось прочитать файл копии');
    }
  }

  // Connectivity indicator
  function updateOnlineStatus() {
    $('offline-badge').hidden = navigator.onLine;
  }

  // Service worker registration
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { scope: './' })
        .then(() => updateSettingsUI())
        .catch(() => {});
    });
  }

  // Bind all event handlers
  function bindEvents() {
    // Password show/hide toggles
    document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
      btn.addEventListener('click', () => {
        togglePasswordVisibility(btn.dataset.togglePassword, btn);
      });
    });

    // Modal close buttons and backdrop clicks
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target !== backdrop) return;
        if (backdrop.id === 'confirm-modal') {
          resolveConfirm(false);
        } else {
          closeModal(backdrop.id);
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('confirm-modal').hidden) {
        resolveConfirm(false);
        return;
      }
      const open = [...document.querySelectorAll('.modal-backdrop:not([hidden])')];
      if (open.length) {
        closeModal(open[open.length - 1].id);
      }
    });

    // Confirm dialog buttons
    $('confirm-cancel').addEventListener('click', () => resolveConfirm(false));
    $('confirm-ok').addEventListener('click', () => resolveConfirm(true));

    // Setup form
    $('setup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showError('setup-error', '');
      const pass = $('setup-password').value;
      const confirmPass = $('setup-password-confirm').value;

      if (pass.length < 4) {
        showError('setup-error', 'Пароль должен быть не короче 4 символов.');
        return;
      }
      if (pass !== confirmPass) {
        showError('setup-error', 'Пароли не совпадают. Проверьте оба поля.');
        return;
      }

      const submitBtn = $('setup-form').querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        const salt = bytesToBase64(randomBytes(16));
        const derived = await hashPassword(pass, salt);
        state.auth = {
          salt,
          hash: derived.hash,
          algo: derived.algo,
          iterations: derived.iterations,
          biometricCredentialId: null,
          biometricEnabled: false,
          autoLockMs: 30000
        };

        const wantBio = biometricSupported && $('setup-enable-biometric').checked;
        if (wantBio) {
          try {
            const credId = await registerBiometric();
            state.auth.biometricCredentialId = credId;
            state.auth.biometricEnabled = true;
          } catch {
            state.auth.biometricCredentialId = null;
            state.auth.biometricEnabled = false;
            saveState();
            enterMainScreen();
            showToast('Готово! Отпечаток можно включить позже в настройках.', 3800);
            return;
          }
        }

        saveState();
        enterMainScreen();
        showToast('Блокнот готов к работе!');
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Unlock screen
    $('btn-biometric-unlock').addEventListener('click', () => {
      attemptBiometricUnlock({ silentCancel: false });
    });

    $('unlock-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showError('unlock-error', '');

      const now = Date.now();
      if (now < lockoutUntil) {
        const secs = Math.ceil((lockoutUntil - now) / 1000);
        showError('unlock-error', `Подождите ${secs} сек. перед следующей попыткой.`);
        return;
      }

      const pass = $('unlock-password').value;
      if (!pass) {
        showError('unlock-error', 'Введите пароль.');
        return;
      }

      const btn = $('btn-password-unlock');
      btn.disabled = true;
      try {
        const ok = await verifyPassword(pass);
        if (ok) {
          enterMainScreen();
        } else {
          failedAttempts += 1;
          if (failedAttempts >= MAX_FAILED_ATTEMPTS) {
            lockoutUntil = Date.now() + LOCKOUT_MS;
            failedAttempts = 0;
            showError('unlock-error', 'Слишком много попыток. Подождите 5 секунд.');
          } else {
            showError('unlock-error', 'Неверный пароль. Попробуйте ещё раз.');
          }
          $('unlock-password').select();
        }
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-forgot-password').addEventListener('click', async () => {
      const ok = await askConfirm({
        title: 'Сбросить блокнот?',
        message: 'Все данные хранятся только на вашем телефоне, поэтому пароль нельзя восстановить. Если сбросить блокнот, все сериалы и заметки удалятся, и вы зададите новый пароль.',
        okText: 'Удалить всё и сбросить',
        cancelText: 'Оставить как есть',
        isDanger: true
      });
      if (!ok) return;
      const doubleOk = await askConfirm({
        title: 'Вы уверены?',
        message: 'Записи нельзя будет вернуть (если вы раньше не сохраняли копию в файл).',
        okText: 'Да, сбросить',
        cancelText: 'Отмена',
        isDanger: true
      });
      if (!doubleOk) return;
      localStorage.removeItem(STORAGE_KEY);
      state = DEFAULT_DATA();
      enterSetupScreen();
      showToast('Блокнот сброшен');
    });

    // Header & Bottom Nav
    $('nav-series').addEventListener('click', () => switchTab('series'));
    $('nav-notes').addEventListener('click', () => switchTab('notes'));
    $('btn-lock-now').addEventListener('click', () => {
      autoPromptedThisLock = true;
      enterLockScreen({ autoTryBiometric: false });
    });
    $('btn-open-settings').addEventListener('click', () => {
      updateSettingsUI();
      openModal('settings-modal');
    });

    // Series actions
    $('btn-add-series').addEventListener('click', () => openSeriesModal(null));
    $('series-search').addEventListener('input', renderSeries);
    $('series-search-clear').addEventListener('click', () => {
      $('series-search').value = '';
      renderSeries();
      $('series-search').focus();
    });

    document.querySelectorAll('[data-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $(btn.dataset.step);
        const delta = parseInt(btn.dataset.delta, 10) || 0;
        const min = parseInt(input.min, 10);
        const max = parseInt(input.max, 10);
        const current = parseInt(input.value, 10);
        const base = Number.isNaN(current) ? min : current;
        input.value = String(Math.min(max, Math.max(min, base + delta)));
      });
    });

    $('series-form').addEventListener('submit', (e) => {
      e.preventDefault();
      showError('series-form-error', '');
      const title = $('series-title').value.trim();
      if (!title) {
        showError('series-form-error', 'Введите название сериала.');
        $('series-title').focus();
        return;
      }

      const id = $('series-id').value;
      const season = clampInt($('series-season').value, 1, 99, 1);
      const episode = clampInt($('series-episode').value, 1, 999, 1);
      const minute = clampInt($('series-minute').value, 0, 999, 0);

      if (id) {
        const existing = state.series.find((s) => s.id === id);
        if (existing) {
          existing.title = title;
          existing.season = season;
          existing.episode = episode;
          existing.minute = minute;
          existing.updatedAt = Date.now();
        }
        showToast('Изменения сохранены');
      } else {
        state.series.unshift({
          id: createId(),
          title,
          season,
          episode,
          minute,
          updatedAt: Date.now()
        });
        showToast('Сериал добавлен');
      }

      saveState();
      renderSeries();
      closeModal('series-modal');
    });

    $('btn-delete-series').addEventListener('click', async () => {
      const id = $('series-id').value;
      const item = state.series.find((s) => s.id === id);
      if (!item) return;
      const ok = await askConfirm({
        title: 'Удалить сериал?',
        message: `«${item.title}» будет удалён из списка.`,
        okText: 'Удалить',
        cancelText: 'Отмена',
        isDanger: true
      });
      if (!ok) return;
      state.series = state.series.filter((s) => s.id !== id);
      saveState();
      renderSeries();
      closeModal('series-modal');
      showToast('Сериал удалён');
    });

    // Notes actions
    $('btn-add-note').addEventListener('click', () => openNoteModal(null));
    $('notes-search').addEventListener('input', renderNotes);
    $('notes-search-clear').addEventListener('click', () => {
      $('notes-search').value = '';
      renderNotes();
      $('notes-search').focus();
    });

    $('note-form').addEventListener('submit', (e) => {
      e.preventDefault();
      showError('note-form-error', '');
      const title = $('note-title').value.trim();
      const content = $('note-content').value.trim();

      if (!title && !content) {
        showError('note-form-error', 'Напишите заголовок или текст заметки.');
        $('note-content').focus();
        return;
      }

      const id = $('note-id').value;
      if (id) {
        const existing = state.notes.find((n) => n.id === id);
        if (existing) {
          existing.title = title;
          existing.content = content;
          existing.updatedAt = Date.now();
        }
        showToast('Заметка сохранена');
      } else {
        state.notes.unshift({
          id: createId(),
          title,
          content,
          updatedAt: Date.now()
        });
        showToast('Заметка создана');
      }

      saveState();
      renderNotes();
      closeModal('note-modal');
    });

    $('btn-delete-note').addEventListener('click', async () => {
      const id = $('note-id').value;
      const note = state.notes.find((n) => n.id === id);
      if (!note) return;
      const ok = await askConfirm({
        title: 'Удалить заметку?',
        message: 'Эта заметка будет удалена без возможности возврата.',
        okText: 'Удалить',
        cancelText: 'Отмена',
        isDanger: true
      });
      if (!ok) return;
      state.notes = state.notes.filter((n) => n.id !== id);
      saveState();
      renderNotes();
      closeModal('note-modal');
      showToast('Заметка удалена');
    });

    // Settings actions
    $('btn-toggle-biometric').addEventListener('click', async () => {
      if (!state.auth) return;
      const isEnabled = Boolean(state.auth.biometricEnabled && state.auth.biometricCredentialId);
      if (isEnabled) {
        state.auth.biometricEnabled = false;
        state.auth.biometricCredentialId = null;
        saveState();
        updateSettingsUI();
        showToast('Вход по отпечатку выключен');
        return;
      }
      try {
        const credId = await registerBiometric();
        state.auth.biometricCredentialId = credId;
        state.auth.biometricEnabled = true;
        saveState();
        updateSettingsUI();
        showToast('Вход по отпечатку включён');
      } catch {
        showToast('Не удалось подключить отпечаток. Попробуйте ещё раз.');
      }
    });

    $('settings-autolock').addEventListener('change', (e) => {
      if (!state.auth) return;
      state.auth.autoLockMs = parseInt(e.target.value, 10);
      saveState();
      showToast('Настройка сохранена');
    });

    $('btn-open-change-password').addEventListener('click', () => {
      showError('change-password-error', '');
      $('change-password-form').reset();
      openModal('password-modal');
    });

    $('change-password-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showError('change-password-error', '');
      const oldPass = $('old-password').value;
      const newPass = $('new-password').value;
      const confirmPass = $('new-password-confirm').value;

      const validOld = await verifyPassword(oldPass);
      if (!validOld) {
        showError('change-password-error', 'Текущий пароль указан неверно.');
        return;
      }
      if (newPass.length < 4) {
        showError('change-password-error', 'Новый пароль должен быть не короче 4 символов.');
        return;
      }
      if (newPass !== confirmPass) {
        showError('change-password-error', 'Новые пароли не совпадают.');
        return;
      }

      const salt = bytesToBase64(randomBytes(16));
      const derived = await hashPassword(newPass, salt);
      state.auth.salt = salt;
      state.auth.hash = derived.hash;
      state.auth.algo = derived.algo;
      state.auth.iterations = derived.iterations;
      saveState();
      closeModal('password-modal');
      showToast('Пароль обновлён');
    });

    $('btn-export-backup').addEventListener('click', exportBackup);
    $('btn-import-backup').addEventListener('click', () => {
      $('import-file-input').value = '';
      $('import-file-input').click();
    });
    $('import-file-input').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importBackupFile(file);
    });

    $('btn-install-app').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      try {
        await deferredInstallPrompt.userChoice;
      } catch {}
      deferredInstallPrompt = null;
      updateSettingsUI();
    });

    $('btn-settings-lock-now').addEventListener('click', () => {
      autoPromptedThisLock = true;
      enterLockScreen({ autoTryBiometric: false });
    });

    // Auto-lock when app goes to background
    document.addEventListener('visibilitychange', () => {
      if (!state.auth) return;
      const delay = typeof state.auth.autoLockMs === 'number' ? state.auth.autoLockMs : 30000;
      if (document.hidden) {
        hiddenAt = Date.now();
        if (delay === 0 && isUnlocked) {
          enterLockScreen({ autoTryBiometric: false });
        }
      } else if (isUnlocked && delay >= 0 && hiddenAt !== null) {
        if (Date.now() - hiddenAt >= delay) {
          enterLockScreen({ autoTryBiometric: true });
        }
        hiddenAt = null;
      }
    });

    // Online/offline listeners
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);

    // PWA install prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      updateSettingsUI();
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      updateSettingsUI();
      showToast('Приложение установлено на экран');
    });
  }

  async function init() {
    bindEvents();
    updateOnlineStatus();
    registerServiceWorker();
    biometricSupported = await checkBiometricSupport();

    if (!state.auth) {
      enterSetupScreen();
    } else {
      enterLockScreen({ autoTryBiometric: true });
    }
  }

  init();
})();
