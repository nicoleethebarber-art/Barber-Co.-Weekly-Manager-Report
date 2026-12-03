/**
 * Barber & Co. Weekly Manager Report — backend (Google Apps Script Web App)
 * ---------------------------------------------------------------------------
 * Responsibilities on each submission:
 *   1. Anti-spam: honeypot + lightweight rate limiting (no manager login).
 *   2. Duplicate-safe: idempotent by submissionId (prevents double sends).
 *   3. Validate + sanitize all input server-side.
 *   4. Save supporting files to a PRIVATE Drive folder (never public).
 *   5. Store the submission in a Google Sheet (incl. email-delivery status).
 *   6. Build a PDF copy of the report.
 *   7. Email the full report to the office; confirm delivery in the response.
 *   8. Send the manager a confirmation copy (if they gave an email).
 *   9. On email failure: keep the data, report emailDelivered:false, allow retry.
 *
 * NO credentials live in this file. All configuration is read from
 * Script Properties (Project Settings ▸ Script Properties). Email is sent
 * through the authorizing Google account (Gmail/Workspace) via MailApp —
 * there is no API key or SMTP password to store. See README.md.
 */

// ---- Configuration keys (Script Properties) --------------------------------
var DEFAULTS = {
  OFFICE_EMAIL: 'info@barberandco.miami',
  AREA_EMAIL: 'barberandco@barberandco.miami', // area manager check-ins go here
  ORDER_EMAIL: 'Khrismarie1992@gmail.com',      // order lists (product + supply) also go here
  ADMIN_EMAIL: '',            // security alerts (falls back to OFFICE_EMAIL)
  DRIVE_FOLDER_ID: '',        // PRIVATE staging parent (auto-created if blank)
  OFFICIAL_FOLDER_ID: '',     // official MER folder — files land here only after APPROVAL
  SHEET_ID: '',               // spreadsheet to log to (uses bound/active or auto-created if blank)
  RATE_LIMIT_PER_MIN: '15',   // global submissions per minute (bot guard)
  SEND_CONFIRMATION: 'true',  // email the manager a confirmation copy
  MAX_EMAIL_ATTACH_MB: '20',  // if attachments exceed this, send Drive links instead
  // Web app /exec URL, used to build approve/reject links. Apps Script cannot
  // always report its own URL, so keep it here; update it if you ever create a
  // NEW deployment (editing an existing deployment keeps the same URL).
  WEB_APP_URL: 'https://script.google.com/macros/s/AKfycbwiFsWO-VU25vyCEoXvUq7XX36Hwkoxt5I1TXkRthwEexMhm3Td--KQs3Xct_kOAsY4/exec',

  // ---- Access control & upload protection ----
  REQUIRE_ACCESS_CODE: 'true',   // managers must enter their 6-digit code
  MAX_REPORTS_PER_HOUR: '12',       // per manager (catching up on a backlog is normal)
  MAX_REPORTS_PER_HOUR_ADMIN: '40', // admins file for every location, so a much higher cap
  MAX_FILES: '20',               // attachments per report
  MAX_FILE_MB: '10',             // per file
  MAX_TOTAL_MB: '50',            // all attachments combined
  MAX_CODE_ATTEMPTS: '5'         // wrong codes before temporary lockout
};

// Only these formats are accepted. Everything else is rejected outright.
var ALLOWED_EXT = ['pdf', 'jpg', 'jpeg', 'png', 'heic'];
var ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/heic', 'image/heif'];
var BLOCKED_EXT = ['exe', 'dmg', 'app', 'bat', 'cmd', 'com', 'js', 'jse', 'vbs', 'scr', 'msi', 'zip', 'rar', '7z', 'tar', 'gz',
  'docm', 'xlsm', 'pptm', 'dotm', 'xlam', 'jar', 'sh', 'ps1', 'apk', 'deb', 'pkg'];

// Submission lifecycle statuses.
var STATUS = {
  RECEIVED: 'SUBMISSION RECEIVED',
  SCREENING: 'SECURITY SCREENING',
  QUARANTINED: 'QUARANTINED',
  PENDING: 'PENDING REVIEW',
  CHANGES: 'CHANGES REQUESTED',
  REJECTED: 'REJECTED',
  APPROVED: 'APPROVED',
  UPLOAD_PENDING: 'DRIVE UPLOAD PENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'EXECUTION FAILED'
};

function cfg(key) {
  var v = PropertiesService.getScriptProperties().getProperty(key);
  return (v === null || v === undefined || v === '') ? DEFAULTS[key] : v;
}

// ===========================================================================
// AUTHORIZED MANAGER REGISTRY  (private tab: "Authorized Managers")
// ===========================================================================
var MGR_HEADERS = ['Manager Name', 'Access Code', 'Assigned Location', 'Role', 'Status', 'Email (optional)', 'Notes'];

/** Creates the registry on first run, seeded with the four managers. */
function ensureManagerSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Authorized Managers');
  if (sh) return sh;
  sh = ss.insertSheet('Authorized Managers');
  sh.appendRow(MGR_HEADERS);
  sh.getRange(1, 1, 1, MGR_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  // Assigned Location: exact location name, or ALL. Role: Admin may approve reports.
  [['Nicole', '481902', 'ALL', 'Admin', 'Active', '', 'Administrator — all locations'],
   ['Dario', '730514', 'ALL', 'Admin', 'Active', '', 'Owner — all locations (manages Pinecrest)'],
   ['Krystal', '619473', 'ALL', 'Admin', 'Active', '', 'Area manager — all locations'],
   ['Juan', '265837', 'Miami / Edgewater', 'Manager', 'Active', '', 'Edgewater manager']].forEach(function (r) { sh.appendRow(r); });
  sh.getRange(2, 2, 4, 1).setNumberFormat('@'); // keep leading zeros
  return sh;
}

/** Look up a manager by access code. Returns null when unknown/inactive. */
function lookupByCode_(code) {
  code = String(code == null ? '' : code).replace(/[^0-9]/g, '');
  if (!code) return null;
  var sh = ensureManagerSheet_();
  if (sh.getLastRow() < 2) return null;
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, MGR_HEADERS.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    var rowCode = String(rows[i][1]).replace(/[^0-9]/g, '');
    if (rowCode && rowCode === code) {
      var status = String(rows[i][4] || '').trim().toLowerCase();
      if (status && status !== 'active') return { inactive: true, name: clean_(rows[i][0], 80) };
      var loc = clean_(rows[i][2], 80);
      return {
        name: clean_(rows[i][0], 80),
        location: (loc.toUpperCase() === 'ALL') ? '' : loc,   // '' = any location
        isAdmin: String(rows[i][3] || '').trim().toLowerCase() === 'admin',
        email: clean_(rows[i][5], 120),
        row: i + 2
      };
    }
  }
  return null;
}

/** Per-code lockout after repeated wrong codes. */
function codeAttemptBlocked_(fingerprint) {
  var cache = CacheService.getScriptCache();
  var n = parseInt(cache.get('att_' + fingerprint) || '0', 10);
  return n >= parseInt(cfg('MAX_CODE_ATTEMPTS'), 10);
}
function noteBadCode_(fingerprint) {
  var cache = CacheService.getScriptCache();
  var key = 'att_' + fingerprint;
  var n = parseInt(cache.get(key) || '0', 10) + 1;
  cache.put(key, String(n), 1800); // 30-minute lockout window
  return n;
}
function clearBadCodes_(fingerprint) { CacheService.getScriptCache().remove('att_' + fingerprint); }

// ---- Session token (so the code isn't re-sent with every request) ----------
function tokenSecret_() {
  var p = PropertiesService.getScriptProperties();
  var s = p.getProperty('TOKEN_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('TOKEN_SECRET', s); }
  return s;
}
function makeToken_(mgr) {
  var payload = [mgr.name, mgr.location || '', String(Date.now() + 12 * 3600 * 1000)].join('|');
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, tokenSecret_()));
  return Utilities.base64EncodeWebSafe(payload) + '.' + sig;
}
function readToken_(token) {
  try {
    var parts = String(token).split('.');
    if (parts.length !== 2) return null;
    var payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
    var expect = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, tokenSecret_()));
    if (expect !== parts[1]) return null;
    var f = payload.split('|');
    if (parseInt(f[2], 10) < Date.now()) return null;
    return { name: f[0], location: f[1] };
  } catch (e) { return null; }
}

// ===========================================================================
// ENTRY POINTS
// ===========================================================================
function doGet(e) {
  var p = (e && e.parameter) || {};
  // One-click approve / reject straight from the notification email.
  if (p.a === 'approve' || p.a === 'reject') return handleDecision_(p);
  return json({ status: 'ok', service: 'Barber & Co. Weekly Manager Report', version: 'v14 — shop checks & Spark receipts' });
}

// ---- Signed approval links -------------------------------------------------
function decisionSig_(ref, action) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(action + '|' + ref, tokenSecret_())).slice(0, 32);
}
/** Web app base URL: the configured one first, then whatever Apps Script reports. */
function webAppUrl_() {
  var u = clean_(cfg('WEB_APP_URL'), 300);
  if (u && /\/exec\s*$/.test(u)) return u;
  try {
    var s = ScriptApp.getService().getUrl();
    if (s) return s;
  } catch (err) { /* not always available */ }
  return u || '';
}

function decisionUrl_(ref, action) {
  var base = webAppUrl_();
  if (!base) return '';
  return base + '?a=' + action + '&ref=' + encodeURIComponent(ref) + '&s=' + encodeURIComponent(decisionSig_(ref, action));
}

/** Handles an approve/reject click. Signature-protected, so links can't be guessed. */
function handleDecision_(p) {
  var ref = clean_(p.ref, 40);
  var action = p.a === 'approve' ? 'approve' : 'reject';
  if (!ref || p.s !== decisionSig_(ref, action)) {
    return decisionPage_('Link not valid', 'This approval link is not valid or has been altered. Please approve from the spreadsheet instead.', false);
  }
  try {
    if (action === 'reject') {
      setReviewStatus_(ref, STATUS.REJECTED);
      audit_('REJECTED', { ref: ref, status: STATUS.REJECTED, detail: 'Rejected via email link' });
      return decisionPage_('Report rejected', ref + ' was marked REJECTED. Nothing was filed to the official Drive folder.', true);
    }
    if (action === 'approve' && getReviewStatus_(ref) === STATUS.COMPLETED) {
      return decisionPage_('Already filed', ref + ' was already approved and filed to the official Drive folder. Nothing was saved twice.', true);
    }
    setReviewStatus_(ref, STATUS.APPROVED);
    audit_('APPROVED', { ref: ref, status: STATUS.APPROVED, detail: 'Approved via email link' });
    var result = fileApproved_(ref);
    return decisionPage_('Report approved', ref + ' was approved. ' + result, true);
  } catch (err) {
    logError_(err);
    return decisionPage_('Something went wrong', 'The decision could not be completed. Please try from the spreadsheet.', false);
  }
}

function decisionPage_(title, message, good) {
  var color = good ? '#1f8a4c' : '#a3271a';
  return HtmlService.createHtmlOutput(
    '<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:520px;margin:60px auto;text-align:center;padding:0 20px">' +
    '<div style="font-family:Georgia,serif;font-size:30px;font-weight:800;letter-spacing:1px">BARBER &amp; CO</div>' +
    '<div style="color:#b8912a;font-style:italic;font-size:20px;margin-bottom:24px">Miami</div>' +
    '<div style="font-size:46px">' + (good ? '&#9989;' : '&#9888;&#65039;') + '</div>' +
    '<h2 style="color:' + color + ';margin:10px 0 8px">' + esc_(title) + '</h2>' +
    '<p style="color:#555;font-size:15px;line-height:1.5">' + esc_(message) + '</p>' +
    '</div>').setTitle(title);
}

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);

    // 1) Honeypot — a filled hidden field means a bot. Pretend success.
    if (data.hp) return json({ status: 'success', ref: 'IGNORED', emailDelivered: true });

    // 2) Rate limit
    if (isRateLimited_()) return json({ status: 'error', message: 'Too many submissions right now. Please wait a moment and try again.' });

    // 2a) ACCESS CODE VERIFICATION (action=verify) — unlocks the form.
    if (data.action === 'verify') return handleVerify_(data);

    // 2b) Every submission must carry a valid session token or access code.
    var auth = authorize_(data);
    if (!auth.ok) {
      audit_('SUBMISSION BLOCKED', { verification: 'FAILED', detail: auth.message, status: STATUS.REJECTED });
      return json({ status: 'error', message: auth.message });
    }
    var mgr = auth.manager;

    // 2c) Identity & location are taken from the registry — never from the form.
    data.manager = data.manager || {};
    var requested = clean_(data.manager.storeLocation, 80);
    if (mgr.location && requested && requested.toLowerCase() !== mgr.location.toLowerCase()) {
      audit_('LOCATION VIOLATION', { manager: mgr.name, location: requested, verification: 'OK', status: STATUS.REJECTED,
        detail: 'Attempted to file for ' + requested + ' but is assigned to ' + mgr.location });
      alertAdmin_('Unauthorized location attempt', mgr.name + ' attempted to submit a report for "' + requested +
        '" but is assigned to "' + mgr.location + '".');
      return json({ status: 'error', message: 'You are not authorized to submit reports for that location.' });
    }
    data.manager.name = mgr.name;
    if (mgr.location) data.manager.storeLocation = mgr.location;
    data.verifiedManager = mgr.name;

    // 2d) Per-manager submission cap (admins get a much higher allowance)
    var isAdmin = (mgr.isAdmin === true) || isAdminName_(mgr.name);
    if (managerRateBlocked_(mgr.name, isAdmin)) {
      var cap = cfg(isAdmin ? 'MAX_REPORTS_PER_HOUR_ADMIN' : 'MAX_REPORTS_PER_HOUR');
      audit_('RATE LIMIT', { manager: mgr.name, verification: 'OK', status: STATUS.REJECTED, detail: 'Exceeded ' + cap + '/hour' });
      alertAdmin_('Submission rate limit hit', mgr.name + ' exceeded ' + cap + ' reports in one hour.');
      return json({ status: 'error', message: 'You have submitted ' + cap + ' reports in the past hour, which is the safety limit. Please wait a little and continue — nothing you entered was lost.' });
    }

    // 2d-bis) OFFICE DOCUMENTS — commission payouts, hostess hours, bank &
    // checks, monthly expense reports. Admin-only; files straight into Drive.
    if (data.action === 'officedoc') return handleOfficeDoc_(data, mgr, isAdmin);

    // 2d-ter) AREA MANAGER CHECK-IN — Dario's Tuesday / Friday routine.
    if (data.action === 'areacheck') return handleAreaCheck_(data, mgr);

    // 2d-quater) KRYSTAL'S CHECK-IN — payroll, Tuesday, sales, card expenses.
    if (data.action === 'krystalcheck') return handleKrystalCheck_(data, mgr);

    // 2d-quater-bis) SHOP CHECK & INVENTORY — monthly, by each shop's manager.
    if (data.action === 'shopcheck') return handleShopCheck_(data, mgr);

    // 2d-quinquies) ADMIN DASHBOARD — read-only status overview for Nicole.
    if (data.action === 'dashboard') return handleDashboard_(data, mgr, isAdmin);

    // 2d-sexies) ADMIN CLEANUP — delete old unapproved reports (dashboard button).
    if (data.action === 'cleanupOld') return handleCleanupOld_(data, mgr, isAdmin);

    // 2d-septies) REPORT VIEWER — open one submission's full answers (dashboard).
    if (data.action === 'reportDetail') return handleReportDetail_(data, mgr, isAdmin);

    // 2d-septies-bis) TEAM TASKS (TeamTasks.gs) — per-person task pages.
    // Must run BEFORE the unknown-action guard below, or every Team Tasks
    // action would be rejected as unknown. Returns null for other actions.
    var ttResult = handleTeamTasks_(data, mgr, isAdmin);
    if (ttResult) return ttResult;

    // 2d-octies) UNKNOWN-ACTION GUARD (added Dec 3, 2026) — any POST that
    // carries an action which was not routed above is NOT a report. The
    // legacy report form posts with no action field at all, so nothing with
    // an unrecognized action may fall through into the report path. (Before
    // this guard, Team Tasks posts — teamtasks / taskcheck / trainingrecap /
    // growthplan / readingcheckin / taskassign — fell through and each one
    // created a blank Weekly Manager Report + email.)
    if (data.action) {
      return json({ status: 'error', message: 'Unknown action: ' + data.action });
    }

    // 2e) SECURITY SCREENING of attachments (type / size / count / duplicates)
    var screen = screenFiles_(data);
    if (!screen.ok) {
      audit_('SCREENING FAILED', { manager: mgr.name, location: data.manager.storeLocation, screening: 'BLOCKED',
        fileCount: screen.files.length, status: STATUS.QUARANTINED, detail: screen.problems.join(' | ') });
      alertAdmin_('Attachment screening blocked a submission',
        mgr.name + ' — the following was rejected:\n\n' + screen.problems.join('\n'));
      return json({ status: 'error', message: screen.problems.join(' ') });
    }

    // 2f) Duplicate-report detection (same manager + same week)
    var dupReport = duplicateReport_(mgr.name, clean_(data.manager.weekStart, 30), clean_(data.manager.weekEnd, 30));

    var cache = CacheService.getScriptCache();
    var subId = sanitizeToken_(data.submissionId) || Utilities.getUuid();
    var cacheKey = 'sub_' + subId;

    // 3) Duplicate handling (idempotent)
    var prior = cache.get(cacheKey);
    if (prior) {
      prior = JSON.parse(prior);
      if (prior.delivered) {
        return json({ status: 'success', ref: prior.ref, emailDelivered: true, duplicate: true });
      }
      // Prior attempt saved data but email failed — retry email only.
      var retry = sendReport_(data, prior.ref, prior.folderUrl, null);
      updateEmailStatus_(prior.ref, retry.delivered);
      cache.put(cacheKey, JSON.stringify({ ref: prior.ref, delivered: retry.delivered, folderUrl: prior.folderUrl }), 21600);
      return json({ status: 'success', ref: prior.ref, emailDelivered: retry.delivered });
    }

    // 4) New submission
    var now = new Date();
    var ref = makeRef_(now, subId);

    // Files go to a PRIVATE staging folder — never the official MER folder yet.
    var saved = saveFiles_(data, ref);

    // Persist to the sheet, awaiting review
    saveToSheet_(data, now, ref, saved.folderUrl);
    setReviewStatus_(ref, dupReport ? STATUS.PENDING + ' (possible duplicate)' : STATUS.PENDING);

    audit_('SUBMISSION RECEIVED', {
      ref: ref, manager: mgr.name, location: data.manager.storeLocation,
      fileCount: screen.files.length, fileNames: screen.files.map(function (f) { return f.name; }),
      totalBytes: screen.totalBytes, verification: 'OK',
      duplicate: dupReport ? 'POSSIBLE DUPLICATE' : 'none', screening: 'PASSED', status: STATUS.PENDING
    });
    if (dupReport) {
      alertAdmin_('Possible duplicate report', mgr.name + ' submitted a report for ' +
        clean_(data.manager.weekStart, 30) + ' to ' + clean_(data.manager.weekEnd, 30) +
        ', which appears to already exist. Reference ' + ref + '.');
    }

    // Notify reviewers (email only — nothing is filed officially yet)
    var result = sendReport_(data, ref, saved.folderUrl, saved.blobs);
    updateEmailStatus_(ref, result.delivered);

    // Separate, action-ready order email whenever anything needs ordering.
    sendOrderEmail_(data, ref);

    cache.put(cacheKey, JSON.stringify({ ref: ref, delivered: result.delivered, folderUrl: saved.folderUrl }), 21600);

    return json({ status: 'success', ref: ref, emailDelivered: result.delivered, review: STATUS.PENDING });
  } catch (err) {
    logError_(err);
    return json({ status: 'error', message: 'The server could not process the report. Please try again.' });
  }
}

