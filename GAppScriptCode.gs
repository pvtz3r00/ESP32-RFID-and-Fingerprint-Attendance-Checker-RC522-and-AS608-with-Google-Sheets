/**
 * RFID + Fingerprint Attendance - Google Apps Script backend
 * ----------------------------------------------------------
 * One web app does two jobs:
 *   1. /exec?action=...&key=...  -> JSON-free text API used by the ESP32 terminal
 *   2. /exec (no action)          -> Admin page (Admin.html) with its own login
 *
 * Sheets used (created by setup()):
 *   Users       UID | Name | FingerprintID | EnrolledAt
 *   Attendance  Date | Time | Name | UID | FingerprintID | Result | Note
 *   Requests    RequestID | RequestedAt | UID | FingerprintID | Status | Name | AssignedFingerID | DecidedAt
 *
 * Request status flow: PENDING -> APPROVED -> ENROLLED
 *                              -> DENIED / EXPIRED / FAILED
 */

// ====== EDIT THIS ======================================================
var SHEET_ID = 'PASTE_YOUR_SPREADSHEET_ID_HERE'; // the long id in the Google Sheet URL
// =======================================================================

var TZ = Session.getScriptTimeZone();   // set under Project Settings > Time zone
var REQUEST_TTL_MIN = 5;                // an unanswered request is dropped after this long
var APPROVAL_HOLD_MIN = 30;             // an approved-but-unfinished enrollment keeps its fingerprint slot this long
var MAX_FINGER_ID = 127;                // AS608 capacity (some modules hold 162)
var SESSION_SECONDS = 6 * 60 * 60;      // admin session length (CacheService max is 6 h)
var MAX_NAME_LEN = 32;
var TIME_OUT_WINDOW_MIN = 15;         // last N minutes of a class: signed-in students time out, anyone not signed in is too late

var HEADERS = {
  Users: ['UID', 'Name', 'FingerprintID', 'EnrolledAt'],
  Attendance: ['Date', 'Time', 'Name', 'UID', 'FingerprintID', 'Result', 'Note', 'Class'],
  Requests: ['RequestID', 'RequestedAt', 'UID', 'FingerprintID', 'Status', 'Name', 'AssignedFingerID', 'DecidedAt'],
  Schedule: ['ID', 'Subject', 'Days', 'Start', 'End']
};
var DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/* ---------- one-time setup: run this once from the editor ---------- */
function setup() {
  var ss = ss_();
  ss.setSpreadsheetTimeZone(TZ);

  Object.keys(HEADERS).forEach(function (name) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    var h = HEADERS[name];
    sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });

  // Text format stops Sheets turning card UIDs like "04123456" or "1E345678" into numbers.
  var TEXT = '@', DT = 'yyyy-mm-dd hh:mm:ss';
  var u = ss.getSheetByName('Users');
  u.getRange('A:B').setNumberFormat(TEXT);
  u.getRange('D:D').setNumberFormat(DT);
  var a = ss.getSheetByName('Attendance');
  a.getRange('A:D').setNumberFormat(TEXT);
  a.getRange('H:H').setNumberFormat(TEXT);
  var r = ss.getSheetByName('Requests');
  r.getRange('A:A').setNumberFormat(TEXT);
  r.getRange('C:C').setNumberFormat(TEXT);
  r.getRange('F:F').setNumberFormat(TEXT);
  r.getRange('B:B').setNumberFormat(DT);
  r.getRange('H:H').setNumberFormat(DT);

  ss.getSheetByName('Schedule').getRange('A:E').setNumberFormat(TEXT);

  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('DEVICE_KEY')) props.setProperty('DEVICE_KEY', randomKey_(20));
  if (!props.getProperty('ADMIN_USER')) props.setProperty('ADMIN_USER', 'admin');
  var newPass = null;
  if (!props.getProperty('ADMIN_PASS')) {
    newPass = randomKey_(12);
    props.setProperty('ADMIN_PASS', newPass);
  }
  Logger.log('DEVICE_KEY (paste into the Arduino sketch): ' + props.getProperty('DEVICE_KEY'));
  Logger.log('Admin login -> user: ' + props.getProperty('ADMIN_USER') +
             (newPass ? '   password: ' + newPass : '   (password unchanged)'));
  Logger.log('Change them any time under Project Settings > Script properties.');
}

