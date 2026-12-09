/**
 * =====================================================================
 * PEMBAGI ASSY TERPADU - MAIN APPLICATION SCRIPT (app.js)
 * =====================================================================
 * Konfigurasi link Google Sheets berada di file terpisah: ./config.js
 */

const CONFIG = window.APP_CONFIG || {};

let WEB_APP_URL_REG = CONFIG.WEB_APP_URL_REG || '';
let WEB_APP_URL_SMV = CONFIG.WEB_APP_URL_SMV || '';
const SYNC_JOBS_ENDPOINT = CONFIG.SYNC_JOBS_ENDPOINT || '/api/sync-jobs';
const SYNC_PROXY_ENDPOINT = CONFIG.SYNC_PROXY_ENDPOINT || '/api/sync-sheets';
const LOCAL_CACHE_REG = CONFIG.LOCAL_CACHE_REG || '/api/cache/reg';
const LOCAL_CACHE_SMV = CONFIG.LOCAL_CACHE_SMV || '/api/cache/smv';
const LOCAL_CACHE_FALLBACK_REG = CONFIG.LOCAL_CACHE_FALLBACK_REG || '/assets/aistudio/reg_cache.json';
const LOCAL_CACHE_FALLBACK_SMV = CONFIG.LOCAL_CACHE_FALLBACK_SMV || '/assets/aistudio/smv_cache.json';

let dbDataRaw = [];
let dbSmvDataRaw = [];
let wipDataRaw = [];
let currentWipFileName = '';
let processedResults = [];
let categoryLocks = {};
let savePendingQueue = Promise.resolve();

let historyStack = [];
let historyIndex = -1;

let currentWorkspaceFilter = 'ALL';
let currentSort = { col: null, dir: null };
let gridFilters = {};
let historyFilters = {};
let currentSavedFilter = 'ALL';
let savedGridFilters = {};
let globalSavedSearchStr = '';
let tooltipTimeout;
let contextMenuTargetId = null;
let isMainPoolExpanded = true;
let mainPoolWidth = Math.min(920, Math.max(340, parseInt(localStorage.getItem('main-pool-width') || '560', 10) || 560));
let selectedRowId = null;

const AUTO_THEME_PALETTE = [
    '#ec4899', // Pink
    '#a855f7', // Purple
    '#f43f5e', // Rose
    '#0ea5e9', // Sky Blue
    '#6366f1', // Indigo
    '#10b981', // Emerald
    '#14b8a6', // Teal
    '#f59e0b', // Amber
    '#f97316', // Coral Orange
    '#8b5cf6', // Violet
    '#06b6d4', // Cyan
    '#d946ef'  // Fuchsia
];

const syncInProgress = { REG: false, SMV: false };
const syncMode = { REG: null, SMV: null };
const syncAbort = { REG: null, SMV: null };
const hideProgressTimers = { REG: null, SMV: null };

const aiCategories = CONFIG.CATEGORIES || [
    'SMV (Line 1)', 'SMV (Line 2)',
    'REG (Line 1)', 'REG (Line 2)',
    'SMC (Line 1)', 'SMC (Line 2)'
];

const categoryColors = {
    'SMV (Line 1)': { bg: 'bg-purple-50', border: 'border-purple-200', text: 'text-purple-700', badge: 'bg-purple-100 text-purple-600', dark: 'bg-purple-600' },
    'SMV (Line 2)': { bg: 'bg-fuchsia-50', border: 'border-fuchsia-200', text: 'text-fuchsia-700', badge: 'bg-fuchsia-100 text-fuchsia-600', dark: 'bg-fuchsia-600' },
    'REG (Line 1)': { bg: 'bg-blue-50', border: 'border-blue-200', text: 'text-blue-700', badge: 'bg-blue-100 text-blue-600', dark: 'bg-blue-600' },
    'REG (Line 2)': { bg: 'bg-indigo-50', border: 'border-indigo-200', text: 'text-indigo-700', badge: 'bg-indigo-100 text-indigo-600', dark: 'bg-indigo-600' },
    'SMC (Line 1)': { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-700', badge: 'bg-emerald-100 text-emerald-600', dark: 'bg-emerald-600' },
    'SMC (Line 2)': { bg: 'bg-teal-50', border: 'border-teal-200', text: 'text-teal-700', badge: 'bg-teal-100 text-teal-600', dark: 'bg-teal-600' }
};

const dbName = 'ShiftBalancerDB';
const storeOS = 'controlOS';
const storeOS_SMV = 'controlOS_SMV';
const storePending = 'pendingWIP';

// =====================================================================
// DATABASE (IndexedDB)
// =====================================================================
function initDB() {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            return reject(new Error('IndexedDB tidak tersedia.'));
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                reject(new Error('IndexedDB timeout.'));
            }
        }, 5000);
        const req = indexedDB.open(dbName, 2);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(storeOS)) db.createObjectStore(storeOS);
            if (!db.objectStoreNames.contains(storeOS_SMV)) db.createObjectStore(storeOS_SMV);
            if (!db.objectStoreNames.contains(storePending)) db.createObjectStore(storePending);
        };
        req.onsuccess = () => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(req.result);
            }
        };
        req.onerror = () => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(req.error);
            }
        };
        req.onblocked = () => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error('IndexedDB sedang terkunci oleh tab lain.'));
            }
        };
    });
}

async function idbPut(storeName, key, data) {
    try {
        const db = await initDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).put(data, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (err) {
        console.warn('idbPut dilewati:', err);
    }
}

async function idbGet(storeName, key) {
    try {
        const db = await initDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    } catch (err) {
        console.warn('idbGet dilewati:', err);
        return null;
    }
}

async function idbDelete(storeName, key) {
    try {
        const db = await initDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (err) {
        console.warn('idbDelete dilewati:', err);
    }
}

async function idbClearAll() {
    try {
        const db = await initDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction([storeOS, storeOS_SMV, storePending], 'readwrite');
            tx.objectStore(storeOS).clear();
            tx.objectStore(storeOS_SMV).clear();
            tx.objectStore(storePending).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (err) {
        console.warn('idbClearAll dilewati:', err);
    }
}

async function restartApp() {
    const confirmRestart = await Swal.fire({
        title: 'Restart App?',
        html: '<span class="text-sm font-semibold text-slate-500">Semua data sync Control OS (REG & SMV), file WIP, Workspace, dan Hasil Saved akan dihapus bersih. Anda harus sync dan upload ulang untuk memunculkannya kembali.</span>',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#e11d48',
        confirmButtonText: 'Ya, Hapus Semua',
        cancelButtonText: 'Batal',
        heightAuto: false,
        customClass: { popup: 'rounded-[2rem] border border-white bg-white/95 backdrop-blur-xl shadow-2xl' }
    });
    if (!confirmRestart.isConfirmed) return;

    // Hentikan sync yang sedang berjalan
    if (syncAbort.REG) { try { syncAbort.REG.abort(); } catch (_) {} }
    if (syncAbort.SMV) { try { syncAbort.SMV.abort(); } catch (_) {} }
    syncInProgress.REG = false;
    syncInProgress.SMV = false;
    syncMode.REG = null;
    syncMode.SMV = null;
    syncAbort.REG = null;
    syncAbort.SMV = null;

    // Tunggu antrean simpan terakhir lalu hapus seluruh IndexedDB
    try { await savePendingQueue; } catch (_) {}
    await idbClearAll();
    localStorage.setItem('app-manual-reset', '1');

    // Reset semua state aplikasi di memori
    dbDataRaw = [];
    dbSmvDataRaw = [];
    wipDataRaw = [];
    currentWipFileName = '';
    processedResults = [];
    categoryLocks = {};
    historyStack = [];
    historyIndex = -1;
    selectedRowId = null;
    currentWorkspaceFilter = 'ALL';
    currentSavedFilter = 'ALL';
    currentSort = { col: null, dir: null };
    gridFilters = {};
    savedGridFilters = {};
    historyFilters = {};
    globalSavedSearchStr = '';

    // Reset tampilan Setup Data, History, Workspace, dan Hasil Saved
    const dbStatusEl = document.getElementById('dbStatus');
    if (dbStatusEl) dbStatusEl.textContent = 'Klik untuk Sync Sheets';
    const dbSmvStatusEl = document.getElementById('dbSmvStatus');
    if (dbSmvStatusEl) dbSmvStatusEl.textContent = 'Klik untuk Sync Sheets';
    const wipStatusEl = document.getElementById('wipStatus');
    if (wipStatusEl) wipStatusEl.textContent = 'Pilih / Drop File WIP (.xlsx / .csv)';
    const wipInput = document.getElementById('wipFile');
    if (wipInput) wipInput.value = '';
    const prefixInput = document.getElementById('paramWPAwal');
    if (prefixInput) prefixInput.value = '';
    const suffixInput = document.getElementById('paramWPAkhir');
    if (suffixInput) suffixInput.value = '';
    const savedSearchInput = document.getElementById('global-saved-search');
    if (savedSearchInput) savedSearchInput.value = '';
    ['dbProgressWrap', 'dbSmvProgressWrap'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });
    ['iconRefreshOS', 'iconRefreshSmvOS'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.remove('animate-spin');
    });

    buildFilterPanel();
    renderWorkspaceDOM();
    renderSavedTab();
    renderHistoryTab();
    updateUndoRedoUI();
    switchTab('tab-upload');

    Swal.fire({
        toast: true, position: 'top-end', icon: 'success',
        title: 'App Di-restart',
        text: 'Semua sync, upload WIP, dan Hasil Saved telah dihapus.',
        showConfirmButton: false, timer: 2800,
        customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl' }
    });
}
window.restartApp = restartApp;

function savePendingState() {
    if (processedResults.length === 0) return savePendingQueue;
    const wpPrefixVal = (document.getElementById('paramWPAwal')?.value || '').trim().toUpperCase();
    const wpSuffixVal = (document.getElementById('paramWPAkhir')?.value || '').trim().toUpperCase();
    const state = {
        timestamp: Date.now(),
        data: JSON.parse(JSON.stringify(processedResults)),
        locks: JSON.parse(JSON.stringify(categoryLocks)),
        wipFileName: currentWipFileName || '',
        wpPrefix: wpPrefixVal,
        wpSuffix: wpSuffixVal
    };
    renderSavedTab();
    savePendingQueue = savePendingQueue
        .then(() => idbPut(storePending, 'current_wip', state))
        .catch(err => console.warn('Auto-save IndexedDB gagal:', err));
    return savePendingQueue;
}

// =====================================================================
// UNDO / REDO LOGIC
// =====================================================================
function pushHistory() {
    if (historyIndex < historyStack.length - 1) {
        historyStack = historyStack.slice(0, historyIndex + 1);
    }
    historyStack.push({
        results: JSON.parse(JSON.stringify(processedResults)),
        locks: JSON.parse(JSON.stringify(categoryLocks))
    });
    if (historyStack.length > 50) historyStack.shift();
    else historyIndex++;
    updateUndoRedoUI();
}

function undoAction() {
    if (historyIndex > 0) {
        historyIndex--;
        processedResults = JSON.parse(JSON.stringify(historyStack[historyIndex].results));
        categoryLocks = JSON.parse(JSON.stringify(historyStack[historyIndex].locks));
        savePendingState(false);
        renderWorkspaceDOM();
        updateUndoRedoUI();
    }
}

function redoAction() {
    if (historyIndex < historyStack.length - 1) {
        historyIndex++;
        processedResults = JSON.parse(JSON.stringify(historyStack[historyIndex].results));
        categoryLocks = JSON.parse(JSON.stringify(historyStack[historyIndex].locks));
        savePendingState(false);
        renderWorkspaceDOM();
        updateUndoRedoUI();
    }
}

function updateUndoRedoUI() {
    const btnUndo = document.getElementById('btn-undo');
    const btnRedo = document.getElementById('btn-redo');
    if (btnUndo) {
        btnUndo.disabled = historyIndex <= 0;
        btnUndo.className = historyIndex <= 0
            ? 'text-slate-300 cursor-not-allowed p-1.5 rounded-lg bg-white/40'
            : 'text-slate-500 hover:text-primary-600 hover:bg-white p-1.5 rounded-lg transition-colors shadow-sm bg-white/60 cursor-pointer';
    }
    if (btnRedo) {
        btnRedo.disabled = historyIndex >= historyStack.length - 1;
        btnRedo.className = historyIndex >= historyStack.length - 1
            ? 'text-slate-300 cursor-not-allowed p-1.5 rounded-lg bg-white/40'
            : 'text-slate-500 hover:text-primary-600 hover:bg-white p-1.5 rounded-lg transition-colors shadow-sm bg-white/60 cursor-pointer';
    }
}

// =====================================================================
// SHORTCUT KEYS F1 / F2
// =====================================================================
document.addEventListener('keydown', function (e) {
    if (selectedRowId !== null) {
        if (e.key === 'F1') {
            e.preventDefault();
            assignTeamShortcut(selectedRowId, 'A');
        } else if (e.key === 'F2') {
            e.preventDefault();
            assignTeamShortcut(selectedRowId, 'B');
        }
    }
});

function selectRow(id) {
    if (selectedRowId === id) selectedRowId = null;
    else selectedRowId = id;
    renderWorkspaceDOM();
}

function assignTeamShortcut(rowId, shiftName) {
    const idx = processedResults.findIndex(r => r.id === rowId);
    if (idx > -1) {
        const r = processedResults[idx];
        if (r.OriginalShift === null) r.OriginalShift = shiftName;
        r.Shift = shiftName;
        r.MoveTimestamp = Date.now();
        pushHistory();
        savePendingState();
        renderWorkspaceDOM();
    }
}

// =====================================================================
// TEMA & TAMPILAN
// =====================================================================
function mixColors(r, g, b, factor, mixWithWhite) {
    let tr = mixWithWhite ? 255 : 0;
    let tg = mixWithWhite ? 255 : 0;
    let tb = mixWithWhite ? 255 : 0;
    return `#${Math.round(r + (tr - r) * factor).toString(16).padStart(2, '0')}${Math.round(g + (tg - g) * factor).toString(16).padStart(2, '0')}${Math.round(b + (tb - b) * factor).toString(16).padStart(2, '0')}`;
}

function setCustomTheme(hex) {
    const root = document.documentElement;
    root.removeAttribute('data-theme');
    let r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    root.style.setProperty('--color-primary-50', mixColors(r, g, b, 0.95, true));
    root.style.setProperty('--color-primary-100', mixColors(r, g, b, 0.9, true));
    root.style.setProperty('--color-primary-200', mixColors(r, g, b, 0.7, true));
    root.style.setProperty('--color-primary-300', mixColors(r, g, b, 0.5, true));
    root.style.setProperty('--color-primary-400', mixColors(r, g, b, 0.3, true));
    root.style.setProperty('--color-primary-500', hex);
    root.style.setProperty('--color-primary-600', mixColors(r, g, b, 0.15, false));
    root.style.setProperty('--color-primary-700', mixColors(r, g, b, 0.3, false));
    root.style.setProperty('--color-primary-800', mixColors(r, g, b, 0.5, false));
    root.style.setProperty('--color-primary-900', mixColors(r, g, b, 0.7, false));
    localStorage.setItem('app-theme', 'custom');
    localStorage.setItem('app-theme-color', hex);
}

function setTheme(theme) {
    const root = document.documentElement;
    root.setAttribute('data-theme', theme);
    [50, 100, 200, 300, 400, 500, 600, 700, 800, 900].forEach(w => root.style.removeProperty(`--color-primary-${w}`));
    localStorage.setItem('app-theme', theme);
}

function applyRandomRefreshTheme() {
    const lastIdx = parseInt(localStorage.getItem('app-last-theme-idx') || '-1', 10);
    let nextIdx = Math.floor(Math.random() * AUTO_THEME_PALETTE.length);
    if (AUTO_THEME_PALETTE.length > 1 && nextIdx === lastIdx) {
        nextIdx = (nextIdx + 1 + Math.floor(Math.random() * (AUTO_THEME_PALETTE.length - 1))) % AUTO_THEME_PALETTE.length;
    }
    localStorage.setItem('app-last-theme-idx', String(nextIdx));
    const chosenHex = AUTO_THEME_PALETTE[nextIdx];
    setCustomTheme(chosenHex);
    const picker = document.getElementById('customColorPicker');
    if (picker) picker.value = chosenHex;
}

function switchTab(tabId) {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.remove('active', 'bg-white', 'text-primary-600', 'shadow', 'border', 'border-white');
        btn.classList.add('text-slate-500', 'hover:text-primary-600');
    });
    document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
    document.getElementById(tabId).classList.remove('hidden');
    const btn = document.getElementById(`btn-${tabId}`);
    btn.classList.remove('text-slate-500', 'hover:text-primary-600');
    btn.classList.add('active', 'bg-white', 'text-primary-600', 'shadow', 'border', 'border-white');
    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function showMsg(title, text, icon) {
    Swal.fire({
        title, text, icon,
        confirmButtonColor: 'var(--color-primary-500)',
        customClass: { popup: 'rounded-3xl border border-white' }
    });
}

function applyNumericFilter(val, filterStr) {
    const num = parseFloat(val) || 0;
    const s = filterStr.trim();
    if (s.startsWith('>=')) return num >= parseFloat(s.slice(2));
    if (s.startsWith('<=')) return num <= parseFloat(s.slice(2));
    if (s.startsWith('>')) return num > parseFloat(s.slice(1));
    if (s.startsWith('<')) return num < parseFloat(s.slice(1));
    if (s.startsWith('=')) return num === parseFloat(s.slice(1));
    return String(num).includes(s);
}