// ===========================================================================
// ACCESS CONTROL
// ===========================================================================
/** action=verify — checks a 6-digit code and returns a short-lived session token. */
function handleVerify_(data) {
  var code = String(data.code == null ? '' : data.code).replace(/[^0-9]/g, '');
  var fp = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, code || 'empty')).slice(0, 24);

  if (codeAttemptBlocked_(fp)) {
    audit_('CODE LOCKOUT', { verification: 'LOCKED', detail: 'Too many incorrect codes' });
    return json({ status: 'error', message: 'Too many incorrect attempts. Please try again later.' });
  }
  if (code.length !== 6) {
    noteBadCode_(fp);
    return json({ status: 'error', message: 'Please enter your 6-digit access code.' });
  }

  var mgr = lookupByCode_(code);
  if (!mgr || mgr.inactive) {
    var n = noteBadCode_(fp);
    audit_('INVALID CODE', { verification: 'FAILED', detail: mgr && mgr.inactive ? 'Inactive manager: ' + mgr.name : 'Unknown code (attempt ' + n + ')' });
    if (n >= parseInt(cfg('MAX_CODE_ATTEMPTS'), 10)) {
      alertAdmin_('Repeated invalid access codes', 'The manager report form received ' + n +
        ' incorrect access-code attempts. The code has been temporarily locked out.');
    }
    return json({ status: 'error', message: 'That access code is not recognized.' });
  }

  clearBadCodes_(fp);
  audit_('CODE VERIFIED', { manager: mgr.name, location: mgr.location || 'ALL', verification: 'OK', status: 'IDENTITY VERIFICATION' });
  return json({
    status: 'success',
    token: makeToken_(mgr),
    manager: { name: mgr.name, location: mgr.location, isAdmin: !!mgr.isAdmin }
  });
}

/** Validates a submission's token (preferred) or raw access code. */
function authorize_(data) {
  if (cfg('REQUIRE_ACCESS_CODE') !== 'true') {
    return { ok: true, manager: { name: clean_(data.manager && data.manager.name, 80), location: '' } };
  }
  var t = data.token ? readToken_(data.token) : null;
  if (t) return { ok: true, manager: { name: t.name, location: t.location } };
  var mgr = data.code ? lookupByCode_(data.code) : null;
  if (mgr && !mgr.inactive) return { ok: true, manager: mgr };
  return { ok: false, message: 'Your session has expired. Please re-enter your access code and submit again.' };
}

// ===========================================================================
// HELPERS: response, ids, sanitizing
// ===========================================================================
function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
/**
 * Builds a reference like BC-20260731-92F16 and guarantees it is unique in the
 * sheet. Client-supplied ids can repeat (shared devices, restored drafts), so
 * a collision gets a fresh random tail rather than reusing another report's
 * reference.
 */
function makeRef_(now, subId) {
  var d = Utilities.formatDate(now, tz_(), 'yyyyMMdd');
  var tail = String(subId).replace(/[^A-Za-z0-9]/g, '').slice(-5).toUpperCase();
  if (tail.length < 5) tail = randomTail_();
  var ref = 'BC-' + d + '-' + tail;
  for (var i = 0; i < 8 && refExists_(ref); i++) ref = 'BC-' + d + '-' + randomTail_();
  return ref;
}
function randomTail_() {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', s = '';
  for (var i = 0; i < 5; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}
function refExists_(ref) {
  try {
    var sheet = getSpreadsheet_().getSheetByName('Responses');
    if (!sheet || sheet.getLastRow() < 2) return false;
    var vals = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) if (String(vals[i][0]) === ref) return true;
    return false;
  } catch (e) { return false; }
}
function tz_() { return Session.getScriptTimeZone() || 'America/New_York'; }
function sanitizeToken_(s) { return String(s == null ? '' : s).replace(/[^A-Za-z0-9\-]/g, '').slice(0, 60); }

/** Strip control chars, cap length, and neutralize spreadsheet formula injection. */
function clean_(s, max) {
  s = String(s == null ? '' : s).replace(/[\x00-\x1F\x7F]/g, '').trim();
  if (max && s.length > max) s = s.slice(0, max);
  return s;
}
function cell_(s) {
  s = clean_(s, 5000);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // prevent formula injection in Sheets
  return s;
}
function esc_(s) {
  return clean_(s, 8000).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; });
}
function money_(n) {
  n = parseFloat(String(n).replace(/[^0-9.\-]/g, '')); if (isNaN(n)) n = 0;
  return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function num_(n) { var v = parseFloat(String(n).replace(/[^0-9.\-]/g, '')); return isNaN(v) ? 0 : v; }

// ===========================================================================
// RATE LIMITING (CacheService rolling counter)
// ===========================================================================
function isRateLimited_() {
  try {
    var cache = CacheService.getScriptCache();
    var key = 'rl_' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHHmm');
    var n = parseInt(cache.get(key) || '0', 10) + 1;
    cache.put(key, String(n), 120);
    return n > parseInt(cfg('RATE_LIMIT_PER_MIN'), 10);
  } catch (e) { return false; }
}

// ===========================================================================
// SECURITY SCREENING — type / size / count / duplicate checks
// Files are never opened or executed; only metadata and bytes-length are read.
// ===========================================================================
function extOf_(name) {
  var m = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}
function approxBytes_(dataUrl) {
  var s = String(dataUrl || '');
  var i = s.indexOf(',');
  return Math.floor((s.length - (i + 1)) * 0.75);
}

/**
 * Screens every attachment. Returns
 * { ok, problems[], files:[{bucket,name,type,bytes,hash,dataUrl}], hashes[] }
 * opts.extraExt / opts.extraMime widen the allow-list (used for office
 * documents, where spreadsheets are legitimate); the block-list always wins.
 */
function screenFiles_(data, opts) {
  opts = opts || {};
  var allowExt = ALLOWED_EXT.concat(opts.extraExt || []);
  var allowMime = ALLOWED_MIME.concat(opts.extraMime || []);
  var problems = [], files = [], seen = {};
  var uploads = (data && data.uploads) || {};
  var maxFiles = parseInt(cfg('MAX_FILES'), 10);
  var maxFileBytes = parseFloat(cfg('MAX_FILE_MB')) * 1024 * 1024;
  var maxTotalBytes = parseFloat(cfg('MAX_TOTAL_MB')) * 1024 * 1024;
  var total = 0;

  Object.keys(uploads).forEach(function (bucket) {
    (uploads[bucket] || []).forEach(function (f) {
      var name = clean_(f && f.name, 160) || 'file';
      var type = String((f && f.type) || '').toLowerCase();
      var ext = extOf_(name);

      if (BLOCKED_EXT.indexOf(ext) !== -1) { problems.push('Blocked file type rejected: ' + name); return; }
      if (allowExt.indexOf(ext) === -1) { problems.push('Unsupported file type rejected: ' + name + ' (allowed: ' + allowExt.join(', ').toUpperCase() + ')'); return; }
      if (type && allowMime.indexOf(type) === -1) { problems.push('File content type not allowed: ' + name); return; }
      if (/\.(exe|bat|cmd|js|scr|msi)\./i.test(name)) { problems.push('Misleading filename rejected: ' + name); return; }

      var bytes = approxBytes_(f.dataUrl);
      if (bytes > maxFileBytes) { problems.push(name + ' exceeds the ' + cfg('MAX_FILE_MB') + ' MB per-file limit.'); return; }

      var hash;
      try {
        hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(f.dataUrl)));
      } catch (e) { hash = name + ':' + bytes; }
      if (seen[hash]) { problems.push('Duplicate file skipped: ' + name); return; }
      seen[hash] = true;

      total += bytes;
      files.push({ bucket: bucket, name: name, type: type || 'application/octet-stream', bytes: bytes, hash: hash, dataUrl: f.dataUrl });
    });
  });

  if (files.length > maxFiles) problems.push('Too many attachments (' + files.length + '). Limit is ' + maxFiles + '.');
  if (total > maxTotalBytes) problems.push('Attachments total too large. Limit is ' + cfg('MAX_TOTAL_MB') + ' MB.');

  return { ok: problems.length === 0, problems: problems, files: files, totalBytes: total, hashes: Object.keys(seen) };
}

/** Is this manager an Admin? Looked up by name in the registry. */
function isAdminName_(name) {
  try {
    var sh = ensureManagerSheet_();
    if (sh.getLastRow() < 2) return false;
    var rows = sh.getRange(2, 1, sh.getLastRow() - 1, MGR_HEADERS.length).getValues();
    var want = clean_(name, 80).toLowerCase();
    for (var i = 0; i < rows.length; i++) {
      if (clean_(rows[i][0], 80).toLowerCase() === want) {
        return String(rows[i][3] || '').trim().toLowerCase() === 'admin';
      }
    }
  } catch (e) { /* fall through */ }
  return false;
}

/**
 * Per-manager submission cap. Catching up on late reports is normal, so the
 * limit is generous; admins file for every location and get a higher one.
 */
function managerRateBlocked_(managerName, isAdmin) {
  try {
    var cache = CacheService.getScriptCache();
    var key = 'mrl_' + Utilities.base64Encode(String(managerName)).slice(0, 40) + '_' +
      Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
    var n = parseInt(cache.get(key) || '0', 10) + 1;
    cache.put(key, String(n), 3900);
    var cap = parseInt(cfg(isAdmin ? 'MAX_REPORTS_PER_HOUR_ADMIN' : 'MAX_REPORTS_PER_HOUR'), 10);
    return n > cap;
  } catch (e) { return false; }
}

/** Same manager + same reporting week already filed? */
function duplicateReport_(managerName, weekStart, weekEnd) {
  try {
    var sheet = getSpreadsheet_().getSheetByName('Responses');
    if (!sheet || sheet.getLastRow() < 2) return false;
    var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 7).getValues();
    for (var i = rows.length - 1; i >= 0 && i > rows.length - 60; i--) {
      if (String(rows[i][2]) === String(managerName) &&
          String(rows[i][4]) === String(weekStart) &&
          String(rows[i][5]) === String(weekEnd)) return true;
    }
    return false;
  } catch (e) { return false; }
}

// ===========================================================================
// AUDIT LOG + ADMIN ALERTS
// ===========================================================================
var AUDIT_HEADERS = ['Time', 'Event', 'Submission ID', 'Manager', 'Location', 'Files', 'File Names', 'Total Bytes',
  'Verification', 'Duplicate', 'Screening', 'Status', 'Detail'];

function audit_(event, info) {
  try {
    var ss = getSpreadsheet_();
    var sh = ss.getSheetByName('Audit Log') || ss.insertSheet('Audit Log');
    if (sh.getLastRow() === 0) {
      sh.appendRow(AUDIT_HEADERS);
      sh.getRange(1, 1, 1, AUDIT_HEADERS.length).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
    info = info || {};
    sh.appendRow([
      Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss'), event,
      cell_(info.ref), cell_(info.manager), cell_(info.location),
      info.fileCount == null ? '' : info.fileCount, cell_((info.fileNames || []).join(', ')),
      info.totalBytes == null ? '' : info.totalBytes,
      cell_(info.verification), cell_(info.duplicate), cell_(info.screening),
      cell_(info.status), cell_(info.detail)
    ]);
  } catch (e) { /* never block a submission on logging */ }
}

function alertAdmin_(subject, body) {
  try {
    var to = cfg('ADMIN_EMAIL') || cfg('OFFICE_EMAIL');
    MailApp.sendEmail({ to: to, subject: '[Manager Report Security] ' + subject, body: body, name: 'Barber & Co. Report Security' });
  } catch (e) { /* alerting must never throw */ }
}

// ===========================================================================
// DRIVE STORAGE (private)
// ===========================================================================
function parentFolder_() {
  var id = cfg('DRIVE_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* fall through */ } }
  // Auto-create once, then remember it.
  var it = DriveApp.getFoldersByName('Barber & Co Manager Reports');
  var folder = it.hasNext() ? it.next() : DriveApp.createFolder('Barber & Co Manager Reports');
  PropertiesService.getScriptProperties().setProperty('DRIVE_FOLDER_ID', folder.getId());
  return folder;
}

/** Save all uploaded files (base64 data URLs) into a private per-report folder. */
function saveFiles_(data, ref) {
  var blobs = [];
  var uploads = data.uploads || {};
  var hasAny = Object.keys(uploads).some(function (b) { return (uploads[b] || []).length; });
  if (!hasAny) return { folderUrl: '', blobs: [] };

  var mgr = clean_(data.manager && data.manager.name, 60) || 'Manager';
  var sub = parentFolder_().createFolder(ref + ' - ' + mgr);
  // Explicitly keep private: no public/anyone sharing is set (owner-only by default).

  Object.keys(uploads).forEach(function (bucket) {
    (uploads[bucket] || []).forEach(function (f, i) {
      try {
        var parts = String(f.dataUrl).split(',');
        var bytes = Utilities.base64Decode(parts[1] || parts[0]);
        var type = (f.type) || 'application/octet-stream';
        var name = clean_(f.name, 120) || (bucket + '_' + (i + 1));
        var blob = Utilities.newBlob(bytes, type, bucket + '__' + name);
        sub.createFile(blob);
        blobs.push(blob);
      } catch (e) { logError_(e); }
    });
  });
  return { folderUrl: sub.getUrl(), blobs: blobs };
}

// ===========================================================================
// SHEET STORAGE
// ===========================================================================
function getSpreadsheet_() {
  var id = cfg('SHEET_ID');
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) { /* fall through */ } }
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  var ss = SpreadsheetApp.create('Barber & Co Manager Reports');
  PropertiesService.getScriptProperties().setProperty('SHEET_ID', ss.getId());
  return ss;
}

var SHEET_HEADERS = [
  'Reference #', 'Submitted At', 'Manager', 'Store Location', 'Week Start', 'Week End',
  'Week of Month', 'Sales to Date', 'Sales Goal', 'Marketing Total', 'Expense Total',
  'Attendance Issues', 'Incidents', 'Signature', 'Contact', 'Email Status', 'Files Folder', 'Full Data (JSON)'
];

function saveToSheet_(data, now, ref, folderUrl) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName('Responses') || ss.getSheets()[0];
  if (sheet.getName() !== 'Responses' && !ss.getSheetByName('Responses')) sheet.setName('Responses');
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(SHEET_HEADERS);
    sheet.getRange(1, 1, 1, SHEET_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  var m = data.manager || {};
  var mkt = (data.marketing && data.marketing.services) || [];
  var exp = (data.expenses && data.expenses.items) || [];
  var mktTotal = mkt.reduce(function (a, r) { return a + num_(r.total); }, 0);
  var expTotal = exp.reduce(function (a, r) { return a + num_(r.amount); }, 0);
  var attCount = ((data.attendance && data.attendance.late && data.attendance.late.entries) || []).length +
                 ((data.attendance && data.attendance.absent && data.attendance.absent.entries) || []).length;
  var incCount = ((data.monthly && data.monthly.fourth && data.monthly.fourth.incidents && data.monthly.fourth.incidents.reports) || []).length;

  sheet.appendRow([
    ref, Utilities.formatDate(now, tz_(), 'yyyy-MM-dd HH:mm:ss'),
    cell_(m.name), cell_(m.storeLocation), cell_(m.weekStart), cell_(m.weekEnd), cell_(m.weekOfMonth),
    cell_(m.salesToDate), cell_(m.salesGoal), money_(mktTotal), money_(expTotal),
    attCount, incCount, cell_(data.signature), cell_(m.contact),
    'PENDING', folderUrl || '', clean_(JSON.stringify(stripUploads_(data)), 45000)
  ]);
  return { row: sheet.getLastRow() };
}

/** Don't store raw file bytes in the sheet JSON — keep only file names/counts. */
function stripUploads_(data) {
  var copy = JSON.parse(JSON.stringify(data));
  if (copy.uploads) {
    var summary = {};
    Object.keys(copy.uploads).forEach(function (b) { summary[b] = (copy.uploads[b] || []).map(function (f) { return f.name; }); });
    copy.uploads = summary;
  }
  return copy;
}

function updateEmailStatus_(ref, delivered) {
  try {
    var sheet = getSpreadsheet_().getSheetByName('Responses');
    if (!sheet) return;
    var refs = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
    for (var i = refs.length - 1; i >= 0; i--) {
      if (refs[i][0] === ref) { sheet.getRange(i + 1, 16).setValue(delivered ? 'SENT' : 'FAILED — needs attention'); return; }
    }
  } catch (e) { logError_(e); }
}

// ===========================================================================
// EMAIL + PDF
// ===========================================================================
function subjectLine_(data) {
  var m = data.manager || {};
  var period = clean_(m.weekStart, 30) + (m.weekEnd ? ' to ' + clean_(m.weekEnd, 30) : '');
  return 'Weekly Manager Report – ' + (clean_(m.storeLocation, 60) || 'Location') +
         ' – ' + (clean_(m.name, 60) || 'Manager') + ' – ' + (period || 'Week');
}