/* ---------- web app entry point ---------- */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action) return handleDevice_(p);
  return HtmlService.createHtmlOutputFromFile('Admin')
    .setTitle('Attendance Admin')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/* =====================================================================
 *  ESP32 terminal API   (responses are short pipe-separated text)
 *    verify   uid, fid  -> GRANTED|name|IN-or-OUT | ALREADY|name (fw v2) | LATE|name (fw v3) | DENIED|reason | PENDING|requestId
 *    status   req       -> PENDING | APPROVED|name|fingerId | DENIED | EXPIRED | ...
 *    enrolled req, fid  -> OK|name|IN-or-LATE
 *    cancel   req       -> OK
 * ===================================================================== */
function handleDevice_(p) {
  var key = deviceKey_();
  if (!key || p.key !== key) return text_('ERR|bad key');
  try {
    return text_(withLock_(function () {
      var fid = parseInt(p.fid, 10) || 0;
      switch (p.action) {
        case 'verify':   return verify_(cleanUid_(p.uid), fid, parseInt(p.v, 10) || 1);
        case 'status':   return status_(String(p.req || ''));
        case 'enrolled': return enrolled_(String(p.req || ''), fid);
        case 'cancel':   return cancel_(String(p.req || ''));
        case 'ping':     readUsers_(); readSchedule_(); return 'OK';   // wakes the script and fills the caches
        default:         return 'ERR|unknown action';
      }
    }));
  } catch (err) {
    return text_('ERR|' + err);
  }
}

function verify_(uid, fid, fwVersion) {
  if (!uid) return 'ERR|no uid';
  var users = readUsers_();
  var byUid = users.filter(function (u) { return u.uid === uid; })[0];

  // Known card: the fingerprint must be the one enrolled for it.
  if (byUid) {
    if (fid > 0 && fid === byUid.fid) {
      var cur = currentClass_();
      var action = decide_(uid, cur);
      if (action === 'ALREADY') {
        // Firmware v2+ shows "Attendance already recorded" (yellow blink, no tone).
        // Older firmware doesn't know ALREADY, so it gets a DENIED reply that fits its 16-character line.
        return fwVersion >= 2 ? 'ALREADY|' + byUid.name : 'DENIED|Already recorded';
      }
      if (action === 'LATE') {
        logAttendance_(byUid.name, uid, fid, 'DENIED', 'Too late: not signed in before the last ' + TIME_OUT_WINDOW_MIN + ' minutes of class', cur);
        return fwVersion >= 3 ? 'LATE|' + byUid.name : 'DENIED|Too late :(';
      }
      logAttendance_(byUid.name, uid, fid, 'GRANTED', action, cur);   // the Note column says IN or OUT
      return 'GRANTED|' + byUid.name + '|' + action;
    }
    logAttendance_(byUid.name, uid, fid, 'DENIED', 'Fingerprint does not match this card');
    return 'DENIED|Finger mismatch';
  }

  // Unknown card but the finger belongs to someone else -> plain denial.
  var byFid = fid > 0 ? users.filter(function (u) { return u.fid === fid; })[0] : null;
  if (byFid) {
    logAttendance_('(unknown card)', uid, fid, 'DENIED', 'Unknown card; finger belongs to ' + byFid.name);
    return 'DENIED|Card not linked';
  }

  // Unknown card AND unknown fingerprint -> ask the admin.
  return 'PENDING|' + createOrReuseRequest_(uid, fid);
}

function createOrReuseRequest_(uid, fid) {
  expireStale_();
  var open = readRequests_().filter(function (r) { return r.uid === uid && r.status === 'PENDING'; })[0];
  if (open) return open.id;
  var id = randomKey_(8);
  appendRow_('Requests', [id, new Date(), uid, fid || '', 'PENDING', '', '', '']);
  return id;
}

function status_(reqId) {
  var r = findRequest_(reqId);
  if (!r) return 'ERR|no such request';
  if (r.status === 'PENDING' && isOlderThan_(r.at, REQUEST_TTL_MIN)) {
    setCell_('Requests', r.row, 5, 'EXPIRED');
    return 'EXPIRED';
  }
  if (r.status === 'APPROVED') return 'APPROVED|' + r.name + '|' + r.assigned;
  return r.status;
}

