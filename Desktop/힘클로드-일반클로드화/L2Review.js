// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// L3 → L2 다층 검증 (Phase 6, 2026-05-08)
//   L2 직원이 mode-report 의 "어제 원문" 아래 신규 카드에서
//   본인이 owner 인 needs_review·new 항목 확인·응답
//   응답 → 시트 `확인요청로그` 자동 append (변지민 reviewer)
//
// Endpoints:
//   get_pending_confirmations  — 본인 이메일로 어제 brfing 의 확인 필요 항목 받음
//   respond_confirmation       — 응답 → 로그 시트 append
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var L2_LOG_SHEET_NAME = '확인요청로그';

function handleGetPendingConfirmations(data) {
  try {
    var email = String(data.email || '').toLowerCase().trim();
    if (!email) return jsonRes({ ok: false, message: 'email 필수' });

    // 어제 날짜 (KST)
    var now = new Date();
    var yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    var ydStr = Utilities.formatDate(yesterday, 'Asia/Seoul', 'yyyy-MM-dd');

    // brfing JSON read (L1 풀본 — 모든 항목)
    var folder = DriveApp.getFolderById(BRIEFING_FOLDERS.L1);
    var iter = folder.getFilesByName(ydStr + '_브리핑_L1.json');
    if (!iter.hasNext()) {
      return jsonRes({ ok: true, items: [], brfing_date: ydStr, message: '어제 브리핑 없음' });
    }
    var json = JSON.parse(iter.next().getBlob().getDataAsString('UTF-8'));

    // 본인 이메일 owner + needs_review/new 항목 추출
    var pendingItems = (json.projects || []).filter(function(p) {
      if (!p) return false;
      if (p.confirmation_status !== 'needs_review' && p.confirmation_status !== 'new') return false;
      var owners = (p.review_owners || []).map(function(o) { return String(o).toLowerCase(); });
      return owners.indexOf(email) >= 0;
    });

    // 본인이 이미 응답한 항목 제외
    var responded = getRespondedKeys_(email, ydStr);
    var items = pendingItems.filter(function(p) {
      var key = (p.pj_code || '') + '|' + (p.name || '');
      return responded.indexOf(key) < 0;
    }).map(function(p) {
      return {
        pj_code: p.pj_code || '',
        pj_name: p.name || '',
        confirmation_status: p.confirmation_status,
        status: p.status || '',
        담당자: p.담당자 || [],
        부서: p.부서 || [],
        비고: p.비고 || '',
        brfing_date: ydStr
      };
    });

    return jsonRes({ ok: true, items: items, brfing_date: ydStr });
  } catch(err) {
    return jsonRes({ ok: false, message: 'get_pending_confirmations 오류: ' + err.message });
  }
}

function handleRespondConfirmation(data) {
  try {
    var email      = String(data.email || '').toLowerCase().trim();
    var brfingDate = String(data.brfing_date || '').trim();
    var pjCode     = String(data.pj_code || '').trim();
    var pjName     = String(data.pj_name || '').trim();
    var response   = String(data.response || '').trim();  // confirm | different | new | unsure
    var correctedCode = String(data.corrected_pj_code || '').trim();
    var comment    = String(data.comment || '').trim();

    if (!email) return jsonRes({ ok: false, message: 'email 필수' });
    if (!brfingDate) return jsonRes({ ok: false, message: 'brfing_date 필수' });
    if (!pjCode && !pjName) return jsonRes({ ok: false, message: 'pj_code 또는 pj_name 필수' });
    if (['confirm','different','new','unsure'].indexOf(response) < 0) {
      return jsonRes({ ok: false, message: 'response 값 오류 (confirm/different/new/unsure)' });
    }

    var sh = getOrCreateL2LogSheet_();
    var ts = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
    sh.appendRow([
      ts,
      email,
      brfingDate,
      '',  // reporter — 추후 brfing JSON 에서 추출 보강
      pjCode,
      pjName,
      '',  // original_text — 추후 보강
      response,
      correctedCode,
      comment,
      '미처리'
    ]);
    Logger.log('[L2 응답 기록] ' + email + ' / ' + pjCode + ' / ' + response);
    return jsonRes({ ok: true, message: '응답 기록됨' });
  } catch(err) {
    return jsonRes({ ok: false, message: 'respond_confirmation 오류: ' + err.message });
  }
}