function findKey(obj, possibleKeys) {
    const keys = Object.keys(obj);
    for (let pk of possibleKeys) {
        let found = keys.find(k => k.trim().toLowerCase() === pk.trim().toLowerCase());
        if (found) return found;
    }
    return null;
}

function readFileAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = e => resolve(new Uint8Array(e.target.result));
        reader.onerror = reject;
        reader.readAsArrayBuffer(file);
    });
}

function parseExcelDate(val) {
    if (!val) return 0;
    if (typeof val === 'number') return Math.round((val - 25569) * 86400 * 1000);
    if (typeof val === 'string') {
        let parsed = new Date(val).getTime();
        if (!isNaN(parsed)) return parsed;
        let parts = val.split(/[-/]/);
        if (parts.length === 3) return new Date(`${parts[2]}-${parts[1]}-${parts[0]}`).getTime();
    }
    return 0;
}

function parseNumberSafe(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    if (val === null || val === undefined) return 0;
    const cleaned = String(val).trim().replace(/,/g, '');
    if (cleaned === '' || cleaned === '-') return 0;
    const n = parseFloat(cleaned);
    return Number.isNaN(n) ? 0 : n;
}

const parseExcelToJSON = (workbook) => {
    let allData = [];
    if (!workbook || !Array.isArray(workbook.SheetNames)) return allData;

    const headerAliases = ['ASSY', 'PART NUMBER', 'PART NO', 'MATERIAL'];

    workbook.SheetNames.forEach(sheetName => {
        if (sheetName.trim().toLowerCase() === 'blank') return;
        const worksheet = workbook.Sheets[sheetName];
        if (!worksheet) return;

        // Gunakan blankrows: true + defval: '' agar indeks baris 100% akurat (tidak geser karena baris kosong)
        const rawData = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', blankrows: true });
        if (!Array.isArray(rawData) || rawData.length === 0) return;

        let headerRowIdx = -1;
        for (let i = 0; i < Math.min(50, rawData.length); i++) {
            const row = rawData[i];
            if (
                Array.isArray(row) &&
                row.some(c => typeof c === 'string' && headerAliases.includes(c.trim().toUpperCase()))
            ) {
                headerRowIdx = i;
                break;
            }
        }

        if (headerRowIdx === -1) {
            // Fallback: ambil baris pertama yang punya isi sebagai header
            headerRowIdx = rawData.findIndex(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
            if (headerRowIdx === -1) return;
        }

        const headerRow = rawData[headerRowIdx];
        const headers = headerRow.map((h, idx) => {
            const name = String(h ?? '').trim();
            return name || `__EMPTY_${idx}`;
        });

        for (let r = headerRowIdx + 1; r < rawData.length; r++) {
            const row = rawData[r];
            if (!Array.isArray(row)) continue;

            let hasContent = false;
            const obj = {};
            for (let c = 0; c < headers.length; c++) {
                const val = row[c];
                if (val !== undefined && val !== null && String(val).trim() !== '') {
                    hasContent = true;
                    obj[headers[c]] = typeof val === 'string' ? val.trim() : val;
                }
            }
            if (hasContent) {
                allData.push(obj);
            }
        }
    });
    return allData;
};

async function ensureXlsxLibraryLoaded() {
    if (typeof XLSX !== 'undefined') return;
    await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
        script.onload = () => (typeof XLSX !== 'undefined' ? resolve() : reject(new Error('Library SheetJS gagal dimuat.')));
        script.onerror = () => reject(new Error('Tidak dapat memuat library pembaca Excel (SheetJS). Periksa koneksi internet.'));
        document.head.appendChild(script);
    });
}

async function parseWipFileSmart(file) {
    await ensureXlsxLibraryLoaded();
    const bytes = await readFileAsArrayBuffer(file);
    if (!bytes || bytes.length === 0) {
        throw new Error('File kosong (0 byte).');
    }

    const fileName = (file.name || '').toLowerCase();
    const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b; // .xlsx / .xlsm / .xlsb
    const isOle = bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0; // .xls binary

    let workbook;

    if (isZip || isOle) {
        workbook = XLSX.read(bytes, { type: 'array' });
    } else {
        // Tangani CSV, TSV, atau file .xls hasil ekspor HTML table dari sistem ERP
        let text = new TextDecoder('utf-8').decode(bytes);
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // Hapus UTF-8 BOM
        const trimmedStart = text.trimStart().slice(0, 300).toLowerCase();

        if (trimmedStart.startsWith('<html') || trimmedStart.startsWith('<!doctype') || trimmedStart.includes('<table')) {
            const parser = new DOMParser();
            const doc = parser.parseFromString(text, 'text/html');
            const table = doc.querySelector('table');
            if (table) {
                workbook = XLSX.utils.table_to_book(table, { raw: false });
            } else {
                workbook = XLSX.read(text, { type: 'string' });
            }
        } else if (fileName.endsWith('.csv') || fileName.endsWith('.tsv') || text.includes(',') || text.includes(';') || text.includes('\t')) {
            // Deteksi pemisah titik koma (;) khas Excel regional Indonesia
            const sampleLines = text.split(/\r?\n/).slice(0, 15).join('\n');
            const semiCount = (sampleLines.match(/;/g) || []).length;
            const commaCount = (sampleLines.match(/,/g) || []).length;
            const fsOpt = semiCount > commaCount ? ';' : undefined;
            workbook = XLSX.read(text, { type: 'string', ...(fsOpt ? { FS: fsOpt } : {}) });
        } else {
            workbook = XLSX.read(bytes, { type: 'array' });
        }
    }

    const parsedRows = parseExcelToJSON(workbook);
    return parsedRows;
}

// =====================================================================
// GOOGLE SHEETS SYNC (LANGSUNG BROWSER -> GOOGLE SHEETS + PROGRESS NYATA)
// =====================================================================
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString('id-ID')} KB`;
}

function filterValidControlOsRows(rows) {
    return rows.filter(row => {
        if (!row || typeof row !== 'object') return false;
        const kAssy = findKey(row, ['assy', 'part number', 'part no', 'material']);
        if (!kAssy) return false;
        const val = String(row[kAssy] ?? '').trim();
        return val !== '' && val !== '-';
    });
}

function resolveDirectGoogleSheetTarget(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    const sheetMatch = trimmed.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (sheetMatch && sheetMatch[1]) {
        return {
            type: 'xlsx',
            url: `https://docs.google.com/spreadsheets/d/${sheetMatch[1]}/export?format=xlsx`
        };
    }
    return {
        type: 'json',
        url: trimmed
    };
}

/**
 * Mengunduh ArrayBuffer via XMLHttpRequest dengan progress byte nyata
 * dan hard timeout ganda (xhr.timeout + JS setTimeout) agar tidak pernah hang.
 */
function xhrDownloadArrayBuffer(url, { timeoutMs = 35000, withCredentials = false, onProgress = null, abortSignal = null } = {}) {
    return new Promise((resolve, reject) => {
        if (abortSignal && abortSignal.aborted) {
            const abortErr = new Error('Dibatalkan.');
            abortErr.name = 'ManualCancelError';
            return reject(abortErr);
        }

        const xhr = new XMLHttpRequest();
        let settled = false;

        const cleanup = () => {
            clearTimeout(hardTimer);
            if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort);
        };

        const finishResolve = (val) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
        };

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            try { xhr.abort(); } catch (_) {}
            reject(err);
        };

        const onExternalAbort = () => {
            const abortErr = new Error('Dibatalkan.');
            abortErr.name = 'ManualCancelError';
            finishReject(abortErr);
        };

        if (abortSignal) {
            abortSignal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const hardTimer = setTimeout(() => {
            finishReject(new Error(`Koneksi timeout setelah ${Math.round(timeoutMs / 1000)} detik.`));
        }, timeoutMs + 1500);

        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        xhr.withCredentials = withCredentials;
        xhr.timeout = timeoutMs;

        xhr.onprogress = (evt) => {
            if (typeof onProgress === 'function') {
                onProgress(evt.loaded || 0, evt.lengthComputable ? evt.total : 0);
            }
        };

        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                const buf = xhr.response instanceof ArrayBuffer ? new Uint8Array(xhr.response) : new Uint8Array(0);
                const contentType = (xhr.getResponseHeader('Content-Type') || '').toLowerCase();
                finishResolve({ bytes: buf, contentType, status: xhr.status });
            } else {
                finishReject(new Error(`Server mengembalikan status HTTP ${xhr.status}.`));
            }
        };

        xhr.onerror = () => {
            finishReject(new Error('Gagal terhubung ke server (Network/CORS error).'));
        };

        xhr.ontimeout = () => {
            finishReject(new Error(`Waktu tunggu habis (${Math.round(timeoutMs / 1000)} detik).`));
        };

        xhr.onabort = () => {
            if (abortSignal && abortSignal.aborted) {
                const abortErr = new Error('Dibatalkan.');
                abortErr.name = 'ManualCancelError';
                finishReject(abortErr);
            } else {
                finishReject(new Error('Koneksi dibatalkan.'));
            }
        };

        try {
            xhr.send();
        } catch (sendErr) {
            finishReject(sendErr);
        }
    });
}