/** Sends office + confirmation emails. Returns {delivered:boolean}. Never throws. */
function sendReport_(data, ref, folderUrl, blobs) {
  try {
    var m = data.manager || {};
    var now = new Date();
    var stamp = Utilities.formatDate(now, tz_(), "MMMM d, yyyy 'at' h:mm a");
    var subject = subjectLine_(data);
    var html = buildReportHtml_(data, ref, stamp, folderUrl);
    var pdf = Utilities.newBlob(html, 'text/html', 'report.html').getAs('application/pdf')
      .setName('Weekly Manager Report - ' + ref + '.pdf');

    // Gather attachments (payload files if provided, else none — links used instead).
    var attachments = [pdf];
    var attachBytes = pdf.getBytes().length;
    var limit = parseFloat(cfg('MAX_EMAIL_ATTACH_MB')) * 1024 * 1024;
    var fileBlobs = blobs || dataToBlobs_(data);
    var linkOnly = false;
    fileBlobs.forEach(function (b) { attachBytes += b.getBytes().length; });
    if (attachBytes <= limit) {
      attachments = attachments.concat(fileBlobs);
    } else {
      linkOnly = true; // too big to attach; rely on Drive folder link
    }

    var office = cfg('OFFICE_EMAIL');
    var body = buildPlainBody_(data, ref, stamp, folderUrl, linkOnly);

    MailApp.sendEmail({
      to: office,
      replyTo: (m.contact && /@/.test(m.contact)) ? m.contact : office,
      subject: subject,
      body: body,
      htmlBody: decisionButtonsHtml_(ref) + html + emailFooterHtml_(ref, folderUrl, linkOnly),
      attachments: attachments,
      name: 'Barber & Co. Manager Reports'
    });

    // Confirmation to the manager (if they supplied an email)
    if (cfg('SEND_CONFIRMATION') === 'true' && m.contact && /@/.test(m.contact)) {
      MailApp.sendEmail({
        to: m.contact.trim(),
        subject: 'Confirmation: ' + subject,
        body: 'Hi ' + (clean_(m.name, 60) || '') + ',\n\n' +
              'Thank you — we received your Weekly Manager Report for ' + (clean_(m.storeLocation, 60) || 'your store') +
              ' (' + clean_(m.weekStart, 30) + (m.weekEnd ? ' to ' + clean_(m.weekEnd, 30) : '') + ').\n' +
              'Reference number: ' + ref + '\nSubmitted ' + stamp + '.\n\nA PDF copy is attached for your records.\n\n— Barber & Co. Miami',
        htmlBody: '<p>Hi ' + esc_(m.name) + ',</p><p>Thank you — we received your Weekly Manager Report for <b>' +
                  esc_(m.storeLocation) + '</b> (' + esc_(m.weekStart) + (m.weekEnd ? ' to ' + esc_(m.weekEnd) : '') + ').</p>' +
                  '<p><b>Reference number:</b> ' + esc_(ref) + '<br><b>Submitted:</b> ' + esc_(stamp) + '</p>' +
                  '<p>A PDF copy is attached for your records.</p><p>— Barber &amp; Co. Miami</p>',
        attachments: [pdf],
        name: 'Barber & Co. Miami'
      });
    }
    return { delivered: true };
  } catch (err) {
    logError_(err);
    return { delivered: false };
  }
}

function dataToBlobs_(data) {
  var out = [];
  var uploads = (data && data.uploads) || {};
  Object.keys(uploads).forEach(function (bucket) {
    (uploads[bucket] || []).forEach(function (f, i) {
      try {
        var parts = String(f.dataUrl).split(',');
        var bytes = Utilities.base64Decode(parts[1] || parts[0]);
        out.push(Utilities.newBlob(bytes, f.type || 'application/octet-stream', clean_(f.name, 120) || (bucket + '_' + (i + 1))));
      } catch (e) { /* skip bad file */ }
    });
  });
  return out;
}

/** Approve / Reject buttons shown at the top of the office notification email. */
function decisionButtonsHtml_(ref) {
  var ok = decisionUrl_(ref, 'approve'), no = decisionUrl_(ref, 'reject');
  if (!ok) {
    // Never fail silently — say how to approve instead.
    return '<div style="font-family:Helvetica,Arial,sans-serif;background:#fff6e0;border:1px solid #f0d48a;border-radius:10px;padding:14px;margin:0 0 18px;font-size:13px;color:#8a5a00">' +
      '<b>Status: PENDING REVIEW.</b> One-click approval is unavailable because the web app URL is not set. ' +
      'Approve from the spreadsheet: select the report row, then <b>Manager Reports → Approve selected report</b>.</div>';
  }
  return '<div style="font-family:Helvetica,Arial,sans-serif;background:#faf6e8;border:1px solid #e0b73f;border-radius:10px;padding:16px;margin:0 0 18px;text-align:center">' +
    '<div style="font-size:13px;color:#555;margin-bottom:10px"><b>Status: PENDING REVIEW</b> — this report has <u>not</u> been filed to the official Drive folder yet.</div>' +
    '<a href="' + ok + '" style="display:inline-block;background:#1f8a4c;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:8px;margin:4px">✅ Approve &amp; File</a>' +
    '<a href="' + no + '" style="display:inline-block;background:#a3271a;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:8px;margin:4px">✕ Reject</a>' +
    '</div>';
}

function emailFooterHtml_(ref, folderUrl, linkOnly) {
  var s = '<hr><p style="color:#777;font-size:12px">Reference ' + esc_(ref) + '.';
  if (folderUrl) s += ' Supporting files' + (linkOnly ? ' (attachments were too large to email)' : '') + ': <a href="' + esc_(folderUrl) + '">open Drive folder</a> (private).';
  s += '</p>';
  return s;
}

function buildPlainBody_(data, ref, stamp, folderUrl, linkOnly) {
  var m = data.manager || {};
  var L = [];
  L.push('A new Weekly Manager Report has been submitted.');
  L.push('');
  L.push('Reference:      ' + ref);
  L.push('Manager:        ' + clean_(m.name));
  L.push('Store Location: ' + clean_(m.storeLocation));
  L.push('Reporting Week: ' + clean_(m.weekStart) + (m.weekEnd ? ' to ' + clean_(m.weekEnd) : ''));
  L.push('Week of Month:  ' + clean_(m.weekOfMonth));
  L.push('Submitted:      ' + stamp);
  L.push('Signed by:      ' + clean_(data.signature));
  L.push('');
  var mkt = (data.marketing && data.marketing.services) || [];
  var exp = (data.expenses && data.expenses.items) || [];
  L.push('Marketing total: ' + money_(mkt.reduce(function (a, r) { return a + num_(r.total); }, 0)) + ' (' + mkt.length + ' services)');
  L.push('Expense total:   ' + money_(exp.reduce(function (a, r) { return a + num_(r.amount); }, 0)) + ' (' + exp.length + ' items)');
  L.push('');
  L.push('The complete, formatted report is attached as a PDF.');
  if (folderUrl) L.push('Supporting files' + (linkOnly ? ' (too large to attach)' : '') + ': ' + folderUrl);
  return L.join('\n');
}

// ---- PDF / HTML report -----------------------------------------------------
function buildReportHtml_(data, ref, stamp, folderUrl) {
  var m = data.manager || {};
  var s = [];
  s.push('<html><head><meta charset="utf-8"><style>' +
    'body{font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;padding:26px;font-size:12px}' +
    'h1{font-family:Georgia,serif;letter-spacing:1px;margin:0;font-size:26px}' +
    '.miami{color:#b8912a;font-style:italic;font-size:20px;margin:-3px 0 2px}' +
    '.bar{background:#e0b73f;color:#111;text-align:center;font-weight:bold;text-transform:uppercase;letter-spacing:2px;padding:8px;margin:12px 0;font-size:12px}' +
    'h2{font-variant:small-caps;border-bottom:2px solid #d4af37;padding-bottom:3px;font-size:15px;margin:18px 0 8px}' +
    'table{width:100%;border-collapse:collapse;font-size:11px;margin:6px 0}' +
    'th,td{border:1px solid #ccc;padding:5px 7px;text-align:left;vertical-align:top}' +
    'th{background:#faf3df}' +
    '.kv{margin:2px 0}.kv b{display:inline-block;min-width:150px}' +
    '.muted{color:#888}.stamp{color:#777;font-size:10px;margin-top:20px}' +
    '</style></head><body>');
  s.push('<h1>BARBER &amp; CO</h1><div class="miami">Miami</div><div class="bar">Weekly Manager Report</div>');
  s.push('<div class="kv"><b>Reference #</b>' + esc_(ref) + '</div>');
  s.push('<div class="kv"><b>Submitted</b>' + esc_(stamp) + '</div>');

  s.push('<h2>Manager Information</h2>');
  s.push(kvHtml_('Manager Name', m.name) + kvHtml_('Store Location', m.storeLocation) +
    kvHtml_('Reporting Period', clean_(m.weekStart) + (m.weekEnd ? ' to ' + clean_(m.weekEnd) : '')) +
    kvHtml_('Week of Month', m.weekOfMonth) + kvHtml_('Sales to Date', m.salesToDate) +
    kvHtml_('Sales Goal', m.salesGoal) + kvHtml_('Report Completed', data.completedDate) +
    kvHtml_('Contact', m.contact));

  // Weekly tasks
  s.push('<h2>Weekly Manager Tasks</h2><table><tr><th>Task</th><th>Status</th><th>Notes / Explanation</th></tr>');
  (data.weeklyTasks || []).forEach(function (t) {
    var st = t.status === 'completed' ? 'Completed' : t.status === 'not_completed' ? 'NOT completed' : t.status === 'na' ? 'N/A' : '—';
    var note = clean_(t.notes); if (t.status === 'not_completed' && t.explanation) note = 'Why: ' + clean_(t.explanation) + (note ? ' | ' + note : '');
    s.push('<tr><td>' + esc_(t.label) + '</td><td>' + esc_(st) + '</td><td>' + esc_(note) + '</td></tr>');
  });
  s.push('</table>');

  // Monthly week tasks
  s.push(monthlyHtml_(data.monthly || {}));

  // Marketing
  s.push('<h2>Marketing Services</h2>');
  if (data.marketing && data.marketing.none) s.push('<p class="muted">No marketing services this week.</p>');
  else s.push(tableHtml_(data.marketing && data.marketing.services, ['date', 'barber', 'service', 'total', 'promo', 'notes'], ['Date', 'Barber', 'Service', 'Total', 'Promo', 'Notes']));

  // Expenses
  s.push('<h2>Expenses</h2>');
  s.push(tableHtml_(data.expenses && data.expenses.items, ['date', 'vendor', 'category', 'amount', 'method', 'methodOther', 'notes'], ['Date', 'Vendor', 'Category', 'Amount', 'Method', 'If Other', 'Notes']));
  s.push('<div class="kv"><b>Expenses confirmed</b>' + (data.expenses && data.expenses.confirmed ? 'Yes' : 'No') + '</div>');

  // Hostess hours
  if ((data.hostessHours || []).length) { s.push('<h2>Hostess Hours</h2>'); s.push(tableHtml_(data.hostessHours, ['name', 'hours'], ['Name', 'Hours'])); }

  // Attendance
  s.push('<h2>Attendance</h2>');
  var late = data.attendance && data.attendance.late;
  var absent = data.attendance && data.attendance.absent;
  if (late && late.any) s.push('<h3>Late / Early</h3>' + tableHtml_(late.entries, ['name', 'date', 'type', 'scheduled', 'actual', 'minutes', 'reason', 'notified', 'corrective'], ['Name', 'Date', 'Type', 'Scheduled', 'Actual', 'Min', 'Reason', 'Notified', 'Follow-up']));
  else s.push('<p class="muted">No late arrivals or early departures reported.</p>');
  if (absent && absent.any) s.push('<h3>Absences</h3>' + tableHtml_(absent.entries, ['name', 'date', 'shift', 'reason', 'notified', 'approved', 'coverage', 'coverPerson', 'corrective'], ['Name', 'Date', 'Shift', 'Reason', 'Notified', 'Approved', 'Coverage', 'By', 'Follow-up']));
  else s.push('<p class="muted">No absences reported.</p>');

  // Barber ratings
  s.push('<h2>Barber Ratings</h2>');
  s.push(tableHtml_(data.barberRatings, ['name', 'attitude', 'workEthic', 'customerService', 'cleanliness', 'attendance', 'teamwork', 'overall', 'followupNeeded'], ['Barber', 'Attitude', 'Work Ethic', 'Cust. Svc', 'Cleanliness', 'Attend.', 'Teamwork', 'Overall', 'Follow-up?']));
  (data.barberRatings || []).forEach(function (r) {
    if (r.comments || r.recognition || r.improvement) {
      s.push('<div class="kv"><b>' + esc_(r.name) + '</b>' + esc_([clean_(r.recognition) && ('Praise: ' + clean_(r.recognition)), clean_(r.improvement) && ('Improve: ' + clean_(r.improvement)), clean_(r.comments)].filter(String).join(' | ')) + '</div>');
    }
  });

  // Shop report
  var sh = data.shopReport || {};
  s.push('<h2>General Shop Report</h2>');
  s.push(kvHtml_('Overall Condition', sh.condition ? sh.condition + ' / 5' : '') +
    kvHtml_('Cleanliness', sh.cleanliness) + kvHtml_('Maintenance', sh.maintenance) + kvHtml_('Equipment', sh.equipment) +
    kvHtml_('Supply Shortages', sh.supply) + kvHtml_('Client Complaints', sh.complaints) + kvHtml_('Positive Feedback', sh.positive) +
    kvHtml_('Team Concerns', sh.team) + kvHtml_('Staffing Needs', sh.staffing) + kvHtml_('Schedule Concerns', sh.schedule) +
    kvHtml_('Ownership Should Know', sh.ownership) + kvHtml_('Assistance Needed', sh.assistance) +
    kvHtml_('Priorities Next Week', sh.priorities) + kvHtml_('Manager Comments', sh.comments));

  // Certification
  s.push('<h2>Certification</h2>');
  var cert = data.certification || {};
  s.push(kvHtml_('Reviewed', cert.reviewed ? 'Yes' : 'No') + kvHtml_('Accurate', cert.accurate ? 'Yes' : 'No') +
    kvHtml_('Docs Uploaded', cert.uploaded ? 'Yes' : 'No') + kvHtml_('May Be Contacted', cert.contact ? 'Yes' : 'No') +
    kvHtml_('Electronic Signature', data.signature));
  if (folderUrl) s.push('<div class="kv"><b>Supporting Files</b>' + esc_(folderUrl) + ' (private)</div>');

  s.push('<div class="stamp">Barber &amp; Co. Miami · Generated ' + esc_(stamp) + ' · Ref ' + esc_(ref) + '</div>');
  s.push('</body></html>');
  return s.join('');
}

function kvHtml_(k, v) { v = clean_(v); if (!v) return ''; return '<div class="kv"><b>' + esc_(k) + '</b>' + esc_(v) + '</div>'; }

/** Tag write-in rows {item,count,order,delivered} with a category for the checklist view. */
function taggedMisc_(rows, cat) {
  return (rows || []).map(function (r) {
    return { category: r.category || cat, item: r.item, count: r.count, order: r.order, delivered: r.delivered };
  });
}

/** Render order-checklist items grouped by category (Item / Count / Order / Delivered). */
function checklistHtml_(items) {
  items = items || [];
  if (!items.length) return '<p class="muted">Nothing ordered.</p>';
  var order = [], byCat = {};
  items.forEach(function (r) {
    var c = r.category || 'Other';
    if (!byCat[c]) { byCat[c] = []; order.push(c); }
    byCat[c].push(r);
  });
  var s = '';
  order.forEach(function (cat) {
    s += '<h3>' + esc_(cat) + '</h3><table><tr><th>Item</th><th>Count</th><th>Order</th><th>Delivered</th></tr>';
    byCat[cat].forEach(function (r) {
      var d = (r.delivered === true || r.delivered === 'Yes') ? 'Yes' : clean_(r.delivered);
      s += '<tr><td>' + esc_(r.item) + '</td><td>' + esc_(r.count) + '</td><td>' + esc_(r.order) + '</td><td>' + esc_(d) + '</td></tr>';
    });
    s += '</table>';
  });
  return s;
}
function tableHtml_(rows, keys, heads) {
  rows = rows || [];
  if (!rows.length) return '<p class="muted">None reported.</p>';
  var s = '<table><tr>' + heads.map(function (h) { return '<th>' + esc_(h) + '</th>'; }).join('') + '</tr>';
  rows.forEach(function (r) {
    s += '<tr>' + keys.map(function (k) { return '<td>' + esc_(r[k]) + '</td>'; }).join('') + '</tr>';
  });
  return s + '</table>';
}
/** True if an object/array holds anything a manager actually filled in. */
function hasData_(v) {
  if (v == null || v === '' || v === false) return false;
  if (Array.isArray(v)) return v.some(hasData_);
  if (typeof v === 'object') return Object.keys(v).some(function (k) { return k !== 'needed' && k !== 'any' && hasData_(v[k]); });
  return true;
}

function monthlyHtml_(mon) {
  var wk = mon.weekOfMonth;
  if (!wk) return '';
  var s = '<h2>Week-of-Month Tasks (' + esc_(wk) + ' week selected)</h2>';
  s += weekHtml_(mon, wk, false);
  // Also print any OTHER week the manager filled in — a late submission often
  // has a prior week's tasks completed under a later week selection.
  ['first', 'second', 'third', 'fourth', 'fifth'].forEach(function (w) {
    if (w !== wk && hasData_(mon[w])) s += weekHtml_(mon, w, true);
  });
  return s;
}

