// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 테스트 환경 전용 헬퍼  [힘클로드-일반클로드화 환경용]
//   testGuardedSend_ : 모든 발송을 테스트 수신자로 리다이렉트
//   syncFromProd     : prod 시트 → test 시트 전체 복사 (수동 실행)
//   setTestRecipient : 발송 대상 전환 (byunjimin / yooseongwon / both)
//
// Script Property:
//   TEST_RECIPIENT_MODE = 'byunjimin' | 'yooseongwon' | 'both'  (기본: byunjimin)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var TEST_RECIPIENT_MAP = {
  byunjimin:   ['episteme0412@gmail.com'],   // 변지민
  yooseongwon: ['paulyoo999@gmail.com'],     // 유성원
  both:        ['episteme0412@gmail.com', 'paulyoo999@gmail.com']
};

function getTestRecipients_() {
  var mode = PropertiesService.getScriptProperties().getProperty('TEST_RECIPIENT_MODE') || 'byunjimin';
  return TEST_RECIPIENT_MAP[mode] || TEST_RECIPIENT_MAP.byunjimin;
}

// 발송 대상 전환 — 에디터에서 ▶ 실행
function setRecipientByunjimin()   { PropertiesService.getScriptProperties().setProperty('TEST_RECIPIENT_MODE', 'byunjimin');   Logger.log('✅ 현재 수신자: 변지민'); }
function setRecipientYooseongwon() { PropertiesService.getScriptProperties().setProperty('TEST_RECIPIENT_MODE', 'yooseongwon'); Logger.log('✅ 현재 수신자: 유성원'); }
function setRecipientBoth()        { PropertiesService.getScriptProperties().setProperty('TEST_RECIPIENT_MODE', 'both');        Logger.log('✅ 현재 수신자: 변지민 + 유성원'); }
function showCurrentRecipient() {
  var mode = PropertiesService.getScriptProperties().getProperty('TEST_RECIPIENT_MODE') || 'byunjimin';
  Logger.log('현재 TEST_RECIPIENT_MODE: ' + mode);
  Logger.log('실제 발송 대상: ' + (TEST_RECIPIENT_MAP[mode] || TEST_RECIPIENT_MAP.byunjimin).join(', '));
}

// ─────────────────────────────────────────────
// GmailApp.sendEmail 의 drop-in 대체.
// 원래 수신자/CC 는 무시되고 TEST_RECIPIENT_MODE 로만 발송.
// 제목·본문에 원래 수신자 정보가 주석으로 삽입됨.
// ─────────────────────────────────────────────
function testGuardedSend_(originalTo, subject, body, options) {
  var redirects = getTestRecipients_();
  var originalCc = (options && options.cc) || '';

  // 일일보고 확인 메일: 발송은 skip, 큐 적재만 수행.
  // prod 에서는 대표(luri7305) 받아 Gmail 트리거로 큐 넣는 역할인데, test 에서는 우리가 직접 큐 append 하니 메일 자체는 불필요.
  if (typeof subject === 'string' && subject.indexOf('[일일보고]') !== -1) {
    try { appendDailyReportToTestQueue_(body); }
    catch(e) { Logger.log('[TEST QUEUE] 추가 실패: ' + e.message); }
    Logger.log('[TEST SKIP DAILY-REPORT MAIL] 큐에만 기록, 메일 발송 안 함 (' + originalTo + ')');
    return;
  }

  // 브리핑 메일: 현재 모드 대상자 등급만 도착
  var isBriefing = typeof subject === 'string' && subject.indexOf('경영 브리핑') !== -1;
  if (isBriefing) {
    var origLower = (originalTo || '').toLowerCase();
    var allowed = redirects.map(function(r){ return r.toLowerCase(); });
    if (allowed.indexOf(origLower) === -1) {
      Logger.log('[TEST SKIP BRIEFING] 현재 수신자 아님: ' + originalTo);
      return;
    }
  }

  var taggedSubject = '[TEST] ' + subject;
  var annotation = '⚠️ 테스트 환경 이메일 (프로덕션 아님)\n' +
                   '원래 수신자: ' + originalTo + '\n' +
                   (originalCc ? '원래 CC: ' + originalCc + '\n' : '') +
                   '─────────────────────────\n\n';
  var taggedBody = annotation + (body || '');

  var sendOpts = {};
  if (options) {
    if (options.attachments) sendOpts.attachments = options.attachments;
    if (options.name)        sendOpts.name        = '[TEST] ' + options.name;
    if (options.htmlBody)    sendOpts.htmlBody    = '<div style="background:#fff3cd;border:1px solid #ffeaa7;padding:10px;margin-bottom:12px;font-family:sans-serif"><strong>⚠️ 테스트 환경</strong><br>원래 수신자: ' + originalTo + (originalCc ? '<br>원래 CC: ' + originalCc : '') + '</div>' + options.htmlBody;
    if (options.replyTo)     sendOpts.replyTo     = options.replyTo;
  }

  redirects.forEach(function(to) {
    GmailApp.sendEmail(to, taggedSubject, taggedBody, sendOpts);
  });

  Logger.log('[TEST SEND] ' + originalTo + ' → ' + redirects.join(', '));
}

