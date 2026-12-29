(() => {
  'use strict';

  /* ================= CONSTANTS & STATE ================= */
  const STORAGE_KEY_V2 = 'mangaLibraryMobileV2';
  const STORAGE_KEY_V1 = 'mangaLibraryMobileV1';
  const SETTINGS_KEY = 'mangaCollectSettingsV2';
  const EDITIONS = ['Standard', 'Prestige', 'Deluxe', 'Perfect', 'Double', 'Coffret', 'Collector', 'Grand format', 'Intégrale'];

  let library = [];
  let settings = {
    viewMode: 'list', // 'list' | 'grid'
    amoled: false,
    defaultPrice: 7.20,
    sortBy: 'recent',
    filter: 'all',
    targetOccazPrice: '',
    googleBooksApiKey: '',
    lastBackup: null
  };

  let activeModalId = null;
  let activeModalFilter = 'all';
  let addSearchTimer = null;
  let pendingAddRequest = 0;
  const activeCoverFetches = new Set();

  // Scanner state
  let scannerMode = 'add'; // 'add' | 'check'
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

  /* ================= NORMALIZATION / MIGRATION ================= */
  function normalizeVolume(v, defaultPrice, defaultCover, isV1Migration = false) {
    const num = Math.max(1, parseInt(v?.number, 10) || 1);
    const owned = Boolean(v?.owned);
    const retail = parseDecimal(v?.retailPrice);
    let paid = parseDecimal(v?.paidPrice);

    // En v1, paidPrice valait 0 par défaut quand non renseigné → convertir en null
    if (isV1Migration && paid === 0) paid = null;
    // Sur les tomes non possédés, un prix 0 d'origine devient null
    if (!owned && paid === 0 && v?.paidPriceExplicit !== true) paid = null;

    return {
      number: num,
      owned,
      read: Boolean(v?.read),
      sealed: Boolean(v?.sealed),
      lentTo: typeof v?.lentTo === 'string' ? v.lentTo.trim() : '',
      cover: safeUrl(v?.cover) || safeUrl(defaultCover) || '',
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

    // Dédupliquer par numéro de tome
    const byNum = new Map();
    rawVols.forEach((v) => {
      const nv = normalizeVolume(v, basePrice, cover, isV1Migration);
      byNum.set(nv.number, nv);
    });

    const maxVolNum = byNum.size ? Math.max(...byNum.keys()) : 0;
    let totalVolumes = Math.max(1, parseInt(m?.totalVolumes, 10) || maxVolNum || 1);

    for (let i = 1; i <= totalVolumes; i++) {
      if (!byNum.has(i)) {
        byNum.set(i, normalizeVolume({ number: i, owned: false, retailPrice: basePrice, paidPrice: null }, basePrice, cover, false));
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
      edition: EDITIONS.includes(m?.edition) ? m.edition : 'Standard',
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
  function loadState() {
    try {
      const savedSettings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (savedSettings && typeof savedSettings === 'object') {
        settings = { ...settings, ...savedSettings };
      }
    } catch (_) {}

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

    library = (loaded || []).map((m) => normalizeManga(m, fromV1));
    if (fromV1 && library.length > 0) {
      saveLibrary();
      showToast(`Collection v1 migrée (${library.length} séries)`, 'success');
    }
    applySettingsUI();
  }

  function saveLibrary() {
    try {
      localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(library));
    } catch (e) {
      showToast('Stockage plein : exporte une sauvegarde JSON !', 'error');
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_) {}
  }

  function applySettingsUI() {
    document.body.classList.toggle('amoled', Boolean(settings.amoled));
    const metaTheme = $('metaThemeColor');
    if (metaTheme) metaTheme.setAttribute('content', settings.amoled ? '#000000' : '#0b0b0f');
    $('toggleAmoled').checked = Boolean(settings.amoled);
    $('globalDefaultPrice').value = formatPriceInput(settings.defaultPrice);
    if ($('googleBooksApiKey')) $('googleBooksApiKey').value = settings.googleBooksApiKey || '';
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
  }

  /* ================= RENDER ALL ================= */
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
    const q = $('libSearch').value.trim().toLowerCase();
    const filter = settings.filter || 'all';

    let items = library.map((manga) => ({ manga, stats: getMangaStats(manga) }));

    if (q) {
      items = items.filter(({ manga }) =>
        manga.title.toLowerCase().includes(q) ||
        manga.searchTitle.toLowerCase().includes(q) ||
        (manga.edition || '').toLowerCase().includes(q)
      );
    }

    if (filter === 'incomplete') items = items.filter(({ stats }) => !stats.isComplete);
    else if (filter === 'complete') items = items.filter(({ stats }) => stats.isComplete);
    else if (filter === 'releasing') items = items.filter(({ manga }) => manga.pubStatus === 'RELEASING');
    else if (filter === 'unread') items = items.filter(({ stats }) => stats.ownedCount > stats.readCount);
    else if (filter === 'sealed') items = items.filter(({ stats }) => stats.sealedCount > 0);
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
          <p>Ajoute un manga par recherche ou scan ISBN, ou importe ta sauvegarde JSON v1 depuis l'onglet Stats.</p>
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
        const cov = safeUrl(manga.cover) || placeholderCover(manga.title);
        let topBadge = '';
        if (stats.isComplete) {
          topBadge = manga.pubStatus === 'RELEASING'
            ? `<span class="grid-badge rel">À jour</span>`
            : `<span class="grid-badge done">✓</span>`;
        } else {
          topBadge = `<span class="grid-badge num">-${stats.missingCount}</span>`;
        }
        return `
          <div class="grid-card" data-open-manga="${escapeHtml(manga.id)}">
            <img src="${escapeHtml(cov)}" alt="${escapeHtml(manga.title)}" loading="lazy">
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
        const cov = safeUrl(manga.cover) || placeholderCover(manga.title);
        const statusBadge = stats.isComplete
          ? (manga.pubStatus === 'RELEASING'
              ? '<span class="badge releasing">À jour</span>'
              : '<span class="badge complete">Complet</span>')
          : '<span class="badge incomplete">Incomplet</span>';

        const extraBadges = [];
        if (manga.edition && manga.edition !== 'Standard') extraBadges.push(`<span class="badge edition">${escapeHtml(manga.edition)}</span>`);
        if (stats.lentCount > 0) extraBadges.push(`<span class="badge lent">${stats.lentCount} prêté${stats.lentCount > 1 ? 's' : ''}</span>`);
        if (stats.unpricedCount > 0) extraBadges.push(`<span class="badge unpriced">${stats.unpricedCount} sans prix</span>`);

        const missingChips = !stats.isComplete
          ? `<div class="missing-row">
               <span class="missing-label">Manque :</span>
               ${formatRanges(stats.missing).map((r) => `<span class="m-chip num">${escapeHtml(r)}</span>`).join('')}
             </div>`
          : '';

        const sav = formatSavingsText(stats.savings, stats.savingsPct, stats.pricedCount);

        return `
          <div class="manga-card" data-open-manga="${escapeHtml(manga.id)}">
            <div class="manga-card-top">
              <img src="${escapeHtml(cov)}" class="cover" alt="${escapeHtml(manga.title)}" loading="lazy">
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

    // Populate lot calculator series select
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
      container.innerHTML = `
        <div class="empty-state" style="margin:0;">
          <div class="big-emoji">🎉</div>
          <h3>Aucun tome manquant !</h3>
          <p>Toutes tes séries enregistrées sont complètes (ou à jour).</p>
        </div>
      `;
      return;
    }

    container.innerHTML = incomplete.map(({ manga, stats }) => {
      const cov = safeUrl(manga.cover) || placeholderCover(manga.title);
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
            <img src="${escapeHtml(cov)}" class="cover" style="width:50px;height:74px;" alt="" loading="lazy">
            <div style="flex:1;min-width:0;">
              <div style="font-weight:800;font-size:.96rem;color:var(--text);">${escapeHtml(manga.title)}</div>
              <div class="hint num">${stats.missingCount} manquant${stats.missingCount > 1 ? 's' : ''} • Neuf est. ${formatEuro(missRetail)}</div>
              <div class="hint num" style="color:var(--muted);">Plages : ${escapeHtml(formatRanges(stats.missing).join(', '))}</div>
            </div>
          </div>
          <div class="missing-row">
            ${shown.map((n) => `<button type="button" class="m-chip clickable num" data-quick-own="${escapeHtml(manga.id)}" data-vol="${n}" title="Marquer possédé">T.${n} +</button>`).join('')}
            ${extra > 0 ? `<span class="hint">+${extra} autres</span>` : ''}
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('[data-open-manga]').forEach((el) => {
      el.addEventListener('click', () => openMangaModal(el.dataset.openManga));
    });
    container.querySelectorAll('[data-quick-own]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mid = btn.dataset.quickOwn;
        const vnum = parseInt(btn.dataset.vol, 10);
        const manga = library.find((m) => m.id === mid);
        if (!manga) return;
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
    const mid = $('lotSeries').value;
    const manga = library.find((m) => m.id === mid);
    const nums = parseVolumeRanges($('lotVolumesInput').value);
    const price = parseDecimal($('lotPriceInput').value);

    if (!manga || !nums.length) {
      out.innerHTML = `<p class="hint" style="margin:0;">Indique les numéros des tomes (ex : <strong>7-14</strong>) et le prix du lot pour savoir s'il vaut le coup.</p>`;
      return;
    }

    const ownedDup = [];
    const useful = [];
    let usefulRetail = 0;

    nums.forEach((n) => {
      const v = manga.volumes.find((x) => x.number === n);
      if (v && v.owned) ownedDup.push(n);
      else {
        useful.push(n);
        usefulRetail += v && Number.isFinite(v.retailPrice) ? v.retailPrice : manga.defaultPrice;
      }
    });

    if (useful.length === 0) {
      out.innerHTML = `<div class="verdict-box bad"><strong>⚠️ Que des doublons !</strong><span class="hint">Tu possèdes déjà tous ces tomes (${escapeHtml(formatRanges(ownedDup).join(', '))}).</span></div>`;
      return;
    }

    if (price === null) {
      out.innerHTML = `<div class="verdict-box"><div class="hint num">Tomes utiles : <strong>${useful.length}</strong> (${escapeHtml(formatRanges(useful).join(', '))}) • Doublons : <strong>${ownedDup.length}</strong><br>Valeur neuf des utiles : <strong>${formatEuro(usefulRetail)}</strong>. Entre le prix du lot pour le verdict.</div></div>`;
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
        <div class="hint num" style="color:var(--text);">
          <strong>${useful.length} utile${useful.length > 1 ? 's' : ''}</strong> (${escapeHtml(formatRanges(useful).join(', '))})
          ${ownedDup.length ? ` • <span class="c-amber">${ownedDup.length} doublon${ownedDup.length > 1 ? 's' : ''}</span> (${escapeHtml(formatRanges(ownedDup).join(', '))})` : ''}
        </div>
        <div class="hint num">Coût réel par tome manquant : <strong style="color:var(--text);">${formatEuro(costPerUseful)}</strong> (neuf est. ${formatEuro(usefulRetail / useful.length)})</div>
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
      <div class="stat-tile">
        <span class="lbl">Séries / Tomes</span>
        <span class="val num">${library.length} / ${owned}</span>
        <span class="sub num">${missing} manquant${missing > 1 ? 's' : ''}</span>
      </div>
      <div class="stat-tile">
        <span class="lbl">Progression lecture</span>
        <span class="val c-green num">${readPct}%</span>
        <span class="sub num">${read} lus • ${sealed} scellé${sealed > 1 ? 's' : ''}</span>
      </div>
      <div class="stat-tile">
        <span class="lbl">Prix moyen payé</span>
        <span class="val num">${avgPaid !== null ? formatEuro(avgPaid) : '—'}</span>
        <span class="sub num">${avgRetail !== null ? `Neuf moy. ${formatEuro(avgRetail)}` : 'Aucun prix saisi'}</span>
      </div>
      <div class="stat-tile">
        <span class="lbl">Économie globale</span>
        <span class="val num ${savings >= 0 ? 'c-green' : 'c-red'}">${pricedCount > 0 ? (savings >= 0 ? '-' : '+') + formatEuro(Math.abs(savings)) : '—'}</span>
        <span class="sub num">${pricedCount > 0 ? `${savings >= 0 ? '-' : '+'}${pct}% (${pricedCount} chiffrés)` : `Valeur neuf ${formatEuro(retailAll)}`}</span>
      </div>
    `;

    const totalPool = Math.max(1, owned + missing);
    const unread = Math.max(0, owned - read - sealed);
    const pctReadBar = (read / totalPool) * 100;
    const pctSealedBar = (sealed / totalPool) * 100;
    const pctUnreadBar = (unread / totalPool) * 100;
    const pctMissBar = (missing / totalPool) * 100;

    $('statsStackBar').innerHTML = `
      <div style="width:${pctReadBar}%;background:var(--green);"></div>
      <div style="width:${pctSealedBar}%;background:var(--blue);"></div>
      <div style="width:${pctUnreadBar}%;background:var(--accent);"></div>
      <div style="width:${pctMissBar}%;background:var(--surface-3);"></div>
    `;
    $('statsLegend').innerHTML = `
      <span><i style="background:var(--green)"></i>Lus (${read})</span>
      <span><i style="background:var(--blue)"></i>Scellés (${sealed})</span>
      <span><i style="background:var(--accent)"></i>Possédés non lus (${unread})</span>
      <span><i style="background:var(--surface-3)"></i>Manquants (${missing})</span>
    `;

    // Series chart
    const chartData = library
      .map((m) => ({ m, s: getMangaStats(m) }))
      .filter(({ s }) => s.ownedCount > 0)
      .sort((a, b) => b.s.retailAllOwned - a.s.retailAllOwned)
      .slice(0, 8);

    const maxRetail = chartData.length ? Math.max(...chartData.map((x) => Math.max(x.s.retailAllOwned, x.s.paidSum)), 1) : 1;
    $('statsChartCard').classList.toggle('hidden', chartData.length === 0);
    $('statsSeriesChart').innerHTML = chartData.map(({ m, s }) => {
      const rw = (s.retailAllOwned / maxRetail) * 100;
      const pw = (s.paidSum / maxRetail) * 100;
      return `
        <div class="series-chart-row">
          <div class="series-chart-head">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.title)}</span>
            <span class="num c-muted" style="flex-shrink:0;"><span class="c-green">${formatEuro(s.paidSum)}</span> / ${formatEuro(s.retailAllOwned)}</span>
          </div>
          <div class="dual-bar">
            <div class="dual-bar-retail" style="width:${rw}%;"></div>
            <div class="dual-bar-paid" style="width:${pw}%;${s.paidSum > s.retailPricedOwned && s.pricedCount > 0 ? 'background:var(--accent);' : ''}"></div>
          </div>
        </div>
      `;
    }).join('');

    // Loans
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

  /* ================= ADD / SEARCH (ANILIST + KITSU) ================= */
  async function getExactVolumeCount(anilistVolumes, title) {
    if (anilistVolumes && anilistVolumes > 0) return anilistVolumes;
    try {
      const res = await fetch(`https://kitsu.io/api/edge/manga?filter[text]=${encodeURIComponent(title)}&page[limit]=1`, {
        headers: { 'Accept': 'application/vnd.api+json' }
      });
      const data = await res.json();
      const count = data?.data?.[0]?.attributes?.volumeCount;
      if (count && count > 0) return count;
    } catch (_) {}
    return null;
  }

    /* ================= ADD / SEARCH (ANILIST + GOOGLE BOOKS FR EN PARALLÈLE) ================= */
  function detectEditionFromTitle(rawTitle) {
    const t = String(rawTitle || '').toLowerCase();
    const map = [
      ['prestige', 'Prestige'],
      ['perfect', 'Perfect'],
      ['deluxe', 'Deluxe'],
      ['collector', 'Collector'],
      ['intégrale', 'Intégrale'],
      ['integrale', 'Intégrale'],
      ['grace field', 'Collector'],
      ['double', 'Double'],
      ['coffret', 'Coffret'],
      ['grand format', 'Grand format']
    ];
    for (const [needle, label] of map) {
      if (t.includes(needle)) return label;
    }
    return 'Standard';
  }

    async function runAniListSearch(query) {
    const reqId = ++pendingAddRequest;
    const container = $('addSearchResults');
    container.innerHTML = '<div class="hint" style="padding:10px 4px;">Recherche des éditions FR…</div>';

    let data;
    try {
      const res = await fetch(`http://localhost:3001/api/search?q=${encodeURIComponent(query)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (err) {
      if (reqId !== pendingAddRequest) return;
      container.innerHTML = `<div class="hint" style="padding:10px 4px;color:#f87171;">Backend inaccessible sur http://localhost:3001 (vérifie qu'il est bien lancé).</div>`;
      return;
    }

    if (reqId !== pendingAddRequest) return;

    // Compatible avec le reste de ta fonction (mangas + frResults)
    const mangas = (data.series || []).map((s) => ({
      id: Number(s.id) || s.id,
      title: { userPreferred: s.title, english: s.title, romaji: s.title },
      coverImage: { medium: s.cover, extraLarge: s.cover },
      volumes: s.totalVolumes,
      status: s.status,
      format: 'MANGA'
    }));

    const frResults = (data.editions || []).map((ed) => {
      const firstVol = ed.volumes?.[0] || {};
      const isbn13 = firstVol.isbn13 || '';
      const isSpecial = ed.edition && ed.edition !== 'Standard';
      return {
        id: ed.id,
        title: ed.seriesTitle,
        displayTitle: isSpecial ? `${ed.seriesTitle} — ${ed.edition}` : ed.seriesTitle,
        searchTitle: ed.seriesTitle,
        cover: ed.cover || firstVol.cover || '',
        edition: ed.edition || 'Standard',
        publisher: ed.publisher || '',
        isbn13,
        ownVolume: firstVol.number || null,
        isSpecial
      };
    });


    // Trier : éditions spéciales FR en premier
    frResults.sort((a, b) => Number(b.isSpecial) - Number(a.isSpecial));

    if (!mangas.length && !frResults.length) {
      container.innerHTML = `<div class="empty-state" style="margin:6px 0;"><p>Aucun résultat pour « ${escapeHtml(query)} ».</p><button class="btn secondary sm" id="notFoundManualBtn">Ajouter manuellement</button></div>`;
      $('notFoundManualBtn').onclick = () => openManualAddModal(query);
      return;
    }

    container.innerHTML = '';

    // 1. Résultats Google Books FR (Éditions françaises / spéciales)
    frResults.slice(0, 5).forEach((fr) => {
      const thumb = fr.cover || placeholderCover(fr.title);
      const already = library.some((x) => x.id === fr.id || (normalizeMatchText(x.title) === normalizeMatchText(fr.title) && x.edition === fr.edition));
      const badgeLabel = fr.publisher ? `Édition FR • ${fr.publisher}` : 'Édition FR';

      const card = document.createElement('div');
      card.className = 'manga-card';
      card.innerHTML = `
        <div class="manga-card-top" style="align-items:center;">
          <img src="${escapeHtml(thumb)}" class="cover" style="width:54px;height:80px;" alt="" loading="lazy">
          <div class="manga-info" style="gap:4px;">
            <span class="manga-title">${escapeHtml(fr.displayTitle)}</span>
            <div class="badges-row">
              <span class="badge releasing">${escapeHtml(badgeLabel)}</span>
              ${fr.edition !== 'Standard' ? `<span class="badge edition">${escapeHtml(fr.edition)}</span>` : ''}
            </div>
            <span class="hint num">${fr.isbn13 ? `ISBN : ${escapeHtml(fr.isbn13)}` : 'Édition française détectée'}</span>
          </div>
          <div>
            ${already
              ? `<button class="btn secondary xs" data-open>Ouvrir</button>`
              : `<button class="btn xs" data-add>Ajouter</button>`}
          </div>
        </div>
      `;

      const openBtn = card.querySelector('[data-open]');
      if (openBtn) {
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const match = library.find((x) => x.id === fr.id || (normalizeMatchText(x.title) === normalizeMatchText(fr.title) && x.edition === fr.edition));
          if (match) openMangaModal(match.id);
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
            totalVolumes: fr.ownVolume || 1,
            edition: fr.edition,
            ownVolume: fr.ownVolume,
            volumeCover: fr.cover
          });
        });
      }

      container.appendChild(card);
    });

    // 2. Résultats AniList (comportement d'origine conservé)
    mangas.forEach((m) => {
      const id = String(m.id);
      const title = m.title?.userPreferred || m.title?.english || m.title?.romaji || 'Sans titre';
      const searchTitle = m.title?.romaji || title;
      const thumb = safeUrl(m.coverImage?.medium) || safeUrl(m.coverImage?.extraLarge) || placeholderCover(title);
      const largeCover = safeUrl(m.coverImage?.extraLarge) || thumb;
      const isOneShot = m.format === 'ONE_SHOT' || m.volumes === 1;
      const pubStatus = m.format === 'ONE_SHOT' ? 'ONE_SHOT' : (m.status || '');
      const already = library.some((x) => x.id === id);

      let resolvedTotal = m.volumes || (isOneShot ? 1 : null);
      const statusLbl = pubStatus === 'RELEASING' ? ' • En cours' : (pubStatus === 'FINISHED' ? ' • Terminé' : '');
      const totalLabel = resolvedTotal ? (isOneShot && resolvedTotal === 1 ? 'One-shot (1 tome)' : `${resolvedTotal} tomes`) : 'Recherche total…';

      const card = document.createElement('div');
      card.className = 'manga-card';
      card.innerHTML = `
        <div class="manga-card-top" style="align-items:center;">
          <img src="${escapeHtml(thumb)}" class="cover" style="width:54px;height:80px;" alt="" loading="lazy">
          <div class="manga-info" style="gap:4px;">
            <span class="manga-title">${escapeHtml(title)}</span>
            <span class="hint num js-total">${escapeHtml(totalLabel + statusLbl)}</span>
          </div>
          <div>
            ${already
              ? `<button class="btn secondary xs" data-open>Ouvrir</button>`
              : `<button class="btn xs" data-add>Ajouter</button>`}
          </div>
        </div>
      `;

      card.addEventListener('click', () => {
        openSearchPreview({ id, title, searchTitle, cover: largeCover, totalVolumes: resolvedTotal || 1, pubStatus, isOneShot });
      });

      const openBtn = card.querySelector('[data-open]');
      if (openBtn) openBtn.addEventListener('click', (e) => { e.stopPropagation(); openMangaModal(id); });

      const addBtn = card.querySelector('[data-add]');
      if (addBtn) {
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          addMangaToLibrary({ id, title, searchTitle, cover: largeCover, totalVolumes: resolvedTotal || 1, pubStatus });
        });
      }

      container.appendChild(card);

      if (!resolvedTotal) {
        getExactVolumeCount(null, searchTitle || title).then((cnt) => {
          if (reqId !== pendingAddRequest) return;
          resolvedTotal = cnt || 1;
          const totalEl = card.querySelector('.js-total');
          if (totalEl) {
            totalEl.textContent = (cnt ? (cnt === 1 ? '1 tome' : `${cnt} tomes`) : 'Nb tomes inconnu') + statusLbl;
          }
        });
      }
    });
  }
  function openSearchPreview(info) {
    const exists = library.some((m) => m.id === info.id);
    const statusText = info.pubStatus === 'RELEASING' ? 'En cours' : info.pubStatus === 'FINISHED' ? 'Terminé' : info.pubStatus === 'ONE_SHOT' ? 'One-shot' : '—';
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Prévisualisation</h3>
        <button class="icon-btn" id="pvClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="detail-hero">
        <img src="${escapeHtml(info.cover || placeholderCover(info.title))}" class="detail-cover" style="width:88px;height:132px;" alt="">
        <div class="detail-meta">
          <strong style="font-size:1.05rem;">${escapeHtml(info.title)}</strong>
          <span class="hint num">Tomes détectés : <strong style="color:var(--text);">${info.totalVolumes}</strong></span>
          <span class="hint">Publication : <strong style="color:var(--text);">${escapeHtml(statusText)}</strong></span>
          <span class="badge ${exists ? 'complete' : 'edition'}" style="width:fit-content;">${exists ? 'Déjà dans ta collection' : 'Pas encore ajoutée'}</span>
        </div>
      </div>
      ${exists
        ? `<button class="btn secondary full" id="pvOpen">Ouvrir dans ma collection</button>`
        : `<button class="btn full" id="pvAdd">➕ Ajouter à ma collection</button>`}
    `);
    $('pvClose').onclick = closeDialog;
    if (exists) {
      $('pvOpen').onclick = () => { closeDialog(); openMangaModal(info.id); };
    } else {
      $('pvAdd').onclick = () => { closeDialog(); addMangaToLibrary(info); };
    }
  }

  function openManualAddModal(prefillTitle = '') {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Ajout manuel</h3>
        <button class="icon-btn" id="manClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="field"><label for="manTitle">Titre</label><input class="input" id="manTitle" value="${escapeHtml(prefillTitle)}" placeholder="Ex : Berserk"></div>
      <div class="flex-row">
        <div class="field" style="flex:1;"><label for="manEdition">Édition</label><select class="select" id="manEdition">${EDITIONS.map((e) => `<option value="${e}">${e}</option>`).join('')}</select></div>
        <div class="field" style="width:90px;"><label for="manTotal">Tomes</label><input class="input num" id="manTotal" type="number" min="1" max="300" value="1"></div>
      </div>
      <div class="flex-row">
        <div class="field" style="flex:1;"><label for="manPrice">Prix neuf (€)</label><input class="input num" id="manPrice" inputmode="decimal" value="${escapeHtml(formatPriceInput(settings.defaultPrice))}"></div>
        <div class="field" style="flex:1;"><label for="manStatus">Statut</label>
          <select class="select" id="manStatus">
            <option value="RELEASING">En cours</option>
            <option value="FINISHED">Terminé</option>
            <option value="ONE_SHOT">One-shot</option>
          </select>
        </div>
      </div>
      <div class="field"><label for="manCover">URL couverture (optionnel)</label><input class="input" id="manCover" placeholder="https://..."></div>
      <button class="btn full" id="manSubmit">Créer la série</button>
    `);
    $('manClose').onclick = closeDialog;
    $('manSubmit').onclick = () => {
      const title = $('manTitle').value.trim();
      if (!title) { showToast('Indique un titre', 'warning'); return; }
      const total = Math.max(1, parseInt($('manTotal').value, 10) || 1);
      const price = parseDecimal($('manPrice').value);
      const cover = safeUrl($('manCover').value);
      closeDialog();
      addMangaToLibrary({
        id: 'manual_' + Date.now(),
        title,
        searchTitle: title,
        cover,
        totalVolumes: total,
        defaultPrice: price !== null ? price : settings.defaultPrice,
        edition: $('manEdition').value,
        pubStatus: $('manStatus').value
      });
    };
  }

  /* ================= PER-VOLUME COVERS (APPLE BOOKS + MANGADEX LOCAL + GOOGLE BOOKS + OPEN LIBRARY) ================= */
  function delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeMatchText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/['’`´]/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function extractVolumeInfoFromTitle(rawTitle) {
    const base = String(rawTitle || '')
      .split('/')[0]
      .split(';')[0]
      .replace(/\[.*?\]/g, '')
      .replace(/\(.*?\)/g, '')
      .trim();
    const match =
      base.match(/(?:tome|vol\.?|volume|t\.?|v\.?|#)\s*0*(\d{1,3})\b/i) ||
      base.match(/[\s\-–—,:]0*(\d{1,3})\s*$/);
    const parsed = match ? parseInt(match[1], 10) : null;
    const volumeNumber = (parsed && parsed >= 1 && parsed <= 500) ? parsed : null;

    const seriesTitle = base
      .replace(/(?:tome|vol\.?|volume|t\.?|v\.?|#)\s*\d+\b/gi, '')
      .replace(/[\s\-–—]\d+\s*$/, '')
      .split(':')[0]
      .split(' - ')[0]
      .replace(/[\.\,\:\-–—\s]+$/, '')
      .trim();

    return { base, seriesTitle: seriesTitle || base, volumeNumber };
  }

  function cleanGoogleBooksCover(imageLinks) {
    const raw = imageLinks?.thumbnail || imageLinks?.smallThumbnail || '';
    if (!raw) return '';
    return safeUrl(
      raw
        .replace(/^http:\/\//i, 'https://')
        .replace(/&edge=curl/gi, '')
    );
  }

    function googleBooksApiUrl(params) {
    const apiKey = (typeof settings?.googleBooksApiKey === 'string' && settings.googleBooksApiKey.trim())
      ? settings.googleBooksApiKey.trim()
      : 'AIzaSyBnuEGIgaW8yDw0PrF-Lu4rZnKOJx8qPGg';
    return `https://www.googleapis.com/books/v1/volumes?${params}${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;
  }


  function canLoadCoverImage(url, timeoutMs = 4000) {
    return new Promise((resolve) => {
      if (!safeUrl(url)) return resolve(false);
      let settled = false;
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        img.src = '';
        resolve(false);
      }, timeoutMs);
      img.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(img.naturalWidth > 1 && img.naturalHeight > 1);
      };
      img.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      };
      img.src = url;
    });
  }

  function fetchJsonp(url, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const cbName = '__mcJsonp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const sep = url.includes('?') ? '&' : '?';
      const script = document.createElement('script');
      let settled = false;
      const cleanup = () => {
        try { delete window[cbName]; } catch (_) { window[cbName] = undefined; }
        script.remove();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('JSONP timeout'));
      }, timeoutMs);
      window[cbName] = (data) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(data);
      };
      script.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(new Error('JSONP error'));
      };
      script.src = `${url}${sep}callback=${encodeURIComponent(cbName)}`;
      document.head.appendChild(script);
    });
  }

  async function fetchAppleBooksJson(url) {
    if (location.protocol !== 'file:') {
      try {
        const res = await fetch(url);
        if (res.ok) return await res.json();
        throw new Error('HTTP ' + res.status);
      } catch (_) {
        // Fallback JSONP si CORS restrictif ou origine null
      }
    }
    return await fetchJsonp(url);
  }

  function getSeriesQueryTitles(manga) {
    const raw = [manga.title, manga.searchTitle].filter((t) => typeof t === 'string' && t.trim());
    const seen = new Set();
    const result = [];
    for (const t of raw) {
      const clean = t.trim();
      const norm = normalizeMatchText(clean);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        result.push(clean);
      }
    }
    return result;
  }

  function matchCandidateVolumeInfo(candidateTitle, normQueries, manga) {
    if (!candidateTitle) return null;
    const { base, volumeNumber } = extractVolumeInfoFromTitle(candidateTitle);
    if (!volumeNumber) return null;

    const normFull = normalizeMatchText(base);
    const editionNorm = normalizeMatchText(manga?.edition || '');
    const isMultiPack = ['double', 'integrale', 'coffret', 'omnibus'].some((w) => editionNorm.includes(w));

    const blockedTerms = [
      'artbook', 'databook', 'data book', 'fanbook', 'guidebook', 'character book',
      'guide', 'coloring', 'encyclopedia', 'roman', 'light novel', 'bundle', 'box set',
      'lot ', 'pack', 'illustration', 'monster', 'zakki', 'doujinshi', 'parody', 'party'
    ];
    if (!isMultiPack) blockedTerms.push('coffret', 'integrale', 'omnibus', '3 in 1', 'edition double', 'starter pack');

    const hasBlockedTerm = blockedTerms.some((term) => normFull.includes(term) && !normQueries.some((q) => q.includes(term)));
    if (hasBlockedTerm) return null;

    const isFrench = /\b(?:tome|t\.)\s*0*\d+/i.test(base);
    const beforeColon = base.split(':')[0];
    const afterColonNorm = base.includes(':') ? normalizeMatchText(base.slice(base.indexOf(':') + 1)) : '';
    const sequelPrefixes = ['re ', 're$', 'shippuden', 'jack', 'days', 'past', 'void', 'gaiden', 'zero', 'side', 'mini', 'chibi', 'academy', 'gt ', 'super ', 'next ', 'boruto', 'redrawn', 'bonus', 'special', 'anthology', 'novel'];
    const isSequelSubtitle = afterColonNorm && sequelPrefixes.some((p) => (p.endsWith('$') ? afterColonNorm === p.slice(0, -1) : afterColonNorm.startsWith(p))) && !normQueries.some((q) => q.includes(afterColonNorm.split(' ')[0]));

    const normSeries = normalizeMatchText(
      beforeColon
        .replace(/(?:tome|vol\.?|volume|t\.?|v\.?|#)\s*\d+\b/gi, '')
        .replace(/[\s\-–—,:]+\d+\s*$/, '')
        .replace(/[\.\,\:\-–—\s]+$/, '')
    );
    const normBeforeColon = normalizeMatchText(beforeColon);

    for (const q of normQueries) {
      if (normSeries === q && !isSequelSubtitle) {
        return { volumeNumber, isExact: true, isFrench };
      }
      if (normBeforeColon === q && base.includes(':') && !isSequelSubtitle) {
        return { volumeNumber, isExact: false, isFrench };
      }
    }
    return null;
  }

  function matchCandidateVolume(candidateTitle, normQueries, manga) {
    const info = matchCandidateVolumeInfo(candidateTitle, normQueries, manga);
    return info ? info.volumeNumber : null;
  }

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

  // Source principale : Apple Books / iTunes Search API (CORS '*' sur HTTPS/localhost, JSONP sur file://)
  async function fetchVolumeCoversFromAppleBooks(manga, queryTitles, normQueries, targetSet, foundMap) {
    let added = 0;
    let errorMsg = '';
    const bestScore = new Map(); // volNum -> score (FR exact > EN exact > FR sub > EN sub)

    const consider = (item) => {
      const name = item?.trackName || '';
      const rawArt = item?.artworkUrl100 || '';
      if (!name || !rawArt) return;
      const m = matchCandidateVolumeInfo(name, normQueries, manga);
      if (!m || !targetSet.has(m.volumeNumber)) return;
      const score = (m.isFrench ? 2 : 0) + (m.isExact ? 1 : 0);
      const prev = bestScore.has(m.volumeNumber) ? bestScore.get(m.volumeNumber) : -1;
      if (score <= prev) return;
      const hdUrl = safeUrl(rawArt.replace(/\/\d+x\d+bb\.jpg$/i, '/400x400bb.jpg'));
      if (!hdUrl) return;
      const wasAbsent = !foundMap.has(m.volumeNumber);
      foundMap.set(m.volumeNumber, hdUrl);
      bestScore.set(m.volumeNumber, score);
      if (wasAbsent) added++;
    };

    const countries = ['fr', 'us'];
    for (const cc of countries) {
      if (foundMap.size >= targetSet.size) break;
      for (const qTitle of queryTitles) {
        if (foundMap.size >= targetSet.size) break;
        const url = `https://itunes.apple.com/search?term=${encodeURIComponent(qTitle)}&media=ebook&country=${cc}&limit=200`;
        try {
          const data = await fetchAppleBooksJson(url);
          const results = Array.isArray(data?.results) ? data.results : [];
          for (const item of results) consider(item);
        } catch (err) {
          if (!errorMsg) errorMsg = 'erreur réseau';
        }
      }
    }

    return { added, totalTargets: targetSet.size, errorMsg };
  }

  // Fallback MangaDex : uniquement sur localhost (api.mangadex.org n'envoie pas ACAO pour github.io ni file://)
  async function fetchVolumeCoversFromMangaDex(manga, queryTitles, normQueries, targetSet, foundMap) {
    if (foundMap.size >= targetSet.size) return { added: 0, skipped: true };
    if (location.hostname !== 'localhost') return { added: 0, skipped: true };

    let added = 0;
    try {
      let mangaId = null;
      for (const qTitle of queryTitles) {
        const res = await fetch(`https://api.mangadex.org/manga?title=${encodeURIComponent(qTitle)}&limit=5&order[relevance]=desc`);
        if (!res.ok) continue;
        const json = await res.json();
        const list = Array.isArray(json?.data) ? json.data : [];
        const exact = list.find((item) => {
          const titles = [
            ...Object.values(item?.attributes?.title || {}),
            ...(item?.attributes?.altTitles || []).flatMap((alt) => Object.values(alt || {}))
          ];
          return titles.some((t) => normQueries.includes(normalizeMatchText(t)));
        });
        if (exact?.id) { mangaId = exact.id; break; }
      }
      if (!mangaId) return { added: 0, skipped: false };

      const cRes = await fetch(`https://api.mangadex.org/cover?manga[]=${encodeURIComponent(mangaId)}&limit=100&order[volume]=asc`);
      if (!cRes.ok) return { added: 0, skipped: false, errorMsg: `HTTP ${cRes.status}` };
      const cJson = await cRes.json();
      const byVol = new Map();
      for (const c of (cJson?.data || [])) {
        const attr = c?.attributes;
        const vNum = parseInt(attr?.volume, 10);
        if (!vNum || !attr?.fileName || !targetSet.has(vNum) || foundMap.has(vNum)) continue;
        if (!byVol.has(vNum)) byVol.set(vNum, []);
        byVol.get(vNum).push({ locale: attr.locale || '', fileName: attr.fileName });
      }
      for (const [vNum, entries] of byVol.entries()) {
        const pick = entries.find((e) => e.locale === 'fr') || entries.find((e) => e.locale === 'ja') || entries[0];
        if (pick) {
          foundMap.set(vNum, `https://uploads.mangadex.org/covers/${mangaId}/${pick.fileName}.256.jpg`);
          added++;
        }
      }
      return { added, skipped: false };
    } catch (_) {
      return { added, skipped: false, errorMsg: 'CORS/réseau' };
    }
  }

  async function fetchVolumeCoversFromGoogleBooks(manga, queryTitles, normQueries, targetSet, foundMap) {
    if (foundMap.size >= targetSet.size) return { added: 0, skipped: true, rateLimited: false };
    let rateLimited = false;
    let added = 0;

    const collectItems = (items) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        const info = item?.volumeInfo;
        if (!info?.title) continue;
        const volNum = matchCandidateVolume(info.title, normQueries, manga);
        if (!volNum || !targetSet.has(volNum) || foundMap.has(volNum)) continue;
        const cov = cleanGoogleBooksCover(info.imageLinks);
        if (cov) {
          foundMap.set(volNum, cov);
          added++;
        }
      }
    };

    // Phase 1 : recherches groupées pour récupérer un maximum de tomes en peu de requêtes
    const maxPages = Math.min(2, Math.max(1, Math.ceil(targetSet.size / 25)));
    for (const qTitle of queryTitles) {
      if (rateLimited || foundMap.size >= targetSet.size) break;
      const batchQueries = [`intitle:"${qTitle}" tome`, `intitle:"${qTitle}"`];
      for (const q of batchQueries) {
        if (rateLimited || foundMap.size >= targetSet.size) break;
        for (let page = 0; page < maxPages; page++) {
          if (rateLimited || foundMap.size >= targetSet.size) break;
          const startIndex = page * 40;
          try {
            const url = googleBooksApiUrl(`q=${encodeURIComponent(q)}&maxResults=40&startIndex=${startIndex}&printType=books`);
            const res = await fetch(url);
            if (res.status === 429) { rateLimited = true; break; }
            if (!res.ok) break;
            const data = await res.json();
            const items = data?.items || [];
            collectItems(items);
            if (items.length < 40) break;
          } catch (_) {
            break;
          }
          await delayMs(120);
        }
      }
    }

    // Phase 2 : recherches ciblées pour les tomes encore manquants (plafonnée pour éviter les 429)
    if (!rateLimited && foundMap.size < targetSet.size) {
      const remaining = [...targetSet].filter((n) => !foundMap.has(n)).slice(0, 20);
      const primaryTitle = queryTitles[0];
      for (const volNum of remaining) {
        if (rateLimited) break;
        try {
          const q = `intitle:"${primaryTitle}" "${volNum}"`;
          const url = googleBooksApiUrl(`q=${encodeURIComponent(q)}&maxResults=8&printType=books`);
          const res = await fetch(url);
          if (res.status === 429) { rateLimited = true; break; }
          if (res.ok) {
            const data = await res.json();
            collectItems(data?.items);
          }
        } catch (_) {}
        await delayMs(180);
      }
    }

    return { added, skipped: false, rateLimited };
  }

  async function pickValidOpenLibraryCover(doc, triedUrls) {
    const candidates = [];
    if (doc?.cover_i) {
      candidates.push(`https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg?default=false`);
    }
    if (Array.isArray(doc?.isbn)) {
      const validIsbns = doc.isbn
        .map((x) => String(x || '').replace(/\D/g, ''))
        .filter((x) => x.length === 13 || x.length === 10)
        .slice(0, 3);
      for (const isbn of validIsbns) {
        candidates.push(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`);
      }
    }
    for (const url of candidates) {
      if (triedUrls.has(url)) continue;
      triedUrls.add(url);
      if (await canLoadCoverImage(url)) return url;
    }
    return '';
  }

  async function fetchVolumeCoversFromOpenLibrary(manga, queryTitles, normQueries, targetSet, foundMap) {
    if (foundMap.size >= targetSet.size) return { added: 0, skipped: true };
    const triedUrls = new Set();
    let added = 0;

    const collectDocs = async (docs) => {
      if (!Array.isArray(docs)) return;
      for (const doc of docs) {
        if (foundMap.size >= targetSet.size) break;
        const volNum = matchCandidateVolume(doc?.title, normQueries, manga);
        if (!volNum || !targetSet.has(volNum) || foundMap.has(volNum)) continue;
        const cov = await pickValidOpenLibraryCover(doc, triedUrls);
        if (cov) {
          foundMap.set(volNum, cov);
          added++;
        }
      }
    };

    // Phase 1 : recherche groupée sur Open Library
    for (const qTitle of queryTitles) {
      if (foundMap.size >= targetSet.size) break;
      try {
        const url = `https://openlibrary.org/search.json?title=${encodeURIComponent(qTitle)}&limit=50&fields=title,cover_i,isbn`;
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          await collectDocs(data?.docs);
        }
      } catch (_) {}
    }

    // Phase 2 : recherche ciblée Open Library pour les tomes restants (plafonnée)
    const remaining = [...targetSet].filter((n) => !foundMap.has(n)).slice(0, 15);
    const primaryTitle = queryTitles[0];
    for (const volNum of remaining) {
      try {
        const url = `https://openlibrary.org/search.json?title=${encodeURIComponent(`${primaryTitle} ${volNum}`)}&limit=10&fields=title,cover_i,isbn`;
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          await collectDocs(data?.docs);
        }
      } catch (_) {}
      await delayMs(120);
    }

    return { added, skipped: false };
  }

  async function fetchVolumeCoversForManga(manga, { force = false, silent = false } = {}) {
    if (!manga || !manga.id) return { updated: 0, total: 0 };
    if (activeCoverFetches.has(manga.id)) {
      if (!silent) showToast('Recherche des jaquettes déjà en cours…', 'info');
      return { updated: 0, total: 0 };
    }

    const queryTitles = getSeriesQueryTitles(manga);
    const normQueries = queryTitles.map(normalizeMatchText).filter(Boolean);
    if (!queryTitles.length) return { updated: 0, total: 0 };

    const eligibleVols = manga.volumes
      .filter((v) => (v.number <= manga.totalVolumes || v.owned) && (force || isVolumeCoverMissing(v, manga)))
      .sort((a, b) => (Number(b.owned) - Number(a.owned)) || (a.number - b.number));

    if (!eligibleVols.length) {
      if (!silent) showToast('Tous les tomes ont déjà une jaquette dédiée', 'info');
      return { updated: 0, total: 0 };
    }

    const targetSet = new Set(eligibleVols.map((v) => v.number));
    const foundMap = new Map();
    const reportParts = [];

    activeCoverFetches.add(manga.id);
    updateFetchCoversButtonState(manga.id);
    manga.lastCoverFetchStatus = 'Recherche des jaquettes en cours…';
    updateCoverFetchStatusUI(manga);

    let updatedCount = 0;

    const applyFoundCovers = () => {
      if (!library.some((m) => m.id === manga.id)) return;
      let changedNow = 0;
      for (const [volNum, coverUrl] of foundMap.entries()) {
        const vol = manga.volumes.find((v) => v.number === volNum);
        if (!vol) continue;
        // Ne jamais écraser une jaquette déjà personnalisée (ou ajoutée pendant la requête) sauf option forcée
        if (!force && !isVolumeCoverMissing(vol, manga)) continue;
        if (vol.cover === coverUrl) continue;
        vol.cover = coverUrl;
        changedNow++;
        updatedCount++;
        if (activeModalId === manga.id) replaceVolumeCard(manga, vol);
      }
      if (changedNow > 0) {
        manga.updatedAt = Date.now();
        saveLibrary();
      }
    };

    try {
      // 1. Apple Books (VF prioritaire, CORS '*' + JSONP file://)
      const abRes = await fetchVolumeCoversFromAppleBooks(manga, queryTitles, normQueries, targetSet, foundMap);
      applyFoundCovers();
      reportParts.push(
        abRes.errorMsg && abRes.added === 0
          ? `Apple Books: ${abRes.errorMsg}`
          : `Apple Books: ${abRes.added}/${targetSet.size}`
      );

      // 2. MangaDex (localhost uniquement — CORS bloqué sur github.io et file://)
      if (foundMap.size < targetSet.size && library.some((m) => m.id === manga.id)) {
        const mdRes = await fetchVolumeCoversFromMangaDex(manga, queryTitles, normQueries, targetSet, foundMap);
        applyFoundCovers();
        if (!mdRes.skipped) {
          reportParts.push(mdRes.errorMsg ? `MangaDex: ${mdRes.errorMsg}` : `MangaDex: ${mdRes.added}`);
        }
      }

      // 3. Google Books (fallback avec clé API optionnelle, arrêt propre sur 429)
      if (foundMap.size < targetSet.size && library.some((m) => m.id === manga.id)) {
        const gbRes = await fetchVolumeCoversFromGoogleBooks(manga, queryTitles, normQueries, targetSet, foundMap);
        applyFoundCovers();
        reportParts.push(gbRes.rateLimited ? 'Google Books: 429 ignoré' : `Google Books: ${gbRes.added}`);
      } else {
        reportParts.push('Google Books: ignoré');
      }

      // 4. Open Library (fallback avec ?default=false et déduplication d'URLs)
      if (foundMap.size < targetSet.size && library.some((m) => m.id === manga.id)) {
        const olRes = await fetchVolumeCoversFromOpenLibrary(manga, queryTitles, normQueries, targetSet, foundMap);
        applyFoundCovers();
        reportParts.push(`Open Library: ${olRes.added}`);
      } else {
        reportParts.push('Open Library: ignoré');
      }

      manga.lastCoverFetchStatus = reportParts.join(' | ');
      saveLibrary();
      updateCoverFetchStatusUI(manga);

      if (updatedCount > 0) {
        refreshAll();
        showToast(`${updatedCount} jaquette${updatedCount > 1 ? 's' : ''} mise${updatedCount > 1 ? 's' : ''} à jour sur ${targetSet.size}`, 'success');
      } else if (!silent) {
        showToast('Aucune nouvelle jaquette trouvée', 'info');
      }
    } finally {
      activeCoverFetches.delete(manga.id);
      updateFetchCoversButtonState(manga.id);
    }

    return { updated: updatedCount, total: targetSet.size, status: manga.lastCoverFetchStatus };
  }

  function addMangaToLibrary({ id, title, searchTitle, cover, totalVolumes, pubStatus = '', edition = 'Standard', defaultPrice = null, ownVolume = null, volumeCover = '' }) {
    const existing = library.find((m) => m.id === String(id));
    if (existing) {
      showToast('Déjà dans ta collection', 'info');
      switchTab('library');
      openMangaModal(existing.id);
      return existing;
    }

    const defP = defaultPrice !== null ? defaultPrice : settings.defaultPrice;
    const count = Math.max(1, totalVolumes || 1, ownVolume || 1);
    const manga = normalizeManga({
      id: String(id),
      title,
      searchTitle: searchTitle || title,
      cover,
      totalVolumes: count,
      defaultPrice: defP,
      edition,
      pubStatus,
      addedAt: Date.now(),
      updatedAt: Date.now(),
      volumes: []
    });

    if (ownVolume) {
      const v = ensureVolume(manga, ownVolume);
      v.owned = true;
      if (safeUrl(volumeCover)) v.cover = safeUrl(volumeCover);
    }

    library.unshift(manga);
    saveLibrary();
    $('addSearchInput').value = '';
    $('addSearchClear').classList.remove('visible');
    $('addSearchResults').innerHTML = '';
    switchTab('library');
    refreshAll();
    openMangaModal(manga.id);
    showToast(`${title} ajouté !`, 'success');
    // Récupération automatique des jaquettes par tome (non bloquant)
    fetchVolumeCoversForManga(manga, { silent: true }).catch(() => {});
    return manga;
  }

  function ensureVolume(manga, num) {
    let v = manga.volumes.find((x) => x.number === num);
    if (!v) {
      v = normalizeVolume({ number: num, owned: false, retailPrice: manga.defaultPrice, paidPrice: null }, manga.defaultPrice, manga.cover);
      manga.volumes.push(v);
      manga.volumes.sort((a, b) => a.number - b.number);
    }
    if (num > manga.totalVolumes) manga.totalVolumes = num;
    return v;
  }

  /* ================= MANGA DETAIL MODAL (SCROLL SAFE) ================= */
  function openMangaModal(id, keepFilter = false) {
    const manga = library.find((m) => m.id === id);
    if (!manga) return;
    activeModalId = id;
    if (!keepFilter) activeModalFilter = 'all';
    renderMangaModalFull(manga);
    $('mangaModal').classList.add('open');
  }

  function closeMangaModal() {
    activeModalId = null;
    $('mangaModal').classList.remove('open');
    $('mangaModalSheet').innerHTML = '';
  }

  function updateModalHeaderStats(manga) {
    const s = getMangaStats(manga);
    const bar = $('mdProgressFill');
    if (bar) {
      bar.style.width = s.progress + '%';
      bar.classList.toggle('done', s.isComplete);
    }
    const cnt = $('mdVolSummary');
    if (cnt) cnt.textContent = `${s.ownedCount} / ${s.target} possédés • ${s.readCount} lus • ${s.missingCount} manq.`;

    const fin = $('mdFinSummary');
    if (fin) {
      const sav = formatSavingsText(s.savings, s.savingsPct, s.pricedCount);
      fin.innerHTML = `
        <span><strong>Payé :</strong> ${formatEuro(s.paidSum)}</span>
        <span class="fin-retail">Neuf : ${formatEuro(s.retailAllOwned)}</span>
        <span class="${sav.cls}" style="font-weight:800;">${sav.text}</span>
      `;
    }
    const badge = $('mdStatusBadge');
    if (badge) {
      if (s.isComplete) {
        badge.className = 'badge ' + (manga.pubStatus === 'RELEASING' ? 'releasing' : 'complete');
        badge.textContent = manga.pubStatus === 'RELEASING' ? 'À jour' : 'Complet';
      } else {
        badge.className = 'badge incomplete';
        badge.textContent = 'Incomplet';
      }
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

    const badges = [];
    if (vol.owned) {
      badges.push('<span class="badge complete">Possédé</span>');
      if (vol.read) badges.push('<span class="badge releasing">Lu</span>');
      if (vol.sealed) badges.push('<span class="badge edition">Scellé</span>');
      if (vol.lentTo) badges.push(`<span class="badge lent">Prêté : ${escapeHtml(vol.lentTo)}</span>`);
    } else {
      badges.push('<span class="badge incomplete">Manquant</span>');
    }

    const cov = safeUrl(vol.cover) || safeUrl(manga.cover) || placeholderCover(manga.title);

    return `
      <div class="vol-card ${vol.owned ? 'owned' : ''} ${vol.owned && vol.read ? 'read' : ''}" data-vol-card="${vol.number}">
        <div class="vol-top" data-toggle-own="${vol.number}">
          <div class="vol-left">
            <img src="${escapeHtml(cov)}" class="vol-thumb" alt="T${vol.number}" loading="lazy" referrerpolicy="no-referrer">
            <div class="vol-text">
              <span class="vol-num num">Tome ${vol.number}</span>
              <div class="badges-row">${badges.join('')}</div>
            </div>
          </div>
          <span class="vol-check">${vol.owned ? '✓' : ''}</span>
        </div>
        ${vol.owned ? `
          <div class="vol-details">
            <div class="vol-flags">
              <div class="vol-flag-group">
                <button type="button" class="chip ${vol.read ? 'green-active active' : ''}" style="min-height:28px;padding:3px 9px;font-size:.72rem;" data-toggle-read="${vol.number}">✓ Lu</button>
                <button type="button" class="chip ${vol.sealed ? 'blue-active active' : ''}" style="min-height:28px;padding:3px 9px;font-size:.72rem;" data-toggle-sealed="${vol.number}">🔒 Scellé</button>
                <button type="button" class="chip ${vol.lentTo ? 'purple-active active' : ''}" style="min-height:28px;padding:3px 9px;font-size:.72rem;" data-edit-lent="${vol.number}">🤝 ${vol.lentTo ? escapeHtml(vol.lentTo) : 'Prêter'}</button>
              </div>
              <button type="button" class="icon-btn" style="width:28px;height:28px;font-size:.78rem;" data-toggle-extra="${vol.number}" title="Couverture du tome">🖼️</button>
            </div>
            <div class="vol-prices">
              <div class="price-box">
                <span class="lbl">Neuf</span>
                <input type="text" inputmode="decimal" class="num" value="${escapeHtml(formatPriceInput(r))}" data-price-field="retailPrice" data-vol="${vol.number}" aria-label="Prix neuf tome ${vol.number}">
                <span class="cur">€</span>
              </div>
              <div class="price-box">
                <span class="lbl">Payé</span>
                <input type="text" inputmode="decimal" class="num" placeholder="—" value="${escapeHtml(hasPaid ? formatPriceInput(vol.paidPrice) : '')}" data-price-field="paidPrice" data-vol="${vol.number}" aria-label="Prix payé tome ${vol.number}">
                <span class="cur">€</span>
              </div>
              <span class="vol-eco num ${ecoCls}" data-vol-eco="${vol.number}">${ecoText}</span>
            </div>
            <div class="vol-extra hidden" data-extra-row="${vol.number}">
              <input type="text" class="input" style="min-height:32px;font-size:.76rem;padding:5px 8px;" placeholder="URL jaquette du tome (vide = série)" value="${escapeHtml(vol.cover !== manga.cover ? (vol.cover || '') : '')}" data-cover-input="${vol.number}">
              <button type="button" class="btn secondary xs" data-save-cover="${vol.number}">OK</button>
            </div>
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
        const fallback = safeUrl(manga.cover) || placeholderCover(manga.title);
        thumbImg.src = thumbImg.src !== fallback ? fallback : placeholderCover(manga.title);
      });
    }

    const toggleOwn = cardEl.querySelector('[data-toggle-own]');
    if (toggleOwn) {
      toggleOwn.addEventListener('click', () => {
        const vnum = parseInt(toggleOwn.dataset.toggleOwn, 10);
        const vol = ensureVolume(manga, vnum);
        vol.owned = !vol.owned;
        manga.updatedAt = Date.now();
        saveLibrary();
        replaceVolumeCard(manga, vol);
        updateModalHeaderStats(manga);
        refreshAll();
      });
    }

    const tRead = cardEl.querySelector('[data-toggle-read]');
    if (tRead) {
      tRead.addEventListener('click', () => {
        const vol = ensureVolume(manga, parseInt(tRead.dataset.toggleRead, 10));
        vol.read = !vol.read;
        manga.updatedAt = Date.now();
        saveLibrary();
        replaceVolumeCard(manga, vol);
        updateModalHeaderStats(manga);
        refreshAll();
      });
    }

    const tSealed = cardEl.querySelector('[data-toggle-sealed]');
    if (tSealed) {
      tSealed.addEventListener('click', () => {
        const vol = ensureVolume(manga, parseInt(tSealed.dataset.toggleSealed, 10));
        vol.sealed = !vol.sealed;
        manga.updatedAt = Date.now();
        saveLibrary();
        replaceVolumeCard(manga, vol);
        updateModalHeaderStats(manga);
        refreshAll();
      });
    }

    const lentBtn = cardEl.querySelector('[data-edit-lent]');
    if (lentBtn) {
      lentBtn.addEventListener('click', () => {
        const vol = ensureVolume(manga, parseInt(lentBtn.dataset.editLent, 10));
        openDialog(`
          <div class="modal-header">
            <h3 class="modal-title">Prêt — ${escapeHtml(manga.title)} T.${vol.number}</h3>
            <button class="icon-btn" id="lnClose" style="width:32px;height:32px;">✕</button>
          </div>
          <div class="field"><label for="lnName">Prêté à (laisse vide si rendu)</label><input class="input" id="lnName" value="${escapeHtml(vol.lentTo)}" placeholder="Ex : Marie, Lucas..."></div>
          <div class="flex-row">
            ${vol.lentTo ? `<button class="btn secondary sm" style="flex:1;" id="lnClear">Marquer rendu</button>` : ''}
            <button class="btn sm" style="flex:1;" id="lnSave">Enregistrer</button>
          </div>
        `);
        $('lnClose').onclick = closeDialog;
        if ($('lnClear')) $('lnClear').onclick = () => {
          vol.lentTo = ''; manga.updatedAt = Date.now(); saveLibrary(); closeDialog();
          replaceVolumeCard(manga, vol); updateModalHeaderStats(manga); refreshAll();
        };
        $('lnSave').onclick = () => {
          vol.lentTo = $('lnName').value.trim(); manga.updatedAt = Date.now(); saveLibrary(); closeDialog();
          replaceVolumeCard(manga, vol); updateModalHeaderStats(manga); refreshAll();
        };
      });
    }

    const extraBtn = cardEl.querySelector('[data-toggle-extra]');
    if (extraBtn) {
      extraBtn.addEventListener('click', () => {
        const row = cardEl.querySelector(`[data-extra-row="${extraBtn.dataset.toggleExtra}"]`);
        if (row) row.classList.toggle('hidden');
      });
    }

    const saveCoverBtn = cardEl.querySelector('[data-save-cover]');
    if (saveCoverBtn) {
      saveCoverBtn.addEventListener('click', () => {
        const vnum = parseInt(saveCoverBtn.dataset.saveCover, 10);
        const inp = cardEl.querySelector(`[data-cover-input="${vnum}"]`);
        const vol = ensureVolume(manga, vnum);
        const url = safeUrl(inp.value);
        vol.cover = url || manga.cover || '';
        manga.updatedAt = Date.now();
        saveLibrary();
        replaceVolumeCard(manga, vol);
        showToast(url ? 'Jaquette du tome mise à jour' : 'Jaquette réinitialisée', 'success');
      });
    }

    cardEl.querySelectorAll('[data-price-field]').forEach((inp) => {
      const vnum = parseInt(inp.dataset.vol, 10);
      const field = inp.dataset.priceField;
      inp.addEventListener('input', () => {
        const vol = ensureVolume(manga, vnum);
        const val = parseDecimal(inp.value);
        if (field === 'retailPrice') {
          if (val !== null) vol.retailPrice = val;
        } else {
          vol.paidPrice = val;
          vol.paidPriceExplicit = val === 0;
        }
        // Update savings badge in place without touching inputs!
        const r = Number.isFinite(vol.retailPrice) ? vol.retailPrice : manga.defaultPrice;
        const ecoEl = cardEl.querySelector(`[data-vol-eco="${vnum}"]`);
        if (ecoEl) {
          if (vol.paidPrice === null || vol.paidPrice === undefined || !Number.isFinite(vol.paidPrice)) {
            ecoEl.textContent = 'Non saisi';
            ecoEl.className = 'vol-eco num c-muted';
          } else {
            const diff = r - vol.paidPrice;
            const pct = r > 0 ? Math.round((Math.abs(diff) / r) * 100) : 0;
            if (diff > 0.004) { ecoEl.textContent = `-${formatEuro(diff)} (-${pct}%)`; ecoEl.className = 'vol-eco num c-green'; }
            else if (diff < -0.004) { ecoEl.textContent = `+${formatEuro(Math.abs(diff))} (+${pct}%)`; ecoEl.className = 'vol-eco num c-red'; }
            else { ecoEl.textContent = '0,00 €'; ecoEl.className = 'vol-eco num c-muted'; }
          }
        }
        updateModalHeaderStats(manga);
      });
      inp.addEventListener('change', () => {
        manga.updatedAt = Date.now();
        saveLibrary();
        refreshAll();
      });
    });
  }

  function replaceVolumeCard(manga, vol) {
    const listEl = $('mdVolumesList');
    if (!listEl) return;
    const oldEl = listEl.querySelector(`[data-vol-card="${vol.number}"]`);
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
    else if (activeModalFilter === 'sealed') vols = vols.filter((v) => v.owned && v.sealed);
    else if (activeModalFilter === 'lent') vols = vols.filter((v) => v.owned && v.lentTo);

    if (!vols.length) {
      listEl.innerHTML = '<div class="hint" style="text-align:center;padding:18px;">Aucun tome dans ce filtre.</div>';
      return;
    }

    listEl.innerHTML = vols.map((v) => buildVolumeCardHtml(manga, v)).join('');
    listEl.querySelectorAll('[data-vol-card]').forEach((card) => bindVolumeCardEvents(card, manga));
  }

  function renderMangaModalFull(manga) {
    const s = getMangaStats(manga);
    const cov = safeUrl(manga.cover) || placeholderCover(manga.title);
    const sheet = $('mangaModalSheet');

    sheet.innerHTML = `
      <div class="modal-header">
        <div style="min-width:0;flex:1;">
          <h2 class="modal-title">${escapeHtml(manga.title)}</h2>
          <div class="badges-row" style="margin-top:5px;">
            <span class="badge ${s.isComplete ? (manga.pubStatus === 'RELEASING' ? 'releasing' : 'complete') : 'incomplete'}" id="mdStatusBadge">${s.isComplete ? (manga.pubStatus === 'RELEASING' ? 'À jour' : 'Complet') : 'Incomplet'}</span>
            <span class="badge edition">${escapeHtml(manga.edition || 'Standard')}</span>
          </div>
        </div>
        <button class="icon-btn" id="mdClose" aria-label="Fermer">✕</button>
      </div>

      <div class="detail-hero">
        <img src="${escapeHtml(cov)}" class="detail-cover" alt="">
        <div class="detail-meta">
          <div class="hint num" id="mdVolSummary" style="color:var(--text);font-weight:700;"></div>
          <div class="progress"><div class="progress-fill ${s.isComplete ? 'done' : ''}" id="mdProgressFill" style="width:${s.progress}%;"></div></div>
          <div class="fin-row num" id="mdFinSummary"></div>
        </div>
      </div>

      <div class="detail-settings">
        <div class="field">
          <label for="mdEdition">Édition</label>
          <select class="select" id="mdEdition">${EDITIONS.map((e) => `<option value="${e}" ${e === manga.edition ? 'selected' : ''}>${e}</option>`).join('')}</select>
        </div>
        <div class="field">
          <label for="mdPubStatus">Publication</label>
          <select class="select" id="mdPubStatus">
            <option value="" ${!manga.pubStatus ? 'selected' : ''}>Non défini</option>
            <option value="RELEASING" ${manga.pubStatus === 'RELEASING' ? 'selected' : ''}>En cours</option>
            <option value="FINISHED" ${manga.pubStatus === 'FINISHED' ? 'selected' : ''}>Terminé</option>
            <option value="ONE_SHOT" ${manga.pubStatus === 'ONE_SHOT' ? 'selected' : ''}>One-shot</option>
          </select>
        </div>
        <div class="field">
          <label for="mdTotalInput">Total tomes prévus</label>
          <div class="flex-row" style="gap:5px;">
            <input type="number" min="1" max="300" class="input num" id="mdTotalInput" value="${manga.totalVolumes}">
            <button type="button" class="btn secondary xs" id="mdAddOneVol" style="min-height:36px;">+1</button>
          </div>
        </div>
        <div class="field">
          <label for="mdDefPrice">Prix neuf / tome (€)</label>
          <input type="text" inputmode="decimal" class="input num" id="mdDefPrice" value="${escapeHtml(formatPriceInput(manga.defaultPrice))}">
        </div>
      </div>

      <div class="action-grid">
        <button type="button" class="btn secondary sm" id="mdBatchRange">📏 Plage (T.X à T.Y)</button>
        <button type="button" class="btn secondary sm" id="mdBatchLotPrice">💸 Prix de lot</button>
        <button type="button" class="btn secondary sm" id="mdBatchRetail">🏷️ Prix neuf série</button>
        <button type="button" class="btn secondary sm" id="mdBatchPaid">€ Prix payé masse</button>
        <button type="button" class="btn sm" id="mdOwnAll">Tout posséder</button>
        <button type="button" class="btn secondary sm" id="mdUnownAll">Tout décocher</button>
        <button type="button" class="btn secondary sm" id="mdFetchCovers" style="grid-column: 1 / -1;" ${activeCoverFetches.has(manga.id) ? 'disabled' : ''}>${activeCoverFetches.has(manga.id) ? '⏳ Recherche des jaquettes…' : '🖼️ Récupérer les jaquettes des tomes'}</button>
        <div id="mdCoverFetchStatus" class="hint ${manga.lastCoverFetchStatus ? '' : 'hidden'}" style="grid-column: 1 / -1;text-align:center;font-size:.72rem;padding:0 4px;">${escapeHtml(manga.lastCoverFetchStatus || '')}</div>
      </div>

      <div class="modal-filters" id="mdFilterChips">
        <button class="chip ${activeModalFilter === 'all' ? 'active' : ''}" data-mfilter="all">Tous</button>
        <button class="chip ${activeModalFilter === 'owned' ? 'active' : ''}" data-mfilter="owned">Possédés</button>
        <button class="chip amber-active ${activeModalFilter === 'missing' ? 'active' : ''}" data-mfilter="missing">Manquants</button>
        <button class="chip ${activeModalFilter === 'unread' ? 'active' : ''}" data-mfilter="unread">Non lus</button>
        <button class="chip blue-active ${activeModalFilter === 'sealed' ? 'active' : ''}" data-mfilter="sealed">Scellés</button>
        <button class="chip purple-active ${activeModalFilter === 'lent' ? 'active' : ''}" data-mfilter="lent">Prêtés</button>
      </div>

      <div class="vol-list" id="mdVolumesList"></div>

      <div class="danger-zone">
        <button type="button" class="btn secondary sm full" id="mdEditMeta">✏️ Modifier titre / couverture / note</button>
        <button type="button" class="btn danger sm full" id="mdDeleteSeries">🗑️ Supprimer cette série</button>
      </div>
    `;

    updateModalHeaderStats(manga);
    renderModalVolumesList(manga);

    $('mdClose').onclick = closeMangaModal;

    $('mdEdition').onchange = () => {
      manga.edition = $('mdEdition').value;
      manga.updatedAt = Date.now();
      saveLibrary();
      renderMangaModalFull(manga);
      refreshAll();
    };
    $('mdPubStatus').onchange = () => {
      manga.pubStatus = $('mdPubStatus').value;
      manga.updatedAt = Date.now();
      saveLibrary();
      updateModalHeaderStats(manga);
      refreshAll();
    };
    $('mdTotalInput').onchange = () => {
      const target = Math.max(1, Math.min(300, parseInt($('mdTotalInput').value, 10) || manga.totalVolumes));
      manga.totalVolumes = target;
      for (let i = 1; i <= target; i++) ensureVolume(manga, i);
      manga.updatedAt = Date.now();
      saveLibrary();
      updateModalHeaderStats(manga);
      renderModalVolumesList(manga);
      refreshAll();
    };
    $('mdAddOneVol').onclick = () => {
      const next = manga.totalVolumes + 1;
      manga.totalVolumes = next;
      const v = ensureVolume(manga, next);
      v.owned = true;
      manga.updatedAt = Date.now();
      $('mdTotalInput').value = next;
      saveLibrary();
      updateModalHeaderStats(manga);
      renderModalVolumesList(manga);
      refreshAll();
      showToast(`Tome ${next} ajouté !`, 'success');
    };
    $('mdDefPrice').onchange = () => {
      const p = parseDecimal($('mdDefPrice').value);
      if (p === null) { $('mdDefPrice').value = formatPriceInput(manga.defaultPrice); return; }
      manga.defaultPrice = p;
      manga.updatedAt = Date.now();
      saveLibrary();
      showToast('Prix neuf par défaut mis à jour', 'success');
    };

    $('mdBatchRange').onclick = () => openBatchRangeModal(manga);
    $('mdBatchLotPrice').onclick = () => openBatchLotPriceModal(manga);
    $('mdBatchRetail').onclick = () => openBatchRetailModal(manga);
    $('mdBatchPaid').onclick = () => openBatchPaidModal(manga);
    $('mdFetchCovers').onclick = () => {
      const hasMissing = manga.volumes.some((v) => (v.number <= manga.totalVolumes || v.owned) && isVolumeCoverMissing(v, manga));
      if (hasMissing) {
        fetchVolumeCoversForManga(manga, { force: false, silent: false });
      } else {
        showConfirm(
          'Rechercher à nouveau ?',
          'Tous les tomes ont déjà une jaquette dédiée. Veux-tu forcer la recherche et remplacer celles trouvées ?',
          'Forcer la recherche',
          () => { fetchVolumeCoversForManga(manga, { force: true, silent: false }); },
          false
        );
      }
    };

    $('mdOwnAll').onclick = () => {
      const prev = JSON.parse(JSON.stringify(manga.volumes));
      for (let i = 1; i <= manga.totalVolumes; i++) ensureVolume(manga, i).owned = true;
      manga.updatedAt = Date.now();
      saveLibrary();
      updateModalHeaderStats(manga);
      renderModalVolumesList(manga);
      refreshAll();
      showToast('Tous les tomes cochés', 'success', () => {
        manga.volumes = prev; saveLibrary(); updateModalHeaderStats(manga); renderModalVolumesList(manga); refreshAll();
      });
    };

    $('mdUnownAll').onclick = () => {
      showConfirm('Tout décocher ?', 'Tous les tomes de cette série seront marqués comme non possédés (annulable pendant 5 s).', 'Tout décocher', () => {
        const prev = JSON.parse(JSON.stringify(manga.volumes));
        manga.volumes.forEach((v) => { v.owned = false; });
        manga.updatedAt = Date.now();
        saveLibrary();
        updateModalHeaderStats(manga);
        renderModalVolumesList(manga);
        refreshAll();
        showToast('Tous les tomes décochés', 'warning', () => {
          manga.volumes = prev; saveLibrary(); updateModalHeaderStats(manga); renderModalVolumesList(manga); refreshAll();
        });
      }, true);
    };

    sheet.querySelectorAll('[data-mfilter]').forEach((chip) => {
      chip.onclick = () => {
        activeModalFilter = chip.dataset.mfilter;
        sheet.querySelectorAll('[data-mfilter]').forEach((c) => c.classList.toggle('active', c === chip));
        renderModalVolumesList(manga);
      };
    });

    $('mdEditMeta').onclick = () => {
      openDialog(`
        <div class="modal-header">
          <h3 class="modal-title">Modifier la série</h3>
          <button class="icon-btn" id="emClose" style="width:32px;height:32px;">✕</button>
        </div>
        <div class="field"><label for="emTitle">Titre</label><input class="input" id="emTitle" value="${escapeHtml(manga.title)}"></div>
        <div class="field"><label for="emCover">URL couverture principale</label><input class="input" id="emCover" value="${escapeHtml(manga.cover || '')}" placeholder="https://..."></div>
        <div class="field"><label for="emNotes">Notes perso</label><textarea class="textarea" id="emNotes" style="min-height:70px;font-family:inherit;" placeholder="Édition limitée, coffret, vendeur...">${escapeHtml(manga.notes || '')}</textarea></div>
        <button class="btn secondary sm full" id="emForceCovers" style="margin-bottom:8px;">🔄 Re-rechercher toutes les jaquettes (forcé)</button>
        <button class="btn full" id="emSave">Enregistrer</button>
      `);
      $('emClose').onclick = closeDialog;
      $('emForceCovers').onclick = () => {
        closeDialog();
        showConfirm(
          'Forcer les jaquettes ?',
          'Les jaquettes déjà personnalisées ou téléchargées seront remplacées si une nouvelle couverture est trouvée.',
          'Forcer',
          () => { fetchVolumeCoversForManga(manga, { force: true, silent: false }); },
          false
        );
      };
      $('emSave').onclick = () => {
        const t = $('emTitle').value.trim();
        if (!t) { showToast('Le titre ne peut pas être vide', 'warning'); return; }
        const oldCov = manga.cover;
        manga.title = t;
        const newCov = safeUrl($('emCover').value);
        if (newCov) {
          manga.cover = newCov;
          manga.volumes.forEach((v) => { if (!v.cover || v.cover === oldCov) v.cover = newCov; });
        }
        manga.notes = $('emNotes').value.trim();
        manga.updatedAt = Date.now();
        saveLibrary();
        closeDialog();
        renderMangaModalFull(manga);
        refreshAll();
        showToast('Fiche mise à jour', 'success');
      };
    };

    $('mdDeleteSeries').onclick = () => {
      showConfirm(
        'Supprimer cette série ?',
        `<strong>${escapeHtml(manga.title)}</strong> sera retirée de ta bibliothèque.`,
        'Supprimer',
        () => {
          const idx = library.findIndex((m) => m.id === manga.id);
          if (idx === -1) return;
          const removed = library.splice(idx, 1)[0];
          saveLibrary();
          closeMangaModal();
          refreshAll();
          showToast(`${removed.title} supprimé`, 'warning', () => {
            library.splice(Math.min(idx, library.length), 0, removed);
            saveLibrary();
            refreshAll();
          });
        },
        true
      );
    };
  }

  /* ================= BATCH ACTION MODALS ================= */
  function openBatchRangeModal(manga) {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Sélection par plage</h3>
        <button class="icon-btn" id="brClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="flex-row">
        <div class="field" style="flex:1;"><label for="brFrom">Du tome</label><input type="number" min="1" class="input num" id="brFrom" value="1"></div>
        <div class="field" style="flex:1;"><label for="brTo">Au tome</label><input type="number" min="1" class="input num" id="brTo" value="${manga.totalVolumes}"></div>
      </div>
      <div class="field">
        <label for="brAction">Action</label>
        <select class="select" id="brAction">
          <option value="own">Marquer Possédés</option>
          <option value="own_read">Marquer Possédés + Lus</option>
          <option value="read">Marquer Lus (déjà possédés)</option>
          <option value="unown">Marquer Manquants</option>
        </select>
      </div>
      <button class="btn full" id="brApply">Appliquer</button>
    `);
    $('brClose').onclick = closeDialog;
    $('brApply').onclick = () => {
      let a = parseInt($('brFrom').value, 10) || 1;
      let b = parseInt($('brTo').value, 10) || a;
      if (a > b) [a, b] = [b, a];
      a = Math.max(1, a); b = Math.min(300, b);
      const act = $('brAction').value;
      for (let i = a; i <= b; i++) {
        const v = ensureVolume(manga, i);
        if (act === 'own') v.owned = true;
        else if (act === 'own_read') { v.owned = true; v.read = true; }
        else if (act === 'read' && v.owned) v.read = true;
        else if (act === 'unown') v.owned = false;
      }
      manga.updatedAt = Date.now();
      saveLibrary();
      closeDialog();
      renderMangaModalFull(manga);
      refreshAll();
      showToast(`Plage T.${a}-${b} mise à jour`, 'success');
    };
  }

  function openBatchLotPriceModal(manga) {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Répartir un prix de lot</h3>
        <button class="icon-btn" id="blClose" style="width:32px;height:32px;">✕</button>
      </div>
      <p class="hint" style="margin:0;">Exemple : tu as payé <strong>16 €</strong> pour les tomes <strong>1-8</strong> → chaque tome reçoit <strong>2,00 €</strong>.</p>
      <div class="field"><label for="blVols">Tomes du lot</label><input class="input" id="blVols" placeholder="Ex : 1-8 ou 1,2,4,5"></div>
      <div class="field"><label for="blTotal">Prix total payé (€)</label><input class="input num" id="blTotal" inputmode="decimal" placeholder="Ex : 16"></div>
      <label style="display:flex;align-items:center;gap:8px;font-size:.82rem;color:var(--muted);">
        <input type="checkbox" id="blCheckOwned" checked> Cocher automatiquement comme possédés
      </label>
      <button class="btn full" id="blApply">Répartir le prix</button>
    `);
    $('blClose').onclick = closeDialog;
    $('blApply').onclick = () => {
      const nums = parseVolumeRanges($('blVols').value);
      const total = parseDecimal($('blTotal').value);
      if (!nums.length) { showToast('Indique des numéros de tomes valides', 'warning'); return; }
      if (total === null) { showToast('Indique un prix total valide', 'warning'); return; }
      const autoOwn = $('blCheckOwned').checked;
      const targets = nums.filter((n) => autoOwn || (manga.volumes.find((v) => v.number === n)?.owned));
      if (!targets.length) { showToast('Aucun tome possédé dans cette plage', 'warning'); return; }
      const unit = Math.round((total / targets.length) * 100) / 100;
      targets.forEach((n) => {
        const v = ensureVolume(manga, n);
        if (autoOwn) v.owned = true;
        v.paidPrice = unit;
        v.paidPriceExplicit = unit === 0;
      });
      manga.updatedAt = Date.now();
      saveLibrary();
      closeDialog();
      renderMangaModalFull(manga);
      refreshAll();
      showToast(`${formatEuro(unit)}/tome appliqué à ${targets.length} tomes`, 'success');
    };
  }

  function openBatchRetailModal(manga) {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Prix neuf sur toute la série</h3>
        <button class="icon-btn" id="rtClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="field"><label for="rtPrice">Nouveau prix neuf (€)</label><input class="input num" id="rtPrice" inputmode="decimal" value="${escapeHtml(formatPriceInput(manga.defaultPrice))}"></div>
      <button class="btn full" id="rtApply">Appliquer à tous les tomes</button>
    `);
    $('rtClose').onclick = closeDialog;
    $('rtApply').onclick = () => {
      const val = parseDecimal($('rtPrice').value);
      if (val === null) { showToast('Prix invalide (aucun changement)', 'warning'); return; }
      manga.defaultPrice = val;
      manga.volumes.forEach((v) => { v.retailPrice = val; });
      manga.updatedAt = Date.now();
      saveLibrary();
      closeDialog();
      renderMangaModalFull(manga);
      refreshAll();
      showToast(`Prix neuf fixé à ${formatEuro(val)}`, 'success');
    };
  }

  function openBatchPaidModal(manga) {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Prix payé en masse</h3>
        <button class="icon-btn" id="bpClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="field"><label for="bpPrice">Prix payé unitaire (€)</label><input class="input num" id="bpPrice" inputmode="decimal" placeholder="Ex : 3,50"></div>
      <label style="display:flex;align-items:center;gap:8px;font-size:.82rem;color:var(--muted);">
        <input type="checkbox" id="bpOnlyEmpty"> Appliquer uniquement aux tomes sans prix
      </label>
      <button class="btn full" id="bpApply">Appliquer aux tomes possédés</button>
    `);
    $('bpClose').onclick = closeDialog;
    $('bpApply').onclick = () => {
      const val = parseDecimal($('bpPrice').value);
      if (val === null) { showToast('Indique un prix valide', 'warning'); return; }
      const onlyEmpty = $('bpOnlyEmpty').checked;
      let count = 0;
      manga.volumes.forEach((v) => {
        if (!v.owned) return;
        if (onlyEmpty && v.paidPrice !== null && v.paidPrice !== undefined) return;
        v.paidPrice = val;
        v.paidPriceExplicit = val === 0;
        count++;
      });
      manga.updatedAt = Date.now();
      saveLibrary();
      closeDialog();
      renderMangaModalFull(manga);
      refreshAll();
      showToast(`${formatEuro(val)} appliqué à ${count} tome${count > 1 ? 's' : ''}`, 'success');
    };
  }

  /* ================= ISBN RESOLVER & FULLSCREEN SCANNER ================= */
  async function resolveIsbn(rawIsbn) {
    const clean = String(rawIsbn || '').replace(/\D/g, '');
    if (!clean.startsWith('978') && !clean.startsWith('979')) return null;

    let rawTitle = null;
    let foundCover = '';

    // 1. Google Books
    try {
      const gRes = await fetch(googleBooksApiUrl(`q=isbn:${encodeURIComponent(clean)}`));
      if (gRes.ok) {
        const gData = await gRes.json();
        const info = gData?.items?.[0]?.volumeInfo;
        if (info?.title) rawTitle = info.title;
        if (info?.imageLinks) foundCover = cleanGoogleBooksCover(info.imageLinks);
      }
    } catch (_) {}

    // 2. BnF SRU (très bon sur les éditions françaises, mais ne fournit pas la jaquette)
    if (!rawTitle) {
      try {
        const bnfRes = await fetch(`https://catalogue.bnf.fr/api/SRU?version=1.2&operation=searchRetrieve&query=bib.isbn%20adj%20"${clean}"&recordSchema=dublincore`);
        const xmlText = await bnfRes.text();
        const xml = new DOMParser().parseFromString(xmlText, 'text/xml');
        const node = xml.querySelector('title') || xml.getElementsByTagName('dc:title')[0];
        if (node?.textContent) rawTitle = node.textContent;
      } catch (_) {}
    }

    // 3. Open Library (même si la BnF a trouvé le titre, avec déduplication d'URLs)
    if (!rawTitle || !foundCover) {
      const triedOlUrls = new Set();
      try {
        const olRes = await fetch(`https://openlibrary.org/isbn/${clean}.json`);
        if (olRes.ok) {
          const ol = await olRes.json();
          if (!rawTitle && ol?.title) rawTitle = ol.title;
          if (!foundCover && Array.isArray(ol?.covers) && ol.covers.length > 0) {
            const olCoverUrl = `https://covers.openlibrary.org/b/isbn/${clean}-L.jpg?default=false`;
            triedOlUrls.add(olCoverUrl);
            if (await canLoadCoverImage(olCoverUrl)) foundCover = olCoverUrl;
          }
        }
      } catch (_) {}

      // Fallback direct sur covers.openlibrary.org avec ?default=false uniquement si non déjà testé
      if (!foundCover && rawTitle) {
        const directOlCover = `https://covers.openlibrary.org/b/isbn/${clean}-L.jpg?default=false`;
        if (!triedOlUrls.has(directOlCover)) {
          triedOlUrls.add(directOlCover);
          if (await canLoadCoverImage(directOlCover)) foundCover = directOlCover;
        }
      }
    }

    if (!rawTitle) return null;

    const { seriesTitle, volumeNumber } = extractVolumeInfoFromTitle(rawTitle);
    return { isbn: clean, rawTitle, seriesTitle, volumeNumber, cover: foundCover };
  }

  function findLibraryMatch(seriesTitle) {
    const s = seriesTitle.toLowerCase().trim();
    return library.find((m) => {
      const t = m.title.toLowerCase().trim();
      const st = (m.searchTitle || '').toLowerCase().trim();
      if (t === s || st === s) return true;
      if (s.length <= 5) return t.split(/\s+/).includes(s) || st.split(/\s+/).includes(s);
      return t.includes(s) || s.includes(t) || (st && (st.includes(s) || s.includes(st)));
    }) || null;
  }

  function showScanOverlay(kind, icon, status, detail, actions) {
    const ov = $('scanResultOverlay');
    ov.className = `scan-result-overlay open ${kind}`;
    $('scanResIcon').textContent = icon;
    $('scanResStatus').textContent = status;
    $('scanResDetail').textContent = detail;
    const actEl = $('scanResActions');
    actEl.innerHTML = '';
    actions.forEach(({ label, cls, onClick }) => {
      const b = document.createElement('button');
      b.className = `btn sm ${cls || 'secondary'}`;
      b.textContent = label;
      b.onclick = onClick;
      actEl.appendChild(b);
    });
  }

  function hideScanOverlay() {
    $('scanResultOverlay').className = 'scan-result-overlay';
    scannerBusy = false;
  }

  async function handleDetectedIsbn(isbn) {
    if (scannerBusy) return;
    scannerBusy = true;
    try { navigator.vibrate?.(70); } catch (_) {}

    showScanOverlay('new', '🔎', 'Recherche…', `ISBN ${isbn} — interrogation Google Books / BnF / Open Library`, []);

    const info = await resolveIsbn(isbn);
    if (!info) {
      showScanOverlay('err', '❓', 'ISBN introuvable', `Aucun livre trouvé pour ${isbn}. Essaie la recherche par titre.`, [
        { label: 'Rescanner', cls: 'secondary', onClick: () => { hideScanOverlay(); resumeScannerIfNeeded(); } },
        { label: 'Chercher par titre', cls: '', onClick: () => { stopScanner(); switchTab('add'); } }
      ]);
      return;
    }

    const match = findLibraryMatch(info.seriesTitle);

    if (match) {
      if (info.volumeNumber) {
        const vol = match.volumes.find((v) => v.number === info.volumeNumber);
        const alreadyOwned = Boolean(vol && vol.owned);
        if (alreadyOwned) {
          if (info.cover && (!vol.cover || vol.cover === match.cover)) {
            vol.cover = info.cover;
            match.updatedAt = Date.now();
            saveLibrary();
            refreshAll();
          }
          showScanOverlay('owned', '✅', 'DÉJÀ POSSÉDÉ', `${match.title} — Tome ${info.volumeNumber}`, [
            { label: 'Rescanner', cls: 'secondary', onClick: () => { hideScanOverlay(); resumeScannerIfNeeded(); } },
            { label: 'Voir fiche', cls: '', onClick: () => { stopScanner(); openMangaModal(match.id); } }
          ]);
        } else {
          if (scannerMode === 'add') {
            const v = ensureVolume(match, info.volumeNumber);
            v.owned = true;
            if (info.cover && (!v.cover || v.cover === match.cover)) v.cover = info.cover;
            match.updatedAt = Date.now();
            saveLibrary();
            refreshAll();
            showScanOverlay('owned', '🎉', 'AJOUTÉ !', `${match.title} — Tome ${info.volumeNumber} marqué comme possédé.`, [
              { label: 'Scanner un autre', cls: 'secondary', onClick: () => { hideScanOverlay(); resumeScannerIfNeeded(); } },
              { label: 'Saisir le prix', cls: 'green', onClick: () => { stopScanner(); openMangaModal(match.id); } }
            ]);
          } else {
            showScanOverlay('missing', '❌', 'MANQUANT !', `${match.title} — Tome ${info.volumeNumber} n'est pas encore dans ta collection.`, [
              { label: 'Marquer possédé', cls: 'green', onClick: () => {
                  const v = ensureVolume(match, info.volumeNumber);
                  v.owned = true;
                  if (info.cover && (!v.cover || v.cover === match.cover)) v.cover = info.cover;
                  match.updatedAt = Date.now();
                  saveLibrary();
                  refreshAll();
                  stopScanner();
                  openMangaModal(match.id);
                  showToast(`${match.title} T.${info.volumeNumber} ajouté !`, 'success');
                }
              },
              { label: 'Rescanner', cls: 'secondary', onClick: () => { hideScanOverlay(); resumeScannerIfNeeded(); } }
            ]);
          }
        }
      } else {
        // Cas corrigé : série reconnue mais numéro de tome non détecté
        showScanOverlay('missing', '⚠️', 'SÉRIE TROUVÉE', `"${match.title}" est déjà dans ta collection, mais le numéro de tome n'a pas pu être lu (${info.rawTitle}).`, [
          { label: 'Choisir le tome', cls: 'green', onClick: () => { stopScanner(); openMangaModal(match.id); } },
          { label: 'Rescanner', cls: 'secondary', onClick: () => { hideScanOverlay(); resumeScannerIfNeeded(); } }
        ]);
      }
      return;
    }

    // Nouvelle série absente de la collection
    showScanOverlay('new', '📘', 'NOUVELLE SÉRIE', `${info.seriesTitle}${info.volumeNumber ? ' — Tome ' + info.volumeNumber : ''} n'est pas dans ta bibliothèque.`, [
      { label: 'Ajouter via AniList', cls: 'green', onClick: async () => {
          showScanOverlay('new', '⏳', 'Ajout…', `Recherche "${info.seriesTitle}" sur AniList`, []);
          await addFromScanToAniList(info);
        }
      },
      { label: 'Rescanner', cls: 'secondary', onClick: () => { hideScanOverlay(); resumeScannerIfNeeded(); } }
    ]);
  }

  async function addFromScanToAniList(info) {
    try {
      const res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          query: `query ($s: String) { Page(perPage: 1) { media(search: $s, type: MANGA, sort: SEARCH_MATCH) { id title { userPreferred english romaji } coverImage { extraLarge } volumes status format } } }`,
          variables: { s: info.seriesTitle }
        })
      });
      const json = await res.json();
      const m = json?.data?.Page?.media?.[0];
      if (!m) {
        stopScanner();
        switchTab('add');
        $('addSearchInput').value = info.seriesTitle;
        $('addSearchClear').classList.add('visible');
        runAniListSearch(info.seriesTitle);
        showToast('Choisis la bonne série dans les résultats', 'warning');
        return;
      }
      const title = m.title?.userPreferred || m.title?.english || m.title?.romaji;
      const exact = await getExactVolumeCount(m.volumes, m.title?.romaji || title);
      stopScanner();
      addMangaToLibrary({
        id: String(m.id),
        title,
        searchTitle: m.title?.romaji || title,
        cover: safeUrl(m.coverImage?.extraLarge) || info.cover || '',
        totalVolumes: Math.max(exact || 1, info.volumeNumber || 1),
        pubStatus: m.format === 'ONE_SHOT' ? 'ONE_SHOT' : (m.status || ''),
        ownVolume: info.volumeNumber || null,
        volumeCover: info.cover || ''
      });
    } catch (_) {
      stopScanner();
      openManualAddModal(info.seriesTitle);
    }
  }

  function loadScriptOnce(src, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      if (window.Html5Qrcode) return resolve();
      const s = document.createElement('script');
      s.src = src;
      const t = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      s.onload = () => { clearTimeout(t); resolve(); };
      s.onerror = () => { clearTimeout(t); reject(new Error('load error')); };
      document.head.appendChild(s);
    });
  }

  async function startScanner(mode = 'add') {
    scannerMode = mode;
    scannerBusy = false;
    torchOn = false;
    hideScanOverlay();
    $('scannerTitle').textContent = mode === 'check' ? 'Vérifier un ISBN' : 'Scan Express (Ajouter)';
    $('scannerHint').textContent = mode === 'check'
      ? 'Scanne un code-barres pour voir instantanément si tu as déjà le tome.'
      : 'Scanne un code-barres ISBN pour ajouter le tome en 1 seconde.';
    $('scannerModal').classList.add('open');

    const video = $('scannerVideo');
    const qrMount = $('qrReaderMount');
    video.classList.remove('hidden');
    qrMount.classList.add('hidden');
    $('scanReticle').classList.remove('hidden');

    if ('BarcodeDetector' in window) {
      try {
        videoStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
        });
        video.srcObject = videoStream;
        await video.play();

        const track = videoStream.getVideoTracks()[0];
        const caps = track?.getCapabilities?.();
        $('btnScannerTorch').style.display = caps?.torch ? 'inline-flex' : 'none';

        const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a'] });
        scanLoopActive = true;
        const loop = async () => {
          if (!scanLoopActive) return;
          if (!scannerBusy && video.readyState >= 2) {
            try {
              const codes = await detector.detect(video);
              if (codes.length && codes[0].rawValue) {
                handleDetectedIsbn(codes[0].rawValue);
              }
            } catch (_) {}
          }
          if (scanLoopActive) requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        return;
      } catch (err) {
        if (err && err.name === 'NotAllowedError') {
          showToast('Autorise la caméra ou saisis l’ISBN manuellement', 'warning');
          stopScanner();
          openManualIsbnModal(mode);
          return;
        }
      }
    }

    // Repli WebView : html5-qrcode chargé à la demande
    try {
      await loadScriptOnce('https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js');
      video.classList.add('hidden');
      qrMount.classList.remove('hidden');
      $('scanReticle').classList.add('hidden');
      html5QrInstance = new Html5Qrcode('qrReaderMount');
      await html5QrInstance.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 260, height: 120 } },
        (decodedText) => handleDetectedIsbn(decodedText),
        () => {}
      );
    } catch (_) {
      stopScanner();
      showToast('Caméra indisponible ici — saisie ISBN ouverte', 'warning');
      openManualIsbnModal(mode);
    }
  }

  function resumeScannerIfNeeded() {
    // Nothing to restart for continuous loop; clear busy flag handled in hideScanOverlay
  }

  function stopScanner() {
    scanLoopActive = false;
    scannerBusy = false;
    hideScanOverlay();
    $('scannerModal').classList.remove('open');
    $('btnScannerTorch').style.display = 'none';
    if (videoStream) {
      videoStream.getTracks().forEach((t) => t.stop());
      videoStream = null;
    }
    if (html5QrInstance) {
      html5QrInstance.stop().then(() => html5QrInstance.clear()).catch(() => {});
      html5QrInstance = null;
    }
  }

  function openManualIsbnModal(mode = 'add') {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">${mode === 'check' ? 'Vérifier un ISBN' : 'Ajouter par ISBN'}</h3>
        <button class="icon-btn" id="miClose" style="width:32px;height:32px;">✕</button>
      </div>
      <div class="field">
        <label for="miInput">Code-barres ISBN-13 (ex : 9782723493680)</label>
        <input type="text" inputmode="numeric" class="input num" id="miInput" placeholder="978...">
      </div>
      <button class="btn full" id="miGo">Rechercher</button>
    `);
    $('miClose').onclick = closeDialog;
    $('miGo').onclick = () => {
      const code = $('miInput').value.replace(/\D/g, '');
      if (code.length < 10) { showToast('ISBN invalide (13 chiffres attendus)', 'warning'); return; }
      closeDialog();
      scannerMode = mode;
      $('scannerModal').classList.add('open');
      handleDetectedIsbn(code);
    };
  }

  /* ================= BACKUP / IMPORT / EXPORT ================= */
  function getBackupJsonString() {
    return JSON.stringify(library, null, 2);
  }

  function exportJsonFile() {
    const jsonStr = getBackupJsonString();
    const filename = `manga_collect_backup_${new Date().toISOString().slice(0, 10)}.json`;
    try {
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      settings.lastBackup = getTodayLabel();
      saveSettings();
      updateBackupLabel();
      showToast('Sauvegarde téléchargée !', 'success');
    } catch (_) {
      copyJsonToClipboard();
    }
  }

  async function shareJson() {
    const jsonStr = getBackupJsonString();
    const filename = `manga_collect_backup_${new Date().toISOString().slice(0, 10)}.json`;
    if (navigator.share) {
      try {
        const file = new File([jsonStr], filename, { type: 'application/json' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: 'Sauvegarde Manga Collect', files: [file] });
        } else {
          await navigator.share({ title: 'Sauvegarde Manga Collect', text: jsonStr });
        }
        settings.lastBackup = getTodayLabel();
        saveSettings();
        updateBackupLabel();
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    copyJsonToClipboard();
  }

  async function copyJsonToClipboard() {
    const jsonStr = getBackupJsonString();
    try {
      await navigator.clipboard.writeText(jsonStr);
      settings.lastBackup = getTodayLabel();
      saveSettings();
      updateBackupLabel();
      showToast('JSON copié dans le presse-papiers !', 'success');
    } catch (_) {
      openDialog(`
        <div class="modal-header">
          <h3 class="modal-title">Copier la sauvegarde</h3>
          <button class="icon-btn" id="cpClose" style="width:32px;height:32px;">✕</button>
        </div>
        <textarea class="textarea" id="cpArea" readonly>${escapeHtml(jsonStr)}</textarea>
        <button class="btn full" id="cpSelect">Tout sélectionner</button>
      `);
      $('cpClose').onclick = closeDialog;
      $('cpSelect').onclick = () => { $('cpArea').select(); showToast('Maintiens appuyé → Copier', 'info'); };
    }
  }

  function exportCsv() {
    const rows = [['Série', 'Édition', 'Statut', 'Tome', 'Possédé', 'Lu', 'Scellé', 'Prêté à', 'Prix neuf (€)', 'Prix payé (€)']];
    library.forEach((m) => {
      const s = getMangaStats(m);
      s.visibleVols.forEach((v) => {
        rows.push([
          m.title, m.edition || 'Standard', m.pubStatus || '', v.number,
          v.owned ? 'Oui' : 'Non', v.read ? 'Oui' : 'Non', v.sealed ? 'Oui' : 'Non', v.lentTo || '',
          Number.isFinite(v.retailPrice) ? v.retailPrice.toFixed(2).replace('.', ',') : '',
          (v.paidPrice !== null && v.paidPrice !== undefined && Number.isFinite(v.paidPrice)) ? v.paidPrice.toFixed(2).replace('.', ',') : ''
        ]);
      });
    });
    const csv = '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `manga_collect_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast('Export CSV généré', 'success');
  }

  function openPasteImportModal() {
    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Coller une sauvegarde JSON</h3>
        <button class="icon-btn" id="piClose" style="width:32px;height:32px;">✕</button>
      </div>
      <textarea class="textarea" id="piText" placeholder='[ { "id": "63327", "title": "Tokyo Ghoul", ... } ]'></textarea>
      <button class="btn full" id="piParse">Analyser le JSON</button>
    `);
    $('piClose').onclick = closeDialog;
    $('piParse').onclick = () => processImportedJsonText($('piText').value);
  }

  function processImportedJsonText(text) {
    let parsed;
    try {
      parsed = JSON.parse(String(text || '').trim());
    } catch (_) {
      showToast('JSON invalide (erreur de syntaxe)', 'error');
      return;
    }
    if (!Array.isArray(parsed) || !parsed.length) {
      showToast('Le JSON ne contient aucune série', 'warning');
      return;
    }

    const incoming = parsed.map((m) => normalizeManga(m, !m.edition && m.isOpen !== undefined));
    const totalOwned = incoming.reduce((acc, m) => acc + getMangaStats(m).ownedCount, 0);

    openDialog(`
      <div class="modal-header">
        <h3 class="modal-title">Importer ${incoming.length} série${incoming.length > 1 ? 's' : ''}</h3>
        <button class="icon-btn" id="imClose" style="width:32px;height:32px;">✕</button>
      </div>
      <p style="font-size:.88rem;margin:0;line-height:1.45;">
        Sauvegarde valide détectée : <strong>${incoming.length} série${incoming.length > 1 ? 's' : ''}</strong> et <strong>${totalOwned} tome${totalOwned > 1 ? 's' : ''} possédés</strong>.
      </p>
      <div class="flex-row" style="margin-top:6px;">
        <button class="btn secondary sm" style="flex:1;" id="imMerge">Fusionner</button>
        <button class="btn sm" style="flex:1;" id="imReplace">Remplacer tout</button>
      </div>
      <p class="hint" style="margin:0;"><strong>Fusionner</strong> garde tes séries actuelles et ajoute/met à jour celles du fichier.</p>
    `);
    $('imClose').onclick = closeDialog;
    $('imReplace').onclick = () => {
      library = incoming;
      saveLibrary();
      closeDialog();
      refreshAll();
      switchTab('library');
      showToast(`${incoming.length} séries restaurées !`, 'success');
    };
    $('imMerge').onclick = () => {
      let added = 0, updated = 0;
      incoming.forEach((inc) => {
        const idx = library.findIndex((m) => m.id === inc.id);
        if (idx === -1) { library.push(inc); added++; }
        else { library[idx] = inc; updated++; }
      });
      saveLibrary();
      closeDialog();
      refreshAll();
      switchTab('library');
      showToast(`Fusion : +${added} ajoutées, ${updated} mises à jour`, 'success');
    };
  }

  /* ================= GLOBAL EVENT BINDINGS ================= */
  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('btnViewToggle').onclick = () => {
      settings.viewMode = settings.viewMode === 'grid' ? 'list' : 'grid';
      saveSettings();
      updateViewToggleIcon();
      renderLibrary();
    };

    $('btnQuickScanCheck').onclick = () => startScanner('check');
    $('btnScanAdd').onclick = () => startScanner('add');
    $('btnScanCheckAddTab').onclick = () => startScanner('check');
    $('btnManualIsbn').onclick = () => openManualIsbnModal('add');
    $('btnManualAdd').onclick = () => openManualAddModal('');

    $('btnScannerClose').onclick = stopScanner;
    $('btnScannerManual').onclick = () => { const m = scannerMode; stopScanner(); openManualIsbnModal(m); };
    $('btnScannerTorch').onclick = async () => {
      const track = videoStream?.getVideoTracks?.()[0];
      if (!track) return;
      try {
        torchOn = !torchOn;
        await track.applyConstraints({ advanced: [{ torch: torchOn }] });
        $('btnScannerTorch').textContent = torchOn ? '🔦 Éteindre' : '🔦 Torche';
      } catch (_) {}
    };

    // Library search
    $('libSearch').addEventListener('input', () => {
      $('libSearchClear').classList.toggle('visible', $('libSearch').value.length > 0);
      renderLibrary();
    });
    $('libSearchClear').onclick = () => {
      $('libSearch').value = '';
      $('libSearchClear').classList.remove('visible');
      renderLibrary();
    };

    document.querySelectorAll('#libFilterChips .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        settings.filter = chip.dataset.filter;
        saveSettings();
        document.querySelectorAll('#libFilterChips .chip').forEach((c) => c.classList.toggle('active', c === chip));
        renderLibrary();
      });
    });

    $('libSort').onchange = () => {
      settings.sortBy = $('libSort').value;
      saveSettings();
      renderLibrary();
    };

    // Add tab search
    $('addSearchInput').addEventListener('input', () => {
      const q = $('addSearchInput').value.trim();
      $('addSearchClear').classList.toggle('visible', q.length > 0);
      clearTimeout(addSearchTimer);
      if (q.length < 2) { $('addSearchResults').innerHTML = ''; return; }
      addSearchTimer = setTimeout(() => runAniListSearch(q), 320);
    });
    $('addSearchClear').onclick = () => {
      $('addSearchInput').value = '';
      $('addSearchClear').classList.remove('visible');
      $('addSearchResults').innerHTML = '';
    };

    // Wishlist
    $('wishTargetPrice').addEventListener('input', () => {
      settings.targetOccazPrice = $('wishTargetPrice').value;
      saveSettings();
      const targetUnit = parseDecimal(settings.targetOccazPrice);
      const totalMissing = parseInt($('wishTotalMissing').textContent, 10) || 0;
      $('wishTargetBudget').textContent = targetUnit !== null
        ? `Cible occaz : ${formatEuro(totalMissing * targetUnit)}`
        : 'Cible occaz : —';
    });

    $('btnCopyWishlist').onclick = async () => {
      const lines = library
        .map((m) => ({ m, s: getMangaStats(m) }))
        .filter(({ s }) => !s.isComplete)
        .map(({ m, s }) => `• ${m.title} : ${formatRanges(s.missing).join(', ')} (${s.missingCount} tome${s.missingCount > 1 ? 's' : ''})`);
      if (!lines.length) { showToast('Aucun tome manquant à copier', 'info'); return; }
      const text = `Tomes manquants :\n${lines.join('\n')}`;
      try {
        await navigator.clipboard.writeText(text);
        showToast('Liste d’achats copiée !', 'success');
      } catch (_) {
        openDialog(`
          <div class="modal-header"><h3 class="modal-title">Liste d'achats</h3><button class="icon-btn" id="wlClose" style="width:32px;height:32px;">✕</button></div>
          <textarea class="textarea" readonly>${escapeHtml(text)}</textarea>
        `);
        $('wlClose').onclick = closeDialog;
      }
    };

    ['lotSeries', 'lotVolumesInput', 'lotPriceInput'].forEach((id) => {
      $(id).addEventListener('input', updateLotCalc);
      $(id).addEventListener('change', updateLotCalc);
    });

    // Stats / Backup / Settings
    $('btnExportJson').onclick = exportJsonFile;
    $('btnShareJson').onclick = shareJson;
    $('btnCopyJson').onclick = copyJsonToClipboard;
    $('btnExportCsv').onclick = exportCsv;
    $('btnImportPaste').onclick = openPasteImportModal;
    $('btnImportFile').onclick = () => $('importFileInput').click();
    $('importFileInput').onchange = (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => processImportedJsonText(ev.target.result);
      reader.onerror = () => showToast('Impossible de lire le fichier', 'error');
      reader.readAsText(file);
      e.target.value = '';
    };

    $('toggleAmoled').onchange = () => {
      settings.amoled = $('toggleAmoled').checked;
      saveSettings();
      applySettingsUI();
    };
    $('globalDefaultPrice').onchange = () => {
      const p = parseDecimal($('globalDefaultPrice').value);
      if (p === null) { $('globalDefaultPrice').value = formatPriceInput(settings.defaultPrice); return; }
      settings.defaultPrice = p;
      saveSettings();
      showToast(`Prix neuf par défaut : ${formatEuro(p)}`, 'success');
    };
    $('googleBooksApiKey').onchange = () => {
      settings.googleBooksApiKey = $('googleBooksApiKey').value.trim();
      saveSettings();
      showToast(settings.googleBooksApiKey ? 'Clé API Google Books enregistrée' : 'Clé API Google Books supprimée', 'success');
    };
    $('btnResetAll').onclick = () => {
      showConfirm('Réinitialiser la collection ?', 'Toutes tes séries seront supprimées. Pense à sauvegarder ton JSON avant !', 'Tout effacer', () => {
        const snapshot = library;
        library = [];
        saveLibrary();
        refreshAll();
        showToast('Bibliothèque vidée', 'warning', () => {
          library = snapshot;
          saveLibrary();
          refreshAll();
        });
      }, true);
    };

    // Modal backdrop tap-outside & Escape
    $('mangaModal').addEventListener('click', (e) => { if (e.target === $('mangaModal')) closeMangaModal(); });
    $('dialogModal').addEventListener('click', (e) => { if (e.target === $('dialogModal')) closeDialog(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if ($('dialogModal').classList.contains('open')) closeDialog();
        else if ($('scannerModal').classList.contains('open')) stopScanner();
        else if ($('mangaModal').classList.contains('open')) closeMangaModal();
      }
    });
  }

  /* ================= INIT ================= */
  async function scheduleAutoCoverFetch() {
    const mangaToFetch = library.filter(manga => {
      return manga.volumes.some(v => isVolumeCoverMissing(v, manga));
    });

    if (mangaToFetch.length === 0) return;

    for (const manga of mangaToFetch) {
      if (activeCoverFetches.has(manga.id)) continue;

      const runFetch = async () => {
        await fetchVolumeCoversForManga(manga, { silent: true });
      };

      if ('requestIdleCallback' in window) {
        window.requestIdleCallback(runFetch);
      } else {
        setTimeout(runFetch, 1000);
      }
      
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  loadState();
  bindEvents();
  refreshAll();
  scheduleAutoCoverFetch();


  // Enregistrement du Service Worker uniquement en HTTPS ou localhost (évite l'erreur dans file:// / WebView)
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