function weekHtml_(mon, wk, alsoNote) {
  var s = alsoNote ? '<h3 style="color:#b8912a">Also completed — ' + esc_(wk) + ' week tasks</h3>' : '';
  if (wk === 'first' && mon.first) {
    var tm = mon.first.teamMeeting || {};
    s += '<h3>Team Meeting</h3>' + kvHtml_('Date', tm.date) + kvHtml_('Attended', tm.attendees) + kvHtml_('Summary', tm.summary) +
      kvHtml_('Feedback', tm.feedback) + kvHtml_('Decisions', tm.decisions) + kvHtml_('Responsible', tm.responsible) + kvHtml_('Due', tm.dueDate);
    var to = mon.first.timeOff || {};
    s += '<h3>Time-Off Review</h3>' + kvHtml_('Calendar Reviewed', to.reviewed ? 'Yes' : 'No') + kvHtml_('Barbers Asked', to.askedBarbers ? 'Yes' : 'No');
    s += tableHtml_(to.requests, ['employee', 'position', 'leaveType', 'startDate', 'endDate', 'totalDays', 'daysLeft', 'reason', 'status', 'approvalDate', 'comments'], ['Employee', 'Position', 'Type', 'Start', 'End', 'Days', 'Left', 'Reason', 'Status', 'Approved', 'Comments']);
    var he = mon.first.hostessEval || {};
    if (he.needed) s += '<h3>Hostess Evaluation</h3>' + kvHtml_('Name', he.name) + kvHtml_('Date', he.date) +
      kvHtml_('Attendance', he.attendance) + kvHtml_('Customer Service', he.customerService) + kvHtml_('Communication', he.communication) +
      kvHtml_('Work Ethic', he.workEthic) + kvHtml_('Cleanliness', he.cleanliness) + kvHtml_('Strengths', he.strengths) +
      kvHtml_('Improvement', he.improvement) + kvHtml_('Action Plan', he.actionPlan) + kvHtml_('Follow-up', he.followUp) + kvHtml_('Comments', he.comments);
  }
  if (wk === 'second' && mon.second) {
    s += '<h3>Product Order Form — Level 3 & Layrite</h3>' +
      checklistHtml_((mon.second.productOrder || []).concat(taggedMisc_(mon.second.productMisc, 'Other')));
    var bp = mon.second.barberPlan || {};
    if (bp.needed) s += '<h3>Barber Sales / Scale Plan</h3>' + tableHtml_(bp.entries, ['name', 'currentSales', 'salesGoal', 'difference', 'improvementGoal', 'actionSteps', 'followUp'], ['Barber', 'Current', 'Goal', 'Diff', 'Improve Goal', 'Action', 'Follow-up']);
  }
  if (wk === 'third' && mon.third) {
    s += '<h3>Supply Order Form</h3>' +
      checklistHtml_((mon.third.supplyOrder || []).concat(taggedMisc_(mon.third.supplyMisc, 'Miscellaneous')));
  }
  if (wk === 'fourth' && mon.fourth) {
    var wa = mon.fourth.whatsapp || {};
    s += '<h3>Team Meeting Announcement (WhatsApp)</h3>' + kvHtml_('Sent', wa.sent) + kvHtml_('Date Sent', wa.dateSent) +
      kvHtml_('Proposed Date', wa.meetingDate) + kvHtml_('Proposed Time', wa.meetingTime) + kvHtml_('Notes', wa.notes);
    var inc = mon.fourth.incidents || {};
    if (inc.any) s += '<h3>Incident Reports</h3>' + tableHtml_(inc.reports, ['date', 'time', 'location', 'category', 'people', 'description', 'action', 'medical', 'clientContacted', 'witnesses', 'followUp', 'status'], ['Date', 'Time', 'Location', 'Category', 'People', 'Description', 'Action', 'Medical', 'Client', 'Witness', 'Follow-up', 'Status']);
    var oo = mon.fourth.oneOnOne || {};
    if (oo.needed) s += '<h3>One-on-One Meetings</h3>' + tableHtml_(oo.entries, ['name', 'date', 'reason', 'concerns', 'feedback', 'support', 'actionSteps', 'followUp'], ['Barber', 'Date', 'Reason', 'Concerns', 'Feedback', 'Support', 'Action', 'Follow-up']);
  }
  if (wk === 'fifth' && mon.fifth) s += kvHtml_('Notes', mon.fifth.notes);
  return s;
}

// ===========================================================================
// ORDER LIST — a separate, action-ready email of what needs ordering
// ===========================================================================
/** Collects every checklist item with an Order quantity, from any week. */
function orderItems_(data) {
  var mon = (data && data.monthly) || {};
  var out = [];
  var push = function (rows, fallbackCat) {
    (rows || []).forEach(function (r) {
      var qty = num_(r.order);
      if (qty > 0) out.push({
        category: clean_(r.category, 60) || fallbackCat,
        item: clean_(r.item, 120),
        count: clean_(r.count, 20),
        order: qty,
        delivered: (r.delivered === true || r.delivered === 'Yes') ? 'Yes' : clean_(r.delivered, 20)
      });
    });
  };
  if (mon.second) { push(mon.second.productOrder, 'Product'); push(mon.second.productMisc, 'Other products'); }
  if (mon.third) { push(mon.third.supplyOrder, 'Supplies'); push(mon.third.supplyMisc, 'Miscellaneous'); }
  return out;
}

function orderListHtml_(items, data, ref) {
  var m = (data && data.manager) || {};
  var byCat = {}, order = [];
  items.forEach(function (r) {
    if (!byCat[r.category]) { byCat[r.category] = []; order.push(r.category); }
    byCat[r.category].push(r);
  });
  var s = '<div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a">' +
    '<h2 style="font-family:Georgia,serif;margin:0 0 2px">Order List</h2>' +
    '<div style="color:#b8912a;font-style:italic;margin-bottom:10px">Barber &amp; Co. Miami</div>' +
    '<p style="font-size:13px;margin:0 0 12px">' +
      '<b>Location:</b> ' + esc_(m.storeLocation) + '<br>' +
      '<b>Requested by:</b> ' + esc_(m.name) + '<br>' +
      '<b>Week:</b> ' + esc_(m.weekStart) + (m.weekEnd ? ' to ' + esc_(m.weekEnd) : '') + '<br>' +
      '<b>Reference:</b> ' + esc_(ref) + '</p>';
  order.forEach(function (cat) {
    s += '<h3 style="font-size:13px;text-transform:uppercase;letter-spacing:.5px;color:#b8912a;margin:14px 0 4px">' + esc_(cat) + '</h3>' +
      '<table style="width:100%;border-collapse:collapse;font-size:12px">' +
      '<tr><th style="border:1px solid #ccc;padding:5px 7px;background:#faf3df;text-align:left">Item</th>' +
      '<th style="border:1px solid #ccc;padding:5px 7px;background:#faf3df;text-align:left">On Hand</th>' +
      '<th style="border:1px solid #ccc;padding:5px 7px;background:#faf3df;text-align:left">ORDER</th>' +
      '<th style="border:1px solid #ccc;padding:5px 7px;background:#faf3df;text-align:left">Delivered</th></tr>';
    byCat[cat].forEach(function (r) {
      s += '<tr><td style="border:1px solid #ccc;padding:5px 7px">' + esc_(r.item) + '</td>' +
        '<td style="border:1px solid #ccc;padding:5px 7px">' + esc_(r.count) + '</td>' +
        '<td style="border:1px solid #ccc;padding:5px 7px;font-weight:bold">' + esc_(String(r.order)) + '</td>' +
        '<td style="border:1px solid #ccc;padding:5px 7px">' + esc_(r.delivered) + '</td></tr>';
    });
    s += '</table>';
  });
  s += '<p style="color:#777;font-size:11px;margin-top:16px">' + items.length + ' item(s) to order · Reference ' + esc_(ref) + '</p></div>';
  return s;
}

function orderListText_(items, data, ref) {
  var m = (data && data.manager) || {};
  var L = ['ORDER LIST — Barber & Co. Miami', '',
    'Location:     ' + clean_(m.storeLocation),
    'Requested by: ' + clean_(m.name),
    'Week:         ' + clean_(m.weekStart) + (m.weekEnd ? ' to ' + clean_(m.weekEnd) : ''),
    'Reference:    ' + ref, ''];
  var cat = '';
  items.forEach(function (r) {
    if (r.category !== cat) { cat = r.category; L.push('--- ' + cat + ' ---'); }
    L.push('  ' + r.item + '  |  on hand: ' + (r.count || '-') + '  |  ORDER: ' + r.order + (r.delivered ? '  |  delivered: ' + r.delivered : ''));
  });
  L.push('', items.length + ' item(s) to order.');
  return L.join('\n');
}

/** Sends the order list as its own email. Returns true when sent. */
function sendOrderEmail_(data, ref, to) {
  var items = orderItems_(data);
  if (!items.length) return false;
  var m = (data && data.manager) || {};
  var subject = 'Order List – ' + (clean_(m.storeLocation, 60) || 'Location') +
    ' – ' + (clean_(m.weekStart, 30) || '') + (m.weekEnd ? ' to ' + clean_(m.weekEnd, 30) : '');
  try {
    MailApp.sendEmail({
      to: to || (cfg('OFFICE_EMAIL') + (cfg('ORDER_EMAIL') ? ',' + cfg('ORDER_EMAIL') : '')),
      subject: subject,
      body: orderListText_(items, data, ref),
      htmlBody: orderListHtml_(items, data, ref),
      name: 'Barber & Co. Orders'
    });
    audit_('ORDER LIST EMAILED', { ref: ref, manager: m.name, location: m.storeLocation, fileCount: items.length, status: 'SENT' });
    return true;
  } catch (err) {
    logError_(err);
    return false;
  }
}

/**
 * Menu: email approve/reject buttons for the selected report. Lets any report
 * already in the sheet — including ones submitted before this feature existed —
 * be approved from your inbox.
 */
function menuEmailApprovalLink() {
  var ui = SpreadsheetApp.getUi();
  var sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getName() !== 'Responses') { ui.alert('Select a report row on the "Responses" tab first.'); return; }
  var row = sheet.getActiveRange().getRow();
  if (row < 2) { ui.alert('Select a report row (not the header).'); return; }

  var ref = String(sheet.getRange(row, 1).getValue() || '');
  if (!ref) { ui.alert('That row has no reference number.'); return; }
  var manager = String(sheet.getRange(row, 3).getValue() || '');
  var location = String(sheet.getRange(row, 4).getValue() || '');
  var weekStart = String(sheet.getRange(row, 5).getValue() || '');
  var weekEnd = String(sheet.getRange(row, 6).getValue() || '');

  var buttons = decisionButtonsHtml_(ref);
  if (!buttons) { ui.alert('Approval links are unavailable — the web app URL could not be read.'); return; }

  var to = cfg('ADMIN_EMAIL') || cfg('OFFICE_EMAIL');
  try {
    MailApp.sendEmail({
      to: to,
      subject: 'Approve report – ' + (location || 'Location') + ' – ' + (manager || 'Manager') + ' – ' + ref,
      body: 'Approve or reject ' + ref + ' (' + manager + ', ' + location + ', ' +
            weekStart + (weekEnd ? ' to ' + weekEnd : '') + ') using the buttons in this email.',
      htmlBody: '<div style="font-family:Helvetica,Arial,sans-serif">' +
        '<h2 style="font-family:Georgia,serif;margin:0 0 2px">Approve Report</h2>' +
        '<div style="color:#b8912a;font-style:italic;margin-bottom:12px">Barber &amp; Co. Miami</div>' +
        '<p style="font-size:13px"><b>Reference:</b> ' + esc_(ref) + '<br>' +
        '<b>Manager:</b> ' + esc_(manager) + '<br><b>Location:</b> ' + esc_(location) + '<br>' +
        '<b>Week:</b> ' + esc_(weekStart) + (weekEnd ? ' to ' + esc_(weekEnd) : '') + '</p>' +
        buttons + '</div>',
      name: 'Barber & Co. Manager Reports'
    });
    audit_('APPROVAL LINK EMAILED', { ref: ref, manager: manager, location: location, status: 'SENT' });
    ui.alert('Approval email for ' + ref + ' sent to ' + to + '.');
  } catch (err) {
    logError_(err);
    ui.alert('Could not send the approval email — see the Errors tab.');
  }
}

/** Menu: email the order list for the selected report (works for past reports). */
function menuEmailOrderList() {
  var ui = SpreadsheetApp.getUi();
  var sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getName() !== 'Responses') { ui.alert('Select a report row on the "Responses" tab first.'); return; }
  var row = sheet.getActiveRange().getRow();
  if (row < 2) { ui.alert('Select a report row (not the header).'); return; }

  var ref = String(sheet.getRange(row, 1).getValue() || '');
  var jsonCell = String(sheet.getRange(row, 18).getValue() || '');
  if (!jsonCell) { ui.alert('No stored data found for that row.'); return; }

  var data;
  try { data = JSON.parse(jsonCell); }
  catch (e) { ui.alert('Could not read the stored data for ' + ref + '.'); return; }

  var items = orderItems_(data);
  if (!items.length) { ui.alert('That report has no items with an order quantity.'); return; }
  ui.alert(sendOrderEmail_(data, ref, cfg('OFFICE_EMAIL'))
    ? 'Order list for ' + ref + ' (' + items.length + ' item(s)) emailed to ' + cfg('OFFICE_EMAIL') + '.'
    : 'Could not send the order list — see the Errors tab.');
}

// ===========================================================================
// REVIEW → APPROVAL → OFFICIAL DRIVE
// Nothing reaches the official MER folder until an admin marks it APPROVED.
// ===========================================================================
function reviewColumn_(sheet) {
  var head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  for (var i = 0; i < head.length; i++) if (String(head[i]).trim() === 'Review Status') return i + 1;
  var col = sheet.getLastColumn() + 1;
  sheet.getRange(1, col).setValue('Review Status').setFontWeight('bold');
  return col;
}

function setReviewStatus_(ref, status) {
  try {
    var sheet = getSpreadsheet_().getSheetByName('Responses');
    if (!sheet) return;
    var col = reviewColumn_(sheet);
    var refs = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
    for (var i = refs.length - 1; i >= 0; i--) {
      if (refs[i][0] === ref) { sheet.getRange(i + 1, col).setValue(status); return; }
    }
  } catch (e) { logError_(e); }
}

/** Current review status for a reference (latest matching row), or ''. */
function getReviewStatus_(ref) {
  try {
    var sheet = getSpreadsheet_().getSheetByName('Responses');
    if (!sheet) return '';
    var col = reviewColumn_(sheet);
    var refs = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
    for (var i = refs.length - 1; i >= 0; i--) {
      if (refs[i][0] === ref) return String(sheet.getRange(i + 1, col).getValue() || '');
    }
  } catch (e) { logError_(e); }
  return '';
}

// ---- Per-location official folders (tab: "Location Folders") ---------------
var LOC_HEADERS = ['Store Location', 'Official Drive Folder Link', 'Notes'];

/** Creates the location→folder mapping tab, seeded with the known locations. */
function ensureLocationSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Location Folders');
  if (sh) return sh;
  sh = ss.insertSheet('Location Folders');
  sh.appendRow(LOC_HEADERS);
  sh.getRange(1, 1, 1, LOC_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  [['Miami / Edgewater', 'https://drive.google.com/drive/folders/1Vh-n2KXQhwVw7dqILlHQtSilTJrOPbIx', ''],
   ['Pinecrest', 'https://drive.google.com/drive/folders/1GgcPziZUI8u6TTmCDfv1XBIolJ49WY6i', ''],
   ['Studio', 'https://drive.google.com/drive/folders/1VsDG73FyrEF6t5si7n36MF4wQUfI36Kr', ''],
   ['Default', '', 'Used when a location has no folder of its own']].forEach(function (r) { sh.appendRow(r); });
  sh.setColumnWidth(2, 420);
  return sh;
}

/** Pulls the folder id out of a Drive link (or accepts a bare id). */
function folderIdFromUrl_(v) {
  var s = clean_(v, 300);
  if (!s) return '';
  var m = s.match(/folders\/([A-Za-z0-9_\-]+)/);
  if (m) return m[1];
  m = s.match(/[?&]id=([A-Za-z0-9_\-]+)/);
  if (m) return m[1];
  return /^[A-Za-z0-9_\-]{15,}$/.test(s) ? s : '';
}

/** Folder for a given store location, falling back to Default, then the property. */
function officialFolder_(location) {
  var id = '';
  try {
    var sh = ensureLocationSheet_();
    if (sh.getLastRow() > 1) {
      var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
      var wanted = clean_(location, 80).toLowerCase();
      var fallback = '';
      for (var i = 0; i < rows.length; i++) {
        var name = clean_(rows[i][0], 80).toLowerCase();
        var fid = folderIdFromUrl_(rows[i][1]);
        if (!fid) continue;
        if (name === 'default') fallback = fid;
        else if (wanted && name === wanted) { id = fid; break; }
      }
      if (!id) id = fallback;
    }
  } catch (e) { logError_(e); }
  if (!id) id = folderIdFromUrl_(cfg('OFFICIAL_FOLDER_ID'));
  if (!id) return null;
  try { return DriveApp.getFolderById(id); } catch (e) { logError_(e); return null; }
}

/**
 * Files an approved report into the official MER folder, organised by
 * OFFICIAL FOLDER ▸ <year> ▸ <month> ▸ <ref - manager>.
 * Returns a human-readable result string.
 */
function fileApproved_(ref) {
  var sheet = getSpreadsheet_().getSheetByName('Responses');
  if (!sheet) return 'No Responses sheet.';
  var lastCol = sheet.getLastColumn();
  var refs = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
  var rowIdx = -1;
  for (var i = refs.length - 1; i >= 1; i--) if (refs[i][0] === ref) { rowIdx = i + 1; break; }
  if (rowIdx < 0) return 'Reference ' + ref + ' not found.';

  var row = sheet.getRange(rowIdx, 1, 1, lastCol).getValues()[0];
  var manager = String(row[2] || 'Manager');
  var location = String(row[3] || '');
  var weekStart = String(row[4] || '');
  var weekEnd = String(row[5] || '');
  var stagingUrl = String(row[16] || '');

  var dest = officialFolder_(location);
  if (!dest) {
    setReviewStatus_(ref, STATUS.FAILED);
    return 'No official folder set for "' + location + '". Add its link on the "Location Folders" tab, then approve again.';
  }

  try {
    setReviewStatus_(ref, STATUS.UPLOAD_PENDING);

    // Match the shop's real filing tree: [Finance] → location → year → month
    // → week-range folder like "(December 29 - January 4)". Each level below
    // the location is found if it exists and created if it doesn't (a new
    // week, month, or year) — filing is fully hands-free.
    var weekName = weekFolderName_(weekStart, weekEnd);
    var parent = filingParent_(dest, location, weekStart, weekEnd);
    var target = childFolder_(parent, weekName);

    var moved = 0, already = 0;
    // Always file the formatted report itself, rebuilt from the stored data,
    // so the week folder gets "MER - <ref>.pdf" even when nothing was uploaded.
    // Anything already in the week folder is never saved twice.
    var pdfName = 'MER - ' + ref + '.pdf';
    if (fileExists_(target, pdfName)) {
      already++;
    } else {
      var pdf = reportPdf_(row, ref);
      if (pdf) { target.createFile(pdf); moved++; }
    }
    if (stagingUrl) {
      var m = stagingUrl.match(/folders\/([A-Za-z0-9_\-]+)/);
      if (m) {
        var staging = DriveApp.getFolderById(m[1]);
        var files = staging.getFiles();
        while (files.hasNext()) {
          var f = files.next();
          var nm = f.getName();
          var pretty = nm.indexOf('__') > -1 ? nm.slice(nm.indexOf('__') + 2) : nm;
          if (fileExists_(target, pretty)) { already++; continue; }
          f.makeCopy(pretty, target);
          moved++;
        }
      }
    }
    // Per Nicole (Oct 13, 2026): only count as FILED when files actually moved.
    // If nothing moved, mark as FAILED and alert so it doesn't silently vanish.
    if (moved === 0 && already === 0) {
      setReviewStatus_(ref, STATUS.FAILED);
      audit_('DRIVE FILING FAILED', { ref: ref, manager: manager, status: STATUS.FAILED, detail: 'No files moved to ' + target.getUrl() });
      alertAdmin_('Drive filing failed', 'Reference ' + ref + ' filed 0 files into the official folder. It may need manual filing. Target: ' + target.getUrl());
      return 'Filing failed for ' + ref + ' — 0 files moved, see Audit Log.';
    }
    setReviewStatus_(ref, STATUS.COMPLETED);
    audit_('FILED TO OFFICIAL DRIVE', { ref: ref, manager: manager, fileCount: moved, status: STATUS.COMPLETED, detail: target.getUrl() });
    return 'Filed ' + ref + ' (' + moved + ' file(s)' + (already ? ', ' + already + ' already filed — not saved twice' : '') + ') → ' + weekName;
  } catch (err) {
    logError_(err);
    setReviewStatus_(ref, STATUS.FAILED);
    audit_('DRIVE FILING FAILED', { ref: ref, manager: manager, status: STATUS.FAILED, detail: String(err && err.message ? err.message : err) });
    alertAdmin_('Drive filing failed', 'Reference ' + ref + ' could not be filed into the official folder. It remains in staging. Error: ' + err);
    return 'Filing failed for ' + ref + ' — see Audit Log.';
  }
}

