// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 리멤버 팀명함첩 Open API 동기화 (2026-05-07 신설)
// 가이드: 리멤버 팀명함첩 Open API v1.5.0 (2024-03-06)
//
// 흐름:
//   1) setupRememberSheet — 정리본 시트의 기존 헤더 정비 + api_* 컬럼 추가 (1회)
//   2) fullSync           — 전체 스택 fetch (첫 실행, ~1700+ 스택)
//   3) dailySync          — 24h 트리거. last sync 이후 변경분만 fetch
//
// Script Property 필요:
//   - REMEMBER_CLIENT_ID
//   - REMEMBER_CLIENT_SECRET
//   - REMEMBER_SHEET_ID       (정리본 → Google Sheets 변환된 ID)
//   - REMEMBER_SHEET_GID      (작업할 탭의 gid — URL 의 ?gid=N 부분. 미설정 시 행 수 가장 많은 시트 자동 선택)
//   - REMEMBER_LAST_SYNC      (자동 갱신 — 마지막 fetch 시점, ISO 8601)
//
// 매칭 키 = (이름 + 휴대폰 normalized) — 리멤버의 스택 병합 기준과 동일
// 사용자 가공 컬럼 (회사 통일·참여 PJ·구분) 은 절대 안 건드림.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var REMEMBER_API_BASE = 'https://open-api-teambook.rememberapp.co.kr';
var REMEMBER_USER_AGENT = 'thehim-himclaude/1.0';
var REMEMBER_PER_PAGE = 500;        // API 최대값
var REMEMBER_GAS_TIMEOUT_MS = 5 * 60 * 1000; // GAS 트리거 6분 한도 안에서

// 시트 헤더 — 사용자 가공 컬럼 + API hidden 컬럼 + 인명 병합 컬럼
// (변지민님 정리본의 깨진 헤더 __EMPTY* 등을 정비)
var REMEMBER_SHEET_HEADERS = [
  // ── 사용자 가공 (변지민 수기 작업 결과 — 절대 안 건드림) ──
  '구분', '이름', '휴대폰', '회사', '부서', '직함', '메일 주소',
  '참여 프로젝트1', '참여 프로젝트2', '참여 프로젝트3', '참여 프로젝트4', '참여 프로젝트5',
  '특이사항', '비고',
  // ── API hidden 컬럼 (RememberSync 가 갱신) ──
  'api_stack_id', 'api_updated_at',
  'api_company_raw', 'api_dept_raw', 'api_role_raw', 'api_email_raw', 'api_mobile_raw',
  'api_status',   // active | trashed | deleted
  // ── 인명 병합 컬럼 (L2 승인 시 L2Review.js 가 갱신, 2026-05-12 신설) ──
  'merge_canonical_id',  // 자기 자신이면 = 자기 api_stack_id (canonical)
  'merge_note',          // "2026-05-13 L2 윤이서 승인 — 해안→서울시 이직" (사람 읽는 한 줄)
  'merge_status',        // canonical | duplicate_of:stack_X | distinct_confirmed | (빈칸 = 미검토)
  'distinct_from_ids'    // 콤마 구분. 양방향 기록
];

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 진입점
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function fullSync() {
  Logger.log('[RememberSync] fullSync 시작 — 전체 스택 fetch');
  return _doSync(null);  // start_at 미설정 = 1970-01-01 부터 = 전체
}

function dailySync() {
  var props = PropertiesService.getScriptProperties();
  var lastSync = props.getProperty('REMEMBER_LAST_SYNC');
  if (!lastSync) {
    Logger.log('[RememberSync] REMEMBER_LAST_SYNC 미설정 — fullSync 로 진행');
    return fullSync();
  }
  Logger.log('[RememberSync] dailySync 시작 — start_at=' + lastSync);
  return _doSync(lastSync);
}

