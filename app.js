(() => {
  'use strict';

  /* ================= CONSTANTS & STATE ================= */
  const STORAGE_KEY_V2 = 'mangaLibraryMobileV2';
  const STORAGE_KEY_V1 = 'mangaLibraryMobileV1';
  const SETTINGS_KEY = 'mangaCollectSettingsV2';
  const AUTH_STORAGE_KEY = 'mangaCollectAuthV1';

  const SUPABASE_URL = 'https://mefqxhibggkktgnovkda.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_EwOp-6wj83yPuAFzAMwlUA_3SdUTyfQ';
  const DEFAULT_BACKEND_URL = 'http://localhost:3001';
  const EDITIONS = ['Standard', 'Prestige', 'Deluxe', 'Perfect', 'Double', 'Coffret', 'Collector', 'Grand format', 'Intégrale'];

  let library = [];
  let settings = {
    viewMode: 'list',
    amoled: false,
    defaultPrice: 7.20,
    sortBy: 'recent',
    filter: 'all',
    targetOccazPrice: '',
    backendUrl: DEFAULT_BACKEND_URL,
    lastBackup: null
  };

  let authSession = null;
  let offlineBypass = false;
  let syncTimer = null;
  let isSyncing = false;

  let activeModalId = null;
  let activeModalFilter = 'all';
  let addSearchTimer = null;
  let pendingAddRequest = 0;
  const activeCoverFetches = new Set();

  let scannerMode = 'add';
  let videoStream = null;
  let scanLoopActive = false;
  let html5QrInstance = null;
  let torchOn = false;
  let scannerBusy = false;

  /* ================= HELPERS ================= */
  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (/^https?:\/\//i.test(trimmed) || /^data:image\//i.test(trimmed)) return trimmed;
    return '';
  }

  function cacheBustedUrl(url, versionTs) {
    const clean = safeUrl(url);
    if (!clean || clean.startsWith('data:image/')) return clean;
    if (!versionTs) return clean;
    const sep = clean.includes('?') ? '&' : '?';
    return `${clean}${sep}v=${encodeURIComponent(String(versionTs))}`;
  }

  function parseDecimal(val) {
    if (val === null || val === undefined) return null;
    const s = String(val).trim().replace(/€/g, '').replace(/\s/g, '').replace(',', '.');
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? Math.max(0, Math.round(n * 100) / 100) : null;
  }

  function formatEuro(n) {
    const val = Number.isFinite(n) ? n : 0;
    return val.toFixed(2).replace('.', ',') + ' €';
  }

  function formatCompactEuro(n) {
    const val = Number.isFinite(n) ? n : 0;
    return val.toFixed(2).replace('.', ',') + '€';
  }

  function formatPriceInput(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '';
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ',');
  }

  function formatRanges(nums) {
    if (!nums || !nums.length) return [];
    const sorted = [...new Set(nums)].sort((a, b) => a - b);
    const out = [];
    let start = sorted[0], end = start;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === end + 1) end = sorted[i];
      else { out.push(start === end ? `T.${start}` : `T.${start}-${end}`); start = end = sorted[i]; }
    }
    out.push(start === end ? `T.${start}` : `T.${start}-${end}`);
    return out;
  }

  function parseVolumeRanges(str) {
    const nums = new Set();
    const cleaned = String(str || '').replace(/[tT]\.?/g, ' ');
    cleaned.split(/[,;\s/]+/).forEach((part) => {
      if (!part) return;
      const range = part.match(/^(\d+)\s*[-–—à]\s*(\d+)$/);
      if (range) {
        let a = parseInt(range[1], 10), b = parseInt(range[2], 10);
        if (a > b) [a, b] = [b, a];
        for (let i = Math.max(1, a); i <= Math.min(300, b); i++) nums.add(i);
      } else if (/^\d+$/.test(part)) {
        const n = parseInt(part, 10);
        if (n >= 1 && n <= 300) nums.add(n);
      }
    });
    return [...nums].sort((a, b) => a - b);
  }

  function getTodayLabel() {
    const d = new Date();
    return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function placeholderCover(title) {
    const letter = escapeHtml((title || '?').trim().charAt(0).toUpperCase() || '?');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#1c1c26"/><text x="60" y="102" font-family="sans-serif" font-size="56" font-weight="800" fill="#ff5252" text-anchor="middle">${letter}</text></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function getBackendUrl() {
    return String(settings.backendUrl || DEFAULT_BACKEND_URL).trim().replace(/\/+$/, '') || DEFAULT_BACKEND_URL;
  }

  function getSupabaseAccessToken() {
    if (authSession?.access_token) return authSession.access_token;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.includes('auth-token')) continue;
        const parsed = JSON.parse(localStorage.getItem(k) || 'null');
        const token = parsed?.access_token || parsed?.currentSession?.access_token;
        if (token) return token;
      }
    } catch (_) {}
    return '';
  }

  /* ================= AUTH SUPABASE ================= */
  function loadAuthSession() {
    try {
      authSession = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || 'null');
    } catch (_) {
      authSession = null;
    }
    updateAuthUI();
  }

  function saveAuthSession(session) {
    authSession = session || null;
    if (authSession) offlineBypass = false;
    try {
      if (authSession) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(authSession));
      else localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch (_) {}
    updateAuthUI();
  }

  function updateAuthUI() {
    const loggedIn = Boolean(authSession?.access_token);
    $('authLoggedOutFields')?.classList.toggle('hidden', loggedIn);
    $('authLoggedInBar')?.classList.toggle('hidden', !loggedIn);
    if ($('authUserLabel')) {
      $('authUserLabel').textContent = loggedIn ? `Connecté : ${authSession.user?.email || 'Compte'}` : '';
    }
    if ($('backendUrlInput')) $('backendUrlInput').value = getBackendUrl();
    if ($('gateBackendUrl')) $('gateBackendUrl').value = getBackendUrl();

    const locked = !loggedIn && !offlineBypass;
    $('authGate')?.classList.toggle('hidden', !locked);
    document.body.classList.toggle('auth-locked', locked);
  }

  async function refreshSessionIfNeeded() {
    if (!authSession?.refresh_token) return authSession?.access_token || '';
    const nowSec = Math.floor(Date.now() / 1000);
    if (authSession.expires_at && authSession.expires_at - nowSec > 60) {
      return authSession.access_token;
    }
    try {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: authSession.refresh_token })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.access_token) {
        saveAuthSession({
          access_token: data.access_token,
          refresh_token: data.refresh_token || authSession.refresh_token,
          expires_at: data.expires_at,
          user: data.user || authSession.user
        });
        return data.access_token;
      }
    } catch (_) {}
    return authSession.access_token || '';
  }

  async function signInWithEmail(email, password) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.msg || 'Connexion refusée');
    }
    saveAuthSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at,
      user: data.user
    });
    showToast('Connecté', 'success');
    await pullCollectionFromBackend();
  }

  async function signUpWithEmail(email, password) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error_description || data.msg || 'Inscription impossible');
    }
    if (data.access_token) {
      saveAuthSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: data.expires_at,
        user: data.user
      });
      showToast('Compte créé et connecté', 'success');
      await pushCollectionToBackend();
    } else {
      showToast('Compte créé : vérifie tes emails', 'info');
    }
  }

  /* ================= BACKEND SYNC (/api/library) ================= */
  async function syncCatalogCoversForLibrary({ silent = true, force = true } = {}) {
    if (!library.length) return 0;
    let totalUpdated = 0;

    for (const manga of library) {
      const res = await fetchVolumeCoversForManga(manga, {
        force,
        silent: true,
        onlyLockedCatalog: false
      });
      totalUpdated += Number(res?.updated || 0);
    }

    if (totalUpdated > 0) {
      try { localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(library)); } catch (_) {}
      refreshAll();
      if (!silent) {
        showToast(`${totalUpdated} jaquette(s) synchronisée(s)`, 'success');
      }
    }
    return totalUpdated;
  }

  async function pullCollectionFromBackend() {
    const token = await refreshSessionIfNeeded();
    if (!token) return;
    isSyncing = true;
    let updatedCount = 0;
    try {
      const res = await fetch(`${getBackendUrl()}/api/library`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const remoteLib = Array.isArray(data.library)
        ? data.library
        : (Array.isArray(data.collection) ? data.collection : null);

      if (remoteLib) {
        const normalizedRemote = remoteLib.map((m) => normalizeManga(m, false));
        const { mergedLibrary } = mergeLibrariesAntiDuplicate(library, normalizedRemote);
        library = mergedLibrary;
        isSyncing = false;
        updatedCount = await syncCatalogCoversForLibrary({ silent: true, force: true }).catch(() => 0);
        try { localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(library)); } catch (_) {}
        refreshAll();
        showToast(`Bibliothèque synchronisée (${library.length} séries)`, 'success');
        if (updatedCount > 0) {
          await pushCollectionToBackend();
        }
      } else if (library.length > 0) {
        isSyncing = false;
        await pushCollectionToBackend();
      }
    } catch (_) {
    } finally {
      isSyncing = false;
    }
  }

  async function pushCollectionToBackend() {
    const token = await refreshSessionIfNeeded();
    if (!token || isSyncing) return;
    isSyncing = true;
    try {
      await fetch(`${getBackendUrl()}/api/library`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ library })
      });
    } catch (_) {
    } finally {
      isSyncing = false;
    }
  }

  function scheduleBackendSync() {
    if (!getSupabaseAccessToken()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { pushCollectionToBackend(); }, 600);
  }

  /* ================= NORMALIZATION / MIGRATION ================= */
  function normalizeVolume(v, defaultPrice, defaultCover, isV1Migration = false) {
    const num = Math.max(1, parseInt(v?.number, 10) || 1);
    const owned = Boolean(v?.owned);
    const retail = parseDecimal(v?.retailPrice);
    let paid = parseDecimal(v?.paidPrice);

    if (isV1Migration && paid === 0) paid = null;
    if (!owned && paid === 0 && v?.paidPriceExplicit !== true) paid = null;

    const volCover = safeUrl(v?.cover) || '';
    const coverLocked = Boolean(v?.coverLocked) || (Boolean(v?.isbn13) && Boolean(volCover) && !v?.pendingCoverReview);

    return {
      number: num,
      isbn13: String(v?.isbn13 || '').replace(/\D/g, ''),
      owned,
      read: Boolean(v?.read),
      sealed: Boolean(v?.sealed),
      lentTo: typeof v?.lentTo === 'string' ? v.lentTo.trim() : '',
      cover: volCover || (owned ? safeUrl(defaultCover) : '') || '',
      coverLocked,
      pendingCoverReview: Boolean(v?.pendingCoverReview),
      retailPrice: retail !== null ? retail : (defaultPrice ?? settings.defaultPrice),
      paidPrice: paid,
      paidPriceExplicit: paid === 0 ? true : Boolean(v?.paidPriceExplicit)
    };
  }

  function normalizeManga(m, isV1Migration = false) {
    const defPrice = parseDecimal(m?.defaultPrice);
    const basePrice = defPrice !== null ? defPrice : settings.defaultPrice;
    const cover = safeUrl(m?.cover);
    const rawVols = Array.isArray(m?.volumes) ? m.volumes : [];

    const byNum = new Map();
    rawVols.forEach((v) => {
      const nv = normalizeVolume(v, basePrice, cover, isV1Migration);
      byNum.set(nv.number, nv);
    });

    const maxVolNum = byNum.size ? Math.max(...byNum.keys()) : 1;
    const totalVolumes = Math.max(1, parseInt(m?.totalVolumes, 10) || maxVolNum || 1);

    for (let i = 1; i <= totalVolumes; i++) {
      if (!byNum.has(i)) {
        byNum.set(i, normalizeVolume({ number: i, owned: false, cover: '', retailPrice: basePrice, paidPrice: null }, basePrice, '', false));
      }
    }

    const volumes = [...byNum.values()].sort((a, b) => a.number - b.number);
    return {
      id: String(m?.id || ('manual_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6))),
      title: String(m?.title || 'Sans titre').trim(),
      searchTitle: String(m?.searchTitle || m?.title || '').trim(),
      cover,
      totalVolumes,
      defaultPrice: basePrice,
      edition: EDITIONS.includes(m?.edition) ? m.edition : (m?.edition || 'Standard'),
      pubStatus: ['RELEASING', 'FINISHED', 'HIATUS', 'ONE_SHOT'].includes(m?.pubStatus) ? m.pubStatus : '',
      notes: typeof m?.notes === 'string' ? m.notes : '',
      lastCoverFetchStatus: typeof m?.lastCoverFetchStatus === 'string' ? m.lastCoverFetchStatus : '',
      addedAt: Number(m?.addedAt) || Date.now(),
      updatedAt: Number(m?.updatedAt) || Date.now(),
      volumes
    };
  }

  function getMangaStats(manga) {
    const target = Math.max(1, manga.totalVolumes || 1);
    const visibleVols = manga.volumes.filter((v) => v.number <= target || v.owned);
    const ownedVols = visibleVols.filter((v) => v.owned);
    const ownedCount = ownedVols.length;

    let retailAllOwned = 0;
    let retailPricedOwned = 0;
    let paidSum = 0;
    let pricedCount = 0;
    let readCount = 0;
    let sealedCount = 0;
    let lentCount = 0;

    ownedVols.forEach((v) => {
      const r = Number.isFinite(v.retailPrice) ? v.retailPrice : (manga.defaultPrice || 0);
      retailAllOwned += r;
      if (v.paidPrice !== null && v.paidPrice !== undefined && Number.isFinite(v.paidPrice)) {
        retailPricedOwned += r;
        paidSum += v.paidPrice;
        pricedCount++;
      }
      if (v.read) readCount++;
      if (v.sealed) sealedCount++;
      if (v.lentTo) lentCount++;
    });

    const missing = [];
    for (let i = 1; i <= target; i++) {
      const v = manga.volumes.find((x) => x.number === i);
      if (!v || !v.owned) missing.push(i);
    }

    const savings = retailPricedOwned - paidSum;
    const savingsPct = retailPricedOwned > 0 ? Math.round((Math.abs(savings) / retailPricedOwned) * 100) : 0;
    const unpricedCount = ownedCount - pricedCount;
    const isComplete = missing.length === 0 && target > 0;
    const progress = target > 0 ? Math.min(100, (ownedCount / target) * 100) : 0;

    return {
      target, visibleVols, ownedVols, ownedCount,
      missing, missingCount: missing.length,
      retailAllOwned, retailPricedOwned, paidSum, pricedCount, unpricedCount,
      savings, savingsPct, isComplete, progress,
      readCount, sealedCount, lentCount
    };
  }

  function formatSavingsText(savings, savingsPct, pricedCount) {
    if (pricedCount === 0) return { text: 'Prix payé non saisi', cls: 'c-muted' };
    if (savings > 0.004) return { text: `Éco -${formatEuro(savings)} (-${savingsPct}%)`, cls: 'c-green' };
    if (savings < -0.004) return { text: `Surcoût +${formatEuro(Math.abs(savings))} (+${savingsPct}%)`, cls: 'c-red' };
    return { text: 'Éco 0,00 € (0%)', cls: 'c-muted' };
  }

  /* ================= STORAGE ================= */
  const VALID_FILTERS = ['all', 'incomplete', 'complete', 'releasing', 'unread', 'lent'];

  function loadState() {
    try {
      const savedSettings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (savedSettings && typeof savedSettings === 'object') {
        settings = { ...settings, ...savedSettings };
      }
    } catch (_) {}

    if (!VALID_FILTERS.includes(settings.filter)) {
      settings.filter = 'all';
    }

    let loaded = null;
    let fromV1 = false;
    try {
      const v2Raw = localStorage.getItem(STORAGE_KEY_V2);
      if (v2Raw) {
        const parsed = JSON.parse(v2Raw);
        if (Array.isArray(parsed)) loaded = parsed;
      }
      if (!loaded) {
        const v1Raw = localStorage.getItem(STORAGE_KEY_V1);
        if (v1Raw) {
          const parsed = JSON.parse(v1Raw);
          if (Array.isArray(parsed)) { loaded = parsed; fromV1 = true; }
        }
      }
    } catch (_) {
      showToast('Erreur lecture stockage local', 'error');
    }

    library = mergeLibrariesAntiDuplicate([], loaded || []).mergedLibrary;
    if (fromV1 && library.length > 0) {
      saveLibrary();
      showToast(`Collection v1 migrée (${library.length} séries)`, 'success');
    }
    applySettingsUI();
  }

  function saveLibrary() {
    try {
      localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(library));
    } catch (_) {
      showToast('Stockage plein : exporte une sauvegarde JSON !', 'error');
    }
    scheduleBackendSync();
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_) {}
  }

  function applySettingsUI() {
    document.body.classList.toggle('amoled', Boolean(settings.amoled));
    const metaTheme = $('metaThemeColor');
    if (metaTheme) metaTheme.setAttribute('content', settings.amoled ? '#000000' : '#07070b');
    $('toggleAmoled').checked = Boolean(settings.amoled);
    $('globalDefaultPrice').value = formatPriceInput(settings.defaultPrice);
    if ($('backendUrlInput')) $('backendUrlInput').value = getBackendUrl();
    if ($('gateBackendUrl')) $('gateBackendUrl').value = getBackendUrl();
    $('libSort').value = settings.sortBy || 'recent';
    $('wishTargetPrice').value = settings.targetOccazPrice || '';
    updateViewToggleIcon();
    document.querySelectorAll('#libFilterChips .chip').forEach((c) => {
      c.classList.toggle('active', c.dataset.filter === settings.filter);
    });
    updateBackupLabel();
  }

  function updateViewToggleIcon() {
    const btn = $('btnViewToggle');
    if (settings.viewMode === 'grid') {
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg>';
    } else {
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
    }
  }

  function updateBackupLabel() {
    $('lastBackupLabel').textContent = settings.lastBackup ? `Dernière : ${settings.lastBackup}` : 'Aucune sauvegarde';
  }

  /* ================= TOAST & DIALOGS ================= */
  function showToast(message, type = 'info', undoCallback = null) {
    const stack = $('toastStack');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    const span = document.createElement('span');
    span.textContent = message;
    el.appendChild(span);

    let timer;
    if (undoCallback) {
      const btn = document.createElement('button');
      btn.className = 'toast-undo';
      btn.textContent = 'Annuler';
      btn.onclick = () => {
        clearTimeout(timer);
        el.remove();
        undoCallback();
      };
      el.appendChild(btn);
    }

    stack.appendChild(el);
    while (stack.children.length > 3) stack.firstChild.remove();
    timer = setTimeout(() => el.remove(), undoCallback ? 5500 : 3200);
  }

  function openDialog(html) {
    $('dialogModalSheet').innerHTML = html;
    $('dialogModal').classList.add('open');
  }

  function closeDialog() {
    $('dialogModal').classList.remove('open');
    $('dialogModalSheet').innerHTML = '';
  }

  function showConfirm(title, bodyHtml, confirmLabel, onConfirm, isDanger = false) {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">${escapeHtml(title)}</h3>
        <button class="icon-btn" id="dlgClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div style="font-size:.88rem;line-height:1.45;color:var(--text);">${bodyHtml}</div>
      <div class="flex-row" style="margin-top:4px;">
        <button class="btn secondary sm" style="flex:1;" id="dlgCancel">Annuler</button>
        <button class="btn ${isDanger ? 'danger' : ''} sm" style="flex:1;" id="dlgOk">${escapeHtml(confirmLabel)}</button>
      </div>
    `);
    $('dlgClose').onclick = closeDialog;
    $('dlgCancel').onclick = closeDialog;
    $('dlgOk').onclick = () => { closeDialog(); onConfirm(); };
  }

  /* ================= NAVIGATION ================= */
  function switchTab(name) {
    document.querySelectorAll('.tab-content').forEach((el) => el.classList.toggle('active', el.id === 'tab-' + name));
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (name === 'wishlist') renderWishlist();
    if (name === 'stats') renderStats();
    if (name === 'account') updateAuthUI();
  }

  function refreshAll() {
    renderLibrary();
    renderWishlistBadge();
    if ($('tab-wishlist').classList.contains('active')) renderWishlist();
    if ($('tab-stats').classList.contains('active')) renderStats();
  }

  function renderWishlistBadge() {
    let miss = 0;
    library.forEach((m) => { miss += getMangaStats(m).missingCount; });
    const badge = $('navWishBadge');
    badge.textContent = miss;
    badge.classList.toggle('hidden', miss === 0);
  }

  /* ================= RENDER LIBRARY ================= */
  function getFilteredAndSortedLibrary() {
    const qRaw = $('libSearch').value.trim();
    const q = qRaw.toLowerCase();
    const qDigits = qRaw.replace(/\D/g, '');
    const filter = VALID_FILTERS.includes(settings.filter) ? settings.filter : 'all';
    let items = library.map((manga) => ({ manga, stats: getMangaStats(manga) }));

    if (q) {
      items = items.filter(({ manga }) =>
        manga.title.toLowerCase().includes(q) ||
        manga.searchTitle.toLowerCase().includes(q) ||
        (manga.edition || '').toLowerCase().includes(q) ||
        (qDigits.length >= 10 && manga.volumes.some((v) => (v.isbn13 || '').includes(qDigits)))
      );
    }

    if (filter === 'incomplete') items = items.filter(({ stats }) => !stats.isComplete);
    else if (filter === 'complete') items = items.filter(({ stats }) => stats.isComplete);
    else if (filter === 'releasing') items = items.filter(({ manga }) => manga.pubStatus === 'RELEASING');
    else if (filter === 'unread') items = items.filter(({ stats }) => stats.ownedCount > stats.readCount);
    else if (filter === 'lent') items = items.filter(({ stats }) => stats.lentCount > 0);

    const sort = settings.sortBy || 'recent';
    items.sort((a, b) => {
      if (sort === 'alpha') return a.manga.title.localeCompare(b.manga.title, 'fr');
      if (sort === 'alpha_desc') return b.manga.title.localeCompare(a.manga.title, 'fr');
      if (sort === 'progress') return b.stats.progress - a.stats.progress;
      if (sort === 'missing') return b.stats.missingCount - a.stats.missingCount;
      if (sort === 'savings') return b.stats.savings - a.stats.savings;
      if (sort === 'spent') return b.stats.paidSum - a.stats.paidSum;
      return (b.manga.updatedAt || b.manga.addedAt || 0) - (a.manga.updatedAt || a.manga.addedAt || 0);
    });

    return items;
  }

  function renderLibrary() {
    let totalOwned = 0, totalRetail = 0, totalRetailPriced = 0, totalPaid = 0, totalMissing = 0, totalUnpriced = 0, totalPricedCount = 0;

    library.forEach((m) => {
      const s = getMangaStats(m);
      totalOwned += s.ownedCount;
      totalRetail += s.retailAllOwned;
      totalRetailPriced += s.retailPricedOwned;
      totalPaid += s.paidSum;
      totalMissing += s.missingCount;
      totalUnpriced += s.unpricedCount;
      totalPricedCount += s.pricedCount;
    });

    const totalSavings = totalRetailPriced - totalPaid;
    const totalPct = totalRetailPriced > 0 ? Math.round((Math.abs(totalSavings) / totalRetailPriced) * 100) : 0;

    $('kpiOwned').textContent = totalOwned;
    $('kpiSeries').textContent = `${library.length} série${library.length > 1 ? 's' : ''}`;
    $('kpiRetail').textContent = formatEuro(totalRetail);
    $('kpiMissing').textContent = `${totalMissing} manq.`;
    $('kpiPaid').textContent = formatEuro(totalPaid);
    $('kpiUnpriced').textContent = totalUnpriced > 0 ? `${totalUnpriced} sans prix` : 'tout chiffré';
    $('kpiUnpriced').className = 'kpi-sub num ' + (totalUnpriced > 0 ? 'c-amber' : 'c-muted');

    const savEl = $('kpiSavings');
    const pctEl = $('kpiSavingsPct');
    if (totalPricedCount === 0) {
      savEl.textContent = '—';
      savEl.className = 'kpi-val num c-muted';
      pctEl.textContent = 'non saisi';
    } else if (totalSavings > 0.004) {
      savEl.textContent = '-' + formatEuro(totalSavings);
      savEl.className = 'kpi-val num c-green';
      pctEl.textContent = `-${totalPct}%`;
    } else if (totalSavings < -0.004) {
      savEl.textContent = '+' + formatEuro(Math.abs(totalSavings));
      savEl.className = 'kpi-val num c-red';
      pctEl.textContent = `+${totalPct}%`;
    } else {
      savEl.textContent = '0,00 €';
      savEl.className = 'kpi-val num';
      pctEl.textContent = '0%';
    }

    const container = $('libraryContainer');
    const list = getFilteredAndSortedLibrary();
    $('libCountInfo').textContent = `${list.length} / ${library.length} série${library.length > 1 ? 's' : ''}`;

    if (library.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="big-emoji">📚</div>
          <h3>Ta bibliothèque est vide</h3>
          <p>Connecte-toi dans Compte pour synchroniser ton compte, ajoute un manga ou importe un JSON.</p>
          <div class="flex-row" style="justify-content:center;flex-wrap:wrap;">
            <button class="btn sm" id="emptyAddBtn">➕ Ajouter un manga</button>
            <button class="btn secondary sm" id="emptyImportBtn">📂 Importer JSON</button>
          </div>
        </div>
      `;
      $('emptyAddBtn').onclick = () => switchTab('add');
      $('emptyImportBtn').onclick = () => openPasteImportModal();
      return;
    }

    if (list.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="big-emoji">🔎</div>
          <h3>Aucun résultat</h3>
          <p>Aucune série ne correspond à ce filtre ou à cette recherche.</p>
          <button class="btn secondary sm" id="emptyResetFilter">Réinitialiser les filtres</button>
        </div>
      `;
      $('emptyResetFilter').onclick = () => {
        $('libSearch').value = '';
        $('libSearchClear').classList.remove('visible');
        settings.filter = 'all';
        saveSettings();
        applySettingsUI();
        renderLibrary();
      };
      return;
    }

    if (settings.viewMode === 'grid') {
      const cardsHtml = list.map(({ manga, stats }) => {
        const rawCov = safeUrl(manga.cover) || placeholderCover(manga.title);
        const cov = cacheBustedUrl(rawCov, manga.updatedAt);
        const topBadge = stats.isComplete
          ? (manga.pubStatus === 'RELEASING' ? '<span class="grid-badge rel">À jour</span>' : '<span class="grid-badge done">✓</span>')
          : `<span class="grid-badge num">-${stats.missingCount}</span>`;
        return `
          <div class="grid-card" data-open-manga="${escapeHtml(manga.id)}">
            <img src="${escapeHtml(cov)}" alt="${escapeHtml(manga.title)}" loading="lazy" referrerpolicy="no-referrer">
            ${topBadge}
            <div class="grid-overlay">
              <div class="grid-title">${escapeHtml(manga.title)}</div>
              <div class="grid-sub num">
                <span>${stats.ownedCount}/${stats.target}</span>
                <span>${stats.pricedCount > 0 ? formatCompactEuro(stats.paidSum) : '—'}</span>
              </div>
              <div class="grid-prog"><div class="grid-prog-fill ${stats.isComplete ? 'done' : ''}" style="width:${stats.progress}%;"></div></div>
            </div>
          </div>
        `;
      }).join('');
      container.innerHTML = `<div class="lib-grid">${cardsHtml}</div>`;
    } else {
      const cardsHtml = list.map(({ manga, stats }) => {
        const rawCov = safeUrl(manga.cover) || placeholderCover(manga.title);
        const cov = cacheBustedUrl(rawCov, manga.updatedAt);
        const statusBadge = stats.isComplete
          ? (manga.pubStatus === 'RELEASING' ? '<span class="badge releasing">À jour</span>' : '<span class="badge complete">Complet</span>')
          : '<span class="badge incomplete">Incomplet</span>';

        const extraBadges = [];
        if (manga.edition && manga.edition !== 'Standard') extraBadges.push(`<span class="badge edition">${escapeHtml(manga.edition)}</span>`);
        if (stats.lentCount > 0) extraBadges.push(`<span class="badge lent">${stats.lentCount} prêté${stats.lentCount > 1 ? 's' : ''}</span>`);
        if (stats.unpricedCount > 0) extraBadges.push(`<span class="badge unpriced">${stats.unpricedCount} sans prix</span>`);

        const missingChips = !stats.isComplete
          ? `<div class="missing-row"><span class="missing-label">Manque :</span>${formatRanges(stats.missing).map((r) => `<span class="m-chip num">${escapeHtml(r)}</span>`).join('')}</div>`
          : '';

        const sav = formatSavingsText(stats.savings, stats.savingsPct, stats.pricedCount);

        return `
          <div class="manga-card" data-open-manga="${escapeHtml(manga.id)}">
            <div class="manga-card-top">
              <img src="${escapeHtml(cov)}" class="cover" alt="${escapeHtml(manga.title)}" loading="lazy" referrerpolicy="no-referrer">
              <div class="manga-info">
                <div>
                  <div class="manga-head">
                    <span class="manga-title">${escapeHtml(manga.title)}</span>
                    ${statusBadge}
                  </div>
                  ${extraBadges.length ? `<div class="badges-row" style="margin-top:4px;">${extraBadges.join('')}</div>` : ''}
                </div>
                <div class="vol-line num">
                  <span>${stats.ownedCount} / ${stats.target} tome${stats.target > 1 ? 's' : ''}</span>
                  <span>${stats.readCount}/${stats.ownedCount} lu${stats.readCount > 1 ? 's' : ''}</span>
                </div>
                <div class="progress"><div class="progress-fill ${stats.isComplete ? 'done' : ''}" style="width:${stats.progress}%;"></div></div>
                ${missingChips}
              </div>
            </div>
            <div class="fin-row num">
              <span><strong>Payé :</strong> ${formatEuro(stats.paidSum)}</span>
              <span class="fin-retail">Neuf : ${formatEuro(stats.retailAllOwned)}</span>
              <span class="${sav.cls}" style="font-weight:800;">${sav.text}</span>
            </div>
          </div>
        `;
      }).join('');
      container.innerHTML = `<div class="lib-list">${cardsHtml}</div>`;
    }

    container.querySelectorAll('[data-open-manga]').forEach((el) => {
      el.addEventListener('click', () => openMangaModal(el.dataset.openManga));
    });
  }

  /* ================= RENDER WISHLIST & LOT CALC ================= */
  function renderWishlist() {
    const incomplete = library
      .map((manga) => ({ manga, stats: getMangaStats(manga) }))
      .filter(({ stats }) => !stats.isComplete)
      .sort((a, b) => a.stats.missingCount - b.stats.missingCount);

    let totalMissing = 0;
    let totalRetailEst = 0;
    incomplete.forEach(({ manga, stats }) => {
      totalMissing += stats.missingCount;
      stats.missing.forEach((n) => {
        const v = manga.volumes.find((x) => x.number === n);
        totalRetailEst += v && Number.isFinite(v.retailPrice) ? v.retailPrice : manga.defaultPrice;
      });
    });

    $('wishTotalMissing').textContent = totalMissing;
    $('wishTotalSeries').textContent = `${incomplete.length} série${incomplete.length > 1 ? 's' : ''}`;
    $('wishRetailBudget').textContent = formatEuro(totalRetailEst);

    const targetUnit = parseDecimal($('wishTargetPrice').value);
    $('wishTargetBudget').textContent = targetUnit !== null
      ? `Cible occaz : ${formatEuro(totalMissing * targetUnit)}`
      : 'Cible occaz : —';

    const lotSel = $('lotSeries');
    const prevLotId = lotSel.value;
    lotSel.innerHTML = library.length
      ? library.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.title)}</option>`).join('')
      : '<option value="">Aucune série</option>';
    if (prevLotId && library.some((m) => m.id === prevLotId)) lotSel.value = prevLotId;
    else if (incomplete.length) lotSel.value = incomplete[0].manga.id;
    updateLotCalc();

    const container = $('wishlistContainer');
    if (incomplete.length === 0) {
      container.innerHTML = `<div class="empty-state" style="margin:0;"><div class="big-emoji">🎉</div><h3>Aucun tome manquant !</h3><p>Toutes tes séries enregistrées sont complètes (ou à jour).</p></div>`;
      return;
    }

    container.innerHTML = incomplete.map(({ manga, stats }) => {
      const cov = cacheBustedUrl(safeUrl(manga.cover) || placeholderCover(manga.title), manga.updatedAt);
      const missRetail = stats.missing.reduce((acc, n) => {
        const v = manga.volumes.find((x) => x.number === n);
        return acc + (v && Number.isFinite(v.retailPrice) ? v.retailPrice : manga.defaultPrice);
      }, 0);
      const maxChips = 24;
      const shown = stats.missing.slice(0, maxChips);
      const extra = stats.missing.length - shown.length;

      return `
        <div class="card" style="display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;gap:11px;align-items:center;cursor:pointer;" data-open-manga="${escapeHtml(manga.id)}">
            <img src="${escapeHtml(cov)}" class="cover" style="width:50px;height:74px;" alt="" loading="lazy" referrerpolicy="no-referrer">
            <div style="flex:1;min-width:0;">
              <div style="font-weight:800;font-size:.96rem;color:var(--text);">${escapeHtml(manga.title)}</div>
              <div class="hint num">${stats.missingCount} manquant${stats.missingCount > 1 ? 's' : ''} • Neuf est. ${formatEuro(missRetail)}</div>
              <div class="hint num" style="color:var(--muted);">Plages : ${escapeHtml(formatRanges(stats.missing).join(', '))}</div>
            </div>
          </div>
          <div class="missing-row">
            ${shown.map((n) => `<button type="button" class="m-chip clickable num" data-quick-own="${escapeHtml(manga.id)}" data-vol="${n}">T.${n} +</button>`).join('')}
            ${extra > 0 ? `<span class="hint">+${extra} autres</span>` : ''}
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('[data-open-manga]').forEach((el) => el.addEventListener('click', () => openMangaModal(el.dataset.openManga)));
    container.querySelectorAll('[data-quick-own]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const manga = library.find((m) => m.id === btn.dataset.quickOwn);
        if (!manga) return;
        const vnum = parseInt(btn.dataset.vol, 10);
        const vol = ensureVolume(manga, vnum);
        vol.owned = true;
        manga.updatedAt = Date.now();
        saveLibrary();
        refreshAll();
        showToast(`${manga.title} T.${vnum} ajouté !`, 'success', () => {
          vol.owned = false;
          saveLibrary();
          refreshAll();
        });
      });
    });
  }

  function updateLotCalc() {
    const out = $('lotCalcOutput');
    const manga = library.find((m) => m.id === $('lotSeries').value);
    const nums = parseVolumeRanges($('lotVolumesInput').value);
    const price = parseDecimal($('lotPriceInput').value);

    if (!manga || !nums.length) {
      out.innerHTML = `<p class="hint" style="margin:0;">Indique les numéros des tomes (ex : <strong>7-14</strong>) et le prix du lot.</p>`;
      return;
    }

    const useful = [];
    let usefulRetail = 0;
    nums.forEach((n) => {
      const v = manga.volumes.find((x) => x.number === n);
      if (!(v && v.owned)) {
        useful.push(n);
        usefulRetail += v && Number.isFinite(v.retailPrice) ? v.retailPrice : manga.defaultPrice;
      }
    });

    if (useful.length === 0) {
      out.innerHTML = `<div class="verdict-box bad"><strong>⚠️ Que des doublons !</strong></div>`;
      return;
    }
    if (price === null) {
      out.innerHTML = `<div class="verdict-box"><div class="hint num">Tomes utiles : <strong>${useful.length}</strong> • Neuf est. : <strong>${formatEuro(usefulRetail)}</strong></div></div>`;
      return;
    }

    const costPerUseful = price / useful.length;
    const diff = usefulRetail - price;
    const pct = usefulRetail > 0 ? Math.round((diff / usefulRetail) * 100) : 0;
    let cls = 'ok', verdict = '⚖️ Correct';
    if (pct >= 45) { cls = 'great'; verdict = '🔥 Très bonne affaire'; }
    else if (pct >= 20) { cls = 'great'; verdict = '✅ Bonne affaire'; }
    else if (diff <= 0) { cls = 'bad'; verdict = '⚠️ Plus cher que le neuf'; }

    out.innerHTML = `
      <div class="verdict-box ${cls}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <strong>${verdict}</strong>
          <span class="num ${diff >= 0 ? 'c-green' : 'c-red'}" style="font-weight:800;">${diff >= 0 ? `-${formatEuro(diff)} (-${pct}%)` : `+${formatEuro(Math.abs(diff))}`}</span>
        </div>
        <div class="hint num">Coût réel par tome manquant : <strong style="color:var(--text);">${formatEuro(costPerUseful)}</strong></div>
        <button class="btn green sm full" id="btnApplyLot">Ajouter les ${useful.length} manquants à ${formatEuro(costPerUseful)}/tome</button>
      </div>
    `;

    $('btnApplyLot').onclick = () => {
      const unitPaid = Math.round((price / useful.length) * 100) / 100;
      const snapshot = JSON.parse(JSON.stringify(manga.volumes));
      const oldTotal = manga.totalVolumes;
      useful.forEach((n) => {
        const v = ensureVolume(manga, n);
        v.owned = true;
        v.paidPrice = unitPaid;
        v.paidPriceExplicit = unitPaid === 0;
      });
      manga.updatedAt = Date.now();
      saveLibrary();
      refreshAll();
      $('lotVolumesInput').value = '';
      $('lotPriceInput').value = '';
      updateLotCalc();
      showToast(`${useful.length} tomes ajoutés à ${manga.title} !`, 'success', () => {
        manga.volumes = snapshot;
        manga.totalVolumes = oldTotal;
        saveLibrary();
        refreshAll();
      });
    };
  }

  /* ================= RENDER STATS ================= */
  function renderStats() {
    let owned = 0, read = 0, sealed = 0, lent = 0, missing = 0;
    let retailAll = 0, retailPriced = 0, paid = 0, pricedCount = 0;
    const loans = [];

    library.forEach((m) => {
      const s = getMangaStats(m);
      owned += s.ownedCount;
      read += s.readCount;
      sealed += s.sealedCount;
      lent += s.lentCount;
      missing += s.missingCount;
      retailAll += s.retailAllOwned;
      retailPriced += s.retailPricedOwned;
      paid += s.paidSum;
      pricedCount += s.pricedCount;
      s.ownedVols.forEach((v) => {
        if (v.lentTo) loans.push({ mangaId: m.id, title: m.title, number: v.number, to: v.lentTo });
      });
    });

    const avgPaid = pricedCount > 0 ? paid / pricedCount : null;
    const avgRetail = pricedCount > 0 ? retailPriced / pricedCount : null;
    const savings = retailPriced - paid;
    const pct = retailPriced > 0 ? Math.round((Math.abs(savings) / retailPriced) * 100) : 0;
    const readPct = owned > 0 ? Math.round((read / owned) * 100) : 0;

    $('statsTiles').innerHTML = `
      <div class="stat-tile"><span class="lbl">Séries / Tomes</span><span class="val num">${library.length} / ${owned}</span><span class="sub num">${missing} manquant${missing > 1 ? 's' : ''}</span></div>
      <div class="stat-tile"><span class="lbl">Progression lecture</span><span class="val c-green num">${readPct}%</span><span class="sub num">${read} lus • ${lent} prêté${lent > 1 ? 's' : ''}</span></div>
      <div class="stat-tile"><span class="lbl">Prix moyen payé</span><span class="val num">${avgPaid !== null ? formatEuro(avgPaid) : '—'}</span><span class="sub num">${avgRetail !== null ? `Neuf moy. ${formatEuro(avgRetail)}` : 'Aucun prix saisi'}</span></div>
      <div class="stat-tile"><span class="lbl">Économie globale</span><span class="val num ${savings >= 0 ? 'c-green' : 'c-red'}">${pricedCount > 0 ? (savings >= 0 ? '-' : '+') + formatEuro(Math.abs(savings)) : '—'}</span><span class="sub num">${pricedCount > 0 ? `${savings >= 0 ? '-' : '+'}${pct}% (${pricedCount} chiffrés)` : `Valeur neuf ${formatEuro(retailAll)}`}</span></div>
    `;

    const totalPool = Math.max(1, owned + missing);
    const unread = Math.max(0, owned - read);
    $('statsStackBar').innerHTML = `
      <div style="width:${(read / totalPool) * 100}%;background:var(--green);"></div>
      <div style="width:${(unread / totalPool) * 100}%;background:var(--accent);"></div>
      <div style="width:${(missing / totalPool) * 100}%;background:var(--surface-3);"></div>
    `;
    $('statsLegend').innerHTML = `
      <span><i style="background:var(--green)"></i>Lus (${read})</span>
      <span><i style="background:var(--accent)"></i>À lire (${unread})</span>
      <span><i style="background:var(--surface-3)"></i>Manquants (${missing})</span>
    `;

    const chartData = library
      .map((m) => ({ m, s: getMangaStats(m) }))
      .filter(({ s }) => s.ownedCount > 0)
      .sort((a, b) => b.s.retailAllOwned - a.s.retailAllOwned)
      .slice(0, 5);
    const maxRetail = chartData.length ? Math.max(...chartData.map((x) => Math.max(x.s.retailAllOwned, x.s.paidSum)), 1) : 1;
    $('statsChartCard').classList.toggle('hidden', chartData.length === 0);
    $('statsSeriesChart').innerHTML = chartData.map(({ m, s }) => `
      <div class="series-chart-row">
        <div class="series-chart-head">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.title)}</span>
          <span class="num c-muted" style="flex-shrink:0;"><span class="c-green">${formatEuro(s.paidSum)}</span> / ${formatEuro(s.retailAllOwned)}</span>
        </div>
        <div class="dual-bar">
          <div class="dual-bar-retail" style="width:${(s.retailAllOwned / maxRetail) * 100}%;"></div>
          <div class="dual-bar-paid" style="width:${(s.paidSum / maxRetail) * 100}%;"></div>
        </div>
      </div>
    `).join('');

    $('statsLoansCard').classList.toggle('hidden', loans.length === 0);
    $('statsLoansList').innerHTML = loans.map((l) => `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--bg);border:1px solid var(--border);border-radius:9px;padding:8px 10px;">
        <div style="font-size:.82rem;"><strong>${escapeHtml(l.title)} T.${l.number}</strong><div class="hint">Prêté à ${escapeHtml(l.to)}</div></div>
        <button class="btn secondary xs" data-return-manga="${escapeHtml(l.mangaId)}" data-return-vol="${l.number}">Rendu</button>
      </div>
    `).join('');

    $('statsLoansList').querySelectorAll('[data-return-manga]').forEach((btn) => {
      btn.onclick = () => {
        const manga = library.find((m) => m.id === btn.dataset.returnManga);
        const vol = manga?.volumes.find((v) => v.number === parseInt(btn.dataset.returnVol, 10));
        if (vol) {
          vol.lentTo = '';
          manga.updatedAt = Date.now();
          saveLibrary();
          refreshAll();
          showToast('Tome marqué comme rendu', 'success');
        }
      };
    });
  }

  /* ================= COMMUNITY COVER SUBMISSION (v2) ================= */
  async function uploadCommunityCover(isbn13, file, meta = {}, onDone) {
    const cleanIsbn = String(isbn13 || '').replace(/\D/g, '');
    if (!cleanIsbn || !file) return;
    const token = await refreshSessionIfNeeded();
    if (!token) {
      showToast('Connecte-toi dans Compte pour envoyer une proposition', 'warning');
      return;
    }

    const fd = new FormData();
    fd.append('cover', file);
    fd.append('isbn13', cleanIsbn);
    fd.append('series_title', meta.seriesTitle || 'Série');
    fd.append('edition_name', meta.edition || 'standard');
    fd.append('number', String(meta.number || 1));
    fd.append('publisher', meta.publisher || 'Éditeur FR');
    fd.append('title', meta.title || `${meta.seriesTitle || 'Série'} - Tome ${meta.number || 1}`);

    try {
      const res = await fetch(`${getBackendUrl()}/api/contributions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || 'Erreur envoi proposition', 'error');
        return;
      }
      const url = data?.cover_submission?.public_url || '';
      showToast(`Proposition envoyée pour ${cleanIsbn} (validation admin)`, 'success');
      if (typeof onDone === 'function') onDone(url);
    } catch (_) {
      showToast('Backend inaccessible', 'error');
    }
  }

  function triggerCoverFilePicker(isbn13, metaOrDone, maybeDone) {
    const meta = typeof metaOrDone === 'object' && metaOrDone ? metaOrDone : {};
    const onDone = typeof metaOrDone === 'function' ? metaOrDone : maybeDone;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/jpeg,image/png,image/webp';
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) uploadCommunityCover(isbn13, file, meta, onDone);
    };
    input.click();
  }

  /* ================= SEARCH (/api/search v2) ================= */
  function normalizeMatchText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/['’`´]/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function findExistingSeries(title, edition = 'Standard', id = '') {
    const normTitle = normalizeMatchText(title);
    const normEdition = normalizeMatchText(edition || 'Standard');
    return library.find((m) =>
      (id && m.id === String(id)) ||
      (normalizeMatchText(m.title) === normTitle && normalizeMatchText(m.edition || 'Standard') === normEdition)
    );
  }

  async function runAniListSearch(query) {
    const reqId = ++pendingAddRequest;
    const container = $('addSearchResults');
    container.innerHTML = '<div class="hint" style="padding:10px 4px;">Recherche des éditions FR…</div>';

    let data;
    try {
      const res = await fetch(`${getBackendUrl()}/api/search?q=${encodeURIComponent(query)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (_) {
      if (reqId !== pendingAddRequest) return;
      container.innerHTML = `<div class="hint" style="padding:10px 4px;color:#f87171;">Backend inaccessible sur ${escapeHtml(getBackendUrl())}.</div>`;
      return;
    }

    if (reqId !== pendingAddRequest) return;

    const editions = Array.isArray(data.editions) ? data.editions : [];
    const frResults = editions.map((ed) => {
      const vols = Array.isArray(ed.volumes) ? ed.volumes : [];
      const firstVol = vols[0] || {};
      const maxVol = vols.reduce((acc, v) => Math.max(acc, Number(v.number) || 0), 0);
      const isbn13 = firstVol.isbn13 || '';
      const editionLabel = ed.edition || 'Standard';
      const isSpecial = normalizeMatchText(editionLabel) !== 'standard';
      return {
        id: ed.editionId || ed.seriesId,
        title: ed.seriesTitle || 'Sans titre',
        displayTitle: isSpecial ? `${ed.seriesTitle} — ${editionLabel}` : (ed.seriesTitle || 'Sans titre'),
        searchTitle: ed.seriesTitle || '',
        cover: safeUrl(ed.cover) || safeUrl(firstVol.cover_url) || '',
        coverLocked: Boolean(firstVol.cover_locked),
        edition: editionLabel,
        publisher: ed.publisher || '',
        isbn13,
        totalVolumes: Math.max(1, maxVol || 1),
        ownVolume: firstVol.number || null,
        isSpecial
      };
    });

    frResults.sort((a, b) => Number(b.isSpecial) - Number(a.isSpecial));

    if (!frResults.length) {
      container.innerHTML = `<div class="empty-state" style="margin:6px 0;"><p>Aucun résultat pour « ${escapeHtml(query)} ».</p><button class="btn secondary sm" id="notFoundManualBtn">Ajouter manuellement</button></div>`;
      $('notFoundManualBtn').onclick = () => openManualAddModal(query);
      return;
    }

    container.innerHTML = '';

    frResults.forEach((fr) => {
      const thumb = fr.cover || placeholderCover(fr.title);
      const match = findExistingSeries(fr.title, fr.edition, fr.id);
      const already = Boolean(match);
      const badgeLabel = fr.publisher ? `Catalogue FR • ${fr.publisher}` : 'Catalogue FR';

      const card = document.createElement('div');
      card.className = 'manga-card';
      card.innerHTML = `
        <div class="manga-card-top" style="align-items:center;">
          <img src="${escapeHtml(thumb)}" class="cover" style="width:54px;height:80px;" alt="" loading="lazy" referrerpolicy="no-referrer">
          <div class="manga-info" style="gap:4px;">
            <span class="manga-title">${escapeHtml(fr.displayTitle)}</span>
            <div class="badges-row">
              <span class="badge releasing">${escapeHtml(badgeLabel)}</span>
              ${fr.isSpecial ? `<span class="badge edition">${escapeHtml(fr.edition)}</span>` : ''}
              ${fr.coverLocked ? `<span class="badge complete">🔒 Verrouillée</span>` : ''}
            </div>
            <span class="hint num">${fr.isbn13 ? `ISBN : ${escapeHtml(fr.isbn13)}` : `${fr.totalVolumes} tome(s)`}</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:5px;">
            ${already
              ? `<button class="btn secondary xs" data-open>Ouvrir</button>`
              : `<button class="btn xs" data-add>Ajouter</button>`}
          </div>
        </div>
      `;

      card.addEventListener('click', () => {
        openSearchPreview({
          id: fr.id,
          title: fr.title,
          searchTitle: fr.searchTitle,
          cover: fr.cover,
          totalVolumes: fr.totalVolumes,
          edition: fr.edition,
          ownVolume: fr.ownVolume,
          volumeCover: fr.cover,
          volumeIsbn13: fr.isbn13,
          coverLocked: fr.coverLocked
        });
      });

      const openBtn = card.querySelector('[data-open]');
      if (openBtn) {
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const currentMatch = findExistingSeries(fr.title, fr.edition, fr.id);
          if (currentMatch) openMangaModal(currentMatch.id);
        });
      }

      const addBtn = card.querySelector('[data-add]');
      if (addBtn) {
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          addMangaToLibrary({
            id: fr.id,
            title: fr.title,
            searchTitle: fr.searchTitle,
            cover: fr.cover,
            totalVolumes: fr.totalVolumes,
            edition: fr.edition,
            ownVolume: fr.ownVolume,
            volumeCover: fr.cover,
            volumeIsbn13: fr.isbn13,
            coverLocked: fr.coverLocked
          });
        });
      }

      container.appendChild(card);
    });
  }

  function openSearchPreview(info) {
    const existing = findExistingSeries(info.title, info.edition || 'Standard', info.id);
    const exists = Boolean(existing);
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Prévisualisation</h3>
        <button class="icon-btn" id="pvClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="detail-hero">
        <img src="${escapeHtml(info.cover || placeholderCover(info.title))}" class="detail-cover" style="width:88px;height:132px;" alt="" referrerpolicy="no-referrer">
        <div class="detail-meta">
          <strong style="font-size:1.05rem;">${escapeHtml(info.title)}</strong>
          <span class="hint">Édition : <strong style="color:var(--text);">${escapeHtml(info.edition || 'Standard')}</strong></span>
          <span class="hint num">Tomes connus : <strong style="color:var(--text);">${info.totalVolumes}</strong></span>
          <span class="badge ${exists ? 'complete' : 'edition'}" style="width:fit-content;">${exists ? 'Déjà dans ta collection' : 'Pas encore ajoutée'}</span>
        </div>
      </div>
      ${exists
        ? `<button class="btn secondary full" id="pvOpen">Ouvrir dans ma collection</button>`
        : `
          <div class="field"><label for="pvStatus">État à l'ajout</label>
            <select class="select" id="pvStatus">
              <option value="unread">À lire</option>
              <option value="read">Lu</option>
              <option value="lent">Prêté</option>
            </select>
          </div>
          <div class="field hidden" id="pvLentWrap"><label for="pvLentTo">Prêté à</label><input class="input" id="pvLentTo" placeholder="Prénom ou nom"></div>
          <button class="btn full" id="pvAdd">➕ Ajouter à ma collection</button>
        `}
    `);
    $('pvClose').onclick = closeDialog;
    if (exists) {
      $('pvOpen').onclick = () => { closeDialog(); openMangaModal(existing.id); };
    } else {
      $('pvStatus').onchange = () => $('pvLentWrap').classList.toggle('hidden', $('pvStatus').value !== 'lent');
      $('pvAdd').onclick = () => {
        const initialStatus = $('pvStatus').value;
        const lentTo = initialStatus === 'lent' ? $('pvLentTo').value.trim() : '';
        closeDialog();
        addMangaToLibrary({ ...info, initialStatus, lentTo });
      };
    }
  }

  function openManualAddModal(prefillTitle = '') {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Ajout manuel local</h3>
        <button class="icon-btn" id="manClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="field"><label for="manTitle">Titre</label><input class="input" id="manTitle" value="${escapeHtml(prefillTitle)}" placeholder="Ex : Berserk"></div>
      <div class="flex-row">
        <div class="field" style="flex:1;"><label for="manEdition">Édition</label><select class="select" id="manEdition">${EDITIONS.map((e) => `<option value="${e}">${e}</option>`).join('')}</select></div>
        <div class="field" style="width:90px;"><label for="manTotal">Numéro de tome</label><input class="input num" id="manTotal" type="number" min="1" max="300" value="1"></div>
      </div>
      <div class="flex-row">
        <div class="field" style="flex:1;"><label for="manIsbn">ISBN-13 (optionnel)</label><input class="input num" id="manIsbn" inputmode="numeric" placeholder="978..."></div>
        <div class="field" style="flex:1;"><label for="manPrice">Prix neuf (€)</label><input class="input num" id="manPrice" inputmode="decimal" value="${escapeHtml(formatPriceInput(settings.defaultPrice))}"></div>
      </div>
      <div class="flex-row">
        <div class="field" style="flex:1;"><label for="manStatus">Statut série</label>
          <select class="select" id="manStatus">
            <option value="RELEASING">En cours</option>
            <option value="FINISHED">Terminé</option>
            <option value="ONE_SHOT">One-shot</option>
          </select>
        </div>
        <div class="field" style="flex:1;"><label for="manInitStatus">État du tome</label>
          <select class="select" id="manInitStatus">
            <option value="unread">À lire</option>
            <option value="read">Lu</option>
            <option value="lent">Prêté</option>
          </select>
        </div>
      </div>
      <div class="field hidden" id="manLentWrap"><label for="manLentTo">Prêté à</label><input class="input" id="manLentTo" placeholder="Prénom ou nom"></div>
      <div class="field"><label for="manCover">URL couverture (optionnel)</label><input class="input" id="manCover" placeholder="https://..."></div>
      <button class="btn full" id="manSubmit">Ajouter le tome</button>
    `);
    $('manClose').onclick = closeDialog;
    $('manInitStatus').onchange = () => $('manLentWrap').classList.toggle('hidden', $('manInitStatus').value !== 'lent');
    $('manSubmit').onclick = () => {
      const title = $('manTitle').value.trim();
      if (!title) { showToast('Indique un titre', 'warning'); return; }
      const volNum = Math.max(1, parseInt($('manTotal').value, 10) || 1);
      const price = parseDecimal($('manPrice').value);
      const cover = safeUrl($('manCover').value);
      const isbn13 = $('manIsbn').value.replace(/\D/g, '');
      const edition = $('manEdition').value;
      const pubStatus = $('manStatus').value;
      const initialStatus = $('manInitStatus').value;
      const lentTo = initialStatus === 'lent' ? $('manLentTo').value.trim() : '';

      closeDialog();
      addMangaToLibrary({
        id: `ed_${normalizeMatchText(title).replace(/\s+/g, '_')}_${normalizeMatchText(edition).replace(/\s+/g, '_')}`,
        title,
        searchTitle: title,
        cover: '',
        totalVolumes: volNum,
        defaultPrice: price !== null ? price : settings.defaultPrice,
        edition,
        pubStatus,
        ownVolume: volNum,
        volumeCover: cover,
        volumeIsbn13: isbn13,
        coverLocked: Boolean(isbn13 && cover),
        initialStatus,
        lentTo
      });
    };
  }

  /* ================= COVERS FETCHING ================= */
  function isVolumeCoverMissing(vol, manga) {
    const cur = safeUrl(vol?.cover);
    return !cur || cur === safeUrl(manga?.cover);
  }

  function updateFetchCoversButtonState(mangaId) {
    if (activeModalId !== mangaId) return;
    const btn = $('mdFetchCovers');
    if (!btn) return;
    const busy = activeCoverFetches.has(mangaId);
    btn.disabled = busy;
    btn.textContent = busy ? '⏳ Recherche des jaquettes…' : '🖼️ Récupérer les jaquettes des tomes';
  }

  function updateCoverFetchStatusUI(manga) {
    if (!manga || activeModalId !== manga.id) return;
    const el = $('mdCoverFetchStatus');
    if (!el) return;
    const text = manga.lastCoverFetchStatus || '';
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  }

  async function fetchVolumeCoversForManga(manga, { force = false, silent = false, onlyLockedCatalog = false } = {}) {
    if (!manga || !manga.id || activeCoverFetches.has(manga.id)) return { updated: 0, total: 0 };
    activeCoverFetches.add(manga.id);
    updateFetchCoversButtonState(manga.id);
    let updated = 0;
    try {
      const targets = manga.volumes.filter((v) => {
        if (!(v.number <= manga.totalVolumes || v.owned)) return false;
        if (onlyLockedCatalog) return Boolean(v.isbn13) || Boolean(v.coverLocked);
        return force || isVolumeCoverMissing(v, manga);
      });

      const res = await fetch(`${getBackendUrl()}/api/search?q=${encodeURIComponent(manga.searchTitle || manga.title)}`);
      if (res.ok) {
        const data = await res.json();
        const editions = Array.isArray(data.editions) ? data.editions : [];

        const sameEdition = editions.filter(
          (ed) => normalizeMatchText(ed.edition || 'Standard') === normalizeMatchText(manga.edition || 'Standard')
        );
        const fallbackEditions = normalizeMatchText(manga.edition) === 'standard' ? editions : [];

        const coverByVol = new Map();
        const coverByIsbn = new Map();
        const fillMap = (list) => {
          list.forEach((ed) => {
            (ed.volumes || []).forEach((v) => {
              const url = safeUrl(v.cover_url || v.cover);
              if (!url) return;
              const isOfficial = Boolean(v.cover_locked) || v.cover_source === 'community' || v.cover_source === 'admin_fix';
              const cleanIsbn = String(v.isbn13 || '').replace(/\D/g, '');
              if (cleanIsbn && (!coverByIsbn.has(cleanIsbn) || isOfficial)) {
                coverByIsbn.set(cleanIsbn, { url, locked: Boolean(v.cover_locked), official: isOfficial });
              }
              if (v.number && (!coverByVol.has(v.number) || isOfficial)) {
                coverByVol.set(v.number, { url, locked: Boolean(v.cover_locked), isbn13: cleanIsbn, official: isOfficial });
              }
            });
          });
        };

        fillMap(sameEdition);
        if (coverByVol.size === 0 && coverByIsbn.size === 0) fillMap(fallbackEditions);

        const isbnVols = manga.volumes.filter((v) => v.isbn13 && (v.number <= manga.totalVolumes || v.owned));
        await Promise.all(
          isbnVols.map(async (vol) => {
            try {
              const r = await fetch(`${getBackendUrl()}/api/isbn/${encodeURIComponent(vol.isbn13)}`);
              if (!r.ok) return;
              const info = await r.json();
              const url = safeUrl(info.cover || info.volume?.coverUrl);
              const locked = Boolean(info.coverLocked || info.volume?.coverLocked);
              if (url && (locked || info.source === 'catalog')) {
                coverByIsbn.set(vol.isbn13, { url, locked, official: true });
              }
            } catch (_) {}
          })
        );

        targets.forEach((vol) => {
          const byIsbn = vol.isbn13 ? coverByIsbn.get(vol.isbn13) : null;
          const byNum = coverByVol.get(vol.number);
          const found = byIsbn || byNum;
          if (!found || !found.url) return;

          if (onlyLockedCatalog && !found.official) return;

          const shouldReplace = found.url !== vol.cover && (
            found.official ||
            force ||
            isVolumeCoverMissing(vol, manga)
          );

          if (shouldReplace) {
            vol.cover = found.url;
            if (found.isbn13 && !vol.isbn13) vol.isbn13 = found.isbn13;
            if (found.locked) vol.coverLocked = true;
            updated++;
            if (activeModalId === manga.id) replaceVolumeCard(manga, vol);
          }
        });

        const primaryEdition = sameEdition[0] || fallbackEditions[0] || null;
        const vol1 = manga.volumes.find((v) => v.number === 1);
        const newSeriesCover = safeUrl(vol1?.cover) || safeUrl(primaryEdition?.cover) || '';
        if (newSeriesCover && newSeriesCover !== safeUrl(manga.cover)) {
          manga.cover = newSeriesCover;
          updated++;
        }
      }

      if (!onlyLockedCatalog) {
        manga.lastCoverFetchStatus = updated > 0 ? `${updated} jaquette(s) mise(s) à jour` : 'Aucune nouvelle jaquette pour cette édition';
      }
      if (updated > 0) {
        manga.updatedAt = Date.now();
        saveLibrary();
        refreshAll();
        if (activeModalId === manga.id) renderMangaModalFull(manga);
        if (!silent) showToast(`${updated} jaquette(s) mise(s) à jour`, 'success');
      } else if (!silent) {
        showToast('Aucune jaquette trouvée pour cette édition — utilise Envoyer jaquette', 'info');
      }
      updateCoverFetchStatusUI(manga);
      return { updated, total: targets.length };
    } finally {
      activeCoverFetches.delete(manga.id);
      updateFetchCoversButtonState(manga.id);
    }
  }

  function applyInitialVolStatus(vol, initialStatus, lentTo) {
    vol.owned = true;
    if (initialStatus === 'read') {
      vol.read = true;
    } else if (initialStatus === 'lent') {
      vol.lentTo = lentTo || 'Prêté';
    } else {
      vol.read = false;
    }
  }

  function addMangaToLibrary({
    id,
    title,
    searchTitle,
    cover,
    totalVolumes,
    pubStatus = '',
    edition = 'Standard',
    defaultPrice = null,
    ownVolume = null,
    volumeCover = '',
    volumeIsbn13 = '',
    coverLocked = false,
    initialStatus = 'unread',
    lentTo = ''
  }) {
    const cleanTitle = String(title || 'Sans titre').trim() || 'Sans titre';
    const cleanEdition = edition || 'Standard';
    const existing = findExistingSeries(cleanTitle, cleanEdition, '');

    if (existing) {
      if (ownVolume) {
        const v = ensureVolume(existing, ownVolume);
        applyInitialVolStatus(v, initialStatus, lentTo);
        if (volumeIsbn13 && !v.isbn13) v.isbn13 = String(volumeIsbn13).replace(/\D/g, '');
        if (safeUrl(volumeCover)) {
          v.cover = safeUrl(volumeCover);
          if (coverLocked || v.isbn13) v.coverLocked = true;
        }
        if (safeUrl(volumeCover)) existing.cover = safeUrl(volumeCover);
        existing.updatedAt = Date.now();
        saveLibrary();
        refreshAll();
        showToast(`Tome ${ownVolume} ajouté dans ${existing.title}`, 'success');
      } else {
        showToast('Déjà dans ta collection', 'info');
      }
      switchTab('library');
      openMangaModal(existing.id);
      return existing;
    }

    const defP = defaultPrice !== null ? defaultPrice : settings.defaultPrice;
    const count = Math.max(1, ownVolume || totalVolumes || 1);
    const canonicalId = `ed_${normalizeMatchText(cleanTitle).replace(/\s+/g, '_')}_${normalizeMatchText(cleanEdition).replace(/\s+/g, '_')}`;
    const manga = normalizeManga({
      id: String(canonicalId || id),
      title: cleanTitle,
      searchTitle: searchTitle || cleanTitle,
      cover: ownVolume ? '' : (safeUrl(cover) || ''),
      totalVolumes: count,
      defaultPrice: defP,
      edition: cleanEdition,
      pubStatus,
      addedAt: Date.now(),
      updatedAt: Date.now(),
      volumes: []
    });

    if (ownVolume) {
      const v = ensureVolume(manga, ownVolume);
      applyInitialVolStatus(v, initialStatus, lentTo);
      if (volumeIsbn13) v.isbn13 = String(volumeIsbn13).replace(/\D/g, '');
      const vCov = safeUrl(volumeCover) || safeUrl(cover);
      if (vCov) {
        v.cover = vCov;
        manga.cover = vCov;
        if (coverLocked || v.isbn13) v.coverLocked = true;
      }
    }

    library.unshift(manga);
    saveLibrary();
    $('addSearchInput').value = '';
    $('addSearchClear').classList.remove('visible');
    $('addSearchResults').innerHTML = '';
    switchTab('library');
    refreshAll();
    openMangaModal(manga.id);
    showToast(`${cleanTitle} ajouté !`, 'success');
    return manga;
  }

  function ensureVolume(manga, num) {
    let v = manga.volumes.find((x) => x.number === num);
    if (!v) {
      v = normalizeVolume({ number: num, owned: false, cover: '', retailPrice: manga.defaultPrice, paidPrice: null }, manga.defaultPrice, '', false);
      manga.volumes.push(v);
      manga.volumes.sort((a, b) => a.number - b.number);
    }
    if (num > manga.totalVolumes) manga.totalVolumes = num;
    return v;
  }

  /* ================= MANGA MODAL ================= */
  function openMangaModal(id, keepFilter = false) {
    const manga = library.find((m) => m.id === id);
    if (!manga) return;
    activeModalId = id;
    if (!keepFilter) activeModalFilter = 'all';
    renderMangaModalFull(manga);
    $('mangaModal').classList.add('open');
    fetchVolumeCoversForManga(manga, { force: true, silent: true, onlyLockedCatalog: true }).catch(() => {});
  }

  function closeMangaModal() {
    activeModalId = null;
    $('mangaModal').classList.remove('open');
    $('mangaModalSheet').innerHTML = '';
  }

  function updateModalHeaderStats(manga) {
    const s = getMangaStats(manga);
    const bar = $('mdProgressFill');
    if (bar) { bar.style.width = s.progress + '%'; bar.classList.toggle('done', s.isComplete); }
    const cnt = $('mdVolSummary');
    if (cnt) cnt.textContent = `${s.ownedCount} / ${s.target} possédés • ${s.readCount} lus • ${s.missingCount} manq.`;
    const fin = $('mdFinSummary');
    if (fin) {
      const sav = formatSavingsText(s.savings, s.savingsPct, s.pricedCount);
      fin.innerHTML = `<span><strong>Payé :</strong> ${formatEuro(s.paidSum)}</span><span class="fin-retail">Neuf : ${formatEuro(s.retailAllOwned)}</span><span class="${sav.cls}" style="font-weight:800;">${sav.text}</span>`;
    }
  }

  function buildVolumeCardHtml(manga, vol) {
    const r = Number.isFinite(vol.retailPrice) ? vol.retailPrice : manga.defaultPrice;
    const hasPaid = vol.paidPrice !== null && vol.paidPrice !== undefined && Number.isFinite(vol.paidPrice);
    let ecoText = 'Non saisi', ecoCls = 'c-muted';
    if (hasPaid) {
      const diff = r - vol.paidPrice;
      const pct = r > 0 ? Math.round((Math.abs(diff) / r) * 100) : 0;
      if (diff > 0.004) { ecoText = `-${formatEuro(diff)} (-${pct}%)`; ecoCls = 'c-green'; }
      else if (diff < -0.004) { ecoText = `+${formatEuro(Math.abs(diff))} (+${pct}%)`; ecoCls = 'c-red'; }
      else { ecoText = '0,00 €'; ecoCls = 'c-muted'; }
    }
    const badges = vol.owned
      ? [
          '<span class="badge complete">Possédé</span>',
          vol.read ? '<span class="badge releasing">Lu</span>' : '<span class="badge unpriced">À lire</span>',
          vol.coverLocked ? '<span class="badge complete">🔒 ISBN</span>' : '',
          vol.pendingCoverReview ? '<span class="badge edition">⏳ En attente admin</span>' : '',
          vol.lentTo ? `<span class="badge lent">Prêté : ${escapeHtml(vol.lentTo)}</span>` : ''
        ].filter(Boolean)
      : [
          '<span class="badge incomplete">Manquant</span>',
          vol.pendingCoverReview ? '<span class="badge edition">⏳ En attente admin</span>' : ''
        ].filter(Boolean);
    const cov = cacheBustedUrl(safeUrl(vol.cover) || placeholderCover(manga.title), manga.updatedAt);
    const isLocked = Boolean(vol.coverLocked);

    return `
      <div class="vol-card ${vol.owned ? 'owned' : ''} ${vol.owned && vol.read ? 'read' : ''}" data-vol-card="${vol.number}">
        <div class="vol-top" data-toggle-own="${vol.number}">
          <div class="vol-left">
            <img src="${escapeHtml(cov)}" class="vol-thumb" alt="T${vol.number}" loading="lazy" referrerpolicy="no-referrer">
            <div class="vol-text">
              <span class="vol-num num">Tome ${vol.number}</span>
              ${vol.isbn13 ? `<span class="hint num">ISBN ${escapeHtml(vol.isbn13)}</span>` : ''}
              <div class="badges-row">${badges.join('')}</div>
            </div>
          </div>
          <span class="vol-check">${vol.owned ? '✓' : ''}</span>
        </div>
        ${vol.owned ? `
          <div class="vol-details">
            <div class="vol-flags">
              <div class="vol-flag-group">
                <button type="button" class="chip ${!vol.read ? 'active' : ''}" style="min-height:28px;padding:3px 9px;font-size:.72rem;" data-set-unread="${vol.number}">À lire</button>
                <button type="button" class="chip ${vol.read ? 'green-active active' : ''}" style="min-height:28px;padding:3px 9px;font-size:.72rem;" data-toggle-read="${vol.number}">✓ Lu</button>
                <button type="button" class="chip ${vol.lentTo ? 'purple-active active' : ''}" style="min-height:28px;padding:3px 9px;font-size:.72rem;" data-edit-lent="${vol.number}">🤝 ${vol.lentTo ? escapeHtml(vol.lentTo) : 'Prêter'}</button>
              </div>
              ${isLocked ? '' : `<button type="button" class="icon-btn" style="width:28px;height:28px;font-size:.78rem;" data-toggle-extra="${vol.number}">🖼️</button>`}
            </div>
            <div class="vol-prices">
              <div class="price-box"><span class="lbl">Neuf</span><input type="text" inputmode="decimal" class="num" value="${escapeHtml(formatPriceInput(r))}" data-price-field="retailPrice" data-vol="${vol.number}"><span class="cur">€</span></div>
              <div class="price-box"><span class="lbl">Payé</span><input type="text" inputmode="decimal" class="num" placeholder="—" value="${escapeHtml(hasPaid ? formatPriceInput(vol.paidPrice) : '')}" data-price-field="paidPrice" data-vol="${vol.number}"><span class="cur">€</span></div>
              <span class="vol-eco num ${ecoCls}" data-vol-eco="${vol.number}">${ecoText}</span>
            </div>
            ${isLocked ? '' : `
              <div class="vol-extra hidden" data-extra-row="${vol.number}">
                <input type="text" class="input" style="min-height:32px;font-size:.76rem;padding:5px 8px;" placeholder="URL jaquette du tome" value="${escapeHtml(vol.cover !== manga.cover ? (vol.cover || '') : '')}" data-cover-input="${vol.number}">
                <button type="button" class="btn secondary xs" data-save-cover="${vol.number}">OK</button>
              </div>
            `}
          </div>
        ` : ''}
      </div>
    `;
  }

  function bindVolumeCardEvents(cardEl, manga) {
    const thumbImg = cardEl.querySelector('.vol-thumb');
    if (thumbImg) {
      thumbImg.addEventListener('error', () => {
        if (thumbImg.dataset.fallbackApplied) return;
        thumbImg.dataset.fallbackApplied = '1';
        thumbImg.src = placeholderCover(manga.title);
      });
    }
    const toggleOwn = cardEl.querySelector('[data-toggle-own]');
    if (toggleOwn) toggleOwn.addEventListener('click', () => {
      const vol = ensureVolume(manga, parseInt(toggleOwn.dataset.toggleOwn, 10));
      vol.owned = !vol.owned;
      manga.updatedAt = Date.now();
      saveLibrary();
      replaceVolumeCard(manga, vol);
      updateModalHeaderStats(manga);
      refreshAll();
    });
    const setUnreadBtn = cardEl.querySelector('[data-set-unread]');
    if (setUnreadBtn) setUnreadBtn.addEventListener('click', () => {
      const vol = ensureVolume(manga, parseInt(setUnreadBtn.dataset.setUnread, 10));
      vol.read = false;
      manga.updatedAt = Date.now();
      saveLibrary();
      replaceVolumeCard(manga, vol);
      updateModalHeaderStats(manga);
      refreshAll();
    });
    const tRead = cardEl.querySelector('[data-toggle-read]');
    if (tRead) tRead.addEventListener('click', () => {
      const vol = ensureVolume(manga, parseInt(tRead.dataset.toggleRead, 10));
      vol.read = !vol.read;
      manga.updatedAt = Date.now();
      saveLibrary();
      replaceVolumeCard(manga, vol);
      updateModalHeaderStats(manga);
      refreshAll();
    });
    const lentBtn = cardEl.querySelector('[data-edit-lent]');
    if (lentBtn) lentBtn.addEventListener('click', () => {
      const vol = ensureVolume(manga, parseInt(lentBtn.dataset.editLent, 10));
      openDialog(`
        <div class="modal-header"><h3 class="modal-title">Prêt — ${escapeHtml(manga.title)} T.${vol.number}</h3><button class="icon-btn" id="lnClose" style="width:32px;height:32px;">✕</button></div>
        <div class="field"><label for="lnName">Prêté à</label><input class="input" id="lnName" value="${escapeHtml(vol.lentTo)}"></div>
        <div class="flex-row"><button class="btn sm" style="flex:1;" id="lnSave">Enregistrer</button></div>
      `);
      $('lnClose').onclick = closeDialog;
      $('lnSave').onclick = () => {
        vol.lentTo = $('lnName').value.trim();
        manga.updatedAt = Date.now();
        saveLibrary();
        closeDialog();
        replaceVolumeCard(manga, vol);
        updateModalHeaderStats(manga);
        refreshAll();
      };
    });
    const extraBtn = cardEl.querySelector('[data-toggle-extra]');
    if (extraBtn) extraBtn.addEventListener('click', () => cardEl.querySelector(`[data-extra-row="${extraBtn.dataset.toggleExtra}"]`)?.classList.toggle('hidden'));
    const saveCoverBtn = cardEl.querySelector('[data-save-cover]');
    if (saveCoverBtn) saveCoverBtn.addEventListener('click', () => {
      const vnum = parseInt(saveCoverBtn.dataset.saveCover, 10);
      const inp = cardEl.querySelector(`[data-cover-input="${vnum}"]`);
      const vol = ensureVolume(manga, vnum);
      if (vol.coverLocked) { showToast('Jaquette verrouillée', 'info'); return; }
      const url = safeUrl(inp.value);
      vol.cover = url || '';
      manga.updatedAt = Date.now();
      saveLibrary();
      replaceVolumeCard(manga, vol);
      showToast('Jaquette mise à jour', 'success');
    });
    cardEl.querySelectorAll('[data-price-field]').forEach((inp) => {
      const vnum = parseInt(inp.dataset.vol, 10);
      const field = inp.dataset.priceField;
      inp.addEventListener('input', () => {
        const vol = ensureVolume(manga, vnum);
        const val = parseDecimal(inp.value);
        if (field === 'retailPrice') { if (val !== null) vol.retailPrice = val; }
        else { vol.paidPrice = val; vol.paidPriceExplicit = val === 0; }
        updateModalHeaderStats(manga);
      });
      inp.addEventListener('change', () => { manga.updatedAt = Date.now(); saveLibrary(); refreshAll(); });
    });
  }

  function replaceVolumeCard(manga, vol) {
    const listEl = $('mdVolumesList');
    const oldEl = listEl?.querySelector(`[data-vol-card="${vol.number}"]`);
    if (!oldEl) return;
    const temp = document.createElement('div');
    temp.innerHTML = buildVolumeCardHtml(manga, vol);
    const newEl = temp.firstElementChild;
    bindVolumeCardEvents(newEl, manga);
    oldEl.replaceWith(newEl);
  }

  function renderModalVolumesList(manga) {
    const listEl = $('mdVolumesList');
    if (!listEl) return;
    const s = getMangaStats(manga);
    let vols = s.visibleVols;
    if (activeModalFilter === 'owned') vols = vols.filter((v) => v.owned);
    else if (activeModalFilter === 'missing') vols = vols.filter((v) => !v.owned);
    else if (activeModalFilter === 'unread') vols = vols.filter((v) => v.owned && !v.read);
    else if (activeModalFilter === 'lent') vols = vols.filter((v) => v.owned && v.lentTo);
    listEl.innerHTML = vols.map((v) => buildVolumeCardHtml(manga, v)).join('');
    listEl.querySelectorAll('[data-vol-card]').forEach((card) => bindVolumeCardEvents(card, manga));
  }

  function renderMangaModalFull(manga) {
    const s = getMangaStats(manga);
    const cov = cacheBustedUrl(safeUrl(manga.cover) || placeholderCover(manga.title), manga.updatedAt);
    const sheet = $('mangaModalSheet');
    sheet.innerHTML = `
      <div class="modal-header">
        <div style="min-width:0;flex:1;"><h2 class="modal-title">${escapeHtml(manga.title)}</h2></div>
        <button class="icon-btn" id="mdClose">✕</button>
      </div>
      <div class="detail-hero">
        <img src="${escapeHtml(cov)}" class="detail-cover" alt="" referrerpolicy="no-referrer">
        <div class="detail-meta">
          <div class="hint num" id="mdVolSummary" style="color:var(--text);font-weight:700;"></div>
          <div class="progress"><div class="progress-fill ${s.isComplete ? 'done' : ''}" id="mdProgressFill" style="width:${s.progress}%;"></div></div>
          <div class="fin-row num" id="mdFinSummary"></div>
        </div>
      </div>
      <div class="action-grid">
        <button type="button" class="btn secondary sm" id="mdFetchCovers" style="grid-column:1/-1;">🖼️ Récupérer les jaquettes des tomes</button>
        <button type="button" class="btn sm" id="mdUploadCover">📤 Envoyer jaquette</button>
        <button type="button" class="btn secondary sm" id="mdReportIssue">🚩 Signaler</button>
        <div id="mdCoverFetchStatus" class="hint ${manga.lastCoverFetchStatus ? '' : 'hidden'}" style="grid-column:1/-1;">${escapeHtml(manga.lastCoverFetchStatus || '')}</div>
      </div>
      <div class="vol-list" id="mdVolumesList"></div>
      <div class="danger-zone"><button type="button" class="btn danger sm full" id="mdDeleteSeries">🗑️ Supprimer cette série</button></div>
    `;
    updateModalHeaderStats(manga);
    renderModalVolumesList(manga);
    $('mdClose').onclick = closeMangaModal;
    $('mdFetchCovers').onclick = () => fetchVolumeCoversForManga(manga, { force: true, silent: false });
    $('mdUploadCover').onclick = () => {
      openDialog(`
        <div class="modal-header"><h3 class="modal-title">Proposition jaquette (ISBN-13)</h3><button class="icon-btn" id="ucClose" style="width:32px;height:32px;">✕</button></div>
        <div class="field"><label for="ucIsbn">ISBN-13 du tome</label><input type="text" inputmode="numeric" class="input num" id="ucIsbn" placeholder="978..."></div>
        <div class="field"><label for="ucVol">Numéro de tome</label><input type="number" min="1" class="input num" id="ucVol" value="1"></div>
        <button class="btn full" id="ucPick">Choisir l'image</button>
      `);
      $('ucClose').onclick = closeDialog;
      $('ucPick').onclick = () => {
        const isbn13 = $('ucIsbn').value.replace(/\D/g, '');
        const volNum = Math.max(1, parseInt($('ucVol').value, 10) || 1);
        if (isbn13.length < 13) { showToast('ISBN-13 (13 chiffres) requis', 'warning'); return; }
        const existingVol = manga.volumes.find((x) => x.number === volNum || (x.isbn13 && x.isbn13 === isbn13));
        if (existingVol?.coverLocked) {
          showToast('Jaquette déjà verrouillée pour ce tome', 'info');
          return;
        }
        closeDialog();
        triggerCoverFilePicker(
          isbn13,
          { seriesTitle: manga.title, edition: manga.edition, number: volNum },
          () => {
            const v = ensureVolume(manga, volNum);
            if (!v.isbn13) v.isbn13 = isbn13;
            v.pendingCoverReview = true;
            manga.updatedAt = Date.now();
            saveLibrary();
            renderMangaModalFull(manga);
            refreshAll();
          }
        );
      };
    };
    $('mdReportIssue').onclick = () => {
      const defaultIsbn = manga.volumes.find((v) => v.isbn13)?.isbn13 || '';
      openDialog(`
        <div class="modal-header"><h3 class="modal-title">Signaler une erreur</h3><button class="icon-btn" id="rpClose" style="width:32px;height:32px;">✕</button></div>
        <div class="field"><label for="rpIsbn">ISBN-13 concerné</label><input type="text" inputmode="numeric" class="input num" id="rpIsbn" value="${escapeHtml(defaultIsbn)}" placeholder="978..."></div>
        <div class="field"><label for="rpReason">Motif</label>
          <select class="select" id="rpReason">
            <option value="bad_cover">Mauvaise jaquette</option>
            <option value="wrong_isbn_or_number">Mauvais ISBN ou numéro de tome</option>
            <option value="duplicate">Doublon</option>
            <option value="other">Autre</option>
          </select>
        </div>
        <div class="field"><label for="rpComment">Commentaire (optionnel)</label><input type="text" class="input" id="rpComment" placeholder="Ex : édition Prestige au lieu de Standard"></div>
        <button class="btn full" id="rpSend">Envoyer le signalement</button>
      `);
      $('rpClose').onclick = closeDialog;
      $('rpSend').onclick = async () => {
        const isbn13 = $('rpIsbn').value.replace(/\D/g, '');
        const reason = $('rpReason').value;
        const comment = $('rpComment').value.trim();
        const token = await refreshSessionIfNeeded();
        if (!token) { showToast('Connecte-toi dans Compte pour signaler', 'warning'); return; }
        if (isbn13.length < 13) { showToast('ISBN-13 invalide', 'warning'); return; }
        try {
          const res = await fetch(`${getBackendUrl()}/api/reports`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ isbn13, reason, comment })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { showToast(data?.error || 'Erreur signalement', 'error'); return; }
          closeDialog();
          showToast('Signalement envoyé', 'success');
        } catch (_) {
          showToast('Backend inaccessible', 'error');
        }
      };
    };
    $('mdDeleteSeries').onclick = () => {
      const idx = library.findIndex((m) => m.id === manga.id);
      if (idx === -1) return;
      const snapshot = JSON.parse(JSON.stringify(manga));
      library.splice(idx, 1);
      saveLibrary();
      closeMangaModal();
      refreshAll();
      showToast(`« ${snapshot.title} » supprimée`, 'info', () => {
        library.splice(Math.min(idx, library.length), 0, snapshot);
        saveLibrary();
        refreshAll();
      });
    };
  }

  /* ================= SCANNER / ISBN (v2) ================= */
  async function handleDetectedIsbn(isbn) {
    if (scannerBusy) return;
    scannerBusy = true;
    try {
      const res = await fetch(`${getBackendUrl()}/api/isbn/${encodeURIComponent(isbn)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data?.error || 'ISBN invalide', 'warning');
        scannerBusy = false;
        return;
      }

      stopScanner();

      if (data.status === 'found' && data.volume) {
        const v = data.volume;
        const seriesTitle = v.seriesTitle || v.title || 'Sans titre';
        const volNum = Number(v.number) || 1;
        const coverUrl = safeUrl(v.coverUrl);
        openDialog(`
          <div class="modal-header"><h3 class="modal-title">${escapeHtml(seriesTitle)} — T.${volNum}</h3><button class="icon-btn" id="scClose" style="width:32px;height:32px;">✕</button></div>
          <div class="field"><label for="scStatus">État à l'ajout</label>
            <select class="select" id="scStatus">
              <option value="unread">À lire</option>
              <option value="read">Lu</option>
              <option value="lent">Prêté</option>
            </select>
          </div>
          <div class="field hidden" id="scLentWrap"><label for="scLentTo">Prêté à</label><input class="input" id="scLentTo" placeholder="Prénom ou nom"></div>
          <button class="btn full" id="scAdd">Ajouter</button>
        `);
        $('scClose').onclick = closeDialog;
        $('scStatus').onchange = () => $('scLentWrap').classList.toggle('hidden', $('scStatus').value !== 'lent');
        $('scAdd').onclick = () => {
          const initialStatus = $('scStatus').value;
          const lentTo = initialStatus === 'lent' ? $('scLentTo').value.trim() : '';
          closeDialog();
          addMangaToLibrary({
            id: `ed_${v.editionId || v.isbn13}`,
            title: seriesTitle,
            searchTitle: seriesTitle,
            cover: '',
            totalVolumes: volNum,
            edition: v.edition || 'Standard',
            ownVolume: volNum,
            volumeCover: coverUrl,
            volumeIsbn13: v.isbn13,
            coverLocked: Boolean(v.coverLocked) || Boolean(coverUrl),
            initialStatus,
            lentTo
          });
        };
        return;
      }

      const sug = data.suggestion || {};
      const isbn13 = data.isbn13 || String(isbn).replace(/\D/g, '');
      showToast('ISBN absent du catalogue : ouvre admin.html ou ajoute en local', 'info');
      openManualAddModal(sug.seriesTitle || '');
      if ($('manIsbn')) $('manIsbn').value = isbn13;
      if (sug.number && $('manTotal')) $('manTotal').value = String(sug.number);
    } catch (_) {
      showToast('Erreur vérification ISBN', 'error');
      scannerBusy = false;
    }
  }

  async function startScanner(mode = 'add') {
    scannerMode = mode;
    scannerBusy = false;
    $('scannerModal').classList.add('open');
    if ('BarcodeDetector' in window) {
      try {
        videoStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
        const video = $('scannerVideo');
        video.srcObject = videoStream;
        await video.play();
        const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a'] });
        scanLoopActive = true;
        const loop = async () => {
          if (!scanLoopActive) return;
          if (!scannerBusy && video.readyState >= 2) {
            try {
              const codes = await detector.detect(video);
              if (codes.length && codes[0].rawValue) handleDetectedIsbn(codes[0].rawValue);
            } catch (_) {}
          }
          if (scanLoopActive) requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        return;
      } catch (_) {}
    }
    stopScanner();
    openManualIsbnModal(mode);
  }

  function stopScanner() {
    scanLoopActive = false;
    scannerBusy = false;
    $('scannerModal').classList.remove('open');
    if (videoStream) { videoStream.getTracks().forEach((t) => t.stop()); videoStream = null; }
    if (html5QrInstance) { html5QrInstance.stop().catch(() => {}); html5QrInstance = null; }
  }

  function openManualIsbnModal(mode = 'add') {
    openDialog(`
      <div class="modal-header"><h3 class="modal-title">Ajouter par ISBN</h3><button class="icon-btn" id="miClose" style="width:32px;height:32px;">✕</button></div>
      <div class="field"><label for="miInput">ISBN-13</label><input type="text" inputmode="numeric" class="input num" id="miInput" placeholder="978..."></div>
      <button class="btn full" id="miGo">Rechercher</button>
    `);
    $('miClose').onclick = closeDialog;
    $('miGo').onclick = () => {
      const code = $('miInput').value.replace(/[^0-9X]/gi, '');
      if (code.length < 10) { showToast('ISBN invalide', 'warning'); return; }
      closeDialog();
      scannerMode = mode;
      handleDetectedIsbn(code);
    };
  }

  /* ================= BACKUP / IMPORT / EXPORT ================= */
  function exportJsonFile() {
    const blob = new Blob([JSON.stringify(library, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `manga_collect_backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    settings.lastBackup = getTodayLabel();
    saveSettings();
    updateBackupLabel();
  }

  async function shareJson() {
    const jsonStr = JSON.stringify(library, null, 2);
    try { await navigator.clipboard.writeText(jsonStr); showToast('JSON copié', 'success'); } catch (_) {}
  }

  function exportCsv() {
    const rows = [['Série', 'Édition', 'Tome', 'ISBN-13', 'Verrouillé', 'Possédé', 'Lu', 'Prix neuf', 'Prix payé']];
    library.forEach((m) => getMangaStats(m).visibleVols.forEach((v) => rows.push([m.title, m.edition, v.number, v.isbn13 || '', v.coverLocked ? 'Oui' : 'Non', v.owned ? 'Oui' : 'Non', v.read ? 'Oui' : 'Non', v.retailPrice, v.paidPrice ?? ''])));
    const blob = new Blob(['\uFEFF' + rows.map((r) => r.join(';')).join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `manga_collect_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function openPasteImportModal() {
    openDialog(`
      <div class="modal-header"><h3 class="modal-title">Coller JSON</h3><button class="icon-btn" id="piClose" style="width:32px;height:32px;">✕</button></div>
      <textarea class="textarea" id="piText"></textarea>
      <button class="btn full" id="piParse">Importer</button>
    `);
    $('piClose').onclick = closeDialog;
    $('piParse').onclick = () => processImportedJsonText($('piText').value);
  }

  function getMangaMergeKey(manga) {
    const volumes = Array.isArray(manga?.volumes) ? manga.volumes : [];
    const firstIsbn = volumes
      .map((v) => String(v?.isbn13 || '').replace(/\D/g, ''))
      .find((isbn) => isbn.length >= 10);
    if (firstIsbn) return `isbn:${firstIsbn}`;

    const normTitle = normalizeMatchText(manga?.title || '');
    const normEdition = normalizeMatchText(manga?.edition || 'Standard');
    return `series:${normTitle}|${normEdition}`;
  }

  function mergeVolumeData(baseVol, incomingVol, basePrice) {
    const a = normalizeVolume(baseVol, basePrice, '', false);
    const b = normalizeVolume(incomingVol, basePrice, '', false);

    const hasPaidA = a.paidPrice !== null && a.paidPrice !== undefined && Number.isFinite(a.paidPrice);
    const hasPaidB = b.paidPrice !== null && b.paidPrice !== undefined && Number.isFinite(b.paidPrice);

    return {
      ...a,
      isbn13: a.isbn13 || b.isbn13 || '',
      owned: Boolean(a.owned || b.owned),
      read: Boolean(a.read || b.read),
      sealed: Boolean(a.sealed || b.sealed),
      lentTo: a.lentTo || b.lentTo || '',
      cover: (a.coverLocked ? a.cover : (b.cover || a.cover)) || '',
      coverLocked: Boolean(a.coverLocked || b.coverLocked),
      pendingCoverReview: Boolean(a.pendingCoverReview && !a.coverLocked) || Boolean(b.pendingCoverReview && !b.coverLocked),
      retailPrice: Number.isFinite(a.retailPrice) ? a.retailPrice : b.retailPrice,
      paidPrice: hasPaidA ? a.paidPrice : (hasPaidB ? b.paidPrice : null),
      paidPriceExplicit: Boolean(a.paidPriceExplicit || b.paidPriceExplicit)
    };
  }

  function mergeMangaSeries(existingManga, incomingManga) {
    const basePrice = parseDecimal(existingManga.defaultPrice) ?? parseDecimal(incomingManga.defaultPrice) ?? settings.defaultPrice;
    const volMap = new Map();

    (existingManga.volumes || []).forEach((v) => {
      volMap.set(v.number, normalizeVolume(v, basePrice, existingManga.cover, false));
    });

    (incomingManga.volumes || []).forEach((v) => {
      const num = Math.max(1, parseInt(v?.number, 10) || 1);
      const existingVol = volMap.get(num);
      volMap.set(num, existingVol ? mergeVolumeData(existingVol, v, basePrice) : normalizeVolume(v, basePrice, incomingManga.cover, false));
    });

    const maxVolNum = volMap.size ? Math.max(...volMap.keys()) : 1;
    const totalVolumes = Math.max(1, existingManga.totalVolumes || 1, incomingManga.totalVolumes || 1, maxVolNum);

    return normalizeManga({
      ...existingManga,
      title: existingManga.title || incomingManga.title,
      searchTitle: existingManga.searchTitle || incomingManga.searchTitle,
      cover: safeUrl(existingManga.cover) || safeUrl(incomingManga.cover) || '',
      totalVolumes,
      defaultPrice: basePrice,
      edition: existingManga.edition || incomingManga.edition || 'Standard',
      pubStatus: existingManga.pubStatus || incomingManga.pubStatus || '',
      notes: existingManga.notes || incomingManga.notes || '',
      addedAt: Math.min(existingManga.addedAt || Date.now(), incomingManga.addedAt || Date.now()),
      updatedAt: Date.now(),
      volumes: [...volMap.values()].sort((a, b) => a.number - b.number)
    }, false);
  }

  function mergeLibrariesAntiDuplicate(currentLib, importedRawList) {
    const mergedMap = new Map();
    const order = [];
    let addedSeries = 0;
    let mergedSeries = 0;

    (currentLib || []).forEach((raw) => {
      const normalized = normalizeManga(raw, false);
      const key = getMangaMergeKey(normalized);
      if (mergedMap.has(key)) {
        mergedMap.set(key, mergeMangaSeries(mergedMap.get(key), normalized));
      } else {
        mergedMap.set(key, normalized);
        order.push(key);
      }
    });

    (importedRawList || []).forEach((raw) => {
      const normalized = normalizeManga(raw, false);
      const key = getMangaMergeKey(normalized);
      if (mergedMap.has(key)) {
        mergedMap.set(key, mergeMangaSeries(mergedMap.get(key), normalized));
        mergedSeries++;
      } else {
        mergedMap.set(key, normalized);
        order.push(key);
        addedSeries++;
      }
    });

    return {
      mergedLibrary: order.map((k) => mergedMap.get(k)),
      addedSeries,
      mergedSeries
    };
  }

  function processImportedJsonText(text) {
    try {
      const parsed = JSON.parse(String(text || '').trim());
      const rawList = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.library) ? parsed.library : null);
      if (!rawList) {
        showToast('JSON invalide : tableau attendu', 'error');
        return;
      }

      const { mergedLibrary, addedSeries, mergedSeries } = mergeLibrariesAntiDuplicate(library, rawList);
      library = mergedLibrary;
      saveLibrary();
      closeDialog();
      refreshAll();
      showToast(`Import fusionné : +${addedSeries} série(s), ${mergedSeries} fusionnée(s)`, 'success');
    } catch (_) { showToast('JSON invalide', 'error'); }
  }

  /* ================= EVENTS ================= */
  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    $('btnViewToggle').onclick = () => { settings.viewMode = settings.viewMode === 'grid' ? 'list' : 'grid'; saveSettings(); updateViewToggleIcon(); renderLibrary(); };
    $('btnQuickScanCheck').onclick = () => startScanner('check');
    $('btnScanAdd').onclick = () => startScanner('add');
    $('btnManualIsbn').onclick = () => openManualIsbnModal('add');
    $('btnManualAdd').onclick = () => openManualAddModal('');
    $('btnScannerClose').onclick = stopScanner;
    $('btnScannerManual').onclick = () => { const m = scannerMode; stopScanner(); openManualIsbnModal(m); };
    $('btnStatsSeeAll')?.addEventListener('click', () => switchTab('library'));
    $('libSearch').addEventListener('input', () => { $('libSearchClear').classList.toggle('visible', $('libSearch').value.length > 0); renderLibrary(); });
    $('libSearchClear').onclick = () => { $('libSearch').value = ''; $('libSearchClear').classList.remove('visible'); renderLibrary(); };
    document.querySelectorAll('#libFilterChips .chip').forEach((chip) => chip.addEventListener('click', () => {
      const nextFilter = VALID_FILTERS.includes(chip.dataset.filter) ? chip.dataset.filter : 'all';
      settings.filter = nextFilter;
      saveSettings();
      document.querySelectorAll('#libFilterChips .chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === nextFilter));
      renderLibrary();
    }));
    $('libSort').onchange = () => { settings.sortBy = $('libSort').value; saveSettings(); renderLibrary(); };
    $('addSearchInput').addEventListener('input', () => {
      const q = $('addSearchInput').value.trim();
      $('addSearchClear').classList.toggle('visible', q.length > 0);
      clearTimeout(addSearchTimer);
      if (q.length < 2) { $('addSearchResults').innerHTML = ''; return; }
      addSearchTimer = setTimeout(() => runAniListSearch(q), 320);
    });
    $('addSearchClear').onclick = () => { $('addSearchInput').value = ''; $('addSearchClear').classList.remove('visible'); $('addSearchResults').innerHTML = ''; };
    $('wishTargetPrice').addEventListener('input', () => { settings.targetOccazPrice = $('wishTargetPrice').value; saveSettings(); renderWishlist(); });
    $('btnCopyWishlist').onclick = async () => {
      const lines = library.map((m) => ({ m, s: getMangaStats(m) })).filter(({ s }) => !s.isComplete).map(({ m, s }) => `• ${m.title} : ${formatRanges(s.missing).join(', ')}`);
      if (lines.length) { await navigator.clipboard.writeText(lines.join('\n')); showToast('Liste copiée', 'success'); }
    };
    ['lotSeries', 'lotVolumesInput', 'lotPriceInput'].forEach((id) => { $(id).addEventListener('input', updateLotCalc); $(id).addEventListener('change', updateLotCalc); });
    $('btnExportJson').onclick = exportJsonFile;
    $('btnCopyJson').onclick = shareJson;
    $('btnExportCsv').onclick = exportCsv;
    $('btnImportPaste').onclick = openPasteImportModal;
    $('btnImportFile').onclick = () => $('importFileInput').click();
    $('importFileInput').onchange = (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const r = new FileReader();
      r.onload = (ev) => processImportedJsonText(ev.target.result);
      r.readAsText(file);
      e.target.value = '';
    };

    if ($('backendUrlInput')) {
      $('backendUrlInput').onchange = () => {
        settings.backendUrl = $('backendUrlInput').value.trim().replace(/\/+$/, '') || DEFAULT_BACKEND_URL;
        saveSettings();
        updateAuthUI();
        pullCollectionFromBackend();
      };
    }
    if ($('btnAuthLogin')) {
      $('btnAuthLogin').onclick = async () => {
        const email = $('authEmail').value.trim();
        const password = $('authPassword').value;
        if (!email || !password) { showToast('Email et mot de passe requis', 'warning'); return; }
        try { await signInWithEmail(email, password); } catch (e) { showToast(e.message, 'error'); }
      };
    }
    if ($('btnAuthSignup')) {
      $('btnAuthSignup').onclick = async () => {
        const email = $('authEmail').value.trim();
        const password = $('authPassword').value;
        if (!email || !password) { showToast('Email et mot de passe requis', 'warning'); return; }
        try { await signUpWithEmail(email, password); } catch (e) { showToast(e.message, 'error'); }
      };
    }
    if ($('btnAuthLogout')) {
      $('btnAuthLogout').onclick = () => {
        saveAuthSession(null);
        showToast('Déconnecté', 'info');
      };
    }

    $('gateBackendUrl')?.addEventListener('change', () => {
      settings.backendUrl = $('gateBackendUrl').value.trim().replace(/\/+$/, '') || DEFAULT_BACKEND_URL;
      saveSettings();
      updateAuthUI();
    });
    $('btnGateLogin')?.addEventListener('click', async () => {
      const email = $('gateEmail').value.trim();
      const password = $('gatePassword').value;
      if (!email || !password) { showToast('Email et mot de passe requis', 'warning'); return; }
      try {
        offlineBypass = false;
        await signInWithEmail(email, password);
        updateAuthUI();
      } catch (e) { showToast(e.message, 'error'); }
    });
    $('btnGateSignup')?.addEventListener('click', async () => {
      const email = $('gateEmail').value.trim();
      const password = $('gatePassword').value;
      if (!email || !password) { showToast('Email et mot de passe requis', 'warning'); return; }
      try {
        offlineBypass = false;
        await signUpWithEmail(email, password);
        updateAuthUI();
      } catch (e) { showToast(e.message, 'error'); }
    });
    $('btnGateOffline')?.addEventListener('click', () => {
      offlineBypass = true;
      updateAuthUI();
      showToast('Mode local activé', 'info');
    });

    $('toggleAmoled').onchange = () => { settings.amoled = $('toggleAmoled').checked; saveSettings(); applySettingsUI(); };
    $('globalDefaultPrice').onchange = () => { const p = parseDecimal($('globalDefaultPrice').value); if (p !== null) { settings.defaultPrice = p; saveSettings(); } };
    $('btnResetAll').onclick = () => showConfirm('Réinitialiser ?', 'Tout effacer ?', 'Effacer', () => {
      library = [];
      settings.lastBackup = null;
      saveSettings();
      saveLibrary();
      updateBackupLabel();
      refreshAll();
    }, true);
    $('mangaModal').addEventListener('click', (e) => { if (e.target === $('mangaModal')) closeMangaModal(); });
    $('dialogModal').addEventListener('click', (e) => { if (e.target === $('dialogModal')) closeDialog(); });
  }

  loadState();
  loadAuthSession();
  bindEvents();
  refreshAll();
  pullCollectionFromBackend().finally(() => {
    if (!getSupabaseAccessToken()) {
      syncCatalogCoversForLibrary({ silent: true, force: true }).catch(() => {});
    }
  });
})();