/** True when a file with this exact name already exists in the folder. */
function fileExists_(folder, name) {
  try { return !!name && folder.getFilesByName(name).hasNext(); } catch (e) { return false; }
}

/**
 * Rebuilds the formatted report as a PDF from the stored row data, so filing
 * always includes the MER itself. Returns null when the row can't be rebuilt.
 */
function reportPdf_(row, ref) {
  try {
    var data = JSON.parse(String(row[17] || '{}'));
    if (!data || !data.manager) return null;
    var stamp = String(row[1] || '');
    var html = buildReportHtml_(data, ref, stamp, String(row[16] || ''));
    return Utilities.newBlob(html, 'text/html', 'report.html').getAs('application/pdf')
      .setName('MER - ' + ref + '.pdf');
  } catch (err) { logError_(err); return null; }
}

/** Parses a yyyy-MM-dd string without timezone drift. Returns null if unusable. */
function parseYmd_(s) {
  var m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) {
    var d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }
  return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
}

/**
 * Week folder named the way the shop already files, e.g.
 * "(December 29 - January 4)". Falls back to the start date alone when the
 * end date is missing.
 */
function weekFolderName_(weekStart, weekEnd) {
  var a = parseYmd_(weekStart), b = parseYmd_(weekEnd);
  if (!a && !b) return '(Undated)';
  if (!a) a = b;
  var fmt = function (d) { return Utilities.formatDate(d, tz_(), 'MMMM d'); };
  if (!b) return '(' + fmt(a) + ')';
  return '(' + fmt(a) + ' - ' + fmt(b) + ')';
}

/** Year of the week, used only to match an existing year folder. */
function weekYear_(weekStart) {
  var d = parseYmd_(weekStart);
  return d ? Utilities.formatDate(d, tz_(), 'yyyy') : '';
}

/**
 * Picks where the week folder belongs, walking the shop's real filing tree
 * from the configured folder: an optional location level (used when the
 * configured folder is a shared parent like "Finance" holding one folder per
 * location, e.g. "Edgewater"), then an optional "Weekly MER" level, then
 * year, then month. A week belongs to the month its MONDAY falls in, so an
 * Aug 31 - Sep 6 week files under August (cross-month weeks stay whole).
 * Existing folders are matched
 * loosely ("8. August 2026" matches "August 2026"; "Edgewater" matches
 * "Miami / Edgewater"). Year and month folders are created when missing —
 * years as plain "2027" (only where the tree already files by year), months
 * in the shop's numbered style "1. January 2027". Location and "Weekly MER"
 * folders are never created — when absent, filing continues from the level
 * above.
 */
function filingParent_(dest, location, weekStart, weekEnd) {
  // Per Nicole (Oct 13, 2026): file by the month the MONDAY (weekStart) falls in,
  // so cross-month weeks stay whole and don't get split.
  var d = parseYmd_(weekStart) || parseYmd_(weekEnd);
  if (!d) return dest;
  var node = locationChild_(dest, location) || dest;
  var mer = childContaining_(node, 'weekly mer');
  if (mer) node = mer;
  var label = Utilities.formatDate(d, tz_(), 'MMMM yyyy');
  var hit = childContaining_(node, label);
  if (hit) return hit;
  var yearName = Utilities.formatDate(d, tz_(), 'yyyy');
  var yr = existingChild_(node, yearName);
  if (!yr && usesYearFolders_(node)) yr = childFolder_(node, yearName);
  if (yr) {
    node = yr;
    var inYr = childContaining_(yr, label);
    if (inYr) return inYr;
  }
  return childFolder_(node, (d.getMonth() + 1) + '. ' + label);
}

/**
 * Finds the existing subfolder for a report's location inside a shared
 * parent folder, matching loosely in both directions ("Edgewater" matches
 * "Miami / Edgewater"). Returns null when none matches — never creates one.
 */
function locationChild_(parent, location) {
  var loc = String(location || '').toLowerCase();
  if (!loc) return null;
  var tokens = loc.split(/[^a-z]+/).filter(function (t) { return t.length > 2; });
  try {
    var it = parent.getFolders();
    while (it.hasNext()) {
      var f = it.next();
      var name = String(f.getName()).toLowerCase().trim();
      if (!name) continue;
      if (loc.indexOf(name) !== -1) return f;
      for (var i = 0; i < tokens.length; i++) {
        if (name.indexOf(tokens[i]) !== -1) return f;
      }
    }
  } catch (e) {}
  return null;
}

/** True when the folder already files by year — it has a "2026"-style child. */
function usesYearFolders_(parent) {
  try {
    var it = parent.getFolders();
    while (it.hasNext()) {
      if (/^\d{4}$/.test(String(it.next().getName()).trim())) return true;
    }
  } catch (e) {}
  return false;
}

/** Existing child folder whose name contains the text (case-insensitive), or null. */
function childContaining_(parent, text) {
  try {
    var want = String(text || '').toLowerCase();
    if (!want) return null;
    var it = parent.getFolders();
    while (it.hasNext()) {
      var f = it.next();
      if (String(f.getName()).toLowerCase().indexOf(want) !== -1) return f;
    }
  } catch (e) {}
  return null;
}

/** Returns an existing child folder, or null. Never creates one. */
function existingChild_(parent, name) {
  try {
    var it = parent.getFoldersByName(name);
    return it.hasNext() ? it.next() : null;
  } catch (e) { return null; }
}

function childFolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// ===========================================================================
// OFFICE DOCUMENTS — commission payouts, hostess hours, bank & checks,
// monthly expense reports. Admin-only; filed straight into Drive (no review
// step), with an email notification, a sheet row, and an audit entry.
// ===========================================================================
var OFFICE_TYPES = {
  commission: { label: 'Commission Payout', perLocation: true, period: 'week' },
  hostess: { label: 'Hostess Hours Report', perLocation: true, period: 'week' },
  bank: { label: 'Bank & Checks', perLocation: false, period: 'week' },
  expense: { label: 'Monthly Expense Report', perLocation: false, period: 'month' },
  // Extra receipts (Amazon / Instacart / anything forwarded to Spark) file
  // into that shop's weekly MER folder, right next to the MER and its receipts.
  receipts: { label: 'Extra Receipts', perLocation: true, period: 'week', merTree: true }
};
var OFFICE_EXTRA_EXT = ['xlsx', 'xls', 'csv'];
var OFFICE_EXTRA_MIME = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel', 'text/csv', 'application/csv'
];
var OFFICE_HEADERS = ['Reference #', 'Filed At', 'Submitted By', 'Document Type', 'Location', 'Period', 'Files', 'Destination', 'Status'];
var OFFICE_FOLDER_HEADERS = ['Document / Location', 'Drive Folder Link', 'Notes'];
// Commission - Payouts month folders were created without a year during 2026
// ("8. August"); they are matched by month name for that year only. From 2027
// on, a year folder is created and months live inside it.
var LEGACY_YEARLESS_YEAR = '2026';

function handleOfficeDoc_(data, mgr, isAdmin) {
  if (!isAdmin) {
    audit_('OFFICE DOC BLOCKED', { manager: mgr.name, verification: 'OK', status: STATUS.REJECTED, detail: 'Not an admin' });
    return json({ status: 'error', message: 'Only admins can file office documents.' });
  }
  var t = OFFICE_TYPES[String(data.docType || '')];
  if (!t) return json({ status: 'error', message: 'Please choose a document type.' });
  var location = clean_(data.location, 60);
  if (t.perLocation && !location) return json({ status: 'error', message: 'Please choose a location.' });

  var d1 = null, d2 = null, monthDate = null, periodText = '';
  if (t.period === 'week') {
    d1 = parseYmd_(clean_(data.weekStart, 20));
    d2 = parseYmd_(clean_(data.weekEnd, 20));
    if (!d1 || !d2) return json({ status: 'error', message: 'Please pick the week start and end dates.' });
    periodText = weekFolderName_(clean_(data.weekStart, 20), clean_(data.weekEnd, 20));
  } else {
    monthDate = parseYmd_(clean_(data.month, 20) + '-01');
    if (!monthDate) return json({ status: 'error', message: 'Please pick the month.' });
    periodText = Utilities.formatDate(monthDate, tz_(), 'MMMM yyyy');
  }

  var screen = screenFiles_(data, { extraExt: OFFICE_EXTRA_EXT, extraMime: OFFICE_EXTRA_MIME });
  if (!screen.ok) {
    audit_('OFFICE DOC SCREENING FAILED', { manager: mgr.name, location: location, screening: 'BLOCKED', status: STATUS.QUARANTINED, detail: screen.problems.join(' | ') });
    return json({ status: 'error', message: screen.problems.join(' ') });
  }
  if (!screen.files.length) return json({ status: 'error', message: 'Please attach at least one file.' });

  // Idempotent: a retried submission reports the first result, files nothing twice.
  var cache = CacheService.getScriptCache();
  var subId = sanitizeToken_(data.submissionId) || Utilities.getUuid();
  var key = 'od_' + subId;
  var prior = cache.get(key);
  if (prior) { prior = JSON.parse(prior); return json({ status: 'success', ref: prior.ref, filedTo: prior.filedTo, duplicate: true }); }

  var target;
  if (t.merTree) {
    // Receipts go into the same weekly folder the MER files to.
    var dest = officialFolder_(location);
    if (!dest) return json({ status: 'error', message: 'No official folder set for "' + location + '". Check the "Location Folders" tab.' });
    var ws = clean_(data.weekStart, 20), we = clean_(data.weekEnd, 20);
    target = childFolder_(filingParent_(dest, location, ws, we), weekFolderName_(ws, we));
  } else {
    var base = officeBase_(String(data.docType), location);
    if (!base) return json({ status: 'error', message: 'No Drive folder is set up for that document type. Check the "Office Folders" tab in the spreadsheet.' });
    target = (data.docType === 'expense') ? base : officeMonthParent_(base, t.period === 'week' ? d2 : monthDate);
  }

  var now = new Date();
  var ref = makeOfficeRef_(now);
  var names = [];
  for (var i = 0; i < screen.files.length; i++) {
    var f = screen.files[i];
    var nm = uniqueName_(target, officeFileName_(String(data.docType), periodText, i, screen.files.length, f.name));
    var parts = String(f.dataUrl).split(',');
    target.createFile(Utilities.newBlob(Utilities.base64Decode(parts[1] || parts[0]), f.type, nm));
    names.push(nm);
  }

  saveOfficeRow_(ref, now, mgr.name, t.label, location, periodText, names, target.getUrl());
  audit_('OFFICE DOC FILED', {
    ref: ref, manager: mgr.name, location: location || 'ALL', fileCount: names.length,
    fileNames: names, verification: 'OK', screening: 'PASSED', status: STATUS.COMPLETED, detail: target.getUrl()
  });
  sendOfficeEmail_(ref, mgr.name, t.label, location, periodText, names, target);
  cache.put(key, JSON.stringify({ ref: ref, filedTo: target.getName() }), 21600);

  return json({ status: 'success', ref: ref, filedTo: target.getName(), files: names.length });
}

/** The Drive folder configured for a document type (per location for commission/hostess). */
function officeBase_(docType, location) {
  var sh = ensureOfficeFolderSheet_();
  var rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues() : [];
  var wantLabel = docType === 'bank' ? 'bank' : docType === 'expense' ? 'monthly expense' : 'commission';
  var loc = String(location || '').toLowerCase();
  var locTokens = loc.split(/[^a-z]+/).filter(function (tk) { return tk.length > 2; });
  for (var i = 0; i < rows.length; i++) {
    var name = String(rows[i][0] || '').toLowerCase();
    var id = folderIdFromUrl_(rows[i][1]);
    if (!id || name.indexOf(wantLabel) === -1) continue;
    if (wantLabel === 'commission') {
      var match = false;
      for (var j = 0; j < locTokens.length; j++) if (name.indexOf(locTokens[j]) !== -1) { match = true; break; }
      if (!match) continue;
    }
    try { return DriveApp.getFolderById(id); } catch (e) { return null; }
  }
  return null;
}

/** Creates the office-folder mapping tab, seeded with the shop's real folders. */
function ensureOfficeFolderSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Office Folders');
  if (sh) return sh;
  sh = ss.insertSheet('Office Folders');
  sh.appendRow(OFFICE_FOLDER_HEADERS);
  sh.getRange(1, 1, 1, OFFICE_FOLDER_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  [['Bank & Checks', 'https://drive.google.com/drive/folders/1qUsSn1tBvIujKwJ10DxFDA3Jf_rxUJep', 'Finance root since Oct 2026 cleanup (was Bank & Checks - Old)'],
   ['Monthly Expense Report', 'https://drive.google.com/drive/folders/13Wa9fxdb1SU9kmbSj5dTirkoTvgwU-U1', ''],
   ['Commission - Edgewater', 'https://drive.google.com/drive/folders/18Dt2CcDMiH7zoV7cp6_ctan1tRTS6UA6', 'Hostess hours file here too'],
   ['Commission - Pinecrest', 'https://drive.google.com/drive/folders/1GgcPziZUI8u6TTmCDfv1XBIolJ49WY6i', 'Hostess hours file here too'],
   ['Commission - Studio', 'https://drive.google.com/drive/folders/1VsDG73FyrEF6t5si7n36MF4wQUfI36Kr', 'Hostess hours file here too']
  ].forEach(function (r) { sh.appendRow(r); });
  sh.setColumnWidth(2, 420);
  return sh;
}

/**
 * The month folder a document belongs in, matching each folder set's own
 * convention: "8. August 2026" style is matched or created in place; a year
 * folder is used when one exists; the 2026 year-less commission months
 * ("8. August") are matched by month name; and from 2027 on, a year-less tree
 * gets a year folder created automatically with months inside it.
 */
function officeMonthParent_(base, d) {
  var label = Utilities.formatDate(d, tz_(), 'MMMM yyyy');
  var hit = childContaining_(base, label);
  if (hit) return hit;
  var yearName = Utilities.formatDate(d, tz_(), 'yyyy');
  var numbered = (d.getMonth() + 1) + '. ' + label;
  var yr = existingChild_(base, yearName);
  if (yr) return childContaining_(yr, label) || childFolder_(yr, numbered);
  if (yearName === LEGACY_YEARLESS_YEAR) {
    var monthOnly = Utilities.formatDate(d, tz_(), 'MMMM');
    try {
      var it = base.getFolders();
      while (it.hasNext()) {
        var f = it.next(), nm = String(f.getName());
        if (!/\d{4}/.test(nm) && nm.toLowerCase().indexOf(monthOnly.toLowerCase()) !== -1) return f;
      }
    } catch (e) {}
    // Created in the siblings' own style, so each tree stays uniform.
    return monthChildStyle_(base) === 'yearless'
      ? childFolder_(base, (d.getMonth() + 1) + '. ' + monthOnly)
      : childFolder_(base, numbered);
  }
  if (monthChildStyle_(base) === 'yearless') {
    return childFolder_(childFolder_(base, yearName), numbered);
  }
  return childFolder_(base, numbered);
}

var MONTH_NAME_RE = /(january|february|march|april|may|june|july|august|september|october|november|december)/i;

/** 'yeared' when month folders carry a year, 'yearless' when not, '' when neither. */
function monthChildStyle_(base) {
  try {
    var style = '';
    var it = base.getFolders();
    while (it.hasNext()) {
      var nm = String(it.next().getName());
      if (!MONTH_NAME_RE.test(nm)) continue;
      if (/\d{4}/.test(nm)) return 'yeared';
      style = 'yearless';
    }
    return style;
  } catch (e) { return ''; }
}

/** File name in the shop's convention for each document type. */
function officeFileName_(docType, periodText, index, total, origName) {
  var base;
  if (docType === 'expense') base = periodText;                       // "September 2026"
  else if (docType === 'hostess') base = 'Hostess Hours Report ' + periodText;
  else if (docType === 'receipts') base = 'Receipt ' + periodText;    // "Receipt (September 7 - September 13)"
  else base = periodText;                                             // "(September 7 - September 13)"
  if (total > 1) base += ' - ' + (index + 1);
  var ext = extOf_(origName);
  return ext ? base + '.' + ext : base;
}

/** Never overwrites or skips: an existing name gets " (2)", " (3)", … */
function uniqueName_(folder, name) {
  if (!fileExists_(folder, name)) return name;
  var m = name.match(/^(.*?)(\.[A-Za-z0-9]+)?$/);
  var stem = m[1], ext = m[2] || '';
  for (var i = 2; i < 50; i++) {
    var candidate = stem + ' (' + i + ')' + ext;
    if (!fileExists_(folder, candidate)) return candidate;
  }
  return stem + ' ' + Date.now() + ext;
}

function makeOfficeRef_(now) {
  var d = Utilities.formatDate(now, tz_(), 'yyyyMMdd');
  var sh = ensureOfficeSheet_();
  var existing = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().forEach(function (r) { existing[String(r[0])] = true; });
  }
  var ref;
  do { ref = 'OD-' + d + '-' + randomTail_(); } while (existing[ref]);
  return ref;
}

function ensureOfficeSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Office Documents');
  if (sh) return sh;
  sh = ss.insertSheet('Office Documents');
  sh.appendRow(OFFICE_HEADERS);
  sh.getRange(1, 1, 1, OFFICE_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}

function saveOfficeRow_(ref, now, who, typeLabel, location, periodText, names, destUrl) {
  try {
    var sh = ensureOfficeSheet_();
    sh.appendRow([
      cell_(ref), Utilities.formatDate(now, tz_(), 'yyyy-MM-dd HH:mm:ss'), cell_(who),
      cell_(typeLabel), cell_(location || 'ALL'), cell_(periodText),
      cell_(names.join(', ')), destUrl, 'FILED'
    ]);
  } catch (e) { logError_(e); }
}