function appendDailyReportToTestQueue_(bodyJson) {
  // ★ 힘클로드-일반클로드화 환경 스프레드시트 ID (SHEETS_ID 와 동일)
  var TEST_SHEET_ID = '1Wi6D8OBSaTXBJhKYYvN52a9Fm3vKJxM1ldV3-Xgy21I';
  var structured;
  try { structured = JSON.parse(bodyJson); }
  catch(e) { Logger.log('[TEST QUEUE] body JSON 파싱 실패 — skip'); return; }

  var ss = SpreadsheetApp.openById(TEST_SHEET_ID);
  var queue = ss.getSheetByName('큐');
  if (!queue) {
    queue = ss.insertSheet('큐');
    queue.appendRow(['메시지ID', '수신시각', '이름', '직급', '부서', '등급', '날짜', 'JSON내용', '처리여부']);
  }

  var msgId = 'test_' + new Date().getTime();
  var receivedAt = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  queue.appendRow([
    msgId,
    receivedAt,
    structured.name || '',
    structured.role || '',
    structured.dept || '',
    structured.grade || '',
    structured.date || '',
    bodyJson,
    '미처리'
  ]);
  Logger.log('[TEST QUEUE] 추가: ' + (structured.name || '?') + ' ' + (structured.date || ''));
}

// ─────────────────────────────────────────────
// 프로덕션 시트 → 테스트 시트 전체 복사
// 탭별 clearContents + setValues. 테스트에서 작성한 큐/로그는 덮어써짐.
// ─────────────────────────────────────────────
function syncFromProd() {
  var PROD_ID = '1FUsy2EzmlahpbND9IBYhr2CS0c0I5mitp-R8xLVFURY';
  // ★ 힘클로드-일반클로드화 환경 스프레드시트 ID
  var TEST_ID = '1Wi6D8OBSaTXBJhKYYvN52a9Fm3vKJxM1ldV3-Xgy21I';

  var prodSS = SpreadsheetApp.openById(PROD_ID);
  var testSS = SpreadsheetApp.openById(TEST_ID);

  Logger.log('=== syncFromProd 시작 ===');
  Logger.log('prod: ' + prodSS.getName());
  Logger.log('test: ' + testSS.getName());
  Logger.log('');

  prodSS.getSheets().forEach(function(prodSheet) {
    var name = prodSheet.getName();
    var testSheet = testSS.getSheetByName(name);
    if (!testSheet) {
      testSheet = testSS.insertSheet(name);
      Logger.log('  🆕 탭 생성: ' + name);
    }
    var lastRow = prodSheet.getLastRow();
    var lastCol = prodSheet.getLastColumn();
    testSheet.clearContents();
    if (lastRow > 0 && lastCol > 0) {
      var values = prodSheet.getRange(1, 1, lastRow, lastCol).getValues();
      // Sheets 셀당 50,000자 제한 안전망 — 챗봇 큰 tool_result 등으로 거대 셀이 prod 에 박혀도 setValues 거부 안 되도록 자동 truncate.
      var truncated = truncateOversizedCells_(values, 49000);
      testSheet.getRange(1, 1, lastRow, lastCol).setValues(values);
      Logger.log('  ✅ ' + name + ' (' + lastRow + '행 × ' + lastCol + '열' + (truncated ? ', ⚠️ ' + truncated + '개 셀 truncate' : '') + ')');
    } else {
      Logger.log('  ✅ ' + name + ' (' + lastRow + '행 × ' + lastCol + '열)');
    }
  });

  Logger.log('=== syncFromProd 완료 ===');
}

