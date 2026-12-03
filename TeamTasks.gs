/* =========================================================================
   TeamTasks.gs — Barber & Co. Weekly Manager Report: TEAM TASKS backend
   -------------------------------------------------------------------------
   Added Dec 1, 2026 for the Team Tasks pages (per-person pages with
   Week 1–4 tabs on the manager report site).

   HOW TO INSTALL (one time, in the Apps Script editor):
   1) Add this file to the SAME Apps Script project as the live backend:
      File → New → Script file, name it "TeamTasks", paste all of this in.
   2) In the existing doPost (the main backend file), add these two lines
      right AFTER the reportDetail routing line and BEFORE the attachment
      screening step:

        // TEAM TASKS (TeamTasks.gs)
        var ttResult = handleTeamTasks_(data, mgr, isAdmin);
        if (ttResult) return ttResult;

   3) Deploy as usual (Deploy → Manage deployments → new version).
   Nothing else changes — every existing action keeps working untouched.

   STORAGE: five sheets are created automatically, the first time they are
   needed, inside the SAME spreadsheet the backend already uses
   (getSpreadsheet_): "TT Recaps", "TT Growth", "TT Reading", "TT Tasks",
   "TT Checks". No emails are sent by this file — overdue flags live on
   the site pages only, per Nicole's decision (Dec 1, 2026).

   ACTIONS handled (anything else returns null so doPost keeps routing):
     trainingrecap   — Dario's Saturday Training Recap (one entry/trainee)
     growthplan      — Juan's Weekly Barber Growth Plan (one entry/barber)
     readingcheckin  — Krystal's weekly reading check-in
     taskassign      — Nicole assigns a task to a person (admin only)
     taskcheck       — a checklist tick / assigned-task done toggle
     teamtasks       — read: everything the Team Tasks pages need
   Identity always comes from the verified session (mgr), never the form.
   ========================================================================= */

var TT_SHEETS_ = {
  recaps:  { name: 'TT Recaps',  head: ['At', 'By', 'Person', 'WeekKey', 'Week', 'Trainee', 'Category', 'SessionDone', 'Reason', 'MakeupDate', 'Covered', 'Skill', 'Practice', 'MoveOn', 'Id', 'Nailed', 'Shaky', 'NextStep', 'PhotoUrl'] },
  growth:  { name: 'TT Growth',  head: ['At', 'By', 'Person', 'WeekKey', 'Week', 'Barber', 'Number', 'LastWeek', 'ThisWeek', 'HitGoal', 'Action', 'GoalNext', 'Id'] },
  reading: { name: 'TT Reading', head: ['At', 'By', 'Person', 'WeekKey', 'Week', 'Book', 'Chapter', 'Apply', 'Id'] },
  tasks:   { name: 'TT Tasks',   head: ['At', 'By', 'AssignedTo', 'Text', 'DueDate', 'DueTime', 'Done', 'Id'] },
  checks:  { name: 'TT Checks',  head: ['At', 'By', 'Person', 'WeekKey', 'ItemKey', 'Done'] },
  videos:  { name: 'TT Videos',  head: ['At', 'By', 'Category', 'Url'] },
  requests:{ name: 'TT Requests', head: ['At', 'By', 'Barber', 'Category', 'Note', 'Done', 'Id'] }
};
var TT_ACTIONS_ = ['trainingrecap', 'growthplan', 'readingcheckin', 'taskassign', 'taskcheck', 'teamtasks', 'ttvideo', 'learnrequest'];

/** Entry point called from doPost. Returns a JSON response, or null when
    the action is not a Team Tasks action. */
function handleTeamTasks_(data, mgr, isAdmin) {
  var action = String((data && data.action) || '');
  if (TT_ACTIONS_.indexOf(action) === -1) return null;
  try {
    if (action === 'trainingrecap')  return ttSaveRecap_(data, mgr);
    if (action === 'growthplan')     return ttSaveGrowth_(data, mgr);
    if (action === 'readingcheckin') return ttSaveReading_(data, mgr);
    if (action === 'taskassign')     return ttSaveTask_(data, mgr, isAdmin);
    if (action === 'taskcheck')      return ttSaveCheck_(data, mgr);
    if (action === 'teamtasks')      return ttReadAll_(data, mgr, isAdmin);
    if (action === 'ttvideo')        return ttSaveVideo_(data, mgr, isAdmin);
    if (action === 'learnrequest')   return ttSaveRequest_(data, mgr);
  } catch (err) {
    return json({ status: 'error', message: 'Team Tasks could not save that. Please try again.' });
  }
  return null;
}

