// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// SupplementBriefingTrigger.js — 8:50~16:00 누락 영구 자동화 (prod)
//
// 동작: 5분 트리거 → 5개 시점 (10:00/11:30/13:00/15:00/16:00) ±5분 윈도우 매칭 →
//       그 시점에 큐의 오늘 '미처리' row 보강 brfing JSON 으로 변환 +
//       기존 보강 파일 read·append·덮어쓰기 + ScheduleStore append + 큐 마킹
//
// 정상 brfing 트리거 (08:50~) 와 본 보강 트리거 (10:00~16:00) 가 겹치지 않도록
// LockService + Property 캐시 (같은 slot 중복 발화 차단).
//
// 사용자 발송 X — 단지 brfing JSON 갱신만 (챗봇 검색·ScheduleStore 검증용).
// 다음날 정상 brfing 윈도우 (어제 16:00 ~ 오늘 08:50) 가 보강 이후 row 자연 흡수.
//
// 의존: GenerateBriefing.js (callClaudeForJson, loadProjectMaster, BRIEFING_FOLDERS,
//                            filterJsonForLevel, SHEETS_ID)
//       ScheduleStore.js (appendSupplementEntries_)
//
// 1회성 운영 헬퍼도 같이 포함 (test 의 RecoverMissedReports.js 가 root 에 없음):
//   - applyPendingDiscards — 큐 J='폐기예정' → '폐기' 일괄 변환
//   - debugSupplementStatus — 큐 분포·보강 파일 목록 진단
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// 상수 (test 의 RecoverMissedReports.js 의 값 동일)
var SUPPLEMENT_SUFFIX             = '_보강';
var QUEUE_COL_STATUS              = 9;
var QUEUE_STATUS_DONE_SUPPLEMENT  = '완료-보강';
var QUEUE_STATUS_DISCARDED        = '폐기';
var QUEUE_STATUS_DISCARD_PENDING  = '폐기예정';