async function parseWorkbookAsyncWithProgress(workbook, onSheetProgress) {
    let allData = [];
    if (!workbook || !Array.isArray(workbook.SheetNames)) return allData;

    const headerAliases = ['ASSY', 'PART NUMBER', 'PART NO', 'MATERIAL'];
    const activeSheets = workbook.SheetNames.filter(n => n.trim().toLowerCase() !== 'blank');

    for (let sIdx = 0; sIdx < activeSheets.length; sIdx++) {
        const sheetName = activeSheets[sIdx];
        if (typeof onSheetProgress === 'function') {
            onSheetProgress(sIdx + 1, activeSheets.length, sheetName);
        }

        const worksheet = workbook.Sheets[sheetName];
        if (worksheet) {
            const rawData = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', blankrows: true });
            if (Array.isArray(rawData) && rawData.length > 0) {
                let headerRowIdx = -1;
                for (let i = 0; i < Math.min(50, rawData.length); i++) {
                    const row = rawData[i];
                    if (
                        Array.isArray(row) &&
                        row.some(c => typeof c === 'string' && headerAliases.includes(c.trim().toUpperCase()))
                    ) {
                        headerRowIdx = i;
                        break;
                    }
                }
                if (headerRowIdx === -1) {
                    headerRowIdx = rawData.findIndex(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
                }
                if (headerRowIdx !== -1) {
                    const headerRow = rawData[headerRowIdx];
                    const headers = headerRow.map((h, idx) => {
                        const name = String(h ?? '').trim();
                        return name || `__EMPTY_${idx}`;
                    });
                    for (let r = headerRowIdx + 1; r < rawData.length; r++) {
                        const row = rawData[r];
                        if (!Array.isArray(row)) continue;
                        let hasContent = false;
                        const obj = {};
                        for (let c = 0; c < headers.length; c++) {
                            const val = row[c];
                            if (val !== undefined && val !== null && String(val).trim() !== '') {
                                hasContent = true;
                                obj[headers[c]] = typeof val === 'string' ? val.trim() : val;
                            }
                        }
                        if (hasContent) allData.push(obj);
                    }
                }
            }
        }

        // Yield ke browser tiap 3 sheet agar progress bar terus bergerak mulus
        if (sIdx % 3 === 2) {
            await new Promise(r => setTimeout(r, 0));
        }
    }
    return allData;
}

async function fetchSheetDataWithActualProgress({ syncKey, remoteUrl, uiIds, onSaveStart, abortSignal }) {
    const wrap = document.getElementById(uiIds.wrap);
    const bar = document.getElementById(uiIds.bar);
    const pctEl = document.getElementById(uiIds.percent);
    const lblEl = document.getElementById(uiIds.label);
    const elapsedEl = document.getElementById(uiIds.elapsed);
    const etaEl = document.getElementById(uiIds.eta);

    if (hideProgressTimers[syncKey]) {
        clearTimeout(hideProgressTimers[syncKey]);
        hideProgressTimers[syncKey] = null;
    }
    if (bar) bar.style.width = '0%';
    if (wrap) wrap.classList.remove('hidden');

    const startTime = performance.now();
    let currentPct = 0;

    const updateElapsedOnly = () => {
        const elapsedSec = (performance.now() - startTime) / 1000;
        if (elapsedEl) elapsedEl.textContent = `Berjalan: ${elapsedSec.toFixed(1)} dtk`;
    };

    const setProgress = (pct, label, detailText) => {
        const clamped = Math.min(100, Math.max(currentPct, pct));
        currentPct = clamped;
        const elapsedSec = (performance.now() - startTime) / 1000;
        if (bar) bar.style.width = `${clamped.toFixed(1)}%`;
        if (pctEl) pctEl.textContent = `${Math.round(clamped)}%`;
        if (label && lblEl) lblEl.textContent = label;
        if (elapsedEl) elapsedEl.textContent = `Berjalan: ${elapsedSec.toFixed(1)} dtk`;
        if (detailText !== undefined && etaEl) etaEl.textContent = detailText;
    };

    const elapsedTimer = setInterval(updateElapsedOnly, 150);

    try {
        const target = resolveDirectGoogleSheetTarget(remoteUrl);
        setProgress(5, 'Menghubungi Google Sheets...', 'Koneksi langsung');

        let downloaded = null;
        let usedProxyFallback = false;

        // 1. JALUR UTAMA: Langsung Browser -> Google Sheets (Bebas proxy, bebas cookie, super cepat)
        try {
            downloaded = await xhrDownloadArrayBuffer(target.url, {
                timeoutMs: 35000,
                withCredentials: false,
                abortSignal,
                onProgress: (loaded, total) => {
                    if (total > 0) {
                        const ratio = Math.min(1, loaded / total);
                        const pct = 10 + ratio * 52;
                        setProgress(
                            pct,
                            `Mengunduh ${formatBytes(loaded)} / ${formatBytes(total)}`,
                            `${Math.round(ratio * 100)}% terunduh`
                        );
                    } else if (loaded > 0) {
                        const approx = Math.min(60, 10 + Math.log10(1 + loaded / 35000) * 32);
                        setProgress(approx, `Mengunduh ${formatBytes(loaded)}...`, 'Dari Google Sheets');
                    }
                }
            });
        } catch (directErr) {
            if (directErr && directErr.name === 'ManualCancelError') throw directErr;
            console.warn(`Direct Google Sheets sync gagal (${syncKey}), mencoba fallback server:`, directErr);
            usedProxyFallback = true;
        }

        // 2. JALUR CADANGAN: Proxy server lokal (hanya jika koneksi langsung diblokir jaringan/CORS)
        if (usedProxyFallback) {
            setProgress(12, 'Mencoba jalur cadangan server...', 'Fallback proxy');
            const proxyUrl = `${SYNC_PROXY_ENDPOINT}?url=${encodeURIComponent(remoteUrl)}`;
            downloaded = await xhrDownloadArrayBuffer(proxyUrl, {
                timeoutMs: 25000,
                withCredentials: true,
                abortSignal,
                onProgress: (loaded, total) => {
                    if (total > 0) {
                        const ratio = Math.min(1, loaded / total);
                        setProgress(15 + ratio * 47, `Mengunduh ${formatBytes(loaded)} / ${formatBytes(total)}`, 'Via server');
                    } else if (loaded > 0) {
                        const approx = Math.min(60, 15 + Math.log10(1 + loaded / 35000) * 30);
                        setProgress(approx, `Mengunduh ${formatBytes(loaded)}...`, 'Via server');
                    }
                }
            });
        }

        if (!downloaded || !downloaded.bytes || downloaded.bytes.length === 0) {
            throw new Error('Data dari Google Sheets kosong.');
        }

        const bytes = downloaded.bytes;
        const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
        let data = [];

        if (isZip) {
            setProgress(64, `Membuka workbook (${formatBytes(bytes.length)})...`, 'Memproses Excel');
            await ensureXlsxLibraryLoaded();
            await new Promise(r => setTimeout(r, 30));

            const workbook = XLSX.read(bytes, { type: 'array' });
            const rawRows = await parseWorkbookAsyncWithProgress(workbook, (idx, total, sheetName) => {
                const pct = 68 + (idx / Math.max(1, total)) * 27;
                setProgress(pct, `Membaca sheet ${idx}/${total} (${sheetName})`, `Sheet ${idx} dari ${total}`);
            });
            data = filterValidControlOsRows(rawRows);
        } else {
            setProgress(70, 'Memproses respon JSON...', 'Membaca data');
            const text = new TextDecoder('utf-8').decode(bytes).trim();
            if (text.startsWith('<!DOCTYPE') || text.startsWith('<html') || text.startsWith('<HTML')) {
                throw new Error('Google Sheets mengembalikan halaman login/HTML. Pastikan izin berbagi diset ke "Siapa saja yang memiliki link (Viewer)".');
            }
            const parsedJson = JSON.parse(text);
            if (!Array.isArray(parsedJson)) {
                throw new Error('Format data dari Google Sheets tidak sesuai.');
            }
            data = filterValidControlOsRows(parsedJson);
        }

        // Simpan ke IndexedDB
        setProgress(97, `Menyimpan ${data.length.toLocaleString('id-ID')} baris...`, 'Menyimpan lokal...');
        if (typeof onSaveStart === 'function') {
            await onSaveStart(data);
        }

        // Selesai 100%
        clearInterval(elapsedTimer);
        const totalActualSec = (performance.now() - startTime) / 1000;
        setProgress(100, `Selesai! (${data.length.toLocaleString('id-ID')} baris)`, `Total: ${totalActualSec.toFixed(1)} dtk`);

        hideProgressTimers[syncKey] = setTimeout(() => {
            if (wrap) wrap.classList.add('hidden');
            if (bar) bar.style.width = '0%';
            hideProgressTimers[syncKey] = null;
        }, 1800);

        return { data, totalActualSec };
    } catch (err) {
        clearInterval(elapsedTimer);
        if (!err || err.name !== 'ManualCancelError') {
            if (wrap) wrap.classList.add('hidden');
            if (bar) bar.style.width = '0%';
        }
        throw err;
    }
}

async function fetchControlOS(forceRemote = true, opts = {}) {
    const silentToast = Boolean(opts && opts.silentToast);

    if (syncInProgress.REG) {
        if (forceRemote && syncMode.REG === 'auto' && syncAbort.REG) {
            syncAbort.REG.abort();
            await new Promise(r => setTimeout(r, 40));
        } else if (!silentToast) {
            Swal.fire({
                toast: true, position: 'top-end', icon: 'info',
                title: 'Sync OS REG/SMC sedang berjalan...',
                showConfirmButton: false, timer: 1800,
                customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl' }
            });
            return;
        } else {
            return;
        }
    }

    const btnIcon = document.getElementById('iconRefreshOS');
    const statusText = document.getElementById('dbStatus');

    if (!WEB_APP_URL_REG || WEB_APP_URL_REG.includes('AKfycbz_URL_REG_ANDA')) {
        if (silentToast) return;
        const { value: url } = await Swal.fire({
            title: 'URL Google Sheets Control OS (REG/SMC)',
            input: 'url',
            inputLabel: 'Masukkan URL Google Sheets Anda (atau edit di config.js)',
            inputPlaceholder: 'https://docs.google.com/spreadsheets/d/.../edit',
            showCancelButton: true
        });
        if (url) { WEB_APP_URL_REG = url.trim(); }
        else { return; }
    }

    const abortController = new AbortController();
    syncInProgress.REG = true;
    syncMode.REG = silentToast ? 'auto' : 'manual';
    syncAbort.REG = abortController;

    if (btnIcon) btnIcon.classList.add('animate-spin');
    if (statusText) statusText.textContent = 'Sedang Sync ke Sheets...';

    try {
        const { data, totalActualSec } = await fetchSheetDataWithActualProgress({
            syncKey: 'REG',
            remoteUrl: WEB_APP_URL_REG,
            abortSignal: abortController.signal,
            uiIds: {
                wrap: 'dbProgressWrap',
                bar: 'dbProgressBar',
                percent: 'dbProgressPercent',
                label: 'dbProgressLabel',
                elapsed: 'dbProgressElapsed',
                eta: 'dbProgressEta'
            },
            onSaveStart: async (parsed) => {
                dbDataRaw = parsed;
                localStorage.removeItem('app-manual-reset');
                await idbPut(storeOS, 'master_os', dbDataRaw);
            }
        });

        if (statusText) {
            statusText.innerHTML = `<span class="text-emerald-600 font-black flex items-center gap-1 justify-center"><i data-lucide="check-circle" class="w-3 h-3"></i> ${data.length.toLocaleString('id-ID')} record</span>`;
        }
        renderHistoryTab();

        if (!silentToast) {
            Swal.fire({
                toast: true, position: 'top-end', icon: 'success',
                title: `Sync Selesai (${totalActualSec.toFixed(1)} dtk)`,
                text: `${data.length.toLocaleString('id-ID')} data Control OS REG/SMC tersinkron.`,
                showConfirmButton: false, timer: 3000,
                customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl' }
            });
        }
    } catch (err) {
        if (err && err.name === 'ManualCancelError') return;
        console.error('Sync REG error:', err);
        if (statusText) {
            statusText.innerHTML = `<span class="text-rose-500 font-bold">Gagal Sync (Klik ulang)</span>`;
        }
        if (!silentToast) {
            showMsg('Gagal Menarik Data REG/SMC', err.message || 'Pastikan koneksi internet aktif dan link Google Sheets dibagikan publik.', 'error');
        }
    } finally {
        if (syncAbort.REG === abortController) {
            syncInProgress.REG = false;
            syncMode.REG = null;
            syncAbort.REG = null;
            if (btnIcon) btnIcon.classList.remove('animate-spin');
        }
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }
}

async function fetchSmvControlOS(forceRemote = true, opts = {}) {
    const silentToast = Boolean(opts && opts.silentToast);

    if (syncInProgress.SMV) {
        if (forceRemote && syncMode.SMV === 'auto' && syncAbort.SMV) {
            syncAbort.SMV.abort();
            await new Promise(r => setTimeout(r, 40));
        } else if (!silentToast) {
            Swal.fire({
                toast: true, position: 'top-end', icon: 'info',
                title: 'Sync OS SMV sedang berjalan...',
                showConfirmButton: false, timer: 1800,
                customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl' }
            });
            return;
        } else {
            return;
        }
    }

    const btnIcon = document.getElementById('iconRefreshSmvOS');
    const statusText = document.getElementById('dbSmvStatus');

    if (!WEB_APP_URL_SMV || WEB_APP_URL_SMV.includes('AKfycbz_URL_SMV_ANDA')) {
        if (silentToast) return;
        const { value: url } = await Swal.fire({
            title: 'URL Google Sheets Control OS (SMV)',
            input: 'url',
            inputLabel: 'Masukkan URL Google Sheets SMV Anda (atau edit di config.js)',
            inputPlaceholder: 'https://docs.google.com/spreadsheets/d/.../edit',
            showCancelButton: true
        });
        if (url) { WEB_APP_URL_SMV = url.trim(); }
        else { return; }
    }

    const abortController = new AbortController();
    syncInProgress.SMV = true;
    syncMode.SMV = silentToast ? 'auto' : 'manual';
    syncAbort.SMV = abortController;

    if (btnIcon) btnIcon.classList.add('animate-spin');
    if (statusText) statusText.textContent = 'Sedang Sync ke Sheets SMV...';

    try {
        const { data, totalActualSec } = await fetchSheetDataWithActualProgress({
            syncKey: 'SMV',
            remoteUrl: WEB_APP_URL_SMV,
            abortSignal: abortController.signal,
            uiIds: {
                wrap: 'dbSmvProgressWrap',
                bar: 'dbSmvProgressBar',
                percent: 'dbSmvProgressPercent',
                label: 'dbSmvProgressLabel',
                elapsed: 'dbSmvProgressElapsed',
                eta: 'dbSmvProgressEta'
            },
            onSaveStart: async (parsed) => {
                dbSmvDataRaw = parsed;
                localStorage.removeItem('app-manual-reset');
                await idbPut(storeOS_SMV, 'master_os_smv', dbSmvDataRaw);
            }
        });

        if (statusText) {
            statusText.innerHTML = `<span class="text-purple-600 font-black flex items-center gap-1 justify-center"><i data-lucide="check-circle" class="w-3 h-3"></i> ${data.length.toLocaleString('id-ID')} record</span>`;
        }
        renderHistoryTab();

        if (!silentToast) {
            Swal.fire({
                toast: true, position: 'top-end', icon: 'success',
                title: `Sync SMV Selesai (${totalActualSec.toFixed(1)} dtk)`,
                text: `${data.length.toLocaleString('id-ID')} data Control OS SMV tersinkron.`,
                showConfirmButton: false, timer: 3000,
                customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl' }
            });
        }
    } catch (err) {
        if (err && err.name === 'ManualCancelError') return;
        console.error('Sync SMV error:', err);
        if (statusText) {
            statusText.innerHTML = `<span class="text-rose-500 font-bold">Gagal Sync (Klik ulang)</span>`;
        }
        if (!silentToast) {
            showMsg('Gagal Menarik Data SMV', err.message || 'Pastikan koneksi internet aktif dan link Google Sheets SMV dibagikan publik.', 'error');
        }
    } finally {
        if (syncAbort.SMV === abortController) {
            syncInProgress.SMV = false;
            syncMode.SMV = null;
            syncAbort.SMV = null;
            if (btnIcon) btnIcon.classList.remove('animate-spin');
        }
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }
}

window.fetchControlOS = fetchControlOS;
window.fetchSmvControlOS = fetchSmvControlOS;

// =====================================================================
// INISIALISASI HALAMAN, WIP UPLOAD, ENTER SHORTCUT & PARSER
// =====================================================================
document.addEventListener('DOMContentLoaded', async () => {
    // Ganti warna tema secara otomatis setiap kali halaman di-refresh
    applyRandomRefreshTheme();
    initMainPoolResizer();
    if (typeof lucide !== 'undefined') lucide.createIcons();

    // Navigasi Enter: Prefix -> Suffix -> Jalankan Parser
    const prefixInput = document.getElementById('paramWPAwal');
    const suffixInput = document.getElementById('paramWPAkhir');
    const procBtn = document.getElementById('processBtn');

    if (prefixInput && suffixInput) {
        prefixInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                suffixInput.focus();
                suffixInput.select();
            }
        });
    }

    if (suffixInput && procBtn) {
        suffixInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                procBtn.click();
            }
        });
    }

    // =====================================================================
    // DAFTARKAN EVENT SYNC OS, UPLOAD WIP & PARSER SEGERA (SEBELUM AWAIT)
    // =====================================================================
    const cardSyncReg = document.getElementById('cardSyncReg');
    const cardSyncSmv = document.getElementById('cardSyncSmv');

    if (cardSyncReg) {
        cardSyncReg.addEventListener('click', (e) => {
            e.preventDefault();
            void fetchControlOS(true);
        });
        cardSyncReg.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void fetchControlOS(true);
            }
        });
    }

    if (cardSyncSmv) {
        cardSyncSmv.addEventListener('click', (e) => {
            e.preventDefault();
            void fetchSmvControlOS(true);
        });
        cardSyncSmv.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void fetchSmvControlOS(true);
            }
        });
    }

    const wipInput = document.getElementById('wipFile');
    const wipDropZone = document.getElementById('wipDropZone');

    const handleWipFileUpload = async (file) => {
        if (!file) return;
        const wipStatusEl = document.getElementById('wipStatus');
        if (wipStatusEl) {
            wipStatusEl.textContent = `Membaca ${file.name}...`;
        }

        Swal.fire({
            title: 'Membaca File WIP...',
            text: file.name,
            allowOutsideClick: false,
            didOpen: () => { Swal.showLoading(); }
        });

        // Beri jeda 30ms agar animasi loading tampil sebelum parsing SheetJS
        await new Promise(r => setTimeout(r, 30));

        try {
            const rows = await parseWipFileSmart(file);
            if (!rows || rows.length === 0) {
                throw new Error('Tidak ditemukan baris data di dalam file WIP. Pastikan file berisi kolom ASSY / PP / WP.');
            }
            wipDataRaw = rows;
            currentWipFileName = file.name || '';
            const validAssyCount = filterValidControlOsRows(rows).length;
            const displayCount = validAssyCount > 0 ? validAssyCount : rows.length;

            if (wipStatusEl) {
                wipStatusEl.innerHTML = `<span class="text-emerald-600 font-black flex items-center gap-1 justify-center"><i data-lucide="check-circle" class="w-3 h-3 inline"></i> ${displayCount.toLocaleString('id-ID')} baris siap</span>`;
            }
            Swal.close();
            Swal.fire({
                toast: true, position: 'top-end', icon: 'success',
                title: 'File WIP Berhasil Dimuat',
                text: `${displayCount.toLocaleString('id-ID')} baris dari ${file.name}`,
                showConfirmButton: false, timer: 2500,
                customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl' }
            });
        } catch (err) {
            console.error('Upload WIP error:', err);
            Swal.close();
            if (wipStatusEl) {
                wipStatusEl.innerHTML = `<span class="text-rose-500 font-bold">Gagal baca file (Klik ulang)</span>`;
            }
            showMsg('Gagal Memproses File WIP', err && err.message ? err.message : 'Pastikan format file Excel (.xlsx/.xls) atau CSV sesuai.', 'error');
        } finally {
            // Reset input agar memilih file yang sama lagi tetap memicu event change
            if (wipInput) wipInput.value = '';
            if (typeof lucide !== 'undefined') lucide.createIcons();
        }
    };

    if (wipInput) {
        wipInput.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) void handleWipFileUpload(file);
        });
    }

    if (wipDropZone) {
        ['dragenter', 'dragover'].forEach(evtName => {
            wipDropZone.addEventListener(evtName, (e) => {
                e.preventDefault();
                e.stopPropagation();
                wipDropZone.classList.add('border-emerald-400', 'bg-emerald-50/70');
            });
        });
        ['dragleave', 'drop'].forEach(evtName => {
            wipDropZone.addEventListener(evtName, (e) => {
                e.preventDefault();
                e.stopPropagation();
                wipDropZone.classList.remove('border-emerald-400', 'bg-emerald-50/70');
            });
        });
        wipDropZone.addEventListener('drop', (e) => {
            const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (file) void handleWipFileUpload(file);
        });
    }

    // Eksekusi Parser (hanya mereset cache pekerjaan saat user memulai pekerjaan baru dengan WIP baru)
    const executeParserJob = () => {
        const wpPrefix = (document.getElementById('paramWPAwal')?.value || '').trim().toUpperCase();
        const wpSuffix = (document.getElementById('paramWPAkhir')?.value || '').trim().toUpperCase();

        Swal.fire({
            title: 'Mengeksekusi Parser...', didOpen: () => {
                Swal.showLoading();
                setTimeout(() => {
                    const nextResults = [];
                    let rowId = 0;

                    wipDataRaw.forEach(row => {
                        const kAssy = findKey(row, ['assy', 'part number', 'part no', 'material']);
                        if (!kAssy || !row[kAssy]) return;
                        const kPp = findKey(row, ['pp', 'p/p']);
                        let ppVal = kPp ? row[kPp] : '';
                        const ppClean = String(ppVal ?? '').trim().replace(/,/g, '');
                        if (ppClean === '' || ppClean === '-' || isNaN(parseFloat(ppClean))) return;
                        const kWp = findKey(row, ['wp', 'work place', 'work center']);
                        let wpStr = kWp ? String(row[kWp] || '').trim().toUpperCase() : '';

                        if (wpStr.includes('P') || wpStr.includes('C')) return;
                        if (wpPrefix !== '' && !wpStr.startsWith(wpPrefix)) return;
                        if (wpSuffix !== '' && !wpStr.endsWith(wpSuffix)) return;

                        const kNo = findKey(row, ['no', 'nomor']);
                        const kPeriode = findKey(row, ['periode', 'period']);
                        const kCust = findKey(row, ['customer', 'cust']);
                        const kCct = findKey(row, ['cct', 'circuit', 'cct qty', 'qty_cct']);
                        let kQtyCct = findKey(row, ['qty cct', 'qty_cct', 'total cct']);
                        let kPpCct = findKey(row, ['pp cct', 'pp_cct']);
                        let kQty = findKey(row, ['qty', 'quantity', 'jumlah']);
                        const kH = findKey(row, ['h']);
                        const kA = findKey(row, ['a']);
                        const kVcp = findKey(row, ['vcp']);
                        const kAfterVcp = findKey(row, ['after vcp', 'after_vcp']);
                        const kRfg = findKey(row, ['rfg']);
                        const kTotal = findKey(row, ['total']);
                        const kCnd = findKey(row, ['cnd']);
                        const kJenisMaterial = findKey(row, ['jenis material', 'jenis_material']);

                        const assyValue = String(row[kAssy]).trim().toUpperCase();
                        const qtyVal = kQty ? parseNumberSafe(row[kQty]) : 0;
                        const ppNum = parseFloat(ppClean) || qtyVal;
                        const cctSatuan = kCct ? parseNumberSafe(row[kCct]) : 0;
                        const cctTot = (kQtyCct ? parseNumberSafe(row[kQtyCct]) : 0) || (qtyVal * cctSatuan);
                        const ppCctTot = kPpCct ? (parseNumberSafe(row[kPpCct]) || (ppNum * cctSatuan)) : (ppNum * cctSatuan);

                        nextResults.push({
                            id: rowId++,
                            'NO': kNo && row[kNo] !== undefined ? row[kNo] : (rowId),
                            'Customer': kCust ? String(row[kCust] || '') : '',
                            'Assy': assyValue,
                            'CCT': cctSatuan,
                            'Periode': kPeriode && row[kPeriode] !== undefined ? row[kPeriode] : '202612',
                            'WP': wpStr,
                            'Qty': qtyVal,
                            'PP': ppNum,
                            'H': kH && row[kH] !== undefined ? row[kH] : '-',
                            'A': kA && row[kA] !== undefined ? row[kA] : '-',
                            'VCP': kVcp && row[kVcp] !== undefined ? row[kVcp] : '-',
                            'AFTER VCP': kAfterVcp && row[kAfterVcp] !== undefined ? row[kAfterVcp] : '-',
                            'RFG': kRfg && row[kRfg] !== undefined ? row[kRfg] : '-',
                            'TOTAL': kTotal && row[kTotal] !== undefined ? (parseNumberSafe(row[kTotal]) || qtyVal) : qtyVal,
                            'CND': kCnd && row[kCnd] !== undefined ? row[kCnd] : 1,
                            'Qty CCT': cctTot,
                            'PP CCT': ppCctTot,
                            'JENIS MATERIAL': kJenisMaterial && row[kJenisMaterial] !== undefined ? row[kJenisMaterial] : '-',
                            'Shift': null, 'OriginalShift': null, 'MoveTimestamp': 0,
                            'Remarks': '', 'UserLocked': false, 'ManualCategory': null
                        });
                    });

                    if (nextResults.length === 0) {
                        return showMsg('Kosong', 'Tidak ada data lolos filter parameter WIP.', 'info');
                    }

                    processedResults = nextResults;
                    categoryLocks = {};
                    selectedRowId = null;
                    currentWorkspaceFilter = 'ALL';
                    gridFilters = {};
                    savedGridFilters = {};

                    processedResults.forEach(r => r.Category = getAICategory(r));
                    historyStack = []; historyIndex = -1; pushHistory();
                    savePendingState();
                    buildFilterPanel(); renderWorkspaceDOM(); renderSavedTab();
                    Swal.close(); switchTab('tab-workspace');
                }, 100);
            }
        });
    };

    if (procBtn) {
        procBtn.addEventListener('click', async function () {
            if (dbDataRaw.length === 0 && dbSmvDataRaw.length === 0) {
                return showMsg('Info', 'Mohon klik tombol Refresh pada Control OS terlebih dahulu.', 'warning');
            }
            if (wipDataRaw.length === 0) {
                if (processedResults.length > 0) {
                    return showMsg('Cache Aktif Tersimpan', 'Pekerjaan terakhir Anda masih tersimpan otomatis di Workspace & Hasil Saved. Upload file WIP baru terlebih dahulu jika ingin memulai pekerjaan baru.', 'info');
                }
                return showMsg('Info', 'Mohon pilih file WIP terlebih dahulu.', 'warning');
            }

            if (processedResults.length > 0) {
                const confirmNew = await Swal.fire({
                    title: 'Mulai Pekerjaan Baru?',
                    html: '<span class="text-sm font-semibold text-slate-500">Data pekerjaan sebelumnya di cache IndexedDB & Hasil Saved akan diganti dengan file WIP baru ini.</span>',
                    icon: 'warning',
                    showCancelButton: true,
                    confirmButtonColor: 'var(--color-primary-500)',
                    confirmButtonText: 'Ya, Mulai Baru',
                    cancelButtonText: 'Batal',
                    heightAuto: false,
                    customClass: { popup: 'rounded-[2rem] border border-white bg-white/95 backdrop-blur-xl' }
                });
                if (!confirmNew.isConfirmed) return;
            }

            executeParserJob();
        });
    }

    // 1. PULIHKAN CACHE PEKERJAAN TERAKHIR DARI INDEXEDDB SEGERA (SEBELUM SYNC OS)
    try {
        const savedPending = await idbGet(storePending, 'current_wip');
        if (savedPending && Array.isArray(savedPending.data) && savedPending.data.length > 0) {
            processedResults = savedPending.data;
            categoryLocks = savedPending.locks || {};
            currentWipFileName = savedPending.wipFileName || '';
            if (prefixInput && savedPending.wpPrefix) prefixInput.value = savedPending.wpPrefix;
            if (suffixInput && savedPending.wpSuffix) suffixInput.value = savedPending.wpSuffix;
            const wipStatusEl = document.getElementById('wipStatus');
            if (wipStatusEl) {
                const labelName = currentWipFileName ? `${currentWipFileName} (${processedResults.length.toLocaleString('id-ID')} item)` : `${processedResults.length.toLocaleString('id-ID')} item tersimpan`;
                wipStatusEl.innerHTML = `<span class="text-emerald-600 font-black flex items-center gap-1 justify-center"><i data-lucide="check-circle" class="w-3 h-3 inline"></i> Cache: ${labelName}</span>`;
            }
            historyStack = [];
            historyIndex = -1;
            pushHistory();
            buildFilterPanel();
            renderWorkspaceDOM();
            renderSavedTab();
        }
    } catch (e) {
        console.error('Gagal memulihkan cache pekerjaan IndexedDB:', e);
    }

    // 2. PULIHKAN DATA CONTROL OS DARI INDEXEDDB ATAU TARIK LANGSUNG DARI GOOGLE SHEETS
    const isManualReset = localStorage.getItem('app-manual-reset') === '1';
    try {
        const loadReg = async () => {
            const savedOS = await idbGet(storeOS, 'master_os');
            if (savedOS && Array.isArray(savedOS) && savedOS.length > 0) {
                dbDataRaw = savedOS;
                const statusText = document.getElementById('dbStatus');
                if (statusText) {
                    statusText.innerHTML = `<span class="text-emerald-600 font-black flex items-center gap-1 justify-center"><i data-lucide="check-circle" class="w-3 h-3"></i> ${dbDataRaw.length.toLocaleString('id-ID')} record</span>`;
                }
            } else if (!isManualReset) {
                await fetchControlOS(true, { silentToast: true });
            }
        };

        const loadSmv = async () => {
            const savedSmvOS = await idbGet(storeOS_SMV, 'master_os_smv');
            if (savedSmvOS && Array.isArray(savedSmvOS) && savedSmvOS.length > 0) {
                dbSmvDataRaw = savedSmvOS;
                const statusSmvText = document.getElementById('dbSmvStatus');
                if (statusSmvText) {
                    statusSmvText.innerHTML = `<span class="text-purple-600 font-black flex items-center gap-1 justify-center"><i data-lucide="check-circle" class="w-3 h-3"></i> ${dbSmvDataRaw.length.toLocaleString('id-ID')} record</span>`;
                }
            } else if (!isManualReset) {
                await fetchSmvControlOS(true, { silentToast: true });
            }
        };

        await Promise.allSettled([loadReg(), loadSmv()]);
        renderHistoryTab();
        if (typeof lucide !== 'undefined') lucide.createIcons();
    } catch (e) {
        console.error('Failed to restore Control OS IndexedDB state:', e);
    }
});