function getOrCreateL2LogSheet_() {
  var ss = SpreadsheetApp.openById(SHEETS_ID);
  var sh = ss.getSheetByName(L2_LOG_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(L2_LOG_SHEET_NAME);
    sh.appendRow([
      'timestamp', 'respondent_email', 'brfing_date', 'reporter',
      'pj_code_proposed', 'pj_name_proposed', 'original_text',
      'response', 'corrected_pj_code', 'comment', 'processed'
    ]);
    sh.setFrozenRows(1);
  }
  return sh;
}

// 본인이 이미 응답한 항목 keys (pj_code|pj_name) — get 시 제외 위해
function getRespondedKeys_(email, brfingDate) {
  try {
    var sh = getOrCreateL2LogSheet_();
    var data = sh.getDataRange().getValues();
    var keys = [];
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var rEmail = String(row[1] || '').toLowerCase();
      var rDate = String(row[2] || '');
      if (rEmail === email && rDate === brfingDate) {
        keys.push(String(row[4] || '') + '|' + String(row[5] || ''));
      }
    }
    return keys;
  } catch(e) {
    Logger.log('[getRespondedKeys_] 실패: ' + e.message);
    return [];
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 인명 병합·동명이인 확정 review (2026-05-12)
// 별도 endpoint + 별도 로그 시트.
// 어느 L2 든 먼저 응답하면 그 항목 다른 L2 에서 사라짐 (LockService 으로 atomic).
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var L2_PERSON_LOG_SHEET_NAME = '인명병합로그';

function handleGetPendingPersonReviews(data) {
  try {
    var email = String(data.email || '').toLowerCase().trim();
    if (!email) return jsonRes({ ok: false, message: 'email 필수' });

    var now = new Date();
    var yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    var ydStr = Utilities.formatDate(yesterday, 'Asia/Seoul', 'yyyy-MM-dd');

    var folder = DriveApp.getFolderById(BRIEFING_FOLDERS.L1);
    var iter = folder.getFilesByName(ydStr + '_브리핑_L1.json');
    if (!iter.hasNext()) {
      return jsonRes({ ok: true, items: [], brfing_date: ydStr, message: '어제 브리핑 없음' });
    }
    var json = JSON.parse(iter.next().getBlob().getDataAsString('UTF-8'));

    var pendingItems = (json.people || []).filter(function(p) {
      if (!p) return false;
      if (p.merge_status !== 'needs_merge_review' && p.merge_status !== 'needs_distinct_review') return false;
      var owners = (p.review_owners || []).map(function(o) { return String(o).toLowerCase(); });
      return owners.indexOf(email) >= 0;
    });

    var processedKeys = getProcessedPersonKeys_(ydStr);
    var rememberLookup = buildRememberLookupByStackId_();

    var items = pendingItems.filter(function(p) {
      return processedKeys.indexOf(personReviewKey_(ydStr, p)) < 0;
    }).map(function(p) {
      var kind = p.merge_status === 'needs_merge_review' ? 'merge' : 'distinct';
      // candidate detail = 시트에서 stack_id 별 회사·번호 정보 lookup (L2 가 볼 수 있도록)
      var ids = [];
      if (kind === 'merge' && p.merge_proposal) {
        if (p.merge_proposal.canonical_id) ids.push(p.merge_proposal.canonical_id);
        (p.merge_proposal.duplicate_ids || []).forEach(function(id) { ids.push(id); });
      } else if (kind === 'distinct' && p.distinct_proposal) {
        (p.distinct_proposal.ids || []).forEach(function(id) { ids.push(id); });
      }
      var details = ids.map(function(id) { return rememberLookup[id] || { stack_id: id, name: '(미발견)', company: '', mobile: '', email: '' }; });

      return {
        kind:              kind,
        name_raw:          p.name_raw || '',
        reporter:          p.reporter || '',
        brfing_date:       ydStr,
        merge_proposal:    p.merge_proposal || null,
        distinct_proposal: p.distinct_proposal || null,
        candidates_detail: details
      };
    });

    return jsonRes({ ok: true, items: items, brfing_date: ydStr });
  } catch(err) {
    return jsonRes({ ok: false, message: 'get_pending_person_reviews 오류: ' + err.message });
  }
}

function handleRespondPersonReview(data) {
  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(10000)) {
      return jsonRes({ ok: false, message: '다른 L2 가 처리 중입니다. 잠시 후 다시 시도하세요.' });
    }

    var email      = String(data.email || '').toLowerCase().trim();
    var brfingDate = String(data.brfing_date || '').trim();
    var kind       = String(data.kind || '').trim();     // 'merge' | 'distinct'
    var nameRaw    = String(data.name_raw || '').trim();
    var response   = String(data.response || '').trim(); // 'approve' | 'reject' | 'modify'
    var comment    = String(data.comment || '').trim();
    var mergeProp  = data.merge_proposal && typeof data.merge_proposal === 'object' ? data.merge_proposal : null;
    var distProp   = data.distinct_proposal && typeof data.distinct_proposal === 'object' ? data.distinct_proposal : null;

    if (!email)      return jsonRes({ ok: false, message: 'email 필수' });
    if (!brfingDate) return jsonRes({ ok: false, message: 'brfing_date 필수' });
    if (!nameRaw)    return jsonRes({ ok: false, message: 'name_raw 필수' });
    if (['merge','distinct'].indexOf(kind) < 0) return jsonRes({ ok: false, message: 'kind 오류 (merge|distinct)' });
    if (['approve','reject','modify'].indexOf(response) < 0) return jsonRes({ ok: false, message: 'response 오류 (approve|reject|modify)' });

    // 이미 처리됐는지 재확인 (lock 안에서)
    var processedKeys = getProcessedPersonKeys_(brfingDate);
    var key = personReviewKey_(brfingDate, { name_raw: nameRaw, merge_status: kind === 'merge' ? 'needs_merge_review' : 'needs_distinct_review' });
    if (processedKeys.indexOf(key) >= 0) {
      return jsonRes({ ok: false, message: '이미 다른 L2 가 처리한 항목입니다.' });
    }

    // 시트 update (approve 만)
    var applied = { merge: 0, distinct: 0 };
    if (response === 'approve') {
      if (kind === 'merge' && mergeProp) {
        applied.merge = applyMergeToRememberSheet_(mergeProp, email, comment) || 0;
      } else if (kind === 'distinct' && distProp) {
        applied.distinct = applyDistinctToRememberSheet_(distProp, email) || 0;
      }
    }

    // 로그 시트 append
    var sh = getOrCreatePersonLogSheet_();
    var ts = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
    sh.appendRow([
      ts, email, brfingDate, nameRaw, kind,
      mergeProp ? (mergeProp.canonical_id || '') : '',
      mergeProp ? (mergeProp.duplicate_ids || []).join(',') : '',
      distProp ? (distProp.ids || []).join(',') : '',
      mergeProp ? (mergeProp.transition_note || '') : '',
      response, comment, '처리완료'
    ]);

    Logger.log('[L2 인명 응답] ' + email + ' / ' + kind + ' / ' + nameRaw + ' / ' + response + ' / 적용=' + JSON.stringify(applied));
    return jsonRes({ ok: true, message: '응답 기록됨', applied: applied });
  } catch(err) {
    return jsonRes({ ok: false, message: 'respond_person_review 오류: ' + err.message });
  } finally {
    try { lock.releaseLock(); } catch(e) {}
  }
}