function sendOfficeEmail_(ref, who, typeLabel, location, periodText, names, target) {
  try {
    var subject = 'Office Document Filed – ' + typeLabel + (location ? ' – ' + location : '') + ' – ' + periodText;
    var url = target.getUrl();
    var html =
      '<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto">' +
      '<div style="font-family:Georgia,serif;font-size:24px;font-weight:800;letter-spacing:1px">BARBER &amp; CO</div>' +
      '<div style="color:#b8912a;font-style:italic;margin-bottom:16px">Miami</div>' +
      '<div style="background:#f0f7f1;border:1px solid #cfe5d3;border-radius:10px;padding:14px 18px">' +
      '<p style="margin:0 0 6px"><strong>&#9989; ' + esc_(typeLabel) + ' filed to Drive</strong></p>' +
      '<p style="margin:0;color:#444">' + esc_(who) + ' &middot; ' + (location ? esc_(location) + ' &middot; ' : '') + esc_(periodText) + '</p>' +
      '</div>' +
      '<p style="color:#444">Saved in <strong>' + esc_(target.getName()) + '</strong>:</p>' +
      '<ul>' + names.map(function (n) { return '<li>' + esc_(n) + '</li>'; }).join('') + '</ul>' +
      '<p><a href="' + url + '" style="background:#1f8a4c;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open folder</a></p>' +
      '<p style="color:#888;font-size:12px">Reference ' + esc_(ref) + ' &middot; No action needed — this was filed automatically.</p></div>';
    MailApp.sendEmail({
      to: cfg('OFFICE_EMAIL'),
      subject: subject,
      body: typeLabel + ' filed by ' + who + ' (' + periodText + '). Files: ' + names.join(', ') + '\n' + url,
      htmlBody: html
    });
  } catch (e) { logError_(e); }
}

// ===========================================================================
// AREA MANAGER CHECK-IN — Dario's Tuesday and Friday routines. Saved to the
// "Area Manager Check-ins" tab, audited, and emailed to the office.
// ===========================================================================
var AREA_SHOPS = ['Edgewater', 'Pinecrest', 'Studio'];
var AREA_HEADERS = ['Reference #', 'Submitted At', 'Type', 'Submitted By', 'Summary', 'Full Data (JSON)'];

function handleAreaCheck_(data, mgr) {
  var who = clean_(mgr.name, 80).toLowerCase();
  if (who !== 'dario' && who !== 'nicole') {
    audit_('AREA CHECK BLOCKED', { manager: mgr.name, verification: 'OK', status: STATUS.REJECTED, detail: 'Area manager check-ins are Dario only' });
    return json({ status: 'error', message: 'Only the area manager can submit check-ins.' });
  }
  var type = data.checkType === 'friday' ? 'friday' : 'tuesday';
  var check = type === 'tuesday' ? validateTuesday_(data) : validateFriday_(data);
  if (!check.ok) return json({ status: 'error', message: check.problems.join(' ') });

  var cache = CacheService.getScriptCache();
  var subId = sanitizeToken_(data.submissionId) || Utilities.getUuid();
  var key = 'am_' + subId;
  var prior = cache.get(key);
  if (prior) { prior = JSON.parse(prior); return json({ status: 'success', ref: prior.ref, duplicate: true }); }

  var now = new Date();
  var ref = 'AM-' + Utilities.formatDate(now, tz_(), 'yyyyMMdd') + '-' + randomTail_();
  try {
    var sh = ensureAreaSheet_();
    sh.appendRow([
      cell_(ref), Utilities.formatDate(now, tz_(), 'yyyy-MM-dd HH:mm:ss'),
      type === 'tuesday' ? 'Tuesday Check' : 'Friday Sales Check',
      cell_(mgr.name), cell_(check.summary), cell_(JSON.stringify(check.payload).slice(0, 45000))
    ]);
  } catch (e) { logError_(e); }
  audit_('AREA CHECK SUBMITTED', { ref: ref, manager: mgr.name, verification: 'OK', status: 'FILED', detail: (type === 'tuesday' ? 'Tuesday Check' : 'Friday Sales Check') + ' — ' + check.summary });
  sendAreaEmail_(ref, mgr.name, type, check, now);
  cache.put(key, JSON.stringify({ ref: ref }), 21600);
  return json({ status: 'success', ref: ref });
}

function ensureAreaSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Area Manager Check-ins');
  if (sh) return sh;
  sh = ss.insertSheet('Area Manager Check-ins');
  sh.appendRow(AREA_HEADERS);
  sh.getRange(1, 1, 1, AREA_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}

/** Validates the Tuesday Check. Returns {ok, problems[], payload, summary, issues}. */
function validateTuesday_(data) {
  var problems = [], issues = [];
  var shops = {};
  AREA_SHOPS.forEach(function (shop) {
    var s = (data.shops && data.shops[shop]) || {};
    var mer = clean_(s.mer, 20);
    var notes = clean_(s.notes, 1200);
    if (['All good', 'Issue found'].indexOf(mer) === -1) problems.push(shop + ': pick an answer for MER reviewed.');
    if (mer === 'Issue found' && !notes) problems.push(shop + ': notes are required when an issue is found.');
    if (mer === 'Issue found') issues.push(shop);
    shops[shop] = { mer: mer, notes: notes };
  });
  // Squire duplicates: a weekly count with a 30-merge minimum while the
  // backlog (thousands of duplicate client profiles) is being cleared.
  var dups = Math.floor(num_(data.duplicates));
  if (!(dups >= 30)) problems.push('Merge at least 30 Squire duplicates this week (there are thousands in the backlog) and enter how many you merged.');
  var careers = clean_(data.careers, 30), training = clean_(data.training, 30), campaigns = clean_(data.campaigns, 30);
  var payroll = clean_(data.payroll, 40);
  if (['Done', 'None this week'].indexOf(careers) === -1) problems.push('Pick an answer for Careers form replies.');
  if (['Yes', 'Need to reprint'].indexOf(training) === -1) problems.push('Pick an answer for Training paperwork.');
  if (['Yes', 'No holiday coming', 'Not yet'].indexOf(campaigns) === -1) problems.push('Pick an answer for Holiday campaigns.');
  if (['Updated', 'No changes this week'].indexOf(payroll) === -1) problems.push('Pick an answer for Payroll (new contractors / staff changes).');
  var sitdown = clean_(data.sitdown, 30), idea = clean_(data.idea, 1200);
  if (['Done this month', 'Scheduled', 'Not yet'].indexOf(sitdown) === -1) problems.push('Pick an answer for the monthly sit-down with Nicole.');
  var forNicole = clean_(data.forNicole, 1500);
  var summary = (issues.length ? 'Issues at: ' + issues.join(', ') : 'All good at all shops') +
    ' \u00b7 ' + dups + ' duplicates merged';
  if (training === 'Need to reprint') summary += ' \u00b7 training paperwork needs reprint';
  if (campaigns === 'Not yet') summary += ' \u00b7 holiday campaigns not scheduled yet';
  if (sitdown === 'Not yet') summary += ' \u00b7 monthly sit-down not scheduled';
  return {
    ok: problems.length === 0, problems: problems, issues: issues, summary: summary,
    payload: { shops: shops, duplicates: dups, careers: careers, training: training, campaigns: campaigns, payroll: payroll, sitdown: sitdown, idea: idea, forNicole: forNicole }
  };
}

/** Validates the Friday Sales Check. Returns {ok, problems[], payload, summary, behind[]}. */
function validateFriday_(data) {
  var problems = [], behind = [];
  var shops = {};
  AREA_SHOPS.forEach(function (shop) {
    var s = (data.shops && data.shops[shop]) || {};
    var sales = num_(s.sales), goal = num_(s.goal);
    if (!(goal > 0)) problems.push(shop + ': enter the weekly goal.');
    if (s.sales === undefined || s.sales === null || String(s.sales) === '') problems.push(shop + ': enter sales so far.');
    var pct = goal > 0 ? (sales / goal - 1) : 0;
    var isBehind = goal > 0 && pct <= -0.03;
    var campaign = clean_(s.campaign, 10), why = clean_(s.campaignWhy, 800);
    if (isBehind) {
      behind.push(shop);
      if (['Yes', 'No'].indexOf(campaign) === -1) problems.push(shop + ' is behind — answer "Campaign sent?".');
      if (campaign === 'No' && !why) problems.push(shop + ': say why no campaign was sent.');
    }
    shops[shop] = { sales: sales, goal: goal, pct: Math.round(pct * 1000) / 10, behind: isBehind, campaign: campaign, campaignWhy: why };
  });
  var summary = behind.length ? 'BEHIND (3%+): ' + behind.join(', ') : 'All shops on pace';
  return { ok: problems.length === 0, problems: problems, behind: behind, summary: summary, payload: { shops: shops } };
}

function sendAreaEmail_(ref, who, type, check, now) {
  try {
    var stamp = Utilities.formatDate(now, tz_(), "EEEE, MMMM d 'at' h:mm a");
    var title = type === 'tuesday' ? 'Tuesday Check' : 'Friday Sales Check';
    var alert = type === 'tuesday' ? check.issues.length : check.behind.length;
    var subject = "Dario's Check-in – " + title + ' – ' + Utilities.formatDate(now, tz_(), 'MMM d') +
      (alert ? ' – ⚠ ATTENTION' : ' – all good');
    var rows = '';
    AREA_SHOPS.forEach(function (shop) {
      var s = check.payload.shops[shop];
      if (type === 'tuesday') {
        rows += '<tr><td style="padding:6px 10px;font-weight:700">' + esc_(shop) + '</td>' +
          '<td style="padding:6px 10px;color:' + (s.mer === 'Issue found' ? '#a3271a' : '#1f8a4c') + '">MER: ' + esc_(s.mer) + '</td></tr>' +
          (s.notes ? '<tr><td></td><td style="padding:0 10px 8px;color:#555;font-size:13px">📝 ' + esc_(s.notes) + '</td></tr>' : '');
      } else {
        rows += '<tr><td style="padding:6px 10px;font-weight:700">' + esc_(shop) + '</td>' +
          '<td style="padding:6px 10px">' + money_(s.sales) + ' / ' + money_(s.goal) + '</td>' +
          '<td style="padding:6px 10px;font-weight:700;color:' + (s.behind ? '#a3271a' : '#1f8a4c') + '">' +
          (s.pct >= 0 ? '+' : '') + s.pct + '%' + (s.behind ? ' — BEHIND' : '') + '</td>' +
          '<td style="padding:6px 10px">' + (s.behind ? ('Campaign: ' + esc_(s.campaign) + (s.campaignWhy ? ' — ' + esc_(s.campaignWhy) : '')) : '') + '</td></tr>';
      }
    });
    var extra = '';
    if (type === 'tuesday') {
      var p = check.payload;
      extra = '<p style="color:#444">Squire duplicates merged: <b>' + p.duplicates + '</b> (min 30) \u00b7 Payroll: <b>' + esc_(p.payroll) + '</b> \u00b7 Sit-down with Nicole: <b>' + esc_(p.sitdown) + '</b>' + (p.idea ? ' \u00b7 Idea: ' + esc_(p.idea) : '') + ' \u00b7 Careers replies: <b>' + esc_(p.careers) + '</b> · Training paperwork: <b>' + esc_(p.training) +
        '</b> · Holiday campaigns: <b>' + esc_(p.campaigns) + '</b></p>' +
        (p.forNicole ? '<div style="background:#fdf6e3;border:1px solid #e8d48a;border-radius:8px;padding:10px 14px"><b>For Nicole:</b> ' + esc_(p.forNicole) + '</div>' : '');
    }
    var html =
      '<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto">' +
      '<div style="font-family:Georgia,serif;font-size:24px;font-weight:800;letter-spacing:1px">BARBER &amp; CO</div>' +
      '<div style="color:#b8912a;font-style:italic;margin-bottom:14px">Check-in \u00b7 Dario</div>' +
      '<p><b>' + esc_(title) + '</b> — submitted by ' + esc_(who) + ' on ' + stamp + '</p>' +
      '<p style="font-size:15px;' + (alert ? 'color:#a3271a;font-weight:700' : 'color:#1f8a4c') + '">' + esc_(check.summary) + '</p>' +
      '<table style="border-collapse:collapse;width:100%;border:1px solid #eee">' + rows + '</table>' + extra +
      '<p style="color:#888;font-size:12px">Reference ' + esc_(ref) + ' · Logged in the "Area Manager Check-ins" tab.</p></div>';
    MailApp.sendEmail({
      to: cfg('AREA_EMAIL') || cfg('OFFICE_EMAIL'),
      subject: subject,
      body: title + ' by ' + who + ' — ' + check.summary + ' (ref ' + ref + ')',
      htmlBody: html
    });
  } catch (e) { logError_(e); }
}

// ===========================================================================
// KRYSTAL'S CHECK-IN — Sun-Mon payroll, Tuesday duties (weekly + that week's
// monthly items), weekly sales vs last week, and the week-1 card expense
// check. Saved to the "Krystal Check-ins" tab, audited, and emailed.
// ===========================================================================
var K_TYPES = { payroll: 'Payroll (Sun-Mon)', tuesday: 'Tuesday Duties' };

function handleKrystalCheck_(data, mgr) {
  var who = clean_(mgr.name, 80).toLowerCase();
  if (who !== 'krystal' && who !== 'nicole') {
    audit_('K CHECK BLOCKED', { manager: mgr.name, verification: 'OK', status: STATUS.REJECTED, detail: 'Krystal check-ins are Krystal only' });
    return json({ status: 'error', message: 'Only Krystal (or Nicole) can submit this check-in.' });
  }
  var type = String(data.checkType || '');
  if (!K_TYPES[type]) return json({ status: 'error', message: 'Pick which check-in you are submitting.' });
  var check = type === 'payroll' ? validateKPayroll_(data) : validateKTuesday_(data);
  if (!check.ok) return json({ status: 'error', message: check.problems.join(' ') });

  var cache = CacheService.getScriptCache();
  var subId = sanitizeToken_(data.submissionId) || Utilities.getUuid();
  var key = 'kc_' + subId;
  var prior = cache.get(key);
  if (prior) { prior = JSON.parse(prior); return json({ status: 'success', ref: prior.ref, duplicate: true }); }

  var now = new Date();
  var ref = 'KC-' + Utilities.formatDate(now, tz_(), 'yyyyMMdd') + '-' + randomTail_();
  try {
    var sh = ensureKrystalSheet_();
    sh.appendRow([
      cell_(ref), Utilities.formatDate(now, tz_(), 'yyyy-MM-dd HH:mm:ss'), K_TYPES[type],
      cell_(mgr.name), cell_(check.summary), cell_(JSON.stringify(check.payload).slice(0, 45000))
    ]);
  } catch (e) { logError_(e); }
  audit_('K CHECK SUBMITTED', { ref: ref, manager: mgr.name, verification: 'OK', status: 'FILED', detail: K_TYPES[type] + ' — ' + check.summary });
  sendKrystalEmail_(ref, mgr.name, type, check, now);
  cache.put(key, JSON.stringify({ ref: ref }), 21600);
  return json({ status: 'success', ref: ref });
}

function ensureKrystalSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Krystal Check-ins');
  if (sh) return sh;
  sh = ss.insertSheet('Krystal Check-ins');
  sh.appendRow(AREA_HEADERS);
  sh.getRange(1, 1, 1, AREA_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}

/** A sheet cell's timestamp as a Date — handles real Date cells and text. */
function cellDate_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  var d = new Date(String(v).replace(' ', 'T'));
  if (!isNaN(d.getTime())) return d;
  d = new Date(String(v));
  return isNaN(d.getTime()) ? null : d;
}

/** Which week of the month a date falls in (1-5). */
function weekOfMonth_(d) { return Math.ceil(d.getDate() / 7); }

function validateKPayroll_(data) {
  var problems = [], flags = [];
  var payroll = clean_(data.payroll, 30), notes = clean_(data.notes, 1500);
  var resolved = clean_(data.resolved, 40), attaf = clean_(data.attaf, 20), attafWhy = clean_(data.attafWhy, 800);
  if (['All good', 'Discrepancies found'].indexOf(payroll) === -1) problems.push('Pick an answer for payroll review (hours, commissions, tips).');
  if (payroll === 'Discrepancies found') {
    if (!notes) problems.push('Describe the discrepancies you found.');
    if (['Resolved', 'Still working on it'].indexOf(resolved) === -1) problems.push('Say whether the discrepancies are resolved.');
    if (resolved === 'Still working on it') flags.push('discrepancies unresolved');
  }
  if (['Sent', 'Not yet'].indexOf(attaf) === -1) problems.push('Pick an answer for the Bank & Checks file to Attaf.');
  if (attaf === 'Not yet') {
    if (!attafWhy) problems.push('Say why the Bank & Checks file was not sent to Attaf yet.');
    flags.push('Bank & Checks not sent to Attaf');
  }
  var summary = (payroll === 'All good' ? 'Payroll all good' : 'Payroll discrepancies (' + (resolved === 'Resolved' ? 'resolved' : 'OPEN') + ')') +
    ' \u00b7 Attaf file: ' + (attaf || '?');
  return { ok: problems.length === 0, problems: problems, flags: flags, summary: summary,
    payload: { payroll: payroll, notes: notes, resolved: resolved, attaf: attaf, attafWhy: attafWhy } };
}