function getAICategory(row) {
    if (row.ManualCategory) return row.ManualCategory;
    let qty = parseFloat(row['Qty']) || 0;
    let cctUnit = parseFloat(row['CCT']) || 0;
    let customer = String(row['Customer'] || '').trim().toUpperCase();
    let assy = String(row['Assy'] || '').trim().toUpperCase();
    let baseType = 'REG';
    if (qty === 1 || qty === 2) baseType = 'SMV';
    else if (cctUnit >= 1 && cctUnit <= 50) baseType = 'SMC';
    const line1Customers = CONFIG.LINE_1_CUSTOMERS || ['HITACHI', 'GIKEN', 'SAKAI', 'GAC', 'KATO', 'SUMITOMO', 'TCM'];
    let isLine1 = line1Customers.some(c => customer.includes(c));
    if (!isLine1 && customer.includes('KAWASAKI') && assy.includes('YA')) isLine1 = true;
    return `${baseType} (Line ${isLine1 ? '1' : '2'})`;
}

// =====================================================================
// HISTORY TAB LOGIC
// =====================================================================
function updateHistoryFilter(el) {
    const key = el.getAttribute('data-key');
    historyFilters[key] = el.value.toLowerCase();
    const cursorStart = el.selectionStart; const cursorEnd = el.selectionEnd;
    renderHistoryTab();
    requestAnimationFrame(() => {
        const newEl = document.querySelector(`.history-input-filter[data-key="${key}"]`);
        if (newEl) { newEl.focus(); newEl.setSelectionRange(cursorStart, cursorEnd); }
    });
}