function enrolled_(reqId, fid) {
  var r = findRequest_(reqId);
  if (!r) return 'ERR|no such request';
  if (r.status !== 'APPROVED' || Number(r.assigned) !== fid) return 'ERR|not approved';
  if (findUserByUid_(r.uid, true)) return 'ERR|card already enrolled';
  appendRow_('Users', [r.uid, r.name, fid, new Date()]);
  dropCache_(['users']);
  setCell_('Requests', r.row, 5, 'ENROLLED');
  // A brand-new student is signed in straight away, unless the class is already in its last minutes.
  var cur = currentClass_();
  if (decide_(r.uid, cur) === 'IN') {
    logAttendance_(r.name, r.uid, fid, 'GRANTED', 'IN', cur);
    return 'OK|' + r.name + '|IN';
  }
  logAttendance_(r.name, r.uid, fid, 'DENIED', 'Enrolled, but too late to sign in', cur);
  return 'OK|' + r.name + '|LATE';
}

function cancel_(reqId) {
  var r = findRequest_(reqId);
  if (!r) return 'ERR|no such request';
  if (r.status === 'PENDING') setCell_('Requests', r.row, 5, 'EXPIRED');
  else if (r.status === 'APPROVED') setCell_('Requests', r.row, 5, 'FAILED');
  return 'OK';
}

/* =====================================================================
 *  Admin page API (called with google.script.run from Admin.html)
 *  Every call except login() needs the session token.
 * ===================================================================== */
function login(user, pass) {
  var cache = CacheService.getScriptCache();
  var fails = parseInt(cache.get('login_fails') || '0', 10);
  if (fails >= 5) return { ok: false, error: 'Too many wrong attempts. Try again in 5 minutes.' };

  if (user === prop_('ADMIN_USER') && pass === prop_('ADMIN_PASS')) {
    var token = randomKey_(32) + randomKey_(32);
    cache.put('sess_' + token, '1', SESSION_SECONDS);
    cache.remove('login_fails');
    return { ok: true, token: token };
  }
  cache.put('login_fails', String(fails + 1), 300);
  Utilities.sleep(800);
  return { ok: false, error: 'Wrong username or password.' };
}

function getPending(token) {
  auth_(token);
  return pendingList_();
}

function getDashboard(token, dateStr) {
  auth_(token);
  var date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') ? dateStr : fmt_(new Date(), 'yyyy-MM-dd');

  var att = [];
  var v = sh_('Attendance').getDataRange().getValues();
  for (var i = 1; i < v.length; i++) {
    var d = v[i][0] instanceof Date ? fmt_(v[i][0], 'yyyy-MM-dd') : String(v[i][0]);
    if (d !== date) continue;
    att.push({
      time: v[i][1] instanceof Date ? fmt_(v[i][1], 'HH:mm:ss') : String(v[i][1]),
      name: String(v[i][2]), uid: String(v[i][3]), fid: v[i][4] === '' ? '' : Number(v[i][4]),
      result: String(v[i][5]), note: String(v[i][6]), cls: String(v[i][7] || '')
    });
  }
  att.reverse(); // newest first

  var users = readUsers_(true).map(function (u) {
    return { uid: u.uid, name: u.name, fid: u.fid, enrolledAt: u.enrolledAt ? fmt_(new Date(u.enrolledAt), 'yyyy-MM-dd HH:mm') : '' };
  });
  var cur = currentClass_();
  return { date: date, attendance: att, users: users, pending: pendingList_(),
           schedule: scheduleForClient_(), current: cur ? classLabel_(cur) : '' };
}

function approveRequest(token, id, name) {
  auth_(token);
  name = String(name || '').replace(/\|/g, '').trim();
  if (!name) throw new Error('Enter the person\'s name first.');
  if (name.length > MAX_NAME_LEN) throw new Error('Name is too long (max ' + MAX_NAME_LEN + ' characters).');

  return withLock_(function () {
    var r = findRequest_(id);
    if (!r) throw new Error('Request not found.');
    if (r.status !== 'PENDING') throw new Error('This request is no longer pending (' + r.status + ').');
    if (isOlderThan_(r.at, REQUEST_TTL_MIN)) throw new Error('Request expired. The person has left the terminal.');
    if (findUserByUid_(r.uid, true)) throw new Error('This card is already enrolled.');
    var fid = nextFreeFid_();
    if (!fid) throw new Error('Fingerprint memory is full. Remove a user first.');
    setCells_('Requests', r.row, 5, ['APPROVED', name, fid, new Date()]);
    return { ok: true, fid: fid };
  });
}

function denyRequest(token, id) {
  auth_(token);
  return withLock_(function () {
    var r = findRequest_(id);
    if (!r) throw new Error('Request not found.');
    if (r.status !== 'PENDING') throw new Error('This request is no longer pending (' + r.status + ').');
    setCells_('Requests', r.row, 5, ['DENIED', '', '', new Date()]);
    logAttendance_('(unknown card)', r.uid, r.fid, 'DENIED', 'Admin denied enrollment');
    return { ok: true };
  });
}