// ─────────────────────────────────────────────
// 프로덕션 Drive 폴더 → 테스트 폴더 재미러
// 핵심: 기존 test 폴더의 ID 보존 (L1/L2/L3 하드코딩된 ID 그대로 유지)
//   - 파일: 휴지통 → prod에서 재복사
//   - 하위 폴더: 이름 매칭으로 유지, 내용만 재귀 갱신
//   - prod에 없는 하위 폴더는 휴지통 (stale 제거)
// raw_archive 는 제외.
// ─────────────────────────────────────────────
function refreshDriveFromProd() {
  var MAPPINGS = [
    // srcId: prod 폴더 (읽기 원본), destId: 힘클로드-일반클로드화 환경 폴더 (복사 대상)
    { srcId: '14S8G_5otQ0FW9xHjX839dyZwnqEK1wRM', destId: '1bJlinI9NsWA7q620v5XKb848YdmI1v-X', label: 'reports' },
    { srcId: '1nuIp0IlOqJ1VBrE51DbU3VTBVvzFSn9R', destId: '1YSdDyfv7YD4KR-mJFIsAJ-9n03AwUeEO', label: '브리핑_json' },
    { srcId: '1qmcpiWjdR7u9QOz0fZivhU8SkC028eTw', destId: '1SZxmYTlFWmKtgW_o-uYREgxOLSM2oaWG', label: '직원데이터' }
  ];
  var SKIP_IDS   = ['1m12cpsQzEA7aDrTeWUjM14dhG6FR0vVe']; // raw_archive
  var SKIP_NAMES = ['raw_archive'];

  Logger.log('=== refreshDriveFromProd 시작 ===');
  MAPPINGS.forEach(function(m) {
    try {
      var src = DriveApp.getFolderById(m.srcId);
      var dest = DriveApp.getFolderById(m.destId);
      Logger.log('');
      Logger.log('▶ ' + m.label + ': ' + src.getName() + ' → ' + dest.getName());
      refreshFolderByName_(src, dest, SKIP_IDS, SKIP_NAMES, '  ');
    } catch(e) {
      Logger.log('❌ ' + m.label + ' 실패: ' + e.message);
    }
  });
  Logger.log('');
  Logger.log('=== refreshDriveFromProd 완료 ===');
}

// 재귀 merge-refresh. dest 폴더 ID 는 보존, 내용만 prod 에 맞춰 갱신.
function refreshFolderByName_(srcFolder, destFolder, skipIds, skipNames, indent) {
  indent = indent || '';

  // 1) dest의 모든 파일 휴지통
  var destFiles = destFolder.getFiles();
  var trashedFiles = 0;
  while (destFiles.hasNext()) {
    destFiles.next().setTrashed(true);
    trashedFiles++;
  }

  // 2) src 파일을 dest 로 복사
  var copied = 0, failed = 0;
  var srcFiles = srcFolder.getFiles();
  while (srcFiles.hasNext()) {
    var sf = srcFiles.next();
    try { sf.makeCopy(sf.getName(), destFolder); copied++; }
    catch(e) { failed++; Logger.log(indent + '  FILE FAIL: ' + sf.getName()); }
  }
  if (trashedFiles + copied + failed > 0) {
    Logger.log(indent + 'files: -' + trashedFiles + ' +' + copied + (failed ? ' (' + failed + ' 실패)' : ''));
  }

  // 3) src 하위 폴더 이름 수집 (stale 판정용)
  var srcSubNames = {};
  var srcSubIter = srcFolder.getFolders();
  while (srcSubIter.hasNext()) {
    var sSub = srcSubIter.next();
    if (skipIds.indexOf(sSub.getId()) !== -1) continue;
    if (skipNames.indexOf(sSub.getName()) !== -1) continue;
    srcSubNames[sSub.getName()] = sSub;
  }

  // 4) dest 하위 폴더 중 src 에 없는 것 휴지통 (stale 제거)
  var destSubIter = destFolder.getFolders();
  while (destSubIter.hasNext()) {
    var dSub = destSubIter.next();
    if (!srcSubNames[dSub.getName()]) {
      dSub.setTrashed(true);
      Logger.log(indent + '🗑️ stale 제거: ' + dSub.getName());
    }
  }

  // 5) src 하위 폴더 각각에 대해 dest 찾거나 생성 후 재귀
  Object.keys(srcSubNames).forEach(function(name) {
    var sSub = srcSubNames[name];
    var dSubsByName = destFolder.getFoldersByName(name);
    var dSub;
    if (dSubsByName.hasNext()) {
      dSub = dSubsByName.next();
      while (dSubsByName.hasNext()) dSubsByName.next().setTrashed(true); // 중복 제거
    } else {
      dSub = destFolder.createFolder(name);
      Logger.log(indent + '🆕 폴더 생성: ' + name);
    }
    Logger.log(indent + '▸ ' + name + '/');
    refreshFolderByName_(sSub, dSub, skipIds, skipNames, indent + '  ');
  });
}