function renderHistoryTab() {
    const tbody = document.getElementById('historyTableBody');
    if (!tbody) return;
    const displayDataSmv = dbSmvDataRaw.map(r => ({ ...r, _src: 'SMV' }));
    const displayDataReg = dbDataRaw.map(r => ({ ...r, _src: 'REG' }));
    let combined = displayDataReg.concat(displayDataSmv);

    if (historyFilters.Periode) combined = combined.filter(r => String(r[findKey(r, ['tanggal', 'tgl', 'date', 'periode', 'waktu'])] || '-').toLowerCase().includes(historyFilters.Periode));
    if (historyFilters.Src) combined = combined.filter(r => (r._src || '-').toLowerCase().includes(historyFilters.Src));
    if (historyFilters.Customer) combined = combined.filter(r => String(r[findKey(r, ['customer', 'cust'])] || '-').toLowerCase().includes(historyFilters.Customer));
    if (historyFilters.Assy) combined = combined.filter(r => String(r[findKey(r, ['assy', 'part number', 'part no', 'material'])] || '-').toLowerCase().includes(historyFilters.Assy));
    if (historyFilters.Shift) combined = combined.filter(r => String(r[findKey(r, ['shift', 'shf', 'sh'])] || '-').toLowerCase().includes(historyFilters.Shift));
    if (historyFilters.WP) combined = combined.filter(r => String(r[findKey(r, ['wp', 'work place', 'work center'])] || '-').toLowerCase().includes(historyFilters.WP));

    combined.sort((a, b) => {
        const kDateA = findKey(a, ['tanggal', 'tgl', 'date', 'periode', 'waktu']);
        const kDateB = findKey(b, ['tanggal', 'tgl', 'date', 'periode', 'waktu']);
        return parseExcelDate(kDateB ? b[kDateB] : null) - parseExcelDate(kDateA ? a[kDateA] : null);
    });

    const displayData = combined.slice(0, 1000);
    const countSmvEl = document.getElementById('historySmvCount');
    const countRegEl = document.getElementById('historyCount');
    if (countSmvEl) countSmvEl.innerHTML = `<i data-lucide="zap" class="w-3 h-3"></i> ${dbSmvDataRaw.length.toLocaleString('id-ID')} SMV`;
    if (countRegEl) countRegEl.innerHTML = `<i data-lucide="database" class="w-3 h-3"></i> ${dbDataRaw.length.toLocaleString('id-ID')} REG/SMC`;

    if (displayData.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="px-5 py-8 text-center text-slate-400 font-bold">Data kosong / Tidak sesuai filter.</td></tr>`;
        return;
    }

    let html = '';
    displayData.forEach((r) => {
        const dateStr = r[findKey(r, ['tanggal', 'tgl', 'date', 'periode', 'waktu'])] || '-';
        const assyStr = r[findKey(r, ['assy', 'part number', 'part no', 'material'])] || '-';
        const shiftStr = String(r[findKey(r, ['shift', 'shf', 'sh'])] || '-').toUpperCase();
        const wpStr = r[findKey(r, ['wp', 'work place', 'work center'])] || '-';
        const custStr = r[findKey(r, ['customer', 'cust'])] || '-';

        html += `<tr class="hover:bg-white/60 transition-colors">
                    <td class="px-5 py-2.5">${dateStr}</td>
                    <td class="px-5 py-2.5"><span class="${r._src === 'SMV' ? 'bg-purple-100 text-purple-700' : 'bg-slate-200 text-slate-700'} px-2 py-1 rounded-lg text-[9px] font-black">${r._src}</span></td>
                    <td class="px-5 py-2.5 truncate max-w-[150px] font-bold text-slate-700" title="${custStr}">${custStr}</td>
                    <td class="px-5 py-2.5 font-black text-slate-800">${assyStr}</td>
                    <td class="px-5 py-2.5 text-center font-black ${shiftStr === 'A' ? 'text-blue-600' : (shiftStr === 'B' ? 'text-orange-600' : 'text-slate-400')}">${shiftStr}</td>
                    <td class="px-5 py-2.5 font-bold text-slate-600">${wpStr}</td>
                </tr>`;
    });
    tbody.innerHTML = html;
}

function getHistoryData(cleanAssyStr) {
    const displayDataSmv = dbSmvDataRaw.map(r => ({ ...r, _src: 'SMV' }));
    const displayDataReg = dbDataRaw.map(r => ({ ...r, _src: 'REG' }));
    let combined = displayDataReg.concat(displayDataSmv);
    const historyData = combined.filter(r => {
        const kAssy = findKey(r, ['assy', 'part number', 'part no', 'material']);
        return kAssy && String(r[kAssy]).trim().toUpperCase() === cleanAssyStr.toUpperCase();
    });
    historyData.sort((a, b) => {
        const kDateA = findKey(a, ['tanggal', 'tgl', 'date', 'periode', 'waktu']);
        const kDateB = findKey(b, ['tanggal', 'tgl', 'date', 'periode', 'waktu']);
        return parseExcelDate(kDateA ? a[kDateA] : null) - parseExcelDate(kDateB ? b[kDateB] : null);
    });
    return historyData;
}

function showHoverHistory(e, assyStr) {
    clearTimeout(tooltipTimeout);
    const cleanAssyStr = assyStr.replace(/\s*\(Lot [A-Z]+\)/g, '');
    const tooltip = document.getElementById('historyTooltip');

    const historyData = getHistoryData(cleanAssyStr);
    if (historyData.length === 0) {
        tooltip.innerHTML = `<div class="text-[10px] text-slate-500 font-semibold italic text-center py-2"><i data-lucide="ghost" class="w-4 h-4 mx-auto mb-1 opacity-50"></i>Belum ada history.</div>`;
    } else {
        let last5 = historyData.slice(-5).reverse();
        let html = `<div class="text-[11px] font-black text-slate-700 border-b border-white/50 pb-2 mb-2 flex justify-between items-center"><span><i data-lucide="history" class="w-3 h-3 inline"></i> ${cleanAssyStr}</span><span class="bg-primary-50 px-2 rounded-lg text-primary-600 shadow-sm border border-primary-100">${historyData.length}x</span></div>`;
        last5.forEach(r => {
            const shift = String(r[findKey(r, ['shift', 'shf', 'sh'])] || '-').toUpperCase();
            const date = r[findKey(r, ['tanggal', 'tgl', 'date', 'periode', 'waktu'])] || '-';
            const wp = r[findKey(r, ['wp', 'work place', 'work center'])] || '-';
            const srcBadge = r._src === 'SMV' ? `<span class="bg-purple-100 text-purple-600 border border-purple-200 px-1 py-0.5 rounded-[4px] text-[8px] ml-1.5 font-black uppercase tracking-wider">SMV</span>` : '';
            html += `<div class="flex justify-between items-center text-[10px] py-1.5 border-b border-white/40 last:border-0">
                        <span class="text-slate-500 font-bold flex items-center">${date} <span class="text-slate-300 mx-1">|</span> ${wp} ${srcBadge}</span>
                        <span class="font-black ${shift === 'A' ? 'text-blue-600 bg-blue-50' : 'text-orange-600 bg-orange-50'} px-2 py-0.5 rounded border border-white shadow-sm">Shift ${shift}</span>
                     </div>`;
        });
        tooltip.innerHTML = html;
    }
    tooltip.classList.remove('hidden');
    setTimeout(() => { tooltip.classList.remove('opacity-0', 'scale-95'); }, 10);
    let x = e.clientX + 15; let y = e.clientY + 15;
    if (x + 290 > window.innerWidth) x = e.clientX - 290;
    if (y + 160 > window.innerHeight) y = e.clientY - 160;
    tooltip.style.left = x + 'px'; tooltip.style.top = y + 'px';
    if (typeof lucide !== 'undefined') lucide.createIcons({ root: tooltip });
}

function hideHoverHistory() {
    const tooltip = document.getElementById('historyTooltip');
    if (tooltip) {
        tooltip.classList.add('opacity-0', 'scale-95');
        tooltipTimeout = setTimeout(() => { tooltip.classList.add('hidden'); }, 150);
    }
}

function showRemarkTooltip(e, text) {
    if (!text || text.trim() === '') return;
    clearTimeout(tooltipTimeout);
    const tooltip = document.getElementById('remarkTooltip');
    tooltip.innerHTML = `<div class="font-black mb-1 text-[10px] uppercase text-primary-600 border-b border-primary-100 pb-1 flex items-center gap-1"><i data-lucide="message-square-text" class="w-3 h-3"></i> Catatan</div><div class="text-slate-700 font-semibold">${text}</div>`;
    tooltip.classList.remove('hidden');
    setTimeout(() => tooltip.classList.remove('opacity-0', 'scale-95'), 10);
    let x = e.clientX + 15; let y = e.clientY + 15;
    if (x + 220 > window.innerWidth) x = e.clientX - 220;
    if (y + 100 > window.innerHeight) y = e.clientY - 100;
    tooltip.style.left = x + 'px'; tooltip.style.top = y + 'px';
    if (typeof lucide !== 'undefined') lucide.createIcons({ root: tooltip });
}

function hideRemarkTooltip() {
    const tooltip = document.getElementById('remarkTooltip');
    if (tooltip) {
        tooltip.classList.add('opacity-0', 'scale-95');
        tooltipTimeout = setTimeout(() => { tooltip.classList.add('hidden'); }, 150);
    }
}

function showAssyHistory(assyStr) {
    const cleanAssyStr = assyStr.replace(/\s*\(Lot [A-Z]+\)/g, '');
    const historyData = getHistoryData(cleanAssyStr);
    if (historyData.length === 0) return showMsg('History Kosong', 'Tidak ditemukan riwayat.', 'info');

    let countA = 0, countB = 0, tableRows = '';
    historyData.forEach((r, idx) => {
        const shift = String(r[findKey(r, ['shift', 'shf', 'sh'])] || '-').toUpperCase();
        const wp = r[findKey(r, ['wp', 'work place', 'work center'])] || '-';
        const date = r[findKey(r, ['tanggal', 'tgl', 'date', 'periode', 'waktu'])] || `Rec ${idx + 1}`;
        if (shift === 'A') countA++; else if (shift === 'B') countB++;
        const shiftStyling = shift === 'A' ? 'text-blue-700 bg-blue-50 px-2 py-0.5 rounded-lg' : (shift === 'B' ? 'text-orange-700 bg-orange-50 px-2 py-0.5 rounded-lg' : 'text-slate-500 bg-slate-100 px-2 py-0.5 rounded-lg');
        const srcLabel = r._src === 'SMV' ? `<span class="text-[9px] text-purple-600 bg-purple-50 px-1.5 py-0.5 rounded font-black ml-1">SMV</span>` : '';

        tableRows += `<tr class="border-b border-white/50 hover:bg-white/40">
                <td class="p-3 text-[10px] text-slate-500 font-bold">${date}</td>
                <td class="p-3 text-[10px] font-black"><span class="${shiftStyling}">${shift}</span> ${srcLabel}</td>
                <td class="p-3 text-[10px] text-slate-600 font-bold">${wp}</td>
            </tr>`;
    });
    const finalHtmlRows = tableRows.split('</tr>').reverse().join('</tr>').replace(/^<\/tr>/, '');

    Swal.fire({
        title: `<div class="flex items-center justify-center gap-2 text-lg font-black text-slate-800"><i data-lucide="history" class="w-5 h-5 text-primary-500"></i> ${cleanAssyStr}</div>`,
        html: `<div class="text-left mt-2">
            <div class="flex gap-4 mb-5">
                <div class="bg-blue-50/50 border border-blue-100 rounded-3xl p-3 flex-1 text-center shadow-sm">
                    <div class="text-[10px] text-blue-600 font-black uppercase mb-1 tracking-widest"><i data-lucide="sun" class="w-3 h-3 inline"></i> Shift A</div>
                    <div class="text-3xl font-black text-blue-800">${countA}</div>
                </div>
                <div class="bg-orange-50/50 border border-orange-100 rounded-3xl p-3 flex-1 text-center shadow-sm">
                    <div class="text-[10px] text-orange-600 font-black uppercase mb-1 tracking-widest"><i data-lucide="moon-star" class="w-3 h-3 inline"></i> Shift B</div>
                    <div class="text-3xl font-black text-orange-800">${countB}</div>
                </div>
            </div>
            <div class="max-h-64 overflow-y-auto rounded-2xl border border-white/60 custom-scrollbar shadow-inner bg-white/30">
                <table class="w-full text-left border-collapse">
                    <thead class="bg-white/80 backdrop-blur-md sticky top-0 z-10">
                        <tr>
                            <th class="p-3 text-[10px] font-black text-primary-500 uppercase">Periode</th>
                            <th class="p-3 text-[10px] font-black text-primary-500 uppercase">Shift</th>
                            <th class="p-3 text-[10px] font-black text-primary-500 uppercase">WP</th>
                        </tr>
                    </thead>
                    <tbody>${finalHtmlRows}</tbody>
                </table>
            </div>
        </div>`,
        width: '450px', confirmButtonColor: 'var(--color-primary-500)', confirmButtonText: 'Tutup',
        heightAuto: false, customClass: { popup: 'rounded-[2rem] border border-white bg-white/90 backdrop-blur-xl shadow-2xl' },
        didOpen: () => { if (typeof lucide !== 'undefined') lucide.createIcons(); }
    });
}

// =====================================================================
// WORKSPACE COLLAPSIBLE POOL & RENDERING
// =====================================================================
function applyMainPoolWidth(widthPx) {
    const maxW = Math.max(380, Math.min(920, window.innerWidth - 320));
    const clamped = Math.round(Math.min(maxW, Math.max(340, widthPx)));
    mainPoolWidth = clamped;
    localStorage.setItem('main-pool-width', String(clamped));
    const container = document.getElementById('mainPoolContainer');
    if (container && isMainPoolExpanded) {
        container.style.width = `${clamped}px`;
    }
}

function initMainPoolResizer() {
    const container = document.getElementById('mainPoolContainer');
    const resizer = document.getElementById('mainPoolResizer');
    if (container && isMainPoolExpanded) {
        container.style.width = `${mainPoolWidth}px`;
    }
    if (!container || !resizer) return;

    let isDragging = false;
    let startX = 0;
    let startWidth = mainPoolWidth;

    const onPointerMove = (e) => {
        if (!isDragging) return;
        const deltaX = e.clientX - startX;
        applyMainPoolWidth(startWidth + deltaX);
    };

    const stopDragging = () => {
        if (!isDragging) return;
        isDragging = false;
        resizer.classList.remove('is-dragging');
        container.classList.add('transition-all', 'duration-300');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', stopDragging);
        window.removeEventListener('pointercancel', stopDragging);
    };

    resizer.addEventListener('pointerdown', (e) => {
        if (!isMainPoolExpanded) return;
        e.preventDefault();
        isDragging = true;
        startX = e.clientX;
        startWidth = container.getBoundingClientRect().width;
        resizer.classList.add('is-dragging');
        container.classList.remove('transition-all', 'duration-300');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', stopDragging);
        window.addEventListener('pointercancel', stopDragging);
    });

    resizer.addEventListener('dblclick', () => {
        if (!isMainPoolExpanded) return;
        applyMainPoolWidth(560);
    });
}

function toggleMainPool() {
    isMainPoolExpanded = !isMainPoolExpanded;
    const container = document.getElementById('mainPoolContainer');
    const header = document.getElementById('mainPoolHeader');
    const iconWrap = document.getElementById('mainPoolToggleIconWrap');
    const titles = document.getElementById('mainPoolHeaderTitles');
    const badges = document.getElementById('mainPoolHeaderBadges');
    const content = document.getElementById('mainPoolContent');
    const collapsedBar = document.getElementById('mainPoolCollapsedBar');
    const resizer = document.getElementById('mainPoolResizer');

    if (!container) return;

    if (isMainPoolExpanded) {
        container.style.width = `${mainPoolWidth}px`;
        if (header) header.classList.remove('justify-center', 'px-1');
        if (header) header.classList.add('justify-between', 'px-3');
        if (titles) titles.classList.remove('hidden');
        if (badges) badges.classList.remove('hidden');
        if (content) content.classList.remove('hidden');
        if (collapsedBar) collapsedBar.classList.add('hidden');
        if (resizer) resizer.classList.remove('hidden');
        if (iconWrap) {
            iconWrap.innerHTML = '<i data-lucide="panel-left-close" class="w-5 h-5"></i>';
            if (typeof lucide !== 'undefined') lucide.createIcons({ root: iconWrap });
        }
    } else {
        container.style.width = '54px';
        if (header) header.classList.remove('justify-between', 'px-3');
        if (header) header.classList.add('justify-center', 'px-1');
        if (titles) titles.classList.add('hidden');
        if (badges) badges.classList.add('hidden');
        if (content) content.classList.add('hidden');
        if (collapsedBar) collapsedBar.classList.remove('hidden');
        if (resizer) resizer.classList.add('hidden');
        if (iconWrap) {
            iconWrap.innerHTML = '<i data-lucide="panel-right-open" class="w-5 h-5"></i>';
            if (typeof lucide !== 'undefined') lucide.createIcons({ root: iconWrap });
        }
    }
}

function buildFilterPanel() {
    const container = document.getElementById('workspaceFilterContainer');
    if (!container) return;
    let html = `<button onclick="event.stopPropagation(); setWorkspaceFilter('ALL', this)" class="workspace-filter-btn active bg-slate-700 text-white border-slate-700 px-4 py-1.5 rounded-full text-[10px] font-bold shadow-sm transition-all hover:scale-105 cursor-pointer">Semua</button>`;
    aiCategories.forEach(cat => {
        const count = processedResults.filter(r => r.Category === cat).length;
        if (count > 0 || cat.includes('SMV')) {
            html += `<button onclick="event.stopPropagation(); setWorkspaceFilter('${cat}', this)" class="workspace-filter-btn bg-white/60 text-slate-500 border-white hover:bg-white hover:text-primary-600 px-4 py-1.5 rounded-full text-[10px] font-bold shadow-sm transition-all hover:scale-105 cursor-pointer">${cat}</button>`;
        }
    });
    container.innerHTML = html;
}

function setWorkspaceFilter(cat, btn) {
    currentWorkspaceFilter = cat;
    document.querySelectorAll('.workspace-filter-btn').forEach(b => {
        b.classList.remove('active', 'bg-slate-700', 'text-white', 'border-slate-700');
        b.classList.add('bg-white/60', 'text-slate-500', 'border-white');
    });
    btn.classList.remove('bg-white/60', 'text-slate-500', 'border-white');
    btn.classList.add('active', 'bg-slate-700', 'text-white', 'border-slate-700');
    renderWorkspaceDOM();
}

function updateMainPoolFilter() { renderWorkspaceDOM(); }

function updateGridFilter(el) {
    const cat = el.getAttribute('data-cat');
    const shift = el.getAttribute('data-shift');
    const key = el.getAttribute('data-key');
    if (!gridFilters[cat]) gridFilters[cat] = { A: {}, B: {} };
    if (!gridFilters[cat][shift]) gridFilters[cat][shift] = {};

    gridFilters[cat][shift][key] = el.value.toLowerCase();
    const cursorStart = el.selectionStart; const cursorEnd = el.selectionEnd;
    renderWorkspaceDOM();

    requestAnimationFrame(() => {
        const newEl = document.querySelector(`input[data-cat="${cat}"][data-shift="${shift}"][data-key="${key}"]`);
        if (newEl) { newEl.focus(); newEl.setSelectionRange(cursorStart, cursorEnd); }
    });
}

function toggleSort(col) {
    if (currentSort.col === col) {
        if (currentSort.dir === 'desc') currentSort.dir = 'asc';
        else if (currentSort.dir === 'asc') { currentSort.col = null; currentSort.dir = null; }
    } else { currentSort.col = col; currentSort.dir = 'desc'; }
    renderWorkspaceDOM();
}

function renderWorkspaceDOM() {
    // Main Pool Data
    let poolData = processedResults.filter(r => r.Shift === null);
    if (currentWorkspaceFilter !== 'ALL') poolData = poolData.filter(r => r.Category === currentWorkspaceFilter);

    const fCust = document.getElementById('filter-mp-cust')?.value.trim().toLowerCase() || '';
    const fAssy = document.getElementById('filter-mp-assy')?.value.trim().toLowerCase() || '';
    const fWp = document.getElementById('filter-mp-wp')?.value.trim().toLowerCase() || '';
    const fQty = document.getElementById('filter-mp-qty')?.value.trim() || '';
    const fCct = document.getElementById('filter-mp-cct')?.value.trim() || '';

    if (fCust) poolData = poolData.filter(r => (r.Customer || '').toLowerCase().includes(fCust));
    if (fAssy) poolData = poolData.filter(r => (r.Assy || '').toLowerCase().includes(fAssy));
    if (fWp) poolData = poolData.filter(r => (r.WP || '').toLowerCase().includes(fWp));
    if (fQty) poolData = poolData.filter(r => applyNumericFilter(r.Qty, fQty));
    if (fCct) poolData = poolData.filter(r => applyNumericFilter(r['Qty CCT'], fCct));

    if (currentSort.col) {
        poolData.sort((a, b) => {
            let valA = parseFloat(a[currentSort.col]) || 0; let valB = parseFloat(b[currentSort.col]) || 0;
            if (currentSort.dir === 'asc') return valA - valB; return valB - valA;
        });
    } else {
        poolData.sort((a, b) => {
            const timeA = a.MoveTimestamp || 0; const timeB = b.MoveTimestamp || 0;
            if (timeA !== timeB) return timeB - timeA;
            return a.id - b.id;
        });
    }

    let poolHtml = ''; let poolCctSum = 0;
    poolData.forEach(row => {
        poolCctSum += row['Qty CCT'];
        const col = categoryColors[row.Category] || categoryColors['REG (Line 1)'];
        const lotBadge = row.Lot ? `<span class="text-[9px] bg-primary-100 text-primary-600 font-black px-1 rounded ml-1">${row.Lot}</span>` : '';
        const splitBtnHtml = row.Qty > 50 ? `<button onclick="event.stopPropagation(); splitAssy(${row.id})" class="text-primary-500 hover:text-white hover:bg-primary-500 bg-white border border-primary-200 shadow-sm transition-transform hover:scale-110 p-0.5 rounded mr-1 cursor-pointer" title="Pecah Lot"><i data-lucide="scissors" class="w-3 h-3"></i></button>` : '';

        const isSelected = selectedRowId === row.id;
        const trBg = isSelected ? 'bg-blue-100/60 border-l-4 border-l-blue-500 shadow-sm' : 'hover:bg-white/80';

        poolHtml += `
            <tr class="${trBg} transition-all group/row cursor-pointer border-b border-white/40" onclick="selectRow(${row.id})">
                <td class="p-2"><div class="font-bold text-slate-500 text-[10px] truncate max-w-[75px]" title="${row.Customer}">${row.Customer}</div></td>
                <td class="p-2 relative">
                    <div class="font-black text-slate-800 text-[11px] mb-0.5 cursor-help hover:text-primary-600 flex items-center gap-1 w-max"
                         onmouseenter="showHoverHistory(event, '${row.Assy}')" onmouseleave="hideHoverHistory()"
                         ondblclick="event.stopPropagation(); showAssyHistory('${row.Assy}')" oncontextmenu="showContextMenu(event, ${row.id})">
                        ${row.Assy}
                        <button onclick="event.stopPropagation(); copyToClipboard('${row.Assy}', this)" class="text-slate-400 hover:text-primary-600 bg-white border border-slate-200 p-0.5 rounded opacity-0 group-hover/row:opacity-100 transition-all shadow-sm" title="Salin"><i data-lucide="copy" class="w-3 h-3"></i></button>
                    </div>
                    <div class="text-[9px] uppercase tracking-wider font-bold text-slate-500 flex items-center gap-1.5"><span class="${col.badge} px-1.5 rounded-sm">${row.Category}</span></div>
                </td>
                <td class="p-2 font-bold text-[10px] text-slate-500">${row.WP}</td>
                <td class="p-2 text-right font-bold text-slate-400 text-[10px]">${row.CCT}</td>
                <td class="p-2 text-right font-black text-slate-600 whitespace-nowrap">
                    <div class="flex items-center justify-end">${splitBtnHtml} ${row.Qty} ${lotBadge}</div>
                </td>
                <td class="p-2 text-right font-black text-primary-600">${Math.round(row['Qty CCT']).toLocaleString('id-ID')}</td>
                <td class="p-2 text-center align-middle">
                    <button onclick="event.stopPropagation(); openTeamMenu(event, ${row.id}, '${row.Category}')" class="bg-primary-50 hover:bg-primary-500 text-primary-600 hover:text-white border border-primary-200 font-extrabold py-1.5 px-2 rounded-lg text-[9px] transition-colors shadow-sm w-full cursor-pointer">Shift</button>
                </td>
            </tr>
        `;
    });
    if (poolData.length === 0) poolHtml = `<tr><td colspan="7" class="p-8 text-center text-slate-400 text-[10px] font-bold">List kosong.</td></tr>`;

    const tbodyPool = document.getElementById('main-pool-tbody');
    if (tbodyPool) tbodyPool.innerHTML = poolHtml;
    const countPool = document.getElementById('main-pool-count');
    if (countPool) countPool.innerText = poolData.length;
    const collapsedCount = document.getElementById('main-pool-collapsed-count');
    if (collapsedCount) collapsedCount.innerText = poolData.length;
    const cctPool = document.getElementById('main-pool-cct');
    if (cctPool) cctPool.innerText = Math.round(poolCctSum).toLocaleString('id-ID');

    // Shift Cards
    const grid = document.getElementById('groups-grid');
    if (!grid) return;
    let gridHtml = '';

    aiCategories.forEach(cat => {
        if (currentWorkspaceFilter !== 'ALL' && currentWorkspaceFilter !== cat) return;

        const shifts = ['A', 'B'];
        let hasDataInCat = processedResults.some(r => r.Category === cat && r.Shift !== null);
        if (!hasDataInCat && processedResults.filter(r => r.Category === cat).length === 0) return;

        const col = categoryColors[cat] || categoryColors['REG (Line 1)'];
        const isCatLocked = categoryLocks[cat] === true;

        let catHeaderHtml = '';
        if (currentWorkspaceFilter !== 'ALL') {
            const gDataA = processedResults.filter(r => r.Category === cat && r.Shift === 'A');
            const gDataB = processedResults.filter(r => r.Category === cat && r.Shift === 'B');
            const countA = gDataA.length; const cctA = gDataA.reduce((s, r) => s + r['Qty CCT'], 0);
            const countB = gDataB.length; const cctB = gDataB.reduce((s, r) => s + r['Qty CCT'], 0);
            const diffCount = Math.abs(countA - countB); const diffCct = Math.abs(cctA - cctB);

            let balanceStatusAssy = '<span class="bg-emerald-100 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded shadow-sm">Seimbang (0)</span>';
            let balanceStatusCct = '<span class="bg-emerald-100 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded shadow-sm">Seimbang (0)</span>';

            if (countA > countB) balanceStatusAssy = `<span class="bg-blue-100 text-blue-700 border border-blue-200 px-2 py-0.5 rounded shadow-sm">A Lebih ${diffCount} Assy</span>`;
            else if (countB > countA) balanceStatusAssy = `<span class="bg-orange-100 text-orange-700 border border-orange-200 px-2 py-0.5 rounded shadow-sm">B Lebih ${diffCount} Assy</span>`;

            if (cctA > cctB) balanceStatusCct = `<span class="${diffCct > 50 ? 'bg-red-100 text-red-700 border-red-200' : 'bg-blue-100 text-blue-700 border-blue-200'} px-2 py-0.5 rounded shadow-sm">A Lebih ${Math.round(diffCct).toLocaleString('id-ID')} CCT</span>`;
            else if (cctB > cctA) balanceStatusCct = `<span class="${diffCct > 50 ? 'bg-red-100 text-red-700 border-red-200' : 'bg-orange-100 text-orange-700 border-orange-200'} px-2 py-0.5 rounded shadow-sm">B Lebih ${Math.round(diffCct).toLocaleString('id-ID')} CCT</span>`;

            const lockBtnClass = isCatLocked ? 'bg-emerald-500 text-white hover:bg-emerald-600' : 'bg-white text-slate-400 hover:text-primary-500 hover:bg-primary-50';
            const lockBtnIcon = isCatLocked ? 'lock' : 'unlock';

            catHeaderHtml = `
                <div class="flex flex-col gap-3 bg-white/60 backdrop-blur-md p-4 rounded-3xl shadow-sm border ${isCatLocked ? 'border-emerald-300 bg-emerald-50/50' : 'border-white'} mb-4 w-[1220px]">
                    <div class="font-black text-sm uppercase tracking-widest ${isCatLocked ? 'text-emerald-700' : col.text} flex items-center justify-between border-b border-white/60 pb-2">
                        <span class="flex items-center gap-2"><i data-lucide="scale" class="w-4 h-4"></i> KOMPARASI BEBAN: ${cat}</span>
                        <button onclick="toggleCategoryLock('${cat}')" class="p-1 rounded transition-colors border border-white ${lockBtnClass} cursor-pointer" title="Tandai Kategori Selesai"><i data-lucide="${lockBtnIcon}" class="w-4 h-4"></i></button>
                    </div>
                    <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div class="bg-blue-50/80 border border-blue-100 rounded-2xl p-3 flex justify-between items-center shadow-inner">
                            <div class="font-black text-blue-700 flex items-center gap-1.5"><i data-lucide="sun" class="w-4 h-4"></i> Shift A</div>
                            <div class="text-right">
                                <div class="text-xs font-bold text-blue-600">${countA} Assy</div>
                                <div class="text-sm font-black text-blue-800">${Math.round(cctA).toLocaleString('id-ID')} CCT</div>
                            </div>
                        </div>
                        <div class="bg-orange-50/80 border border-orange-100 rounded-2xl p-3 flex justify-between items-center shadow-inner">
                            <div class="font-black text-orange-700 flex items-center gap-1.5"><i data-lucide="moon-star" class="w-4 h-4"></i> Shift B</div>
                            <div class="text-right">
                                <div class="text-xs font-bold text-orange-600">${countB} Assy</div>
                                <div class="text-sm font-black text-orange-800">${Math.round(cctB).toLocaleString('id-ID')} CCT</div>
                            </div>
                        </div>
                        <div class="bg-slate-50/80 border border-slate-200 rounded-2xl p-3 flex justify-between items-center shadow-sm">
                            <div class="font-black text-slate-600 flex items-center gap-1.5"><i data-lucide="arrow-left-right" class="w-4 h-4"></i> Selisih</div>
                            <div class="text-right">
                                <div class="text-[10px] font-black mb-1">${balanceStatusAssy}</div>
                                <div class="text-[10px] font-black">${balanceStatusCct}</div>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        } else {
            const lockBtnClass = isCatLocked ? 'bg-emerald-500 text-white' : 'bg-white/60 text-slate-400 hover:text-primary-500 hover:bg-white';
            const lockBtnIcon = isCatLocked ? 'lock' : 'unlock';

            catHeaderHtml = `
                <div class="font-black text-xs uppercase tracking-widest ${isCatLocked ? 'text-emerald-700' : col.text} mb-3 px-2 flex items-center gap-2 border-b border-white/50 pb-2">
                    <i data-lucide="tag" class="w-4 h-4"></i> ${cat}
                    <button onclick="toggleCategoryLock('${cat}')" class="p-0.5 ml-2 rounded transition-colors shadow-sm ${lockBtnClass} cursor-pointer" title="Tandai Kategori Selesai"><i data-lucide="${lockBtnIcon}" class="w-3 h-3"></i></button>
                </div>
            `;
        }

        gridHtml += `<div class="flex flex-col w-full mb-4">
                        ${catHeaderHtml}
                        <div class="flex flex-row gap-5 overflow-x-auto custom-scrollbar pb-4 pt-1 px-1 items-start w-full h-full">`;

        shifts.forEach(shiftName => {
            let gData = processedResults.filter(r => r.Category === cat && r.Shift === shiftName);

            if (gridFilters[cat] && gridFilters[cat][shiftName]) {
                const f = gridFilters[cat][shiftName];
                if (f.Customer) gData = gData.filter(r => (r.Customer || '').toLowerCase().includes(f.Customer));
                if (f.Assy) gData = gData.filter(r => (r.Assy || '').toLowerCase().includes(f.Assy));
                if (f.WP) gData = gData.filter(r => (r.WP || '').toLowerCase().includes(f.WP));
            }

            if (currentSort.col) {
                gData.sort((a, b) => {
                    let valA = parseFloat(a[currentSort.col]) || 0; let valB = parseFloat(b[currentSort.col]) || 0;
                    if (currentSort.dir === 'asc') return valA - valB; return valB - valA;
                });
            } else {
                gData.sort((a, b) => {
                    const timeA = a.MoveTimestamp || 0; const timeB = b.MoveTimestamp || 0;
                    if (timeA !== timeB) return timeB - timeA;
                    return b['Qty CCT'] - a['Qty CCT'];
                });
            }

            const sumCct = Math.round(gData.reduce((s, r) => s + r['Qty CCT'], 0));

            let trHtml = '';
            gData.forEach(row => {
                const isLocked = Boolean(row.UserLocked);
                const isFlexAB = Boolean(row.FlexShift);
                const isModified = row.OriginalShift !== null && row.OriginalShift !== row.Shift && row.Shift !== null;

                let trBg = 'hover:bg-white/80';
                if (selectedRowId === row.id) trBg = 'bg-blue-100/60 border-l-4 border-l-blue-500 shadow-sm';
                else if (isLocked) trBg = 'row-locked hover:bg-emerald-100/60';
                else if (isFlexAB) trBg = 'row-flex-ab hover:bg-pink-100/80';
                else if (isModified) trBg = 'row-moved hover:bg-yellow-200/60';

                const lockIcon = isLocked ? 'lock' : 'unlock';
                const lockClass = isLocked ? 'bg-emerald-100 border-emerald-300 text-emerald-800' : 'bg-white text-slate-400 hover:text-primary-500';
                const starClass = isFlexAB ? 'bg-pink-100 border-pink-300 text-pink-600' : 'bg-white border-slate-200 text-slate-400 hover:text-pink-500 hover:bg-pink-50';
                const lotBadge = row.Lot ? `<span class="text-[9px] text-primary-600 font-black ml-0.5">${row.Lot}</span>` : '';
                const splitBtnHtml = row.Qty > 50 ? `<button onclick="event.stopPropagation(); splitAssy(${row.id})" class="text-primary-500 hover:text-white hover:bg-primary-500 bg-white border border-primary-200 shadow-sm transition-transform hover:scale-110 p-0.5 rounded mr-1 cursor-pointer" title="Pecah Lot"><i data-lucide="scissors" class="w-3 h-3"></i></button>` : '';

                let remarkVal = row.Remarks || '';
                let safeRemarkVal = remarkVal.replace(/'/g, "\\'");

                trHtml += `
                    <tr class="${trBg} group/row border-b border-white/50 last:border-0 transition-all cursor-pointer" onclick="selectRow(${row.id})">
                        <td class="px-2 py-1.5 font-bold text-slate-500 text-[10px] truncate max-w-[70px]" title="${row.Customer}">${row.Customer}</td>
                        <td class="px-2 py-1.5 relative">
                            <div class="font-black text-slate-700 text-[10px] cursor-help hover:text-primary-600 flex items-center gap-1 w-max"
                                 onmouseenter="showHoverHistory(event, '${row.Assy}')" onmouseleave="hideHoverHistory()"
                                 ondblclick="event.stopPropagation(); showAssyHistory('${row.Assy}')" oncontextmenu="showContextMenu(event, ${row.id})">
                                ${row.Assy}
                                <button onclick="event.stopPropagation(); copyToClipboard('${row.Assy}', this)" class="text-slate-400 hover:text-primary-600 bg-white border border-slate-200 p-0.5 rounded opacity-0 group-hover/row:opacity-100 transition-all shadow-sm cursor-pointer" title="Salin"><i data-lucide="copy" class="w-3 h-3"></i></button>
                            </div>
                        </td>
                        <td class="px-2 py-1.5 font-bold text-slate-500 text-[10px]">${row.WP}</td>
                        <td class="px-1 py-1.5 text-right font-bold text-slate-400 text-[10px] whitespace-nowrap">${row.CCT}</td>
                        <td class="px-1 py-1.5 text-right font-black text-slate-600 text-[10px] whitespace-nowrap flex items-center justify-end">
                            ${splitBtnHtml} ${row.Qty} ${lotBadge}
                        </td>
                        <td class="px-2 py-1.5 text-right font-black ${col.text} text-[10px]">${Math.round(row['Qty CCT']).toLocaleString('id-ID')}</td>
                        <td class="px-1.5 py-1.5 text-center align-middle">
                            <div class="flex gap-1 items-center justify-center opacity-0 group-hover/row:opacity-100 transition-opacity">
                                <button onclick="event.stopPropagation(); toggleFinalShift(${row.id})" class="p-1 bg-white hover:bg-primary-50 text-slate-500 hover:text-primary-600 rounded border border-slate-200 shadow-sm cursor-pointer" title="Tukar Shift"><i data-lucide="arrow-left-right" class="w-3 h-3"></i></button>
                                <button onclick="event.stopPropagation(); toggleLock(${row.id})" class="p-1 border ${lockClass} rounded shadow-sm transition-colors cursor-pointer" title="Lock Shift"><i data-lucide="${lockIcon}" class="w-3 h-3"></i></button>
                                <button onclick="event.stopPropagation(); toggleFlexAB(${row.id})" class="p-1 border ${starClass} rounded shadow-sm transition-colors cursor-pointer" title="Bisa A/B"><i data-lucide="star" class="w-3 h-3 ${isFlexAB ? 'fill-pink-500' : ''}"></i></button>
                                <button onclick="event.stopPropagation(); unassignTeam(${row.id})" class="p-1 bg-rose-50 text-rose-500 hover:bg-rose-500 hover:text-white rounded border border-rose-100 shadow-sm cursor-pointer" title="Keluarkan ke Main Pool"><i data-lucide="x" class="w-3 h-3"></i></button>
                            </div>
                        </td>
                        <td class="px-1.5 py-1.5 align-top w-[60px]" onmouseenter="showRemarkTooltip(event, '${safeRemarkVal}')" onmouseleave="hideRemarkTooltip()">
                            <input type="text" value="${remarkVal}" onclick="event.stopPropagation();" oninput="updateRemarkLive(${row.id}, this.value)" onchange="updateRemark(${row.id}, this.value)" class="w-full text-[9px] p-1 border border-white bg-white/50 rounded focus:border-primary-300 font-bold text-slate-600 shadow-inner" placeholder="...">
                        </td>
                    </tr>
                `;
            });
            if (gData.length === 0) trHtml = `<tr><td colspan="8" class="p-6 text-center text-slate-300 text-[10px] font-bold uppercase tracking-widest">Kosong</td></tr>`;

            const shiftIcon = shiftName === 'A' ? 'sun' : 'moon-star';
            const shiftIconColor = shiftName === 'A' ? 'text-blue-500' : 'text-orange-500';
            const fCustVal = gridFilters[cat]?.[shiftName]?.Customer || '';
            const fAssyVal = gridFilters[cat]?.[shiftName]?.Assy || '';
            const fWpVal = gridFilters[cat]?.[shiftName]?.WP || '';

            gridHtml += `
                <div class="glass-panel w-[640px] shrink-0 rounded-3xl flex flex-col border border-white shadow hover:shadow-lg transition-all duration-300 h-full">
                    <div class="${isCatLocked ? 'bg-emerald-100/50' : col.bg} px-4 py-3 border-b border-white rounded-t-3xl shrink-0 flex justify-between items-center">
                        <div class="flex items-center gap-2">
                            <i data-lucide="${shiftIcon}" class="w-5 h-5 ${shiftIconColor}"></i>
                            <h3 class="font-black ${col.text} text-sm">Shift ${shiftName}</h3>
                            <span class="bg-white/80 ${col.text} px-2 py-0.5 rounded text-[9px] font-black tracking-wider shadow-sm border border-white ml-2">${cat}</span>
                        </div>
                        <div class="text-right flex gap-1.5">
                            <div class="text-[10px] font-black bg-white px-2.5 py-1 rounded-lg border border-white shadow-sm ${col.text} flex items-center gap-1"><i data-lucide="hash" class="w-3 h-3"></i> ${gData.length} Assy</div>
                            <div class="text-[10px] font-black bg-white px-2.5 py-1 rounded-lg border border-white shadow-sm ${col.text}">${sumCct.toLocaleString('id-ID')} CCT</div>
                        </div>
                    </div>
                    <div class="flex-1 overflow-auto custom-scrollbar p-2 bg-white/30">
                        <table class="w-full text-left">
                            <thead class="sticky top-0 z-10 bg-white/95 backdrop-blur-xl shadow-sm rounded-lg">
                                <tr>
                                    <th class="px-2 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest rounded-tl-lg align-top">
                                        <div class="mb-1 text-[9px]">Cust</div>
                                        <input type="text" data-cat="${cat}" data-shift="${shiftName}" data-key="Customer" value="${fCustVal}" oninput="updateGridFilter(this)" class="w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                    </th>
                                    <th class="px-2 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest align-top">
                                        <div class="mb-1 text-[9px]">Assy</div>
                                        <input type="text" data-cat="${cat}" data-shift="${shiftName}" data-key="Assy" value="${fAssyVal}" oninput="updateGridFilter(this)" class="w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                    </th>
                                    <th class="px-2 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest align-top w-[70px]">
                                        <div class="mb-1 text-[9px]">WP</div>
                                        <input type="text" data-cat="${cat}" data-shift="${shiftName}" data-key="WP" value="${fWpVal}" oninput="updateGridFilter(this)" class="w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                    </th>
                                    <th class="px-1 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest text-right align-top w-[40px]">
                                        <div class="mt-4 cursor-pointer group hover:text-primary-600 transition-colors flex justify-end items-center gap-1" onclick="toggleSort('CCT')">
                                            CCT <i data-lucide="arrow-up-down" class="w-3 h-3 text-slate-300 sort-icon-CCT"></i>
                                        </div>
                                    </th>
                                    <th class="px-1 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest text-right align-top w-[45px]">
                                        <div class="mt-4 cursor-pointer group hover:text-primary-600 transition-colors flex justify-end items-center gap-1" onclick="toggleSort('Qty')">
                                            Qty <i data-lucide="arrow-up-down" class="w-3 h-3 text-slate-300 sort-icon-Qty"></i>
                                        </div>
                                    </th>
                                    <th class="px-2 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest text-right align-top w-[60px]">
                                        <div class="mt-4 cursor-pointer group hover:text-primary-600 transition-colors flex justify-end items-center gap-1" onclick="toggleSort('Qty CCT')">
                                            Tot <i data-lucide="arrow-up-down" class="w-3 h-3 text-slate-300 sort-icon-Qty-CCT"></i>
                                        </div>
                                    </th>
                                    <th class="px-1.5 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest text-center w-[96px] align-top"><div class="mt-4">Aksi</div></th>
                                    <th class="px-1.5 py-1.5 text-[9px] font-black text-slate-400 uppercase tracking-widest w-[70px] rounded-tr-lg align-top"><div class="mt-4">Rmk</div></th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-white text-[10px] text-slate-600 font-bold">${trHtml}</tbody>
                        </table>
                    </div>
                </div>
            `;
        });

        gridHtml += `</div></div>`;
    });

    grid.innerHTML = gridHtml;

    ['CCT', 'Qty', 'Qty CCT'].forEach(col => {
        const className = `sort-icon-${col.replace(' ', '-')}`;
        document.querySelectorAll(`.${className}`).forEach(el => {
            if (currentSort.col === col) {
                el.setAttribute('data-lucide', currentSort.dir === 'desc' ? 'arrow-down-wide-narrow' : 'arrow-up-narrow-wide');
                el.classList.add('text-primary-600'); el.classList.remove('text-slate-300');
            } else {
                el.setAttribute('data-lucide', 'arrow-up-down');
                el.classList.remove('text-primary-600'); el.classList.add('text-slate-300');
            }
        });
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function toggleFinalShift(id) {
    const idx = processedResults.findIndex(r => r.id === id);
    if (idx > -1) {
        const row = processedResults[idx];
        row.Shift = row.Shift === 'A' ? 'B' : 'A';
        if (row.UserLocked && /^FIX SHIFT [AB]$/i.test(String(row.Remarks || '').trim())) {
            row.Remarks = `FIX SHIFT ${row.Shift}`;
        }
        row.MoveTimestamp = Date.now();
        pushHistory(); savePendingState(); renderWorkspaceDOM();
    }
}

function toggleLock(id) {
    const idx = processedResults.findIndex(r => r.id === id);
    if (idx > -1) {
        const row = processedResults[idx];
        row.UserLocked = !row.UserLocked;
        if (row.UserLocked && row.Shift) {
            row.FlexShift = false;
            row.Remarks = `FIX SHIFT ${row.Shift}`;
        } else if (!row.UserLocked && /^FIX SHIFT [AB]$/i.test(String(row.Remarks || '').trim())) {
            row.Remarks = '';
        }
        pushHistory(); savePendingState(); renderWorkspaceDOM();
    }
}

function toggleFlexAB(id) {
    const idx = processedResults.findIndex(r => r.id === id);
    if (idx > -1) {
        const row = processedResults[idx];
        row.FlexShift = !row.FlexShift;
        if (row.FlexShift) {
            row.UserLocked = false;
            row.Remarks = 'Bisa A/B';
        } else if (/^Bisa A\/B$/i.test(String(row.Remarks || '').trim())) {
            row.Remarks = '';
        }
        pushHistory(); savePendingState(); renderWorkspaceDOM();
    }
}

function updateRemarkLive(id, val) {
    const idx = processedResults.findIndex(r => r.id === id);
    if (idx > -1) {
        processedResults[idx].Remarks = val;
        savePendingState();
    }
}

function updateRemark(id, val) {
    const idx = processedResults.findIndex(r => r.id === id);
    if (idx > -1) {
        processedResults[idx].Remarks = val;
        pushHistory(); savePendingState();
    }
}

function toggleCategoryLock(cat) {
    categoryLocks[cat] = !categoryLocks[cat];
    pushHistory(); savePendingState(); renderWorkspaceDOM();
}

function showContextMenu(e, id) {
    e.preventDefault();
    contextMenuTargetId = id;
    const menu = document.getElementById('categoryContextMenu');
    menu.classList.remove('hidden');
    let x = e.clientX; let y = e.clientY;
    const rect = menu.getBoundingClientRect();
    if (y + rect.height > window.innerHeight) y = e.clientY - rect.height;
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 10;
    menu.style.top = `${y}px`; menu.style.left = `${x}px`;
}

function changeAssyCategory(newCat) {
    if (contextMenuTargetId !== null) {
        const idx = processedResults.findIndex(r => r.id === contextMenuTargetId);
        if (idx > -1) {
            processedResults[idx].ManualCategory = newCat;
            processedResults[idx].Category = newCat;
            pushHistory(); savePendingState(); buildFilterPanel(); renderWorkspaceDOM();
        }
    }
}

function openTeamMenu(e, rowId, category) {
    e.stopPropagation();
    const menu = document.getElementById('teamSelectorMenu');
    const options = document.getElementById('teamSelectorOptions');
    const row = processedResults.find(r => r.id === rowId);
    const currentShift = row ? row.Shift : null;
    let html = '';
    ['A', 'B'].forEach(s => {
        if (s !== currentShift) {
            html += `<button onclick="assignTeam(${rowId}, '${s}')" class="w-full text-left px-4 py-2.5 hover:bg-primary-50 hover:text-primary-600 text-slate-700 font-black text-[11px] transition-colors border-b border-primary-50 last:border-0 flex items-center gap-2 cursor-pointer"><i data-lucide="arrow-right-circle" class="w-3 h-3 text-slate-300"></i> Set ke Shift ${s}</button>`;
        }
    });
    options.innerHTML = html;
    menu.classList.remove('hidden');
    let x = e.clientX + 10; let y = e.clientY + 10;
    const rect = menu.getBoundingClientRect();
    if (y + rect.height > window.innerHeight) y = e.clientY - rect.height;
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 10;
    menu.style.top = `${y}px`; menu.style.left = `${x}px`;
    if (typeof lucide !== 'undefined') lucide.createIcons({ root: options });
}

function assignTeam(rowId, shiftName) {
    const idx = processedResults.findIndex(r => r.id === rowId);
    if (idx > -1) {
        const isFromPool = processedResults[idx].OriginalShift === null;
        processedResults[idx].Shift = shiftName;
        if (isFromPool) processedResults[idx].OriginalShift = shiftName;
        processedResults[idx].MoveTimestamp = Date.now();
        document.getElementById('teamSelectorMenu').classList.add('hidden');
        pushHistory(); savePendingState(); renderWorkspaceDOM();
    }
}

function unassignTeam(rowId) {
    const idx = processedResults.findIndex(r => r.id === rowId);
    if (idx > -1) {
        const row = processedResults[idx];
        row.Shift = null;
        row.OriginalShift = null;
        row.UserLocked = false;
        row.FlexShift = false;
        if (/^(FIX SHIFT [AB]|Bisa A\/B)$/i.test(String(row.Remarks || '').trim())) {
            row.Remarks = '';
        }
        row.MoveTimestamp = Date.now();
        pushHistory(); savePendingState(); renderWorkspaceDOM();
    }
}

document.addEventListener('click', e => {
    const menuTeam = document.getElementById('teamSelectorMenu');
    if (menuTeam && !menuTeam.contains(e.target)) menuTeam.classList.add('hidden');
    const menuCat = document.getElementById('categoryContextMenu');
    if (menuCat && !menuCat.contains(e.target)) menuCat.classList.add('hidden');
});

function copyToClipboard(text, btnElement) {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed'; textArea.style.left = '-999999px'; textArea.style.top = '-999999px';
    document.body.appendChild(textArea); textArea.focus(); textArea.select();
    try {
        document.execCommand('copy');
        if (btnElement) {
            const icon = btnElement.querySelector('i');
            if (icon) {
                const originalIcon = icon.getAttribute('data-lucide');
                const originalClasses = icon.className;
                icon.setAttribute('data-lucide', 'check');
                icon.className = 'w-3 h-3 text-emerald-500';
                if (typeof lucide !== 'undefined') lucide.createIcons({ root: btnElement });
                setTimeout(() => {
                    icon.setAttribute('data-lucide', originalIcon);
                    icon.className = originalClasses;
                    if (typeof lucide !== 'undefined') lucide.createIcons({ root: btnElement });
                }, 1200);
            }
        }
    } catch (err) {}
    document.body.removeChild(textArea);
}

// =====================================================================
// TAB SAVED RESULTS LOGIC
// =====================================================================
function setSavedFilter(cat) {
    currentSavedFilter = cat;
    const buttons = document.querySelectorAll('.saved-filter-btn');
    buttons.forEach(b => {
        b.classList.remove('active', 'bg-slate-700', 'text-white');
        b.classList.add('bg-white/60', 'text-slate-500');
    });
    const activeBtn = Array.from(buttons).find(b => b.innerText.includes(cat === 'ALL' ? 'Semua' : cat));
    if (activeBtn) {
        activeBtn.classList.remove('bg-white/60', 'text-slate-500');
        activeBtn.classList.add('active', 'bg-slate-700', 'text-white');
    }
    renderSavedTab();
}

function updateSavedGlobalSearch(el) {
    globalSavedSearchStr = el.value.toLowerCase();
    renderSavedTab();
}

function updateSavedGridFilter(el) {
    const key = el.getAttribute('data-key');
    savedGridFilters[key] = el.value.toLowerCase();
    const cursorStart = el.selectionStart; const cursorEnd = el.selectionEnd;
    renderSavedTab();
    requestAnimationFrame(() => {
        const newEl = document.querySelector(`.saved-input-filter[data-key="${key}"]`);
        if (newEl) { newEl.focus(); newEl.setSelectionRange(cursorStart, cursorEnd); }
    });
}

function renderSavedTab() {
    const container = document.getElementById('saved-results-container');
    if (!container) return;

    const targets = [
        { name: 'SMV (Gabungan Line 1 & 2)', match: ['SMV (Line 1)', 'SMV (Line 2)'], color: 'purple' },
        { name: 'REG (Line 1)', match: ['REG (Line 1)'], color: 'blue' },
        { name: 'REG (Line 2)', match: ['REG (Line 2)'], color: 'indigo' },
        { name: 'SMC (Line 1)', match: ['SMC (Line 1)'], color: 'emerald' },
        { name: 'SMC (Line 2)', match: ['SMC (Line 2)'], color: 'teal' }
    ];

    let html = '';
    let globalFilteredData = processedResults.filter(r => r.Shift !== null);

    if (globalSavedSearchStr) globalFilteredData = globalFilteredData.filter(r => (r.Assy || '').toLowerCase().includes(globalSavedSearchStr));
    if (savedGridFilters.Shift) globalFilteredData = globalFilteredData.filter(r => (r.Shift || '').toLowerCase().includes(savedGridFilters.Shift));
    if (savedGridFilters.Category) globalFilteredData = globalFilteredData.filter(r => (r.Category || '').toLowerCase().includes(savedGridFilters.Category));
    if (savedGridFilters.Customer) globalFilteredData = globalFilteredData.filter(r => (r.Customer || '').toLowerCase().includes(savedGridFilters.Customer));
    if (savedGridFilters.Assy) globalFilteredData = globalFilteredData.filter(r => (r.Assy || '').toLowerCase().includes(savedGridFilters.Assy));
    if (savedGridFilters.WP) globalFilteredData = globalFilteredData.filter(r => (r.WP || '').toLowerCase().includes(savedGridFilters.WP));

    let totalQty = 0; let totalCCT = 0;

    targets.forEach(t => {
        if (currentSavedFilter === 'SMV' && !t.name.includes('SMV')) return;
        if (currentSavedFilter !== 'ALL' && currentSavedFilter !== 'SMV' && currentSavedFilter !== t.match[0]) return;

        let data = globalFilteredData.filter(r => t.match.includes(r.Category));
        if (data.length === 0) return;

        data.sort((a, b) => a.Shift.localeCompare(b.Shift) || b['Qty CCT'] - a['Qty CCT']);

        totalQty += data.length;
        totalCCT += data.reduce((s, r) => s + (r['Qty CCT'] || 0), 0);

        let trs = data.map(r => `
            <tr class="border-b border-slate-100/50 hover:bg-white/60 transition-colors group">
                <td class="px-4 py-2 font-black text-center ${r.Shift === 'A' ? 'text-blue-600' : 'text-orange-600'} bg-white/50">${r.Shift}</td>
                <td class="px-4 py-2 font-bold text-slate-500"><span class="bg-slate-100 border border-slate-200 px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-wider">${r.Category}</span></td>
                <td class="px-4 py-2 font-bold text-slate-500">${r.Customer}</td>
                <td class="px-4 py-2 font-black text-slate-800 flex items-center gap-1 w-max">
                    ${r.Assy} <span class="text-[9px] text-primary-500 ml-1 font-black">${r.Lot || ''}</span>
                    <button onclick="copyToClipboard('${r.Assy}', this)" class="text-slate-400 hover:text-primary-600 bg-white border border-slate-200 p-0.5 rounded opacity-0 group-hover:opacity-100 transition-all shadow-sm cursor-pointer" title="Salin"><i data-lucide="copy" class="w-3 h-3"></i></button>
                </td>
                <td class="px-4 py-2 font-bold text-slate-500">${r.WP}</td>
                <td class="px-4 py-2 font-bold text-slate-400 text-right">${r.CCT}</td>
                <td class="px-4 py-2 font-black text-slate-600 text-right">${r.Qty}</td>
                <td class="px-4 py-2 font-black text-primary-600 text-right">${Math.round(r['Qty CCT']).toLocaleString('id-ID')}</td>
                <td class="px-4 py-2 text-[10px] text-slate-400 max-w-[150px] truncate" title="${r.Remarks || ''}">${r.Remarks || '-'}</td>
            </tr>
        `).join('');

        html += `
            <div class="glass-panel p-5 rounded-[2rem] mb-6 shadow-sm border border-white">
                <h4 class="font-black text-${t.color}-700 text-sm mb-4 flex items-center gap-2 uppercase tracking-widest border-b border-slate-200/60 pb-3"><i data-lucide="table"></i> ${t.name}</h4>
                <div class="overflow-x-auto bg-white/40 rounded-2xl border border-white shadow-inner custom-scrollbar">
                    <table class="w-full text-left text-[11px] whitespace-nowrap">
                        <thead class="bg-white/80 sticky top-0 text-slate-500 shadow-sm">
                            <tr>
                                <th class="px-3 py-2 align-top text-center w-[60px] rounded-tl-2xl">
                                    <div class="mb-1 text-[9px] tracking-widest uppercase">Shift</div>
                                    <input type="text" data-key="Shift" oninput="updateSavedGridFilter(this)" value="${savedGridFilters.Shift || ''}" class="saved-input-filter w-full text-[9px] p-1 border border-slate-200 rounded font-bold text-center" placeholder="A/B">
                                </th>
                                <th class="px-3 py-2 align-top w-[140px]">
                                    <div class="mb-1 text-[9px] tracking-widest uppercase">Kategori</div>
                                    <input type="text" data-key="Category" oninput="updateSavedGridFilter(this)" value="${savedGridFilters.Category || ''}" class="saved-input-filter w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                </th>
                                <th class="px-3 py-2 align-top w-[140px]">
                                    <div class="mb-1 text-[9px] tracking-widest uppercase">Customer</div>
                                    <input type="text" data-key="Customer" oninput="updateSavedGridFilter(this)" value="${savedGridFilters.Customer || ''}" class="saved-input-filter w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                </th>
                                <th class="px-3 py-2 align-top">
                                    <div class="mb-1 text-[9px] tracking-widest uppercase">Assy</div>
                                    <input type="text" data-key="Assy" oninput="updateSavedGridFilter(this)" value="${savedGridFilters.Assy || ''}" class="saved-input-filter w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                </th>
                                <th class="px-3 py-2 align-top w-[90px]">
                                    <div class="mb-1 text-[9px] tracking-widest uppercase">WP</div>
                                    <input type="text" data-key="WP" oninput="updateSavedGridFilter(this)" value="${savedGridFilters.WP || ''}" class="saved-input-filter w-full text-[9px] p-1 border border-slate-200 rounded font-bold" placeholder="Cari...">
                                </th>
                                <th class="px-3 py-2 align-top text-right w-[60px]">
                                    <div class="mt-4 text-[9px] tracking-widest uppercase">CCT</div>
                                </th>
                                <th class="px-3 py-2 align-top text-right w-[60px]">
                                    <div class="mt-4 text-[9px] tracking-widest uppercase">Qty</div>
                                </th>
                                <th class="px-3 py-2 align-top text-right w-[80px]">
                                    <div class="mt-4 text-[9px] tracking-widest uppercase">Tot CCT</div>
                                </th>
                                <th class="px-3 py-2 align-top rounded-tr-2xl">
                                    <div class="mt-4 text-[9px] tracking-widest uppercase">Remarks</div>
                                </th>
                            </tr>
                        </thead>
                        <tbody>${trs}</tbody>
                    </table>
                </div>
            </div>
        `;
    });

    const countSavedEl = document.getElementById('saved-total-count');
    const cctSavedEl = document.getElementById('saved-total-cct');
    if (countSavedEl) countSavedEl.innerText = totalQty.toLocaleString('id-ID');
    if (cctSavedEl) cctSavedEl.innerText = Math.round(totalCCT).toLocaleString('id-ID');

    if (html === '') html = `<div class="text-center py-24 text-slate-400 font-bold"><i data-lucide="inbox" class="w-16 h-16 mx-auto mb-4 opacity-50 text-slate-300"></i> Tidak ada data alokasi yang sesuai dengan filter.</div>`;

    container.innerHTML = html;
    if (typeof lucide !== 'undefined') lucide.createIcons({ root: container });
}

// =====================================================================
// EXPORT EXCEL STYLED (IDENTIK DENGAN REPORT DETAIL WIP OPEN + SUBTOTAL)
// =====================================================================
async function ensureExcelJsLoaded() {
    if (typeof window.ExcelJS !== 'undefined') return window.ExcelJS;
    await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
        script.onload = () => (typeof window.ExcelJS !== 'undefined' ? resolve() : reject(new Error('Library ExcelJS gagal dimuat.')));
        script.onerror = () => reject(new Error('Tidak dapat memuat library ExcelJS untuk ekspor berformat. Periksa koneksi internet.'));
        document.head.appendChild(script);
    });
    return window.ExcelJS;
}