function validateKTuesday_(data) {
  var problems = [], flags = [];
  // --- weekly -------------------------------------------------------------
  var hires = clean_(data.hires, 40), hiresNotes = clean_(data.hiresNotes, 1000);
  var reviews = clean_(data.reviews, 40);
  if (['All in the file', 'Missing - told Dario'].indexOf(hires) === -1) problems.push('Pick an answer for new hires in the Bank & Checks file.');
  if (hires === 'Missing - told Dario') {
    if (!hiresNotes) problems.push('Say who or what is missing from the Bank & Checks file.');
    flags.push('new hires missing');
  }
  if (['Done all 3 shops', 'Not yet'].indexOf(reviews) === -1) problems.push('Pick an answer for Google reviews.');
  if (reviews === 'Not yet') flags.push('Google reviews pending');

  // --- sales vs last week (inside the Tuesday form) -----------------------
  var sales = {};
  AREA_SHOPS.forEach(function (shop) {
    var sv = (data.sales && data.sales[shop]) || {};
    var thisWeek = num_(sv.thisWeek), lastWeek = num_(sv.lastWeek);
    if (String(sv.thisWeek || '') === '') problems.push(shop + ": enter this week's sales.");
    if (!(lastWeek > 0)) problems.push(shop + ": enter last week's sales.");
    var down = lastWeek > 0 && thisWeek < lastWeek;
    var pct = lastWeek > 0 ? Math.round((thisWeek / lastWeek - 1) * 1000) / 10 : 0;
    var campaign = clean_(sv.campaign, 30), chat = clean_(sv.chat, 40);
    if (down) {
      if (['Campaign sent', 'No campaign'].indexOf(campaign) === -1) problems.push(shop + ' is down \u2014 say whether an Engage campaign was sent.');
      if (campaign === 'No campaign') {
        if (['Posted in chat', 'Not posted yet'].indexOf(chat) === -1) problems.push(shop + ': no campaign was sent \u2014 post it in the managers chat and pick an answer.');
        if (chat === 'Not posted yet') flags.push(shop + ' down, nothing posted');
      }
    }
    sales[shop] = { thisWeek: thisWeek, lastWeek: lastWeek, pct: pct, down: down, campaign: campaign, chat: chat };
  });
  var downShops = AREA_SHOPS.filter(function (x) { return sales[x].down; });
  if (downShops.length) flags.push('down vs last week: ' + downShops.join(', '));

  // --- this week's monthly section (weeks 1-4, like the manager report) ---
  var wk = weekOfMonth_(new Date());
  var m = { week: wk };
  if (wk === 1) {
    m.card = {};
    AREA_SHOPS.forEach(function (shop) {
      var cv = (data.card && data.card[shop]) || {};
      var share = clean_(cv.share, 30), notes = clean_(cv.notes, 1200);
      if (['Paid - matches', 'Mismatch'].indexOf(share) === -1) problems.push(shop + ': say whether its Chase card share matches.');
      if (share === 'Mismatch') { if (!notes) problems.push(shop + ': describe the card mismatch so Nicole can look at it.'); flags.push(shop + ' card mismatch'); }
      m.card[shop] = { share: share, notes: notes };
    });
    m.paperwork = clean_(data.paperwork, 30);
    if (['Organized', 'Needs work'].indexOf(m.paperwork) === -1) problems.push('Pick an answer for employee paperwork.');
    if (m.paperwork === 'Needs work') flags.push('paperwork needs work');
  } else if (wk === 2) {
    m.inventory = clean_(data.inventory, 30);
    m.lowItems = clean_(data.lowItems, 2000);
    if (['Done', 'Not yet'].indexOf(m.inventory) === -1) problems.push('Pick an answer for the inventory count.');
    if (m.inventory === 'Done' && !m.lowItems) problems.push('List what is running low (write "nothing low" if all stocked).');
    if (m.inventory === 'Not yet') flags.push('inventory not counted');
  } else if (wk === 3) {
    m.order = clean_(data.order, 30);
    m.orderNotes = clean_(data.orderNotes, 1500);
    if (['Done', 'Not yet'].indexOf(m.order) === -1) problems.push('Pick an answer for placing the order.');
    if (m.order === 'Not yet') { if (!m.orderNotes) problems.push('Say why the order was not placed yet.'); flags.push('order not placed'); }
  } else if (wk === 4) {
    m.delivery = clean_(data.delivery, 30);
    m.deliveryNotes = clean_(data.deliveryNotes, 1500);
    m.perfReport = clean_(data.perfReport, 30);
    if (['All delivered', 'Missing items'].indexOf(m.delivery) === -1) problems.push('Pick an answer for the order delivery.');
    if (m.delivery === 'Missing items') { if (!m.deliveryNotes) problems.push('Say what is missing from the delivery.'); flags.push('delivery missing items'); }
    if (['Done', 'Not yet'].indexOf(m.perfReport) === -1) problems.push('Pick an answer for the monthly performance report.');
    if (m.perfReport === 'Not yet') flags.push('performance report pending');
  }
  var forNicole = clean_(data.forNicole, 1500);
  var summary = (flags.length ? 'Attention: ' + flags.join(', ') : 'All duties done, all shops up') + ' (week ' + wk + ' of month)';
  return { ok: problems.length === 0, problems: problems, flags: flags, summary: summary,
    payload: { hires: hires, hiresNotes: hiresNotes, reviews: reviews, sales: sales, monthly: m, forNicole: forNicole } };
}

function sendKrystalEmail_(ref, who, type, check, now) {
  try {
    var stamp = Utilities.formatDate(now, tz_(), "EEEE, MMMM d 'at' h:mm a");
    var title = K_TYPES[type];
    var alert = (check.flags || []).length;
    var subject = "Krystal's Check-in \u2013 " + title + ' \u2013 ' + Utilities.formatDate(now, tz_(), 'MMM d') + (alert ? ' \u2013 \u26a0 ATTENTION' : ' \u2013 all good');
    var body = '';
    if (type === 'payroll') {
      var p = check.payload;
      body = '<p>Payroll review: <b>' + esc_(p.payroll) + '</b>' + (p.resolved ? ' \u00b7 ' + esc_(p.resolved) : '') + '</p>' +
        (p.notes ? '<p style="color:#555">\ud83d\udcdd ' + esc_(p.notes) + '</p>' : '') +
        '<p>Bank &amp; Checks file to Attaf: <b>' + esc_(p.attaf) + '</b>' + (p.attafWhy ? ' \u2014 ' + esc_(p.attafWhy) : '') + '</p>';
    } else {
      var t = check.payload;
      var rows = '';
      AREA_SHOPS.forEach(function (shop) {
        var sv = t.sales[shop];
        rows += '<tr><td style="padding:6px 10px;font-weight:700">' + esc_(shop) + '</td>' +
          '<td style="padding:6px 10px">' + money_(sv.thisWeek) + ' vs ' + money_(sv.lastWeek) + '</td>' +
          '<td style="padding:6px 10px;font-weight:700;color:' + (sv.down ? '#a3271a' : '#1f8a4c') + '">' + (sv.pct >= 0 ? '+' : '') + sv.pct + '%' + (sv.down ? ' \u2014 DOWN' : '') + '</td>' +
          '<td style="padding:6px 10px">' + (sv.down ? esc_(sv.campaign + (sv.campaign === 'No campaign' ? ' / ' + sv.chat : '')) : '') + '</td></tr>';
      });
      body = '<p>New hires in Bank &amp; Checks: <b>' + esc_(t.hires) + '</b>' + (t.hiresNotes ? ' \u2014 ' + esc_(t.hiresNotes) : '') + '</p>' +
        '<p>Google reviews: <b>' + esc_(t.reviews) + '</b></p>' +
        '<p style="margin-bottom:4px"><b>Sales vs last week</b></p>' +
        '<table style="border-collapse:collapse;width:100%;border:1px solid #eee">' + rows + '</table>' +
        '<p style="margin-bottom:4px"><b>Monthly \u2014 week ' + t.monthly.week + '</b></p>' +
        '<pre style="font-family:inherit;white-space:pre-wrap;color:#555;margin-top:0">' + esc_(JSON.stringify(t.monthly, null, 2)) + '</pre>' +
        (t.forNicole ? '<div style="background:#fdf6e3;border:1px solid #e8d48a;border-radius:8px;padding:10px 14px"><b>For Nicole:</b> ' + esc_(t.forNicole) + '</div>' : '');
    }
    var html =
      '<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto">' +
      '<div style="font-family:Georgia,serif;font-size:24px;font-weight:800;letter-spacing:1px">BARBER &amp; CO</div>' +
      '<div style="color:#b8912a;font-style:italic;margin-bottom:14px">Check-in \u00b7 Krystal</div>' +
      '<p><b>' + esc_(title) + '</b> \u2014 submitted by ' + esc_(who) + ' on ' + stamp + '</p>' +
      '<p style="font-size:15px;' + (alert ? 'color:#a3271a;font-weight:700' : 'color:#1f8a4c') + '">' + esc_(check.summary) + '</p>' +
      body +
      '<p style="color:#888;font-size:12px">Reference ' + esc_(ref) + ' \u00b7 Logged in the "Krystal Check-ins" tab.</p></div>';
    MailApp.sendEmail({
      to: cfg('AREA_EMAIL') || cfg('OFFICE_EMAIL'),
      subject: subject,
      body: title + ' by ' + who + ' \u2014 ' + check.summary + ' (ref ' + ref + ')',
      htmlBody: html
    });
  } catch (e) { logError_(e); }
}

// ===========================================================================
// SHOP CHECK & INVENTORY — once a month, each shop's manager walks the shop:
// cleanliness, equipment, and an inventory count of what's running low.
// Saved to the "Shop Checks" tab, filed into that week's MER folder in Drive
// (summary PDF + any photos/receipts), and emailed to the office.
// ===========================================================================
function handleShopCheck_(data, mgr) {
  var who = clean_(mgr.name, 80);
  if (/^spark/i.test(who)) {
    audit_('SHOP CHECK BLOCKED', { manager: who, verification: 'OK', status: STATUS.REJECTED, detail: 'Spark is documents-only' });
    return json({ status: 'error', message: 'Shop checks are done in person at the shop — Spark only submits documents.' });
  }
  var location = clean_(data.location, 60);
  if (AREA_SHOPS.indexOf(location) === -1) return json({ status: 'error', message: 'Pick which shop this check is for.' });
  if (mgr.location && mgr.location.toLowerCase().indexOf(location.toLowerCase()) === -1) {
    audit_('SHOP CHECK BLOCKED', { manager: who, location: location, verification: 'OK', status: STATUS.REJECTED,
      detail: 'Assigned to ' + mgr.location });
    return json({ status: 'error', message: 'You can only submit the shop check for ' + mgr.location + '.' });
  }

  var problems = [], flags = [];
  var cleanAns = clean_(data.clean, 30), cleanNotes = clean_(data.cleanNotes, 1200);
  if (['Yes', 'Needs attention'].indexOf(cleanAns) === -1) problems.push('Say whether the shop is clean and presentable.');
  if (cleanAns === 'Needs attention') { if (!cleanNotes) problems.push('Describe what needs attention.'); flags.push('needs cleaning attention'); }
  var workAns = clean_(data.working, 30), workNotes = clean_(data.workingNotes, 1200);
  if (['Yes', 'Something broken'].indexOf(workAns) === -1) problems.push('Say whether everything is working (chairs, clippers, AC, lights).');
  if (workAns === 'Something broken') { if (!workNotes) problems.push('Describe what is broken.'); flags.push('something broken'); }
  var lowItems = clean_(data.lowItems, 2500);
  if (!lowItems) problems.push('List what is running low (write "nothing low" if fully stocked).');
  var hasLow = lowItems && !/^nothing\s+low\b/i.test(lowItems);
  if (hasLow) flags.push('items running low');
  var notes = clean_(data.notes, 1500);
  if (problems.length) return json({ status: 'error', message: problems.join(' ') });

  var screen = screenFiles_(data);
  if (!screen.ok) return json({ status: 'error', message: screen.problems.join(' ') });

  var cache = CacheService.getScriptCache();
  var subId = sanitizeToken_(data.submissionId) || Utilities.getUuid();
  var key = 'sc_' + subId;
  var prior = cache.get(key);
  if (prior) { prior = JSON.parse(prior); return json({ status: 'success', ref: prior.ref, duplicate: true }); }

  var now = new Date();
  var ref = 'SC-' + Utilities.formatDate(now, tz_(), 'yyyyMMdd') + '-' + randomTail_();
  var summary = (flags.length ? 'Attention: ' + flags.join(', ') : 'All good') +
    (hasLow ? ' · low: ' + lowItems.slice(0, 120) : ' · nothing low');
  var payload = { location: location, clean: cleanAns, cleanNotes: cleanNotes, working: workAns,
    workingNotes: workNotes, lowItems: lowItems, notes: notes, photos: screen.files.length };

  try {
    var sh = ensureShopCheckSheet_();
    sh.appendRow([
      cell_(ref), Utilities.formatDate(now, tz_(), 'yyyy-MM-dd HH:mm:ss'), cell_(location),
      cell_(who), cell_(summary), cell_(JSON.stringify(payload).slice(0, 45000))
    ]);
  } catch (e) { logError_(e); }

  // File a summary PDF + any photos into the same weekly folder as the MER.
  var filedTo = '';
  try {
    var mon = new Date(now); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
    var sun = new Date(mon); sun.setDate(mon.getDate() + 6);
    var ws = Utilities.formatDate(mon, tz_(), 'yyyy-MM-dd'), we = Utilities.formatDate(sun, tz_(), 'yyyy-MM-dd');
    var dest = officialFolder_(location);
    if (dest) {
      var target = childFolder_(filingParent_(dest, location, ws, we), weekFolderName_(ws, we));
      var html = shopCheckHtml_(ref, who, location, now, payload);
      var pdfName = 'Shop Check - ' + ref + '.pdf';
      if (!fileExists_(target, pdfName)) {
        target.createFile(Utilities.newBlob(html, 'text/html', 'check.html').getAs('application/pdf').setName(pdfName));
      }
      for (var i = 0; i < screen.files.length; i++) {
        var f = screen.files[i];
        var nm = uniqueName_(target, 'Shop Check ' + ref + ' - ' + (clean_(f.name, 100) || 'photo ' + (i + 1)));
        var parts = String(f.dataUrl).split(',');
        target.createFile(Utilities.newBlob(Utilities.base64Decode(parts[1] || parts[0]), f.type, nm));
      }
      filedTo = target.getUrl();
    }
  } catch (e) { logError_(e); }

  audit_('SHOP CHECK SUBMITTED', { ref: ref, manager: who, location: location, fileCount: screen.files.length,
    verification: 'OK', status: 'FILED', detail: summary + (filedTo ? ' · ' + filedTo : '') });
  sendShopCheckEmail_(ref, who, location, payload, summary, flags.length > 0, now, filedTo);
  cache.put(key, JSON.stringify({ ref: ref }), 21600);
  return json({ status: 'success', ref: ref });
}

function ensureShopCheckSheet_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName('Shop Checks');
  if (sh) return sh;
  sh = ss.insertSheet('Shop Checks');
  sh.appendRow(AREA_HEADERS);
  sh.getRange(1, 1, 1, AREA_HEADERS.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}

function shopCheckHtml_(ref, who, location, now, p) {
  var stamp = Utilities.formatDate(now, tz_(), "EEEE, MMMM d, yyyy 'at' h:mm a");
  function row(label, value) {
    return value ? '<tr><td style="padding:6px 12px;color:#777;white-space:nowrap">' + esc_(label) +
      '</td><td style="padding:6px 12px;font-weight:600">' + esc_(value) + '</td></tr>' : '';
  }
  return '<div style="font-family:Helvetica,Arial,sans-serif;max-width:640px">' +
    '<div style="font-family:Georgia,serif;font-size:22px;font-weight:800;letter-spacing:1px">BARBER &amp; CO</div>' +
    '<div style="color:#b8912a;font-style:italic;margin-bottom:12px">Shop Check &amp; Inventory · ' + esc_(location) + '</div>' +
    '<p>Submitted by <b>' + esc_(who) + '</b> on ' + stamp + ' · Reference ' + esc_(ref) + '</p>' +
    '<table style="border-collapse:collapse;width:100%;border:1px solid #eee">' +
    row('Clean & presentable', p.clean) + row('Cleaning notes', p.cleanNotes) +
    row('Everything working', p.working) + row('Repair notes', p.workingNotes) +
    row('Running low', p.lowItems) + row('Other notes', p.notes) +
    row('Photos / receipts attached', p.photos ? String(p.photos) : '') +
    '</table></div>';
}

function sendShopCheckEmail_(ref, who, location, p, summary, alert, now, filedTo) {
  try {
    var subject = 'Shop Check – ' + location + ' – ' + Utilities.formatDate(now, tz_(), 'MMM d') +
      (alert ? ' – ⚠ ATTENTION' : ' – all good');
    var html = shopCheckHtml_(ref, who, location, now, p) +
      (filedTo ? '<p style="color:#888;font-size:12px">Filed to the weekly folder: ' + esc_(filedTo) + '</p>' : '');
    MailApp.sendEmail({
      to: cfg('AREA_EMAIL') || cfg('OFFICE_EMAIL'),
      subject: subject,
      body: 'Shop check for ' + location + ' by ' + who + ' — ' + summary + ' (ref ' + ref + ')',
      htmlBody: html
    });
  } catch (e) { logError_(e); }
}

// ===========================================================================
// ADMIN DASHBOARD — read-only overview for Nicole: which reports came in,
// what awaits approval, and which check-ins happened this week.
// ===========================================================================
function handleDashboard_(data, mgr, isAdmin) {
  if (!isAdmin) return json({ status: 'error', message: 'The dashboard is for admins only.' });
  try {
    var now = new Date();
    var monday = new Date(now); monday.setHours(0, 0, 0, 0);
    var dow = (monday.getDay() + 6) % 7; // 0 = Monday
    monday.setDate(monday.getDate() - dow);
    var lastMonday = new Date(monday); lastMonday.setDate(monday.getDate() - 7);
    var lastSunday = new Date(monday); lastSunday.setDate(monday.getDate() - 1);

    var ss = getSpreadsheet_();
    // --- Manager reports: latest per location + pending approvals -----------
    var reports = { pending: [], lastWeek: {} };
    AREA_SHOPS.forEach(function (x) { reports.lastWeek[x] = null; });
    var sheet = ss.getSheetByName('Responses');
    if (sheet && sheet.getLastRow() > 1) {
      var col = reviewColumn_(sheet);
      var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, col).getValues();
      rows.forEach(function (r) {
        var ref = String(r[0] || ''); if (!ref) return;
        var loc = String(r[3] || ''), wkS = parseYmd_(String(r[4] || '')), status = String(r[col - 1] || '');
        if (/^PENDING/.test(status)) {
          var subAt = cellDate_(r[1]);
          if (subAt && subAt >= monday) {
            reports.pending.push({ ref: ref, manager: String(r[2] || ''), location: loc, week: String(r[4] || '') + ' to ' + String(r[5] || '') });
          }
        }
        AREA_SHOPS.forEach(function (shopWord) {
          if (loc.toLowerCase().indexOf(shopWord.toLowerCase()) === -1 && !(shopWord === 'Edgewater' && /miami/i.test(loc))) return;
          if (wkS && wkS >= lastMonday && wkS <= lastSunday) {
            reports.lastWeek[shopWord] = { ref: ref, status: status || 'PENDING REVIEW' };
          }
        });
      });
      if (reports.pending.length > 12) reports.pending = reports.pending.slice(-12);
    }

    // --- Check-ins this week -------------------------------------------------
    function typesThisWeek(tabName) {
      var out = {};
      var sh = ss.getSheetByName(tabName);
      if (!sh || sh.getLastRow() < 2) return out;
      var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues();
      rows.forEach(function (r) {
        var when = cellDate_(r[1]);
        if (when && when >= monday) out[String(r[2])] = { ref: String(r[0] || ''), at: String(r[1]), summary: String(r[4] || '') };
      });
      return out;
    }
    var dario = typesThisWeek('Area Manager Check-ins');
    var krystal = typesThisWeek('Krystal Check-ins');

    // --- Shop checks: one per shop per month -------------------------------
    var monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    var shopChecks = {};
    AREA_SHOPS.forEach(function (x) { shopChecks[x] = null; });
    var ssh = ss.getSheetByName('Shop Checks');
    if (ssh && ssh.getLastRow() > 1) {
      var srows = ssh.getRange(2, 1, ssh.getLastRow() - 1, 5).getValues();
      srows.forEach(function (r) {
        var when = cellDate_(r[1]);
        var loc = String(r[2] || '');
        if (when && when >= monthStart && shopChecks.hasOwnProperty(loc)) {
          shopChecks[loc] = { ref: String(r[0] || ''), by: String(r[3] || ''), summary: String(r[4] || '') };
        }
      });
    }

    // --- Office documents this week -----------------------------------------
    var office = [];
    var osh = ss.getSheetByName('Office Documents');
    if (osh && osh.getLastRow() > 1) {
      var orows = osh.getRange(2, 1, osh.getLastRow() - 1, 6).getValues();
      orows.forEach(function (r) {
        var when = cellDate_(r[1]);
        if (when && when >= monday) office.push({ ref: String(r[0] || ''), type: String(r[3] || ''), location: String(r[4] || ''), period: String(r[5] || ''), by: String(r[2] || '') });
      });
    }

    return json({
      status: 'success',
      dashboard: {
        weekOfMonth: weekOfMonth_(now),
        reports: reports,
        dario: { tuesday: dario['Tuesday Check'] || null, friday: dario['Friday Sales Check'] || null },
        krystal: {
          payroll: krystal['Payroll (Sun-Mon)'] || null,
          tuesday: krystal['Tuesday Duties'] || null
        },
        shopChecks: shopChecks,
        office: office.slice(-10)
      }
    });
  } catch (err) {
    logError_(err);
    return json({ status: 'error', message: 'Could not load the dashboard. Try again.' });
  }
}