var SUPPLEMENT_SLOTS = [
  { h: 10, m: 0,  key: '10am'    },
  { h: 11, m: 30, key: '11_30am' },
  { h: 13, m: 0,  key: '1pm'     },
  { h: 15, m: 0,  key: '3pm'     },
  { h: 16, m: 0,  key: '4pm'     }
];
var SUPPLEMENT_MATCH_WINDOW_MIN = 5; // ±5분 윈도우

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 트리거 진입점 — 5분 단위 발화. 5개 slot 매칭 시점만 실제 동작.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function supplementBriefingTick() {
  var now = new Date();
  var h = now.getHours();
  var m = now.getMinutes();
  var nowMin = h * 60 + m;

  var matched = null;
  for (var i = 0; i < SUPPLEMENT_SLOTS.length; i++) {
    var slot = SUPPLEMENT_SLOTS[i];
    var slotMin = slot.h * 60 + slot.m;
    if (Math.abs(nowMin - slotMin) <= SUPPLEMENT_MATCH_WINDOW_MIN) {
      matched = slot;
      break;
    }
  }
  if (!matched) return; // 매칭 시점 외 — 0.1초 종료

  var today = Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd');
  var propKey = 'supplement_done_' + today + '_' + matched.key;
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty(propKey)) {
    Logger.log('[supplementTick] ' + matched.key + ' (' + today + ') 이미 처리됨 — skip');
    return;
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    Logger.log('[supplementTick] 다른 작업 실행 중 — skip');
    return;
  }

  try {
    var result = _supplementBriefingImpl_(today, matched.key);
    props.setProperty(propKey, JSON.stringify({
      slot: matched.key,
      time: Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'),
      rows: (result && result.rowCount) || 0,
      schedAdded: (result && result.schedAdded) || 0
    }));
  } finally {
    lock.releaseLock();
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 본문 — date 날짜의 '미처리' row 만 추출·처리
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function _supplementBriefingImpl_(date, slotKey) {
  Logger.log('=== _supplementBriefingImpl_ ' + date + ' / slot=' + slotKey + ' ===');
  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var queue = ss.getSheetByName('큐');
  if (!queue) { Logger.log('❌ 큐 시트 없음'); return null; }

  var lastRow = queue.getLastRow();
  if (lastRow < 2) { Logger.log('큐 비어있음'); return { rowCount: 0 }; }
  var rows = queue.getRange(2, 1, lastRow - 1, 9).getValues();

  var pending = [];
  rows.forEach(function(r, i) {
    var status = String(r[QUEUE_COL_STATUS - 1] || '').trim();
    if (status !== '미처리') return;

    var t;
    try { t = r[1] instanceof Date ? r[1] : new Date(r[1]); } catch(e) { return; }
    if (!t || isNaN(t.getTime())) return;
    var dateStr = Utilities.formatDate(t, 'Asia/Seoul', 'yyyy-MM-dd');
    if (dateStr !== date) return;

    var bodyText = String(r[7] || '');
    var parsed;
    try { parsed = JSON.parse(bodyText); } catch(e) { parsed = { raw: bodyText }; }
    var hasContent = parsed && (
      (parsed.raw && String(parsed.raw).trim()) ||
      (parsed.pj && String(parsed.pj).trim()) ||
      (parsed.meeting && String(parsed.meeting).trim()) ||
      (parsed.issue && String(parsed.issue).trim()) ||
      (parsed.dir && String(parsed.dir).trim()) ||
      (parsed.schedule && String(parsed.schedule).trim())
    );
    if (!hasContent) return;

    pending.push({
      rowIdx:  i + 2,
      name:    r[2], role: r[3], dept: r[4], grade: r[5],
      time:    t,
      timeStr: Utilities.formatDate(t, 'Asia/Seoul', 'yyyy-MM-dd HH:mm'),
      body:    parsed
    });
  });

  Logger.log('[supplement] ' + date + ' ' + slotKey + ' 미처리 ' + pending.length + '건');
  if (pending.length === 0) return { rowCount: 0 };

  var todayReports = pending.map(function(p) {
    return { name: p.name, role: p.role, dept: p.dept, grade: p.grade, data: p.body, time: p.timeStr };
  });
  var props = PropertiesService.getScriptProperties();
  var supSeq = parseInt(props.getProperty('seq_supplement') || '0') + 1;
  props.setProperty('seq_supplement', String(supSeq));
  var seqLabel = 'supplement-' + slotKey + '-' + supSeq;

  var newMini;
  try {
    newMini = callClaudeForJson(todayReports, [], date, seqLabel);
  } catch(e) {
    Logger.log('❌ Claude 호출 예외: ' + e.message);
    return { rowCount: pending.length, error: 'claude_exception' };
  }
  if (!newMini) { Logger.log('❌ Claude 응답 null'); return { rowCount: pending.length, error: 'claude_null' }; }

  if (!newMini.meta) newMini.meta = {};
  newMini.meta.date = date;
  newMini.meta.seq  = seqLabel;
  newMini.meta.supplement = true;

  var savedCount = 0;
  ['L1', 'L2', 'L3'].forEach(function(level) {
    var filtered = filterJsonForLevel(newMini, level);
    filtered.meta = filtered.meta || {};
    filtered.meta.supplement = true;
    filtered.meta.last_supplement_slot = slotKey;
    try {
      var folder = DriveApp.getFolderById(BRIEFING_FOLDERS[level]);
      var filename = date + '_브리핑' + SUPPLEMENT_SUFFIX + '_' + level + '.json';
      var existingIter = folder.getFilesByName(filename);
      var merged = filtered;
      if (existingIter.hasNext()) {
        var existingFile = existingIter.next();
        try {
          var oldJson = JSON.parse(existingFile.getBlob().getDataAsString('UTF-8'));
          merged = _mergeSupplementJson_(oldJson, filtered, slotKey);
        } catch(e) {
          Logger.log('[supplement] ' + level + ' 옛 파일 파싱 실패 — 새로 덮어쓰기: ' + e.message);
        }
        existingFile.setTrashed(true);
      }
      folder.createFile(filename, JSON.stringify(merged, null, 2), 'application/json');
      Logger.log('  ✅ ' + filename + ' 저장 (' + level + ')');
      savedCount++;
    } catch(e) {
      Logger.log('  ❌ ' + level + ' 저장 실패: ' + e.message);
    }
  });

  var schedResult = { added: 0 };
  try {
    schedResult = appendSupplementEntries_(newMini, date);
  } catch(e) {
    Logger.log('⚠️ appendSupplementEntries_ 실패: ' + e.message);
  }

  pending.forEach(function(p) {
    try {
      queue.getRange(p.rowIdx, QUEUE_COL_STATUS).setValue(QUEUE_STATUS_DONE_SUPPLEMENT);
    } catch(e) {
      Logger.log('⚠️ row ' + p.rowIdx + ' 마킹 실패: ' + e.message);
    }
  });

  Logger.log('=== _supplementBriefingImpl_ 완료 — rows=' + pending.length + ' files=' + savedCount + ' sched=' + schedResult.added + ' ===');
  return { rowCount: pending.length, savedCount: savedCount, schedAdded: schedResult.added };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 머지 — 옛 보강 JSON + 새 mini brfing 배열별 concat + 단순 dedup
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function _mergeSupplementJson_(oldJson, newMini, slotKey) {
  if (!oldJson) return newMini;
  var merged = {};
  merged.meta = oldJson.meta || {};
  if (newMini.meta && newMini.meta.summary_text) {
    merged.meta.summary_text = newMini.meta.summary_text;
  }
  merged.meta.supplement = true;
  merged.meta.last_supplement_slot = slotKey;

  ['projects','schedules','gov_meetings','attendance','pending','finance','gov_entertain','announcements','staff_tasks','learnings','people'].forEach(function(key) {
    var oldArr = Array.isArray(oldJson[key]) ? oldJson[key] : [];
    var newArr = Array.isArray(newMini[key]) ? newMini[key] : [];
    if (key === 'staff_tasks') {
      merged[key] = _mergeStaffTasks_(oldArr, newArr);
      return;
    }
    var keyFn = _dedupKeyFor_(key);
    var seen = {};
    var out = [];
    oldArr.forEach(function(item) {
      var k = keyFn(item);
      if (!seen[k]) { seen[k] = true; out.push(item); }
    });
    newArr.forEach(function(item) {
      var k = keyFn(item);
      if (!seen[k]) { seen[k] = true; out.push(item); }
    });
    merged[key] = out;
  });
  return merged;
}

function _dedupKeyFor_(arrName) {
  switch(arrName) {
    case 'projects':      return function(p){ return String(p.pj_code || p.id || p.name || ''); };
    case 'schedules':     return function(s){ return String((s.date||'') + '|' + (s.time||'') + '|' + (s.title||'')); };
    case 'gov_meetings':  return function(g){ return String((g.기관||'') + '|' + (g.날짜||'') + '|' + String(g.내용||'').substring(0,50)); };
    case 'attendance':    return function(a){ return String(a.이름||''); };
    case 'pending':       return function(p){ return String((Array.isArray(p.담당자)?p.담당자.join(','):p.담당자||'') + '|' + String(p.내용||'').substring(0,50)); };
    case 'finance':       return function(f){ return String(f.항목||''); };
    case 'gov_entertain': return function(g){ return String((g.날짜||'') + '|' + String(g.내용||'').substring(0,50)); };
    case 'announcements': return function(a){ return String((a.날짜||'') + '|' + String(a.내용||'').substring(0,50)); };
    case 'learnings':     return function(l){ return String((l.카테고리||'') + '|' + (l.키||'')); };
    case 'people':        return function(p){ return String((p.name_raw||'') + '|' + (p.action||'') + '|' + (p.canonical_id||'')); };
    default:              return function(x){ return JSON.stringify(x).substring(0, 100); };
  }
}

function _mergeStaffTasks_(oldArr, newArr) {
  var byName = {};
  oldArr.forEach(function(s) {
    if (!s || !s.이름) return;
    byName[s.이름] = {
      이름: s.이름, 부서: s.부서, 직급: s.직급,
      근태: s.근태, 근태비고: s.근태비고,
      업무: Array.isArray(s.업무) ? s.업무.slice() : []
    };
  });
  newArr.forEach(function(s) {
    if (!s || !s.이름) return;
    var prev = byName[s.이름];
    if (!prev) {
      byName[s.이름] = {
        이름: s.이름, 부서: s.부서, 직급: s.직급,
        근태: s.근태, 근태비고: s.근태비고,
        업무: Array.isArray(s.업무) ? s.업무.slice() : []
      };
      return;
    }
    if (s.부서) prev.부서 = s.부서;
    if (s.직급) prev.직급 = s.직급;
    if (s.근태 && s.근태 !== 'normal') prev.근태 = s.근태;
    if (s.근태비고) prev.근태비고 = s.근태비고;
    var seen = {};
    prev.업무.forEach(function(w) { seen[String((w.pj||'')+'|'+(w.내용||'').substring(0,40))] = true; });
    (s.업무 || []).forEach(function(w) {
      var k = String((w.pj||'')+'|'+(w.내용||'').substring(0,40));
      if (!seen[k]) { seen[k] = true; prev.업무.push(w); }
    });
  });
  return Object.keys(byName).map(function(n){ return byName[n]; });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 트리거 셋업·해제·진단 (1회성 ▶)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function setupSupplementTriggers() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'supplementBriefingTick') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('supplementBriefingTick').timeBased().everyMinutes(5).create();
  Logger.log('✅ supplementBriefingTick 5분 트리거 등록 완료');
}

function removeSupplementTriggers() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'supplementBriefingTick') {
      ScriptApp.deleteTrigger(t); n++;
    }
  });
  Logger.log('🗑️ supplementBriefingTick 트리거 ' + n + '개 삭제');
}