async function exportAllCategories() {
    if (processedResults.filter(r => r.Shift !== null).length === 0) {
        return showMsg('Kosong', 'Tidak ada data teralokasi.', 'info');
    }

    try {
        const ExcelJS = await ensureExcelJsLoaded();
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Pembagi Assy Terpadu';
        workbook.created = new Date();
        workbook.calcProperties.fullCalcOnLoad = true;

        const exportSheets = [
            { sheetName: 'SMV', match: ['SMV (Line 1)', 'SMV (Line 2)'] },
            { sheetName: 'REG (Line 1)', match: ['REG (Line 1)'] },
            { sheetName: 'REG (Line 2)', match: ['REG (Line 2)'] },
            { sheetName: 'SMC (Line 1)', match: ['SMC (Line 1)'] },
            { sheetName: 'SMC (Line 2)', match: ['SMC (Line 2)'] }
        ];

        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const monthNamesID = [
            'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
            'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
        ];
        const printedStr = `Printed : ${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} - ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} | 0101120070001230137`;

        const wpPrefix = (document.getElementById('paramWPAwal')?.value || '').trim().toUpperCase();
        const wpSuffix = (document.getElementById('paramWPAkhir')?.value || '').trim().toUpperCase();
        const wpFilterDisplay = (wpPrefix || wpSuffix) ? `${wpPrefix || '*'}..${wpSuffix || '*'}` : '-All-';

        const thinBorder = {
            top: { style: 'thin', color: { argb: 'FF000000' } },
            left: { style: 'thin', color: { argb: 'FF000000' } },
            bottom: { style: 'thin', color: { argb: 'FF000000' } },
            right: { style: 'thin', color: { argb: 'FF000000' } }
        };

        const baseFont = { name: 'Calibri', size: 11, color: { argb: 'FF000000' } };
        const boldFont = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
        const titleFont = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF000000' } };

        const fillHeaderMain = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4BD2FE' } };
        const fillHeaderShift = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF00B0F0' } };
        const fillSummaryCct = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC4D79B' } };
        const fillShiftYellow = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
        const fillShiftGreen = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } };

        const headers = ['NO', 'CUSTOMER', 'ASSY', 'CCT', 'PERIODE', 'WP', 'QTY', 'PP', 'QTY CCT', 'PP CCT', 'SHIFT', 'NOTE'];
        const colWidths = [6.8, 25, 22.5, 6.8, 9.8, 8.2, 10.5, 9.5, 10.5, 9.5, 8.5, 8.5];

        let sheetsAdded = 0;

        exportSheets.forEach(group => {
            if (currentWorkspaceFilter !== 'ALL' && !group.match.includes(currentWorkspaceFilter)) return;

            const catData = processedResults.filter(r => group.match.includes(r.Category) && r.Shift !== null);
            if (catData.length === 0) return;

            const sortedData = [...catData].sort((a, b) => {
                const noA = parseFloat(a.NO) || a.id;
                const noB = parseFloat(b.NO) || b.id;
                return noA - noB;
            });

            let totalQtyPcs = 0;
            let totalPpPcs = 0;
            let totalQtyCct = 0;
            let totalPpCct = 0;
            let minPeriode = '202606';
            let maxPeriode = '202612';

            const periodes = sortedData.map(r => String(r.Periode || '').trim()).filter(Boolean).sort();
            if (periodes.length > 0) {
                minPeriode = periodes[0];
                maxPeriode = periodes[periodes.length - 1];
            }

            const safeName = group.sheetName.replace(/[/\\?*\[\]]/g, '-').substring(0, 31);
            const ws = workbook.addWorksheet(safeName, {
                views: [{ state: 'frozen', ySplit: 8, showGridLines: true }]
            });

            ws.columns = colWidths.map(w => ({ width: w }));

            // Row heights untuk blok header atas (Baris 1 - 8)
            ws.getRow(1).height = 22.5;
            ws.getRow(2).height = 15.75;
            ws.getRow(3).height = 15.75;
            ws.getRow(4).height = 15.75;
            ws.getRow(5).height = 15.75;
            ws.getRow(6).height = 16.5;
            ws.getRow(7).height = 16.5;
            ws.getRow(8).height = 19.5;

            // Row 1: Judul Utama (Center di atas area A1:H1 agar sejajar dengan screenshot)
            ws.mergeCells('A1:H1');
            const titleCell = ws.getCell('A1');
            titleCell.value = 'Report Detail WIP (Open)';
            titleCell.font = titleFont;
            titleCell.alignment = { horizontal: 'center', vertical: 'middle' };

            // Row 2 - 5: Info Metadata Laporan
            const setMeta = (addr, val) => {
                const cell = ws.getCell(addr);
                cell.value = val;
                cell.font = baseFont;
                cell.alignment = { horizontal: 'left', vertical: 'middle' };
            };
            setMeta('A2', `Periode : ${minPeriode} to ${maxPeriode}`);
            setMeta('D2', `WP : ${wpFilterDisplay}`);
            setMeta('A3', 'Line : -ALL-');
            setMeta('D3', 'Assy : -ALL-');
            setMeta('A4', 'Customer : -ALL-');
            setMeta('A5', printedStr);

            // Row 8: Header Tabel Utama (A8:L8)
            headers.forEach((label, idx) => {
                const colNum = idx + 1;
                const cell = ws.getCell(8, colNum);
                cell.value = label;
                cell.font = boldFont;
                cell.fill = colNum >= 11 ? fillHeaderShift : fillHeaderMain;
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = thinBorder;
            });

            // Baris Data (Mulai baris 9)
            const firstDataRow = 9;
            sortedData.forEach((row, idx) => {
                const r = firstDataRow + idx;
                const excelRow = ws.getRow(r);
                excelRow.height = 15;

                const noVal = row.NO !== undefined && row.NO !== '' && !isNaN(Number(row.NO))
                    ? Number(row.NO)
                    : (row.NO !== undefined && row.NO !== '' ? String(row.NO) : idx + 1);
                const cctNum = parseNumberSafe(row.CCT);
                const qtyNum = parseNumberSafe(row.Qty);
                const ppNum = row.PP !== undefined && row.PP !== '' ? parseNumberSafe(row.PP) : qtyNum;
                const qtyCctVal = Math.round(cctNum * qtyNum * 100) / 100;
                const ppCctVal = Math.round(cctNum * ppNum * 100) / 100;

                totalQtyPcs += qtyNum;
                totalPpPcs += ppNum;
                totalQtyCct += qtyCctVal;
                totalPpCct += ppCctVal;

                const periodeRaw = String(row.Periode || '202612').trim();
                const periodeVal = /^\d+$/.test(periodeRaw) ? Number(periodeRaw) : periodeRaw;
                const assyDisplay = row.Lot ? `${row.Assy} (Lot ${row.Lot})` : (row.Assy || '');
                const finalShift = row.Shift || '';
                const hasMoved = row.OriginalShift && row.OriginalShift !== row.Shift;
                const noteVal = hasMoved
                    ? (row.Remarks ? `${row.OriginalShift} (${row.Remarks})` : row.OriginalShift)
                    : (row.Remarks || '');

                const rowValues = [
                    noVal,
                    row.Customer || '',
                    assyDisplay,
                    cctNum,
                    periodeVal,
                    row.WP || '',
                    qtyNum,
                    ppNum,
                    { formula: `D${r}*G${r}`, result: qtyCctVal },
                    { formula: `D${r}*H${r}`, result: ppCctVal },
                    finalShift,
                    noteVal
                ];

                rowValues.forEach((val, cIdx) => {
                    const colNum = cIdx + 1;
                    const cell = ws.getCell(r, colNum);
                    cell.value = val;
                    cell.font = baseFont;
                    cell.border = thinBorder;

                    if (colNum === 1) {
                        cell.alignment = { horizontal: 'left', vertical: 'middle' };
                        cell.numFmt = '0';
                    } else if (colNum >= 7 && colNum <= 10) {
                        cell.alignment = { horizontal: 'right', vertical: 'middle' };
                        cell.numFmt = '#,##0';
                    } else {
                        cell.alignment = { horizontal: 'center', vertical: 'middle' };
                        if (colNum === 4 || colNum === 5) cell.numFmt = '0';
                    }

                    // Warna kolom SHIFT (Col K = 11): Hijau (#92D050) bila terkunci, Kuning (#FFFF00) standar
                    if (colNum === 11 && finalShift) {
                        cell.fill = row.UserLocked ? fillShiftGreen : fillShiftYellow;
                    }
                });
            });

            const lastDataRow = firstDataRow + sortedData.length - 1;

            // Row 5: Target Beban per Shift (G5 = G6/2, H5 = H6/2) — dinamis ikut filter SUBTOTAL!
            const cellG5 = ws.getCell('G5');
            cellG5.value = { formula: 'G6/2', result: totalQtyCct / 2 };
            cellG5.font = baseFont;
            cellG5.numFmt = '#,##0';
            cellG5.alignment = { horizontal: 'right', vertical: 'middle' };

            const cellH5 = ws.getCell('H5');
            cellH5.value = { formula: 'H6/2', result: totalPpCct / 2 };
            cellH5.font = baseFont;
            cellH5.numFmt = '#,##0';
            cellH5.alignment = { horizontal: 'right', vertical: 'middle' };

            // Row 6: Baris Subtotal CCT (Shaded Hijau Zaitun #C4D79B pada F6:H6)
            const cellF6 = ws.getCell('F6');
            cellF6.value = 'CCT';
            cellF6.font = boldFont;
            cellF6.fill = fillSummaryCct;
            cellF6.alignment = { horizontal: 'center', vertical: 'middle' };

            const cellG6 = ws.getCell('G6');
            cellG6.value = { formula: `SUBTOTAL(9,I${firstDataRow}:I${lastDataRow})`, result: totalQtyCct };
            cellG6.font = boldFont;
            cellG6.fill = fillSummaryCct;
            cellG6.numFmt = '#,##0';
            cellG6.alignment = { horizontal: 'right', vertical: 'middle' };

            const cellH6 = ws.getCell('H6');
            cellH6.value = { formula: `SUBTOTAL(9,J${firstDataRow}:J${lastDataRow})`, result: totalPpCct };
            cellH6.font = boldFont;
            cellH6.fill = fillSummaryCct;
            cellH6.numFmt = '#,##0';
            cellH6.alignment = { horizontal: 'right', vertical: 'middle' };

            // Row 7: Baris Subtotal PCS (F7:H7)
            const cellF7 = ws.getCell('F7');
            cellF7.value = 'PCS';
            cellF7.font = boldFont;
            cellF7.alignment = { horizontal: 'center', vertical: 'middle' };

            const cellG7 = ws.getCell('G7');
            cellG7.value = { formula: `SUBTOTAL(9,G${firstDataRow}:G${lastDataRow})`, result: totalQtyPcs };
            cellG7.font = boldFont;
            cellG7.numFmt = '#,##0';
            cellG7.alignment = { horizontal: 'right', vertical: 'middle' };

            const cellH7 = ws.getCell('H7');
            cellH7.value = { formula: `SUBTOTAL(9,H${firstDataRow}:H${lastDataRow})`, result: totalPpPcs };
            cellH7.font = boldFont;
            cellH7.numFmt = '#,##0';
            cellH7.alignment = { horizontal: 'right', vertical: 'middle' };

            // AutoFilter pada Header Baris 8 (A8:L{lastDataRow})
            ws.autoFilter = {
                from: { row: 8, column: 1 },
                to: { row: lastDataRow, column: 12 }
            };

            sheetsAdded++;
        });

        if (sheetsAdded === 0) {
            return showMsg('Kosong', 'Tidak ada data teralokasi pada kategori yang dipilih.', 'info');
        }

        const buffer = await workbook.xlsx.writeBuffer();
        const blob = new Blob([buffer], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        });
        const fileName = `Report_WIP_Detail. ${pad(now.getDate())}_${monthNamesID[now.getMonth()]}_${now.getFullYear()} (${pad(now.getHours())}.${pad(now.getMinutes())}).xlsx`;

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
        console.error('Export Excel error:', err);
        showMsg('Error', err && err.message ? err.message : 'Gagal mengekspor data Excel.', 'error');
    }
}

