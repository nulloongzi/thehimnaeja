// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 더힘이앤씨(주) 브리핑 JSON 생성
// 트리거: 매일 08:50 이후 실행
// 흐름: 큐 시트 취합 → Claude API 1회 호출 → JSON 저장 → 개인별 HTML 첨부 발송
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var SHEETS_ID      = '1FUsy2EzmlahpbND9IBYhr2CS0c0I5mitp-R8xLVFURY';
var PROJECT_MASTER_SHEET_ID = '1dxkEfxkaCDbaoY81w8hxll37hme1MSs_5-tv3E_gW2s'; // 프로젝트 목록 (prod)

// 진단용 — 스프레드시트 접근 상태 확인
function debugSheetAccess() {
  try {
    Logger.log('=== SHEETS_ID: ' + SHEETS_ID);
    var file = DriveApp.getFileById(SHEETS_ID);
    Logger.log('파일명: ' + file.getName());
    Logger.log('MIME 타입: ' + file.getMimeType());
    try { Logger.log('소유자: ' + file.getOwner().getEmail()); } catch(e) { Logger.log('소유자 조회 실패: ' + e.message); }
    Logger.log('크기: ' + file.getSize() + ' bytes');
    Logger.log('마지막 수정: ' + file.getLastUpdated());
    try {
      var ss = SpreadsheetApp.openById(SHEETS_ID);
      Logger.log('✅ SpreadsheetApp.openById 성공');
      Logger.log('시트명: ' + ss.getName());
      Logger.log('시트 탭들: ' + ss.getSheets().map(function(s){return s.getName();}).join(', '));
    } catch(e) {
      Logger.log('❌ SpreadsheetApp.openById 실패: ' + e.toString());
    }
  } catch(err) {
    Logger.log('❌ DriveApp 접근 실패: ' + err.toString());
  }
}
// 등급별 JSON 저장 폴더 — "브리핑 json" 루트 안의 서브폴더
var BRIEFING_FOLDERS = {
  L1: '1bI19fyXf69CLr3EbmfyITqOkx0V3tfga',
  L2: '1v-yqddVqpw9rWuSPL2Ds-NyVjVYHZtms',
  L3: '1XemmGYAFTYQJ4ttSW8ooWErYubkEYFDi'
};
var GRADE_ORDER_GB = { L1: 1, L2: 2, L3: 3 };
var CLAUDE_MODEL   = 'claude-sonnet-4-6';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// generateBriefing — 트리거 진입점
// LockService 로 동시 실행 차단 (5분 트리거 + 본문 5분 초과 시 중복 실행 방지)
// 본문은 _generateBriefingBody_() — try/finally 로 lock 보장
// 2026-05-13 PM fix: Anthropic 5xx → null → 마킹만 박히고 발송 안 되는 사고 방지
//   - 마킹 시점을 sendBriefingToStaff 성공 직후로 이동
//   - callClaudeForJson 5xx/overloaded retry 3회
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function generateBriefing() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    Logger.log('[generateBriefing] 이미 실행 중 — skip (이전 실행 lock 보유)');
    return;
  }
  try {
    _generateBriefingBody_();
  } finally {
    lock.releaseLock();
  }
}