function debugSupplementTriggerStatus() {
  Logger.log('=== debugSupplementTriggerStatus ===');
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'supplementBriefingTick') {
      Logger.log('  trigger id=' + t.getUniqueId() + ' / type=' + t.getEventType() + ' / source=' + t.getTriggerSource());
    }
  });
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var props = PropertiesService.getScriptProperties();
  SUPPLEMENT_SLOTS.forEach(function(s) {
    var v = props.getProperty('supplement_done_' + today + '_' + s.key);
    Logger.log('  ' + today + ' ' + s.key + ': ' + (v || '(미발화)'));
  });
}

function forceSupplementNow_test() {
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  return _supplementBriefingImpl_(today, 'manual-test');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// applyPendingDiscards — 큐 J='폐기예정' → '폐기' 일괄 변환 (1회성 운영 헬퍼)
// 사용법: 사용자가 큐 시트 J 컬럼에 '폐기예정' 다중 입력 → 본 함수 ▶
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function applyPendingDiscards() {
  Logger.log('=== applyPendingDiscards ===');
  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var queue = ss.getSheetByName('큐');
  if (!queue) { Logger.log('❌ 큐 시트 없음'); return; }

  var lastRow = queue.getLastRow();
  if (lastRow < 2) { Logger.log('큐 비어있음'); return; }
  var statuses = queue.getRange(2, QUEUE_COL_STATUS, lastRow - 1, 1).getValues();

  var converted = 0;
  var sampleNames = [];
  for (var i = 0; i < statuses.length; i++) {
    var s = String(statuses[i][0] || '').trim();
    if (s !== QUEUE_STATUS_DISCARD_PENDING) continue;
    var rowNum = i + 2;
    queue.getRange(rowNum, QUEUE_COL_STATUS).setValue(QUEUE_STATUS_DISCARDED);
    converted++;
    if (sampleNames.length < 10) {
      try { sampleNames.push('row ' + rowNum + ' (' + queue.getRange(rowNum, 3).getValue() + ')'); } catch(e) {}
    }
  }

  Logger.log('변환 완료 — ' + converted + '건 "폐기예정" → "폐기"');
  if (sampleNames.length > 0) Logger.log('샘플: ' + sampleNames.join(' / '));
  return { converted: converted };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 진단 — 보강 파일·큐 마킹 현황 dump
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function debugSupplementStatus() {
  Logger.log('=== debugSupplementStatus ===');

  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var queue = ss.getSheetByName('큐');
  if (queue) {
    var lastRow = queue.getLastRow();
    if (lastRow >= 2) {
      var statuses = queue.getRange(2, QUEUE_COL_STATUS, lastRow - 1, 1).getValues();
      var counts = {};
      statuses.forEach(function(r) {
        var s = String(r[0] || '').trim() || '(빈칸)';
        counts[s] = (counts[s] || 0) + 1;
      });
      Logger.log('큐 처리여부 분포:');
      Object.keys(counts).forEach(function(k) { Logger.log('  ' + k + ': ' + counts[k]); });
    }
  }

  try {
    var folder = DriveApp.getFolderById(BRIEFING_FOLDERS.L1);
    var iter = folder.getFiles();
    var supplements = [];
    while (iter.hasNext()) {
      var f = iter.next();
      var m = f.getName().match(/^(\d{4}-\d{2}-\d{2})_브리핑_보강_L1\.json$/);
      if (m) supplements.push(m[1]);
    }
    supplements.sort();
    Logger.log('보강 파일 (L1) ' + supplements.length + '건: ' + supplements.join(', '));
  } catch(e) {
    Logger.log('보강 파일 목록 read 실패: ' + e.message);
  }

  var seqSup = PropertiesService.getScriptProperties().getProperty('seq_supplement') || '0';
  Logger.log('seq_supplement: ' + seqSup);

  Logger.log('=== 종료 ===');
}