function removeUser(token, uid) {
  auth_(token);
  return withLock_(function () {
    var u = findUserByUid_(String(uid), true);
    if (!u) throw new Error('User not found.');
    sh_('Users').deleteRow(u.row);
    dropCache_(['users']);
    return { ok: true };
  });
}

/* =====================================================================
 *  helpers (names ending in _ are private and cannot be called from the page)
 * ===================================================================== */
// Speed: each web request opens the spreadsheet once and remembers the sheets (openById is slow).
var SS_ = null, SHEETS_ = {};
function ss_() { return SS_ || (SS_ = SpreadsheetApp.openById(SHEET_ID)); }
function sh_(name) { return SHEETS_[name] || (SHEETS_[name] = ss_().getSheetByName(name)); }

// Speed: the Users and Schedule lists are kept in the script cache for a short while, so most scans
// don't read those sheets at all. Changes made from the admin page clear the cache immediately;
// edits typed straight into the sheet can take up to CACHE_TTL_SEC to be noticed.
var CACHE_TTL_SEC = 120;
function cached_(key, loader, fresh) {
  var cache = CacheService.getScriptCache();
  if (!fresh) {
    var hit = cache.get(key);
    if (hit) { try { return JSON.parse(hit); } catch (e) { /* fall through and reload */ } }
  }
  var val = loader();
  try { cache.put(key, JSON.stringify(val), CACHE_TTL_SEC); } catch (e2) { /* too big or cache down: skip */ }
  return val;
}
function dropCache_(keys) { CacheService.getScriptCache().removeAll(keys); }

function deviceKey_() {
  var cache = CacheService.getScriptCache(), k = cache.get('dev_key');
  if (!k) { k = prop_('DEVICE_KEY') || ''; if (k) cache.put('dev_key', k, 300); }
  return k;
}
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function text_(s) { return ContentService.createTextOutput(String(s)); }
function fmt_(d, f) { return Utilities.formatDate(d, TZ, f); }
function randomKey_(n) { return Utilities.getUuid().replace(/-/g, '').slice(0, n); }
function cleanUid_(s) { return String(s || '').toUpperCase().replace(/[^0-9A-F]/g, ''); }
function isOlderThan_(d, minutes) { return Date.now() - new Date(d).getTime() > minutes * 60000; }

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function auth_(token) {
  if (!token || !CacheService.getScriptCache().get('sess_' + token)) throw new Error('SESSION_EXPIRED');
}

function appendRow_(sheetName, arr) {
  var sh = sh_(sheetName);
  sh.getRange(sh.getLastRow() + 1, 1, 1, arr.length).setValues([arr]);
}
function setCell_(sheetName, row, col, val) { sh_(sheetName).getRange(row, col).setValue(val); }
function setCells_(sheetName, row, col, arr) { sh_(sheetName).getRange(row, col, 1, arr.length).setValues([arr]); }

function readUsers_(fresh) {
  return cached_('users', function () {
    var v = sh_('Users').getDataRange().getValues(), out = [];
    for (var i = 1; i < v.length; i++) {
      if (v[i][0] === '') continue;
      out.push({ row: i + 1, uid: String(v[i][0]), name: String(v[i][1]), fid: Number(v[i][2]), enrolledAt: v[i][3] });
    }
    return out;
  }, fresh);
}
function findUserByUid_(uid, fresh) {
  return readUsers_(fresh).filter(function (u) { return u.uid === uid; })[0];
}

function readRequests_() {
  var v = sh_('Requests').getDataRange().getValues(), out = [];
  for (var i = 1; i < v.length; i++) {
    if (v[i][0] === '') continue;
    out.push({
      row: i + 1, id: String(v[i][0]), at: v[i][1], uid: String(v[i][2]),
      fid: v[i][3] === '' ? 0 : Number(v[i][3]), status: String(v[i][4]),
      name: String(v[i][5]), assigned: v[i][6] === '' ? 0 : Number(v[i][6]), decided: v[i][7]
    });
  }
  return out;
}
function findRequest_(id) {
  return readRequests_().filter(function (r) { return r.id === id; })[0];
}

function expireStale_() {
  readRequests_().forEach(function (r) {
    if (r.status === 'PENDING' && isOlderThan_(r.at, REQUEST_TTL_MIN)) setCell_('Requests', r.row, 5, 'EXPIRED');
  });
}

