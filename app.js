/* =========================================================================
   Barber & Co. Weekly Manager Report — front-end application
   -------------------------------------------------------------------------
   No secrets live in this file. The only configured value is the public
   Web App URL (safe to expose). All email/credential handling is server-side.
   ========================================================================= */
(function () {
  "use strict";

  // ---- CONFIG -------------------------------------------------------------
  // Paste your Google Apps Script Web App URL between the quotes (see README).
  var ENDPOINT_URL = "https://script.google.com/macros/s/AKfycbwiFsWO-VU25vyCEoXvUq7XX36Hwkoxt5I1TXkRthwEexMhm3Td--KQs3Xct_kOAsY4/exec";

  var DRAFT_KEY = "barberco_report_draft_v3";
  var SUBMIT_ID_KEY = "barberco_submit_id";
  var MAX_IMG_DIM = 1600;          // px — downscale but keep receipts readable
  var IMG_QUALITY = 0.75;
  var MAX_FILES_PER_BUCKET = 10;
  var MAX_FILE_MB = 12;            // per file
  var MAX_TOTAL_UPLOAD_MB = 22;    // across the whole report
  var ACCEPTED = ["image/jpeg", "image/jpg", "image/png", "application/pdf"];
  var ACCEPTED_LABEL = "JPG, JPEG, PNG, or PDF";

  // ---- helpers ------------------------------------------------------------
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var form = $("#reportForm");
  var errorNote = $("#errorNote");
  var warnNote = $("#warnNote");

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c];
    });
  }
  function money(n) {
    n = Number(n) || 0;
    return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function parseNum(v) { var n = parseFloat(String(v == null ? "" : v).replace(/[^0-9.\-]/g, "")); return isNaN(n) ? 0 : n; }
  function fv(name) { var el = form.elements[name]; return el ? String(el.value || "").trim() : ""; }
  function fb(name) { var el = form.elements[name]; return !!(el && el.checked); }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "id-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);
  }

  // Uploads live in JS (not the DOM / not localStorage): { bucket: [{name,type,dataUrl}] }
  var uploads = {};
  var dirty = false;

  // ---- Access session (set after a valid 6-digit code) ---------------------
  var SESSION_KEY = "barberco_session_v1";
  var session = null; // { token, name, location }
  function loadSession() {
    try {
      var s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
      return (s && s.token) ? s : null;
    } catch (e) { return null; }
  }
  function saveSession(s) { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) {} }
  function clearSession() { try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {} }

  // =========================================================================
  // WEEKLY TASKS
  // =========================================================================
  var WEEKLY_TASKS = [
    { key: "expense_report", label: "Manager Expense Report completed before Monday at 8:00 PM", upload: false },
    { key: "stations_cleaned", label: "Confirm every barber cleaned their station", upload: true },
    { key: "station_proof", label: "Confirm barbers sent a photo / WhatsApp showing their station was cleaned", upload: true },
    { key: "steamers", label: "Steamers cleaned", upload: true },
    { key: "lather_machines", label: "Lather machines cleaned", upload: true },
    { key: "deep_clean", label: "Shop deep cleaning completed by manager, barbers, and hostess", upload: true },
    { key: "shop_condition", label: "General weekly shop condition reviewed", upload: false },
    { key: "concerns", label: "Maintenance, cleanliness, supply, staffing, or customer-service concerns documented", upload: false }
  ];

  function buildWeeklyTasks() {
    var host = $("#weeklyTasks");
    WEEKLY_TASKS.forEach(function (t, i) {
      var el = document.createElement("div");
      el.className = "task";
      el.dataset.taskKey = t.key;
      var up = t.upload
        ? '<div class="uploader" data-upload="task_' + t.key + '">' +
            '<label class="upload-btn"><input type="file" class="upload-input" accept="image/*,application/pdf" multiple>📷 Upload photo(s)</label>' +
            '<div class="thumbs"></div>' +
            '<div class="upload-meta">Accepted: ' + ACCEPTED_LABEL + '. Multiple allowed. Large images are optimized automatically.</div>' +
          '</div>'
        : "";
      el.innerHTML =
        '<div class="task-title">' + (i + 1) + '. ' + escapeHtml(t.label) + '</div>' +
        '<div class="status-opts" data-status="' + t.key + '" role="radiogroup" aria-label="' + escapeHtml(t.label) + '">' +
          '<label><input type="radio" name="task_' + t.key + '" value="completed">✅ Completed</label>' +
          '<label><input type="radio" name="task_' + t.key + '" value="not_completed">❌ Not Completed</label>' +
          '<label><input type="radio" name="task_' + t.key + '" value="na">➖ N/A</label>' +
        '</div>' +
        '<div class="field explain-box" data-explain="' + t.key + '"><label class="mini-label">Why not completed? Include a follow-up plan. <span class="req">*</span></label>' +
          '<textarea name="taskexplain_' + t.key + '" maxlength="2000"></textarea></div>' +
        '<div class="field" style="margin-bottom:0"><label class="mini-label">Notes</label><textarea name="tasknote_' + t.key + '" maxlength="2000"></textarea></div>' +
        up;
      host.appendChild(el);
    });
    $$(".status-opts").forEach(function (grp) {
      grp.addEventListener("change", function () { paintStatus(grp); toggleExplain(grp.dataset.status); });
    });
  }
  function paintStatus(grp) {
    $$("label", grp).forEach(function (l) { l.classList.remove("sel-ok", "sel-no", "sel-na"); });
    var c = $("input:checked", grp); if (!c) return;
    var lbl = c.closest("label");
    lbl.classList.add(c.value === "completed" ? "sel-ok" : c.value === "not_completed" ? "sel-no" : "sel-na");
  }
  function toggleExplain(key) {
    var box = $('[data-explain="' + key + '"]');
    if (!box) return;
    var val = form.elements["task_" + key] ? form.elements["task_" + key].value : "";
    box.classList.toggle("show", val === "not_completed");
  }

  // =========================================================================
  // RATING SCALES (1–5 buttons)
  // =========================================================================
  function buildRatingScales() {
    $$("[data-rate]").forEach(function (sc) {
      if (sc.__built) return; sc.__built = true;
      var name = sc.dataset.rate;
      sc.setAttribute("role", "radiogroup");
      sc.innerHTML = [1, 2, 3, 4, 5].map(function (n) {
        return '<label><input type="radio" name="' + name + '" value="' + n + '" aria-label="' + n + ' out of 5">' + n + '</label>';
      }).join("");
      sc.addEventListener("change", function () { paintRate(sc); });
    });
  }
  function paintRate(sc) {
    $$("label", sc).forEach(function (l) { l.classList.remove("on"); });
    var c = $("input:checked", sc); if (c) c.closest("label").classList.add("on");
  }

  // =========================================================================
  // ORDER CHECKLISTS (fixed item lists from the shop's paper forms)
  // Each item has: Count / Order / Delivered(✓). Write-ins handled separately.
  // =========================================================================
  var CHECKLISTS = {
    productOrder: {
      groups: [
        { name: "Level 3", items: [
          "Deodorant", "LvL 3 Barber Clipper Spray", "LvL 3 Barber Gloves", "LvL 3 Barber Neck Strip",
          "LvL 3 Beard Oil", "LvL 3 Black Mask", "LvL 3 Hair Conditioner", "LvL 3 Hair Shampoo",
          "LvL 3 Hair Spray", "LvL 3 Razor Holder", "LvL 3 Styling Powder", "LvL 3 Texturizing Salt Spray"
        ]},
        { name: "Layrite", items: [
          "Layrite Super Hold Pomade (brown)", "Layrite Cement Clay (black)", "Layrite Grooming Spray",
          "Layrite Natural Matte Cream (blue)", "Layrite Travel Size Natural Matte Cream (little blue)",
          "Layrite Travel Size Super Hold Pomade (little brown)"
        ]}
      ]
    },
    supplyOrder: {
      groups: [
        { name: "Bar Supplies", items: [
          "Coffee Cups", "Sugar", "Straws", "Cocktail Napkins", "Coffee", "Plastic Cups", "Candy",
          "Coca-Cola", "Coca Zero", "Sprite", "Ginger", "Sparkling Water"
        ]},
        { name: "Shop Supplies", items: [
          "Black Towels", "White Towels", "Barbicide", "Towel Oil", "Black Mask", "Wax", "Wax Sticks", "Shaving Cream"
        ]},
        { name: "Liquor", items: ["Rum", "Gin", "Vodka", "Tequila", "Whiskey"] },
        { name: "Cleaning Supplies", items: [
          "Dish Soap", "Paper Towels", "Mouth Wash", "Sponges", "Vinegar", "Purified Water", "Windex",
          "All Purpose Cleaner", "Garbage Bag (Black)", "Garbage Bag (White)", "Incense", "Handsoap",
          "Floor Cleaner", "Detergent", "Toilet Paper"
        ]}
      ]
    }
  };

  function buildChecklist(key, hostId) {
    var def = CHECKLISTS[key]; var host = $("#" + hostId); if (!host) return;
    var html = "";
    def.groups.forEach(function (g, gi) {
      html += '<div class="chk-group"><h4>' + escapeHtml(g.name) + "</h4>" +
        '<div class="chk-head"><span>Item</span><span>Count</span><span>Order</span><span>✓</span></div>';
      g.items.forEach(function (it, ii) {
        var base = "chk_" + key + "_" + gi + "_" + ii;
        html += '<div class="chk-row"><span class="nm">' + escapeHtml(it) + "</span>" +
          '<input class="cctl" type="number" inputmode="numeric" min="0" name="' + base + '_count" aria-label="' + escapeHtml(it) + ' count">' +
          '<input class="cctl" type="number" inputmode="numeric" min="0" name="' + base + '_order" aria-label="' + escapeHtml(it) + ' order">' +
          '<input type="checkbox" name="' + base + '_delivered" aria-label="' + escapeHtml(it) + ' delivered">' +
          "</div>";
      });
      html += "</div>";
    });
    host.innerHTML = html;
  }

  function collectChecklist(key) {
    var def = CHECKLISTS[key]; var out = [];
    def.groups.forEach(function (g, gi) {
      g.items.forEach(function (it, ii) {
        var base = "chk_" + key + "_" + gi + "_" + ii;
        var count = fv(base + "_count"), order = fv(base + "_order"), delivered = fb(base + "_delivered");
        if (count || order || delivered) out.push({ category: g.name, item: it, count: count, order: order, delivered: delivered ? "Yes" : "" });
      });
    });
    return out;
  }

  // =========================================================================
  // REPEATABLE ROW TYPES
  // =========================================================================
  var RATE_OPTS = ["", "1", "2", "3", "4", "5"];
  var ROW_DEFS = {
    mkt: { container: "#mktRows", calc: true, fields: [
      { k: "date", label: "Date", type: "date" },
      { k: "barber", label: "Barber", type: "text" },
      { k: "service", label: "Service", type: "text" },
      { k: "total", label: "Total", type: "currency" },
      { k: "promo", label: "Promo Type", type: "text" },
      { k: "notes", label: "Notes (optional)", type: "text" }
    ]},
    host: { container: "#hostRows", fields: [
      { k: "name", label: "Name", type: "text" },
      { k: "hours", label: "Hours", type: "number" }
    ]},
    expense: { container: "#expenseRows", calc: true, upload: "exp_receipt", fields: [
      { k: "date", label: "Date", type: "date" },
      { k: "vendor", label: "Vendor", type: "text" },
      { k: "category", label: "Expense Category", type: "text" },
      { k: "description", label: "Description (optional)", type: "text" },
      { k: "amount", label: "Amount", type: "currency" },
      { k: "method", label: "Payment Method", type: "select", options: ["Business debit card", "Business credit card", "Cash", "Reimbursement", "Other"] },
      { k: "methodOther", label: "If Other, specify", type: "text", showIf: { k: "method", val: "Other" } },
      { k: "notes", label: "Notes", type: "text" }
    ]},
    fwTimeoff: { container: "#fwTimeoffRows", fields: [
      { k: "employee", label: "Employee Name", type: "text" },
      { k: "position", label: "Position", type: "text" },
      { k: "leaveType", label: "Type of Leave", type: "select", options: ["Vacation", "Sick", "Personal", "Unpaid", "Bereavement", "Other"] },
      { k: "startDate", label: "Start Date", type: "date" },
      { k: "endDate", label: "End Date", type: "date" },
      { k: "totalDays", label: "Total Days", type: "number" },
      { k: "daysLeft", label: "Days Left (of 25/yr)", type: "number" },
      { k: "reason", label: "Reason for Leave", type: "textarea" },
      { k: "status", label: "Status", type: "select", options: ["Approved", "Denied", "Pending"] },
      { k: "approvalDate", label: "Approval Date", type: "date" },
      { k: "comments", label: "Manager Comments", type: "textarea" }
    ]},
    prodMisc: { container: "#prodMiscRows", fields: [
      { k: "item", label: "Product", type: "text" },
      { k: "count", label: "Count", type: "number" },
      { k: "order", label: "Order", type: "number" },
      { k: "delivered", label: "Delivered?", type: "select", options: ["No", "Yes"] }
    ]},
    barber: { container: "#barberRows", calc: true, fields: [
      { k: "name", label: "Barber Name", type: "text" },
      { k: "currentSales", label: "Current Sales", type: "currency" },
      { k: "salesGoal", label: "Sales Goal", type: "currency" },
      { k: "difference", label: "Difference", type: "readonly" },
      { k: "concerns", label: "Current Performance Concerns", type: "textarea" },
      { k: "positive", label: "Positive Performance", type: "textarea" },
      { k: "habits", label: "Habits Preventing Growth", type: "textarea" },
      { k: "improvementGoal", label: "Improvement Goal", type: "textarea" },
      { k: "actionSteps", label: "Action Steps", type: "textarea" },
      { k: "support", label: "Support Needed From Management", type: "textarea" },
      { k: "followUp", label: "Follow-up Date", type: "date" },
      { k: "notes", label: "Manager Notes", type: "textarea" }
    ]},
    supplyMisc: { container: "#supplyMiscRows", fields: [
      { k: "item", label: "Item", type: "text" },
      { k: "count", label: "Count", type: "number" },
      { k: "order", label: "Order", type: "number" },
      { k: "delivered", label: "Delivered?", type: "select", options: ["No", "Yes"] }
    ]},
    incident: { container: "#incidentRows", upload: "incident_files", fields: [
      { k: "date", label: "Incident Date", type: "date" },
      { k: "time", label: "Incident Time", type: "time" },
      { k: "location", label: "Store Location", type: "text" },
      { k: "people", label: "People Involved", type: "text" },
      { k: "category", label: "Incident Category", type: "select", options: ["Client fall", "Injury", "Client complaint", "Employee conflict", "Property damage", "Safety concern", "Other"] },
      { k: "description", label: "Detailed Description", type: "textarea" },
      { k: "action", label: "Immediate Action Taken", type: "textarea" },
      { k: "medical", label: "Medical assistance required?", type: "select", options: ["No", "Yes"] },
      { k: "clientContacted", label: "Client contacted afterward?", type: "select", options: ["N/A", "No", "Yes"] },
      { k: "witnesses", label: "Witnesses present?", type: "select", options: ["No", "Yes"] },
      { k: "witnessInfo", label: "Witness names & contact (if any)", type: "textarea" },
      { k: "followUp", label: "Manager Follow-up", type: "textarea" },
      { k: "status", label: "Current Status", type: "select", options: ["Open", "In progress", "Resolved"] }
    ]},
    oneonone: { container: "#oneononeRows", fields: [
      { k: "name", label: "Barber Name", type: "text" },
      { k: "date", label: "Meeting Date", type: "date" },
      { k: "reason", label: "Reason for Meeting", type: "textarea" },
      { k: "concerns", label: "Concerns Discussed", type: "textarea" },
      { k: "feedback", label: "Barber Feedback", type: "textarea" },
      { k: "support", label: "Support Requested", type: "textarea" },
      { k: "actionSteps", label: "Agreed Action Steps", type: "textarea" },
      { k: "followUp", label: "Follow-up Date", type: "date" },
      { k: "notes", label: "Manager Notes", type: "textarea" }
    ]},
    late: { container: "#lateRows", calc: true, fields: [
      { k: "name", label: "Employee / Barber Name", type: "text" },
      { k: "date", label: "Date", type: "date" },
      { k: "type", label: "Type", type: "select", options: ["Late arrival", "Early departure"] },
      { k: "scheduled", label: "Scheduled Time", type: "time" },
      { k: "actual", label: "Actual Time", type: "time" },
      { k: "minutes", label: "Minutes Late/Early", type: "readonly" },
      { k: "reason", label: "Reason", type: "text" },
      { k: "notified", label: "Management notified in advance?", type: "select", options: ["No", "Yes"] },
      { k: "corrective", label: "Corrective Action / Follow-up", type: "text" },
      { k: "notes", label: "Notes", type: "text" }
    ]},
    absent: { container: "#absentRows", fields: [
      { k: "name", label: "Barber Name", type: "text" },
      { k: "date", label: "Date", type: "date" },
      { k: "shift", label: "Scheduled Shift", type: "text" },
      { k: "reason", label: "Reason", type: "text" },
      { k: "notified", label: "Management notified?", type: "select", options: ["No", "Yes"] },
      { k: "approved", label: "Absence approved?", type: "select", options: ["No", "Yes"] },
      { k: "coverage", label: "Coverage arranged?", type: "select", options: ["No", "Yes"] },
      { k: "coverPerson", label: "Coverage Provided By", type: "text" },
      { k: "corrective", label: "Corrective Action / Follow-up", type: "text" },
      { k: "notes", label: "Notes", type: "text" }
    ]},
    rating: { container: "#ratingRows", calc: true, fields: [
      { k: "name", label: "Barber Name", type: "text" },
      { k: "attitude", label: "Attitude", type: "select", options: RATE_OPTS },
      { k: "workEthic", label: "Work Ethic", type: "select", options: RATE_OPTS },
      { k: "customerService", label: "Customer Service", type: "select", options: RATE_OPTS },
      { k: "cleanliness", label: "Station Cleanliness & Organization", type: "select", options: RATE_OPTS },
      { k: "attendance", label: "Attendance & Punctuality", type: "select", options: RATE_OPTS },
      { k: "teamwork", label: "Teamwork", type: "select", options: RATE_OPTS },
      { k: "overall", label: "Overall (auto)", type: "readonly" },
      { k: "comments", label: "Manager Comments", type: "textarea" },
      { k: "recognition", label: "Recognition / Praise", type: "textarea" },
      { k: "improvement", label: "Area Requiring Improvement", type: "textarea" },
      { k: "followupNeeded", label: "Follow-up needed?", type: "select", options: ["No", "Yes"] },
      { k: "followupDate", label: "Follow-up Date", type: "date" }
    ]}
  };

  function fieldHtml(f) {
    var span = (f.type === "textarea") ? ";grid-column:1/-1" : "";
    var showAttr = f.showIf ? ' data-rowshowif="' + f.showIf.k + "=" + f.showIf.val + '"' : "";
    var inner;
    if (f.type === "select") {
      inner = '<select data-k="' + f.k + '"><option value="">—</option>' +
        f.options.filter(function (o) { return o !== ""; }).map(function (o) { return "<option>" + escapeHtml(o) + "</option>"; }).join("") + "</select>";
    } else if (f.type === "textarea") {
      inner = '<textarea data-k="' + f.k + '" maxlength="2000"></textarea>';
    } else if (f.type === "readonly") {
      inner = '<input type="text" data-k="' + f.k + '" readonly tabindex="-1">';
    } else if (f.type === "currency") {
      inner = '<div class="currency"><input type="text" inputmode="decimal" data-k="' + f.k + '" data-currency placeholder="0.00"></div>';
    } else if (f.type === "number") {
      inner = '<input type="number" data-k="' + f.k + '" inputmode="numeric" min="0" step="any">';
    } else if (f.type === "date") {
      inner = '<input type="date" data-k="' + f.k + '">';
    } else if (f.type === "time") {
      inner = '<input type="time" data-k="' + f.k + '">';
    } else {
      inner = '<input type="text" data-k="' + f.k + '" maxlength="400">';
    }
    return '<div class="field" style="margin-bottom:10px' + span + '"' + showAttr + '><span class="mini-label">' + escapeHtml(f.label) + '</span>' + inner + "</div>";
  }

  function rowHtml(type, n, uid) {
    var def = ROW_DEFS[type];
    var cols = def.fields.length > 3 ? "repeat(auto-fit,minmax(150px,1fr))" : "repeat(auto-fit,minmax(130px,1fr))";
    var up = def.upload
      ? '<div class="uploader" data-upload="' + def.upload + "_" + uid + '" style="grid-column:1/-1">' +
          '<label class="upload-btn"><input type="file" class="upload-input" accept="image/*,application/pdf" multiple>📎 Upload file(s)</label>' +
          '<div class="thumbs"></div>' +
          '<div class="upload-meta">Accepted: ' + ACCEPTED_LABEL + '.</div>' +
        '</div>'
      : "";
    return '<div class="row-num">' + n + '</div>' +
      '<button type="button" class="row-remove" title="Remove" aria-label="Remove entry">&times;</button>' +
      '<div class="row-grid" style="grid-template-columns:' + cols + '">' +
      def.fields.map(fieldHtml).join("") + up + "</div>";
  }

  function addRow(type, values) {
    var def = ROW_DEFS[type];
    var div = document.createElement("div");
    div.className = "row-item";
    div.dataset.type = type;
    div.dataset.uid = uuid().slice(0, 8);
    $(def.container).appendChild(div);
    renumber(type);
    if (values) {
      $$("[data-k]", div).forEach(function (inp) { if (values[inp.dataset.k] != null) inp.value = values[inp.dataset.k]; });
      refreshRow(div, type);
    }
    dirty = true; scheduleSave();
    return div;
  }

  function renumber(type) {
    var def = ROW_DEFS[type];
    Array.prototype.slice.call($(def.container).children).forEach(function (el, i) {
      var vals = {}; $$("[data-k]", el).forEach(function (inp) { vals[inp.dataset.k] = inp.value; });
      el.innerHTML = rowHtml(type, i + 1, el.dataset.uid);
      $$("[data-k]", el).forEach(function (inp) { if (vals[inp.dataset.k] != null) inp.value = vals[inp.dataset.k]; });
      if (def.upload) $$(".uploader", el).forEach(initUploader);
      refreshRow(el, type);
    });
  }

  function refreshRow(rowEl, type) {
    var def = ROW_DEFS[type];
    // row-level conditional fields
    $$("[data-rowshowif]", rowEl).forEach(function (box) {
      var cond = box.dataset.rowshowif.split("=");
      var src = $("[data-k=" + cond[0] + "]", rowEl);
      box.style.display = (src && src.value === cond[1]) ? "" : "none";
    });
    if (!def.calc) return;
    var g = function (k) { return parseNum(($("[data-k=" + k + "]", rowEl) || {}).value); };
    var set = function (k, v) { var o = $("[data-k=" + k + "]", rowEl); if (o) o.value = v; };
    if (type === "inv") { var t = g("orderQty") * g("unitCost"); set("totalCost", t ? money(t) : ""); }
    else if (type === "barber") { var d = g("salesGoal") - g("currentSales"); set("difference", (g("salesGoal") || g("currentSales")) ? money(d) : ""); }
    else if (type === "late") { set("minutes", diffMinutes(($("[data-k=scheduled]", rowEl) || {}).value, ($("[data-k=actual]", rowEl) || {}).value)); }
    else if (type === "rating") {
      var keys = ["attitude", "workEthic", "customerService", "cleanliness", "attendance", "teamwork"];
      var vals = keys.map(g).filter(function (v) { return v > 0; });
      set("overall", vals.length ? (vals.reduce(function (a, b) { return a + b; }, 0) / vals.length).toFixed(1) + " / 5" : "");
    }
  }

  function diffMinutes(a, b) {
    if (!a || !b) return "";
    var pa = a.split(":"), pb = b.split(":");
    if (pa.length < 2 || pb.length < 2) return "";
    var m = Math.abs((parseInt(pb[0], 10) * 60 + parseInt(pb[1], 10)) - (parseInt(pa[0], 10) * 60 + parseInt(pa[1], 10)));
    return isNaN(m) ? "" : m + " min";
  }

  // =========================================================================
  // CURRENCY
  // =========================================================================
  function attachCurrency(scope) {
    $$("[data-currency]", scope || document).forEach(function (inp) {
      if (inp.__cur) return; inp.__cur = true;
      inp.addEventListener("blur", function () {
        var raw = String(inp.value).replace(/[^0-9.\-]/g, "");
        if (raw === "") { inp.value = ""; return; }
        var v = Math.abs(parseFloat(raw)); // no negative currency
        inp.value = isNaN(v) ? "" : money(v);
      });
    });
  }

  // =========================================================================
  // FILE UPLOADS
  // =========================================================================
  function totalUploadBytes() {
    var total = 0;
    Object.keys(uploads).forEach(function (b) {
      (uploads[b] || []).forEach(function (f) { total += f.dataUrl.length * 0.75; });
    });
    return total;
  }
  function compressImage(file) {
    return new Promise(function (resolve) {
      if (file.type !== "image/jpeg" && file.type !== "image/png" && file.type !== "image/jpg") {
        var r = new FileReader();
        r.onload = function () { resolve({ name: file.name, type: file.type, dataUrl: r.result }); };
        r.onerror = function () { resolve(null); };
        r.readAsDataURL(file);
        return;
      }
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var scale = Math.min(1, MAX_IMG_DIM / Math.max(img.width, img.height));
        var w = Math.round(img.width * scale), h = Math.round(img.height * scale);
        var c = document.createElement("canvas"); c.width = w; c.height = h;
        c.getContext("2d").drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve({ name: (file.name || "photo").replace(/\.[^.]+$/, "") + ".jpg", type: "image/jpeg", dataUrl: c.toDataURL("image/jpeg", IMG_QUALITY) });
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }
  function initUploader(u) {
    if (u.__init) { renderThumbs(u.dataset.upload, $(".thumbs", u)); return; }
    u.__init = true;
    var bucket = u.dataset.upload;
    uploads[bucket] = uploads[bucket] || [];
    var input = $(".upload-input", u), thumbs = $(".thumbs", u);
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []); input.value = "";
      files.forEach(function (file) {
        if (ACCEPTED.indexOf(file.type) === -1) { flashError("“" + file.name + "” isn't an accepted file type (" + ACCEPTED_LABEL + ")."); return; }
        if (file.size > MAX_FILE_MB * 1024 * 1024) { flashError("“" + file.name + "” is larger than " + MAX_FILE_MB + " MB."); return; }
        if ((uploads[bucket] || []).length >= MAX_FILES_PER_BUCKET) { flashError("Up to " + MAX_FILES_PER_BUCKET + " files per item."); return; }
        compressImage(file).then(function (obj) {
          if (!obj) { flashError("Couldn't read “" + file.name + "”."); return; }
          if (totalUploadBytes() + obj.dataUrl.length * 0.75 > MAX_TOTAL_UPLOAD_MB * 1024 * 1024) {
            flashError("Total attachments exceed ~" + MAX_TOTAL_UPLOAD_MB + " MB. Please remove some files.");
            return;
          }
          uploads[bucket].push(obj); renderThumbs(bucket, thumbs); dirty = true;
        });
      });
    });
    renderThumbs(bucket, thumbs);
  }
  function renderThumbs(bucket, thumbs) {
    if (!thumbs) return;
    thumbs.innerHTML = "";
    (uploads[bucket] || []).forEach(function (f, idx) {
      var d = document.createElement("div"); d.className = "thumb";
      if (/^image\//.test(f.type)) d.innerHTML = '<img src="' + f.dataUrl + '" alt="' + escapeHtml(f.name) + '"><span class="fn">' + escapeHtml(f.name) + '</span>';
      else d.innerHTML = '<div class="doc">📄 ' + escapeHtml(f.name) + "</div>";
      var x = document.createElement("button");
      x.type = "button"; x.className = "x"; x.textContent = "×"; x.setAttribute("aria-label", "Remove file");
      x.onclick = function () { uploads[bucket].splice(idx, 1); renderThumbs(bucket, thumbs); dirty = true; };
      d.appendChild(x); thumbs.appendChild(d);
    });
  }

  // =========================================================================
  // CONDITIONAL VISIBILITY
  // =========================================================================
  function setupConditionals() {
    var loc = form.elements.storeLocation, otherField = $("#storeOtherField");
    var toggleOther = function () {
      var show = loc.value === "Other";
      otherField.style.display = show ? "" : "none";
      form.elements.storeLocationOther.required = show;
    };
    loc.addEventListener("change", toggleOther); toggleOther();

    var wom = form.elements.weekOfMonth;
    wom.addEventListener("change", function () {
      var v = wom.value, banner = $("#weekBanner");
      $$(".week-block").forEach(function (b) { b.open = (b.dataset.week === v); });
      if (v) {
        var names = { first: "First", second: "Second", third: "Third", fourth: "Fourth", fifth: "Fifth" };
        banner.innerHTML = "Showing tasks for the <b>" + names[v] + " week</b>. Other weeks remain available below if needed.";
      }
    });

    $$("[data-yesno]").forEach(function (yn) {
      yn.addEventListener("change", function () { paintYesNo(yn.dataset.yesno); });
    });

    var noMkt = $("#noMarketing");
    noMkt.addEventListener("change", function () {
      $("#marketingWrap").style.display = noMkt.checked ? "none" : "";
    });
  }
  function paintYesNo(name) {
    var yn = $('[data-yesno="' + name + '"]'); if (!yn) return;
    $$("label", yn).forEach(function (l) { l.classList.remove("on-yes", "on-no"); });
    var c = $("input:checked", yn);
    if (c) c.closest("label").classList.add(c.value === "yes" ? "on-yes" : "on-no");
    $$('[data-showif]').forEach(function (box) {
      var cond = box.dataset.showif.split("=");
      if (cond[0] === name) box.style.display = (c && c.value === cond[1]) ? "" : "none";
    });
  }

  // =========================================================================
  // TOTALS
  // =========================================================================
  function updateTotals() {
    // Marketing
    var mkt = serializeRows("mkt").filter(function (r) { return (r.service || r.total || r.barber); });
    var mTotal = 0, byBarber = {}, byPromo = {};
    mkt.forEach(function (r) {
      var amt = parseNum(r.total); mTotal += amt;
      if (r.barber) byBarber[r.barber] = (byBarber[r.barber] || 0) + amt;
      if (r.promo) byPromo[r.promo] = (byPromo[r.promo] || 0) + amt;
    });
    var mHtml = '<h4>Marketing Totals</h4>' +
      '<div class="row"><span>Number of services</span><span>' + mkt.length + '</span></div>' +
      '<div class="row grand"><span>Total amount</span><span>' + money(mTotal) + '</span></div>';
    if (Object.keys(byBarber).length) mHtml += '<div class="row"><span><small>By barber</small></span><span></span></div>' +
      Object.keys(byBarber).map(function (b) { return '<div class="row"><span><small>' + escapeHtml(b) + '</small></span><span>' + money(byBarber[b]) + '</span></div>'; }).join("");
    if (Object.keys(byPromo).length) mHtml += '<div class="row"><span><small>By promo type</small></span><span></span></div>' +
      Object.keys(byPromo).map(function (p) { return '<div class="row"><span><small>' + escapeHtml(p) + '</small></span><span>' + money(byPromo[p]) + '</span></div>'; }).join("");
    $("#mktTotals").innerHTML = mHtml;

    // Expenses
    var exp = serializeRows("expense").filter(function (r) { return (r.vendor || r.amount || r.category); });
    var eTotal = 0, byMethod = {}, byCat = {};
    exp.forEach(function (r) {
      var amt = parseNum(r.amount); eTotal += amt;
      var m = r.method === "Other" && r.methodOther ? r.methodOther : (r.method || "Unspecified");
      byMethod[m] = (byMethod[m] || 0) + amt;
      var c = r.category || "Uncategorized";
      byCat[c] = (byCat[c] || 0) + amt;
    });
    var eHtml = '<h4>Expense Totals</h4><div class="row grand"><span>Total weekly expenses</span><span>' + money(eTotal) + '</span></div>';
    if (Object.keys(byMethod).length) eHtml += '<div class="row"><span><small>By payment method</small></span><span></span></div>' +
      Object.keys(byMethod).map(function (m) { return '<div class="row"><span><small>' + escapeHtml(m) + '</small></span><span>' + money(byMethod[m]) + '</span></div>'; }).join("");
    if (Object.keys(byCat).length) eHtml += '<div class="row"><span><small>By category</small></span><span></span></div>' +
      Object.keys(byCat).map(function (c) { return '<div class="row"><span><small>' + escapeHtml(c) + '</small></span><span>' + money(byCat[c]) + '</span></div>'; }).join("");
    $("#expTotals").innerHTML = eHtml;
  }

  // =========================================================================
  // DRAFT AUTOSAVE (text only; files are not stored in the draft)
  // =========================================================================
  var saveTimer = null;
  function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveDraft, 500); }
  function serializeRows(type) {
    return Array.prototype.slice.call($(ROW_DEFS[type].container).children).map(function (el) {
      var o = {}; $$("[data-k]", el).forEach(function (i) { o[i.dataset.k] = i.value; }); return o;
    });
  }
  var ROW_TYPES = Object.keys(ROW_DEFS);
  function saveDraft() {
    try {
      var data = { fields: {}, rows: {}, step: currentStep };
      $$("input, select, textarea", form).forEach(function (el) {
        if (!el.name || el.type === "file") return;
        if (el.type === "radio") { if (el.checked) data.fields[el.name] = el.value; }
        else if (el.type === "checkbox") data.fields[el.name] = el.checked;
        else data.fields[el.name] = el.value;
      });
      ROW_TYPES.forEach(function (t) { data.rows[t] = serializeRows(t); });
      localStorage.setItem(DRAFT_KEY, JSON.stringify(data));
      $("#autosaveNote").innerHTML = "<b>✓ Progress saved</b> on this device.";
    } catch (e) { /* storage unavailable — degrade quietly */ }
  }
  function loadDraft() { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || "null"); } catch (e) { return null; } }
  function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch (e) {} }
  function restoreDraft(data) {
    ROW_TYPES.forEach(function (t) { ((data.rows && data.rows[t]) || []).forEach(function (v) { addRow(t, v); }); });
    Object.keys(data.fields || {}).forEach(function (name) {
      var val = data.fields[name], els = $$('[name="' + name + '"]', form);
      if (!els.length) return;
      if (els[0].type === "radio") els.forEach(function (r) { if (r.value === val) r.checked = true; });
      else if (els[0].type === "checkbox") els[0].checked = !!val;
      else els[0].value = val;
    });
  }

  // =========================================================================
  // VALIDATION
  // =========================================================================
  function clearInvalid() { $$(".invalid").forEach(function (el) { el.classList.remove("invalid"); }); }
  function mark(el) { if (el) el.classList.add("invalid"); }

  function validateStep(step) {
    var problems = [];
    if (step === 1) {
      [["managerName", "Manager Name"], ["storeLocation", "Store Location"], ["weekStart", "Week Start Date"], ["weekEnd", "Week End Date"], ["weekOfMonth", "Week of the Month"]]
        .forEach(function (r) { var el = form.elements[r[0]]; if (!String(el.value).trim()) { problems.push(r[1] + " is required."); mark(el); } });
      if (form.elements.storeLocation.value === "Other" && !fv("storeLocationOther")) { problems.push("Please enter the location."); mark(form.elements.storeLocationOther); }
      var ws = fv("weekStart"), we = fv("weekEnd");
      if (ws && we && we < ws) { problems.push("Week End Date cannot be before Week Start Date."); mark(form.elements.weekEnd); }
      var c = fv("managerContact");
      if (c && !/@/.test(c) && c.replace(/[^0-9]/g, "").length < 7) { problems.push("Manager Email or Phone doesn't look valid."); mark(form.elements.managerContact); }
      if (c && /@/.test(c) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c)) { problems.push("Manager email address isn't valid."); mark(form.elements.managerContact); }
    }
    if (step === 2) {
      WEEKLY_TASKS.forEach(function (t) {
        var el = form.elements["task_" + t.key];
        if (!el || !el.value) { problems.push("Choose a status for: " + t.label); }
        else if (el.value === "not_completed" && !fv("taskexplain_" + t.key)) {
          problems.push("Explain why “" + t.label + "” was not completed (with a follow-up plan).");
          mark(form.elements["taskexplain_" + t.key]);
        }
      });
    }
    if (step === 4) {
      if (!fb("expense_confirm")) problems.push("Please confirm expenses & receipts were entered accurately.");
      negativeCurrencyProblems(problems);
    }
    if (step === 8) {
      ["cert_reviewed", "cert_accurate", "cert_uploaded", "cert_contact"].forEach(function (n) {
        if (!fb(n)) problems.push("Please check all certification boxes.");
      });
      // de-dup identical cert message
      problems = problems.filter(function (v, i, a) { return a.indexOf(v) === i; });
      if (!fv("signature")) { problems.push("Type your full name as an electronic signature."); mark(form.elements.signature); }
    }
    return problems;
  }
  function negativeCurrencyProblems(problems) {
    $$("[data-currency]").forEach(function (inp) {
      if (parseNum(inp.value) < 0) { problems.push("Currency amounts cannot be negative."); mark(inp); }
    });
  }

  function flashError(msg) { showError(msg); setTimeout(function () { if (errorNote.textContent === msg) errorNote.style.display = "none"; }, 4000); }
  function showError(msgOrList) {
    if (Array.isArray(msgOrList)) errorNote.innerHTML = "Please fix the following:<ul>" + msgOrList.map(function (m) { return "<li>" + escapeHtml(m) + "</li>"; }).join("") + "</ul>";
    else errorNote.textContent = msgOrList;
    errorNote.style.display = "block";
    // Move the visible error into the active step so the user sees it
    var active = $(".step.active");
    if (active && errorNote.parentElement !== active) active.appendChild(errorNote);
    errorNote.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  function hideError() { errorNote.style.display = "none"; }

  // =========================================================================
  // WIZARD
  // =========================================================================
  var steps = $$(".step");
  var currentStep = 1;
  var totalSteps = steps.length;

  function buildChips() {
    $("#stepTotal").textContent = totalSteps;
    $("#stepsChips").innerHTML = steps.map(function (s) {
      return '<span class="chip" data-goto="' + s.dataset.step + '">' + s.dataset.step + ". " + escapeHtml(s.dataset.name) + "</span>";
    }).join("");
    $$("#stepsChips .chip").forEach(function (ch) {
      ch.addEventListener("click", function () { gotoStep(parseInt(ch.dataset.goto, 10), true); });
    });
  }
  function showStep(n) {
    steps.forEach(function (s) { s.classList.toggle("active", parseInt(s.dataset.step, 10) === n); });
    var active = steps[n - 1];
    $("#stepName").textContent = active.dataset.name;
    $("#stepNum").textContent = n;
    $("#progressFill").style.width = Math.round((n / totalSteps) * 100) + "%";
    $$("#stepsChips .chip").forEach(function (ch) {
      var num = parseInt(ch.dataset.goto, 10);
      ch.classList.toggle("active", num === n);
      ch.classList.toggle("done", num < n);
    });
    $("#btnPrev").hidden = (n === 1);
    var last = (n === totalSteps);
    $("#btnNext").style.display = last ? "none" : "";
    $("#btnSubmit").style.display = last ? "" : "none";
    if (last) renderReview();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function gotoStep(n, skipValidation) {
    if (n > currentStep && !skipValidation) {
      // validate each step from current up to the target
      for (var s = currentStep; s < n; s++) {
        var probs = validateStep(s);
        if (probs.length) { showStep(s); currentStep = s; showError(probs); return; }
      }
    }
    hideError();
    currentStep = Math.max(1, Math.min(totalSteps, n));
    showStep(currentStep);
    saveDraft();
  }

  // =========================================================================
  // REVIEW
  // =========================================================================
  function kv(k, v) { if (v == null || v === "") return ""; return '<div class="kv"><span class="k">' + escapeHtml(k) + '</span><span class="v">' + escapeHtml(v) + "</span></div>"; }
  function block(title, editStep, inner) {
    if (!inner) return "";
    return '<div class="review-block"><h4>' + escapeHtml(title) + '<button type="button" class="review-edit" data-edit="' + editStep + '">Edit</button></h4>' + inner + "</div>";
  }
  function fileCount() { var n = 0; Object.keys(uploads).forEach(function (b) { n += (uploads[b] || []).length; }); return n; }

  function renderReview() {
    updateTotals();
    var mgr = kv("Manager", fv("managerName")) +
      kv("Store", form.elements.storeLocation.value === "Other" ? fv("storeLocationOther") : fv("storeLocation")) +
      kv("Reporting period", fv("weekStart") + (fv("weekEnd") ? " to " + fv("weekEnd") : "")) +
      kv("Week of month", fv("weekOfMonth")) +
      kv("Sales to date", fv("salesToDate")) + kv("Sales goal", fv("salesGoal")) +
      kv("Report completed", fv("completedDate")) + kv("Contact", fv("managerContact"));

    var tasks = WEEKLY_TASKS.map(function (t) {
      var st = form.elements["task_" + t.key] ? form.elements["task_" + t.key].value : "";
      var label = st === "completed" ? "✅ Completed" : st === "not_completed" ? "❌ Not Completed" : st === "na" ? "➖ N/A" : "—";
      return kv(t.label, label + (st === "not_completed" && fv("taskexplain_" + t.key) ? " — " + fv("taskexplain_" + t.key) : ""));
    }).join("");

    var mkt = serializeRows("mkt").filter(function (r) { return r.service || r.total; });
    var mTotal = mkt.reduce(function (a, r) { return a + parseNum(r.total); }, 0);
    var mktHtml = fb("no_marketing") ? kv("Marketing", "No marketing services this week")
      : kv("Marketing services", mkt.length + " · " + money(mTotal) + " total");

    var exp = serializeRows("expense").filter(function (r) { return r.vendor || r.amount; });
    var eTotal = exp.reduce(function (a, r) { return a + parseNum(r.amount); }, 0);
    var expHtml = kv("Expenses", exp.length + " · " + money(eTotal) + " total") + kv("Expense confirmation", fb("expense_confirm") ? "Confirmed" : "Not confirmed");

    var att = "";
    if (fv("att_late") === "yes") att += kv("Late/early entries", String(serializeRows("late").filter(function (r) { return r.name; }).length));
    if (fv("att_absent") === "yes") att += kv("Absences", String(serializeRows("absent").filter(function (r) { return r.name; }).length));
    if (!att) att = kv("Attendance", "No issues reported");

    var ratings = serializeRows("rating").filter(function (r) { return r.name; });
    var ratingHtml = ratings.length
      ? ratings.map(function (r) { return kv(r.name, "Overall " + (r.overall || "—")); }).join("")
      : kv("Barber ratings", "None entered");

    var shop = kv("Overall condition", fv("shop_condition") ? fv("shop_condition") + " / 5" : "") +
      kv("Priorities next week", fv("shop_priorities")) + kv("Assistance needed", fv("shop_assistance"));

    var files = kv("Files attached", String(fileCount()));

    $("#reviewArea").innerHTML =
      block("Manager Information", 1, mgr) +
      block("Weekly Tasks", 2, tasks) +
      block("Marketing & Expenses", 4, mktHtml + expHtml) +
      block("Attendance", 5, att) +
      block("Barber Ratings", 6, ratingHtml) +
      block("Shop Report", 7, shop) +
      block("Attachments", 7, files);

    $$("#reviewArea .review-edit").forEach(function (b) {
      b.addEventListener("click", function () { gotoStep(parseInt(b.dataset.edit, 10), true); });
    });
  }

  // =========================================================================
  // PAYLOAD
  // =========================================================================
  function collectRows(type) {
    var def = ROW_DEFS[type];
    var rows = Array.prototype.slice.call($(def.container).children);
    return rows.map(function (el) {
      var o = {}; $$("[data-k]", el).forEach(function (i) { o[i.dataset.k] = i.value.trim ? i.value.trim() : i.value; });
      if (def.upload) o.__bucket = def.upload + "_" + el.dataset.uid;
      return o;
    }).filter(function (row) {
      return def.fields.some(function (f) { return String(row[f.k] || "").trim() !== ""; }) ||
        (row.__bucket && (uploads[row.__bucket] || []).length);
    });
  }

  function collectPayload(submissionId) {
    var yn = function (n) { return fv(n); };
    return {
      submissionId: submissionId,
      token: session ? session.token : "",
      hp: fv("company_website"),
      completedDate: fv("completedDate"),
      submittedAtClient: new Date().toISOString(),
      signature: fv("signature"),
      certification: { reviewed: fb("cert_reviewed"), accurate: fb("cert_accurate"), uploaded: fb("cert_uploaded"), contact: fb("cert_contact") },
      manager: {
        name: fv("managerName"),
        storeLocation: form.elements.storeLocation.value === "Other" ? fv("storeLocationOther") : fv("storeLocation"),
        storeLocationRaw: fv("storeLocation"),
        weekStart: fv("weekStart"), weekEnd: fv("weekEnd"), weekOfMonth: fv("weekOfMonth"),
        salesToDate: fv("salesToDate"), salesGoal: fv("salesGoal"), contact: fv("managerContact")
      },
      weeklyTasks: WEEKLY_TASKS.map(function (t) {
        return { key: t.key, label: t.label,
          status: form.elements["task_" + t.key] ? form.elements["task_" + t.key].value : "",
          explanation: fv("taskexplain_" + t.key), notes: fv("tasknote_" + t.key) };
      }),
      monthly: {
        weekOfMonth: fv("weekOfMonth"),
        first: {
          teamMeeting: { date: fv("fw_meeting_date"), attendees: fv("fw_meeting_attendees"), summary: fv("fw_meeting_summary"),
            feedback: fv("fw_meeting_feedback"), decisions: fv("fw_meeting_decisions"), responsible: fv("fw_meeting_responsible"), dueDate: fv("fw_meeting_due") },
          timeOff: { reviewed: fb("fw_timeoff_reviewed"), askedBarbers: fb("fw_timeoff_asked"), requests: collectRows("fwTimeoff") },
          hostessEval: yn("fw_hostess_needed") === "yes" ? {
            needed: true, name: fv("fw_hostess_name"), date: fv("fw_hostess_date"),
            attendance: fv("fw_hostess_attendance"), customerService: fv("fw_hostess_service"), communication: fv("fw_hostess_comm"),
            workEthic: fv("fw_hostess_ethic"), cleanliness: fv("fw_hostess_clean"),
            strengths: fv("fw_hostess_strengths"), improvement: fv("fw_hostess_improve"), actionPlan: fv("fw_hostess_action"),
            followUp: fv("fw_hostess_followup"), comments: fv("fw_hostess_comments")
          } : { needed: yn("fw_hostess_needed") === "no" ? false : null }
        },
        second: {
          productOrder: collectChecklist("productOrder"),
          productMisc: collectRows("prodMisc"),
          barberPlan: yn("sw_barber_needed") === "yes" ? { needed: true, entries: collectRows("barber") } : { needed: yn("sw_barber_needed") === "no" ? false : null }
        },
        third: { supplyOrder: collectChecklist("supplyOrder"), supplyMisc: collectRows("supplyMisc") },
        fourth: {
          whatsapp: { sent: yn("fw4_sent"), dateSent: fv("fw4_date_sent"), meetingDate: fv("fw4_meeting_date"), meetingTime: fv("fw4_meeting_time"), notes: fv("fw4_notes") },
          incidents: yn("fw4_incidents") === "yes" ? { any: true, reports: collectRows("incident") } : { any: yn("fw4_incidents") === "no" ? false : null },
          oneOnOne: yn("fw4_oneonone") === "yes" ? { needed: true, entries: collectRows("oneonone") } : { needed: yn("fw4_oneonone") === "no" ? false : null }
        },
        fifth: { notes: fv("ffw_notes") }
      },
      marketing: { none: fb("no_marketing"), services: fb("no_marketing") ? [] : collectRows("mkt") },
      expenses: { confirmed: fb("expense_confirm"), items: collectRows("expense") },
      hostessHours: collectRows("host"),
      attendance: {
        late: yn("att_late") === "yes" ? { any: true, entries: collectRows("late") } : { any: yn("att_late") === "no" ? false : null },
        absent: yn("att_absent") === "yes" ? { any: true, entries: collectRows("absent") } : { any: yn("att_absent") === "no" ? false : null }
      },
      barberRatings: collectRows("rating"),
      shopReport: {
        condition: fv("shop_condition"), cleanliness: fv("shop_cleanliness"), maintenance: fv("shop_maintenance"),
        equipment: fv("shop_equipment"), supply: fv("shop_supply"), complaints: fv("shop_complaints"), positive: fv("shop_positive"),
        team: fv("shop_team"), staffing: fv("shop_staffing"), schedule: fv("shop_schedule"), ownership: fv("shop_ownership"),
        assistance: fv("shop_assistance"), priorities: fv("shop_priorities"), comments: fv("shop_comments")
      },
      uploads: uploads
    };
  }

  // =========================================================================
  // SUBMISSION
  // =========================================================================
  var submitting = false;
  function submissionId() {
    var id = null; try { id = sessionStorage.getItem(SUBMIT_ID_KEY); } catch (e) {}
    if (!id) { id = uuid(); try { sessionStorage.setItem(SUBMIT_ID_KEY, id); } catch (e) {} }
    return id;
  }

  function setSubmitting(on) {
    submitting = on;
    var b = $("#btnSubmit"); b.disabled = on; b.textContent = on ? "Submitting…" : "Submit Report";
    $("#btnPrev").disabled = on;
  }

  function doSubmit() {
    hideError(); warnNote.classList.remove("show");
    if (fv("company_website")) { showSuccess("", true); return; } // honeypot tripped

    // full validation across required steps
    var all = [];
    [1, 2, 4, 8].forEach(function (s) { all = all.concat(validateStep(s)); });
    all = all.filter(function (v, i, a) { return a.indexOf(v) === i; });
    if (all.length) { showError(all); return; }

    if (ENDPOINT_URL.indexOf("PASTE_") === 0) {
      showError("The form isn't connected to email yet. Add your Apps Script Web App URL at the top of app.js (see README).");
      return;
    }

    setSubmitting(true);
    var payload = collectPayload(submissionId());
    var body = JSON.stringify(payload);

    // Primary attempt: readable response so we can CONFIRM delivery.
    fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: body })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.status === "success") {
          clearDraft(); dirty = false;
          try { sessionStorage.removeItem(SUBMIT_ID_KEY); } catch (e) {}
          showSuccess(data.ref || "", data.emailDelivered !== false, data.emailDelivered === false);
        } else if (data && /access code|session has expired/i.test(data.message || "")) {
          // Session no longer valid — send them back to the code screen.
          clearSession();
          setSubmitting(false);
          showError((data.message || "Your session expired.") + " Your answers are saved on this device.");
        } else {
          throw new Error((data && data.message) || "Server error");
        }
      })
      .catch(function () {
        // Couldn't read a confirmation. Best-effort delivery so data isn't lost
        // (server dedupes by submissionId, so this won't double-send/email),
        // then tell the user honestly that delivery is unconfirmed.
        fetch(ENDPOINT_URL, { method: "POST", mode: "no-cors", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: body })
          .catch(function () {})
          .then(function () { showUnconfirmed(); });
      });
  }

  function showSuccess(ref, delivered, needsAttention) {
    form.style.display = "none";
    $("#restoreBanner").classList.remove("show");
    var box = $("#refBox");
    if (ref) { box.textContent = "Ref: " + ref; box.style.display = ""; }
    else { box.style.display = "none"; }
    if (needsAttention) {
      $("#successText").innerHTML = "Your report was <b>received and saved</b>. Email delivery to the office needs attention — the team has been notified and no information was lost.";
    }
    $("#successMsg").classList.add("show");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function showUnconfirmed() {
    setSubmitting(false);
    warnNote.innerHTML = "We sent your report but <b>couldn't confirm email delivery</b> from this device. Your information is saved and was not lost. " +
      "You can safely <b>press Submit again to retry</b> — duplicates are prevented automatically.";
    warnNote.classList.add("show");
    warnNote.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // =========================================================================
  // OPTIONAL LOGO
  // =========================================================================
  function tryLogo() {
    var candidates = ["logo.png", "logo.svg", "logo.jpg", "logo.jpeg", "assets/logo.png", "images/logo.png"];
    (function next(i) {
      if (i >= candidates.length) return;
      var img = new Image();
      img.onload = function () { /* BU header stays — no logo swap (Dec 3, 2026). */ };
      img.onerror = function () { next(i + 1); };
      img.src = candidates[i];
    })(0);
  }

  // =========================================================================
  // INIT
  // =========================================================================
  // =========================================================================
  // ACCESS GATE — verify the 6-digit code before revealing the form
  // =========================================================================
  function chromeBar(show) {
    var pw = $(".progress-wrap");
    if (pw) pw.style.display = show ? "" : "none";
  }

  function showGate() {
    chromeBar(false);
    $("#teamCard").style.display = "none";
    $("#gateCard").style.display = "";
    form.style.display = "none";
    var btn = $("#gateBtn"), input = $("#accessCode"), err = $("#gateError");

    function fail(msg) {
      err.textContent = msg; err.style.display = "block";
      btn.disabled = false; btn.textContent = "Unlock Report";
      input.value = ""; paint();
    }
    function paint() {
      var n = String(input.value || "").length;
      $$("#pinDots span").forEach(function (d, i) { d.classList.toggle("f", i < n); });
    }
    function attempt() {
      var code = String(input.value || "").replace(/[^0-9]/g, "");
      err.style.display = "none";
      if (code.length !== 6) { fail("Please enter your 6-digit access code."); return; }
      if (ENDPOINT_URL.indexOf("PASTE_") === 0) { fail("The form isn't connected yet (see README)."); return; }
      btn.disabled = true; btn.textContent = "Checking…";

      fetch(ENDPOINT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: "verify", code: code })
      })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.status === "success" && d.token) {
            session = { token: d.token, name: (d.manager || {}).name || "", location: (d.manager || {}).location || "", isAdmin: !!(d.manager || {}).isAdmin };
            saveSession(session);
            $("#gateCard").style.display = "none";
            afterAuth();
          } else {
            fail((d && d.message) || "That access code is not recognized.");
          }
        })
        .catch(function () { fail("Couldn't reach the server. Check your connection and try again."); });
    }

    btn.addEventListener("click", attempt);
    // PIN keypad (mockup design, Dec 3, 2026): round pad + dots replace the
    // typed field; the hidden #accessCode input still carries the value and
    // the same verify call runs when the 6th digit lands.
    function press(k) {
      var v = String(input.value || "").replace(/[^0-9]/g, "");
      if (k === "del") v = v.slice(0, -1);
      else if (v.length < 6) v += k;
      input.value = v; paint();
      if (v.length === 6) setTimeout(attempt, 160);
    }
    $$(".pin-key[data-pin]").forEach(function (b) {
      b.addEventListener("click", function () { press(b.getAttribute("data-pin")); });
    });
    document.addEventListener("keydown", function (e) {
      if ($("#gateCard").style.display === "none") return;
      var pv = document.getElementById("pinView");
      if (!pv || pv.style.display === "none") return;
      if (/^[0-9]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") press("del");
      else if (e.key === "Enter") attempt();
    });
    paint();
  }

  /** Lock identity fields to the verified manager. */
  function applyIdentity() {
    if (!session) return;
    if (session.name) {
      form.elements.managerName.value = session.name;
      form.elements.managerName.readOnly = true;
      form.elements.managerName.style.background = "#26221a";
    }
    if (session.location) {
      var sel = form.elements.storeLocation;
      var found = false;
      Array.prototype.slice.call(sel.options).forEach(function (o) { if (o.value === session.location) found = true; });
      if (!found && session.location) { var o = document.createElement("option"); o.textContent = session.location; sel.appendChild(o); }
      sel.value = session.location;
      // Restrict to the assigned location only.
      Array.prototype.slice.call(sel.options).forEach(function (opt) {
        if (opt.value && opt.value !== session.location) opt.disabled = true;
      });
      sel.dispatchEvent(new Event("change"));
    }
  }

  function init() {
    session = loadSession();
    if (!session) { showGate(); return; }
    afterAuth();
  }

  /** After a verified session: admins and location managers get the chooser;
      everyone else goes straight to the 8-step report form. */
  function afterAuth() {
    if (session && session.isAdmin) { showChooser(); return; }
    // Managers assigned to a known shop location get the location check-in chooser.
    var loc = String((session && session.location) || "").trim().toLowerCase();
    if (loc === "miami / edgewater" || loc === "pinecrest" || loc === "studio") { showChooser(); return; }
    // 8-step Weekly Manager Report retired Oct 7, 2026 — fall back to chooser.
    showChooser();
  }

  /** Shop locations with a check-in flow. Values must match the backend's allowed list. */
  var LOCATIONS = ["Miami / Edgewater", "Pinecrest", "Studio"];

  /** Locations whose check-in buttons are visible to the current session. */
  function visibleLocations_() {
    var nm = String((session && session.name) || "").trim();
    var isNicole = /^nicole\b/i.test(nm);
    var admin = !!(session && session.isAdmin);
    var loc = String((session && session.location) || "").trim();
    if (admin || isNicole || !loc) return LOCATIONS.slice();
    for (var i = 0; i < LOCATIONS.length; i++) {
      if (LOCATIONS[i].toLowerCase() === loc.toLowerCase()) return [LOCATIONS[i]];
    }
    return [];
  }

  function showChooser() {
    chromeBar(false);
    form.style.display = "none";
    $("#officeCard").style.display = "none";
    $("#areaCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none";
    $("#locCard").style.display = "none";
    $("#chooserCard").style.display = "";
    var nm = String((session && session.name) || "").trim();
    var isNicole = /^nicole\b/i.test(nm);
    var admin = !!(session && session.isAdmin);
    // Location check-ins moved into Team Tasks (Dec 1, 2026 — Nicole):
    // no check-in can be started from this chooser anymore. Dario opens
    // Pinecrest and Juan opens Edgewater from their Team Tasks pages;
    // Nicole's admin page keeps all three for coverage. showLoc() and the
    // check-in form itself are unchanged — only the entry points moved.
    $("#chooseDash").style.display = isNicole ? "" : "none";
    $("#chooseTeam").style.display = "";
    if (!showChooser.__init) {
      showChooser.__init = true;
      // chooseReport removed — 8-step report retired Oct 7, 2026.
      // chooseOffice removed — Monthly Expense Report button retired Oct 8, 2026 (Spark does it at month-end).
      // chooseEdgewater/choosePinecrest/chooseStudio removed Dec 1, 2026 — check-ins live in Team Tasks now.
      $("#chooseDash").addEventListener("click", showDash);
      $("#chooseTeam").addEventListener("click", showTeam);
      $("#chooseLogout").addEventListener("click", doLogout);
    }
  }


  var formStarted = false;
  // DEPRECATED Oct 7, 2026: 8-step Weekly Manager Report retired.
  // Location check-ins cover everything. Kept for reference only — unreachable.
  function showReportForm() {
    $("#chooserCard").style.display = "none";
    $("#officeCard").style.display = "none";
    $("#areaCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none";
    $("#locCard").style.display = "none";
    form.style.display = "";
    if (!formStarted) { formStarted = true; startForm(); }
  }

  // =========================================================================
  // OFFICE DOCUMENTS (admins) — commission payouts, hostess hours,
  // bank & checks, monthly expense reports. Filed instantly on submit.
  // =========================================================================
  var OFFICE_ACCEPTED_EXT = ["pdf", "jpg", "jpeg", "png", "heic", "xlsx", "xls", "csv"];
  var odUploads = [];

  // =========================================================================
  // DEPRECATED: AREA MANAGER CHECK-IN (Dario) — Tuesday Check and Friday Sales Check.
  // The chooser buttons were removed; location check-ins replaced
  // these person-based flows. Code kept for reference only — unreachable.
  // =========================================================================
  var AREA_SHOPS = ["Edgewater", "Pinecrest", "Studio"];
  var areaMode = "";

  function showArea() {
    $("#chooserCard").style.display = "none";
    form.style.display = "none";
    $("#officeCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none";
    $("#locCard").style.display = "none";
    $("#areaCard").style.display = "";
    initArea();
  }

  function segHtml(key, options) {
    // options: [["All good","ok"], ["Issue found","no"], ...]
    var cols = options.length;
    var html = '<div class="status-opts seg" data-seg="' + key + '" style="grid-template-columns:repeat(' + cols + ',1fr)">';
    options.forEach(function (o) {
      html += '<label data-val="' + escapeHtml(o[0]) + '" data-tone="' + o[1] + '">' + escapeHtml(o[0]) + "</label>";
    });
    return html + "</div>";
  }

  function segValue(root, key) {
    var seg = root.querySelector('[data-seg="' + key + '"]');
    return (seg && seg.dataset.val) || "";
  }

  function buildAreaForms() {
    var tue = "";
    AREA_SHOPS.forEach(function (shop) {
      tue += '<div class="group" data-shop="' + shop + '"><h3>' + shop + "</h3>" +
        '<div class="seg-label">MER reviewed *</div>' + segHtml("mer_" + shop, [["All good", "ok"], ["Issue found", "no"]]) +
        '<div class="field area-notes" data-notes="' + shop + '" style="display:none;margin-top:10px"><label>Notes (required for issues) *</label>' +
        '<textarea data-notesbox="' + shop + '" placeholder="What did you find at ' + shop + '?"></textarea></div></div>';
    });
    tue += '<div class="group"><h3>Once this week</h3>' +
      '<div class="field"><label>Squire duplicates merged this week *</label>' +
      '<input type="text" inputmode="numeric" id="areaDups" placeholder="0">' +
      '<div class="hint">Minimum 30 per week while we clear the backlog (there are thousands).</div></div>' +
      '<div class="seg-label">Careers form replies *</div>' + segHtml("careers", [["Done", "ok"], ["None this week", "na"]]) +
      '<div class="seg-label">Training paperwork printed *</div>' + segHtml("training", [["Yes", "ok"], ["Need to reprint", "no"]]) +
      '<div class="seg-label">Holiday campaigns scheduled *</div>' + segHtml("campaigns", [["Yes", "ok"], ["No holiday coming", "na"], ["Not yet", "no"]]) +
      '<div class="seg-label">Payroll — new contractors / staff changes added *</div>' + segHtml("payroll", [["Updated", "ok"], ["No changes this week", "na"]]) +
      '<div class="seg-label">Monthly sit-down with Nicole *</div>' + segHtml("sitdown", [["Done this month", "ok"], ["Scheduled", "na"], ["Not yet", "no"]]) +
      '<div class="field" style="margin-top:8px"><label>Improvement idea <span class="opt">(optional)</span></label><textarea id="areaIdea"></textarea></div>' +
      '<div class="field" style="margin-top:10px"><label>Anything Nicole needs to know? <span class="opt">(optional)</span></label>' +
      '<textarea id="areaForNicole"></textarea></div></div>';
    $("#areaTueForm").innerHTML = tue;

    var fri = "";
    AREA_SHOPS.forEach(function (shop) {
      fri += '<div class="group" data-fshop="' + shop + '"><h3>' + shop + ' <span class="pct-tag" data-tag="' + shop + '"></span></h3>' +
        '<div class="two-col"><div class="field"><label>Sales so far ($) *</label>' +
        '<input type="text" inputmode="decimal" data-sales="' + shop + '" placeholder="0.00"></div>' +
        '<div class="field"><label>Weekly goal ($) *</label>' +
        '<input type="text" inputmode="decimal" data-goal="' + shop + '" placeholder="0.00"></div></div>' +
        '<div class="hint" data-pct="' + shop + '">Enter sales and goal to see % vs goal.</div>' +
        '<div data-behindwrap="' + shop + '" style="display:none;margin-top:10px">' +
        '<div class="seg-label">Campaign sent? *</div>' + segHtml("camp_" + shop, [["Yes", "ok"], ["No", "no"]]) +
        '<div class="field" data-whywrap="' + shop + '" style="display:none;margin-top:8px"><label>Why not? *</label>' +
        '<textarea data-why="' + shop + '"></textarea></div></div></div>';
    });
    $("#areaFriForm").innerHTML = fri;
  }

  function areaTueRefresh() {
    // show/require notes per shop when an issue is picked
    AREA_SHOPS.forEach(function (shop) {
      var root = $("#areaTueForm");
      var issue = segValue(root, "mer_" + shop) === "Issue found";
      var wrap = root.querySelector('[data-notes="' + shop + '"]');
      if (wrap) wrap.style.display = issue ? "" : "none";
    });
  }

  function areaFriRefresh(shop) {
    var root = $("#areaFriForm");
    var sales = parseFloat(String(root.querySelector('[data-sales="' + shop + '"]').value).replace(/[^0-9.\-]/g, ""));
    var goal = parseFloat(String(root.querySelector('[data-goal="' + shop + '"]').value).replace(/[^0-9.\-]/g, ""));
    var pctEl = root.querySelector('[data-pct="' + shop + '"]');
    var tagEl = root.querySelector('[data-tag="' + shop + '"]');
    var wrap = root.querySelector('[data-behindwrap="' + shop + '"]');
    if (!(goal > 0) || isNaN(sales)) {
      pctEl.textContent = "Enter sales and goal to see % vs goal.";
      tagEl.innerHTML = ""; wrap.style.display = "none"; return;
    }
    var pct = (sales / goal - 1) * 100;
    var rounded = Math.round(pct * 10) / 10;
    var behind = pct <= -3;
    pctEl.textContent = (rounded >= 0 ? "+" : "") + rounded + "% vs goal";
    tagEl.innerHTML = behind ? '<span class="behind-tag">BEHIND</span>' : '<span class="ontrack-tag">On pace</span>';
    wrap.style.display = behind ? "" : "none";
  }

  function areaSetMode(mode) {
    areaMode = mode;
    $("#areaTabTue").classList.toggle("on", mode === "tuesday");
    $("#areaTabFri").classList.toggle("on", mode === "friday");
    $("#areaTueForm").style.display = mode === "tuesday" ? "" : "none";
    $("#areaFriForm").style.display = mode === "friday" ? "" : "none";
    $("#areaSubmit").style.display = mode ? "" : "none";
    $("#areaError").style.display = "none";
  }

  function areaFail(msg) {
    var e = $("#areaError");
    e.textContent = msg; e.style.display = "block";
    e.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function initArea() {
    if (initArea.__init) return;
    initArea.__init = true;
    buildAreaForms();
    $("#areaCard").addEventListener("click", function (e) {
      var lab = e.target.closest(".seg label");
      if (!lab) return;
      var seg = lab.parentElement;
      seg.dataset.val = lab.dataset.val;
      Array.prototype.slice.call(seg.children).forEach(function (l) { l.classList.remove("sel-ok", "sel-no", "sel-na"); });
      lab.classList.add("sel-" + lab.dataset.tone);
      if (seg.dataset.seg.indexOf("mer_") === 0) areaTueRefresh();
      if (seg.dataset.seg.indexOf("camp_") === 0) {
        var shop = seg.dataset.seg.slice(5);
        var why = $("#areaFriForm").querySelector('[data-whywrap="' + shop + '"]');
        if (why) why.style.display = seg.dataset.val === "No" ? "" : "none";
      }
    });
    $("#areaFriForm").addEventListener("input", function (e) {
      var shop = e.target.getAttribute("data-sales") || e.target.getAttribute("data-goal");
      if (shop) areaFriRefresh(shop);
    });
    $("#areaTabTue").addEventListener("click", function () { areaSetMode("tuesday"); });
    $("#areaTabFri").addEventListener("click", function () { areaSetMode("friday"); });
    $("#areaBack").addEventListener("click", showChooser);
    $("#areaSubmit").addEventListener("click", areaSubmit);
  }

  function areaCollect() {
    var shops = {};
    if (areaMode === "tuesday") {
      var root = $("#areaTueForm");
      AREA_SHOPS.forEach(function (shop) {
        shops[shop] = {
          mer: segValue(root, "mer_" + shop),
          notes: root.querySelector('[data-notesbox="' + shop + '"]').value.trim()
        };
      });
      return {
        checkType: "tuesday", shops: shops,
        duplicates: $("#areaDups").value,
        careers: segValue(root, "careers"), training: segValue(root, "training"),
        campaigns: segValue(root, "campaigns"), payroll: segValue(root, "payroll"),
        sitdown: segValue(root, "sitdown"), idea: $("#areaIdea").value.trim(),
        forNicole: $("#areaForNicole").value.trim()
      };
    }
    var froot = $("#areaFriForm");
    AREA_SHOPS.forEach(function (shop) {
      shops[shop] = {
        sales: froot.querySelector('[data-sales="' + shop + '"]').value,
        goal: froot.querySelector('[data-goal="' + shop + '"]').value,
        campaign: segValue(froot, "camp_" + shop),
        campaignWhy: froot.querySelector('[data-why="' + shop + '"]').value.trim()
      };
    });
    return { checkType: "friday", shops: shops };
  }

  function areaValidate(d) {
    var p = [];
    if (d.checkType === "tuesday") {
      AREA_SHOPS.forEach(function (shop) {
        var s = d.shops[shop];
        if (!s.mer) p.push(shop + ": pick an answer for MER reviewed.");
        if (s.mer === "Issue found" && !s.notes) p.push(shop + ": notes are required when an issue is found.");
      });
      var dups = parseInt(String(d.duplicates).replace(/[^0-9]/g, ""), 10);
      if (isNaN(dups) || dups < 30) p.push("Enter how many Squire duplicates you merged — minimum 30 per week while we clear the backlog.");
      if (!d.careers) p.push("Pick an answer for Careers form replies.");
      if (!d.training) p.push("Pick an answer for Training paperwork.");
      if (!d.campaigns) p.push("Pick an answer for Holiday campaigns.");
      if (!d.payroll) p.push("Pick an answer for Payroll (new contractors / staff changes).");
      if (!d.sitdown) p.push("Pick an answer for the monthly sit-down with Nicole.");
    } else {
      AREA_SHOPS.forEach(function (shop) {
        var s = d.shops[shop];
        var sales = parseFloat(String(s.sales).replace(/[^0-9.\-]/g, ""));
        var goal = parseFloat(String(s.goal).replace(/[^0-9.\-]/g, ""));
        if (isNaN(sales)) p.push(shop + ": enter sales so far.");
        if (!(goal > 0)) p.push(shop + ": enter the weekly goal.");
        if (goal > 0 && !isNaN(sales) && sales / goal - 1 <= -0.03) {
          if (!s.campaign) p.push(shop + " is behind — answer \"Campaign sent?\".");
          if (s.campaign === "No" && !s.campaignWhy) p.push(shop + ": say why no campaign was sent.");
        }
      });
    }
    return p;
  }

  function areaSubmit() {
    var btn = $("#areaSubmit"), ok = $("#areaSuccess");
    $("#areaError").style.display = "none"; ok.style.display = "none";
    if (!areaMode) { areaFail("Pick Tuesday Check or Friday Sales first."); return; }
    var d = areaCollect();
    var problems = areaValidate(d);
    if (problems.length) { areaFail(problems.join(" ")); return; }
    btn.disabled = true; btn.textContent = "Submitting…";
    d.action = "areacheck";
    d.token = session && session.token;
    d.submissionId = uuid();
    fetch(ENDPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(d)
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        btn.disabled = false; btn.textContent = "Submit Check-in";
        if (res && res.status === "success") {
          ok.innerHTML = "✅ <strong>Check-in submitted!</strong> Nicole has been emailed.<br>Reference: " + escapeHtml(res.ref || "");
          ok.style.display = "";
          ok.scrollIntoView({ behavior: "smooth", block: "center" });
        } else if (res && /access code|session has expired/i.test(res.message || "")) {
          clearSession(); session = null;
          $("#areaCard").style.display = "none";
          showGate();
        } else {
          areaFail((res && res.message) || "The server could not save the check-in. Please try again.");
        }
      })
      .catch(function () {
        btn.disabled = false; btn.textContent = "Submit Check-in";
        areaFail("Couldn't reach the server. Check your connection and try again.");
      });
  }

  // =========================================================================
  // DEPRECATED: KRYSTAL'S CHECK-IN — payroll, Tuesday duties, sales vs last week, card
  // expenses. The chooser buttons were removed; location check-ins
  // replaced these person-based flows. Code kept for reference only — unreachable.
  // =========================================================================
  var kMode = "";

  function showK() {
    $("#chooserCard").style.display = "none";
    form.style.display = "none";
    $("#officeCard").style.display = "none";
    $("#areaCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#locCard").style.display = "none";
    $("#kCard").style.display = "";
    initK();
  }

  function kWeekOfMonth() { return Math.ceil(new Date().getDate() / 7); }

  function buildKForms() {
    $("#kPayrollForm").innerHTML =
      '<div class="group"><h3>Payroll review (hours, commissions, tips)</h3>' +
      segHtml("k_payroll", [["All good", "ok"], ["Discrepancies found", "no"]]) +
      '<div class="field" id="kPayNotesWrap" style="display:none;margin-top:10px"><label>What discrepancies? *</label><textarea id="kPayNotes"></textarea>' +
      '<div class="seg-label">Resolved? *</div>' + segHtml("k_resolved", [["Resolved", "ok"], ["Still working on it", "no"]]) + "</div>" +
      '<div class="seg-label">"Bank &amp; Checks" file emailed to Attaf *</div>' + segHtml("k_attaf", [["Sent", "ok"], ["Not yet", "no"]]) +
      '<div class="field" id="kAttafWhyWrap" style="display:none;margin-top:8px"><label>Why not yet? *</label><textarea id="kAttafWhy"></textarea></div></div>';

    var wk = kWeekOfMonth();
    var sales = '<div class="group"><h3>Sales vs last week</h3>';
    AREA_SHOPS.forEach(function (shop) {
      sales += '<div style="border-top:1px solid var(--line);padding-top:10px;margin-top:10px"><b>' + shop + ' <span data-ktag="' + shop + '"></span></b>' +
        '<div class="two-col" style="margin-top:8px"><div class="field"><label>This week ($) *</label><input type="text" inputmode="decimal" data-kthis="' + shop + '" placeholder="0.00"></div>' +
        '<div class="field"><label>Last week ($) *</label><input type="text" inputmode="decimal" data-klast="' + shop + '" placeholder="0.00"></div></div>' +
        '<div class="hint" data-kpct="' + shop + '">Enter both weeks to compare.</div>' +
        '<div data-kdownwrap="' + shop + '" style="display:none;margin-top:10px">' +
        '<div class="seg-label">Engage campaign sent? *</div>' + segHtml("kcamp_" + shop, [["Campaign sent", "ok"], ["No campaign", "no"]]) +
        '<div data-kchatwrap="' + shop + '" style="display:none;margin-top:8px">' +
        '<div class="seg-label">Posted in managers chat? *</div>' + segHtml("kchat_" + shop, [["Posted in chat", "ok"], ["Not posted yet", "no"]]) +
        "</div></div></div>";
    });
    sales += "</div>";

    var card = '<p class="hint">Split shared purchases; confirm each shop paid its share to the Chase card.</p>';
    AREA_SHOPS.forEach(function (shop) {
      card += '<div style="margin-top:8px"><b>' + shop + "</b>" +
        segHtml("kshare_" + shop, [["Paid - matches", "ok"], ["Mismatch", "no"]]) +
        '<div class="field" data-ksharewrap="' + shop + '" style="display:none;margin-top:8px"><label>Describe the mismatch *</label><textarea data-kshare-notes="' + shop + '"></textarea></div></div>';
    });

    function weekBlock(n, title, inner) {
      return '<details class="collapse"' + (wk === n ? " open" : "") + '><summary>Week ' + n + " — " + title + (wk === n ? " ← this week" : "") + "</summary>" +
        '<div class="inner">' + (wk === n ? inner : '<p class="tbd">Not this week — nothing to fill.</p>') + "</div></details>";
    }
    var monthly =
      weekBlock(1, "Card expense + paperwork", card +
        '<div class="seg-label" style="margin-top:12px">Employee paperwork organized *</div>' + segHtml("k_paperwork", [["Organized", "ok"], ["Needs work", "no"]])) +
      weekBlock(2, "Inventory count",
        '<div class="seg-label">Inventory counted *</div>' + segHtml("k_inventory", [["Done", "ok"], ["Not yet", "no"]]) +
        '<div class="field" style="margin-top:8px"><label>What\u2019s running low? *</label><textarea id="kLowItems" placeholder="Write \u201cnothing low\u201d if fully stocked"></textarea></div>') +
      weekBlock(3, "Place the order",
        '<div class="seg-label">Order placed (email list + low items) *</div>' + segHtml("k_order", [["Done", "ok"], ["Not yet", "no"]]) +
        '<div class="field" id="kOrderNotesWrap" style="display:none;margin-top:8px"><label>Why not yet? *</label><textarea id="kOrderNotes"></textarea></div>') +
      weekBlock(4, "Follow-up + performance report",
        '<div class="seg-label">Order delivery *</div>' + segHtml("k_delivery", [["All delivered", "ok"], ["Missing items", "no"]]) +
        '<div class="field" id="kDeliveryNotesWrap" style="display:none;margin-top:8px"><label>What\u2019s missing? *</label><textarea id="kDeliveryNotes"></textarea></div>' +
        '<div class="seg-label">Monthly performance report *</div>' + segHtml("k_perf", [["Done", "ok"], ["Not yet", "no"]]));

    $("#kTueForm").innerHTML =
      '<p class="hint" style="margin:4px 0 10px">Week ' + wk + " of the month" + (wk === 5 ? " — no monthly items this week" : "") + "</p>" +
      '<div class="group"><h3>Every Tuesday</h3>' +
      '<div class="seg-label">New hires in the "Bank &amp; Checks" file *</div>' + segHtml("k_hires", [["All in the file", "ok"], ["Missing - told Dario", "no"]]) +
      '<div class="field" id="kHiresNotesWrap" style="display:none;margin-top:8px"><label>Who / what is missing? *</label><textarea id="kHiresNotes"></textarea></div>' +
      '<div class="seg-label">Google reviews (all 3 shops) *</div>' + segHtml("k_reviews", [["Done all 3 shops", "ok"], ["Not yet", "no"]]) + "</div>" +
      sales +
      (wk <= 4 ? '<h3 style="margin:14px 0 8px">This month\u2019s duties</h3>' + monthly : "") +
      '<div class="field" style="margin-top:12px"><label>Anything Nicole needs to know? <span class="opt">(optional)</span></label><textarea id="kForNicole"></textarea></div>';
  }

  function kSalesRefresh(shop) {
    var root = $("#kTueForm");
    var t = parseFloat(String(root.querySelector('[data-kthis="' + shop + '"]').value).replace(/[^0-9.\-]/g, ""));
    var l = parseFloat(String(root.querySelector('[data-klast="' + shop + '"]').value).replace(/[^0-9.\-]/g, ""));
    var pctEl = root.querySelector('[data-kpct="' + shop + '"]');
    var tagEl = root.querySelector('[data-ktag="' + shop + '"]');
    var wrap = root.querySelector('[data-kdownwrap="' + shop + '"]');
    if (!(l > 0) || isNaN(t)) { pctEl.textContent = "Enter both weeks to compare."; tagEl.innerHTML = ""; wrap.style.display = "none"; return; }
    var pct = Math.round((t / l - 1) * 1000) / 10;
    var down = t < l;
    pctEl.textContent = (pct >= 0 ? "+" : "") + pct + "% vs last week";
    tagEl.innerHTML = down ? '<span class="behind-tag">DOWN</span>' : '<span class="ontrack-tag">Up</span>';
    wrap.style.display = down ? "" : "none";
  }

  function kSetMode(mode) {
    kMode = mode;
    [["payroll", "#kTabPayroll", "#kPayrollForm"], ["tuesday", "#kTabTue", "#kTueForm"]].forEach(function (t) {
      $(t[1]).classList.toggle("on", mode === t[0]);
      $(t[2]).style.display = mode === t[0] ? "" : "none";
    });
    $("#kSubmit").style.display = mode ? "" : "none";
    $("#kError").style.display = "none";
  }

  function kFail(msg) {
    var e = $("#kError");
    e.textContent = msg; e.style.display = "block";
    e.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function initK() {
    if (initK.__init) return;
    initK.__init = true;
    buildKForms();
    $("#kCard").addEventListener("click", function (e) {
      var lab = e.target.closest(".seg label");
      if (!lab) return;
      var seg = lab.parentElement;
      seg.dataset.val = lab.dataset.val;
      Array.prototype.slice.call(seg.children).forEach(function (l) { l.classList.remove("sel-ok", "sel-no", "sel-na"); });
      lab.classList.add("sel-" + lab.dataset.tone);
      var k = seg.dataset.seg, v = seg.dataset.val;
      if (k === "k_payroll") $("#kPayNotesWrap").style.display = v === "Discrepancies found" ? "" : "none";
      if (k === "k_attaf") $("#kAttafWhyWrap").style.display = v === "Not yet" ? "" : "none";
      if (k === "k_hires") $("#kHiresNotesWrap").style.display = v === "Missing - told Dario" ? "" : "none";
      if (k === "k_order") { var w = $("#kOrderNotesWrap"); if (w) w.style.display = v === "Not yet" ? "" : "none"; }
      if (k === "k_delivery") { var w2 = $("#kDeliveryNotesWrap"); if (w2) w2.style.display = v === "Missing items" ? "" : "none"; }
      if (k.indexOf("kcamp_") === 0) {
        var shop = k.slice(6);
        $("#kTueForm").querySelector('[data-kchatwrap="' + shop + '"]').style.display = v === "No campaign" ? "" : "none";
      }
      if (k.indexOf("kshare_") === 0) {
        var shop2 = k.slice(7);
        $("#kTueForm").querySelector('[data-ksharewrap="' + shop2 + '"]').style.display = v === "Mismatch" ? "" : "none";
      }
    });
    $("#kTueForm").addEventListener("input", function (e) {
      var shop = e.target.getAttribute("data-kthis") || e.target.getAttribute("data-klast");
      if (shop) kSalesRefresh(shop);
    });
    $("#kTabPayroll").addEventListener("click", function () { kSetMode("payroll"); });
    $("#kTabTue").addEventListener("click", function () { kSetMode("tuesday"); });
    $("#kBack").addEventListener("click", showChooser);
    $("#kSubmit").addEventListener("click", kSubmitForm);
  }

  function kCollect() {
    var d = { checkType: kMode };
    if (kMode === "payroll") {
      var r = $("#kPayrollForm");
      d.payroll = segValue(r, "k_payroll"); d.notes = $("#kPayNotes").value.trim();
      d.resolved = segValue(r, "k_resolved"); d.attaf = segValue(r, "k_attaf"); d.attafWhy = $("#kAttafWhy").value.trim();
      return d;
    }
    var t = $("#kTueForm");
    d.hires = segValue(t, "k_hires"); d.hiresNotes = $("#kHiresNotes").value.trim();
    d.reviews = segValue(t, "k_reviews"); d.forNicole = $("#kForNicole").value.trim();
    d.sales = {};
    AREA_SHOPS.forEach(function (shop) {
      d.sales[shop] = {
        thisWeek: t.querySelector('[data-kthis="' + shop + '"]').value,
        lastWeek: t.querySelector('[data-klast="' + shop + '"]').value,
        campaign: segValue(t, "kcamp_" + shop), chat: segValue(t, "kchat_" + shop)
      };
    });
    var wk = kWeekOfMonth();
    if (wk === 1) {
      d.card = {};
      AREA_SHOPS.forEach(function (shop) {
        d.card[shop] = { share: segValue(t, "kshare_" + shop), notes: t.querySelector('[data-kshare-notes="' + shop + '"]').value.trim() };
      });
      d.paperwork = segValue(t, "k_paperwork");
    } else if (wk === 2) {
      d.inventory = segValue(t, "k_inventory");
      d.lowItems = ($("#kLowItems") || { value: "" }).value.trim();
    } else if (wk === 3) {
      d.order = segValue(t, "k_order"); d.orderNotes = ($("#kOrderNotes") || { value: "" }).value.trim();
    } else if (wk === 4) {
      d.delivery = segValue(t, "k_delivery"); d.deliveryNotes = ($("#kDeliveryNotes") || { value: "" }).value.trim();
      d.perfReport = segValue(t, "k_perf");
    }
    return d;
  }

  function kValidate(d) {
    var p = [];
    var money = function (v) { return parseFloat(String(v).replace(/[^0-9.\-]/g, "")); };
    if (d.checkType === "payroll") {
      if (!d.payroll) p.push("Pick an answer for the payroll review.");
      if (d.payroll === "Discrepancies found") {
        if (!d.notes) p.push("Describe the discrepancies you found.");
        if (!d.resolved) p.push("Say whether the discrepancies are resolved.");
      }
      if (!d.attaf) p.push("Pick an answer for the Bank & Checks file to Attaf.");
      if (d.attaf === "Not yet" && !d.attafWhy) p.push("Say why the file wasn't sent to Attaf yet.");
      return p;
    }
    if (!d.hires) p.push("Pick an answer for new hires in the Bank & Checks file.");
    if (d.hires === "Missing - told Dario" && !d.hiresNotes) p.push("Say who or what is missing.");
    if (!d.reviews) p.push("Pick an answer for Google reviews.");
    AREA_SHOPS.forEach(function (shop) {
      var sd = d.sales[shop];
      var t = money(sd.thisWeek), l = money(sd.lastWeek);
      if (isNaN(t)) p.push(shop + ": enter this week's sales.");
      if (!(l > 0)) p.push(shop + ": enter last week's sales.");
      if (l > 0 && !isNaN(t) && t < l) {
        if (!sd.campaign) p.push(shop + " is down — say whether an Engage campaign was sent.");
        if (sd.campaign === "No campaign" && !sd.chat) p.push(shop + ": post it in the managers chat and pick an answer.");
      }
    });
    var wk = kWeekOfMonth();
    if (wk === 1) {
      AREA_SHOPS.forEach(function (shop) {
        var cd = d.card[shop];
        if (!cd.share) p.push(shop + ": say whether its Chase card share matches.");
        if (cd.share === "Mismatch" && !cd.notes) p.push(shop + ": describe the mismatch.");
      });
      if (!d.paperwork) p.push("Pick an answer for employee paperwork.");
    } else if (wk === 2) {
      if (!d.inventory) p.push("Pick an answer for the inventory count.");
      if (d.inventory === "Done" && !d.lowItems) p.push("List what's running low (or write \u201cnothing low\u201d).");
    } else if (wk === 3) {
      if (!d.order) p.push("Pick an answer for placing the order.");
      if (d.order === "Not yet" && !d.orderNotes) p.push("Say why the order wasn't placed yet.");
    } else if (wk === 4) {
      if (!d.delivery) p.push("Pick an answer for the order delivery.");
      if (d.delivery === "Missing items" && !d.deliveryNotes) p.push("Say what's missing from the delivery.");
      if (!d.perfReport) p.push("Pick an answer for the monthly performance report.");
    }
    return p;
  }

  function kSubmitForm() {
    var btn = $("#kSubmit"), ok = $("#kSuccess");
    $("#kError").style.display = "none"; ok.style.display = "none";
    if (!kMode) { kFail("Pick which check-in you're doing first."); return; }
    var d = kCollect();
    var problems = kValidate(d);
    if (problems.length) { kFail(problems.join(" ")); return; }
    d.action = "krystalcheck"; d.token = session && session.token; d.submissionId = uuid();
    btn.disabled = true; btn.textContent = "Submitting…";
    fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(d) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        btn.disabled = false; btn.textContent = "Submit Check-in";
        if (res && res.status === "success") {
          ok.innerHTML = "✅ <strong>Check-in submitted!</strong> Nicole has been emailed.<br>Reference: " + escapeHtml(res.ref || "");
          ok.style.display = ""; ok.scrollIntoView({ behavior: "smooth", block: "center" });
        } else if (res && /access code|session has expired/i.test(res.message || "")) {
          clearSession(); session = null; $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none"; showGate();
        } else {
          kFail((res && res.message) || "The server could not save the check-in. Please try again.");
        }
      })
      .catch(function () { btn.disabled = false; btn.textContent = "Submit Check-in"; kFail("Couldn't reach the server. Check your connection and try again."); });
  }

  // =========================================================================
  // LOCATION CHECK-IN — inventory + physical shop work, per location.
  // Generalized from the old Juan/Edgewater-only flow. Dead simple: 2 short
  // steps, big buttons, minimal typing. The location comes from the chooser
  // button tapped and is shown prominently; it is NOT editable in this flow.
  // Submits with action "locationcheck" through the same endpoint/auth/upload
  // plumbing.
  // =========================================================================
  var LOC_SUPPLIES = [
    "Black Towels", "White Towels", "Barbicide", "Towel Oil", "Black Mask", "Wax", "Wax Sticks", "Shaving Cream",
    "Dish Soap", "Paper Towels", "Mouth Wash", "Sponges", "Vinegar", "Purified Water", "Windex",
    "All Purpose Cleaner", "Garbage Bag (Black)", "Garbage Bag (White)", "Incense", "Handsoap",
    "Floor Cleaner", "Detergent", "Toilet Paper",
    "Coffee Cups", "Sugar", "Straws", "Cocktail Napkins", "Coffee", "Plastic Cups", "Candy",
    "Coca-Cola", "Coca Zero", "Sprite", "Ginger", "Sparkling Water"
  ];
  var LOC_CHECKS = [
    { key: "stations", label: "Stations" },
    { key: "steamer", label: "Steamer" },
    { key: "lather", label: "Lather machine" },
    { key: "deepclean", label: "Deep clean" },
    { key: "condition", label: "General shop condition" },
    { key: "maintenance", label: "Maintenance / equipment issues" }
  ];
  // Tuesday Deep Clean (Nicole, Dec 1, 2026) — its own section in the shop
  // check, done with the steamer every Tuesday. Edgewater + Pinecrest only.
  var LOC_DEEP_CLEAN = [
    { key: "dc_shampoo", label: "Shampoo bowls — deep clean (steamer)" },
    { key: "dc_stand", label: "Product stand — deep clean (steamer)" }
  ];
  function locDeepCleanApplies() {
    return locLocation === "Miami / Edgewater" || locLocation === "Pinecrest";
  }
  var locMode = "";
  var locLocation = "";
  var locShopOnly = false;

  function locPickMode(shopOnly) {
    locShopOnly = shopOnly;
    $("#locModeFull").classList.toggle("on", !shopOnly);
    $("#locModeShop").classList.toggle("on", shopOnly);
    $("#locModeNote").style.display = shopOnly ? "" : "none";
    $("#locTabs").style.display = shopOnly ? "none" : "";
    // Shop-check-only goes straight to the shop step; full check-in starts at inventory.
    locSetMode(shopOnly ? "shop" : "inv");
  }

  function showLoc(location) {
    chromeBar(false);
    locLocation = location;
    $("#chooserCard").style.display = "none";
    form.style.display = "none";
    $("#officeCard").style.display = "none";
    $("#areaCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none";
    // Location is prominent and not editable — it comes from the button tapped.
    $("#locTitle").textContent = "\uD83D\uDCE6 " + location + " Check-in";
    $("#locBrand").textContent = location;
    $("#locHint").textContent = "Quick in-shop check for " + location + ". Two short steps \u2014 big buttons, no essays.";
    $("#locCard").style.display = "";
    initLoc();
    // Tuesday Deep Clean section shows for Edgewater + Pinecrest only.
    var dcGroup = $("#locDeepCleanGroup");
    if (dcGroup) dcGroup.style.display = locDeepCleanApplies() ? "" : "none";
    // Default to full check-in; manager can switch to shop-check-only (inventory is monthly).
    locPickMode(false);
    fillLocMyTasks(location);
  }

  // Dec 12, 2026 (Nicole): the weekly check-in opens with the signed-in
  // person's OWN duties + assigned tasks for the current week, pulled from
  // the same Team Tasks data — nobody sees anyone else's responsibilities.
  // Shows only when the signed-in person owns this check-in (Dario →
  // Pinecrest, Juan → Edgewater); hidden for Nicole covering a check-in.
  function fillLocMyTasks(location) {
    var box = $("#locMyTasks");
    if (!box) return;
    var role = ttMyRole();
    var mine = (role === "dario" && location === "Pinecrest") ? "dario"
             : (role === "juan" && location === "Miami / Edgewater") ? "juan" : null;
    if (!mine) { box.style.display = "none"; box.innerHTML = ""; return; }
    var tab = ttCurrentTab();
    var duties = mine === "dario" ? TT_DUTIES_DARIO : TT_DUTIES_JUAN;
    var rows = ttDutyRows(mine, duties, tab, true) + ttAssignedRows(mine, tab);
    if (!rows) { box.style.display = "none"; box.innerHTML = ""; return; }
    box.innerHTML = '<div class="group"><h3>📋 Your tasks this week — Week ' + tab + "</h3>" + rows + "</div>";
    box.style.display = "";
    $$("[data-ttcheck]", box).forEach(function (cb) {
      cb.addEventListener("change", function () {
        var p = cb.getAttribute("data-ttperson"), wk = cb.getAttribute("data-ttweekkey"), k = cb.getAttribute("data-ttcheck");
        if (k.indexOf("task:") === 0) {
          ttLocal.taskDone[k.slice(5)] = cb.checked; ttSaveLocal();
          ttPost({ action: "taskcheck", type: "taskcheck", check: { person: p, weekKey: wk, itemKey: k, done: cb.checked } });
        } else {
          ttSetCheck(p, wk, k, cb.checked);
        }
        fillLocMyTasks(location);
      });
    });
  }

  function locFail(msg) {
    var e = $("#locError");
    e.textContent = msg; e.style.display = "block";
    e.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function locInvRow(name) {
    return '<div class="row-item loc-inv-row">' +
      '<button type="button" class="row-remove" data-lrm aria-label="Remove item">\u00d7</button>' +
      '<div class="row-grid">' +
      '<div><span class="mini-label">Product</span><input type="text" data-lname value="' + escapeHtml(name || "") + '" placeholder="Product name"></div>' +
      '<div class="two-col">' +
      '<div><span class="mini-label">On hand</span><input type="number" inputmode="numeric" min="0" data-lqty placeholder="0"></div>' +
      '<div><span class="mini-label">To order</span><input type="number" inputmode="numeric" min="0" data-lorder placeholder="0"></div>' +
      "</div></div></div>";
  }

  function locCheckItemHtml(c) {
    return '<div style="border-top:1px solid var(--line);padding-top:12px;margin-top:12px">' +
      "<b>" + escapeHtml(c.label) + "</b>" +
      segHtml("lchk_" + c.key, [["Pass", "ok"], ["Issue", "no"]]) +
      '<div class="uploader" data-upload="loc_' + c.key + '" style="margin-top:10px">' +
      '<label class="upload-btn"><input type="file" class="upload-input" accept="image/*,application/pdf" multiple>\ud83d\udcf7 Add photo</label>' +
      '<div class="thumbs"></div></div>' +
      '<div class="field" data-lnoteswrap="' + c.key + '" style="display:none;margin-top:10px"><label>What\u2019s wrong? *</label>' +
      '<textarea data-lnotes="' + c.key + '" placeholder="Quick note"></textarea></div></div>';
  }

  function buildLocForms() {
    var inv = '<div class="group"><h3>What\u2019s on the shelf?</h3>' +
      '<p class="group-note">Enter how many you have on hand (leave blank if you have none), and how many to order.</p>' +
      '<div class="rows" id="locInvRows">';
    LOC_SUPPLIES.forEach(function (s) { inv += locInvRow(s); });
    inv += '</div><button type="button" class="add-btn" id="locAddRow">\uff0b Add item</button></div>';
    $("#locInvForm").innerHTML = inv;

    var shop = '<div class="group"><h3>Walk the shop</h3>' +
      '<p class="group-note">Tap <b>Pass</b> or <b>Issue</b> for each. Add a photo and a quick note for anything wrong.</p>';
    LOC_CHECKS.forEach(function (c) { shop += locCheckItemHtml(c); });
    shop += "</div>";
    // Tuesday Deep Clean — its own section (Nicole, Dec 1, 2026). Built once;
    // shown only for Edgewater + Pinecrest (toggled in showLoc).
    shop += '<div class="group" id="locDeepCleanGroup" style="margin-top:18px"><h3>Tuesday Deep Clean</h3>' +
      '<p class="group-note">Every Tuesday, with the steamer. Tap <b>Pass</b> or <b>Issue</b> for each.</p>';
    LOC_DEEP_CLEAN.forEach(function (c) { shop += locCheckItemHtml(c); });
    shop += "</div>";
    // Manager Notes (optional) — folded in from the old 8-step report.
    // Attendance, incidents, team meeting notes, barber feedback.
    shop += '<div class="group" style="margin-top:18px"><h3>Manager Notes <span style="font-weight:400;font-size:12.5px;color:var(--muted)">(optional)</span></h3>' +
      '<p class="group-note">Anything Nicole should know — attendance, incidents, team notes, barber feedback.</p>' +
      '<div class="field"><label>Attendance</label><textarea data-mnotes="attendance" placeholder="Late arrivals, absences, call-outs…"></textarea></div>' +
      '<div class="field"><label>Incidents</label><textarea data-mnotes="incidents" placeholder="Customer or staff incidents…"></textarea></div>' +
      '<div class="field"><label>Team meeting notes</label><textarea data-mnotes="meeting" placeholder="What was discussed…"></textarea></div>' +
      '<div class="field"><label>Barber feedback</label><textarea data-mnotes="barbers" placeholder="Ratings, shout-outs, concerns…"></textarea></div>' +
      "</div>";
    $("#locShopForm").innerHTML = shop;
  }

  function locSetMode(mode) {
    locMode = mode;
    $("#locTabInv").classList.toggle("on", mode === "inv");
    $("#locTabShop").classList.toggle("on", mode === "shop");
    $("#locInvForm").style.display = mode === "inv" ? "" : "none";
    $("#locShopForm").style.display = mode === "shop" ? "" : "none";
    $("#locSubmit").style.display = mode ? "" : "none";
    $("#locError").style.display = "none";
  }

  function locCollect() {
    var d = { mode: locMode, inventory: [], checks: [] };
    $$("#locInvRows .loc-inv-row").forEach(function (r) {
      var oRaw = r.querySelector("[data-lorder]").value.trim();
      var oNum = oRaw === "" ? 0 : parseFloat(oRaw);
      d.inventory.push({
        name: r.querySelector("[data-lname]").value.trim(),
        qty: r.querySelector("[data-lqty]").value.trim(),
        order: oRaw,
        // "Low" now means a positive order quantity (replaces the old checkbox).
        low: oRaw !== "" && !isNaN(oNum) && oNum > 0
      });
    });
    var shop = $("#locShopForm");
    LOC_CHECKS.forEach(function (c) {
      var notesEl = shop.querySelector('[data-lnotes="' + c.key + '"]');
      d.checks.push({
        key: c.key, label: c.label,
        status: segValue(shop, "lchk_" + c.key),
        notes: notesEl ? notesEl.value.trim() : ""
      });
    });
    // Tuesday Deep Clean — collected only where the section applies.
    d.deepClean = [];
    if (locDeepCleanApplies()) {
      LOC_DEEP_CLEAN.forEach(function (c) {
        var notesEl = shop.querySelector('[data-lnotes="' + c.key + '"]');
        d.deepClean.push({
          key: c.key, label: c.label,
          status: segValue(shop, "lchk_" + c.key),
          notes: notesEl ? notesEl.value.trim() : ""
        });
      });
    }
    // Manager notes (optional) — folded in from the old 8-step report.
    d.managerNotes = {};
    ["attendance", "incidents", "meeting", "barbers"].forEach(function (k) {
      var el = shop.querySelector('[data-mnotes="' + k + '"]');
      d.managerNotes[k] = el ? el.value.trim() : "";
    });
    return d;
  }

  function locValidate(d) {
    var p = [];
    // Shop-check-only mode skips inventory entirely (inventory is once a month).
    if (!locShopOnly) {
      if (!d.inventory.length) p.push("Add at least one inventory item.");
      d.inventory.forEach(function (r, i) {
        if (!r.name) p.push("Inventory row " + (i + 1) + ": enter the product name.");
        // Blank On hand counts as 0 (out of stock) — it must not block the submit (Nicole, Nov 24, 2026).
        if (r.qty !== "" && (isNaN(parseFloat(r.qty)) || parseFloat(r.qty) < 0)) p.push((r.name || "Row " + (i + 1)) + ": \u201cOn hand\u201d must be 0 or more.");
        if (r.order !== "" && (isNaN(parseFloat(r.order)) || parseFloat(r.order) < 0)) p.push((r.name || "Row " + (i + 1)) + ": \u201cTo order\u201d must be 0 or more (leave blank if nothing to order).");
      });
    }
    d.checks.forEach(function (c) {
      if (!c.status) p.push(c.label + ": tap Pass or Issue.");
      else if (c.status === "Issue" && !c.notes) p.push(c.label + ": add a quick note about the issue.");
    });
    (d.deepClean || []).forEach(function (c) {
      if (!c.status) p.push(c.label + ": tap Pass or Issue.");
      else if (c.status === "Issue" && !c.notes) p.push(c.label + ": add a quick note about the issue.");
    });
    return p;
  }

  function locClearBuckets() {
    Object.keys(uploads).forEach(function (b) { if (b.indexOf("loc_") === 0) delete uploads[b]; });
  }

  function locSubmitForm() {
    var btn = $("#locSubmit"), ok = $("#locSuccess");
    $("#locError").style.display = "none"; ok.style.display = "none";
    if (!locMode) { locFail("Pick step 1 or 2 first."); return; }
    var d = locCollect();
    var problems = locValidate(d);
    if (problems.length) { locFail(problems.join(" ")); return; }
    var locUploads = {};
    Object.keys(uploads).forEach(function (b) {
      if (b.indexOf("loc_") === 0 && (uploads[b] || []).length) locUploads[b] = uploads[b];
    });
    // Shop-check-only: send a clearly-labeled placeholder row so the backend
    // (which requires at least one inventory row) accepts it. Inventory is monthly.
    var invPayload = locShopOnly
      ? [{ name: "Shop check only — no inventory counted (monthly)", qty: 0, low: false, order: 0 }]
      : d.inventory.map(function (r) {
          var o = parseFloat(r.order);
          return { name: r.name, qty: r.qty === "" ? "0" : r.qty, low: !!r.low, order: (isNaN(o) || o < 0) ? 0 : o };
        });
    var payload = {
      action: "locationcheck",
      token: session.token,
      submissionId: uuid(),
      location: locLocation,
      inventory: invPayload,
      // Deep-clean results ride along in checks (labeled) so they appear in
      // the emailed check-in, and separately as deepClean.
      checks: d.checks.concat((d.deepClean || []).map(function (c) {
        return { key: c.key, label: "Tuesday Deep Clean — " + c.label, status: c.status, notes: c.notes };
      })),
      deepClean: d.deepClean || [],
      uploads: locUploads,
      shopCheckOnly: locShopOnly,
      managerNotes: d.managerNotes
    };
    btn.disabled = true; btn.textContent = "Submitting\u2026";
    fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        btn.disabled = false; btn.textContent = "Submit Check";
        if (res && res.status === "success") {
          locClearBuckets();
          ok.innerHTML = "\u2705 <strong>Check submitted!</strong> Nicole has been emailed.<br>Reference: " + escapeHtml(res.ref || "");
          ok.style.display = ""; ok.scrollIntoView({ behavior: "smooth", block: "center" });
        } else if (res && /access code|session has expired/i.test(res.message || "")) {
          clearSession(); session = null; $("#locCard").style.display = "none"; showGate();
        } else {
          locFail((res && res.message) || "The server could not save the check. Please try again.");
        }
      })
      .catch(function () { btn.disabled = false; btn.textContent = "Submit Check"; locFail("Couldn't reach the server. Check your connection and try again."); });
  }

  function initLoc() {
    if (initLoc.__init) return;
    initLoc.__init = true;
    buildLocForms();
    $$(".uploader", $("#locShopForm")).forEach(initUploader);
    $("#locCard").addEventListener("click", function (e) {
      var rm = e.target.closest("[data-lrm]");
      if (rm) { var row = rm.closest(".loc-inv-row"); if (row) row.remove(); return; }
      var lab = e.target.closest(".seg label");
      if (!lab) return;
      var seg = lab.parentElement;
      seg.dataset.val = lab.dataset.val;
      Array.prototype.slice.call(seg.children).forEach(function (l) { l.classList.remove("sel-ok", "sel-no", "sel-na"); });
      lab.classList.add("sel-" + lab.dataset.tone);
      var k = seg.dataset.seg, v = seg.dataset.val;
      if (k.indexOf("lchk_") === 0) {
        var key = k.slice(5);
        var wrap = $("#locShopForm").querySelector('[data-lnoteswrap="' + key + '"]');
        if (wrap) wrap.style.display = v === "Issue" ? "" : "none";
      }
    });
    $("#locAddRow").addEventListener("click", function () {
      var host = $("#locInvRows");
      host.insertAdjacentHTML("beforeend", locInvRow(""));
      var rows = host.querySelectorAll(".loc-inv-row");
      var last = rows[rows.length - 1];
      last.scrollIntoView({ behavior: "smooth", block: "center" });
      var inp = last.querySelector("[data-lname]"); if (inp) inp.focus();
    });
    $("#locTabInv").addEventListener("click", function () { locSetMode("inv"); });
    $("#locTabShop").addEventListener("click", function () { locSetMode("shop"); });
    $("#locModeFull").addEventListener("click", function () { locPickMode(false); });
    $("#locModeShop").addEventListener("click", function () { locPickMode(true); });
    $("#locBack").addEventListener("click", showChooser);
    $("#locSubmit").addEventListener("click", locSubmitForm);
  }

  // ADMIN DASHBOARD (Nicole) — read-only: what's done, what's missing
  // =========================================================================
  function showDash() {
    chromeBar(false);
    $("#chooserCard").style.display = "none";
    form.style.display = "none";
    $("#officeCard").style.display = "none";
    $("#areaCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none";
    $("#locCard").style.display = "none";
    $("#dashCard").style.display = "";
    if (!showDash.__init) {
      showDash.__init = true;
      $("#dashBack").addEventListener("click", showChooser);
      $("#dashRefresh").addEventListener("click", loadDash);
    }
    loadDash();
    loadTeamUsers();
    loadLearnBox();
  }

  function dashRow(okFlag, label, detail, ref) {
    return '<div style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;border-bottom:1px solid var(--line)">' +
      '<span>' + (okFlag ? "✅" : "❌") + '</span><div style="flex:1"><b>' + label + "</b>" +
      (detail ? '<div style="color:var(--muted);font-size:12.5px">' + detail + "</div>" : "") + "</div>" +
      (ref ? '<button type="button" class="dview" data-ref="' + escapeHtml(ref) + '" style="background:none;border:1px solid var(--mustard);color:var(--mustard);border-radius:8px;padding:5px 11px;font-weight:700;cursor:pointer;white-space:nowrap;font-size:12.5px">View</button>' : "") +
      "</div>";
  }

  // Opens one report and shows every answer inside it.
  function dashDetail(ref) {
    var body = $("#dashBody");
    body.innerHTML = '<p style="color:var(--muted);text-align:center">Opening ' + escapeHtml(ref) + "…</p>";
    fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "reportDetail", ref: ref, token: session && session.token, submissionId: uuid() }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res || res.status !== "success" || !res.detail) {
          window.alert((res && res.message) || "Could not open that report.");
          loadDash(); return;
        }
        var d = res.detail, h = "";
        h += '<button type="button" id="dashDetailBack" style="background:none;border:none;color:var(--mustard);font-weight:700;cursor:pointer;padding:0 0 10px;font-size:14px">← Back to dashboard</button>';
        h += '<div class="group"><h3>' + escapeHtml(d.title) + "</h3>";
        h += '<p style="color:var(--muted);font-size:13px;margin:4px 0 2px">' + escapeHtml(d.ref) + " · submitted by " + escapeHtml(d.by) + (d.at ? " · " + escapeHtml(d.at) : "") + "</p>";
        var good = /APPROVED|COMPLETED|FILED|Submitted/i.test(d.status || "");
        h += '<p style="font-weight:700;font-size:13px;margin:2px 0;color:' + (good ? "var(--ok)" : "var(--no)") + '">' + escapeHtml(d.status || "") + "</p>";
        if (d.summary) h += '<p style="font-size:13.5px;margin:4px 0 0">' + escapeHtml(d.summary) + "</p>";
        h += "</div>";
        h += '<div class="group"><h3>📝 Everything in this report</h3>';
        if (!d.rows || !d.rows.length) h += '<p class="hint">No saved answers found for this one.</p>';
        (d.rows || []).forEach(function (row) {
          var pad = Math.min(row.sub || 0, 3) * 14;
          if (row.head) {
            h += '<div style="padding:9px 0 3px ' + pad + 'px;font-weight:800;color:var(--mustard);font-size:12.5px;text-transform:uppercase;letter-spacing:.4px">' + escapeHtml(row.label) + "</div>";
          } else {
            h += '<div style="display:flex;gap:10px;justify-content:space-between;padding:5px 0 5px ' + pad + 'px;border-bottom:1px solid var(--line);font-size:13.5px">' +
              '<span style="color:var(--muted)">' + escapeHtml(row.label) + "</span>" +
              '<span style="text-align:right;max-width:62%;word-break:break-word"><b>' + escapeHtml(row.value) + "</b></span></div>";
          }
        });
        h += "</div>";
        body.innerHTML = h;
        $("#dashDetailBack").addEventListener("click", loadDash);
        body.scrollIntoView({ behavior: "smooth", block: "start" });
      })
      .catch(function () { window.alert("Couldn't reach the server. Try again."); loadDash(); });
  }

  function dashCleanup() {
    if (!window.confirm("Delete ALL reports from before this week that were never approved?\n\nApproved reports are kept. This cannot be undone.")) return;
    var body = $("#dashBody");
    fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "cleanupOld", token: session && session.token, submissionId: uuid() }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res && res.status === "success") {
          window.alert(res.deleted ? "Deleted " + res.deleted + " old unapproved report(s)." : "Nothing to delete \u2014 no old unapproved reports.");
          loadDash();
        } else {
          window.alert((res && res.message) || "Could not delete. Try again.");
        }
      })
      .catch(function () { window.alert("Couldn't reach the server. Try again."); });
  }

  function loadDash() {
    var body = $("#dashBody");
    body.innerHTML = '<p style="color:var(--muted);text-align:center">Loading…</p>';
    fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "dashboard", token: session && session.token, submissionId: uuid() }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res || res.status !== "success") {
          if (res && /access code|session has expired/i.test(res.message || "")) { clearSession(); session = null; showGate(); return; }
          body.innerHTML = '<p style="color:var(--warn)">' + escapeHtml((res && res.message) || "Couldn't load.") + "</p>"; return;
        }
        var d = res.dashboard, h = "";
        h += '<div class="group"><h3>📋 Manager reports — last week</h3>';
        AREA_SHOPS.forEach(function (shop) {
          var r = d.reports.lastWeek[shop];
          h += dashRow(!!r, shop, r ? escapeHtml(r.ref) + " · " + escapeHtml(r.status) : "No report for last week yet — chase it", r ? r.ref : null);
        });
        h += "</div>";
        h += '<div class="group"><h3>⏳ Waiting on your approval (' + d.reports.pending.length + ")</h3>";
        if (!d.reports.pending.length) h += '<p class="hint">Nothing pending. 🎉</p>';
        d.reports.pending.forEach(function (p) {
          h += dashRow(false, escapeHtml(p.ref), escapeHtml(p.manager + " · " + p.location + " · " + p.week) + " — approve from its email, or the sheet menu", p.ref);
        });
        h += '<button type="button" id="dashCleanup" style="width:100%;margin-top:8px;background:none;border:1.5px dashed var(--no);color:var(--no);border-radius:10px;padding:11px;font-weight:700;cursor:pointer">🗑 Delete old unapproved reports</button>';
        h += "</div>";
        h += '<div class="group"><h3>🧭 Dario this week</h3>' +
          dashRow(!!d.dario.tuesday, "Tuesday Check", d.dario.tuesday ? escapeHtml(d.dario.tuesday.summary) : "Not submitted yet", d.dario.tuesday ? d.dario.tuesday.ref : null) +
          dashRow(!!d.dario.friday, "Friday Sales Check", d.dario.friday ? escapeHtml(d.dario.friday.summary) : "Not submitted yet", d.dario.friday ? d.dario.friday.ref : null) + "</div>";
        h += '<div class="group"><h3>🗓️ Krystal this week</h3>' +
          dashRow(!!d.krystal.payroll, "Payroll (Sun–Mon)", d.krystal.payroll ? escapeHtml(d.krystal.payroll.summary) : "Not submitted yet", d.krystal.payroll ? d.krystal.payroll.ref : null) +
          dashRow(!!d.krystal.tuesday, "Tuesday check-in (sales + week " + d.weekOfMonth + " duties)", d.krystal.tuesday ? escapeHtml(d.krystal.tuesday.summary) : "Not submitted yet", d.krystal.tuesday ? d.krystal.tuesday.ref : null) +
          "</div>";
        h += '<div class="group"><h3>🗂️ Office documents this week (' + d.office.length + ")</h3>";
        if (!d.office.length) h += '<p class="hint">None filed yet this week.</p>';
        d.office.forEach(function (o) {
          h += dashRow(true, escapeHtml(o.type + (o.location && o.location !== "ALL" ? " · " + o.location : "")), escapeHtml(o.period + " · by " + o.by), o.ref || null);
        });
        h += "</div>";
        body.innerHTML = h;
        var cbtn = $("#dashCleanup");
        if (cbtn) cbtn.addEventListener("click", dashCleanup);
        Array.prototype.forEach.call(body.querySelectorAll(".dview"), function (b) {
          b.addEventListener("click", function () { dashDetail(b.getAttribute("data-ref")); });
        });
      })
      .catch(function () { body.innerHTML = '<p style="color:var(--warn)">Couldn\u2019t reach the server. Tap Refresh to retry.</p>'; });
  }

  function showOffice() {
    $("#chooserCard").style.display = "none";
    form.style.display = "none";
    $("#areaCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#teamCard").style.display = "none";
    $("#locCard").style.display = "none";
    $("#officeCard").style.display = "";
    initOffice();
  }

  function odToggle() {
    var t = $("#odType").value;
    $("#odLocWrap").style.display = (t === "commission" || t === "hostess") ? "" : "none";
    $("#odWeekWrap").style.display = (t === "commission" || t === "hostess" || t === "bank") ? "" : "none";
    $("#odMonthWrap").style.display = (t === "expense") ? "" : "none";
  }

  function odRenderFiles() {
    var list = $("#odFileList");
    if (!odUploads.length) { list.textContent = "No files chosen yet."; return; }
    list.innerHTML = "";
    odUploads.forEach(function (f, idx) {
      var row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:8px;padding:4px 0";
      var span = document.createElement("span");
      span.textContent = "📄 " + f.name;
      var x = document.createElement("button");
      x.type = "button"; x.textContent = "×";
      x.style.cssText = "border:none;background:#eee;border-radius:50%;width:22px;height:22px;cursor:pointer";
      x.setAttribute("aria-label", "Remove file");
      x.onclick = function () { odUploads.splice(idx, 1); odRenderFiles(); };
      row.appendChild(span); row.appendChild(x); list.appendChild(row);
    });
  }

  function odFail(msg) {
    var err = $("#odError");
    err.textContent = msg; err.style.display = "block";
  }

  function initOffice() {
    if (initOffice.__init) return;
    initOffice.__init = true;
    odRenderFiles();
    $("#odType").addEventListener("change", odToggle);
    odToggle();
    $("#odWeekStart").addEventListener("change", function () {
      var v = this.value;
      if (v && !$("#odWeekEnd").value) {
        var d = new Date(v + "T12:00:00");
        d.setDate(d.getDate() + 6);
        $("#odWeekEnd").value = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
      }
    });
    $("#odFiles").addEventListener("change", function () {
      var files = Array.prototype.slice.call(this.files || []); this.value = "";
      $("#odError").style.display = "none";
      files.forEach(function (file) {
        var ext = (String(file.name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || "";
        if (OFFICE_ACCEPTED_EXT.indexOf(ext) === -1) { odFail("“" + file.name + "” isn't an accepted type (PDF, JPG, PNG, HEIC, Excel, CSV)."); return; }
        if (file.size > MAX_FILE_MB * 1024 * 1024) { odFail("“" + file.name + "” is larger than " + MAX_FILE_MB + " MB."); return; }
        compressImage(file).then(function (obj) {
          if (!obj) { odFail("Couldn't read “" + file.name + "”."); return; }
          odUploads.push(obj); odRenderFiles();
        });
      });
    });
    $("#odBack").addEventListener("click", showChooser);
    $("#odSubmit").addEventListener("click", odSubmit);
  }

  function odSubmit() {
    var err = $("#odError"), ok = $("#odSuccess"), btn = $("#odSubmit");
    err.style.display = "none"; ok.style.display = "none";
    var t = $("#odType").value;
    if (!t) { odFail("Please choose a document type."); return; }
    var needsLoc = (t === "commission" || t === "hostess");
    var location = $("#odLocation").value;
    if (needsLoc && !location) { odFail("Please choose a location."); return; }
    var weekStart = $("#odWeekStart").value, weekEnd = $("#odWeekEnd").value, month = $("#odMonth").value;
    if (t !== "expense" && (!weekStart || !weekEnd)) { odFail("Please pick the week start and end dates."); return; }
    if (t === "expense" && !month) { odFail("Please pick the month."); return; }
    if (!odUploads.length) { odFail("Please attach at least one file."); return; }

    btn.disabled = true; btn.textContent = "Filing…";
    var payload = {
      action: "officedoc",
      token: session && session.token,
      submissionId: uuid(),
      docType: t,
      location: needsLoc ? location : "",
      weekStart: weekStart, weekEnd: weekEnd, month: month,
      uploads: { office: odUploads }
    };
    fetch(ENDPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        btn.disabled = false; btn.textContent = "Submit & File";
        if (d && d.status === "success") {
          odUploads = []; odRenderFiles();
          ok.innerHTML = "✅ <strong>Filed!</strong> Saved to <strong>" + escapeHtml(d.filedTo || "Drive") + "</strong>.<br>Reference: " + escapeHtml(d.ref || "");
          ok.style.display = "";
        } else if (d && /access code|session has expired/i.test(d.message || "")) {
          clearSession(); session = null;
          $("#officeCard").style.display = "none";
          showGate();
        } else {
          odFail((d && d.message) || "The server could not file the document. Please try again.");
        }
      })
      .catch(function () {
        btn.disabled = false; btn.textContent = "Submit & File";
        odFail("Couldn't reach the server. Check your connection and try again.");
      });
  }

  function startForm() {
    chromeBar(true);
    buildWeeklyTasks();
    buildRatingScales();
    buildChecklist("productOrder", "productOrder");
    buildChecklist("supplyOrder", "supplyOrder");
    buildChips();
    setupConditionals();
    tryLogo();

    var today = new Date();
    form.elements.completedDate.value = today.getFullYear() + "-" + String(today.getMonth() + 1).padStart(2, "0") + "-" + String(today.getDate()).padStart(2, "0");

    var draft = loadDraft();
    var hasDraft = draft && (Object.keys(draft.fields || {}).length || (draft.rows && ROW_TYPES.some(function (k) { return (draft.rows[k] || []).length; })));
    if (hasDraft) {
      restoreDraft(draft);
      $("#restoreBanner").classList.add("show");
    } else {
      for (var i = 0; i < 3; i++) addRow("mkt");
      for (var j = 0; j < 2; j++) addRow("host");
      addRow("expense"); addRow("rating");
    }

    // uploaders + paint states after restore
    $$("[data-upload]").forEach(initUploader);
    $$(".status-opts").forEach(function (g) { paintStatus(g); toggleExplain(g.dataset.status); });
    $$("[data-rate]").forEach(paintRate);
    $$("[data-yesno]").forEach(function (yn) { paintYesNo(yn.dataset.yesno); });
    form.elements.storeLocation.dispatchEvent(new Event("change"));
    if (form.elements.weekOfMonth.value) form.elements.weekOfMonth.dispatchEvent(new Event("change"));
    $("#noMarketing").dispatchEvent(new Event("change"));

    applyIdentity();
    attachCurrency(document);
    updateTotals();

    // global listeners
    form.addEventListener("input", function (e) {
      dirty = true; scheduleSave(); attachCurrency(form);
      var row = e.target.closest && e.target.closest(".row-item");
      if (row && row.dataset.type) refreshRow(row, row.dataset.type);
      updateTotals();
    });
    form.addEventListener("change", function (e) {
      scheduleSave();
      var row = e.target.closest && e.target.closest(".row-item");
      if (row && row.dataset.type) refreshRow(row, row.dataset.type);
      updateTotals();
    });

    $$("[data-add]").forEach(function (btn) { btn.addEventListener("click", function () { addRow(btn.dataset.add); }); });

    document.addEventListener("click", function (e) {
      if (e.target.classList && e.target.classList.contains("row-remove")) {
        var item = e.target.closest(".row-item");
        var type = item.dataset.type;
        var hasContent = $$("[data-k]", item).some(function (i) { return String(i.value).trim() !== ""; });
        var bucket = ROW_DEFS[type].upload ? ROW_DEFS[type].upload + "_" + item.dataset.uid : null;
        var hasFiles = bucket && (uploads[bucket] || []).length;
        if ((hasContent || hasFiles) && !confirm("Remove this entry? Any information typed here will be deleted.")) return;
        if (bucket) delete uploads[bucket];
        item.remove(); renumber(type); dirty = true; scheduleSave(); updateTotals();
      }
    });

    $("#btnNext").addEventListener("click", function () { gotoStep(currentStep + 1); });
    $("#btnPrev").addEventListener("click", function () { gotoStep(currentStep - 1, true); });
    form.addEventListener("submit", function (e) { e.preventDefault(); if (!submitting) doSubmit(); });

    $("#discardDraft").addEventListener("click", function () {
      clearDraft();
      try { sessionStorage.removeItem(SUBMIT_ID_KEY); } catch (e) {}
      dirty = false; location.reload();
    });

    // warn before leaving with unsaved changes
    window.addEventListener("beforeunload", function (e) {
      if (dirty && !submitting) { e.preventDefault(); e.returnValue = ""; return ""; }
    });

    // restore step position
    currentStep = (draft && draft.step) ? Math.min(draft.step, totalSteps) : 1;
    showStep(currentStep);
  }


  // =========================================================================
  // TEAM TASKS (added Dec 1, 2026 — Nicole's approved plan)
  // -------------------------------------------------------------------------
  // Per-person pages behind the existing access-code gate. The verified
  // session (name / isAdmin) decides whose page you get: Nicole = admin
  // (sees everything), Dario, Juan, Krystal see only their own page.
  // Pages are organized in Week 1–4 tabs for the current month.
  //
  // New submissions POST to the same endpoint with new action values
  // (trainingrecap / growthplan / readingcheckin / taskassign / taskcheck)
  // and are mirrored to localStorage, so every page works — with a clear
  // saved state — even before the TeamTasks.gs handlers are pasted into
  // the Apps Script editor. Reads use action "teamtasks" and merge with
  // the local mirror (deduped by entry id).
  // =========================================================================
  var TT_BARBERS = ["Agustin Sosa", "Javier Cambero", "Lester Rivera", "Manuel Vargas", "Manny Prieto", "William Trochez", "Mike Finol", "Cristian Flores", "LaDon Quivette"];
  var TT_CATEGORIES = ["Handling a barber's error with the client", "Handling unhappy clients", "Speed & time management", "Building your book", "Raising the ticket", "Consultation & client communication", "Fade quality & consistency", "Beard & razor work", "Asking for reviews & rebooking", "Retail selling & product information", "Cleaning & sanitation", "Opening & closing readiness"];
  var TT_NUMBERS = ["Rebook rate", "Client retention", "Average ticket", "Retail sales", "Chair fill"];
  var TT_NUMBER_CATEGORY = {
    "Rebook rate": "Asking for reviews & rebooking",
    "Client retention": "Building your book",
    "Average ticket": "Raising the ticket",
    "Retail sales": "Retail selling & product information",
    "Chair fill": "Building your book"
  };
  var TT_BOOK = "The Power of Your Subconscious Mind";
  var TT_NAILED = ["Clean technique", "Good consultation", "Speed improved", "Consistency", "Client communication", "Detail & finish", "Confidence"];
  var TT_SHAKY = ["Blending", "Speed", "Consultation", "Consistency", "Detail & finish", "Confidence", "Missed steps / sanitation"];
  var TT_NEXTSTEPS = ["Teach-back next week", "More practice", "Ready for sign-off", "Repeat category"];
  var ttRecapPhoto = "";   // compressed data URL for the recap being filled in
  var TT_STORE_KEY = "barberco_teamtasks_v1";
  var TT_WEEKLY_ADMIN = [
    { key: "payroll", label: "Payroll" },
    { key: "reviews", label: "Google reviews" },
    { key: "receipts", label: "Receipt submission through Muse" },
    { key: "inventory", label: "Inventory — both locations (managers send lists → order on Instacart OR assign Krystal a pickup)" },
    { key: "review_recaps", label: "Review Dario's Saturday training recaps" },
    { key: "review_growth", label: "Review Juan's growth plans" }
  ];
  var TT_MONTHLY_ADMIN = {
    1: [{ key: "assign_tasks", label: "Assign monthly tasks to each person" }],
    2: [{ key: "inventory_count", label: "Inventory count week — managers send lists, note what's low" }],
    3: [{ key: "supply_order", label: "Shop supply order from the Week 2 count" }],
    4: [{ key: "expense_report", label: "Expense budget report (per location)" },
        { key: "pick_trainees", label: "Pick Dario's next 2 trainees" }]
  };
  // Standing duties (added Dec 1, 2026 — Nicole): checkable items on Dario's
  // and Juan's pages, shown in the Week tab where each belongs. dueOff is the
  // weekday offset from Monday (Tue=1, Wed=2, Sun=6); all due end of day.
  var TT_DUTIES_DARIO = [
    { key: "shopcheck", label: "Wednesday Pinecrest shop check", dueOff: 2, dueText: "Due Wednesday", weeks: [1, 2, 3, 4], go: "ttDutyPinecrest" },
    { key: "training", label: "Weekly training session with your 2 trainees — the recap below is the proof", dueOff: 6, dueText: "Due Sunday", weeks: [1, 2, 3, 4] },
    { key: "teachback", label: "Teach-back session — a trainee teaches the skill back (twice a month)", dueOff: 6, dueText: "Due Sunday", weeks: [2, 4] },
    { key: "inventory", label: "Monthly inventory — products + shop supplies (block 1 hour in Squire)", dueOff: 6, dueText: "Due Sunday", weeks: [2] },
    { key: "supplyorder", label: "Shop supply order from the Week 2 inventory count", dueOff: 6, dueText: "Due Sunday", weeks: [3] }
  ];
  var TT_DUTIES_JUAN = [
    { key: "tuesdaylist", label: "Tuesday Miami check-in", dueOff: 1, dueText: "Due Tuesday", weeks: [1, 2, 3, 4], go: "ttDutyEdgewater" },
    { key: "shopstandard", label: "Keep the shop to standard when no hostess is on shift — bathroom, hand-wash bowl, shampoo bowl, whatever you see", dueOff: 6, dueText: "Due Sunday", weeks: [1, 2, 3, 4] },
    { key: "growthplan", label: "Weekly Growth Plan 1-on-1s with 2–3 barbers — the form below is the proof", dueOff: 6, dueText: "Due Sunday", weeks: [1, 2, 3, 4] },
    { key: "inventory", label: "Inventory count", dueOff: 6, dueText: "Due Sunday", weeks: [2] },
    { key: "supplyorder", label: "Supply order from the Week 2 count", dueOff: 6, dueText: "Due Sunday", weeks: [3] }
  ];
  function ttDutyRows(person, duties, tab, noGo) {
    var wk = ttWeekKey(tab), h = "";
    duties.forEach(function (d) {
      if (d.weeks.indexOf(tab) < 0) return;
      var done = ttCheckDone(person, wk, "duty_" + d.key);
      var cls = ttClassify(done, tab, ttDue(tab, d.dueOff, 23, 59));
      var row = '<label class="tt-check"' + (d.go && !noGo ? ' style="flex:1;margin-bottom:0"' : "") + '><input type="checkbox" data-ttcheck="duty_' + d.key + '" data-ttperson="' + person + '" data-ttweekkey="' + wk + '"' + (done ? " checked" : "") + ">" +
        '<span class="tt-check-label">' + escapeHtml(d.label) + ttStatusTag(cls, d.dueText) + "</span></label>";
      // Duties that ARE a location check-in (Dario's shop check, Juan's
      // Tuesday check-in) get an Open button that leads straight into the
      // existing check-in form, pre-set to their location (Dec 1, 2026).
      // noGo (the check-in's own tasks panel) skips the button — the person
      // is already inside that check-in.
      if (d.go && !noGo) {
        h += '<div style="display:flex;gap:8px;align-items:stretch;margin-bottom:10px">' + row +
          '<button type="button" class="submit" id="' + d.go + '" style="width:auto;padding:0 18px;background:#2e2c28;color:var(--gold)">Open →</button></div>';
      } else {
        h += row;
      }
    });
    return h;
  }
  function ttDutyGroup(person, duties, tab) {
    var rows = ttDutyRows(person, duties, tab);
    if (!rows) return "";
    return '<div class="group"><h3>📋 Your duties — Week ' + tab + "</h3>" + rows + "</div>";
  }

  var ttView = null;        // nicole | dario | juan | krystal | barbers | none
  var ttMode = "tasks";       // menu | tasks | learn (per-person post-login menu, Dec 4, 2026)
  var ttReadOnly = false;     // viewing someone else's page: look, don't touch (Dec 8, 2026)
  var ttWeek = 1;           // selected Week 1–4 tab
  var ttFlash = "";         // one-time confirmation line shown after a save
  var ttServer = null;      // backend data (null until a successful read)
  var ttServerOk = false;
  var ttFormDirty = false;
  var ttLocal = ttLoadLocal();

  function ttLoadLocal() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(TT_STORE_KEY) || "null"); } catch (e) {}
    if (!s || typeof s !== "object") s = {};
    s.checks = s.checks || {};       // "person|weekKey|itemKey" -> {done, at}
    s.taskDone = s.taskDone || {};   // taskId -> bool
    s.recaps = s.recaps || [];
    s.growth = s.growth || [];
    s.reading = s.reading || [];
    s.tasks = s.tasks || [];
    s.videos = s.videos || {};       // category -> watch-first video URL
    s.requests = s.requests || [];   // "I want to learn" training requests
    return s;
  }
  function ttSaveLocal() { try { localStorage.setItem(TT_STORE_KEY, JSON.stringify(ttLocal)); } catch (e) {} }

  function ttMyRole() {
    var nm = String((session && session.name) || "").trim();
    if ((session && session.isAdmin) || /^nicole\b/i.test(nm)) return "admin";
    if (/^dario\b/i.test(nm)) return "dario";
    if (/^juan\b/i.test(nm)) return "juan";
    if (/^krystal\b/i.test(nm)) return "krystal";
    return "other";
  }

  // ---- Week math: weeks run Mon–Sun; Week 1 is the week containing the 1st.
  function ttFirstMonday(d) {
    var f = new Date(d.getFullYear(), d.getMonth(), 1);
    var off = (f.getDay() + 6) % 7; // days since Monday
    return new Date(f.getFullYear(), f.getMonth(), 1 - off);
  }
  function ttWeekMonday(tab, base) {
    var m = ttFirstMonday(base || new Date());
    return new Date(m.getFullYear(), m.getMonth(), m.getDate() + (tab - 1) * 7);
  }
  function ttCurrentTab() {
    var now = new Date();
    var idx = Math.floor(Math.round((now - ttFirstMonday(now)) / 86400000) / 7) + 1;
    return Math.max(1, Math.min(4, idx));
  }
  function ttTabForDate(d) {
    var idx = Math.floor(Math.round((d - ttFirstMonday(d)) / 86400000) / 7) + 1;
    return Math.max(1, Math.min(4, idx));
  }
  function ttMonthKey(base) {
    var d = base || new Date();
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2);
  }
  function ttWeekKey(tab) { return ttMonthKey() + "-W" + tab; }
  // Due instant for a tab: weekdayOffset from Monday (Tue=1, Wed=2, Sat=5, Sun=6).
  function ttDue(tab, weekdayOffset, hour, min) {
    var mon = ttWeekMonday(tab);
    return new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + weekdayOffset, hour, min || 0, 0);
  }
  var TT_DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  function ttFmtDate(d) { return TT_DAY_NAMES[d.getDay()] + " " + (d.getMonth() + 1) + "/" + d.getDate(); }

  // Classify one expected item: done | late | missing | pending
  function ttClassify(done, tab, due) {
    var cur = ttCurrentTab();
    if (done) return "done";
    if (tab < cur) return "missing";
    if (tab > cur) return "pending";
    if (due && new Date() > due) return "late";
    return "pending";
  }
  function ttStatusTag(cls, dueText) {
    if (cls === "done") return '<span class="tt-done-tag">DONE</span>';
    if (cls === "late") return '<span class="tt-late">LATE</span>';
    if (cls === "missing") return '<span class="tt-late">MISSING</span>';
    return '<span class="tt-due-tag">' + escapeHtml(dueText || "This week") + "</span>";
  }

  // ---- Data access (local mirror + server merge) ---------------------------
  function ttAll(kind) {
    var seen = {}, out = [];
    var loc = ttLocal[kind] || [];
    var srv = (ttServer && ttServer[kind]) || [];
    loc.concat(srv).forEach(function (e) {
      if (e && e.id && !seen[e.id]) { seen[e.id] = 1; out.push(e); }
    });
    out.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    return out;
  }
  function ttCheckDone(person, weekKey, itemKey) {
    var k = person + "|" + weekKey + "|" + itemKey;
    if (ttLocal.checks[k]) return !!ttLocal.checks[k].done;
    if (ttServer && ttServer.checks) {
      for (var i = 0; i < ttServer.checks.length; i++) {
        var c = ttServer.checks[i];
        if (c.person === person && c.weekKey === weekKey && c.itemKey === itemKey) return !!c.done;
      }
    }
    return false;
  }
  function ttTaskDone(task) {
    if (Object.prototype.hasOwnProperty.call(ttLocal.taskDone, task.id)) return !!ttLocal.taskDone[task.id];
    return !!task.done;
  }
  function ttTasksFor(person, tab) {
    return ttAll("tasks").filter(function (t) {
      return t.person === person && ttTabForDate(new Date(t.dueDate + "T12:00:00")) === tab;
    });
  }

  // Team Tasks backend went LIVE Dec 3, 2026: TeamTasks.gs was added to the
  // Apps Script project, routed in doPost ahead of the unknown-action guard,
  // and the web app was redeployed as Version 25. Team Tasks traffic now
  // syncs to the shared sheets; the local mirror remains as an offline cache.
  var TT_BACKEND_LIVE = true;

  function ttPost(payload) {
    if (!TT_BACKEND_LIVE) return; // local mirror already saved — see note above
    payload.token = session && session.token;
    payload.submissionId = payload.submissionId || uuid();
    fetch(ENDPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); }).then(function (res) {
      if (res && /access code|session has expired/i.test(res.message || "")) {
        clearSession(); session = null; $("#teamCard").style.display = "none"; showGate();
      }
    }).catch(function () { /* local mirror already saved — nothing else to do */ });
  }
  function ttFetch() {
    if (!TT_BACKEND_LIVE) return; // stay on the local mirror — see note above
    fetch(ENDPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "teamtasks", type: "teamtasks", token: session && session.token, submissionId: uuid() })
    }).then(function (r) { return r.json(); }).then(function (res) {
      if (res && res.status === "success" && res.teamtasks) {
        ttServer = res.teamtasks; ttServerOk = true;
        if (!ttFormDirty) ttRender();
      }
    }).catch(function () { /* stay on the local mirror */ });
  }

  function ttSaveEntry(kind, entry) {
    ttLocal[kind].push(entry);
    if (ttLocal[kind].length > 300) ttLocal[kind] = ttLocal[kind].slice(-300);
    ttSaveLocal();
    var action = kind === "recaps" ? "trainingrecap" : kind === "growth" ? "growthplan" : kind === "requests" ? "learnrequest" : "readingcheckin";
    ttPost({ action: action, type: action, entry: entry });
  }
  function ttSetCheck(person, weekKey, itemKey, done) {
    ttLocal.checks[person + "|" + weekKey + "|" + itemKey] = { done: !!done, at: Date.now() };
    ttSaveLocal();
    ttPost({ action: "taskcheck", type: "taskcheck", check: { person: person, weekKey: weekKey, itemKey: itemKey, done: !!done } });
  }

  // Log Out (Dec 8, 2026 — Nicole): end the session right away and return to
  // the login screen, so the next person (Nicole / Dario / Juan / Krystal)
  // can sign in on the same phone instead of waiting for the session to end.
  function doLogout() {
    clearSession(); session = null;
    ttView = null; ttMode = "menu"; ttReadOnly = false;
    ["#chooserCard", "#teamCard", "#dashCard", "#officeCard", "#areaCard", "#kCard", "#locCard"].forEach(function (s) { var el = $(s); if (el) el.style.display = "none"; });
    form.style.display = "none";
    showGate();
    gateShow("loginView");
    window.scrollTo(0, 0);
  }

  // ---- Page shell -----------------------------------------------------------
  function showTeam() {
    $("#gateCard").style.display = "none";
    $("#chooserCard").style.display = "none";
    form.style.display = "none";
    $("#officeCard").style.display = "none";
    $("#areaCard").style.display = "none";
    $("#dashCard").style.display = "none";
    $("#kCard").style.display = "none";
    $("#locCard").style.display = "none";
    $("#teamCard").style.display = "";
    if (!showTeam.__init) {
      showTeam.__init = true;
      if (typeof LN !== "undefined" && LN.setExit) LN.setExit(function () { ttMode = "menu"; ttRender(); });
      $("#ttBack").addEventListener("click", showChooser);
      $("#ttLogout").addEventListener("click", doLogout);
      $("#ttBody").addEventListener("input", function () { ttFormDirty = true; });
    }
    var role = ttMyRole();
    if (!ttView) {
      ttView = role === "admin" ? "nicole" : role === "other" ? "none" : role;
      ttWeek = ttCurrentTab();
      ttMode = role === "admin" ? "tasks" : "menu";
    }
    ttFormDirty = false;
    ttRender();
    ttFetch();
    $("#teamCard").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // Post-login menu (Dec 4, 2026 — Nicole): after ANY sign-in (username +
  // password or PIN), a person lands on their own menu of big pick-cards;
  // each pick opens on its own page. Duties stay separate per person.
  function ttRenderMenu(person) {
    var NAMES = { dario: ["Dario", "Pinecrest"], juan: ["Juan", "Edgewater"], krystal: ["Krystal", "Reading check-in"] };
    var ITEMS = {
      dario: [["checkin", "Pinecrest Check-In", "The shop check, pre-set to Pinecrest."], ["tasks", "My Tasks + Training Recap", "Your duties, week by week."], ["learn", "Learning", "Your courses — one lesson a week."]],
      juan: [["checkin", "Tuesday Check-In", "The shop check, pre-set to Edgewater."], ["tasks", "Weekly Growth Plan + My Tasks", "Your duties and your 1-on-1s, week by week."], ["learn", "Learning", "Your courses — one lesson a week."]],
      krystal: [["tasks", "Reading Check-In", "Your weekly reading check-in."], ["learn", "Learning", "Your courses — one lesson a week."]]
    };
    var meta = NAMES[person];
    var h = '<div class="tt-person-head"><div class="tt-avatar">' + meta[0].charAt(0) + '</div><div><h2>' + meta[0] + '</h2><div class="sub">' + meta[1] + "</div></div></div>";
    ITEMS[person].forEach(function (it) {
      h += '<button type="button" class="tt-menucard" data-menu="' + it[0] + '"><span class="tt-menucard-t">' + it[1] + '</span><span class="tt-menucard-d">' + it[2] + "</span></button>";
    });
    return h;
  }
  function ttBindMenu(body) {
    $$("[data-menu]", body).forEach(function (b) {
      b.addEventListener("click", function () {
        var go = b.getAttribute("data-menu");
        if (go === "checkin") { showLoc(ttView === "juan" ? "Miami / Edgewater" : "Pinecrest"); return; }
        ttMode = go; ttFormDirty = false; ttRender();
      });
    });
  }

  function ttRender() {
    var body = $("#ttBody");
    var role = ttMyRole();
    // Dec 12, 2026 (Nicole): Team Tasks is locked to each person — a
    // non-admin login can only ever land on its own page, whatever path
    // led here. (Replaces the Dec 8 view-only cross-access for Juan.)
    if (role !== "admin" && role !== "other" && ttView !== role) ttView = role;
    ttReadOnly = role !== "admin" && !!ttView && ttView !== role && ttView !== "barbers" && ttView !== "none";
    var h = "";
    if (ttFlash) { h += '<div class="tt-flash">' + escapeHtml(ttFlash) + "</div>"; ttFlash = ""; }

    // Post-login menu + Learning (Dec 4, 2026): a person's OWN page opens on
    // their menu (check-in / tasks / learning), never straight into a form.
    var TT_MENU_NAMES = { dario: "Dario", juan: "Juan", krystal: "Krystal" };
    if (role === ttView && TT_MENU_NAMES[ttView]) {
      if (ttMode === "menu") { body.innerHTML = h + ttRenderMenu(ttView); ttBindMenu(body); return; }
      if (ttMode === "learn") { body.innerHTML = '<div id="lnRoot"></div>'; LN.renderInto($("#lnRoot", body), ttView, TT_MENU_NAMES[ttView]); return; }
    }

    // Person switcher: Nicole (admin) only — she sees everyone. Everyone
    // else is locked to their own page (Dec 12, 2026 — Nicole), so no
    // switcher is rendered for them at all.
    var views = null;
    if (role === "admin") views = [["nicole", "Nicole"], ["dario", "Dario"], ["juan", "Juan"], ["krystal", "Krystal"], ["barbers", "Barbers"]];
    if (views) {
      h += '<div class="tt-tabs ' + (views.length > 4 ? "c5" : "c4") + '" style="grid-template-columns:repeat(' + views.length + ',1fr)">';
      views.forEach(function (v) {
        h += '<button type="button" class="tt-tab' + (ttView === v[0] ? " on" : "") + '" data-ttview="' + v[0] + '">' + v[1] + "</button>";
      });
      h += "</div>";
    }

    if (ttView !== "barbers" && ttView !== "none") {
      h += '<div class="tt-tabs c4">';
      for (var w = 1; w <= 4; w++) {
        h += '<button type="button" class="tt-tab' + (ttWeek === w ? " on" : "") + '" data-ttweek="' + w + '">Week ' + w + "</button>";
      }
      h += "</div>";
    }

    var content = "";
    if (ttView === "nicole") content = ttRenderAdmin(ttWeek);
    else if (ttView === "dario") content = ttRenderDario(ttWeek);
    else if (ttView === "juan") content = ttRenderJuan(ttWeek);
    else if (ttView === "krystal") content = ttRenderKrystal(ttWeek);
    else if (ttView === "barbers") content = ttRenderBarbers();
    else content = '<div class="group"><h3>Team Tasks</h3><p class="hint">No team tasks on your page yet. If that looks wrong, let Nicole know.</p></div>';
    if (role === ttView && (ttView === "dario" || ttView === "juan" || ttView === "krystal") && ttMode === "tasks") {
      content = '<button type="button" id="ttMenuBack" style="background:none;border:none;color:var(--muted);cursor:pointer;font-size:13.5px;letter-spacing:1px;margin-bottom:10px;padding:0">&larr; BACK TO MY MENU</button>' + content;
    }

    // Mockup person header + week progress (Dec 3, 2026): gold initial
    // avatar, "Name — Week N", shop underneath, gold progress bar counted
    // from the checkboxes this page actually rendered.
    var TT_PEOPLE = { nicole: ["Nicole", "Admin · sees everything"], dario: ["Dario", "Pinecrest"], juan: ["Juan", "Edgewater"], krystal: ["Krystal", "Reading check-in"], barbers: ["Barbers", "Growth plans + training"] };
    var meta = TT_PEOPLE[ttView];
    if (meta) {
      var ptitle = ttView === "barbers" ? meta[0] : meta[0] + " — Week " + ttWeek;
      h += '<div class="tt-person-head"><div class="tt-avatar">' + meta[0].charAt(0) + '</div><div><h2>' + ptitle + '</h2><div class="sub">' + meta[1] + "</div></div></div>";
      var total = (content.match(/data-ttcheck=/g) || []).length;
      var doneN = (content.match(/data-ttcheck="[^"]*"[^>]* checked/g) || []).length;
      if (total > 0) h += '<div class="tt-prog"><div style="width:' + Math.round(doneN / total * 100) + '%"></div></div>';
      if (ttReadOnly) h += '<p class="hint" style="text-align:center;margin:6px 0 0">View only — this is ' + meta[0] + "'s page; only their login can change it.</p>";
    }
    h += content;

    body.innerHTML = h;
    ttBind(body);
  }

  function ttBind(body) {
    // View-only pages (Dec 8, 2026): disable every control except the
    // person/week tabs, so a viewer can't check off or submit for someone else.
    if (ttReadOnly) {
      $$("input, select, textarea, button", body).forEach(function (el) {
        if (el.hasAttribute("data-ttview") || el.hasAttribute("data-ttweek") || el.id === "ttMenuBack") return;
        el.disabled = true;
      });
    }
    $$("[data-ttview]", body).forEach(function (b) {
      b.addEventListener("click", function () { ttView = b.getAttribute("data-ttview"); ttFormDirty = false; ttRender(); });
    });
    $$("[data-ttweek]", body).forEach(function (b) {
      b.addEventListener("click", function () { ttWeek = parseInt(b.getAttribute("data-ttweek"), 10); ttFormDirty = false; ttRender(); });
    });
    $$("[data-ttcheck]", body).forEach(function (box) {
      box.addEventListener("change", function () {
        var p = box.getAttribute("data-ttperson"), wk = box.getAttribute("data-ttweekkey"), k = box.getAttribute("data-ttcheck");
        if (k.indexOf("task:") === 0) {
          var id = k.slice(5);
          ttLocal.taskDone[id] = box.checked; ttSaveLocal();
          ttPost({ action: "taskcheck", type: "taskcheck", check: { person: p, weekKey: wk, itemKey: k, done: box.checked } });
        } else {
          ttSetCheck(p, wk, k, box.checked);
        }
        ttRender();
      });
    });
    var link;
    link = $("#ttGoPinecrest", body); if (link) link.addEventListener("click", function () { showLoc("Pinecrest"); });
    link = $("#ttGoEdgewater", body); if (link) link.addEventListener("click", function () { showLoc("Miami / Edgewater"); });
    link = $("#ttGoStudio", body); if (link) link.addEventListener("click", function () { showLoc("Studio"); });
    link = $("#ttDutyPinecrest", body); if (link) link.addEventListener("click", function () { showLoc("Pinecrest"); });
    link = $("#ttDutyEdgewater", body); if (link) link.addEventListener("click", function () { showLoc("Miami / Edgewater"); });
    link = $("#ttGoBarbers", body); if (link) link.addEventListener("click", function () { ttView = "barbers"; ttRender(); });
    link = $("#ttMenuBack", body); if (link) link.addEventListener("click", function () { ttMode = "menu"; ttRender(); });
    var rb = $("#ttRecapSubmit", body); if (rb) rb.addEventListener("click", ttSubmitRecap);
    var gb = $("#ttGrowthSubmit", body); if (gb) gb.addEventListener("click", ttSubmitGrowth);
    var kb = $("#ttReadSubmit", body); if (kb) kb.addEventListener("click", ttSubmitReading);
    var ab = $("#ttAssignSubmit", body); if (ab) ab.addEventListener("click", ttSubmitAssign);
    // Training upgrade wiring (Dec 3, 2026)
    var vb = $("#ttVideoSave", body); if (vb) vb.addEventListener("click", ttSaveVideo);
    var qb = $("#ttReqSubmit", body); if (qb) qb.addEventListener("click", ttSubmitRequest);
    $$("[data-ttreqdone]", body).forEach(function (box) {
      box.addEventListener("change", function () { ttRequestDone(box.getAttribute("data-ttreqdone"), box.checked); });
    });
    $$(".tt-taps input", body).forEach(function (inp) {
      inp.addEventListener("change", function () {
        var wrap = inp.closest(".tt-taps"); if (!wrap) return;
        var kind = wrap.getAttribute("data-kind");
        var cls = kind === "good" ? "on-good" : kind === "bad" ? "on-bad" : "on-next";
        if (inp.type === "radio") $$("input", wrap).forEach(function (x) { x.closest("label").classList.remove(cls); });
        inp.closest("label").classList.toggle(cls, inp.checked);
      });
    });
    var catSel = $("#ttR_category", body);
    if (catSel) catSel.addEventListener("change", ttPaintRecapVideo);
    ttPaintRecapVideo();
    var photoInp = $("#ttR_photo", body);
    if (photoInp) photoInp.addEventListener("change", function () {
      var f = photoInp.files && photoInp.files[0]; if (!f) return;
      compressImage(f).then(function (obj) {
        ttRecapPhoto = obj.dataUrl;
        var prev = $("#ttR_photoPrev", body);
        if (prev) { prev.src = obj.dataUrl; prev.style.display = ""; }
      }).catch(function () {});
    });
    // Recap conditional fields
    var sd = $$("input[name='ttR_done']", body);
    sd.forEach(function (r) { r.addEventListener("change", function () { ttPaintYesNo(body, "ttR_done"); ttToggleRecapExtras(body); }); });
    var wkSel = $("#ttR_week", body);
    if (wkSel) wkSel.addEventListener("change", function () { ttToggleRecapExtras(body); });
    ttPaintYesNo(body, "ttR_done");
    ttPaintYesNo(body, "ttG_hit");
    $$("input[name='ttG_hit']", body).forEach(function (r) { r.addEventListener("change", function () { ttPaintYesNo(body, "ttG_hit"); }); });
    $$("input[name='ttR_skill']", body).forEach(function (r) {
      r.addEventListener("change", function () {
        var picked = parseInt(ttRadioVal(body, "ttR_skill") || "0", 10);
        $$("input[name='ttR_skill']", body).forEach(function (x) {
          x.closest("label").classList.toggle("on", parseInt(x.value, 10) <= picked);
        });
      });
    });
    ttToggleRecapExtras(body);
  }

  function ttPaintYesNo(root, name) {
    $$("input[name='" + name + "']", root).forEach(function (r) {
      var lbl = r.closest("label");
      lbl.classList.toggle("on-yes", r.checked && r.value === "Yes");
      lbl.classList.toggle("on-no", r.checked && r.value === "No");
    });
  }
  function ttToggleRecapExtras(root) {
    var noWrap = $("#ttR_noWrap", root), mvWrap = $("#ttR_moveWrap", root);
    if (noWrap) {
      var no = $("input[name='ttR_done']:checked", root);
      noWrap.style.display = (no && no.value === "No") ? "" : "none";
    }
    if (mvWrap) {
      var wk = $("#ttR_week", root);
      mvWrap.style.display = (wk && wk.value === "4") ? "" : "none";
    }
  }
  function ttRadioVal(root, name) {
    var r = $("input[name='" + name + "']:checked", root);
    return r ? r.value : "";
  }
  function ttErr(id, msg) {
    var e = $("#" + id);
    if (e) { e.innerHTML = escapeHtml(msg); e.style.display = "block"; e.scrollIntoView({ behavior: "smooth", block: "center" }); }
  }

  // ---- Shared bits ----------------------------------------------------------
  function ttAssignedRows(person, tab) {
    var tasks = ttTasksFor(person, tab);
    if (!tasks.length) return "";
    var wk = ttWeekKey(tab), h = "";
    tasks.forEach(function (t) {
      var done = ttTaskDone(t);
      var due = new Date(t.dueDate + "T" + (t.dueTime || "23:59") + ":00");
      var cls = ttClassify(done, tab, due);
      h += '<label class="tt-check"><input type="checkbox" data-ttcheck="task:' + escapeHtml(t.id) + '" data-ttperson="' + person + '" data-ttweekkey="' + wk + '"' + (done ? " checked" : "") + ">" +
        '<span class="tt-check-label">' + escapeHtml(t.text) +
        ttStatusTag(cls, "Due " + ttFmtDate(due)) +
        '<div class="hint">Assigned by Nicole · due ' + escapeHtml(t.dueDate) + (t.dueTime ? " at " + escapeHtml(t.dueTime) : "") + "</div></span></label>";
    });
    return h;
  }
  function ttOptions(list, selected) {
    return list.map(function (o) {
      return '<option' + (o === selected ? " selected" : "") + ">" + escapeHtml(o) + "</option>";
    }).join("");
  }

  // ---- Nicole (Admin) ---------------------------------------------------------
  function ttRenderAdmin(tab) {
    var wk = ttWeekKey(tab), h = "";
    h += '<div class="group"><h3>🗂️ Your checklist — Week ' + tab + "</h3>";
    TT_WEEKLY_ADMIN.forEach(function (it) {
      var done = ttCheckDone("nicole", wk, it.key);
      var cls = ttClassify(done, tab, ttDue(tab, 6, 23, 59));
      h += '<label class="tt-check"><input type="checkbox" data-ttcheck="' + it.key + '" data-ttperson="nicole" data-ttweekkey="' + wk + '"' + (done ? " checked" : "") + ">" +
        '<span class="tt-check-label">' + escapeHtml(it.label) + '<span class="tt-due-tag">Weekly</span>' + ttStatusTag(cls, "Due Sunday") + "</span></label>";
    });
    (TT_MONTHLY_ADMIN[tab] || []).forEach(function (it) {
      var done = ttCheckDone("nicole", wk, it.key);
      var cls = ttClassify(done, tab, ttDue(tab, 6, 23, 59));
      h += '<label class="tt-check"><input type="checkbox" data-ttcheck="' + it.key + '" data-ttperson="nicole" data-ttweekkey="' + wk + '"' + (done ? " checked" : "") + ">" +
        '<span class="tt-check-label">' + escapeHtml(it.label) + '<span class="tt-due-tag">Monthly</span>' + ttStatusTag(cls, "Due Sunday") + "</span></label>";
    });
    h += "</div>";

    // Assign a task
    h += '<div class="group"><h3>➕ Assign a task</h3>' +
      '<div class="field"><label for="ttA_person">Person</label><select id="ttA_person">' +
      '<option value="dario">Dario</option><option value="juan">Juan</option><option value="nicole">Nicole (me)</option></select></div>' +
      '<div class="field"><label for="ttA_text">Task</label><input type="text" id="ttA_text" maxlength="300" placeholder="What needs doing?"></div>' +
      '<div class="two-col"><div class="field"><label for="ttA_date">Due date</label><input type="date" id="ttA_date"></div>' +
      '<div class="field"><label for="ttA_time">Due time</label><input type="time" id="ttA_time" value="17:00"></div></div>' +
      '<div class="error-note" id="ttA_error"></div>' +
      '<button type="button" class="submit" id="ttAssignSubmit" style="width:100%">Assign Task</button></div>';

    // Assigned tasks in this tab (everyone)
    var anyTasks = "";
    ["nicole", "dario", "juan", "krystal"].forEach(function (p) { anyTasks += ttAssignedRows(p, tab); });
    if (anyTasks) h += '<div class="group"><h3>📌 Assigned tasks — Week ' + tab + "</h3>" + anyTasks + "</div>";

    // Weekly summary per person
    h += '<div class="group"><h3>📊 Team summary — Week ' + tab + "</h3>";
    [["nicole", "Nicole"], ["dario", "Dario"], ["juan", "Juan"], ["krystal", "Krystal"]].forEach(function (p) {
      var s = ttPersonSummary(p[0], tab);
      h += '<div style="display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-bottom:1px solid var(--line)"><div style="flex:1"><b>' + p[1] + "</b>" +
        '<div style="color:var(--muted);font-size:12.5px">✅ Done ' + s.done + " · ⏰ Late " + s.late + " · ❌ Missing " + s.missing + (s.pending ? " · 🕐 Coming up " + s.pending : "") + "</div></div></div>";
    });
    h += '<p class="hint" style="margin-top:8px">Counts Team Tasks items only (checklists, duties, recaps, growth plans, reading, assigned tasks) — shop check-ins live on the Admin Dashboard.</p></div>';

    // Training flags
    var flags = ttFlags();
    h += '<div class="group"><h3>🚩 Training flags for Dario</h3>';
    if (!flags.length) h += '<p class="hint">No flags right now. When a barber misses a goal or a number drops, they get flagged here with the training category that matches.</p>';
    flags.forEach(function (f) {
      h += '<div class="tt-entry"><div class="tt-entry-head">⚑ ' + escapeHtml(f.barber) + "</div>" +
        '<div class="tt-entry-sub">Low on ' + escapeHtml(f.number) + " → suggest Dario trains: <b>" + escapeHtml(f.category) + "</b></div></div>";
    });
    h += "</div>";

    // Barbers quick view
    h += '<div class="group"><h3>💈 Barbers</h3><p class="hint">Growth history for each barber, from Juan\'s weekly 1-on-1s.</p>' +
      '<button type="button" class="submit" id="ttGoBarbers" style="width:100%;background:#2e2c28;color:var(--gold)">View Barber History</button></div>';

    // Shop check-ins — coverage (Dec 1, 2026): check-ins now live inside
    // Team Tasks (Dario → Pinecrest, Juan → Edgewater on their own pages);
    // Nicole keeps all three here in case she has to cover for someone.
    h += '<div class="group"><h3>📦 Shop check-ins — coverage</h3>' +
      '<p class="hint">The check-ins live on Dario\'s and Juan\'s pages now. Open any of them here if you need to cover.</p>' +
      '<div style="display:flex;flex-direction:column;gap:10px">' +
      '<button type="button" class="submit" id="ttGoEdgewater" style="width:100%;background:#2e2c28;color:var(--gold)">📦 Edgewater Check-in</button>' +
      '<button type="button" class="submit" id="ttGoPinecrest" style="width:100%;background:#2e2c28;color:var(--gold)">📦 Pinecrest Check-in</button>' +
      '<button type="button" class="submit" id="ttGoStudio" style="width:100%;background:#2e2c28;color:var(--gold)">📦 Studio Check-in</button>' +
      "</div></div>";

    if (!ttServerOk) h += '<p class="hint" style="text-align:center">Entries are saved on this device. Live team data turns on when the TeamTasks backend file is added in Apps Script.</p>';
    return h;
  }

  function ttPersonSummary(person, tab) {
    var wk = ttWeekKey(tab), s = { done: 0, late: 0, missing: 0, pending: 0 };
    function bump(cls) { s[cls]++; }
    if (person === "nicole") {
      TT_WEEKLY_ADMIN.concat(TT_MONTHLY_ADMIN[tab] || []).forEach(function (it) {
        bump(ttClassify(ttCheckDone("nicole", wk, it.key), tab, ttDue(tab, 6, 23, 59)));
      });
    } else if (person === "dario") {
      var n = ttAll("recaps").filter(function (e) { return e.weekKey === wk; }).length;
      for (var i = 0; i < 2; i++) bump(ttClassify(i < n, tab, ttDue(tab, 5, 19, 0)));
      TT_DUTIES_DARIO.forEach(function (d) {
        if (d.weeks.indexOf(tab) >= 0) bump(ttClassify(ttCheckDone("dario", wk, "duty_" + d.key), tab, ttDue(tab, d.dueOff, 23, 59)));
      });
    } else if (person === "juan") {
      var g = ttAll("growth").filter(function (e) { return e.weekKey === wk; }).length;
      for (var j = 0; j < 2; j++) bump(ttClassify(j < g, tab, ttDue(tab, 6, 23, 59)));
      TT_DUTIES_JUAN.forEach(function (d) {
        if (d.weeks.indexOf(tab) >= 0) bump(ttClassify(ttCheckDone("juan", wk, "duty_" + d.key), tab, ttDue(tab, d.dueOff, 23, 59)));
      });
    } else if (person === "krystal") {
      var r = ttAll("reading").filter(function (e) { return e.weekKey === wk; }).length;
      bump(ttClassify(r > 0, tab, ttDue(tab, 6, 23, 59)));
    }
    ttTasksFor(person, tab).forEach(function (t) {
      bump(ttClassify(ttTaskDone(t), tab, new Date(t.dueDate + "T" + (t.dueTime || "23:59") + ":00")));
    });
    return s;
  }

  function ttFlags() {
    var latest = {};
    ttAll("growth").forEach(function (e) {
      var k = e.barber + "|" + e.number;
      if (!latest[k] || (e.at || 0) >= (latest[k].at || 0)) latest[k] = e;
    });
    var out = [];
    Object.keys(latest).forEach(function (k) {
      var e = latest[k];
      var dropped = e.lastWeek !== "" && e.thisWeek !== "" && parseNum(e.thisWeek) < parseNum(e.lastWeek);
      if (e.hitGoal === "No" || dropped) {
        out.push({ barber: e.barber, number: e.number, category: TT_NUMBER_CATEGORY[e.number] || "Building your book" });
      }
    });
    out.sort(function (a, b) { return a.barber.localeCompare(b.barber); });
    return out;
  }

  // ---- Training upgrade (Dec 3, 2026): videos, requests, skill ladder ------
  function ttVideos() {
    var out = {};
    var srv = (ttServer && ttServer.videos) || {};
    Object.keys(srv).forEach(function (k) { if (srv[k]) out[k] = srv[k]; });
    Object.keys(ttLocal.videos || {}).forEach(function (k) { if (ttLocal.videos[k]) out[k] = ttLocal.videos[k]; });
    return out;
  }
  function ttSaveVideo() {
    var cat = ($("#ttV_cat") || {}).value || "";
    var url = String(($("#ttV_url") || {}).value || "").trim();
    if (!cat) return;
    if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
    ttLocal.videos[cat] = url;
    ttSaveLocal();
    ttPost({ action: "ttvideo", type: "ttvideo", video: { category: cat, url: url } });
    ttFlash = url ? "🎬 Video saved for " + cat + "." : "🎬 Video removed for " + cat + ".";
    ttRender();
  }
  function ttPaintRecapVideo() {
    var el = $("#ttR_video"); if (!el) return;
    var cat = ($("#ttR_category") || {}).value || "";
    var url = ttVideos()[cat];
    el.innerHTML = url ? '🎬 Watch-first for this skill: <a href="' + escapeHtml(url) + '" target="_blank" rel="noopener" style="color:var(--gold);font-weight:700">▶ Watch the video</a>' : "";
  }
  function ttChipVals(body, name) {
    var out = [];
    $$("input[name='" + name + "']:checked", body).forEach(function (c) { out.push(c.value); });
    return out.join(", ");
  }
  function ttSubmitRequest() {
    var barber = ($("#ttQ_barber") || {}).value || "";
    var cat = ($("#ttQ_cat") || {}).value || "";
    var note = String(($("#ttQ_note") || {}).value || "").trim();
    if (!barber || !cat) { ttErr("ttQ_error", "Pick the barber and the skill."); return; }
    var entry = { id: uuid(), person: "dario", by: session ? session.name : "", at: Date.now(),
      barber: barber, category: cat, note: note, done: false };
    ttSaveEntry("requests", entry);
    ttFlash = "🎓 Training request sent to Dario: " + barber + " — " + cat + ".";
    ttFormDirty = false;
    ttRender();
  }
  function ttRequestDone(id, done) {
    (ttLocal.requests || []).forEach(function (e) { if (e.id === id) e.done = done; });
    if (ttServer && ttServer.requests) ttServer.requests.forEach(function (e) { if (e.id === id) e.done = done; });
    ttSaveLocal();
    ttPost({ action: "learnrequest", type: "learnrequest", entry: { id: id, done: done } });
    ttRender();
  }
  function ttLadder(barber) {
    var byCat = {};
    ttAll("recaps").filter(function (e) { return e.trainee === barber && e.done === "Yes"; }).forEach(function (e) {
      (byCat[e.category] = byCat[e.category] || []).push(e);
    });
    var flags = ttFlags().filter(function (f) { return f.barber === barber; });
    var rows = [];
    Object.keys(byCat).forEach(function (cat) {
      var es = byCat[cat].slice().sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
      var last = es[es.length - 1];
      rows.push({ cat: cat, lvl: parseInt(last.skill, 10) || 0,
        signed: last.moveOn === "moveon" || last.nextStep === "Ready for sign-off",
        trend: es.map(function (e) { return e.skill; }).join(" \u2192 "),
        sessions: es.length, flag: flags.some(function (f) { return f.category === cat; }), number: "" });
    });
    flags.forEach(function (f) {
      if (!byCat[f.category]) rows.push({ cat: f.category, lvl: 0, signed: false, trend: "", sessions: 0, flag: true, number: f.number });
    });
    rows.sort(function (a, b) { return (b.flag - a.flag) || (a.signed - b.signed) || (b.sessions - a.sessions); });
    return rows;
  }
  function ttLadderHtml(barber) {
    var rows = ttLadder(barber);
    if (!rows.length) return "";
    var signedCount = rows.filter(function (r) { return r.signed; }).length;
    var h = '<p class="hint" style="margin:10px 0 6px"><b>Skill ladder</b> \u00b7 ' + signedCount + " signed off \u00b7 " + rows.length + " of " + TT_CATEGORIES.length + " skills touched</p>";
    rows.forEach(function (r) {
      h += '<div class="tt-ladder"><div class="tt-lad-name">' + escapeHtml(r.cat) + "</div>" +
        '<div class="tt-lad-bar"><div class="tt-lad-fill" style="width:' + (r.lvl * 20) + '%"></div></div>' +
        '<div class="tt-lad-sub">' + (r.signed ? '\u2705 Signed off' : r.sessions ? "Level " + r.lvl + " of 5 \u00b7 " + r.sessions + (r.sessions === 1 ? " session" : " sessions") + (r.trend ? " \u00b7 scores " + escapeHtml(r.trend) : "") : "Not started") +
        (r.flag ? ' \u00b7 <span style="color:var(--no);font-weight:700">\u2691 Flagged by Juan\'s numbers' + (r.number ? " (" + escapeHtml(r.number) + ")" : "") + "</span>" : "") + "</div></div>";
    });
    return h;
  }
  function ttVideoListHtml() {
    var vids = ttVideos();
    var cats = Object.keys(vids).filter(function (c) { return vids[c]; });
    if (!cats.length) return '<p class="hint">No videos yet \u2014 add the first one above.</p>';
    var h = "";
    cats.forEach(function (c) {
      h += '<div class="tt-vid-row"><span style="flex:1">' + escapeHtml(c) + '</span><a href="' + escapeHtml(vids[c]) + '" target="_blank" rel="noopener">\u25b6 Watch</a></div>';
    });
    return h;
  }

  function ttSubmitAssign() {
    var person = $("#ttA_person").value;
    var text = String($("#ttA_text").value || "").trim();
    var date = $("#ttA_date").value, time = $("#ttA_time").value || "17:00";
    if (!text) { ttErr("ttA_error", "Write the task first."); return; }
    if (!date) { ttErr("ttA_error", "Pick a due date."); return; }
    var task = { id: uuid(), person: person, text: text, dueDate: date, dueTime: time, done: false, at: Date.now(), by: session ? session.name : "" };
    ttLocal.tasks.push(task); ttSaveLocal();
    ttPost({ action: "taskassign", type: "taskassign", entry: task });
    ttFlash = "✅ Task assigned to " + person.charAt(0).toUpperCase() + person.slice(1) + " — due " + date + ".";
    ttWeek = ttTabForDate(new Date(date + "T12:00:00"));
    ttFormDirty = false;
    ttRender();
  }

  // ---- Dario ------------------------------------------------------------------
  function ttRenderDario(tab) {
    var wk = ttWeekKey(tab), h = "";
    h += '<div class="group"><h3>🧹 Wednesday Shop Check</h3>' +
      '<p class="hint">Your regular Pinecrest shop check — same as always, nothing changed.</p>' +
      '<button type="button" class="submit" id="ttGoPinecrest" style="width:100%">Open Pinecrest Check-in</button>' +
      '<p class="hint" style="margin-top:8px">Due Wednesday.</p></div>';

    h += ttDutyGroup("dario", TT_DUTIES_DARIO, tab);

    var entries = ttAll("recaps").filter(function (e) { return e.weekKey === wk; });
    var cls = ttClassify(entries.length >= 2, tab, ttDue(tab, 5, 19, 0));
    h += '<div class="group"><h3>🎓 Saturday Training Recap — Week ' + tab + "</h3>" +
      '<p class="hint">One entry per trainee (2 trainees). Due <b>Saturday 7:00 PM</b>. You pick this month\'s category from the menu.</p>' +
      '<p style="margin:4px 0 12px"><b>' + entries.length + " of 2</b> submitted" +
      (entries.length >= 2 ? ttStatusTag("done") : ttStatusTag(cls, "Due Sat 7:00 PM")) + "</p>";
    entries.forEach(function (e) { h += ttRecapEntryHtml(e); });

    h += '<div class="field"><label for="ttR_trainee">Trainee name <span class="req">*</span></label><select id="ttR_trainee">' + ttOptions(TT_BARBERS) + "</select></div>" +
      '<div class="field"><label for="ttR_category">Category <span class="req">*</span></label><select id="ttR_category">' + ttOptions(TT_CATEGORIES) + "</select></div>" +
      '<div class="hint" id="ttR_video" style="margin:-4px 0 10px"></div>' +
      '<div class="field"><label for="ttR_week">Week #</label><select id="ttR_week">' +
      [1, 2, 3, 4].map(function (n) { return '<option value="' + n + '"' + (n === tab ? " selected" : "") + ">Week " + n + "</option>"; }).join("") + "</select></div>" +
      '<div class="field"><label>Session done? <span class="req">*</span></label><div class="yesno">' +
      '<label><input type="radio" name="ttR_done" value="Yes">Yes</label>' +
      '<label><input type="radio" name="ttR_done" value="No">No</label></div></div>' +
      '<div id="ttR_noWrap" style="display:none">' +
      '<div class="field"><label for="ttR_reason">Why not? <span class="req">*</span></label><input type="text" id="ttR_reason" maxlength="300"></div>' +
      '<div class="field"><label for="ttR_makeup">Makeup date <span class="req">*</span></label><input type="date" id="ttR_makeup"></div></div>' +
      '<div class="field"><label for="ttR_covered">What was covered <span class="req">*</span></label><textarea id="ttR_covered" maxlength="1000"></textarea></div>' +
      '<div class="field"><label>What they nailed (tap all that apply)</label><div class="tt-taps" data-kind="good">' +
      TT_NAILED.map(function (t) { return '<label><input type="checkbox" name="ttR_nailed" value="' + t + '">' + t + "</label>"; }).join("") + "</div></div>" +
      '<div class="field"><label>Still shaky (tap all that apply)</label><div class="tt-taps" data-kind="bad">' +
      TT_SHAKY.map(function (t) { return '<label><input type="checkbox" name="ttR_shaky" value="' + t + '">' + t + "</label>"; }).join("") + "</div></div>" +
      '<div class="field"><label>Photo of the work</label><label class="upload-btn" for="ttR_photo">📷 Add a photo</label>' +
      '<input type="file" id="ttR_photo" accept="image/*" style="display:none"><img id="ttR_photoPrev" class="tt-photo-thumb" style="display:none" alt=""></div>' +
      '<div class="field"><label>Score this week <span class="req">*</span></label><div class="rate-scale tt-stars">' +
      [1, 2, 3, 4, 5].map(function (n) { return '<label><input type="radio" name="ttR_skill" value="' + n + '">★</label>'; }).join("") + "</div>" +
      '<div class="rate-legend">1 star = just starting · 5 stars = ready to teach it</div></div>' +
      '<div class="field"><label for="ttR_practice">Practice for next week <span class="req">*</span></label><textarea id="ttR_practice" maxlength="1000"></textarea></div>' +
      '<div class="field"><label>Next step <span class="req">*</span></label><div class="tt-taps" data-kind="next">' +
      TT_NEXTSTEPS.map(function (t) { return '<label><input type="radio" name="ttR_next" value="' + t + '">' + t + "</label>"; }).join("") + "</div></div>" +
      '<div class="error-note" id="ttR_error"></div>' +
      '<button type="button" class="submit" id="ttRecapSubmit" style="width:100%">Submit Recap</button></div>';

    // Watch-first videos (Dec 3, 2026): one link per skill, set once.
    h += '<div class="group"><h3>🎬 Watch-first videos</h3>' +
      '<p class="hint">One video per skill — trainees watch it before the session. Paste a YouTube link once; it sticks to that skill for everyone.</p>' +
      '<div class="field"><label for="ttV_cat">Skill</label><select id="ttV_cat">' + ttOptions(TT_CATEGORIES) + "</select></div>" +
      '<div class="field"><label for="ttV_url">Video link</label><input type="url" id="ttV_url" placeholder="https://youtube.com/…" maxlength="500"></div>' +
      '<button type="button" class="submit" id="ttVideoSave" style="width:100%">Save video</button>' +
      '<div style="margin-top:10px">' + ttVideoListHtml() + "</div></div>";

    // Training requests inbox (Dec 3, 2026): "I want to learn" asks land here.
    var openReqs = ttAll("requests").filter(function (e) { return !e.done; }).slice().reverse();
    if (openReqs.length) {
      h += '<div class="group"><h3>📥 Training requests</h3>';
      openReqs.forEach(function (e) {
        h += '<label class="tt-check"><input type="checkbox" data-ttreqdone="' + e.id + '">' +
          '<span class="tt-check-label">' + escapeHtml(e.barber) + " — " + escapeHtml(e.category) +
          (e.note ? '<span style="display:block;font-weight:400;color:var(--muted);font-size:13px">' + escapeHtml(e.note) + "</span>" : "") + "</span></label>";
      });
      h += '<p class="hint">Tick one off once it\'s covered in a session.</p></div>';
    }

    var mine = ttAssignedRows("dario", tab);
    if (mine) h += '<div class="group"><h3>📌 Assigned to you — Week ' + tab + "</h3>" + mine + "</div>";
    return h;
  }
  function ttRecapEntryHtml(e) {
    return '<div class="tt-entry"><div class="tt-entry-head">' + escapeHtml(e.trainee) + " — " + escapeHtml(e.category) + "</div>" +
      '<div class="tt-entry-sub">Week ' + e.week + " · Session " + (e.done === "Yes" ? "done" : "NOT done") +
      (e.done === "No" ? " · " + escapeHtml(e.reason || "") + " · makeup " + escapeHtml(e.makeup || "") : "") +
      " · Skill " + escapeHtml(e.skill) + "/5" +
      (e.moveOn ? " · " + (e.moveOn === "moveon" ? "Ready to move on" : "Repeat category") : "") + "</div>" +
      '<div style="margin-top:4px">Covered: ' + escapeHtml(e.covered) + "</div>" +
      (e.nailed ? '<div>✅ Nailed: ' + escapeHtml(e.nailed) + "</div>" : "") +
      (e.shaky ? '<div>⚠️ Shaky: ' + escapeHtml(e.shaky) + "</div>" : "") +
      '<div>Practice: ' + escapeHtml(e.practice) + "</div>" +
      (e.nextStep ? '<div>Next step: ' + escapeHtml(e.nextStep) + "</div>" : "") +
      (e.photoUrl ? '<div style="margin-top:4px"><a href="' + escapeHtml(e.photoUrl) + '" target="_blank" rel="noopener" style="color:var(--gold);font-weight:700">📷 Photo of the work</a></div>' : "") +
      (e.photo ? '<img class="tt-photo-thumb" src="' + e.photo + '" alt="Recap photo">' : "") +
      "</div>";
  }
  function ttSubmitRecap() {
    var body = $("#ttBody");
    var trainee = $("#ttR_trainee").value, category = $("#ttR_category").value;
    var week = parseInt($("#ttR_week").value, 10);
    var done = ttRadioVal(body, "ttR_done");
    var reason = String(($("#ttR_reason") || {}).value || "").trim();
    var makeup = ($("#ttR_makeup") || {}).value || "";
    var covered = String($("#ttR_covered").value || "").trim();
    var skill = ttRadioVal(body, "ttR_skill");
    var practice = String($("#ttR_practice").value || "").trim();
    var nextStep = ttRadioVal(body, "ttR_next");
    var nailed = ttChipVals(body, "ttR_nailed");
    var shaky = ttChipVals(body, "ttR_shaky");
    var moveOn = nextStep === "Ready for sign-off" ? "moveon" : nextStep === "Repeat category" ? "repeat" : "";
    if (!done) { ttErr("ttR_error", "Was the session done? Pick Yes or No."); return; }
    if (done === "No" && (!reason || !makeup)) { ttErr("ttR_error", "If the session didn't happen, add the reason and a makeup date."); return; }
    if (!covered) { ttErr("ttR_error", "Add what was covered."); return; }
    if (!skill) { ttErr("ttR_error", "Pick the skill level (1–5)."); return; }
    if (!practice) { ttErr("ttR_error", "Add the practice for next week."); return; }
    if (!nextStep) { ttErr("ttR_error", "Pick the next step."); return; }
    var entry = {
      id: uuid(), person: "dario", by: session ? session.name : "", at: Date.now(),
      weekKey: ttMonthKey() + "-W" + week, week: week,
      trainee: trainee, category: category, done: done, reason: reason, makeup: makeup,
      covered: covered, skill: skill, practice: practice, moveOn: moveOn || "",
      nailed: nailed, shaky: shaky, nextStep: nextStep, photo: ttRecapPhoto || "", photoUrl: ""
    };
    ttRecapPhoto = "";
    ttSaveEntry("recaps", entry);
    ttFlash = "✅ Recap saved for " + trainee + " — thank you!";
    ttWeek = week; ttFormDirty = false;
    ttRender();
  }

  // ---- Juan -------------------------------------------------------------------
  function ttRenderJuan(tab) {
    var wk = ttWeekKey(tab), h = "";
    h += '<div class="group"><h3>📦 Tuesday List</h3>' +
      '<p class="hint">Your regular Miami / Edgewater check-in — same as always, nothing changed.</p>' +
      '<button type="button" class="submit" id="ttGoEdgewater" style="width:100%">Open Edgewater Check-in</button>' +
      '<p class="hint" style="margin-top:8px">Due Tuesday.</p></div>';

    h += ttDutyGroup("juan", TT_DUTIES_JUAN, tab);

    var entries = ttAll("growth").filter(function (e) { return e.weekKey === wk; });
    var cls = ttClassify(entries.length >= 2, tab, ttDue(tab, 6, 23, 59));
    h += '<div class="group"><h3>📈 Barber Growth Plan — Week ' + tab + "</h3>" +
      '<p class="hint">1-on-1 with 2–3 barbers each week, ONE number each. One entry per barber.</p>' +
      '<p style="margin:4px 0 12px"><b>' + entries.length + "</b> entered this week" +
      (entries.length >= 2 ? ttStatusTag("done") : ttStatusTag(cls, "Due Sunday")) + "</p>";
    entries.forEach(function (e) { h += ttGrowthEntryHtml(e); });

    h += '<div class="field"><label for="ttG_barber">Barber name <span class="req">*</span></label><select id="ttG_barber">' + ttOptions(TT_BARBERS) + "</select></div>" +
      '<div class="field"><label for="ttG_number">Number we\'re working on <span class="req">*</span></label><select id="ttG_number">' + ttOptions(TT_NUMBERS) + "</select></div>" +
      '<div class="two-col"><div class="field"><label for="ttG_last">Last week\'s number</label><input type="text" id="ttG_last" inputmode="decimal" maxlength="20" placeholder="e.g. 35% or 120"></div>' +
      '<div class="field"><label for="ttG_this">This week\'s number <span class="req">*</span></label><input type="text" id="ttG_this" inputmode="decimal" maxlength="20" placeholder="e.g. 38% or 132"></div></div>' +
      '<div class="field"><label>Hit last week\'s goal?</label><div class="yesno">' +
      '<label><input type="radio" name="ttG_hit" value="Yes">Yes</label>' +
      '<label><input type="radio" name="ttG_hit" value="No">No</label></div></div>' +
      '<div class="field"><label for="ttG_action">One action this week <span class="req">*</span></label><textarea id="ttG_action" maxlength="1000"></textarea></div>' +
      '<div class="field"><label for="ttG_goal">Goal for next week (number) <span class="req">*</span></label><input type="text" id="ttG_goal" inputmode="decimal" maxlength="20" placeholder="e.g. 40% or 140"></div>' +
      '<div class="error-note" id="ttG_error"></div>' +
      '<button type="button" class="submit" id="ttGrowthSubmit" style="width:100%">Save Growth Entry</button></div>';

    var mine = ttAssignedRows("juan", tab);
    if (mine) h += '<div class="group"><h3>📌 Assigned to you — Week ' + tab + "</h3>" + mine + "</div>";
    return h;
  }
  function ttGrowthEntryHtml(e) {
    return '<div class="tt-entry"><div class="tt-entry-head">' + escapeHtml(e.barber) + " — " + escapeHtml(e.number) + "</div>" +
      '<div class="tt-entry-sub">Last week ' + escapeHtml(e.lastWeek || "—") + " → this week <b>" + escapeHtml(e.thisWeek) + "</b>" +
      (e.hitGoal ? " · Goal hit: " + e.hitGoal : "") + " · Next goal: " + escapeHtml(e.goalNext) + "</div>" +
      '<div style="margin-top:4px">Action: ' + escapeHtml(e.action) + "</div></div>";
  }
  function ttSubmitGrowth() {
    var body = $("#ttBody");
    var barber = $("#ttG_barber").value, number = $("#ttG_number").value;
    var lastWeek = String($("#ttG_last").value || "").trim();
    var thisWeek = String($("#ttG_this").value || "").trim();
    var hit = ttRadioVal(body, "ttG_hit");
    var action = String($("#ttG_action").value || "").trim();
    var goal = String($("#ttG_goal").value || "").trim();
    if (!thisWeek) { ttErr("ttG_error", "Add this week's number."); return; }
    if (!action) { ttErr("ttG_error", "Add the one action for this week."); return; }
    if (!goal) { ttErr("ttG_error", "Add the goal for next week."); return; }
    var entry = {
      id: uuid(), person: "juan", by: session ? session.name : "", at: Date.now(),
      weekKey: ttWeekKey(ttWeek), week: ttWeek,
      barber: barber, number: number, lastWeek: lastWeek, thisWeek: thisWeek,
      hitGoal: hit, action: action, goalNext: goal
    };
    ttSaveEntry("growth", entry);
    ttFlash = "✅ Growth entry saved for " + barber + " — thank you!";
    ttFormDirty = false;
    ttRender();
  }

  // ---- Krystal (reading check-in ONLY) -----------------------------------------
  function ttRenderKrystal(tab) {
    var wk = ttWeekKey(tab), h = "";
    var mine = ttAll("reading").filter(function (e) { return e.weekKey === wk; });
    var done = mine.length > 0;
    var cls = ttClassify(done, tab, ttDue(tab, 6, 23, 59));
    h += '<div class="group"><h3>📖 Weekly Reading Check-in — Week ' + tab + "</h3>" +
      '<p style="margin:2px 0 4px"><b>' + escapeHtml(TT_BOOK) + "</b></p>" +
      '<p class="hint">One chapter a week. Due <b>Sunday</b>.</p>' +
      '<p style="margin:4px 0 12px">Status: ' + ttStatusTag(cls, "Due Sunday") + "</p>";
    if (done) {
      var e = mine[mine.length - 1];
      h += '<div class="tt-entry"><div class="tt-entry-head">Chapter ' + escapeHtml(e.chapter) + " ✅</div>" +
        '<div style="margin-top:4px">What I\'ll apply: ' + escapeHtml(e.apply) + "</div></div>" +
        '<p class="hint">Done for this week — nice work. See you next week.</p>';
    } else {
      h += '<div class="field"><label for="ttK_chapter">Chapter # <span class="req">*</span></label><input type="number" id="ttK_chapter" inputmode="numeric" min="1" max="99"></div>' +
        '<div class="field"><label for="ttK_apply">One sentence — what will you apply this week? <span class="req">*</span></label><textarea id="ttK_apply" maxlength="600"></textarea></div>' +
        '<div class="error-note" id="ttK_error"></div>' +
        '<button type="button" class="submit" id="ttReadSubmit" style="width:100%">Submit Check-in</button>';
    }
    h += "</div>";
    return h;
  }
  function ttSubmitReading() {
    var chapter = String($("#ttK_chapter").value || "").trim();
    var apply = String($("#ttK_apply").value || "").trim();
    if (!chapter) { ttErr("ttK_error", "Add the chapter number."); return; }
    if (!apply) { ttErr("ttK_error", "Add one sentence on what you'll apply."); return; }
    var entry = {
      id: uuid(), person: "krystal", by: session ? session.name : "", at: Date.now(),
      weekKey: ttWeekKey(ttWeek), week: ttWeek, book: TT_BOOK, chapter: chapter, apply: apply
    };
    ttSaveEntry("reading", entry);
    ttFlash = "✅ Reading check-in saved — thank you!";
    ttFormDirty = false;
    ttRender();
  }

  // ---- Barbers view -------------------------------------------------------------
  function ttRenderBarbers() {
    var growth = ttAll("growth"), recaps = ttAll("recaps"), flags = ttFlags(), h = "";
    h += '<div class="group"><h3>💈 Barbers</h3><p class="hint">Growth history from Juan\'s weekly 1-on-1s, and training sessions from Dario\'s recaps. Newest first.</p></div>';
    h += '<div class="group"><h3>🎓 Request training</h3>' +
      '<p class="hint">A barber wants to learn something? Put it here — it lands on Dario\'s page.</p>' +
      '<div class="field"><label for="ttQ_barber">Barber</label><select id="ttQ_barber">' + ttOptions(TT_BARBERS) + "</select></div>" +
      '<div class="field"><label for="ttQ_cat">Skill</label><select id="ttQ_cat">' + ttOptions(TT_CATEGORIES) + "</select></div>" +
      '<div class="field"><label for="ttQ_note">Note (optional)</label><input type="text" id="ttQ_note" maxlength="300" placeholder="Anything Dario should know…"></div>' +
      '<div class="error-note" id="ttQ_error"></div>' +
      '<button type="button" class="submit" id="ttReqSubmit" style="width:100%">Send request to Dario</button></div>';
    TT_BARBERS.forEach(function (b) {
      var ge = growth.filter(function (e) { return e.barber === b; }).slice().reverse();
      var te = recaps.filter(function (e) { return e.trainee === b; }).slice().reverse();
      var flagged = flags.some(function (f) { return f.barber === b; });
      h += '<div class="group"><h3>' + escapeHtml(b) + (flagged ? '<span class="tt-late">⚑ Flagged for training</span>' : "") + "</h3>";
      h += ttLadderHtml(b);
      ttAll("requests").filter(function (e) { return e.barber === b && !e.done; }).forEach(function (e) {
        h += '<div class="tt-entry"><div class="tt-entry-head">🎓 Requested: ' + escapeHtml(e.category) + '</div>' +
          (e.note ? '<div style="margin-top:2px">' + escapeHtml(e.note) + "</div>" : "") + "</div>";
      });
      if (!ge.length && !te.length) h += '<p class="hint">No entries yet.</p>';
      ge.forEach(function (e) {
        h += '<div class="tt-entry"><div class="tt-entry-head">' + escapeHtml(e.number) + ": " + escapeHtml(e.lastWeek || "—") + " → " + escapeHtml(e.thisWeek) + "</div>" +
          '<div class="tt-entry-sub">' + escapeHtml(e.weekKey) + (e.hitGoal ? " · Goal hit: " + e.hitGoal : "") + " · Next goal: " + escapeHtml(e.goalNext) + "</div>" +
          '<div style="margin-top:4px">Action: ' + escapeHtml(e.action) + "</div></div>";
      });
      te.forEach(function (e) {
        h += '<div class="tt-entry"><div class="tt-entry-head">🎓 ' + escapeHtml(e.category) + "</div>" +
          '<div class="tt-entry-sub">' + escapeHtml(e.weekKey) + " · Week " + e.week + " · Session " + (e.done === "Yes" ? "done" : "NOT done") + " · Skill " + escapeHtml(e.skill) + "/5</div></div>";
      });
      h += "</div>";
    });
    return h;
  }


  // =========================================================================
  // LEARNING (added Dec 4, 2026 — The Barbers University courses)
  // -------------------------------------------------------------------------
  // Post-login menu destination for every person (Dario / Juan / Krystal):
  // courses with tap-to-open lesson cards, a hands-on practice, and a timed
  // 5-question quiz (pass = 4 of 5). Progress saves per person — local
  // mirror + the Learn.gs backend (actions learnsave / learnwant /
  // learnread) — and Nicole's admin page shows everyone's progress and
  // learn-next lines (loadLearnBox, by the Team Logins box).
  // BRANDING RULE (Nicole, Dec 4, 2026): learning is GENERIC teaching under
  // The Barbers University — no shop name anywhere in these pages.
  // =========================================================================
  var LN = (function () {
    var R = null;              // module root element (#lnRoot)
    var PERSON = "";           // slug: juan | dario | krystal
    var DISPLAY = "";          // display name for the header
    var STORE = { c: {}, wants: [] };
    var CUR = null;            // current course
    var curWeek = null;
    var READ = {}, PRAC = {};
    var Q = null;
    var onExit = function () {};

    var COURSES = [
      { id: "meetings", no: 1, title: "How to Conduct a Meeting",
        tag: '<div class="circle"><b>bulletin</b> → <b>meeting</b> → <b>practice</b> → <b>check</b></div>',
        close: "Run the circle every month and the shop runs itself a little more each time.",
        weeks: [
{ n:1, title:"The Shape of a Good Meeting",
  intro:"Our meeting is monthly, and it runs like family, not corporate. Here’s the rhythm:",
  cards:[
   ["Announce it early","the meeting update goes out the 4th week, so everybody plans it in their calendars."],
   ["Block the time","the last 30 minutes before closing are blocked, so the meeting can start."],
   ["Order the food","we eat together. Family style."],
   ["Build your talk list from the numbers","who’s not upselling, whose services are low. That tells you what the meeting needs to teach."],
   ["Keep a bulletin all month","every error, every small thing, written down as it happens. By meeting day, your agenda is already built."],
   ["See it work:","your bulletin says “Manny — 2 upsells all month.” That becomes a meeting topic: how we offer a product at the chair. The number found the topic — nobody got called out."],
   ["Teach the topic, never the person.","In the group, you teach the skill. If one barber needs a correction, that’s a one-on-one — after the meeting. That’s how it stays family."],
   ["Close the loop.","Everybody leaves with one thing to practice. And the next meeting opens by checking last month’s practice — before anything new."]
  ],
  quiz:[
   {q:"When does the meeting update go out?",opts:["The day before the meeting","The 4th week of the month","The morning of the meeting","It doesn’t — people just show up"],a:1,why:"The meeting update goes out the 4th week, so everybody plans it in their calendars.",reopen:["Announce it early"]},
   {q:"What goes on the bulletin?",opts:["Only the schedule","Small things and errors, written down as they happen all month","Client complaints only","Inventory counts"],a:1,why:"Every error, every small thing, written down as it happens.",reopen:["Keep a bulletin all month"]},
   {q:"Manny had 2 upsells all month. In the meeting, you…",opts:["Call him out so he learns","Skip it — it’s awkward","Teach the whole group how to offer a product at the chair — his talk is one-on-one, after","Take upsells off his station"],a:2,why:"Teach the topic, never the person. The number found the topic — nobody got called out.",reopen:["See it work:","Teach the topic, never the person."]},
   {q:"What does everybody leave the meeting with?",opts:["A warning","One thing to practice before the next meeting","A new schedule","Nothing — the food was the point"],a:1,why:"Everybody leaves with one thing to practice.",reopen:["Close the loop."]},
   {q:"How does the NEXT meeting open?",opts:["With brand-new topics","By checking what everybody practiced from last month","With the food order","It doesn’t matter, meetings are separate"],a:1,why:"The next meeting opens by checking last month’s practice — before anything new.",reopen:["Close the loop."]}
  ],
  recap:["The meeting is monthly, and it runs like family, not corporate.","Keep a bulletin all month, and build the talk list from the numbers.","Teach the topic in the group. If one barber needs a correction, that’s one-on-one after the meeting.","Everybody leaves with one thing to practice. The next meeting checks that first, before anything new."],
  lineLabel:"Your meeting topic"
},
{ n:2, title:"Building the Bulletin",
  intro:"Week 1 gave you the rhythm. This is the habit that makes it work: the bulletin is built all month — never the night before. It has two sources:",
  cards:[
   ["The numbers.","Every week, glance at each barber: products sold, services, rebooks, average ticket. Low once is a bad week. Low two or three weeks in a row is a pattern — and a pattern is a meeting topic."],
   ["What you see.","A late open. A station left dirty. A client who waited. Write it down the same day — memory lies by Friday, the bulletin doesn’t."],
   ["Write facts, not feelings.","“Tue 12th — Javier, 0 products, 3rd week in a row” is a fact, and it becomes a topic. “Javier doesn’t try” is a feeling, and it becomes a fight."],
   ["The bulletin is private.","It’s your prep, not a wall of shame. Names live in your notes — the meeting gets the topic, never the person."],
   ["Five minutes a week.","Same time every week: check the numbers, add your lines. When meeting week comes, your agenda is already there — you just pick the top 2 or 3 patterns."]
  ],
  quiz:[
   {q:"When is the bulletin built?",opts:["The night before the meeting","All month, as things happen","Only when something goes wrong","At the meeting itself"],a:1,why:"The bulletin is built all month — never the night before.",reopen:["the intro","Five minutes a week."]},
   {q:"A barber’s product sales are low ONE week. You…",opts:["Confront him right away","Note it and watch — low two or three weeks in a row is the pattern that becomes a topic","Ignore numbers completely","Put it on the group chat"],a:1,why:"Low once is a bad week. Low two or three weeks in a row is a pattern — and a pattern is a meeting topic.",reopen:["The numbers."]},
   {q:"Which bulletin line is written the right way?",opts:["“Javier doesn’t try anymore”","“Tue 12th — Javier, 0 products, 3rd week in a row”","“Javier was bad again”","“Products?? Javier??”"],a:1,why:"Write facts, not feelings. A fact becomes a topic. A feeling becomes a fight.",reopen:["Write facts, not feelings."]},
   {q:"A client waits 15 minutes because a station wasn’t ready. When does it go on the bulletin?",opts:["At the end of the month, if you remember it","Never — it’s too small","The same day, one line, with the date","Only if the client complains"],a:2,why:"Write it down the same day — memory lies by Friday, the bulletin doesn’t.",reopen:["What you see."]},
   {q:"Meeting week arrives. Your agenda comes from…",opts:["Whatever you can think of that morning","The top 2 or 3 patterns on your bulletin","The owner’s last text message","Last month’s agenda, repeated"],a:1,why:"Five minutes a week, same time every week. When meeting week comes, your agenda is already there — you just pick the top 2 or 3 patterns.",reopen:["Five minutes a week."]}
  ],
  recap:["The bulletin is built all month, never the night before.","Write facts, not feelings, the same day they happen.","The bulletin is private. The meeting gets the topic, never the person.","Five minutes a week, and by meeting week your agenda is already there."],
  lineLabel:null
},
{ n:3, title:"Running the Meeting",
  intro:"The meeting is set, the food is ordered, your topics are picked. Here’s how the night runs:",
  cards:[
   ["Eat first.","The first minutes are family — plates down, people settle. Business starts when the food does its job."],
   ["Open with wins, then the check.","Best numbers, a great review, somebody who leveled up. Then last month’s practice: who did theirs?"],
   ["One topic at a time.","Teach it, don’t lecture it — ask the group “how do we handle this?” first, then land the standard."],
   ["Park the side stuff.","Schedule fights, personal issues, one person’s problem — “that’s a one-on-one, after.” The clock is short and the food gets cold."],
   ["End out loud.","Before anyone leaves, say the recap: the topics, and who practices what. If it isn’t said out loud, it didn’t land."]
  ],
  quiz:[
   {q:"Everybody sits down. What happens first?",opts:["You open with the biggest problem","You eat — family first, business when people have settled","You read the shop rules out loud","You go straight to the worst number"],a:1,why:"Family first. Once people have settled, business starts when the food does its job.",reopen:["Eat first."]},
   {q:"After the food, the meeting opens with…",opts:["New rules from the owner","The schedule for next month","Wins — then checking last month’s practice","Complaints from clients"],a:2,why:"Open with wins, then the check. Then last month’s practice: who did theirs?",reopen:["Open with wins, then the check."]},
   {q:"Two barbers start arguing about the schedule mid-topic. You…",opts:["Let them finish — it’s healthy","Pick a side","Park it: “that’s a one-on-one, after” — and return to the topic","End the meeting early"],a:2,why:"Park the side stuff. The clock is short and the food gets cold.",reopen:["Park the side stuff."]},
   {q:"Teaching a topic, the best move is…",opts:["Lecture the whole time so nothing is missed","Ask the group how they handle it first, then land the standard","Read your bulletin out loud, word for word","Skip teaching — just assign tasks"],a:1,why:"Teach it, don’t lecture it — ask the group “how do we handle this?” first, then land the standard.",reopen:["One topic at a time."]},
   {q:"The meeting is over when…",opts:["The food is gone","People stop talking","You’ve said the recap out loud — topics, and who practices what","The shop reopens"],a:2,why:"Before anyone leaves, say the recap out loud. If it isn’t said out loud, it didn’t land.",reopen:["End out loud."]}
  ],
  recap:["Eat first. The first minutes are family. Business starts when the food does its job.","Open with wins, then last month’s practice.","One topic at a time — ask the group first, then land the standard.","Park the side stuff for a one-on-one after. End by saying the recap out loud."],
  lineLabel:null
},
{ n:4, title:"Follow-Through",
  intro:"The meeting isn’t over when the meeting ends. What you do in the weeks after is what makes the next one work:",
  cards:[
   ["Write the recap the same night.","Topics covered + who practices what. If it isn’t written, it’s forgotten by Friday."],
   ["Catch them doing it right.","When you see a barber use what he practiced, say so on the spot. What gets noticed gets repeated."],
   ["Not practicing? Ask before you judge.","A private one-on-one, early — maybe he didn’t understand it, maybe something’s in the way. Asking first fixes more than accusing."],
   ["Check the pattern mid-month.","Glance at the numbers: is last month’s topic moving? Note what you see on the new bulletin."],
   ["Didn’t land? It goes back.","A topic that didn’t stick goes back on the bulletin — next month you teach it a different way. Nothing dies, it just comes back around."]
  ],
  afterCards:"That’s the whole circle: bulletin → meeting → practice → check. Run the circle every month and the shop runs itself a little more each time.",
  quiz:[
   {q:"The meeting just ended. That same night, you…",opts:["Relax — it went fine","Write the recap: topics covered + who practices what","Text the owner a complaint","Start next month’s bulletin from scratch"],a:1,why:"Write the recap the same night. If it isn’t written, it’s forgotten by Friday.",reopen:["Write the recap the same night."]},
   {q:"You see a barber doing exactly what he practiced. You…",opts:["Say nothing — it’s his job","Wait for the next meeting to mention it","Say so on the spot — what gets noticed gets repeated","Tell the other barbers to copy him"],a:2,why:"Catch them doing it right. Say so on the spot. What gets noticed gets repeated.",reopen:["Catch them doing it right."]},
   {q:"A barber isn’t practicing his thing. Your first move?",opts:["Call him out at the next meeting","A private one-on-one, early — ask why before you judge","Give up on the topic","Report him to the owner the same day"],a:1,why:"Ask before you judge. A private one-on-one, early. Asking first fixes more than accusing.",reopen:["Not practicing? Ask before you judge."]},
   {q:"Mid-month, what do you do with last month’s topic?",opts:["Forget it — new month, new topics","Check the numbers: is the pattern moving? Note it on the new bulletin","Re-teach it at the chair every day","Wait for the owner to ask"],a:1,why:"Check the pattern mid-month. Glance at the numbers: is last month’s topic moving? Note what you see on the new bulletin.",reopen:["Check the pattern mid-month."]},
   {q:"A topic clearly didn’t land. It…",opts:["Dies — you tried","Goes back on the bulletin, to teach next month a different way","Becomes a rule posted on the wall","Gets blamed on the barber"],a:1,why:"It goes back on the bulletin — next month you teach it a different way. Nothing dies, it just comes back around.",reopen:["Didn’t land? It goes back."]}
  ],
  recap:["Write the recap the same night: topics covered + who practices what.","Catch them doing it right, on the spot.","If someone isn’t practicing, ask first, one-on-one.","Check the pattern mid-month. If a topic didn’t land, it goes back on the bulletin.","That’s the whole circle: bulletin → meeting → practice → check."],
  lineLabel:"Your recap"
}] },
      { id: "pay", no: 2, title: "How Barber Pay Works",
        tag: '<div class="circle"><b>tier</b> → <b>fee</b> → <b>summary</b> → <b>trust</b></div>',
        close: "A barber who understands his pay trusts the shop.",
        weeks: [
{ n:1, title:"How a Barber Gets Paid",
  intro:"A barber who understands his pay trusts the shop. Your job is to explain it, not to decide it.",
  cards:[
   ["The tier is the deal","Every barber has a commission tier: 60% for Juan, Krystal, and Mike; 55% for Agustin and Javier; 50% for Lester, Manny, Manuel, William, Jp, Cristian, and LaDon. Nicole and Dario are 70% at the Studio and 50% at Pinecrest."],
   ["Commission is on services","A barber’s commission is his tier percentage of the service price. Products pay 9%."],
   ["Tips are theirs","A barber keeps 100% of his own tips. Hostesses are hourly and do not get tips."],
   ["The pay week is Monday to Sunday","The week he works is the week he gets paid for."],
   ["Never promise a change","Tiers, rates, and prices are Nicole’s call. You answer pay questions. You never promise a raise, a new tier, or a different split."]
  ],
  quiz:[
   {q:"Agustin’s commission tier is…",opts:["50%","55%","60%","70%"],a:1,why:"55% for Agustin and Javier.",reopen:["The tier is the deal"]},
   {q:"A barber sells a product. He gets…",opts:["50%","9%","60%","Nothing"],a:1,why:"Products pay 9%.",reopen:["Commission is on services"]},
   {q:"A client leaves a $20 tip. Who keeps it?",opts:["The shop splits it","The barber keeps all $20","The hostess","It goes to the next barber"],a:1,why:"A barber keeps 100% of his own tips.",reopen:["Tips are theirs"]},
   {q:"A barber asks you for a raise. You…",opts:["Promise him a new tier","Tell him you’ll think about it and decide","Explain the tier and flag it to Nicole — you don’t decide it","Tell him no"],a:2,why:"Tiers are Nicole’s call. You answer. You never promise a change.",reopen:["Never promise a change"]},
   {q:"The pay week runs…",opts:["Monday to Sunday","Sunday to Saturday","The 1st to the 15th","Whenever the shop feels like it"],a:0,why:"The pay week is Monday to Sunday.",reopen:["The pay week is Monday to Sunday"]}
  ],
  recap:["The tier is the deal: 60%, 55%, or 50% — plus 9% on products.","Tips are theirs, all of them. Hostesses are hourly.","The pay week is Monday to Sunday.","You answer pay questions. You never promise a change."],
  lineLabel:null
},
{ n:2, title:"The Card Fee",
  intro:"When a client pays by card, the card company takes a fee. Every barber will ask about it one day. Here’s the honest answer.",
  cards:[
   ["What the card fee is","A card payment is not the full price in the shop’s pocket — a fee comes out of every card transaction first. Our rate is 2.2% + $0.20 on every card payment — in person, online, or tap to pay. It’s in the contract."],
   ["The split","The shop and the barber split the card fees evenly — half and half — and the fees come out before the commission is split, never after. Added up across a week of different cards, the total runs about 2.3% to 3.6% of sales: on $1,000 in card services that’s $23 to $36 in fees, so the barber’s half is $11.50 to $18. Learn it cold. If a barber asks, that is the answer."],
   ["Cash has no card fee","A cash payment carries no card fee — the split only shows on card payments."],
   ["Ring it right or the math breaks","Every service is charged in Squire the same day, before the client leaves. If a sale isn’t rung, the fee math — and the barber’s pay — is wrong."],
   ["Don’t guess the number","If a barber asks and you don’t know, say so and check the doc. Never invent a percentage."]
  ],
  quiz:[
   {q:"Our card rate is…",opts:["2.2% + $0.20 a transaction, and the shop and the barber split the fees evenly","A flat 5% the barber pays alone","Whatever the front desk decides","Nothing — card and cash cost the same"],a:0,why:"The contract rate is 2.2% + $0.20 on every card payment, the fees are split evenly, and they come out before the commission split.",reopen:["What the card fee is","The split"]},
   {q:"A client pays cash. The card fee is…",opts:["The same as a card payment","Nothing — cash has no card fee","Double","Whatever the barber wants"],a:1,why:"Cash has no card fee. The split only shows on card payments.",reopen:["Cash has no card fee"]},
   {q:"A barber says the card fee took too much. You…",opts:["Argue with him","Check it with him in Squire, against the doc","Ignore it","Change his tier"],a:1,why:"The fee is a fact. Show him, don’t argue it.",reopen:["Don’t guess the number"]},
   {q:"You don’t know the exact split. You…",opts:["Guess a number that sounds right","Say so and check the doc","Make one up so he stops asking","Tell him there is no fee"],a:1,why:"Never invent a percentage. Say so and check the doc.",reopen:["Don’t guess the number"]},
   {q:"Why does every sale have to be rung the same day?",opts:["So the shop looks busy","Because the fee math — and the barber’s pay — is only right if the sale is rung","Because Squire charges extra later","It doesn’t matter"],a:1,why:"Ring it right or the math breaks.",reopen:["Ring it right or the math breaks"]}
  ],
  recap:["Our rate is 2.2% + 20¢ on every card payment. The shop and the barber split the fees evenly — out before the commission split. Across different cards, the week’s total runs 2.3% to 3.6% of sales.","Cash has no card fee.","Every sale is rung the same day, before the client leaves.","If you don’t know the number, say so and check it. Never guess."],
  lineLabel:null
},
{ n:3, title:"Reading the Numbers",
  intro:"The appointment book can lie. The Daily Summary is the truth. Here’s how you read it.",
  cards:[
   ["The Daily Summary is the truth","Before close every day, check the Daily Summary. That is the true record — not just the appointment book."],
   ["Check it before close, every day","No exceptions. A problem found at 8 PM is a problem you can still fix. A problem found tomorrow is a problem you chase."],
   ["Walk-ins count","No appointment does not mean no sale. The sale goes in Squire at the register, under the right barber’s name."],
   ["Unpaid isn’t always a problem","Some clients show “unpaid” in Squire by design — they are prepaid monthly, in advance. David Solomon, Hailee Greenberg, and Nick Olivia: do not chase them. Sean Casey is different — he is charged monthly on the 25th."],
   ["Same-day flag","A failed payment, an appointment not charged, or a cancellation — flag it to Nicole the same day, before close."]
  ],
  quiz:[
   {q:"What is the true record of the day?",opts:["The appointment book","The Daily Summary","The group chat","Your memory"],a:1,why:"The Daily Summary is the truth — not just the appointment book.",reopen:["The Daily Summary is the truth"]},
   {q:"When do you check the Daily Summary?",opts:["Once a week","Before close, every day","Only when something goes wrong","Never — Squire does it"],a:1,why:"Check it before close, every day. A problem found at 8 PM is still fixable.",reopen:["Check it before close, every day"]},
   {q:"A walk-in pays at the register with no appointment. You…",opts:["Let it go — no appointment, no sale","Ring it in Squire under the right barber’s name","Put it under whoever is free","Take the cash and skip Squire"],a:1,why:"Walk-ins count. No appointment does not mean no sale.",reopen:["Walk-ins count"]},
   {q:"David Solomon shows “unpaid” in Squire. You…",opts:["Chase him for payment","Flag it to Nicole","Leave it — he is prepaid monthly by design","Charge him on the spot"],a:2,why:"Prepaid clients show unpaid by design. Do not chase them.",reopen:["Unpaid isn’t always a problem"]},
   {q:"A client’s payment fails at 6 PM. When does Nicole hear about it?",opts:["Tomorrow","Next week","The same day, before close","Never — it’s a small thing"],a:2,why:"A failed payment gets flagged to Nicole the same day, before close.",reopen:["Same-day flag"]}
  ],
  recap:["The Daily Summary is the truth. Check it before close, every day.","Walk-ins count — ring them under the right barber.","Prepaid clients show unpaid by design. Do not chase them.","Failed payment, not charged, cancellation — flag it to Nicole the same day."],
  lineLabel:null
},
{ n:4, title:"Answering Pay Questions",
  intro:"Barbers will ask about their pay. Most of the time they don’t want a fight — they want someone to show them. That’s your job.",
  cards:[
   ["Answer, don’t decide","Explain the tier, the fee, and the week. A change — a raise, a new tier, a different split — is Nicole’s call."],
   ["Show, don’t tell","Open Squire together. Show the service, show the split, show the week. A number he can see beats a number he has to take your word for."],
   ["Keep it private","Pay talk is one-on-one, never in front of the group. A barber’s pay is his business."],
   ["Write it down","If a barber flags a pay problem, note it and pass it to Nicole the same day. A bank-info change goes straight to Nicole immediately, word for word."],
   ["The trust rule","A barber who understands his pay trusts the shop. A barber who doesn’t understand it stops trying."]
  ],
  quiz:[
   {q:"A barber asks about his pay. Your job is to…",opts:["Decide his new tier","Explain it and flag changes to Nicole","Tell him to ask the owner later","Ignore it"],a:1,why:"Answer, don’t decide. A change is Nicole’s call.",reopen:["Answer, don’t decide"]},
   {q:"The best way to answer a pay question is to…",opts:["Tell him from memory","Open Squire together and show him the service and the split","Text him the answer later","Ask another barber"],a:1,why:"Show, don’t tell. A number he can see beats a number he has to take your word for.",reopen:["Show, don’t tell"]},
   {q:"A barber wants to talk about his pay in front of the group. You…",opts:["Let him — it’s open","Take it one-on-one, in private","Answer in front of everyone","Tell him to wait until the meeting"],a:1,why:"Pay talk is one-on-one, never in front of the group.",reopen:["Keep it private"]},
   {q:"A barber gives you new bank details. You…",opts:["File them yourself next week","Pass them to Nicole immediately, word for word","Tell him to email payroll","Change them in Squire yourself"],a:1,why:"A bank-info change goes straight to Nicole immediately, word for word.",reopen:["Write it down"]},
   {q:"Why does a barber need to understand his pay?",opts:["So he stops asking questions","Because a barber who understands his pay trusts the shop","Because it’s a rule","So the shop saves money"],a:1,why:"A barber who understands his pay trusts the shop. A barber who doesn’t stops trying.",reopen:["The trust rule"]}
  ],
  recap:["Answer, don’t decide. Changes are Nicole’s call.","Show, don’t tell — open Squire together.","Pay talk is one-on-one, never in front of the group.","Write pay problems down and pass them to Nicole the same day.","A barber who understands his pay trusts the shop."],
  lineLabel:null
}
]
 }
    ];

    function key() { return "bu_learn_v2_" + PERSON; }
    function load() {
      STORE = { c: {}, wants: [] };
      try { var raw = localStorage.getItem(key()); if (raw) STORE = JSON.parse(raw); } catch (e) {}
      if (!STORE.c) STORE.c = {};
      if (!STORE.wants) STORE.wants = [];
    }
    function save() { try { localStorage.setItem(key(), JSON.stringify(STORE)); } catch (e) {} }
    function CS() {
      if (!STORE.c[CUR.id]) STORE.c[CUR.id] = { passed: {}, best: {}, correct: {}, lines: {} };
      return STORE.c[CUR.id];
    }
    function el(id) { return R ? R.querySelector("#" + id) : null; }
    function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
    function shuffle(arr) { var a = arr.slice(); for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
    function show(id) {
      if (!R) return;
      R.querySelectorAll(".view").forEach(function (v) { v.classList.toggle("on", v.id === id); });
      window.scrollTo(0, 0);
    }
    function post(payload) {
      try {
        if (typeof ttPost === "function") { ttPost(payload); return; }
      } catch (e) {}
      try {
        fetch(ENDPOINT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(Object.assign({ token: session && session.token, submissionId: uuid() }, payload)) }).catch(function () {});
      } catch (e) {}
    }

    // ---------- course map ----------
    function unlocked(n) { return n === 1 || !!CS().passed[n - 1]; }
    function renderMap() {
      var head = el("map-head");
      if (head) head.innerHTML = '<div class="k">LEARNING · COURSE ' + CUR.no + '</div><h2>' + esc(CUR.title) + '</h2>' + (CUR.tag || "");
      var t = el("tiles"); if (!t) return;
      t.innerHTML = "";
      CUR.weeks.forEach(function (w) {
        var chip;
        if (CS().passed[w.n]) chip = '<span class="chip pass">PASSED ✓</span>';
        else if (unlocked(w.n)) chip = '<span class="chip due">OPEN · DUE TUESDAY</span>';
        else chip = '<span class="chip lock">LOCKED · DUE TUESDAY</span>';
        var b = document.createElement("button"); b.className = "card";
        b.innerHTML = '<div class="t">Week ' + w.n + " — " + esc(w.title) + "</div>" + chip;
        b.addEventListener("click", function () {
          if (!unlocked(w.n) && !CS().passed[w.n]) {
            var ln = el("locknote"); if (ln) { ln.style.display = "block"; setTimeout(function () { ln.style.display = "none"; }, 2600); }
            return;
          }
          openWeek(w.n);
        });
        t.appendChild(b);
      });
    }

    // ---------- week view ----------
    function openWeek(n) {
      curWeek = CUR.weeks[n - 1];
      READ = {}; curWeek.cards.forEach(function (c, i) { READ[i] = false; });
      PRAC = {};
      if (CUR.id === "meetings") { ({ 1: ["a", "b"], 2: ["done"], 3: ["done"], 4: ["a", "b"] })[n].forEach(function (k) { PRAC[k] = false; }); }
      else { PRAC = { done: false }; }
      var v = el("v-week");
      var html = '<button class="back" id="wk-back">&larr; COURSE MAP</button>' +
        '<div class="k">LEARNING · COURSE ' + CUR.no + " · WEEK " + n + ' · DUE TUESDAY</div><h2>' + esc(curWeek.title) + "</h2>" +
        '<p class="note" style="color:#D8D2C2;font-size:15px;margin-bottom:16px">' + esc(curWeek.intro) + "</p>" +
        '<div class="progress" id="wk-prog"></div><div id="wk-cards"></div>';
      if (curWeek.afterCards) html += '<p class="note" style="color:#D8D2C2;font-size:15px">' + esc(curWeek.afterCards) + "</p>";
      html += '<div id="wk-practice"></div>' +
        '<button class="bigbtn" id="wk-quiz" disabled>START THE QUIZ</button>' +
        '<p class="note" id="wk-quiz-note">Read every card and finish the practice to unlock the quiz.</p>';
      v.innerHTML = html;
      el("wk-back").addEventListener("click", function () { renderMap(); show("v-map"); });
      renderCards(); renderPractice(); updateQuizGate();
      show("v-week");
    }
    function renderCards() {
      var box = el("wk-cards"); box.innerHTML = "";
      curWeek.cards.forEach(function (c, i) {
        var d = document.createElement("div"); d.className = "scard" + (READ[i] ? " read" : "");
        var sep = (/[.:]$/.test(c[0]) || /^[A-Z“]/.test(c[1])) ? " " : " — ";
        d.innerHTML = '<button class="sh"><span class="st">' + esc(c[0]) + '</span><span class="ck">' + (READ[i] ? "✓" : "") + "</span></button>" +
          '<div class="sb2"><b>' + esc(c[0]) + "</b>" + sep + esc(c[1]) + "</div>";
        d.querySelector(".sh").addEventListener("click", function () {
          d.classList.toggle("open");
          if (!READ[i]) { READ[i] = true; d.classList.add("read"); d.querySelector(".ck").textContent = "✓"; }
          updateProgress(); updateQuizGate();
        });
        box.appendChild(d);
      });
      updateProgress();
    }
    function updateProgress() {
      var total = curWeek.cards.length, done = 0;
      curWeek.cards.forEach(function (c, i) { if (READ[i]) done++; });
      var p = el("wk-prog"); if (p) p.textContent = done + " of " + total + " read";
    }
    function practiceComplete() { return Object.keys(PRAC).every(function (k) { return PRAC[k]; }); }
    function updateQuizGate() {
      var total = curWeek.cards.length, done = 0;
      curWeek.cards.forEach(function (c, i) { if (READ[i]) done++; });
      var btn = el("wk-quiz"); if (!btn) return;
      var ok = (done === total) && practiceComplete();
      btn.disabled = !ok;
      btn.textContent = CS().passed[curWeek.n] ? "START THE QUIZ — BEAT YOUR BEST" : "START THE QUIZ";
      el("wk-quiz-note").style.display = ok ? "none" : "block";
      if (ok) btn.onclick = function () { startQuiz(curWeek.n); };
    }
    function markDone(k) { PRAC[k] = true; updateQuizGate(); }

    // ---------- practice builders ----------
    function orderPractice(cfg) {
      var wrap = document.createElement("div"); wrap.className = "practice";
      var order = shuffle(cfg.items.map(function (_, i) { return i; }));
      if (order.every(function (v, i) { return v === i; })) order.reverse();
      wrap.innerHTML = "<h3>" + esc(cfg.heading) + '</h3><div class="pd">' + esc(cfg.desc) + '</div><div class="olist"></div>' +
        '<button class="bigbtn" style="margin-top:8px">CHECK</button><div class="feedback"></div>';
      var list = wrap.querySelector(".olist"), fb = wrap.querySelector(".feedback");
      function draw() {
        list.innerHTML = "";
        order.forEach(function (itemIdx, pos) {
          var row = document.createElement("div"); row.className = "ocard";
          row.innerHTML = '<div style="flex:1">' + esc(cfg.items[itemIdx]) + '</div><div class="mv"><button data-mv="-1">▲</button><button data-mv="1">▼</button></div>';
          row.querySelectorAll("[data-mv]").forEach(function (b) {
            b.addEventListener("click", function () {
              var np = pos + parseInt(b.dataset.mv, 10);
              if (np < 0 || np >= order.length) return;
              var t = order[pos]; order[pos] = order[np]; order[np] = t;
              draw();
            });
          });
          list.appendChild(row);
        });
      }
      draw();
      wrap.querySelector(".bigbtn").addEventListener("click", function () {
        var res = cfg.judge(order);
        list.querySelectorAll(".ocard").forEach(function (row, pos) { row.classList.add(order[pos] === pos ? "right" : "wrong"); });
        fb.className = "feedback on" + (res.ok ? " good" : "");
        fb.innerHTML = res.ok ? esc(res.msg) : (res.notes || [res.msg]).map(esc).join("<br><br>");
        if (res.ok) markDone(cfg.key);
      });
      return wrap;
    }
    function writePractice(cfg) {
      var wrap = document.createElement("div"); wrap.className = "practice";
      wrap.innerHTML = "<h3>" + esc(cfg.heading) + '</h3><div class="pd">' + esc(cfg.desc) + "</div>" +
        '<textarea rows="2" placeholder="Write one line…"></textarea>' +
        '<button class="bigbtn" style="margin-top:12px">CHECK MY ANSWER</button><div class="feedback"></div>' +
        '<div class="sample">Sample answer: <b></b></div>';
      var ta = wrap.querySelector("textarea"), fb = wrap.querySelector(".feedback"), sm = wrap.querySelector(".sample");
      sm.querySelector("b").textContent = cfg.sample;
      wrap.querySelector(".bigbtn").addEventListener("click", function () {
        var res = cfg.judge(ta.value || "");
        fb.className = "feedback on" + (res.ok ? " good" : "");
        fb.textContent = res.msg;
        if (res.ok) { sm.classList.add("on"); if (cfg.saveTo) { CS().lines[cfg.saveTo] = ta.value.trim(); save(); } markDone(cfg.key); }
      });
      return wrap;
    }
    function sortBinsPractice(cfg) {
      var wrap = document.createElement("div"); wrap.className = "practice";
      wrap.innerHTML = "<h3>" + esc(cfg.heading) + '</h3><div class="pd">' + esc(cfg.desc) + '</div><div class="slist"></div>' +
        '<button class="bigbtn" style="margin-top:8px">CHECK</button><div class="feedback"></div>';
      var list = wrap.querySelector(".slist"), fb = wrap.querySelector(".feedback");
      var picks = {};
      shuffle(cfg.items.map(function (_, i) { return i; })).forEach(function (li) {
        var row = document.createElement("div"); row.className = "sortline"; row.dataset.li = li;
        row.innerHTML = '<div class="sl">' + esc(cfg.items[li].t) + '</div><div class="togs"><button class="tog" data-side="1">' + esc(cfg.bins[0]) + '</button><button class="tog" data-side="0">' + esc(cfg.bins[1]) + "</button></div>";
        row.querySelectorAll(".tog").forEach(function (b) {
          b.addEventListener("click", function () {
            row.querySelectorAll(".tog").forEach(function (x) { x.classList.remove("sel"); });
            b.classList.add("sel"); picks[li] = (b.dataset.side === "1"); row.classList.remove("right", "wrong");
          });
        });
        list.appendChild(row);
      });
      wrap.querySelector(".bigbtn").addEventListener("click", function () {
        var wrongYes = false, wrongNo = false, allRight = true;
        list.querySelectorAll(".sortline").forEach(function (row) {
          var li = parseInt(row.dataset.li, 10), want = cfg.items[li].yes, got = picks[li];
          var ok = (got === want);
          if (!ok) { allRight = false; if (want) wrongYes = true; else wrongNo = true; }
          row.classList.add(ok ? "right" : "wrong");
        });
        fb.className = "feedback on" + (allRight ? " good" : "");
        if (allRight) { fb.textContent = cfg.passMsg; markDone("done"); }
        else {
          var notes = [];
          if (wrongYes) notes.push(cfg.noteYes);
          if (wrongNo) notes.push(cfg.noteNo);
          fb.innerHTML = notes.map(esc).join("<br><br>");
        }
      });
      return wrap;
    }
    function scenarioPractice(cfg) {
      var wrap = document.createElement("div"); wrap.className = "practice";
      wrap.innerHTML = "<h3>" + esc(cfg.heading) + '</h3><div class="pd">' + esc(cfg.desc) + '</div><div class="slist"></div><div class="feedback"></div><div class="feedback" data-recap="1"></div>';
      var list = wrap.querySelector(".slist"), fb = wrap.querySelector(".feedback"), recap = wrap.querySelector("[data-recap]");
      shuffle(cfg.choices.map(function (_, i) { return i; })).forEach(function (ci) {
        var c = cfg.choices[ci];
        var b = document.createElement("button"); b.className = "atile"; b.style.width = "100%"; b.style.marginBottom = "9px"; b.style.minHeight = "0";
        b.innerHTML = '<span class="lab">' + c.k + "</span>" + esc(c.t);
        b.addEventListener("click", function () {
          fb.className = "feedback on" + (c.k === cfg.correct ? " good" : "");
          fb.textContent = c.fb;
          recap.className = "feedback on";
          recap.innerHTML = cfg.choices.filter(function (x) { return x.k !== c.k; }).map(function (x) { return "<b>" + x.k + ". " + esc(x.t) + "</b><br>" + esc(x.fb); }).join("<br><br>");
          if (c.k === cfg.correct) markDone("done");
        });
        list.appendChild(b);
      });
      return wrap;
    }

    // ---------- practices per course ----------
    function renderPractice() {
      var box = el("wk-practice"); box.innerHTML = "";
      if (CUR.id === "meetings") {
        if (curWeek.n === 1) {
          box.appendChild(orderPractice({ key: "a", heading: "Put the month in order",
            desc: "These are the steps across the month. Move them into the order they happen, from the start of the month to the next meeting. Then tap Check.",
            items: ["Keep a bulletin all month. Write every error and small thing as it happens.", "In the 4th week, send the meeting update so everybody puts it on the calendar.", "Before the meeting: block the last 30 minutes before closing, and order the food.", "Everyone leaves with one thing to practice.", "The next meeting opens by checking last month’s practice, before anything new."],
            judge: function (order) {
              if (order.every(function (v, i) { return v === i; })) return { ok: true, msg: "That’s the rhythm. The month builds the meeting. The meeting sets the practice. The next meeting checks it. By meeting day, the bulletin and the numbers have already built your talk list." };
              var notes = [];
              if (order[0] !== 0) notes.push("Start with the bulletin. You write things down all month, long before meeting day.");
              if (order.indexOf(1) !== 1) notes.push("The meeting update goes out the 4th week, after you’ve been keeping the bulletin, so everybody can plan.");
              if (order.indexOf(2) !== 2) notes.push("Before the meeting starts, the last 30 minutes before closing are blocked and the food is ordered.");
              if (order.indexOf(3) !== 3 || order.indexOf(4) !== 4) notes.push("Everyone leaves with one thing to practice. You check that practice at the start of the next meeting, not this one.");
              return { ok: false, notes: notes };
            } }));
          box.appendChild(writePractice({ key: "b", heading: "Write it yourself",
            desc: "The bulletin says: “Manny — 2 upsells all month.” Write the meeting topic you’ll teach the group. One line. Do not use anyone’s name.",
            sample: "How we offer a product at the chair.",
            judge: function (text) {
              var t = text.toLowerCase(), w = text.trim().split(/\s+/).filter(Boolean).length;
              if (w < 4) return { ok: false, msg: "Give it a little more. Write the skill the whole team will practice." };
              if (t.indexOf("manny") >= 0 || t.indexOf("javier") >= 0 || t.indexOf("his upsells") >= 0 || t.indexOf("why he") >= 0) return { ok: false, msg: "Close — but leave the name out. Teach the skill, not the person. Try again." };
              var blame = ["why didn’t", "why didn't", "who isn’t", "who isn't", "who didn’t", "who didn't", "call out", "called out", "his fault", "their fault", "get it together", "only had"];
              for (var i = 0; i < blame.length; i++) if (t.indexOf(blame[i]) >= 0) return { ok: false, msg: "The number found the topic. Write it as something the whole team will practice, not a correction of one person." };
              var skill = ["product", "products", "upsell", "upselling", "offer", "offering", "chair"], has = false;
              skill.forEach(function (s) { if (t.indexOf(s) >= 0) has = true; });
              if (!has) return { ok: false, msg: "Name the skill you’ll teach — for example, how we offer a product at the chair." };
              return { ok: true, msg: "Yes. The number found the topic, and nobody got called out." };
            }, saveTo: 1 }));
        }
        if (curWeek.n === 2) box.appendChild(sortBinsPractice({ heading: "Fact or Feeling",
          desc: "Sort each line into Fact or Feeling. Then tap Check.",
          bins: ["FACT", "FEELING"],
          items: [
            { t: "Tue 12th — Javier, 0 products, 3rd week in a row", yes: true },
            { t: "Manny — 2 upsells all month", yes: true },
            { t: "Tue 12th — a client waited 15 minutes because a station wasn’t ready", yes: true },
            { t: "Mon 8th — station left dirty at close", yes: true },
            { t: "Wed 3rd — late open", yes: true },
            { t: "Javier doesn’t try", yes: false },
            { t: "Javier doesn’t try anymore", yes: false },
            { t: "Javier was bad again", yes: false }
          ],
          passMsg: "Yes. Facts become topics. Feelings become fights. Write the fact, with the date.",
          noteYes: "That’s a fact — a date, a name in your notes, and what happened. It can become a topic.",
          noteNo: "That’s a feeling. “Doesn’t try” or “was bad” becomes a fight. Write what you saw, not what you felt." }));
        if (curWeek.n === 3) box.appendChild(scenarioPractice({ heading: "Mid-topic",
          desc: "Two barbers start arguing about the schedule mid-topic. What do you do?",
          correct: "C",
          choices: [
            { k: "A", t: "Let them finish — it’s healthy.", fb: "Not this one. The clock is short and the food gets cold. Park the side stuff and come back to the topic." },
            { k: "B", t: "Pick a side.", fb: "Not this one. A schedule fight is one person’s problem, not this topic. Don’t take a side in the group." },
            { k: "C", t: "Park it: “that’s a one-on-one, after” — and return to the topic.", fb: "Yes. Schedule fights, personal issues, one person’s problem — “that’s a one-on-one, after.” Then go back to the topic." },
            { k: "D", t: "End the meeting early.", fb: "Not this one. You still have a topic to teach and a recap to say out loud. Park the argument, don’t end the meeting." }
          ] }));
        if (curWeek.n === 4) {
          box.appendChild(orderPractice({ key: "a", heading: "The whole circle",
            desc: "Move these into the order they run, then tap Check.",
            items: ["bulletin", "meeting", "practice", "check"],
            judge: function (order) {
              if (order.every(function (v, i) { return v === i; })) return { ok: true, msg: "That’s the whole circle. Run it every month and the shop runs itself a little more each time." };
              return { ok: false, notes: ["The circle is bulletin → meeting → practice → check. The bulletin builds the meeting. The meeting sets the practice. Then you check. Try again."] };
            } }));
          box.appendChild(writePractice({ key: "b", heading: "Write the recap",
            desc: "The meeting just ended. Write tonight’s recap in one line: the topics, and who practices what.",
            sample: "Topics covered + who practices what.",
            judge: function (text) {
              var t = text.toLowerCase(), w = text.trim().split(/\s+/).filter(Boolean).length;
              if (w < 4) return { ok: false, msg: "Give it a little more. Write the topics, and who practices what." };
              var blame = ["call out", "called out", "his fault", "their fault", "doesn’t try", "doesn't try", "get it together", "manny doesn’t", "javier doesn’t"];
              for (var i = 0; i < blame.length; i++) if (t.indexOf(blame[i]) >= 0) return { ok: false, msg: "The recap is topics and practice, not a correction of one person. Try again." };
              var hasTopic = (t.indexOf("topic") >= 0), hasPrac = (t.indexOf("practice") >= 0 || t.indexOf("practices") >= 0 || t.indexOf("practiced") >= 0 || t.indexOf("practicing") >= 0);
              if (!hasTopic && !hasPrac) return { ok: false, msg: "Name both pieces: the topics you covered, and who practices what." };
              if (hasTopic && !hasPrac) return { ok: false, msg: "You have the topics. Add who practices what." };
              if (!hasTopic && hasPrac) return { ok: false, msg: "You have the practice. Add the topics you covered." };
              return { ok: true, msg: "Yes. If it isn’t written the same night, it’s forgotten by Friday." };
            }, saveTo: 4 }));
        }
        return;
      }
      // ---- pay course practices ----
      if (curWeek.n === 1) box.appendChild(sortBinsPractice({ heading: "Pay or not pay",
        desc: "Sort each line into “He gets paid” or “Not how it works.” Then tap Check.",
        bins: ["He gets paid", "Not how it works"],
        items: [
          { t: "Juan cut 10 heads at 60% — he gets 60% of those services.", yes: true },
          { t: "A client tipped $20 — the barber keeps all $20.", yes: true },
          { t: "A barber sold a product — he gets 9% of that product.", yes: true },
          { t: "A client tipped $20 — the shop keeps half the tip.", yes: false },
          { t: "A barber asks for a higher tier — you promise him 60% on the spot.", yes: false },
          { t: "A barber worked Monday to Sunday — that week is his pay week.", yes: true }
        ],
        passMsg: "Yes. The tier is the deal, tips are theirs, and changes are Nicole’s call.",
        noteYes: "That’s how pay works — the tier, the tips, the week. Check the lesson again.",
        noteNo: "Tips are never split, and you never promise a tier change. That’s Nicole’s call." }));
      if (curWeek.n === 2) box.appendChild(writePractice({ key: "done", heading: "Write it yourself",
        desc: "A barber says: “The card fee took too much.” Write the one line you say back. One line.",
        sample: "Let me check it with you in Squire — the split is in the pay doc.",
        judge: function (text) {
          var t = text.toLowerCase(), w = text.trim().split(/\s+/).filter(Boolean).length;
          if (w < 4) return { ok: false, msg: "Give it a little more. Write what you would actually say." };
          var blame = ["your fault", "shop’s fault", "shop's fault", "stop complaining", "you should know"];
          for (var i = 0; i < blame.length; i++) if (t.indexOf(blame[i]) >= 0) return { ok: false, msg: "That’s not the answer. The fee is a fact, not a fight. Try again." };
          var chk = ["check", "look", "squire", "daily summary", "doc"], has = false;
          chk.forEach(function (s) { if (t.indexOf(s) >= 0) has = true; });
          if (!has) return { ok: false, msg: "Tell him you’ll check it — with him, in Squire." };
          return { ok: true, msg: "Yes. The fee is a fact. Show him, don’t argue it." };
        } }));
      if (curWeek.n === 3) box.appendChild(scenarioPractice({ heading: "A real shop moment",
        desc: "It’s 7:45. Close is 8. The Daily Summary shows one service not charged. What do you do?",
        correct: "B",
        choices: [
          { k: "A", t: "Leave it — you’ll fix it tomorrow.", fb: "Not this one. A problem found tomorrow is a problem you chase. Fix it before close." },
          { k: "B", t: "Charge it in Squire now, then flag it to Nicole if it can’t be charged.", fb: "Yes. The Summary is the truth, and the truth gets fixed before close. If it can’t be charged, Nicole hears about it today." },
          { k: "C", t: "Delete the appointment so the Summary looks clean.", fb: "Not this one. Never make the record look clean by deleting the truth. The Summary is the record." },
          { k: "D", t: "Ask the barber to remember it for next week.", fb: "Not this one. Memory is not a record. It gets charged today or flagged to Nicole today." }
        ] }));
      if (curWeek.n === 4) box.appendChild(writePractice({ key: "done", heading: "Write it yourself",
        desc: "A barber says his pay is wrong. Write the first thing you say to him. One line.",
        sample: "Let’s look at it together in Squire — show me the service.",
        judge: function (text) {
          var t = text.toLowerCase(), w = text.trim().split(/\s+/).filter(Boolean).length;
          if (w < 4) return { ok: false, msg: "Give it a little more. Write what you would actually say." };
          var prom = ["i’ll fix", "i will fix", "i’ll change", "i will change", "i’ll raise", "i’ll sort", "i will sort", "don’t worry, i’ll", "don't worry, i'll"];
          for (var i = 0; i < prom.length; i++) if (t.indexOf(prom[i]) >= 0) return { ok: false, msg: "You answer. You don’t decide. Try again." };
          var tog = ["show", "look", "check", "squire", "together"], has = false;
          tog.forEach(function (s) { if (t.indexOf(s) >= 0) has = true; });
          if (!has) return { ok: false, msg: "Invite him to look at it with you." };
          return { ok: true, msg: "Yes. Show him, don’t tell him." };
        } }));
    }

    // ---------- quiz ----------
    function startQuiz(n) {
      Q = { week: CUR.weeks[n - 1], qi: 0, points: 0, streak: 0, correct: 0, missed: [], timer: null, secs: 20, answered: false };
      renderQ();
      show("v-quiz");
    }
    function renderQ() {
      var v = el("v-quiz"), item = Q.week.quiz[Q.qi];
      var order = shuffle(item.opts.map(function (_, i) { return i; }));
      var labels = ["A", "B", "C", "D"];
      var html = '<div class="k">COURSE ' + CUR.no + " · WEEK " + Q.week.n + " · QUIZ · QUESTION " + (Q.qi + 1) + " OF 5</div>" +
        '<div class="quiztop"><span class="pill">POINTS <b id="q-pts">' + Q.points + "</b></span>" +
        '<span class="pill">STREAK <b id="q-stk">' + Q.streak + "</b></span>" +
        '<span class="pill time">TIME <b id="q-time">20</b></span></div>' +
        '<div class="qtxt">' + esc(item.q) + '</div><div class="atiles">';
      order.forEach(function (oi, pos) {
        html += '<button class="atile" data-oi="' + oi + '"><span class="lab">' + labels[pos] + "</span>" + esc(item.opts[oi]) + "</button>";
      });
      html += '</div><div class="why" id="q-why"></div><button class="bigbtn" id="q-next" style="display:none">CONTINUE</button>';
      v.innerHTML = html;
      Q.answered = false; Q.secs = 20;
      v.querySelectorAll(".atile").forEach(function (tile) {
        tile.addEventListener("click", function () { answer(parseInt(tile.dataset.oi, 10), tile, false); });
      });
      el("q-next").addEventListener("click", function () {
        Q.qi++;
        if (Q.qi < 5) renderQ(); else finishQuiz();
      });
      clearInterval(Q.timer);
      Q.timer = setInterval(function () {
        Q.secs -= 0.2;
        var t = el("q-time");
        if (t) t.textContent = Math.max(0, Math.ceil(Q.secs));
        if (Q.secs <= 0) { clearInterval(Q.timer); answer(-1, null, true); }
      }, 200);
    }
    function answer(oi, tile, timeout) {
      if (Q.answered) return;
      Q.answered = true;
      clearInterval(Q.timer);
      var item = Q.week.quiz[Q.qi], v = el("v-quiz");
      var right = (!timeout && oi === item.a);
      var gained = 0;
      if (right) {
        Q.correct++;
        Q.streak++;
        var speed = Math.min(500, 25 * Math.max(0, Math.ceil(Q.secs)));
        var streakBonus = Q.streak >= 2 ? Math.min(200, (Q.streak - 1) * 50) : 0;
        gained = 500 + speed + streakBonus;
        Q.points += gained;
      } else {
        Q.streak = 0;
        Q.missed.push(Q.qi);
      }
      v.querySelectorAll(".atile").forEach(function (t) {
        if (parseInt(t.dataset.oi, 10) === item.a) t.classList.add("correct");
        else if (t === tile) t.classList.add("picked");
        else t.classList.add("dim");
      });
      el("q-pts").textContent = Q.points;
      el("q-stk").textContent = Q.streak;
      var why = el("q-why");
      why.className = "why on";
      if (timeout) why.innerHTML = "Take your time — here’s why.<br><br>" + esc(item.why);
      else if (right) why.innerHTML = '<span class="pts">+' + gained + " points</span> · streak " + Q.streak + "<br><br>" + esc(item.why);
      else why.innerHTML = "Try again next time.<br><br>" + esc(item.why);
      el("q-next").style.display = "block";
    }
    function finishQuiz() {
      var n = Q.week.n, passed = Q.correct >= 4;
      var prevBest = CS().best[n] || 0;
      var newBest = Math.max(prevBest, Q.points);
      var bestMsg = Q.points >= prevBest ? "New personal best: " + Q.points + "." : "Your best on this week is still " + prevBest + " — you can try again later to beat it.";
      CS().best[n] = newBest;
      if (passed && Q.correct > (CS().correct[n] || 0)) CS().correct[n] = Q.correct;
      save();
      post({ action: "learnsave", course: CUR.id, week: n, passed: passed, correct: Q.correct, points: Q.points, line: CS().lines[n] || "" });
      var v = el("v-finish");
      var html = '<div class="k">LEARNING · WEEK ' + n + "</div><h2>You finished Week " + n + '.</h2>' +
        '<div class="result' + (passed ? "" : " fail") + '"><div class="sc">' + Q.points + "</div>" +
        '<p class="note" style="color:var(--txt);font-size:16px">' + Q.correct + " of 5 correct" + (passed ? " · <b>PASSED</b>" : "") + "</p>" +
        '<p class="note">' + esc(bestMsg) + "</p>";
      if (Q.week.lineLabel && CS().lines[n]) html += '<p class="note" style="color:var(--txt)">' + esc(Q.week.lineLabel) + ": " + esc(CS().lines[n]) + "</p>";
      html += '<div class="recap">' + Q.week.recap.map(esc).join("<br>") + "</div></div>";
      if (passed) {
        html += '<button class="bigbtn" id="f-done">MARK WEEK ' + n + " COMPLETE</button>";
      } else {
        var titles = [];
        Q.missed.forEach(function (mi) { Q.week.quiz[mi].reopen.forEach(function (t) { if (titles.indexOf(t) < 0) titles.push(t); }); });
        html += '<div class="reopen">Reopen these cards, then retake:<br>' + titles.map(function (t) { return "<b>· " + esc(t) + "</b>"; }).join("<br>") + "</div>" +
          '<button class="bigbtn" id="f-done">REVIEW AND RETAKE</button>';
      }
      v.innerHTML = html;
      el("f-done").addEventListener("click", function () {
        if (passed) {
          CS().passed[n] = true; save();
          post({ action: "learnsave", course: CUR.id, week: n, passed: true, correct: CS().correct[n] || Q.correct, points: CS().best[n] || Q.points, line: CS().lines[n] || "" });
          if (n === CUR.weeks.length) { renderComplete(); show("v-complete"); }
          else { renderMap(); show("v-map"); }
        } else {
          openWeek(n);
        }
      });
      show("v-finish");
    }
    function renderComplete() {
      var v = el("v-complete");
      var html = '<div class="k">LEARNING · COURSE ' + CUR.no + "</div><h2>You finished " + esc(CUR.title) + '.</h2>' +
        (CUR.tag ? '<div style="margin-top:14px">' + CUR.tag + "</div>" : "") +
        '<p class="note" style="color:#D8D2C2;font-size:15px">' + esc(CUR.close) + "</p>";
      CUR.weeks.forEach(function (w) {
        html += '<div class="ocard" style="margin-top:10px"><div style="flex:1"><b>Week ' + w.n + " — " + esc(w.title) + '</b><br><span style="color:var(--mut);font-size:13.5px">' + (CS().correct[w.n] || 0) + " of 5 · Passed · best " + (CS().best[w.n] || 0) + ' points</span></div><span class="ck" style="width:26px;height:26px;border-radius:50%;background:var(--gold);color:#050505;display:flex;align-items:center;justify-content:center">✓</span></div>';
      });
      CUR.weeks.forEach(function (w) {
        if (w.lineLabel && CS().lines[w.n]) html += '<p class="note" style="color:var(--txt)">' + esc(w.lineLabel) + ": " + esc(CS().lines[w.n]) + "</p>";
      });
      html += '<button class="bigbtn" id="c-map">BACK TO THE COURSE MAP</button>';
      v.innerHTML = html;
      el("c-map").addEventListener("click", function () { renderMap(); show("v-map"); });
    }

    // ---------- server sync ----------
    function fetchMine() {
      try {
        gatePost({ action: "learnread", token: session && session.token }).then(function (d) {
          if (!d || d.status !== "success" || !d.courses) return;
          Object.keys(d.courses).forEach(function (cid) {
            if (!STORE.c[cid]) STORE.c[cid] = { passed: {}, best: {}, correct: {}, lines: {} };
            var sw = d.courses[cid], lw = STORE.c[cid];
            Object.keys(sw || {}).forEach(function (wn) {
              var s = sw[wn], l = lw[wn] || { passed: false, correct: 0, best: 0, line: "" };
              if (s.passed) l.passed = true;
              l.correct = Math.max(l.correct || 0, s.correct || 0);
              l.best = Math.max(l.best || 0, s.best || 0);
              if (s.line) l.line = s.line;
              lw[wn] = l;
            });
          });
          save();
          var map = el("v-map");
          if (map && map.classList.contains("on")) renderMap();
        }).catch(function () {});
      } catch (e) {}
    }

    // ---------- entry ----------
    function renderInto(rootEl, personSlug, displayName) {
      R = rootEl; PERSON = personSlug || ""; DISPLAY = displayName || "";
      CUR = COURSES[0];
      load();
      R.innerHTML = "<div class=\"view\" id=\"v-courses\">\n  <button class=\"back\" id=\"ln-exit\">&larr; BACK TO MY MENU</button>\n  <div class=\"k\">LEARNING</div><h2>Your courses</h2>\n  <p class=\"note\" style=\"margin-bottom:16px\">Pick a course. One lesson a week, due Tuesdays.</p>\n  <button class=\"card\" data-course=\"meetings\"><div class=\"t\">Course 1 \u2014 How to Conduct a Meeting</div><div class=\"d\">The monthly circle: bulletin \u2192 meeting \u2192 practice \u2192 check.</div><span class=\"chip due\">START HERE</span></button>\n  <button class=\"card\" data-course=\"pay\"><div class=\"t\">Course 2 \u2014 How Barber Pay Works</div><div class=\"d\">The tiers, the card fee, the Daily Summary \u2014 and how to answer pay questions.</div><span class=\"chip due\">OPEN</span></button>\n  <button class=\"card\" data-go=\"v-course2\"><div class=\"t\">Course 3 \u2014 What a Manager Does</div><div class=\"d\">The job itself: what you own every day, every week \u2014 and the lines you don't cross.</div><span class=\"chip lock\">BEING BUILT</span></button>\n</div>\n\n<div class=\"view\" id=\"v-course2\">\n  <button class=\"back\" data-go=\"v-courses\">&larr; COURSES</button>\n  <div class=\"k\">LEARNING \u00b7 COURSE 3</div><h2>What a Manager Does</h2>\n  <p class=\"note\" style=\"color:#D8D2C2;font-size:15px;margin-bottom:16px\">The job itself \u2014 what a manager owns at the shop, and what stays with the owner.</p>\n  <button class=\"card\"><div class=\"t\">Week 1 \u2014 The Job in One Picture</div><div class=\"d\">What you own: the standard, the numbers, the people, the shop. What stays with the owner.</div><span class=\"chip lock\">LOCKED</span></button>\n  <button class=\"card\"><div class=\"t\">Week 2 \u2014 The Daily Rhythm</div><div class=\"d\">Open strong, run the day, close the money: the Daily Summary before close, every service charged the same day.</div><span class=\"chip lock\">LOCKED</span></button>\n  <button class=\"card\"><div class=\"t\">Week 3 \u2014 The Weekly Rhythm</div><div class=\"d\">The check-in, the counts, the 1-on-1s \u2014 and what gets flagged the same day.</div><span class=\"chip lock\">LOCKED</span></button>\n  <button class=\"card\"><div class=\"t\">Week 4 \u2014 The Lines You Don't Cross</div><div class=\"d\">No refunds, discounts, price changes, or pay calls \u2014 and when to escalate, the same day.</div><span class=\"chip lock\">LOCKED</span></button>\n</div>\n\n<div class=\"view\" id=\"v-map\">\n  <button class=\"back\" data-go=\"v-courses\">&larr; COURSES</button>\n  <div id=\"map-head\"></div>\n  <div id=\"tiles\"></div>\n  <p class=\"note\" id=\"locknote\" style=\"display:none\">Pass the week before this one first.</p>\n  <div class=\"practice\" style=\"margin-top:22px\">\n    <h3>What do you want to learn next?</h3>\n    <div class=\"pd\">Tell Nicole what you want to learn after this course \u2014 a skill, a situation, anything. She reads every one.</div>\n    <textarea id=\"want-text\" rows=\"2\" placeholder=\"I want to learn\u2026\"></textarea>\n    <button class=\"bigbtn\" id=\"want-send\" style=\"margin-top:12px\">SEND TO NICOLE</button>\n    <div class=\"feedback\" id=\"want-fb\"></div>\n  </div>\n</div>\n\n<div class=\"view\" id=\"v-week\"></div>\n<div class=\"view\" id=\"v-quiz\"></div>\n<div class=\"view\" id=\"v-finish\"></div>\n<div class=\"view\" id=\"v-complete\"></div>";
      R.querySelectorAll("[data-go]").forEach(function (b) {
        b.addEventListener("click", function () { if (b.dataset.go === "v-map") renderMap(); show(b.dataset.go); });
      });
      R.querySelectorAll("[data-course]").forEach(function (b) {
        b.addEventListener("click", function () {
          var c = COURSES.filter(function (x) { return x.id === b.dataset.course; })[0];
          if (c) { CUR = c; renderMap(); show("v-map"); }
        });
      });
      var exit = el("ln-exit");
      if (exit) exit.addEventListener("click", function () { onExit(); });
      var send = el("want-send");
      if (send) send.addEventListener("click", function () {
        var t = (el("want-text").value || "").trim();
        var fb = el("want-fb");
        fb.className = "feedback on good";
        if (!t) { fb.textContent = "Write a line first — what do you want to learn?"; return; }
        STORE.wants.push({ text: t, at: new Date().toISOString() });
        save();
        post({ action: "learnwant", text: t });
        el("want-text").value = "";
        fb.textContent = "Sent. Nicole will see it on her page.";
      });
      renderMap();
      show("v-courses");
      fetchMine();
    }

    return {
      renderInto: renderInto,
      setExit: function (fn) { onExit = fn || function () {}; },
      courses: COURSES
    };
  })();


  // =========================================================================
  // USERNAME / PASSWORD GATE + TEAM LOGINS ADMIN (Dec 3, 2026)
  // =========================================================================
  function gateShow(view) {
    ["loginView", "signupView", "waitingView", "pinView"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.style.display = (id === view) ? "" : "none";
    });
  }
  function gatePost(payload) {
    return fetch(ENDPOINT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); });
  }
  function gateErr(id, msg) {
    var e = document.getElementById(id);
    if (e) { e.textContent = msg || ""; e.style.display = msg ? "block" : "none"; }
  }
  (function initUserGate() {
    var loginBtn = document.getElementById("loginBtn");
    if (!loginBtn) return;
    function doLogin() {
      var u = String(document.getElementById("loginUser").value || "").trim();
      var pw = document.getElementById("loginPass").value || "";
      gateErr("loginError", "");
      if (!u || !pw) { gateErr("loginError", "Enter your username and password."); return; }
      loginBtn.disabled = true; loginBtn.textContent = "CHECKING…";
      gatePost({ action: "userlogin", username: u, password: pw })
        .then(function (d) {
          loginBtn.disabled = false; loginBtn.textContent = "LOG IN";
          if (d && d.status === "success" && d.token) {
            session = { token: d.token, name: (d.manager || {}).name || "", location: (d.manager || {}).location || "", isAdmin: !!(d.manager || {}).isAdmin };
            saveSession(session);
            $("#gateCard").style.display = "none";
            afterAuth();
          } else if (d && d.error === "pending") {
            gateShow("waitingView");
          } else {
            gateErr("loginError", "That username or password doesn't match. Try again.");
          }
        })
        .catch(function () {
          loginBtn.disabled = false; loginBtn.textContent = "LOG IN";
          gateErr("loginError", "Couldn't reach the server. Check your connection and try again.");
        });
    }
    loginBtn.addEventListener("click", doLogin);
    document.getElementById("loginPass").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
    document.getElementById("toSignup").addEventListener("click", function () { gateShow("signupView"); });
    document.getElementById("toLogin").addEventListener("click", function () { gateShow("loginView"); });
    document.getElementById("toPin").addEventListener("click", function () { gateShow("pinView"); });
    document.getElementById("toLoginFromPin").addEventListener("click", function () { gateShow("loginView"); });
    document.getElementById("waitBack").addEventListener("click", function () { gateShow("loginView"); });

    var pickedPerson = "";
    document.getElementById("signupNames").addEventListener("click", function (e) {
      var b = e.target.closest(".name-chip"); if (!b) return;
      pickedPerson = b.getAttribute("data-person");
      this.querySelectorAll(".name-chip").forEach(function (c) { c.classList.toggle("on", c === b); });
    });
    var signupBtn = document.getElementById("signupBtn");
    signupBtn.addEventListener("click", function () {
      var u = String(document.getElementById("signupUser").value || "").trim();
      var p1 = document.getElementById("signupPass").value || "";
      var p2 = document.getElementById("signupPass2").value || "";
      gateErr("signupError", "");
      if (!pickedPerson) { gateErr("signupError", "Tap your name first."); return; }
      if (u.length < 3) { gateErr("signupError", "Pick a username (at least 3 characters)."); return; }
      if (p1.length < 6) { gateErr("signupError", "Password needs at least 6 characters."); return; }
      if (p1 !== p2) { gateErr("signupError", "The two passwords don't match."); return; }
      signupBtn.disabled = true; signupBtn.textContent = "CREATING…";
      gatePost({ action: "signup", person: pickedPerson, username: u, password: p1 })
        .then(function (d) {
          signupBtn.disabled = false; signupBtn.textContent = "CREATE MY LOGIN";
          if (d && d.ok) { gateShow("waitingView"); return; }
          var map = {
            name_taken: "That name already has a login. If it's yours, just log in — or ask Nicole to reset it.",
            username_taken: "That username is taken — pick another one.",
            short_password: "Password needs at least 6 characters.",
            bad_person: "Tap your name first."
          };
          gateErr("signupError", map[d && d.error] || "Something went wrong. Try again.");
        })
        .catch(function () {
          signupBtn.disabled = false; signupBtn.textContent = "CREATE MY LOGIN";
          gateErr("signupError", "Couldn't reach the server. Check your connection and try again.");
        });
    });
  })();

  // Nicole's Learning box on the Admin Dashboard (Dec 4, 2026): everyone's
  // course progress + learn-next lines, from Learn.gs (action learnread).
  function loadLearnBox() {
    var box = document.getElementById("learnBox");
    if (!box) return;
    if (!session || !/^nicole\b/i.test(String(session.name || ""))) { box.innerHTML = ""; return; }
    gatePost({ action: "learnread", token: session.token })
      .then(function (d) {
        if (!d || d.status !== "success") { box.innerHTML = ""; return; }
        var CNAMES = { meetings: "How to Conduct a Meeting", pay: "How Barber Pay Works" };
        var h = '<div style="font-size:10.5px;letter-spacing:4px;color:var(--gold);margin:22px 0 6px">LEARNING</div>';
        var people = d.people || {};
        var names = Object.keys(people);
        if (!names.length && !(d.wants || []).length) {
          h += '<p style="color:var(--muted);font-size:13px">No learning yet. When the team starts a course, their progress shows up here.</p>';
        }
        names.sort().forEach(function (slug) {
          var label = slug.charAt(0).toUpperCase() + slug.slice(1);
          var courses = people[slug] || {};
          var parts = [];
          Object.keys(CNAMES).forEach(function (cid) {
            var wks = courses[cid] || {};
            var passed = Object.keys(wks).filter(function (wn) { return wks[wn].passed; }).length;
            if (passed || Object.keys(wks).length) parts.push(CNAMES[cid] + ": " + passed + " of 4 weeks passed");
          });
          h += '<div class="urow"><div style="flex:1"><b>' + escapeHtml(label) + '</b> <span style="color:var(--muted);font-size:12.5px">' + escapeHtml(parts.join(" · ") || "hasn’t started") + "</span></div></div>";
          Object.keys(courses).forEach(function (cid) {
            var wks = courses[cid] || {};
            Object.keys(wks).sort().forEach(function (wn) {
              var w = wks[wn];
              if (w.line) h += '<p style="color:var(--muted);font-size:12.5px;margin:2px 0 2px 14px">' + escapeHtml(label) + " · " + escapeHtml(CNAMES[cid] || cid) + " · Week " + wn + " line: “" + escapeHtml(w.line) + "”</p>";
            });
          });
        });
        (d.wants || []).forEach(function (w) {
          var who = String(w.by || "").split(" ")[0] || "Team";
          h += '<p style="font-size:13px;margin:6px 0 0">💡 <b>' + escapeHtml(who) + '</b> wants to learn: ' + escapeHtml(w.text) + "</p>";
        });
        box.innerHTML = h;
      })
      .catch(function () { /* box stays empty until the backend answers */ });
  }
  // Nicole's Team Logins box on the Admin Dashboard.
  function loadTeamUsers() {
    var box = document.getElementById("usersBox");
    if (!box) return;
    if (!session || !/^nicole\b/i.test(String(session.name || ""))) { box.innerHTML = ""; return; }
    gatePost({ action: "ttusers_list", token: session.token })
      .then(function (d) {
        if (!d || !d.ok || !Array.isArray(d.users)) { box.innerHTML = ""; return; }
        var pend = d.users.filter(function (x) { return x.status === "pending"; });
        var appr = d.users.filter(function (x) { return x.status !== "pending"; });
        var h = '<div style="font-size:10.5px;letter-spacing:4px;color:var(--gold);margin:22px 0 6px">TEAM LOGINS</div>';
        if (!d.users.length) h += '<p style="color:var(--muted);font-size:13px">No logins yet. When someone creates one, it shows up here for your approval.</p>';
        pend.forEach(function (x) {
          h += '<div class="urow"><div style="flex:1"><b>' + escapeHtml(x.person) + '</b> <span style="color:var(--muted);font-size:12.5px">· ' + escapeHtml(x.username) + ' · waiting for approval</span></div>' +
            '<button type="button" class="ubtn" data-uact="approve" data-person="' + escapeHtml(x.person) + '">APPROVE</button>' +
            '<button type="button" class="ubtn ghost" data-uact="deny" data-person="' + escapeHtml(x.person) + '">DENY</button></div>';
        });
        appr.forEach(function (x) {
          h += '<div class="urow"><div style="flex:1"><b>' + escapeHtml(x.person) + '</b> <span style="color:var(--muted);font-size:12.5px">· ' + escapeHtml(x.username) + ' · approved</span></div>' +
            '<button type="button" class="ubtn ghost" data-uact="delete" data-person="' + escapeHtml(x.person) + '">REMOVE</button></div>';
        });
        box.innerHTML = h;
        box.querySelectorAll("[data-uact]").forEach(function (b) {
          b.addEventListener("click", function () {
            var act = { approve: "ttusers_approve", deny: "ttusers_deny", delete: "ttusers_delete" }[b.getAttribute("data-uact")];
            b.disabled = true;
            gatePost({ action: act, token: session.token, person: b.getAttribute("data-person") })
              .then(loadTeamUsers).catch(loadTeamUsers);
          });
        });
      })
      .catch(function () { box.innerHTML = ""; });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