// ─────────────────────────────────────────────
// 시트 + Drive 동시 리프레시. 트리거는 이 함수를 부른다.
// ─────────────────────────────────────────────
function refreshAllFromProd() {
  Logger.log('◆◆◆ refreshAllFromProd 시작 ' + new Date().toISOString() + ' ◆◆◆');
  Logger.log('⚠️ 테스트 폴더·시트 작업 중이었다면 변경사항이 유실될 수 있음.');
  Logger.log('');
  syncFromProd();
  Logger.log('');
  refreshDriveFromProd();
  Logger.log('');
  Logger.log('◆◆◆ refreshAllFromProd 완료 ◆◆◆');
}

// ─────────────────────────────────────────────
// 트리거 관리
//   installRefreshTrigger   — 매일 09:30 전후에 refreshAllFromProd 자동 실행
//   uninstallRefreshTrigger — 트리거 제거 (테스트 폴더 수정 전 필수)
//   listTriggers            — 현재 설치된 트리거 확인
// ─────────────────────────────────────────────
function installRefreshTrigger() {
  uninstallRefreshTrigger(); // 중복 방지
  ScriptApp.newTrigger('refreshAllFromProd')
    .timeBased()
    .everyDays(1)
    .atHour(9)
    .nearMinute(30)
    .create();
  Logger.log('✅ 트리거 설치 완료');
  Logger.log('   함수: refreshAllFromProd');
  Logger.log('   시점: 매일 09:30 전후 (prod 브리핑 발송 직후)');
  Logger.log('');
  Logger.log('⚠️ 중요 ⚠️');
  Logger.log('   테스트 폴더·시트·코드를 수정할 때는 ');
  Logger.log('   uninstallRefreshTrigger 를 먼저 ▶ 실행하여 트리거 중지 필수.');
  Logger.log('   안 그러면 다음 09:30에 작업이 prod 데이터로 덮어써짐.');
}

function uninstallRefreshTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  triggers.forEach(function(t) {
    if (t.getHandlerFunction() === 'refreshAllFromProd') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  if (removed > 0) {
    Logger.log('✅ 트리거 ' + removed + '개 제거됨. 자동 리프레시 중지 상태.');
  } else {
    Logger.log('(제거할 refreshAllFromProd 트리거 없음)');
  }
}

function listTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  if (triggers.length === 0) {
    Logger.log('(설치된 트리거 없음)');
    return;
  }
  Logger.log('설치된 트리거 ' + triggers.length + '개:');
  triggers.forEach(function(t, i) {
    Logger.log('  ' + (i+1) + '. ' + t.getHandlerFunction() + ' / ' + t.getEventType());
  });
}