function pendingList_() {
  var now = Date.now();
  return readRequests_()
    .filter(function (r) { return r.status === 'PENDING' && !isOlderThan_(r.at, REQUEST_TTL_MIN); })
    .map(function (r) {
      return { id: r.id, uid: r.uid, fid: r.fid, at: fmt_(new Date(r.at), 'HH:mm:ss'),
               ageSec: Math.round((now - new Date(r.at).getTime()) / 1000) };
    });
}

// Lowest free fingerprint slot, counting enrolled users and recent approvals still being enrolled.
function nextFreeFid_() {
  var used = {};
  readUsers_(true).forEach(function (u) { used[u.fid] = true; });
  readRequests_().forEach(function (r) {
    if (r.status === 'APPROVED' && r.decided && !isOlderThan_(r.decided, APPROVAL_HOLD_MIN)) used[r.assigned] = true;
  });
  for (var i = 1; i <= MAX_FINGER_ID; i++) if (!used[i]) return i;
  return 0;
}

/* What should a valid card + fingerprint scan do right now?
 *   IN       first scan for this class (or for this day when no class is running)
 *   OUT      already signed in, and the last TIME_OUT_WINDOW_MIN minutes of the class have started
 *   ALREADY  already signed in (or already timed out) for this class
 *   LATE     never signed in, and the last TIME_OUT_WINDOW_MIN minutes have started
 * A "session" is one student in one class on one day. Each granted scan is a row on the
 * Attendance sheet whose Note column says IN or OUT. */
function decide_(uid, cur) {
  var rec = sessionRecord_(uid, fmt_(new Date(), 'yyyy-MM-dd'), cur ? classLabel_(cur) : '');
  if (rec.out) return 'ALREADY';
  var inLast = cur && minutesLeft_(cur) <= outWindowMin_(cur);
  if (rec.in) return inLast ? 'OUT' : 'ALREADY';
  return inLast ? 'LATE' : 'IN';
}

function sessionRecord_(uid, date, label) {
  var sh = sh_('Attendance'), last = sh.getLastRow(), rec = { in: false, out: false };
  if (last < 2) return rec;
  var n = Math.min(last - 1, 300);                        // only the newest rows: the sheet can grow large
  var v = sh.getRange(last - n + 1, 1, n, 8).getValues();
  for (var i = v.length - 1; i >= 0; i--) {
    var d = v[i][0] instanceof Date ? fmt_(v[i][0], 'yyyy-MM-dd') : String(v[i][0]);
    if (d < date) break;                                  // rows are in time order: nothing earlier can match
    if (d !== date || String(v[i][3]) !== uid || String(v[i][5]) !== 'GRANTED') continue;
    if (String(v[i][7] || '') !== label) continue;
    if (String(v[i][6]).trim() === 'OUT') rec.out = true; else rec.in = true;   // any other granted row counts as a sign-in
  }
  return rec;
}

function minutesLeft_(c) {
  var p = fmt_(new Date(), 'HH:mm:ss').split(':');
  var nowSec = (+p[0]) * 3600 + (+p[1]) * 60 + (+p[2]);
  var endSec = (+c.end.slice(0, 2)) * 3600 + (+c.end.slice(3, 5)) * 60;
  return (endSec - nowSec) / 60;
}

// The time-out window, capped at half the class so a very short class can't be "too late" from the start.
function outWindowMin_(c) {
  var len = ((+c.end.slice(0, 2)) * 60 + (+c.end.slice(3, 5))) - ((+c.start.slice(0, 2)) * 60 + (+c.start.slice(3, 5)));
  return Math.min(TIME_OUT_WINDOW_MIN, len / 2);
}

// cur = the class running now (null = none). Leave it out and it is looked up.
function logAttendance_(name, uid, fid, result, note, cur) {
  var now = new Date();
  var cache = CacheService.getScriptCache();
  if (!cache.get('att_hdr')) {                            // older sheets: add the Class header, checked once in a while
    var sh = sh_('Attendance');
    if (sh.getRange(1, 8).getValue() === '') sh.getRange(1, 8).setValue('Class').setFontWeight('bold');
    cache.put('att_hdr', '1', 21600);
  }
  if (cur === undefined) cur = currentClass_();
  appendRow_('Attendance', [fmt_(now, 'yyyy-MM-dd'), fmt_(now, 'HH:mm:ss'), name, uid, fid || '', result, note || '',
                            cur ? classLabel_(cur) : '']);
}