function _doSync(startAt) {
  var startedAt = new Date();
  var sheet = _getRememberSheet_();
  if (!sheet) throw new Error('REMEMBER_SHEET_ID 미설정 또는 시트 read 실패. Script Property 확인 필요.');

  // merge_* 컬럼 자동 확장 (시트 폭이 22 면 26 으로 헤더 추가)
  _ensureMergeColumns_(sheet);

  // 시트 데이터 통째 read — 명시적 폭 = REMEMBER_SHEET_HEADERS.length 로 모든 row 26 칸 보장
  var lastRow = sheet.getLastRow();
  if (lastRow === 0) throw new Error('시트가 비어있음. setupRememberSheet 먼저 실행 필요.');
  var data = sheet.getRange(1, 1, lastRow, REMEMBER_SHEET_HEADERS.length).getValues();
  var headers = data[0].map(function(h) { return String(h || '').trim(); });
  var col = {};
  headers.forEach(function(h, i) { col[h] = i; });
  var nCols = REMEMBER_SHEET_HEADERS.length;

  // 매칭 인덱스 구성 — 행 인덱스 = data 배열 기준 (0=헤더)
  var idx = _buildIndexFromData_(data, col);
  Logger.log('[RememberSync] 기존 시트 행 수: ' + (data.length - 1) + ' / 매칭 키 인덱스: ' + Object.keys(idx.byKey).length);

  var stats = { fetched: 0, updated: 0, inserted: 0, trashed_skip: 0, deleted_skip: 0, page_count: 0 };
  var page = 1;
  var totalPages = 1;
  var endAtIso = _toIsoKst_(startedAt);
  var hitTimeLimit = false;

  while (page <= totalPages) {
    // 30초 여유 — batch write 시간 확보
    if (Date.now() - startedAt.getTime() > REMEMBER_GAS_TIMEOUT_MS - 30000) {
      hitTimeLimit = true;
      Logger.log('[RememberSync] 시간 한도 임박 — page ' + page + ' 에서 중단');
      break;
    }
    var resp = _callRememberApi_(startAt, endAtIso, page, REMEMBER_PER_PAGE);
    if (resp.error) throw new Error('API 오류: ' + JSON.stringify(resp.error));
    var stacks = resp.stacks || [];
    var meta   = resp.metainfo || {};
    totalPages = parseInt(meta.total_pages || 1);
    stats.page_count++;
    stats.fetched += stacks.length;
    Logger.log('[RememberSync] page ' + page + '/' + totalPages + ' — ' + stacks.length + ' 스택');

    stacks.forEach(function(stack) {
      var result = _planUpsertInMemory_(stack, data, idx, col, nCols);
      stats[result] = (stats[result] || 0) + 1;
    });
    page++;
  }

  // 일괄 write — 시트 통째 한 번에 setValues
  Logger.log('[RememberSync] batch write — ' + (data.length - 1) + ' 행 적용');
  sheet.getRange(1, 1, data.length, nCols).setValues(data);

  // 한도 도달 시에는 LAST_SYNC 갱신 X — 다음 ▶ 가 다시 처음부터 (중복은 인덱스로 회피됨)
  if (!hitTimeLimit) {
    PropertiesService.getScriptProperties().setProperty('REMEMBER_LAST_SYNC', endAtIso);
    Logger.log('[RememberSync] REMEMBER_LAST_SYNC = ' + endAtIso);
  } else {
    Logger.log('[RememberSync] 한도 도달 — LAST_SYNC 미갱신. 다시 ▶ 하면 처음부터 (이미 갱신된 행은 idx 매칭으로 update 만, 중복 X)');
  }

  Logger.log('[RememberSync] 완료 — ' + JSON.stringify(stats));
  return stats;
}

// ── 메모리 작업 helpers ─────────────────────────

function _buildIndexFromData_(data, col) {
  var byStackId = {};
  var byKey     = {};
  var byEmail   = {};
  for (var r = 1; r < data.length; r++) {
    var row = data[r];
    var stackId = String(row[col['api_stack_id']] || '').trim();
    if (stackId) byStackId[stackId] = r;
    var name = String(row[col['이름']] || '').trim();
    var mob  = _normMobile_(String(row[col['휴대폰']] || row[col['api_mobile_raw']] || ''));
    if (name && mob) byKey[name + '|' + mob] = r;
    var email = _normEmail_(String(row[col['메일 주소']] || row[col['api_email_raw']] || ''));
    if (name && email) byEmail[name + '|' + email] = r;
  }
  return { byStackId: byStackId, byKey: byKey, byEmail: byEmail };
}

