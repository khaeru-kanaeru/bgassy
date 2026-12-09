/**
 * =====================================================================
 * KONFIGURASI LINK GOOGLE SHEETS & PENGATURAN APLIKASI (config.js)
 * =====================================================================
 * Anda bisa langsung menempelkan URL Google Sheets biasa
 * (https://docs.google.com/spreadsheets/d/.../edit)
 * ATAU URL Deployment Google Apps Script (.../exec).
 *
 * Pastikan izin berbagi Google Sheets diset ke:
 * "Siapa saja yang memiliki link" (Viewer).
 */

window.APP_CONFIG = {
    // 1. Link Google Sheets untuk Control OS (REG / SMC)
    WEB_APP_URL_REG: "https://docs.google.com/spreadsheets/d/1uYQkqVrL9Im6JVzHhWkBs-jnXSfDEXteBpWPJPMrjlI/edit?gid=1364100244#gid=1364100244",

    // 2. Link Google Sheets untuk Control OS (SMV)
    WEB_APP_URL_SMV: "https://docs.google.com/spreadsheets/d/158D655IIcnJ825tb9edI2BfUrUK2QPvz0g77HYgDVaw/edit?gid=409493466#gid=409493466",

    // Fallback proxy server (hanya dipakai jika koneksi langsung browser -> Google Sheets terblokir)
    SYNC_PROXY_ENDPOINT: "/api/sync-sheets",

    // Daftar Customer yang masuk Line 1
    LINE_1_CUSTOMERS: ['HITACHI', 'GIKEN', 'SAKAI', 'GAC', 'KATO', 'SUMITOMO', 'TCM'],

    // Kategori pembagian Line
    CATEGORIES: [
        'SMV (Line 1)',
        'SMV (Line 2)',
        'REG (Line 1)',
        'REG (Line 2)',
        'SMC (Line 1)',
        'SMC (Line 2)'
    ]
};