/** Map a verified manager name to the Team Tasks person id. */
function ttPersonId_(name) {
  var nm = String(name || '').trim();
  if (/^nicole\b/i.test(nm)) return 'nicole';
  if (/^dario\b/i.test(nm)) return 'dario';
  if (/^juan\b/i.test(nm)) return 'juan';
  if (/^krystal\b/i.test(nm)) return 'krystal';
  return 'other';
}

function ttSheet_(kind) {
  var ss = getSpreadsheet_();
  var def = TT_SHEETS_[kind];
  var sh = ss.getSheetByName(def.name);
  if (!sh) {
    sh = ss.insertSheet(def.name);
    sh.getRange(1, 1, 1, def.head.length).setValues([def.head]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function ttAppend_(kind, row) {
  var sh = ttSheet_(kind);
  sh.appendRow(row);
}

function ttNow_() { return new Date(); }

/** Read a whole TT sheet as entry objects (newest 500 rows). Keys match
    the front-end entry shapes in app.js. */
function ttReadSheet_(kind) {
  var sh = ttSheet_(kind);
  var last = sh.getLastRow();
  if (last < 2) return [];
  var head = TT_SHEETS_[kind].head;
  var rows = sh.getRange(2, 1, last - 1, head.length).getValues();
  if (rows.length > 500) rows = rows.slice(rows.length - 500);
  return rows.map(function (r) { return ttRowToEntry_(kind, head, r); }).filter(function (e) { return !!e; });
}

function ttRowToEntry_(kind, head, r) {
  var o = {};
  head.forEach(function (h, i) { o[h] = r[i]; });
  var at = o.At ? new Date(o.At).getTime() : 0;
  if (kind === 'recaps') return { id: String(o.Id || ''), person: 'dario', by: String(o.By || ''), at: at,
    weekKey: String(o.WeekKey || ''), week: Number(o.Week) || 0, trainee: String(o.Trainee || ''),
    category: String(o.Category || ''), done: String(o.SessionDone || ''), reason: String(o.Reason || ''),
    makeup: String(o.MakeupDate || ''), covered: String(o.Covered || ''), skill: String(o.Skill || ''),
    practice: String(o.Practice || ''), moveOn: String(o.MoveOn || ''), nailed: String(o.Nailed || ''),
    shaky: String(o.Shaky || ''), nextStep: String(o.NextStep || ''), photoUrl: String(o.PhotoUrl || '') };
  if (kind === 'growth') return { id: String(o.Id || ''), person: 'juan', by: String(o.By || ''), at: at,
    weekKey: String(o.WeekKey || ''), week: Number(o.Week) || 0, barber: String(o.Barber || ''),
    number: String(o.Number || ''), lastWeek: String(o.LastWeek || ''), thisWeek: String(o.ThisWeek || ''),
    hitGoal: String(o.HitGoal || ''), action: String(o.Action || ''), goalNext: String(o.GoalNext || '') };
  if (kind === 'reading') return { id: String(o.Id || ''), person: 'krystal', by: String(o.By || ''), at: at,
    weekKey: String(o.WeekKey || ''), week: Number(o.Week) || 0, book: String(o.Book || ''),
    chapter: String(o.Chapter || ''), apply: String(o.Apply || '') };
  if (kind === 'tasks') return { id: String(o.Id || ''), person: String(o.AssignedTo || ''), by: String(o.By || ''), at: at,
    text: String(o.Text || ''), dueDate: String(o.DueDate || ''), dueTime: String(o.DueTime || ''), done: o.Done === true || String(o.Done) === 'true' };
  if (kind === 'requests') return { id: String(o.Id || ''), person: 'dario', by: String(o.By || ''), at: at,
    barber: String(o.Barber || ''), category: String(o.Category || ''), note: String(o.Note || ''),
    done: o.Done === true || String(o.Done) === 'true' };
  if (kind === 'checks') return { person: String(o.Person || ''), weekKey: String(o.WeekKey || ''),
    itemKey: String(o.ItemKey || ''), done: o.Done === true || String(o.Done) === 'true', at: at };
  return null;
}

/** A write is a duplicate when the same entry Id is already stored
    (the front-end retries safely; the local mirror also dedupes by Id). */
function ttAlreadySaved_(kind, id) {
  if (!id) return false;
  var sh = ttSheet_(kind);
  var last = sh.getLastRow();
  if (last < 2) return false;
  var head = TT_SHEETS_[kind].head;
  var idCol = head.indexOf('Id') + 1;
  var vals = sh.getRange(2, idCol, last - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) if (String(vals[i][0]) === String(id)) return true;
  return false;
}

// ---- Writes ---------------------------------------------------------------

function ttSaveRecap_(data, mgr) {
  var e = data.entry || {};
  if (ttAlreadySaved_('recaps', e.id)) return json({ status: 'success', duplicate: true });
  var photoUrl = e.photo ? ttSavePhoto_(e.photo) : String(e.photoUrl || '');
  ttAppend_('recaps', [ttNow_(), mgr.name, 'dario',
    cell_(e.weekKey), Number(e.week) || 0, cell_(e.trainee), cell_(e.category),
    cell_(e.done), cell_(e.reason), cell_(e.makeup), cell_(e.covered),
    cell_(e.skill), cell_(e.practice), cell_(e.moveOn), cell_(e.id),
    cell_(e.nailed), cell_(e.shaky), cell_(e.nextStep), cell_(photoUrl)]);
  return json({ status: 'success' });
}

/** Save a recap photo (base64 data URL from the front-end) into a Drive
    folder and return its shareable URL. Failures return "" — the recap
    itself still saves. */
function ttSavePhoto_(dataUrl) {
  try {
    var m = /^data:image\/\w+;base64,(.+)$/.exec(String(dataUrl || ''));
    if (!m) return '';
    var blob = Utilities.newBlob(Utilities.base64Decode(m[1]), 'image/jpeg', 'recap-' + new Date().getTime() + '.jpg');
    var it = DriveApp.getFoldersByName('TT Recap Photos');
    var folder = it.hasNext() ? it.next() : DriveApp.createFolder('TT Recap Photos');
    var file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return file.getUrl();
  } catch (err) { return ''; }
}

function ttSaveVideo_(data, mgr, isAdmin) {
  if (!isAdmin && ttPersonId_(mgr.name) !== 'dario') {
    return json({ status: 'error', message: 'Only Dario or Nicole can set training videos.' });
  }
  var v = data.video || {};
  var cat = clean_(v.category, 120), url = clean_(v.url, 500);
  if (!cat) return json({ status: 'error', message: 'Missing skill.' });
  ttAppend_('videos', [ttNow_(), mgr.name, cell_(cat), cell_(url)]);
  return json({ status: 'success' });
}

function ttSaveRequest_(data, mgr) {
  var e = data.entry || {};
  // A payload with only {id, done} is a tick-off, not a new request.
  if (e.id && !e.barber && (e.done === true || e.done === false)) {
    ttSetRequestDone_(e.id, e.done === true);
    return json({ status: 'success' });
  }
  if (ttAlreadySaved_('requests', e.id)) return json({ status: 'success', duplicate: true });
  ttAppend_('requests', [ttNow_(), mgr.name, cell_(e.barber), cell_(e.category),
    cell_(e.note), false, cell_(e.id)]);
  return json({ status: 'success' });
}

function ttSetRequestDone_(id, done) {
  if (!id) return;
  var sh = ttSheet_('requests');
  var last = sh.getLastRow();
  if (last < 2) return;
  var head = TT_SHEETS_.requests.head;
  var idCol = head.indexOf('Id') + 1, doneCol = head.indexOf('Done') + 1;
  var vals = sh.getRange(2, idCol, last - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === String(id)) { sh.getRange(2 + i, doneCol).setValue(done); return; }
  }
}

function ttReadVideos_() {
  var sh = ttSheet_('videos');
  var last = sh.getLastRow();
  var map = {};
  if (last < 2) return map;
  var rows = sh.getRange(2, 1, last - 1, 4).getValues();
  rows.forEach(function (r) { if (r[2]) map[String(r[2])] = String(r[3] || ''); });
  return map;
}

function ttSaveGrowth_(data, mgr) {
  var e = data.entry || {};
  if (ttAlreadySaved_('growth', e.id)) return json({ status: 'success', duplicate: true });
  ttAppend_('growth', [ttNow_(), mgr.name, 'juan',
    cell_(e.weekKey), Number(e.week) || 0, cell_(e.barber), cell_(e.number),
    cell_(e.lastWeek), cell_(e.thisWeek), cell_(e.hitGoal), cell_(e.action),
    cell_(e.goalNext), cell_(e.id)]);
  return json({ status: 'success' });
}

function ttSaveReading_(data, mgr) {
  var e = data.entry || {};
  if (ttAlreadySaved_('reading', e.id)) return json({ status: 'success', duplicate: true });
  ttAppend_('reading', [ttNow_(), mgr.name, 'krystal',
    cell_(e.weekKey), Number(e.week) || 0, cell_(e.book), cell_(e.chapter),
    cell_(e.apply), cell_(e.id)]);
  return json({ status: 'success' });
}

function ttSaveTask_(data, mgr, isAdmin) {
  if (!isAdmin && ttPersonId_(mgr.name) !== 'nicole') {
    return json({ status: 'error', message: 'Only Nicole can assign tasks.' });
  }
  var e = data.entry || {};
  if (ttAlreadySaved_('tasks', e.id)) return json({ status: 'success', duplicate: true });
  ttAppend_('tasks', [ttNow_(), mgr.name, cell_(e.person), cell_(e.text),
    cell_(e.dueDate), cell_(e.dueTime), e.done === true, cell_(e.id)]);
  return json({ status: 'success' });
}

function ttSaveCheck_(data, mgr) {
  var c = data.check || {};
  var person = clean_(c.person, 40);
  var itemKey = clean_(c.itemKey, 120);
  var done = c.done === true;
  // Assigned-task toggles also update the task's own Done cell.
  if (itemKey.indexOf('task:') === 0) ttSetTaskDone_(itemKey.slice(5), done);
  ttAppend_('checks', [ttNow_(), mgr.name, cell_(person), cell_(c.weekKey), cell_(itemKey), done]);
  return json({ status: 'success' });
}

function ttSetTaskDone_(id, done) {
  if (!id) return;
  var sh = ttSheet_('tasks');
  var last = sh.getLastRow();
  if (last < 2) return;
  var head = TT_SHEETS_.tasks.head;
  var idCol = head.indexOf('Id') + 1, doneCol = head.indexOf('Done') + 1;
  var vals = sh.getRange(2, idCol, last - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === String(id)) { sh.getRange(2 + i, doneCol).setValue(done); return; }
  }
}

// ---- Read -------------------------------------------------------------------

/** Everything the Team Tasks pages need. Admins get all of it; everyone
    else gets only their own entries (their pages render from these). */
function ttReadAll_(data, mgr, isAdmin) {
  var me = ttPersonId_(mgr.name);
  var all = {
    recaps: ttReadSheet_('recaps'),
    growth: ttReadSheet_('growth'),
    reading: ttReadSheet_('reading'),
    tasks: ttReadSheet_('tasks'),
    checks: ttReadSheet_('checks'),
    videos: ttReadVideos_(),
    requests: ttReadSheet_('requests')
  };
  if (isAdmin || me === 'nicole') return json({ status: 'success', teamtasks: all });
  var mine = {
    recaps: me === 'dario' ? all.recaps : [],
    growth: me === 'juan' ? all.growth : [],   // Juan also needs history for flags context
    reading: me === 'krystal' ? all.reading : [],
    tasks: all.tasks.filter(function (t) { return t.person === me; }),
    checks: all.checks.filter(function (c) { return c.person === me; }),
    videos: me === 'krystal' ? {} : all.videos,
    requests: me === 'krystal' ? [] : all.requests
  };
  // Dario trains from growth flags too — give him the growth list as well.
  if (me === 'dario') mine.growth = all.growth;
  return json({ status: 'success', teamtasks: mine });
}