// =====================================================================
// [TEST ENV ONLY] Script Property 부트스트랩
// 한 번 실행하면 이 테스트 GAS 프로젝트의 Script Property 를 test 값으로 세팅.
// CLAUDE_KEY 는 여기 포함 안 됨 (값을 모름) — 아래 수동 절차 따를 것.
// =====================================================================
function bootstrapTestEnv() {
  var props = PropertiesService.getScriptProperties();

  // ★ 힘클로드-일반클로드화 환경 reports 루트 폴더 ID
  props.setProperty('REPORTS_ROOT_FOLDER_ID', '1bJlinI9NsWA7q620v5XKb848YdmI1v-X');

  // 발송 대상 기본값 — 변지민만 받음. 변경은 setRecipientYooseongwon / setRecipientBoth 로.
  if (!props.getProperty('TEST_RECIPIENT_MODE')) {
    props.setProperty('TEST_RECIPIENT_MODE', 'byunjimin');
  }

  Logger.log('===== 세팅된 Script Properties =====');
  var all = props.getProperties();
  Object.keys(all).forEach(function(k) {
    var v = all[k];
    var masked = (k === 'CLAUDE_KEY' || k.indexOf('KEY') !== -1)
      ? (v ? '***(' + v.length + '자)***' : '(미설정)')
      : v;
    Logger.log('  ' + k + ' = ' + masked);
  });

  Logger.log('');
  if (!all['CLAUDE_KEY']) {
    Logger.log('⚠️  CLAUDE_KEY 미설정 — 프로덕션 GAS 에서 값 복사 후 수동 설정 필요');
    Logger.log('   (프로젝트 설정 → 스크립트 속성 → CLAUDE_KEY 추가)');
  } else {
    Logger.log('✅ CLAUDE_KEY 설정됨');
  }
}

// =====================================================================
// [DIAG] prod·test 시트의 거대 셀 (>= 45,000자) 스캔
//   syncFromProd 가 50,000자 초과 셀 setValues 거부로 fail 하는 원인 추적용
// =====================================================================
function findOversizedCells() {
  // ★ 힘클로드-일반클로드화 환경 스프레드시트 ID
  var TEST_ID = '1Wi6D8OBSaTXBJhKYYvN52a9Fm3vKJxM1ldV3-Xgy21I';
  var PROD_ID = '1FUsy2EzmlahpbND9IBYhr2CS0c0I5mitp-R8xLVFURY';
  var THRESHOLD = 45000;

  [['PROD', PROD_ID], ['TEST', TEST_ID]].forEach(function(pair) {
    var ss;
    try { ss = SpreadsheetApp.openById(pair[1]); }
    catch(e) { Logger.log('===== ' + pair[0] + ' 열기 실패: ' + e.message); return; }

    Logger.log('===== ' + pair[0] + ' (' + ss.getName() + ') =====');
    ss.getSheets().forEach(function(sh) {
      var lastRow = sh.getLastRow();
      var lastCol = sh.getLastColumn();
      if (lastRow === 0 || lastCol === 0) {
        Logger.log('  [' + sh.getName() + '] (빈 시트)');
        return;
      }
      var values = sh.getRange(1, 1, lastRow, lastCol).getValues();
      var headers = values[0] || [];
      var hits = 0;
      var maxLen = 0;
      for (var i = 0; i < values.length; i++) {
        for (var j = 0; j < values[i].length; j++) {
          var len = String(values[i][j] || '').length;
          if (len > maxLen) maxLen = len;
          if (len >= THRESHOLD) {
            var colName = headers[j] || ('col' + (j+1));
            Logger.log('  [' + sh.getName() + '] row ' + (i+1) + ' / ' + colName + ' (col ' + (j+1) + '): ' + len + ' 자');
            hits++;
          }
        }
      }
      if (hits === 0) {
        Logger.log('  [' + sh.getName() + '] OK (max=' + maxLen + ')');
      } else {
        Logger.log('  [' + sh.getName() + '] ⚠️ ' + hits + '개 셀 임계 초과');
      }
    });
    Logger.log('');
  });
}

// 2D values 배열에서 maxLen 초과 셀을 in-place truncate. 반환: 잘린 셀 개수.
function truncateOversizedCells_(values, maxLen) {
  var count = 0;
  for (var i = 0; i < values.length; i++) {
    for (var j = 0; j < values[i].length; j++) {
      var v = values[i][j];
      if (typeof v === 'string' && v.length > maxLen) {
        var orig = v.length;
        values[i][j] = v.substring(0, maxLen) + ' ... [잘림 ' + (orig - maxLen) + '자]';
        count++;
      }
    }
  }
  return count;
}