function personReviewKey_(brfingDate, item) {
  return brfingDate + '|' + (item.name_raw || '') + '|' + (item.merge_status || '');
}

function getProcessedPersonKeys_(brfingDate) {
  try {
    var sh = getOrCreatePersonLogSheet_();
    var data = sh.getDataRange().getValues();
    var keys = [];
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var rDate = String(row[2] || '');
      var rName = String(row[3] || '');
      var rKind = String(row[4] || '');
      if (rDate !== brfingDate) continue;
      var status = rKind === 'merge' ? 'needs_merge_review' : (rKind === 'distinct' ? 'needs_distinct_review' : '');
      keys.push(brfingDate + '|' + rName + '|' + status);
    }
    return keys;
  } catch(e) {
    Logger.log('[getProcessedPersonKeys_] 실패: ' + e.message);
    return [];
  }
}

function getOrCreatePersonLogSheet_() {
  var ss = SpreadsheetApp.openById(SHEETS_ID);
  var sh = ss.getSheetByName(L2_PERSON_LOG_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(L2_PERSON_LOG_SHEET_NAME);
    sh.appendRow([
      'timestamp', 'respondent_email', 'brfing_date', 'name_raw', 'kind',
      'canonical_id', 'duplicate_ids', 'distinct_ids',
      'transition_note', 'response', 'comment', 'status'
    ]);
    sh.setFrozenRows(1);
  }
  return sh;
}