function _planUpsertInMemory_(stack, data, idx, col, nCols) {
  var card = stack.main_card || {};
  var name = String(card.name || '').trim();
  if (!name && !stack.trashed_at && !stack.deleted_at) return 'skipped';

  var stackId   = String(stack.id);
  var mobNorm   = card.mobile && card.mobile.normalized_number ? String(card.mobile.normalized_number) : '';
  var emailNorm = _normEmail_(String(card.email || ''));
  var keyMob    = mobNorm   ? name + '|' + mobNorm   : '';
  var keyEmail  = emailNorm ? name + '|' + emailNorm : '';

  var rowIdx = idx.byStackId[stackId]
            || (keyMob   ? idx.byKey[keyMob]     : null)
            || (keyEmail ? idx.byEmail[keyEmail] : null);

  var status = stack.deleted_at ? 'deleted' : (stack.trashed_at ? 'trashed' : 'active');
  var apiVals = {
    api_stack_id:    stackId,
    api_updated_at:  String(stack.updated_at || ''),
    api_company_raw: String(card.company    || ''),
    api_dept_raw:    String(card.department || ''),
    api_role_raw:    String(card.position   || ''),
    api_email_raw:   String(card.email      || ''),
    api_mobile_raw:  mobNorm,
    api_status:      status
  };

  if (rowIdx) {
    var row = data[rowIdx];
    Object.keys(apiVals).forEach(function(k) {
      if (col[k] !== undefined) row[col[k]] = apiVals[k];
    });
    // 빈 셀 보강 (옛 행에 이름·휴대폰·메일 비어있으면 채움)
    if (col['이름']      !== undefined && !row[col['이름']])      row[col['이름']]      = name;
    if (col['휴대폰']    !== undefined && !row[col['휴대폰']]    && card.mobile && card.mobile.national_number) row[col['휴대폰']]    = _formatMobile_(card.mobile.national_number);
    if (col['메일 주소'] !== undefined && !row[col['메일 주소']] && card.email)                                  row[col['메일 주소']] = card.email;
    return 'updated';
  }

  if (status === 'trashed') return 'trashed_skip';
  if (status === 'deleted') return 'deleted_skip';

  // 신규 행 — data 배열에 직접 push
  var newRow = new Array(nCols);
  for (var i = 0; i < nCols; i++) newRow[i] = '';
  function setCol(h, v) { if (col[h] !== undefined) newRow[col[h]] = v; }
  setCol('이름',       name);
  setCol('휴대폰',     card.mobile && card.mobile.national_number ? _formatMobile_(card.mobile.national_number) : '');
  setCol('회사',       apiVals.api_company_raw);
  setCol('부서',       apiVals.api_dept_raw);
  setCol('직함',       apiVals.api_role_raw);
  setCol('메일 주소',  apiVals.api_email_raw);
  Object.keys(apiVals).forEach(function(k) { setCol(k, apiVals[k]); });
  data.push(newRow);
  var newRowIdx = data.length - 1;
  idx.byStackId[stackId] = newRowIdx;
  if (keyMob)   idx.byKey[keyMob]     = newRowIdx;
  if (keyEmail) idx.byEmail[keyEmail] = newRowIdx;
  return 'inserted';
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// merge_* 컬럼 자동 확장 (2026-05-12)
// 시트 폭이 22 = 옛 헤더 → 26 = 신 헤더로 확장. 자동 멱등 — 26+ 이면 noop.
// dailySync/_doSync 시작 시 자동 호출.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function _ensureMergeColumns_(sheet) {
  var lastCol = sheet.getLastColumn();
  var targetCols = REMEMBER_SHEET_HEADERS.length;

  // 안전 진단 — 23~26 위치에 사용자가 별도 데이터 적은 적 있는지 확인 (헤더 + 첫 5행 sample)
  if (lastCol >= 23) {
    var probeRows = Math.min(sheet.getLastRow(), 6);
    var probe = sheet.getRange(1, 23, probeRows, Math.min(4, lastCol - 22)).getValues();
    var hasUnknownData = false;
    var hasExpectedHeaders = true;
    var expectedH = REMEMBER_SHEET_HEADERS.slice(22);
    // 헤더 일치 여부
    for (var i = 0; i < 4 && i < probe[0].length; i++) {
      if (String(probe[0][i] || '').trim() !== expectedH[i]) hasExpectedHeaders = false;
    }
    // 데이터 행 sample 에 알 수 없는 값 있는지
    for (var r = 1; r < probe.length; r++) {
      for (var c = 0; c < probe[r].length; c++) {
        var v = String(probe[r][c] || '').trim();
        if (v && !v.match(/^(canonical|duplicate_of:|distinct_confirmed|stack_)/)) {
          hasUnknownData = true;
          break;
        }
      }
      if (hasUnknownData) break;
    }
    if (hasUnknownData && !hasExpectedHeaders) {
      Logger.log('[_ensureMergeColumns_] ⚠️ 23~26 위치에 알 수 없는 데이터 발견. 변지민 수동 점검 필요. 자동 덮어쓰기 중단.');
      Logger.log('[_ensureMergeColumns_] sample: ' + JSON.stringify(probe));
      throw new Error('23~26 컬럼에 사용자 데이터로 의심되는 값 존재. RememberSync.js 의 _ensureMergeColumns_ 로그 확인 후 수동 대응 필요.');
    }
  }

  if (lastCol >= targetCols) {
    // 이미 26 컬럼 이상 — 헤더만 점검 (merge_* 4개 비어있으면 채움)
    var existing = sheet.getRange(1, 1, 1, targetCols).getValues()[0];
    var needFix = false;
    for (var i = 22; i < targetCols; i++) {
      if (String(existing[i] || '').trim() !== REMEMBER_SHEET_HEADERS[i]) { needFix = true; break; }
    }
    if (needFix) {
      sheet.getRange(1, 23, 1, 4).setValues([REMEMBER_SHEET_HEADERS.slice(22)]);
      Logger.log('[_ensureMergeColumns_] 23~26 헤더 보정 (빈칸·오타)');
    }
    return;
  }
  // 22 컬럼 → 26 컬럼으로 헤더 확장
  sheet.getRange(1, 23, 1, 4).setValues([REMEMBER_SHEET_HEADERS.slice(22)]);
  // 시트 너비 조절 — merge_* 컬럼은 좁게
  for (var c = 23; c <= 26; c++) sheet.setColumnWidth(c, 130);
  Logger.log('[_ensureMergeColumns_] 시트 헤더 ' + lastCol + ' → ' + targetCols + ' 컬럼으로 확장');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 시트 헤더 정비 (1회 실행)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function setupRememberSheet() {
  var sheet = _resolveRememberSheet_();
  var oldName = sheet.getName();
  Logger.log('[setupRememberSheet] 작업 대상 탭: "' + oldName + '" (' + (sheet.getLastRow() - 1) + ' 행)');
  var existing = sheet.getDataRange().getValues();
  if (existing.length === 0) {
    sheet.appendRow(REMEMBER_SHEET_HEADERS);
    return '빈 시트 — 새 헤더로 초기화';
  }

  // 기존 헤더 매핑 (구컬럼 → 신컬럼)
  var oldHeader = existing[0].map(function(h) { return String(h || '').trim(); });
  var oldIdx = {};
  oldHeader.forEach(function(h, i) { oldIdx[h] = i; });

  // 매핑 — 변지민 정리본의 깨진 헤더를 새 헤더로
  var mapPairs = [
    ['구분',                    '구분'],
    ['이름',                    '이름'],
    ['휴대폰',                  '휴대폰'],
    ['회사',                    '회사'],
    ['부서',                    '부서'],   // 옛 ' 부서' 포함
    [' 부서',                   '부서'],
    ['직함',                    '직함'],
    ['메일 주소',               '메일 주소'],
    ['전자 메일 주소',          '메일 주소'],
    ['참여 프로젝트',           '참여 프로젝트1'],
    ['__EMPTY',                 '참여 프로젝트2'],
    ['__EMPTY_1',               '참여 프로젝트3'],
    ['__EMPTY_2',               '참여 프로젝트4'],
    ['__EMPTY_3',               '참여 프로젝트5'],
    ['특이사항',                '특이사항'],
    ['비고',                    '비고']
  ];
  var oldToNew = {};
  mapPairs.forEach(function(p) { if (oldIdx.hasOwnProperty(p[0])) oldToNew[oldIdx[p[0]]] = p[1]; });

  // 새 행 데이터 빌드
  var newRows = [REMEMBER_SHEET_HEADERS.slice()];
  for (var r = 1; r < existing.length; r++) {
    var oldRow = existing[r];
    var newRow = REMEMBER_SHEET_HEADERS.map(function() { return ''; });
    for (var c = 0; c < oldRow.length; c++) {
      var newCol = oldToNew[c];
      if (!newCol) continue;
      var newColIdx = REMEMBER_SHEET_HEADERS.indexOf(newCol);
      if (newColIdx >= 0) newRow[newColIdx] = String(oldRow[c] || '').trim();
    }
    newRows.push(newRow);
  }

  // 시트 통째 덮어쓰기. clear() 는 컨텐츠+서식만 제거 — 데이터 검증·조건부 서식은 별도로 제거해야 setValues 충돌 X.
  // (정리본 시트의 일부 컬럼 — 예: 특이사항 ○/△/x — 에 데이터 검증 규칙 있음)
  sheet.clear();
  sheet.getRange(1, 1, sheet.getMaxRows(), sheet.getMaxColumns()).clearDataValidations();
  try { sheet.clearConditionalFormatRules(); } catch(e) { /* method 없는 환경 무시 */ }
  sheet.getRange(1, 1, newRows.length, REMEMBER_SHEET_HEADERS.length).setValues(newRows);
  sheet.setFrozenRows(1);
  // api_* 컬럼은 열 너비 좁게 (시각 정리)
  REMEMBER_SHEET_HEADERS.forEach(function(h, i) {
    if (h.indexOf('api_') === 0) sheet.setColumnWidth(i + 1, 110);
  });

  Logger.log('[setupRememberSheet] ' + oldName + ' 정비 완료 — ' + (newRows.length - 1) + ' 행 + ' + REMEMBER_SHEET_HEADERS.length + ' 컬럼');
  return '정비 완료: ' + (newRows.length - 1) + ' 행';
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// API 호출
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function _callRememberApi_(startAt, endAt, page, per) {
  var props = PropertiesService.getScriptProperties();
  var clientId  = props.getProperty('REMEMBER_CLIENT_ID');
  var secretKey = props.getProperty('REMEMBER_CLIENT_SECRET');
  if (!clientId || !secretKey) {
    throw new Error('REMEMBER_CLIENT_ID / REMEMBER_CLIENT_SECRET 미등록. Script Property 확인.');
  }

  var url = REMEMBER_API_BASE + '/stacks.json?page=' + (page || 1) + '&per=' + (per || REMEMBER_PER_PAGE);
  if (startAt) url += '&start_at=' + encodeURIComponent(startAt);
  if (endAt)   url += '&end_at='   + encodeURIComponent(endAt);

  var resp = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: {
      'API-CLIENT-ID':     clientId,
      'API-CLIENT-SECRET': secretKey,
      'user-agent':        REMEMBER_USER_AGENT
    },
    muteHttpExceptions: true
  });

  var code = resp.getResponseCode();
  var body = resp.getContentText();
  if (code >= 400) {
    return { error: { http: code, body: body.substring(0, 500) } };
  }
  try {
    return JSON.parse(body);
  } catch(e) {
    return { error: { parse: e.message, body: body.substring(0, 500) } };
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 시트 인덱스 + upsert
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function _getRememberSheet_() {
  try { return _resolveRememberSheet_(); }
  catch(e) {
    Logger.log('[RememberSync] _getRememberSheet_ 실패: ' + e.message);
    return null;
  }
}

// 정확한 작업 대상 탭 결정 — gid 우선, 미설정 시 행 수 가장 많은 시트 자동 선택 (안전 가드)
function _resolveRememberSheet_() {
  var props = PropertiesService.getScriptProperties();
  var sheetId = props.getProperty('REMEMBER_SHEET_ID');
  if (!sheetId) throw new Error('REMEMBER_SHEET_ID 미설정. Script Property 등록 필요.');
  var ss = SpreadsheetApp.openById(sheetId);
  var gid = props.getProperty('REMEMBER_SHEET_GID');
  if (gid) {
    var gidNum = parseInt(gid, 10);
    var sheets = ss.getSheets();
    for (var i = 0; i < sheets.length; i++) {
      if (sheets[i].getSheetId() === gidNum) return sheets[i];
    }
    throw new Error('REMEMBER_SHEET_GID=' + gid + ' 에 해당하는 탭 없음. URL 확인 필요.');
  }
  // gid 미설정 → 행 수 가장 많은 시트 자동 선택 (안전 fallback)
  var sheets = ss.getSheets();
  if (sheets.length === 0) throw new Error('스프레드시트에 시트 0개');
  var best = sheets[0], bestRows = best.getLastRow();
  for (var i = 1; i < sheets.length; i++) {
    var r = sheets[i].getLastRow();
    if (r > bestRows) { best = sheets[i]; bestRows = r; }
  }
  Logger.log('[RememberSync] gid 미설정 — 자동 선택: "' + best.getName() + '" (' + bestRows + ' 행)');
  return best;
}

function _buildSheetIndex_(sheet) {
  var data = sheet.getDataRange().getValues();
  if (data.length === 0) return { byStackId: {}, byKey: {}, byEmail: {}, headers: REMEMBER_SHEET_HEADERS, totalRows: 0 };
  var headers = data[0].map(function(h) { return String(h || '').trim(); });
  var col = {};
  headers.forEach(function(h, i) { col[h] = i; });
  var byStackId = {};
  var byKey     = {};   // 이름+휴대폰 normalized (1차 매칭)
  var byEmail   = {};   // 이름+이메일 lower (2차 매칭 — 휴대폰 없는 행 fallback)
  for (var r = 1; r < data.length; r++) {
    var row = data[r];
    var stackId = String(row[col['api_stack_id']] || '').trim();
    if (stackId) byStackId[stackId] = r + 1;
    var name = String(row[col['이름']] || '').trim();
    var mob  = _normMobile_(String(row[col['휴대폰']] || row[col['api_mobile_raw']] || ''));
    if (name && mob) byKey[name + '|' + mob] = r + 1;
    var email = _normEmail_(String(row[col['메일 주소']] || row[col['api_email_raw']] || ''));
    if (name && email) byEmail[name + '|' + email] = r + 1;
  }
  return { byStackId: byStackId, byKey: byKey, byEmail: byEmail, headers: headers, col: col, totalRows: data.length - 1 };
}

function _upsertStack_(sheet, idx, stack) {
  var card = stack.main_card || {};
  var name = String(card.name || '').trim();
  if (!name && !stack.trashed_at && !stack.deleted_at) return 'skipped';

  var stackId   = String(stack.id);
  var mobNorm   = card.mobile && card.mobile.normalized_number ? String(card.mobile.normalized_number) : '';
  var emailNorm = _normEmail_(String(card.email || ''));
  var keyMob    = mobNorm   ? name + '|' + mobNorm   : '';
  var keyEmail  = emailNorm ? name + '|' + emailNorm : '';

  // 매칭 행 찾기 — stack_id (1순위) → 이름+휴대폰 (2순위) → 이름+이메일 (3순위, 휴대폰 없는 행 fallback)
  var rowIdx = idx.byStackId[stackId]
            || (keyMob   ? idx.byKey[keyMob]     : null)
            || (keyEmail ? idx.byEmail[keyEmail] : null);

  var status = stack.deleted_at ? 'deleted' : (stack.trashed_at ? 'trashed' : 'active');
  var apiVals = {
    api_stack_id:    stackId,
    api_updated_at:  String(stack.updated_at || ''),
    api_company_raw: String(card.company    || ''),
    api_dept_raw:    String(card.department || ''),
    api_role_raw:    String(card.position   || ''),
    api_email_raw:   String(card.email      || ''),
    api_mobile_raw:  mobNorm,
    api_status:      status
  };

  if (rowIdx) {
    // 기존 행 — api_* 컬럼만 갱신 (사용자 가공 컬럼 유지)
    Object.keys(apiVals).forEach(function(k) {
      var c = idx.col[k];
      if (c !== undefined) sheet.getRange(rowIdx, c + 1).setValue(apiVals[k]);
    });
    // 휴대폰·이메일이 비어있으면 채움 (사용자 가공 안 됐으면 API 값으로 보강)
    var nameC = idx.col['이름'], mobC = idx.col['휴대폰'], mailC = idx.col['메일 주소'];
    if (nameC !== undefined && !sheet.getRange(rowIdx, nameC + 1).getValue()) sheet.getRange(rowIdx, nameC + 1).setValue(name);
    if (mobC  !== undefined && !sheet.getRange(rowIdx, mobC  + 1).getValue() && card.mobile && card.mobile.national_number) {
      sheet.getRange(rowIdx, mobC + 1).setValue(_formatMobile_(card.mobile.national_number));
    }
    if (mailC !== undefined && !sheet.getRange(rowIdx, mailC + 1).getValue() && card.email) {
      sheet.getRange(rowIdx, mailC + 1).setValue(card.email);
    }
    return 'updated';
  }

  if (status === 'trashed') return 'trashed';   // 매칭 없음 + 휴지통 → skip
  if (status === 'deleted') return 'deleted';   // 매칭 없음 + 삭제 → skip

  // 신규 행 추가
  var newRow = REMEMBER_SHEET_HEADERS.map(function(h) {
    if (h === '이름')      return name;
    if (h === '휴대폰')    return card.mobile && card.mobile.national_number ? _formatMobile_(card.mobile.national_number) : '';
    if (h === '회사')      return apiVals.api_company_raw;
    if (h === '부서')      return apiVals.api_dept_raw;
    if (h === '직함')      return apiVals.api_role_raw;
    if (h === '메일 주소') return apiVals.api_email_raw;
    if (apiVals.hasOwnProperty(h)) return apiVals[h];
    return '';
  });
  sheet.appendRow(newRow);
  // 인덱스 갱신
  var newRowIdx = sheet.getLastRow();
  idx.byStackId[stackId] = newRowIdx;
  if (keyMob)   idx.byKey[keyMob]     = newRowIdx;
  if (keyEmail) idx.byEmail[keyEmail] = newRowIdx;
  return 'inserted';
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 헬퍼 — 시간/번호
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function _toIsoKst_(d) {
  // ISO 8601 + KST offset (예: 2026-05-07T15:30:00.000+09:00)
  return Utilities.formatDate(d, 'Asia/Seoul', "yyyy-MM-dd'T'HH:mm:ss.SSS+09:00");
}

function _normMobile_(s) {
  return String(s || '').replace(/[^0-9]/g, '');
}

function _normEmail_(s) {
  return String(s || '').trim().toLowerCase();
}

function _formatMobile_(s) {
  // "01042583319" → "010-4258-3319"
  s = _normMobile_(s);
  if (s.length === 11) return s.slice(0, 3) + '-' + s.slice(3, 7) + '-' + s.slice(7);
  if (s.length === 10) return s.slice(0, 3) + '-' + s.slice(3, 6) + '-' + s.slice(6);
  return s;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 회사명 통일 매핑 자동 전파 (2026-05-07)
// 정리본의 (api_company_raw → 회사) 페어로 매핑 사전 build →
// 신규 행 (회사 == "" + api_company_raw 매핑 있음) 에 자동 적용.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function propagateCompanyMappings() {
  var sheet = _resolveRememberSheet_();
  _ensureMergeColumns_(sheet);  // merge_* 컬럼 자동 확장 보장
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('[propagate] 데이터 없음'); return { applied: 0, mappings: 0 }; }
  var data = sheet.getRange(1, 1, lastRow, REMEMBER_SHEET_HEADERS.length).getValues();
  var headers = data[0].map(function(h) { return String(h || '').trim(); });
  var col = {};
  headers.forEach(function(h, i) { col[h] = i; });
  if (col['회사'] === undefined || col['api_company_raw'] === undefined) {
    throw new Error('회사 또는 api_company_raw 컬럼 없음. setupRememberSheet 먼저 실행.');
  }

  // 1. 매핑 사전 build — (api_company_raw → 회사) 다수결
  var counts = {};   // { raw: { processed: count } }
  for (var r = 1; r < data.length; r++) {
    var row = data[r];
    var raw       = String(row[col['api_company_raw']] || '').trim();
    var processed = String(row[col['회사']]            || '').trim();
    if (!raw || !processed || raw === processed) continue;  // 가공 X 또는 raw 동일 행은 skip
    if (!counts[raw]) counts[raw] = {};
    counts[raw][processed] = (counts[raw][processed] || 0) + 1;
  }
  // dominance 가드 — 단일 매핑이거나 매우 dominant (≥80%) 일 때만 사전 등록.
  // 광역 회사 (예: "서울특별시" → 자치구 수십 종) 같이 일대다 raw 는 사전 제외 → 신규 행은 그대로 두고 사용자 수기 정리.
  var DOMINANCE_THRESHOLD = 0.8;
  var standardOf = {};
  var rejected = [];
  Object.keys(counts).forEach(function(raw) {
    var byCount = counts[raw];
    var distincts = Object.keys(byCount);
    var total = 0;
    distincts.forEach(function(c) { total += byCount[c]; });
    var top = '', topN = 0;
    distincts.forEach(function(c) { if (byCount[c] > topN) { top = c; topN = byCount[c]; } });
    if (distincts.length === 1 || (topN / total) >= DOMINANCE_THRESHOLD) {
      standardOf[raw] = top;
    } else {
      if (rejected.length < 5) rejected.push(raw + ' (' + distincts.length + '종 매핑, top=' + top + ' ' + Math.round(topN/total*100) + '%)');
    }
  });
  if (rejected.length > 0) Logger.log('[propagate] 다양성 높아 매핑 제외 예시: ' + rejected.join(' | '));

  // 2. 적용 대상 = (회사 비어있음) OR (회사 == api_company_raw — 신규 행 또는 통일 안 한 행)
  //    → 사용자가 다르게 가공한 행 (회사 != raw && 회사 != "") 은 절대 안 건드림
  var applied = 0, fallback_raw = 0, skipped_user = 0;
  var examples = [];
  for (var r = 1; r < data.length; r++) {
    var row = data[r];
    var processed = String(row[col['회사']]            || '').trim();
    var raw       = String(row[col['api_company_raw']] || '').trim();
    if (!raw) continue;
    var canApply = !processed || processed === raw;
    if (!canApply) { skipped_user++; continue; }

    if (standardOf[raw]) {
      if (processed !== standardOf[raw]) {
        row[col['회사']] = standardOf[raw];
        applied++;
        if (examples.length < 5) examples.push(raw + ' → ' + standardOf[raw]);
      }
    } else if (!processed) {
      row[col['회사']] = raw;
      fallback_raw++;
    }
  }

  // 3. 시트 일괄 write
  sheet.getRange(1, 1, data.length, REMEMBER_SHEET_HEADERS.length).setValues(data);
  Logger.log('[propagate] 매핑 사전 ' + Object.keys(standardOf).length + ' 항목');
  Logger.log('[propagate] 통일 적용 ' + applied + ' 행 / raw 그대로 ' + fallback_raw + ' 행 / 사용자 가공 보존(skip) ' + skipped_user + ' 행');
  if (examples.length > 0) Logger.log('[propagate] 적용 예시: ' + examples.join(' | '));
  return {
    mappings: Object.keys(standardOf).length,
    applied: applied, fallback_raw: fallback_raw, skipped_user: skipped_user
  };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// dailySync 트리거 자동 등록 — 1회 ▶ 로 등록 (멱등)
// 매일 새벽 3시 (KST). 기존 dailySync 트리거 있으면 제거 후 새로 등록.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function setupDailySyncTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  triggers.forEach(function(t) {
    if (t.getHandlerFunction() === 'dailySync') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  ScriptApp.newTrigger('dailySync')
    .timeBased()
    .atHour(3)
    .everyDays(1)
    .inTimezone('Asia/Seoul')
    .create();
  Logger.log('[setupDailySyncTrigger] 기존 ' + removed + '개 제거 / 새 트리거 등록 — 매일 03:00 (KST)');
  return { removed: removed, created: 1, time: '매일 03:00 (KST)' };
}

function deleteDailySyncTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  triggers.forEach(function(t) {
    if (t.getHandlerFunction() === 'dailySync') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  Logger.log('[deleteDailySyncTrigger] ' + removed + '개 제거');
  return { removed: removed };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 진단 — Apps Script 에디터에서 ▶ 실행
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function debugRememberApi() {
  var resp = _callRememberApi_(null, _toIsoKst_(new Date()), 1, 5);
  Logger.log('첫 5 스택 응답:');
  Logger.log(JSON.stringify(resp, null, 2));
}