// =====================================================================
// PECAH LOT ASSY
// =====================================================================
function splitAssy(id) {
    const targetIdx = processedResults.findIndex(r => r.id === id);
    if (targetIdx === -1) return;

    const row = processedResults[targetIdx];
    const currentQty = parseInt(row.Qty) || 0;
    const cctPerUnit = parseFloat(row.CCT) || 0;

    if (currentQty <= 50) {
        Swal.fire({
            icon: 'error', title: 'Tidak Valid', text: 'Kuantitas harus di atas 50 untuk dipecah.',
            heightAuto: false, customClass: { popup: 'rounded-2xl border border-white bg-white/95 backdrop-blur-xl shadow-2xl' }
        });
        return;
    }

    let splits = []; let sisa = currentQty;

    const renderSplitUI = () => {
        const sisaEl = document.getElementById('swal-sisa-qty');
        if (sisaEl) sisaEl.innerText = sisa;
        const listEl = document.getElementById('split-list-container');
        if (listEl) {
            if (splits.length === 0) listEl.innerHTML = `<span class="text-slate-400 italic text-xs mt-1 font-bold">Belum ada pecahan...</span>`;
            else {
                listEl.innerHTML = splits.map((s, i) => `<span class="bg-primary-50 border border-primary-200 text-primary-700 px-3 py-1.5 rounded-xl text-[11px] font-black shadow-sm flex items-center gap-1 animate-fade-in"><i data-lucide="package" class="w-3.5 h-3.5"></i> Lot ${String.fromCharCode(65 + i)}: ${s}</span>`).join('');
                if (typeof lucide !== 'undefined') lucide.createIcons({ root: listEl });
            }
        }
    };

    const addSplit = (val) => {
        if (sisa <= 0) return;
        let toAdd = val > sisa ? sisa : val;
        if (toAdd > 0) { splits.push(toAdd); sisa -= toAdd; renderSplitUI(); }
    };

    Swal.fire({
        title: `<div class="text-xl font-black text-slate-800">Pecah Lot Assy</div><div class="text-sm font-bold text-primary-500 mt-1">${row.Assy}</div>`,
        html: `
            <div class="text-sm text-slate-500 mb-5 flex justify-center gap-6 bg-slate-50 py-3 rounded-2xl border border-slate-100 shadow-inner">
                <div class="flex flex-col items-center"><span class="text-[9px] uppercase tracking-widest font-bold text-slate-400 mb-0.5">Total Qty</span><span class="font-black text-slate-800 text-xl">${currentQty}</span></div>
                <div class="w-px bg-slate-200"></div>
                <div class="flex flex-col items-center"><span class="text-[9px] uppercase tracking-widest font-bold text-slate-400 mb-0.5">CCT/Unit</span><span class="font-black text-slate-800 text-xl">${cctPerUnit}</span></div>
                <div class="w-px bg-slate-200"></div>
                <div class="flex flex-col items-center"><span class="text-[9px] uppercase tracking-widest font-bold text-primary-400 mb-0.5">Sisa Qty</span><span id="swal-sisa-qty" class="font-black text-primary-600 text-xl">${sisa}</span></div>
            </div>

            <div class="flex gap-2 mb-3">
                <button id="btn-add-50" class="flex-1 py-2 bg-white text-primary-600 font-black rounded-xl border border-primary-200 hover:bg-primary-50 shadow-sm transition-all text-xs active:scale-95 cursor-pointer">+ 50</button>
                <button id="btn-add-60" class="flex-1 py-2 bg-white text-primary-600 font-black rounded-xl border border-primary-200 hover:bg-primary-50 shadow-sm transition-all text-xs active:scale-95 cursor-pointer">+ 60</button>
                <button id="btn-add-100" class="flex-1 py-2 bg-white text-primary-600 font-black rounded-xl border border-primary-200 hover:bg-primary-50 shadow-sm transition-all text-xs active:scale-95 cursor-pointer">+ 100</button>
            </div>

            <div class="flex gap-2 mb-4">
                <input type="number" id="manual-split-input" class="flex-1 px-4 py-2 border-2 border-slate-100 rounded-xl focus:border-primary-400 focus:bg-white bg-slate-50 outline-none font-black text-slate-700 text-sm shadow-inner transition-colors" placeholder="Angka Kustom...">
                <button id="btn-add-custom" class="px-5 bg-slate-700 hover:bg-slate-800 text-white font-black rounded-xl shadow-md transition-all text-xs flex items-center gap-1.5 active:scale-95 cursor-pointer"><i data-lucide="plus" class="w-3.5 h-3.5"></i> Tambah</button>
                <button id="btn-reset-split" class="px-3 bg-rose-50 text-rose-500 hover:bg-rose-100 font-black rounded-xl border border-rose-100 shadow-sm transition-all text-xs flex items-center justify-center active:scale-95 cursor-pointer" title="Reset Pemecahan"><i data-lucide="rotate-ccw" class="w-4 h-4"></i></button>
            </div>

            <div id="split-list-container" class="flex flex-wrap gap-2 justify-center p-4 border-2 border-dashed border-slate-200 rounded-2xl bg-slate-50/50 min-h-[75px] items-center">
                <span class="text-slate-400 italic text-xs mt-1 font-bold">Belum ada pecahan...</span>
            </div>
        `,
        showCancelButton: true, confirmButtonColor: 'var(--color-primary-500)', confirmButtonText: 'Eksekusi Pecah', cancelButtonText: 'Batal',
        width: '450px', heightAuto: false, customClass: { popup: 'rounded-[2rem] border border-white bg-white/95 backdrop-blur-xl shadow-2xl' },
        didOpen: () => {
            if (typeof lucide !== 'undefined') lucide.createIcons();
            document.getElementById('btn-add-50').addEventListener('click', () => addSplit(50));
            document.getElementById('btn-add-60').addEventListener('click', () => addSplit(60));
            document.getElementById('btn-add-100').addEventListener('click', () => addSplit(100));
            document.getElementById('btn-add-custom').addEventListener('click', () => {
                let val = parseInt(document.getElementById('manual-split-input').value);
                if (val && val > 0) { addSplit(val); document.getElementById('manual-split-input').value = ''; }
            });
            document.getElementById('btn-reset-split').addEventListener('click', () => { splits = []; sisa = currentQty; renderSplitUI(); });
        },
        preConfirm: () => {
            if (splits.length === 0) { Swal.showValidationMessage('Silakan masukkan minimal 1 angka pemecahan!'); return false; }
            return splits;
        }
    }).then((result) => {
        if (result.isConfirmed) {
            const chosenSplits = result.value;
            const currentSisa = currentQty - chosenSplits.reduce((a, b) => a + b, 0);
            let finalSplits = [...chosenSplits];
            if (currentSisa > 0) finalSplits.push(currentSisa);
            if (finalSplits.length <= 1) return;

            let baseLot = row.Lot ? row.Lot : '';
            let startingCharCode = baseLot ? baseLot.charCodeAt(0) : 65;

            row.Qty = finalSplits[0];
            row.PP = finalSplits[0];
            row.Lot = String.fromCharCode(startingCharCode);
            row['Qty CCT'] = Math.round((finalSplits[0] * cctPerUnit) * 100) / 100;
            row['PP CCT'] = row['Qty CCT'];
            row.MoveTimestamp = Date.now();

            let rowsToInsert = [];
            let previousShift = row.Shift || null;

            for (let i = 1; i < finalSplits.length; i++) {
                let newRow = JSON.parse(JSON.stringify(row));
                newRow.id = Date.now() + i;
                newRow.Qty = finalSplits[i];
                newRow.PP = finalSplits[i];
                newRow.Lot = String.fromCharCode(startingCharCode + i);
                newRow['Qty CCT'] = Math.round((finalSplits[i] * cctPerUnit) * 100) / 100;
                newRow['PP CCT'] = newRow['Qty CCT'];
                newRow.Shift = previousShift === null ? null : (previousShift === 'A' ? 'B' : 'A');
                previousShift = newRow.Shift;
                newRow.UserLocked = false; newRow.Remarks = '';
                newRow.MoveTimestamp = Date.now() + i;
                rowsToInsert.push(newRow);
            }

            processedResults.splice(targetIdx + 1, 0, ...rowsToInsert);
            pushHistory(); savePendingState(); renderWorkspaceDOM();
            Swal.fire({
                toast: true, position: 'top-end', icon: 'success',
                title: 'Lot Berhasil Dipecah!', showConfirmButton: false, timer: 2000,
                customClass: { popup: 'rounded-2xl border border-white bg-white/90 backdrop-blur-xl shadow-xl' }
            });
        }
    });
}