// 리멤버 시트에서 stack_id → { stack_id, name, company, mobile, email } 매핑 build
function buildRememberLookupByStackId_() {
  var lookup = {};
  try {
    var sheetId = PropertiesService.getScriptProperties().getProperty('REMEMBER_SHEET_ID');
    if (!sheetId) return lookup;
    var ss = SpreadsheetApp.openById(sheetId);
    var gid = PropertiesService.getScriptProperties().getProperty('REMEMBER_SHEET_GID');
    var sheet = null;
    if (gid) {
      var gidNum = parseInt(gid, 10);
      var sheets = ss.getSheets();
      for (var i = 0; i < sheets.length; i++) { if (sheets[i].getSheetId() === gidNum) { sheet = sheets[i]; break; } }
    }
    if (!sheet) sheet = ss.getSheets()[0];
    var data = sheet.getDataRange().getValues();
    if (data.length < 2) return lookup;
    var headers = data[0].map(function(h) { return String(h || '').trim(); });
    var col = {};
    headers.forEach(function(h, i) { col[h] = i; });
    function get(row, h) { return col[h] !== undefined ? String(row[col[h]] || '').trim() : ''; }
    for (var r = 1; r < data.length; r++) {
      var row = data[r];
      var sid = get(row, 'api_stack_id');
      if (!sid) continue;
      lookup[sid] = {
        stack_id: sid,
        name:     get(row, '이름'),
        company:  get(row, '회사') || get(row, 'api_company_raw'),
        role:     get(row, '직함') || get(row, 'api_role_raw'),
        mobile:   get(row, '휴대폰') || get(row, 'api_mobile_raw'),
        email:    get(row, '메일 주소') || get(row, 'api_email_raw'),
        row_idx:  r + 1   // 1-based row (헤더 포함)
      };
    }
  } catch(e) { Logger.log('[buildRememberLookupByStackId_] 실패: ' + e.message); }
  return lookup;
}