// ===========================================================================
// REPORT VIEWER — the admin taps any report on the dashboard and reads every
// answer inside it, not just the one-line summary.
// ===========================================================================
var DETAIL_LABELS = {
  mer: 'MER reviewed', notes: 'Notes', duplicates: 'Squire duplicates merged this week',
  careers: 'Careers form replies', training: 'Training paperwork', campaigns: 'Holiday campaigns',
  payroll: 'Payroll', sitdown: 'Monthly sit-down with Nicole', idea: 'Idea shared',
  forNicole: 'Message for Nicole', shops: 'Shops', sales: 'Sales', goal: 'Weekly goal',
  pct: '% vs goal', behind: 'Behind pace', campaign: 'Campaign sent', campaignWhy: 'Why no campaign',
  resolved: 'Discrepancies resolved', attaf: 'ATTAF sent', attafWhy: 'Why ATTAF not sent',
  hires: 'New hires / exits', hiresNotes: 'Hire details', reviews: 'Google reviews checked',
  thisWeek: 'This week', lastWeek: 'Last week', down: 'Down vs last week', chat: 'Managers chat',
  monthly: 'Monthly duties', week: 'Week of month', card: 'Chase card shares', share: 'Card share',
  paperwork: 'Employee paperwork', inventory: 'Inventory count', lowItems: 'Running low',
  order: 'Supply order', orderNotes: 'Order notes', delivery: 'Order delivery',
  deliveryNotes: 'Delivery notes', perfReport: 'Monthly performance report',
  manager: 'Manager info', name: 'Name', storeLocation: 'Store location',
  weekStart: 'Week start', weekEnd: 'Week end', weekOfMonth: 'Week of month',
  salesToDate: 'Sales to date', salesGoal: 'Sales goal', contact: 'Contact',
  marketing: 'Marketing', services: 'Services', expenses: 'Expenses', items: 'Items',
  attendance: 'Attendance', late: 'Late', absent: 'Absent', entries: 'Entries',
  uploads: 'Files attached', signature: 'Signed by', total: 'Total', amount: 'Amount',
  location: 'Shop', clean: 'Clean & presentable', cleanNotes: 'Cleaning notes',
  working: 'Everything working', workingNotes: 'Repair notes', lowItems: 'Running low',
  photos: 'Photos / receipts attached'
};

function prettyKey_(k) {
  if (DETAIL_LABELS.hasOwnProperty(k)) return DETAIL_LABELS[k];
  var s = String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-]+/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Flattens a saved payload into readable label/value rows (skips empties). */
function detailRows_(value, out, depth, label) {
  if (out.length >= 250) return out;
  var empty = value === null || value === undefined || value === '' ||
    (Array.isArray(value) && !value.length) ||
    (typeof value === 'object' && value !== null && !Array.isArray(value) && !Object.keys(value).length);
  if (empty) return out;
  if (typeof value !== 'object') {
    out.push({ label: label, value: clean_(value === true ? 'Yes' : value === false ? 'No' : String(value), 2000), sub: depth, head: false });
  } else if (Array.isArray(value)) {
    if (value.every(function (x) { return x === null || typeof x !== 'object'; })) {
      out.push({ label: label, value: clean_(value.join(', '), 2000), sub: depth, head: false });
    } else {
      out.push({ label: label, value: '', sub: depth, head: true });
      value.forEach(function (x, i) { detailRows_(x, out, depth + 1, label + ' ' + (i + 1)); });
    }
  } else {
    if (label) out.push({ label: label, value: '', sub: depth, head: true });
    Object.keys(value).forEach(function (k) {
      detailRows_(value[k], out, label ? depth + 1 : depth, prettyKey_(k));
    });
  }
  return out;
}

/** Latest row whose Reference # (column A) matches, or null. */
function findRowByRef_(sh, ref) {
  if (!sh || sh.getLastRow() < 2) return null;
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][0] || '').trim().toUpperCase() === ref.toUpperCase()) return vals[i];
  }
  return null;
}

function fmtCellDate_(v) {
  var d = cellDate_(v);
  return d ? Utilities.formatDate(d, tz_(), "EEE, MMM d 'at' h:mm a") : String(v || '');
}

function handleReportDetail_(data, mgr, isAdmin) {
  if (!isAdmin) return json({ status: 'error', message: 'Viewing reports is for admins only.' });
  var ref = clean_(data.ref, 40);
  if (!ref) return json({ status: 'error', message: 'Missing report reference.' });
  try {
    var ss = getSpreadsheet_();
    var d = null;
    if (/^AM-/i.test(ref)) d = checkinDetail_(ss.getSheetByName('Area Manager Check-ins'), ref, "Dario's Check-in");
    else if (/^KC-/i.test(ref)) d = checkinDetail_(ss.getSheetByName('Krystal Check-ins'), ref, "Krystal's Check-in");
    else if (/^SC-/i.test(ref)) d = checkinDetail_(ss.getSheetByName('Shop Checks'), ref, 'Shop Check');
    else if (/^OD-/i.test(ref)) d = officeDetail_(ss.getSheetByName('Office Documents'), ref);
    else d = merDetail_(ss.getSheetByName('Responses'), ref);
    if (!d) return json({ status: 'error', message: 'Could not find report ' + ref + '.' });
    return json({ status: 'success', detail: d });
  } catch (err) {
    logError_(err);
    return json({ status: 'error', message: 'Could not open that report. Try again.' });
  }
}

function checkinDetail_(sh, ref, title) {
  var r = findRowByRef_(sh, ref);
  if (!r) return null;
  var rows = [];
  try { detailRows_(JSON.parse(String(r[5] || '{}')), rows, 0, ''); } catch (e) {}
  return { ref: String(r[0]), title: title + ' — ' + String(r[2] || ''), by: String(r[3] || ''),
    at: fmtCellDate_(r[1]), status: 'Submitted', summary: String(r[4] || ''), rows: rows };
}

function officeDetail_(sh, ref) {
  var r = findRowByRef_(sh, ref);
  if (!r) return null;
  var rows = [
    { label: 'Document type', value: String(r[3] || ''), sub: 0, head: false },
    { label: 'Location', value: String(r[4] || ''), sub: 0, head: false },
    { label: 'Period', value: String(r[5] || ''), sub: 0, head: false },
    { label: 'Files', value: String(r[6] || ''), sub: 0, head: false },
    { label: 'Filed to', value: String(r[7] || ''), sub: 0, head: false }
  ].filter(function (x) { return x.value; });
  return { ref: String(r[0]), title: 'Office Document', by: String(r[2] || ''),
    at: fmtCellDate_(r[1]), status: String(r[8] || 'FILED'),
    summary: String(r[3] || '') + ' · ' + String(r[5] || ''), rows: rows };
}

function merDetail_(sh, ref) {
  var r = findRowByRef_(sh, ref);
  if (!r) return null;
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  var jIdx = head.indexOf('Full Data (JSON)');
  var sIdx = head.indexOf('Review Status');
  var rows = [];
  try { if (jIdx !== -1) detailRows_(JSON.parse(String(r[jIdx] || '{}')), rows, 0, ''); } catch (e) {}
  if (!rows.length) {
    // JSON missing or truncated — fall back to the row's summary columns.
    rows = [
      { label: 'Manager', value: String(r[2] || ''), sub: 0, head: false },
      { label: 'Location', value: String(r[3] || ''), sub: 0, head: false },
      { label: 'Week', value: String(r[4] || '') + ' to ' + String(r[5] || ''), sub: 0, head: false },
      { label: 'Sales to date', value: String(r[7] || ''), sub: 0, head: false },
      { label: 'Sales goal', value: String(r[8] || ''), sub: 0, head: false },
      { label: 'Marketing total', value: String(r[9] || ''), sub: 0, head: false },
      { label: 'Expense total', value: String(r[10] || ''), sub: 0, head: false }
    ].filter(function (x) { return x.value && x.value !== ' to '; });
  }
  return { ref: String(r[0]), title: 'Weekly MER — ' + String(r[3] || ''), by: String(r[2] || ''),
    at: fmtCellDate_(r[1]),
    status: sIdx !== -1 ? (String(r[sIdx] || '') || 'PENDING REVIEW') : 'PENDING REVIEW',
    summary: 'Week ' + String(r[4] || '') + ' to ' + String(r[5] || ''), rows: rows };
}

/** Spreadsheet menu: review helpers for admins. */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Manager Reports')
    .addItem('Approve selected report', 'menuApproveSelected')
    .addItem('Reject selected report', 'menuRejectSelected')
    .addItem('Request changes on selected report', 'menuRequestChanges')
    .addSeparator()
    .addItem('Email me approve/reject buttons for selected report', 'menuEmailApprovalLink')
    .addItem('Email order list for selected report', 'menuEmailOrderList')
    .addItem('File all APPROVED reports to Drive', 'menuFileAllApproved')
    .addSeparator()
    .addItem('Remove junk rows (code checks)', 'menuCleanupJunkRows')
    .addItem('Delete old unapproved reports', 'menuDeleteOldUnapproved')
    .addItem('Set up manager registry', 'setupManagerRegistry')
    .addItem('Set up location folders', 'setupLocationFolders')
    .addToUi();
}

/** Menu-safe wrapper — creates/reveals the location→folder mapping. */
function setupLocationFolders() {
  var sh = ensureLocationSheet_();
  SpreadsheetApp.setActiveSheet(sh);
  SpreadsheetApp.getUi().alert(
    'Location Folders is ready.\n\nPaste each location\'s Google Drive folder link in column B. ' +
    'Approved reports for that location are filed there, organised by year and month.\n\n' +
    'The "Default" row is used for any location without its own folder.');
}

/** Menu-safe wrapper (Apps Script menus cannot call private functions). */
function setupManagerRegistry() {
  ensureManagerSheet_();
  SpreadsheetApp.getUi().alert('Manager registry is ready. Open the "Authorized Managers" tab to view or change access codes.');
}

function selectedRef_() {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getName() !== 'Responses') return null;
  var r = sheet.getActiveRange().getRow();
  if (r < 2) return null;
  return String(sheet.getRange(r, 1).getValue() || '');
}

function menuApproveSelected() {
  var ui = SpreadsheetApp.getUi();
  var ref = selectedRef_();
  if (!ref) { ui.alert('Select a report row on the "Responses" tab first.'); return; }
  var who = Session.getActiveUser().getEmail() || 'admin';
  setReviewStatus_(ref, STATUS.APPROVED);
  audit_('APPROVED', { ref: ref, status: STATUS.APPROVED, detail: 'Approved by ' + who });
  ui.alert(fileApproved_(ref));
}
function menuRejectSelected() {
  var ui = SpreadsheetApp.getUi();
  var ref = selectedRef_();
  if (!ref) { ui.alert('Select a report row on the "Responses" tab first.'); return; }
  setReviewStatus_(ref, STATUS.REJECTED);
  audit_('REJECTED', { ref: ref, status: STATUS.REJECTED, detail: 'Rejected by ' + (Session.getActiveUser().getEmail() || 'admin') });
  ui.alert(ref + ' marked REJECTED. Nothing was filed to the official Drive.');
}
function menuRequestChanges() {
  var ui = SpreadsheetApp.getUi();
  var ref = selectedRef_();
  if (!ref) { ui.alert('Select a report row on the "Responses" tab first.'); return; }
  setReviewStatus_(ref, STATUS.CHANGES);
  audit_('CHANGES REQUESTED', { ref: ref, status: STATUS.CHANGES });
  ui.alert(ref + ' marked CHANGES REQUESTED.');
}
/**
 * Removes rows that were never real reports — access-code checks that the
 * previous backend logged by mistake. Only deletes rows with no manager name
 * AND stored data that is a verify request, so real reports are never touched.
 */
/** Rows of reports submitted before this week that were never approved. */
function oldUnapprovedTargets_() {
  var sheet = getSpreadsheet_().getSheetByName('Responses');
  if (!sheet || sheet.getLastRow() < 2) return { sheet: null, targets: [] };
  var monday = new Date(); monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  var col = reviewColumn_(sheet);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, col).getValues();
  var targets = [];
  rows.forEach(function (r, i) {
    var status = String(r[col - 1] || '');
    if (/^(APPROVED|COMPLETED)/.test(status)) return; // approved reports are kept
    var when = cellDate_(r[1]);
    if (when && when < monday) targets.push({ row: i + 2, ref: String(r[0] || '') });
  });
  return { sheet: sheet, targets: targets };
}

function deleteOldUnapproved_(found) {
  for (var i = found.targets.length - 1; i >= 0; i--) found.sheet.deleteRow(found.targets[i].row);
  audit_('OLD UNAPPROVED DELETED', { fileCount: found.targets.length, status: 'CLEANUP',
    detail: 'Refs: ' + found.targets.map(function (t) { return t.ref; }).join(', ').slice(0, 900) });
}

/** Dashboard button: admin-only deletion of old unapproved reports. */
function handleCleanupOld_(data, mgr, isAdmin) {
  if (!isAdmin) return json({ status: 'error', message: 'Admins only.' });
  var found = oldUnapprovedTargets_();
  if (!found.sheet) return json({ status: 'error', message: 'No reports found.' });
  if (!found.targets.length) return json({ status: 'success', deleted: 0 });
  var refs = found.targets.map(function (t) { return t.ref; });
  deleteOldUnapproved_(found);
  return json({ status: 'success', deleted: refs.length, refs: refs });
}

/**
 * Menu: DELETE every report submitted before this week's Monday that was
 * never approved. Same logic as the dashboard button.
 */
function menuDeleteOldUnapproved() {
  var ui = SpreadsheetApp.getUi();
  var found = oldUnapprovedTargets_();
  if (!found.sheet) { ui.alert('No reports found.'); return; }
  if (!found.targets.length) { ui.alert('Nothing to delete \u2014 no old unapproved reports.'); return; }
  var ok = ui.alert('Delete old unapproved reports',
    found.targets.length + ' report(s) from before this week were never approved.\n\n' +
    'DELETE them permanently from the sheet? This cannot be undone.', ui.ButtonSet.YES_NO);
  if (ok !== ui.Button.YES) return;
  deleteOldUnapproved_(found);
  ui.alert('Done \u2014 ' + found.targets.length + ' old unapproved report(s) deleted.');
}
function menuCleanupJunkRows() {
  var ui = SpreadsheetApp.getUi();
  var sheet = getSpreadsheet_().getSheetByName('Responses');
  if (!sheet || sheet.getLastRow() < 2) { ui.alert('Nothing to clean up.'); return; }

  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 18).getValues();
  var doomed = [];
  for (var i = 0; i < rows.length; i++) {
    var manager = String(rows[i][2] || '').trim();
    var json = String(rows[i][17] || '');
    if (!manager && /"action"\s*:\s*"verify"/.test(json)) doomed.push(i + 2);
  }
  if (!doomed.length) { ui.alert('No junk rows found. Nothing was changed.'); return; }

  var resp = ui.alert('Remove ' + doomed.length + ' junk row(s)?',
    'These rows contain access-code checks, not reports (rows: ' + doomed.join(', ') + ').\n\nReal reports will not be touched.',
    ui.ButtonSet.YES_NO);
  if (resp !== ui.Button.YES) return;

  for (var j = doomed.length - 1; j >= 0; j--) sheet.deleteRow(doomed[j]);
  audit_('JUNK ROWS REMOVED', { fileCount: doomed.length, status: 'CLEANUP', detail: 'Rows: ' + doomed.join(', ') });
  ui.alert('Removed ' + doomed.length + ' junk row(s).');
}

function menuFileAllApproved() {
  var sheet = getSpreadsheet_().getSheetByName('Responses');
  if (!sheet || sheet.getLastRow() < 2) return;
  var col = reviewColumn_(sheet);
  var vals = sheet.getRange(2, 1, sheet.getLastRow() - 1, col).getValues();
  var out = [];
  vals.forEach(function (r) {
    if (String(r[col - 1]).trim().toUpperCase() === STATUS.APPROVED) out.push(fileApproved_(String(r[0])));
  });
  SpreadsheetApp.getUi().alert(out.length ? out.join('\n') : 'No reports are marked APPROVED.');
}

// ===========================================================================
// ERROR LOGGING (no credentials exposed)
// ===========================================================================
function logError_(err) {
  try {
    console.error(err && err.stack ? err.stack : err);
    var ss = getSpreadsheet_();
    var sh = ss.getSheetByName('Errors') || ss.insertSheet('Errors');
    if (sh.getLastRow() === 0) sh.appendRow(['Time', 'Error']);
    sh.appendRow([Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss'), clean_(String(err && err.message ? err.message : err), 1000)]);
  } catch (e) { /* last resort: swallow */ }
}