/* =====================================================================
 *  Class schedule  (sheet "Schedule": ID | Subject | Days | Start | End)
 *  Each attendance row is tagged with the class running when it was scanned,
 *  e.g. "7AM - 9AM - Mathematics". Times are in the script's time zone.
 * ===================================================================== */
function getSchedule(token) {
  auth_(token);
  return scheduleForClient_();
}

function getCurrentClass(token) {
  auth_(token);
  var c = currentClass_();
  return c ? classLabel_(c) : '';
}

function saveClass(token, subject, days, start, end) {
  auth_(token);
  subject = String(subject || '').replace(/[\r\n|]/g, ' ').trim();
  if (!subject) throw new Error('Enter the subject name.');
  if (subject.length > 60) throw new Error('Subject is too long (max 60 characters).');
  var re = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!re.test(start || '') || !re.test(end || '')) throw new Error('Choose a start and an end time.');
  if (end <= start) throw new Error('The end time must be after the start time.');

  var picked = {};
  (days || []).forEach(function (d) { if (DAY_NAMES.indexOf(d) >= 0) picked[d] = true; });
  var dayList = DAY_NAMES.filter(function (d) { return picked[d]; });
  var daysText = (dayList.length === 0 || dayList.length === 7) ? 'Every day' : dayList.join(',');

  return withLock_(function () {
    schedSheet_();
    var mine = daySet_(daysText);
    var clash = readSchedule_(true).filter(function (c) {
      if (!(start < c.end && c.start < end)) return false;
      var theirs = daySet_(c.days);
      return DAY_NAMES.some(function (d) { return mine[d] && theirs[d]; });
    })[0];
    if (clash) throw new Error('Overlaps with ' + classLabel_(clash) + ' (' + clash.days + ').');
    appendRow_('Schedule', [randomKey_(6), subject, daysText, start, end]);
    dropCache_(['sched']);
    return { ok: true };
  });
}

function deleteClass(token, id) {
  auth_(token);
  return withLock_(function () {
    var c = readSchedule_(true).filter(function (x) { return x.id === String(id); })[0];
    if (!c) throw new Error('Class not found.');
    sh_('Schedule').deleteRow(c.row);
    dropCache_(['sched']);
    return { ok: true };
  });
}

function schedSheet_() {
  var sh = sh_('Schedule');
  if (!sh) {                                   // created on demand, so older installs don't need setup() again
    sh = SHEETS_['Schedule'] = ss_().insertSheet('Schedule');
    sh.getRange(1, 1, 1, 5).setValues([HEADERS.Schedule]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('A:E').setNumberFormat('@');
  }
  return sh;
}

function toHHmm_(v) { return v instanceof Date ? fmt_(v, 'HH:mm') : String(v); }

function readSchedule_(fresh) {
  return cached_('sched', function () {
    var v = schedSheet_().getDataRange().getValues(), out = [];
    for (var i = 1; i < v.length; i++) {
      if (v[i][0] === '') continue;
      out.push({ row: i + 1, id: String(v[i][0]), subject: String(v[i][1]), days: String(v[i][2]) || 'Every day',
                 start: toHHmm_(v[i][3]), end: toHHmm_(v[i][4]) });
    }
    return out;
  }, fresh);
}

function daySet_(days) {
  var set = {};
  var every = !days || days === 'Every day';
  DAY_NAMES.forEach(function (d) { set[d] = every || (',' + days + ',').indexOf(',' + d + ',') >= 0; });
  return set;
}

function label12_(hhmm) {
  var h = parseInt(hhmm.slice(0, 2), 10), m = hhmm.slice(3, 5);
  return ((h % 12) || 12) + (m === '00' ? '' : ':' + m) + (h >= 12 ? 'PM' : 'AM');
}
function classLabel_(c) { return label12_(c.start) + ' - ' + label12_(c.end) + ' - ' + c.subject; }

function currentClass_() {
  var now = new Date();
  var day = DAY_NAMES[parseInt(fmt_(now, 'u'), 10) - 1];   // 'u' = 1 (Mon) ... 7 (Sun)
  var t = fmt_(now, 'HH:mm');
  return readSchedule_().filter(function (c) {
    return daySet_(c.days)[day] && c.start <= t && t < c.end;
  })[0] || null;
}

function scheduleForClient_() {
  return readSchedule_(true)
    .sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : 0; })
    .map(function (c) {
      return { id: c.id, subject: c.subject, days: c.days, time: label12_(c.start) + ' - ' + label12_(c.end), label: classLabel_(c) };
    });
}