// merge 승인 시 리멤버 시트 update — duplicate 행에 merge_canonical_id / merge_note / merge_status, canonical 행 status='canonical'
function applyMergeToRememberSheet_(mergeProp, reviewerEmail, comment) {
  var canonicalId  = String(mergeProp.canonical_id || '').trim();
  var duplicateIds = Array.isArray(mergeProp.duplicate_ids) ? mergeProp.duplicate_ids.map(String).filter(Boolean) : [];
  var transition   = String(mergeProp.transition_note || '').trim();
  if (!canonicalId || duplicateIds.length === 0) return 0;

  var sheet = _resolveRememberSheet_();
  if (!sheet) throw new Error('리멤버 시트 미발견');
  _ensureMergeColumns_(sheet);

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(1, 1, lastRow, REMEMBER_SHEET_HEADERS.length).getValues();
  var headers = data[0].map(function(h) { return String(h || '').trim(); });
  var col = {};
  headers.forEach(function(h, i) { col[h] = i; });

  var stackCol  = col['api_stack_id'];
  var canonCol  = col['merge_canonical_id'];
  var noteCol   = col['merge_note'];
  var statusCol = col['merge_status'];
  if (stackCol === undefined || canonCol === undefined || statusCol === undefined) {
    throw new Error('리멤버 시트에 merge_* 컬럼 없음. _ensureMergeColumns_ 실행 후 재시도');
  }

  var ts = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var nameReviewer = (reviewerEmail || '').replace(/@.*$/, '');
  var noteText = ts + ' L2 ' + nameReviewer + ' 승인' + (transition ? ' — ' + transition : '') + (comment ? ' [' + comment + ']' : '');

  var updated = 0;
  for (var r = 1; r < data.length; r++) {
    var sid = String(data[r][stackCol] || '').trim();
    if (!sid) continue;
    if (sid === canonicalId) {
      data[r][canonCol]  = canonicalId;
      data[r][statusCol] = 'canonical';
      data[r][noteCol]   = noteText;
      updated++;
    } else if (duplicateIds.indexOf(sid) >= 0) {
      data[r][canonCol]  = canonicalId;
      data[r][statusCol] = 'duplicate_of:' + canonicalId;
      data[r][noteCol]   = noteText;
      updated++;
    }
  }
  if (updated > 0) {
    sheet.getRange(1, 1, data.length, REMEMBER_SHEET_HEADERS.length).setValues(data);
  }
  return updated;
}

// distinct 승인 시 — 각 stack_id 행에 distinct_from_ids 양방향 + merge_status='distinct_confirmed'
function applyDistinctToRememberSheet_(distProp, reviewerEmail) {
  var ids = Array.isArray(distProp.ids) ? distProp.ids.map(String).filter(Boolean) : [];
  if (ids.length < 2) return 0;

  var sheet = _resolveRememberSheet_();
  if (!sheet) throw new Error('리멤버 시트 미발견');
  _ensureMergeColumns_(sheet);

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(1, 1, lastRow, REMEMBER_SHEET_HEADERS.length).getValues();
  var headers = data[0].map(function(h) { return String(h || '').trim(); });
  var col = {};
  headers.forEach(function(h, i) { col[h] = i; });

  var stackCol    = col['api_stack_id'];
  var canonCol    = col['merge_canonical_id'];
  var noteCol     = col['merge_note'];
  var statusCol   = col['merge_status'];
  var distinctCol = col['distinct_from_ids'];
  if (stackCol === undefined || distinctCol === undefined) {
    throw new Error('리멤버 시트에 distinct_from_ids 컬럼 없음');
  }

  var ts = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var nameReviewer = (reviewerEmail || '').replace(/@.*$/, '');
  var noteText = ts + ' L2 ' + nameReviewer + ' 동명이인 확정';

  var updated = 0;
  for (var r = 1; r < data.length; r++) {
    var sid = String(data[r][stackCol] || '').trim();
    if (!sid) continue;
    if (ids.indexOf(sid) < 0) continue;
    var others = ids.filter(function(x) { return x !== sid; });
    var existing = String(data[r][distinctCol] || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
    others.forEach(function(o) { if (existing.indexOf(o) < 0) existing.push(o); });
    data[r][distinctCol] = existing.join(',');
    data[r][statusCol]   = 'distinct_confirmed';
    if (!String(data[r][canonCol] || '').trim()) data[r][canonCol] = sid;
    if (!String(data[r][noteCol]  || '').trim()) data[r][noteCol]  = noteText;
    updated++;
  }
  if (updated > 0) {
    sheet.getRange(1, 1, data.length, REMEMBER_SHEET_HEADERS.length).setValues(data);
  }
  return updated;
}