function _generateBriefingBody_() {
  var now  = new Date();
  var hour = now.getHours();
  var min  = now.getMinutes();
  if (hour < 8 || (hour === 8 && min < 50)) {
    Logger.log('08:50 이전 — 실행 안 함');
    return;
  }

  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var today = Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd');

  // ── 중복 실행 방지 (오늘 이미 발송 완료) ──────────────────
  // ⚠️ 2026-05-13 PM fix: 마킹은 sendBriefingToStaff 성공 후로 이동.
  // Claude/Drive 실패 시 마킹 안 박힘 → 다음 5분 트리거 자동 재시도.
  var bSheet = ss.getSheetByName('브리핑완료') || ss.insertSheet('브리핑완료');
  var bData  = bSheet.getDataRange().getValues();
  var alreadyDone = bData.some(function(r) {
    var v = r[0] instanceof Date
      ? Utilities.formatDate(r[0], 'Asia/Seoul', 'yyyy-MM-dd')
      : String(r[0]).trim();
    return v === today;
  });
  if (alreadyDone) { Logger.log('오늘 브리핑 이미 발송 완료 — skip'); return; }

  // ── 사전 정합성 보정: raw-only 보고 자동 복구 ─────────────
  try {
    Logger.log('[pre-brfing] recoverRawOnlyReports 실행');
    recoverRawOnlyReports(false, 12);
  } catch(e) {
    Logger.log('[pre-brfing] 보정 실패 (brfing 계속 진행): ' + e.message);
  }

  // ── 큐 시트 읽기 ─────────────────────────────────────────
  var queue = ss.getSheetByName('큐');
  if (!queue) { Logger.log('큐 시트 없음'); return; }

  var cutoff       = new Date(now); cutoff.setDate(cutoff.getDate() - 1); cutoff.setHours(16,0,0,0);
  var historyStart = new Date(now); historyStart.setDate(historyStart.getDate() - 28);

  var lastRow = queue.getLastRow();
  if (lastRow < 2) { Logger.log('보고 없음'); return; }
  var rows = queue.getRange(2, 1, lastRow - 1, 9).getValues();

  var todayReports   = [];
  var historyReports = [];

  rows.forEach(function(row) {
    var rowTime;
    try { rowTime = row[1] instanceof Date ? row[1] : new Date(row[1]); } catch(e) { return; }
    var parsed;
    try { parsed = JSON.parse(row[7]); } catch(e) { return; }
    var item = {
      name: row[2], role: row[3], dept: row[4], grade: row[5],
      data: parsed,
      time: Utilities.formatDate(rowTime, 'Asia/Seoul', 'yyyy-MM-dd HH:mm')
    };
    if (rowTime >= cutoff && rowTime <= now) todayReports.push(item);
    else if (rowTime >= historyStart)         historyReports.push(item);
  });

  if (todayReports.length === 0) {
    Logger.log('오늘 처리할 보고 없음');
    return;
  }

  // ── seq 관리 ──────────────────────────────────────────────
  var props = PropertiesService.getScriptProperties();
  var seq   = parseInt(props.getProperty('seq') || '0') + 1;
  props.setProperty('seq', String(seq));

  // ── Claude API 호출 → JSON (5xx/overloaded retry 내장) ──
  var briefingJson = callClaudeForJson(todayReports, historyReports, today, seq);
  if (!briefingJson) {
    Logger.log('[generateBriefing] Claude API 최종 실패 — 마킹 안 함 (다음 트리거 재시도)');
    return;
  }

  // ── AI 인덱스 — Claude 학습 자동 누적 (B_학습 영역) ──────
  try {
    var learnings = (briefingJson && briefingJson.learnings) || [];
    var added = 0;
    learnings.forEach(function(l) {
      if (appendAIIndexIfNew('B_학습', String(l['카테고리'] || ''), String(l['키'] || ''), String(l['값'] || ''), String(l['출처'] || 'brfing'))) {
        added++;
      }
    });
    Logger.log('[AI 인덱스] 신규 학습 ' + added + '건 시트 반영 (제출 ' + learnings.length + '건)');
  } catch(e) {
    Logger.log('[AI 인덱스] append 실패 (brfing 계속 진행): ' + e.message);
  }

  // ── JSON Drive 저장 (L1/L2/L3 등급별 파생본 3개) ──────────
  saveBriefingsByLevel(today, briefingJson);

  // ── 직원별 일정 저장소 갱신 ───────────────────────────────
  try {
    updateScheduleStores(briefingJson, today);
  } catch(e) {
    Logger.log('[updateScheduleStores] 실패 (brfing 계속 진행): ' + e.message);
  }

  // ── 후보 풀 갱신 ─────────────────────────────────────────
  try {
    updateCandidatePool('auto');
  } catch(e) {
    Logger.log('[updateCandidatePool] 실패 (brfing 계속 진행): ' + e.message);
  }

  // ── 큐 시트 완료 표시 ─────────────────────────────────────
  rows.forEach(function(row, i) {
    try {
      var t = row[1] instanceof Date ? row[1] : new Date(row[1]);
      if (t >= cutoff && t <= now) queue.getRange(i + 2, 9).setValue('완료');
    } catch(e) {}
  });

  Logger.log('브리핑 JSON 생성 완료 — seq:' + seq + ' | 오늘 보고 ' + todayReports.length + '건');

  // ── 직원별 이메일 발송 ────────────────────────────────────
  // sendBriefingToStaff 가 throw (직원 0건 또는 발송 0건) 시 마킹 안 박힘
  sendBriefingToStaff(briefingJson, today, seq);

  // ── ✅ 발송 성공 후 마킹 ──────────────────────────────────
  bSheet.appendRow([today]);
  Logger.log('[generateBriefing] 브리핑완료 마킹 — ' + today);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// fetchWithRetry_ — 5xx/overloaded retry 헬퍼
// 2026-05-13 PM 신설. Anthropic 일시 장애 (Internal server error 등) 자동 복구용.
//
// retry 대상: HTTP 5xx, 네트워크 예외, Anthropic body 의 overloaded_error/api_error
// 즉시 실패: HTTP 4xx, authentication_error, invalid_request_error, JSON 파싱 외 오류
//
// backoff: 0s → 8s → 20s (총 28s 추가). sonnet 응답 1~3분 + retry 합쳐도 트리거 6분 안.
//
// 반환:
//   { ok: true,  body: <text>, parsed: <object|null>, code: <number>, attempts: <N> }
//   { ok: false, error: <string>, code: <number|null>, attempts: <N> }
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function fetchWithRetry_(url, options, label) {
  var maxAttempts = 3;
  var backoffSec  = [0, 8, 20];
  var lastErr     = '';
  var lastCode    = null;
  label = label || 'fetch';

  for (var attempt = 0; attempt < maxAttempts; attempt++) {
    if (backoffSec[attempt] > 0) {
      Logger.log('[' + label + '] retry ' + (attempt + 1) + '/' + maxAttempts + ' — ' + backoffSec[attempt] + 's 대기');
      Utilities.sleep(backoffSec[attempt] * 1000);
    }

    var response;
    try {
      response = UrlFetchApp.fetch(url, options);
    } catch(e) {
      lastErr = 'fetch 예외: ' + e.message;
      Logger.log('[' + label + '] ' + lastErr + ' (시도 ' + (attempt + 1) + ')');
      continue;
    }

    var code = response.getResponseCode();
    var body = response.getContentText();
    lastCode = code;

    // 4xx — 즉시 실패 (auth/schema 오류, retry 무의미)
    if (code >= 400 && code < 500) {
      Logger.log('[' + label + '] HTTP ' + code + ' (4xx — retry 안 함): ' + body.substring(0, 300));
      return { ok: false, error: 'HTTP ' + code + ': ' + body.substring(0, 300), code: code, attempts: attempt + 1 };
    }

    // 5xx — retry 대상
    if (code >= 500) {
      lastErr = 'HTTP ' + code + ': ' + body.substring(0, 200);
      Logger.log('[' + label + '] ' + lastErr + ' (시도 ' + (attempt + 1) + ' — retry 대상)');
      continue;
    }

    // 200 — Anthropic JSON body 의 result.error 도 체크
    var parsed = null;
    try { parsed = JSON.parse(body); } catch(e) {
      // JSON 아닌 200 응답 (예: text/plain) 도 ok 처리
      return { ok: true, body: body, parsed: null, code: code, attempts: attempt + 1 };
    }
    if (parsed && parsed.error) {
      var etype = (parsed.error && parsed.error.type) || '';
      var emsg  = (parsed.error && parsed.error.message) || '';
      // overloaded / api_error — Anthropic 측 일시 장애. retry.
      if (etype === 'overloaded_error' || etype === 'api_error') {
        lastErr = etype + ': ' + emsg;
        Logger.log('[' + label + '] ' + lastErr + ' (시도 ' + (attempt + 1) + ' — retry 대상)');
        continue;
      }
      // 그 외 (auth_error, invalid_request_error 등) — 즉시 실패
      Logger.log('[' + label + '] ' + etype + ': ' + emsg + ' (retry 안 함)');
      return { ok: false, error: etype + ': ' + emsg, code: code, attempts: attempt + 1 };
    }

    return { ok: true, body: body, parsed: parsed, code: code, attempts: attempt + 1 };
  }

  Logger.log('[' + label + '] 모든 retry 실패 (' + maxAttempts + '회). 마지막: ' + lastErr);
  return { ok: false, error: '모든 retry 실패. 마지막: ' + lastErr, code: lastCode, attempts: maxAttempts };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Claude API 호출 — JSON 출력
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function callClaudeForJson(todayReports, historyReports, today, seq) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('CLAUDE_KEY');

  var todayText = todayReports.map(function(r) {
    return '[' + r.time + '] ' + r.name + ' ' + r.role + ' (' + r.dept + '):\n' + JSON.stringify(r.data, null, 2);
  }).join('\n\n---\n\n');

  var historyText = historyReports.map(function(r) {
    return '[' + r.time + '] ' + r.name + ' ' + r.role + ':\n' + JSON.stringify(r.data, null, 2);
  }).join('\n\n---\n\n');

  var dayOfWeek = ['일','월','화','수','목','금','토'][new Date().getDay()];

  var systemPrompt = getSystemPrompt(loadProjectMaster());

  var userPrompt =
    '브리핑 날짜: ' + today + ' (' + dayOfWeek + ')\n' +
    'seq: ' + seq + '\n' +
    '직원 수: 26명\n\n' +
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    '오늘 업무 보고 (큐 시트 취합)\n' +
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    todayText + '\n\n' +
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    '과거 28일 이력 (참고용)\n' +
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    historyText + '\n\n' +
    '위 내용을 분석하여 JSON 스키마에 맞는 순수 JSON을 출력하라.';

  var fetchResult = fetchWithRetry_('https://api.anthropic.com/v1/messages', {
    method: 'post',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    payload: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 32000,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }]
    }),
    muteHttpExceptions: true
  }, 'callClaudeForJson');

  if (!fetchResult.ok) {
    Logger.log('Claude 오류: ' + fetchResult.error);
    return null;
  }
  var result = fetchResult.parsed;
  if (!result || !result.content || !result.content[0]) {
    Logger.log('Claude 응답 비정상 — content 없음');
    return null;
  }

  try {
    var briefingJson = JSON.parse(result.content[0].text);
    // Phase 5 — projects[].review_owners 자동 채움 (pj_code 기반)
    if (briefingJson && Array.isArray(briefingJson.projects)) {
      briefingJson.projects.forEach(function(p) {
        if (!p) return;
        try {
          p.review_owners = p.pj_code ? getOwnersByCode_(p.pj_code) : [];
        } catch(e) {
          p.review_owners = [];
        }
      });
    }
    // 2026-05-12 인명 병합·동명이인 — brfing.people[] 은 Claude 안 거치고 후처리로 직접 채움
    // (Claude hallucination 방지. todayReports 의 structured.person_reviews 합산)
    try {
      briefingJson.people = aggregatePersonReviews_(todayReports);
    } catch(e) {
      Logger.log('[aggregatePersonReviews_] 실패 (brfing 계속 진행): ' + e.message);
      briefingJson.people = [];
    }
    return briefingJson;
  } catch(e) {
    Logger.log('JSON 파싱 실패: ' + e.message);
    Logger.log('원문: ' + result.content[0].text.substring(0, 500));
    return null;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 인명 병합·동명이인 review 합산 (2026-05-12)
// todayReports 의 structured.person_reviews 를 모아 brfing.people[] 로 변환.
// review_owners = L2 3명 전원 (별도 매핑 X — Phase 1 결정).
// dedup 키 = name_raw + action + canonical_id
// confirm action 은 L2 큐잉 대상 X (단순 확인) — needs_review 아닌 'confirmed' 로 표시.
// merge / distinct / new 만 needs_*_review 표시 → L2 박스에 카드 등장.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function aggregatePersonReviews_(reports) {
  // L2 전체 — DistributeBriefing.js 의 STAFF[] 에서 grade='L2' 인 이메일 모두 (2026-05-12 결정: 인명은 L2 전부 라우팅)
  // 선착순 처리 (LockService) — 한 명이 응답하면 다른 L2 에선 항목 사라짐
  var L2_OWNERS_ALL = (typeof STAFF !== 'undefined' && Array.isArray(STAFF))
    ? STAFF.filter(function(s) { return s && s.grade === 'L2' && s.email; })
           .map(function(s) { return s.email; })
    : ['yooniseo177@gmail.com', 'inminho93@gmail.com', 'siijung97@gmail.com'];  // STAFF 미로드 시 안전망 (PJ owner 3명)
  var seen = {};
  var out = [];
  reports.forEach(function(r) {
    var reviews = r && r.data && Array.isArray(r.data.person_reviews) ? r.data.person_reviews : [];
    reviews.forEach(function(rv) {
      if (!rv) return;
      var nameRaw = String(rv.name_raw || '').trim();
      var action  = String(rv.action || '').trim();
      if (!nameRaw || !action) return;
      var canonId = String(rv.canonical_id || '').trim();
      var key = nameRaw + '|' + action + '|' + canonId;
      if (seen[key]) return;
      seen[key] = true;

      var mergeStatus;
      var needsReview;
      switch (action) {
        case 'confirm':  mergeStatus = 'confirmed';             needsReview = false; break;
        case 'merge':    mergeStatus = 'needs_merge_review';    needsReview = true;  break;
        case 'distinct': mergeStatus = 'needs_distinct_review'; needsReview = true;  break;
        case 'new':      mergeStatus = 'new';                   needsReview = false; break;
        default:         mergeStatus = '';                      needsReview = false;
      }

      out.push({
        name_raw:          nameRaw,
        reporter:          (r && r.name) || '',
        canonical_id:      canonId,
        merge_status:      mergeStatus,
        merge_proposal:    rv.merge_proposal && typeof rv.merge_proposal === 'object' ? {
          canonical_id:    String(rv.merge_proposal.canonical_id || ''),
          duplicate_ids:   Array.isArray(rv.merge_proposal.duplicate_ids) ? rv.merge_proposal.duplicate_ids.map(String) : [],
          transition_note: String(rv.merge_proposal.transition_note || '')
        } : null,
        distinct_proposal: rv.distinct_proposal && typeof rv.distinct_proposal === 'object' ? {
          ids: Array.isArray(rv.distinct_proposal.ids) ? rv.distinct_proposal.ids.map(String) : []
        } : null,
        review_owners:     needsReview ? L2_OWNERS_ALL.slice() : [],
        level:             'L2'  // L2 만 노출 — L1 (대표) escalate X 결정 (Phase 1)
      });
    });
  });
  return out;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 등급별 JSON 파생본 생성·저장
// L1 = 풀본 / L2 = L1 항목 제거 / L3 = L1·L2 항목 제거
// meta·attendance·staff_tasks 는 level 필드 없음 → 전 등급 포함
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function saveBriefingsByLevel(today, briefingJson) {
  ['L1', 'L2', 'L3'].forEach(function(level) {
    var filtered = filterJsonForLevel(briefingJson, level);
    var filename = today + '_브리핑_' + level + '.json';
    try {
      var folder   = DriveApp.getFolderById(BRIEFING_FOLDERS[level]);
      var existing = folder.getFilesByName(filename);
      while (existing.hasNext()) existing.next().setTrashed(true);
      folder.createFile(filename, JSON.stringify(filtered, null, 2), 'application/json');
      Logger.log('[saveBriefingsByLevel] ' + filename + ' → ' + level + ' 폴더 저장 완료');
    } catch(e) {
      Logger.log('[saveBriefingsByLevel] ' + level + ' 저장 오류: ' + e.message);
    }
  });
}

function filterJsonForLevel(json, viewerGrade) {
  var vnum = GRADE_ORDER_GB[viewerGrade] || 3;
  function canSee(itemLevel) {
    return (GRADE_ORDER_GB[itemLevel] || 3) >= vnum;
  }
  var out = { meta: json.meta || {} };
  // level 필드 기준 필터 (people = 인명 병합 review, L2 만 노출, 2026-05-12)
  ['projects','schedules','gov_meetings','pending','finance','gov_entertain','announcements','people'].forEach(function(key) {
    out[key] = (json[key] || []).filter(function(item) { return canSee(item.level); });
  });
  // level 필드 없음 — 전 등급 공통
  ['attendance','staff_tasks','learnings'].forEach(function(key) {
    out[key] = json[key] || [];
  });
  return out;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 프로젝트 마스터 시트 read (Phase 5, 2026-05-08 신규 시트 schema)
// 컬럼: 원본코드 / 수정코드 / 공식명칭 / 별칭 (콤마 구분)
// Script Property `PROJECT_MASTER_SHEET_ID` 사용 — Phase 1 에서 등록됨
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadProjectMaster() {
  try {
    var sheetId = PropertiesService.getScriptProperties().getProperty('PROJECT_MASTER_SHEET_ID') || PROJECT_MASTER_SHEET_ID;
    var ss = SpreadsheetApp.openById(sheetId);
    var sh = ss.getSheets()[0];
    var values = sh.getDataRange().getValues();
    var rows = [];
    for (var i = 1; i < values.length; i++) {
      var origCode = String(values[i][0] || '').trim();
      var newCode  = String(values[i][1] || '').trim();
      var name     = String(values[i][2] || '').trim();
      var aliases  = String(values[i][3] || '').trim();
      if (!name) continue;
      rows.push({
        원본코드: origCode,
        수정코드: newCode,
        공식명칭: name,
        별칭:     aliases
      });
    }
    Logger.log('[loadProjectMaster] ' + rows.length + ' row 로드');
    return rows;
  } catch(e) {
    Logger.log('[loadProjectMaster] 시트 read 실패 (브리핑 계속 진행): ' + e.message);
    return [];
  }
}

function buildProjectMasterSection(projectMaster) {
  if (!projectMaster || projectMaster.length === 0) {
    return [
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      '프로젝트 마스터',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      '(시트 read 실패 — 보고에 등장한 약칭 그대로 사용)',
      ''
    ];
  }

  // 수정코드 기준 통합 (도시·구조 같은 코드 → 같은 entry, 별칭 합쳐짐)
  var byCode = {};
  projectMaster.forEach(function(p) {
    var code = p.수정코드 || p.원본코드 || '';
    if (!code) return;
    if (!byCode[code]) {
      byCode[code] = { code: code, name: p.공식명칭, aliases: [] };
    }
    if (p.별칭) {
      p.별칭.split(',').map(function(s){return s.trim();}).filter(Boolean).forEach(function(a) {
        if (byCode[code].aliases.indexOf(a) < 0) byCode[code].aliases.push(a);
      });
    }
    // 같은 코드의 다른 row 의 명칭도 별칭으로 추가
    if (p.공식명칭 !== byCode[code].name && byCode[code].aliases.indexOf(p.공식명칭) < 0) {
      byCode[code].aliases.push(p.공식명칭);
    }
  });

  // prefix 별 그룹화 (U=도시계획 / C=공간기획 / S=구조 / E=검토·견적)
  var groups = { U: [], C: [], S: [], E: [], 기타: [] };
  Object.keys(byCode).forEach(function(code) {
    var entry = byCode[code];
    var parts = code.split('-');
    var prefix = parts.length > 1 ? parts[1].charAt(0) : '';
    var key = (prefix === 'U' || prefix === 'C' || prefix === 'S' || prefix === 'E') ? prefix : '기타';
    var line = '- [' + code + '] ' + entry.name;
    if (entry.aliases.length) line += ' (별칭: ' + entry.aliases.join(', ') + ')';
    groups[key].push(line);
  });

  var lines = [
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '프로젝트 마스터 (시트 자동 주입 — 매일 시트 read)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  ];
  var groupNames = { U: '도시계획 (U) — 도시계획실 기본', C: '공간기획 (C) — 공간기획실 기본', S: '구조 (S) — 기반시설실 기본', E: '검토·견적 (E) — 추후 U/C/S 승격 가능', 기타: '기타' };
  ['U','C','S','E','기타'].forEach(function(g) {
    if (groups[g].length) {
      lines.push('[' + groupNames[g] + ']');
      groups[g].forEach(function(l) { lines.push(l); });
      lines.push('');
    }
  });

  lines.push('★ 매칭 규칙 (pj_code 부여) ★');
  lines.push('1. 보고에 등장하는 사업명·약칭·코드를 위 마스터의 코드/공식명칭/별칭과 매칭. 일치 시 projects[i].pj_code = 마스터 코드 (예: "25-U10").');
  lines.push('2. 매칭 X 시 projects[i].pj_code = "" (빈 문자열). projects[i].name 은 raw 표현 그대로.');
  lines.push('3. 큐 row 의 structured.projects[i].pj_code 가 이미 박혀있으면 ★그대로 보존★ (사용자가 disambiguation 챗에서 결정한 것). confirmation_status 도 그대로 보존.');
  lines.push('4. TEMP-YYYYMMDD-NNN 코드 (신규 PJ 임시코드) 는 그대로 보존.');
  lines.push('5. 같은 사업이 코드명·약칭·풀네임 여러 형태로 등장 시 마스터 공식명칭 사용, pj_code 는 코드.');
  lines.push('6. 옛 brfing JSON 자유표기 → 마스터 매칭 시 코드 부여, 매칭 X 시 그대로 (옛 데이터 재해석 X).');
  lines.push('');
  return lines;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// System Prompt
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getSystemPrompt(projectMaster) {
  var projectMasterLines = buildProjectMasterSection(projectMaster || []);
  var aiIndexLines       = getAIIndexAsPromptSection();
  return [
    '너는 더힘이앤씨(주)의 일일 경영 브리핑 데이터 추출 전문가다.',
    'Gmail에서 취합된 직원 업무 보고를 분석하여, 지정된 JSON 스키마에 맞는 순수 JSON만 출력한다.',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '출력 규칙',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- JSON 코드 블록 표기 없이 순수 JSON만 출력',
    '- 설명·주석·추가 텍스트 일체 출력 금지',
    '- 모든 문자열 값은 한국어',
    '- 날짜 형식: "YYYY-MM-DD" / 시간 형식: "HH:MM"',
    '- 금액은 숫자+단위: "1.5억", "9,200만", "3,000억"',
    '- 마감 D-day 표기는 본문에서만 사용: "D-8", "D-0", "D+2"',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '회사 직원 목록 (26명)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '[대표단] 양희승(대표/L1), 우남직(사장/L2), 최영수(사장/L2)',
    '[기획본부] 강중구(본부장/L2), 김태실(실장/L1), 민인호(실장/L2), 이현석(팀장/L3), 박대기(팀장/L3), 김정희(팀장/L3), 유성원(사원/L3), 김윤지(사원/L3), 이경현(사원/L3), 송예원(사원/L3)',
    '[도시계획본부] 최락현(상무/L2), 서윤덕(실장/L2), 팽은영(팀장/L3), 박민준(사원/L3), 강지연(사원/L3), 김명훈(사원/L3), 변지민(사원/L3)',
    '[설계본부] 유병욱(본부장/L2), 김시중(상무/L2), 김대근(상무/L2), 이희영(상무/L2), 염지혜(대리/L3), 유정범(사원/L3)',
    ''
  ].concat(projectMasterLines).concat(aiIndexLines).concat([
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '정보 권한 매트릭스 (level 필드)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- level:"L1" → 대표·김태실 전용 (계좌잔액, 급여, 공무원 접대)',
    '- level:"L2" → L2 이상 열람 (계약금액, 외주비, 공무원 협의내용) — 사장·본부장·상무·실장급',
    '- level:"L3" → 전직원 공개 (PJ현황, 긴급, 근태, 일정)',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '출력 JSON 스키마',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '{',
    '  "meta": {',
    '    "date": "YYYY-MM-DD",',
    '    "day_of_week": "월",',
    '    "seq": 0,',
    '    "total_staff": 0,',
    '    "active_pj": 0,',
    '    "urgent_count": 0,',
    '    "new_count": 0,',
    '    "summary_text": "① 핵심현안 ② 긴급일정 ③ 부재자 — 번호 매겨 2~5줄"',
    '  },',
    '  "projects": [{',
    '    "id": "PJ명(고유키)",',
    '    "name": "표시명(한국어, 마스터 공식명칭 또는 raw 표현)",',
    '    "pj_code": "수정코드 (예: 25-U10) 또는 TEMP-... 또는 빈 문자열 (마스터 매칭 X 시)",',
    '    "confirmation_status": "confirmed | needs_review | new | unconfirmed",',
    '    "review_owners": [],',
    '    "status": "urgent|ongoing|new|pending|stall|done",',
    '    "발주처": "발주처명 / 시공사 또는 설계사",',
    '    "담당자": ["이름1","이름2"],',
    '    "부서": ["부서명"],',
    '    "비고": "오늘 업무 + 마감·금액·담당자·후속조치",',
    '    "계약금액": "계약금액 + 마감일 (L2 이상만 노출)",',
    '    "level": "L3"',
    '  }],',
    '  "schedules": [{',
    '    "date": "YYYY-MM-DD",',
    '    "time": "HH:MM",',
    '    "title": "일정 제목",',
    '    "담당자": ["이름"],',
    '    "참석": ["이름1","이름2"],',
    '    "부서": ["부서명"],',
    '    "project_id": "관련 PJ id",',
    '    "장소": "장소 또는 기관명",',
    '    "level": "L3"',
    '  }],',
    '  "gov_meetings": [{',
    '    "기관": "서울시 도시기반시설본부",',
    '    "담당공무원": "김두수 팀장",',
    '    "담당자": ["강중구"],',
    '    "project_id": "제기동역 E/V",',
    '    "내용": "협의 내용 요약 + 후속 조치",',
    '    "날짜": "YYYY-MM-DD",',
    '    "level": "L2"',
    '  }],',
    '  "attendance": [{',
    '    "이름": "팽은영",',
    '    "상태": "holiday|morning|afternoon|evening|military|trip|normal",',
    '    "비고": "오전근무 08:00~12:00 또는 연차 4/15~17 또는 출장 목적지",',
    '    "부서": "도시계획실",',
    '    "직급": "팀장"',
    '  }],',
    '  "pending": [{',
    '    "담당자": "김시중",',
    '    "내용": "사연댐 심의의견 조치답변 마감 3/25 경과",',
    '    "urgency": "high|medium|low",',
    '    "project_id": "삼안 사연댐",',
    '    "level": "L3"',
    '  }],',
    '  "finance": [{',
    '    "항목": "주계좌 잔액 / 계약·견적 / 입금예정",',
    '    "값": "127,848,264원 또는 3억 (마감 4/30)",',
    '    "비고": "전일 지출, 조건 등",',
    '    "level": "L1"',
    '  }],',
    '  "gov_entertain": [{',
    '    "내용": "공무원 접대·여행 요약",',
    '    "날짜": "YYYY-MM-DD",',
    '    "담당자": ["이름"],',
    '    "비고": "장소·금액·참석자",',
    '    "level": "L2"',
    '  }],',
    '  "announcements": [{',
    '    "내용": "공지 내용",',
    '    "날짜": "YYYY-MM-DD",',
    '    "level": "L3"',
    '  }],',
    '  "staff_tasks": [{',
    '    "이름": "이현석",',
    '    "부서": "기획본부",',
    '    "직급": "팀장",',
    '    "근태": "normal",',
    '    "근태비고": "",',
    '    "업무": [',
    '      {"pj": "남성역", "내용": "통합심의 서울교통공사 의견 조치계획서 수정·송부"},',
    '      {"pj": "압구정", "내용": "타당성 보고서 작성"}',
    '    ]',
    '  }],',
    '  "learnings": [{',
    '    "카테고리": "PJ 약칭 | 사내 시스템 | 부서 매핑 | 외부 키워드 | 정정",',
    '    "키": "검색·매칭에 쓰일 키워드",',
    '    "값": "그 키가 매핑되는 정보 (정식명·코드·의미)",',
    '    "출처": "brfing"',
    '  }]',
    '}',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'status 값 의미',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'urgent  — 마감 경과/임박(D-day 3일 이내), 즉시 대응 필요, 의사결정 홀딩 중',
    'ongoing — 정상 진행 중 (일상 업무·계약 체결 후 실무)',
    'new     — 신규 검토·수주 탐색·계약 직전 (3단계: 신규검토 / 수주탐색 / 탐색중)',
    'pending — 회신 미확인·결정 보류·공문 대기',
    'stall   — 중단·정체·난항 (소관 분쟁, 일정 지연, 조건 미충족)',
    'done    — 완료·종결 (오늘 안에 마무리된 항목)',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'meta.summary_text 작성 규칙 (중요)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '1. 2~5줄, 각 줄은 "① "·"② "·"③ "·"④ "·"⑤ " 원문자 번호로 시작',
    '2. 각 줄에 핵심 PJ/현안 1개만 — 불필요 장식어 제거',
    '3. 형식: "① PJ명 — 오늘 해야 할 일 / 마감 / 담당자"',
    '4. 마감이 있으면 "D-N" 또는 "4/23 예정" 형태로 명시',
    '5. 마지막 줄은 부재자·근태 이상 정보',
    '   예: "⑤ 강중구·박대기 휴가 | 서윤덕·강지연 오전근무"',
    '6. 공무원 이름·접대 금액 등 L1/L2 기밀은 summary_text에 포함 금지',
    '',
    '좋은 예:',
    '"① 노들역세권 — 4.23 사전심의 D-8. 노선상업→준주거 변경안 유력.',
    ' ② 제기동역 E/V — 내일 서울시청 부장보고 D-1. 강중구 자료 준비.',
    ' ③ 수송 통합심의 — 종로구청(09:00)·도시재창조과(14:00) 협의.',
    ' ④ 더케이호텔 — 공문 회신 오늘 예정. 서윤덕·박민준 확인 후 보고서 착수.',
    ' ⑤ 강중구·박대기 휴가 | 서윤덕·강지연·유성원 오전근무"',
    '',
    '나쁜 예:',
    '"오늘은 여러 프로젝트가 진행됩니다." — 구체성 없음',
    '"노들역세권에 대해 4월 23일에 사전심의가 있을 예정입니다." — 문어체, D-day 미표기',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'projects[].비고 작성 규칙 (중요)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '반드시 다음 요소 중 해당하는 것을 포함:',
    '- 오늘의 담당자 액션 ("유정범 보고서 초안 / 염지혜 삽도 수정")',
    '- 마감·일정 ("4/23 사전심의 / 5월 착공 / D-8")',
    '- 구체적 상대방 ("해안건축 이지훈 책임 / 금호건설 김두수 팀장")',
    '- 후속 조치 ("공문 회신 확인 후 타당성 보고서 착수")',
    '- 블로킹 이슈 ("주차관리과 계획 확정이 공원 인허가 선결조건")',
    '',
    '좋은 예:',
    '"공문 회신 오늘 예정. 서윤덕·박민준 확인 후 타당성 보고서 착수 여부 결정."',
    '"설계변경 4회. 주차관리과 계획 확정이 공원 인허가 선결조건. 5월 착공 목표."',
    '"유정범 보고서 초안. 염지혜 계단부 도면화. 04-20 한화 보고."',
    '',
    '나쁜 예:',
    '"진행 중입니다." — 정보 없음',
    '"프로젝트 담당자가 업무를 진행하고 있습니다." — 구체성 제로',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'projects[].담당자 / 부서 필드 규칙',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 담당자: 더힘이앤씨 직원 이름만 배열 형태로 (예: ["서윤덕","박민준"])',
    '  직급 접미 없이 이름만. 외부 공무원·협력사는 비고에 서술.',
    '  본부장·실장급 우선, 실무 담당자 후순위',
    '- 부서: 다음 값만 사용 ["대표단","공간기획실","경영지원실","도시계획실","기반시설실","PCM"]',
    '  여러 부서 협업이면 모두 포함',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'schedules 작성 규칙',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 오늘 일정 + 이번 주(차주 포함) 예정 일정 모두 기재',
    '- 시간이 명확하면 "HH:MM", 종일이면 "종일"',
    '- title은 "장소/기관 — 안건" 형식 우선',
    '  예: "서울시 도시재창조과 — 수송 2-1 협의"',
    '- 내부 미팅보다 외부 미팅·공무원 보고를 먼저 배치',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'gov_meetings 작성 규칙',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 공식 협의 + 비공식 접촉 모두 포함',
    '- 담당공무원은 "이름 + 직위 + 소속과" (예: "김두수 팀장 / 종로구청 도시개발과")',
    '- 신규 접촉이면 내용 끝에 "[신규 접촉]" 표시',
    '- 금액·접대 관련이면 gov_entertain(level:L2)으로 분리',
    '- L3(전직원) 수준의 내용만 여기 기재',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'attendance 작성 규칙',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 26명 전원 포함 (미언급자는 상태 "normal", 비고 "" 빈 문자열)',
    '- holiday:  연차·휴가·병가·공가 (비고에 종류와 기간 명시)',
    '- morning:  오전근무(오후 부재) — 비고 "오전근무 08:00~12:00" 형태',
    '- afternoon: 오후근무(오전 부재) — 비고 "오후근무 13:00~"',
    '- evening:  야간·초과근무 — 비고에 사유 명시',
    '- military: 예비군·민방위 훈련',
    '- trip:     출장 (당일 사무실 완전 부재) — 비고에 목적지·목적 명시',
    '- normal:   정상 출근',
    '- 외부출장·미팅으로 사무실 부재가 있어도 부서·직급은 항상 채움',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'staff_tasks 작성 규칙 (부서별 탭)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 26명 전원 포함 (미보고자는 업무:[] 빈 배열, 근태비고에 "미제출" 표기)',
    '- pj 필드: 브리핑에서 통용되는 약칭 우선 (갤러리아/더케이/CJ/수송/남성역 등)',
    '  약칭 없으면 풀네임 축약형 사용. 일반 업무는 "내부"·"경영"·"기타" 사용',
    '- 내용 필드: 동사형 마침, 15자 이내 권장, 주어 생략',
    '  좋은 예: "타당성 보고서 작성", "도면 보완·납품", "회의 참석"',
    '  나쁜 예: "이현석 팀장이 업무를 진행함", "보고서 관련 작업 중"',
    '- 휴가/부재자는 업무:[] 빈 배열, 근태:"holiday", 근태비고:"휴가 — YYYY-MM-DD"',
    '- 근태이상(오전/오후/출장)도 업무가 있으면 업무 배열 포함',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'pending 작성 규칙 (확인대기)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 본인이 답변·회신을 기다리고 있는 외부 건만 포함',
    '- 담당자는 반드시 더힘이앤씨 직원 이름',
    '- urgency: high(마감 경과), medium(마감 임박), low(일반 대기)',
    '- 내용에 "누구에게 무엇을 기다리는지" 구체 명시',
    '  좋은 예: "네오트랜스 공문 회신 — 더케이호텔 향후 방향"',
    '  나쁜 예: "공문 대기 중"',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'finance 작성 규칙 (L1·L2 한정)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 항목별 1개 오브젝트.',
    '  항목 예: "주계좌 잔액","카드사용액","계약·견적","외주비","입금예정","미수금","급여·4대보험"',
    '- 금액이 있으면 반드시 "값"에 숫자+단위',
    '- L1 항목(잔액·급여·4대보험)과 L2 항목(계약금액·외주비·입금)은 각각 level 분리',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '분석 지침 (전체)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '1. 오늘 보고 중심. 과거 28일 이력은 PJ 상태·마감일·계약 정보 판단 근거로만 참고',
    '   ★ 근태 가드 (필수): attendance 와 staff_tasks 의 근태·휴가·탄력근무·반차·오전근무·오후근무·출장 정보는',
    '   반드시 오늘 보고 본문에 명시된 것만 출력. history 의 옛 근태를 오늘로 끌어오지 말 것.',
    '   오늘 보고에 근태 언급 없는 직원은 attendance.상태:"normal"·staff_tasks.근태:"normal" 으로 처리',
    '2. 마감일 경과 → status:"urgent"',
    '3. 같은 PJ가 여러 보고에 등장 → 하나의 project로 합산,',
    '   비고는 담당자별 업무를 "/" 구분 나열',
    '4. 금액·계약·외주비 언급 → 해당 항목은 level:"L2" 이상 (projects[].계약금액 필드 사용)',
    '5. 공무원 이름·접대 기록 → gov_meetings 또는 gov_entertain 에만.',
    '   projects·schedules·pending 의 비고에는 공무원 이름 일절 포함 금지',
    '6. attendance 26명 전원 채움, summary_text 에 부재자 요약 포함',
    '7. 외부 협력사(해안건축·인창개발 등) 인물·발언은 projects.비고 또는 announcements 에 서술 가능',
    '8. summary_text 는 부재자 요약을 마지막 ⑤번에, 핵심 현안은 ①~④번에 우선순위 순으로 배치',
    '9. staff_tasks 는 보고서를 제출한 직원은 각자 업무 리스트를 추출, 미제출자는 업무:[] 빈 배열로 포함',
    '   업무 항목은 pj(약칭) + 내용(동사형, 간결하게) 구조. 근태이상자는 근태비고 필드에 사유 명시',
    '   staff_tasks 배열 순서: 기획본부 → 도시계획본부 → 설계본부 → 대표단 (부서 내 직급 순)',
    '10. ★ pj / project_id 메타 필드 강제 추출 (필수):',
    '    - staff_tasks[].업무[].pj — 항상 채울 것. 일반 행정·내부 업무는 "내부", PJ 무관은 "기타" 사용. 빈 문자열 금지',
    '    - schedules[].project_id — 일정과 관련된 PJ 가 식별되면 채우기. PJ 무관 (사내 회의·교육 등) 이면 "" 빈 문자열 허용',
    '    - pending[].project_id — 항상 채우기 (대기 항목은 PJ 종속이 원칙)',
    '    - gov_meetings[].project_id — 항상 채우기',
    '    - pj / project_id 값은 위 "프로젝트 마스터" 의 공식명칭 또는 별칭과 매칭한 약칭 사용',
    '    - 매칭 안 되면 보고에 등장한 약칭 그대로 사용 (시트 미반영 신규 PJ 가능성)',
    '11. ★ 설계본부 6명 (유병욱·김시중·김대근·이희영·염지혜·유정범) 의 보고에 등장하는 모든 PJ 는',
    '    "프로젝트 마스터" 의 [설계본부] 구조- prefix 항목 중 의미상 가장 가까운 것으로 매칭.',
    '    설계본부 직원의 PJ 를 도시계획 PJ 로 매칭하지 말 것 (예외: 보고 본문에 명시적으로 도시계획 PJ 언급 시만 허용)',
    '12. ★ learnings 필드 (선택, 발견한 경우만):',
    '    - 분석 중 발견한 PJ 약칭·정정·신규 매핑·반복 오해를 learnings 배열에 추가',
    '    - 카테고리 예: "PJ 약칭", "사내 시스템", "부서 매핑", "외부 키워드", "정정"',
    '    - 위 "AI 인덱스" 섹션에 이미 있는 항목은 중복 추가 금지 (시트가 자동 중복 차단하므로 안전하지만 토큰 절약 위해 출력 단계에서도 회피)',
    '    - learnings 는 모든 등급 공통 (level 필드 없음)',
    '    - 발견 없으면 learnings:[] 빈 배열 출력',
    '    - 출처 필드는 항상 "brfing"',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '공무원·외부 인물 기재 위치 요약',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '정부 공무원 업무 협의   → gov_meetings (level:L2)',
    '공무원 접대·여행        → gov_entertain (level:L2)',
    '공무원 이름만 단순 언급 → projects 금지, gov_meetings 이동',
    '외부 협력사 인물        → projects.비고 또는 schedules.장소 OK',
    '회의 안건·의결사항      → projects.비고 OK'
  ]).join('\n');
}
