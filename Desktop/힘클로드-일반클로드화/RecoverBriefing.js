// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// RecoverBriefing.js — 보정·진단·백업 관리 운영 함수 모음
//
// 자동 호출:
//   - generateBriefing 안에서 brfing 생성 직전 recoverRawOnlyReports(false, 12) 호출
//
// 수동 incident 대응 (GAS 에디터에서 ▶ 실행):
//   - 진단:        diagRecovery
//   - 보정 dry:    runRawOnlyDry  (24h)
//   - 보정 live:   runRawOnlyLive (24h)
//   - 가변 윈도우: recoverRawOnlyReports(false, N)  ← N시간
//   - 큐 검증:     verifyQueueAndBackups
//   - 백업 목록:   listQueueBackups
//   - 백업 정리:   deleteQueueBackups
//
// 의존: callClaudeForStructure (WebhookHandler.js), SHEETS_ID (GmailToQueue.js)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// [사고대응 진단] 오늘 큐 행 공란 실태 + Drive raw 매칭 (읽기 전용)
// 실행 후 로그(보기 → 실행 기록)를 공유
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function diagRecovery() {
  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var queue = ss.getSheetByName('큐');
  if (!queue) { Logger.log('❌ 큐 시트 없음'); return; }

  var now      = new Date();
  var cutoff   = new Date(now); cutoff.setDate(cutoff.getDate() - 1); cutoff.setHours(16, 0, 0, 0);
  var todayYMD = Utilities.formatDate(now, 'Asia/Seoul', 'yyyyMMdd');
  var yestYMD  = Utilities.formatDate(cutoff, 'Asia/Seoul', 'yyyyMMdd');

  Logger.log('=== diagRecovery 시작 ===');
  Logger.log('지금: ' + Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'));
  Logger.log('cutoff: ' + Utilities.formatDate(cutoff, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'));
  Logger.log('스캔 대상 Drive 폴더: reports/' + yestYMD + ', reports/' + todayYMD);

  // 브리핑완료 시트 상태
  var bSheet = ss.getSheetByName('브리핑완료');
  var today  = Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd');
  var briefingDone = false;
  if (bSheet) {
    var bData = bSheet.getDataRange().getValues();
    briefingDone = bData.some(function(r) {
      var v = r[0] instanceof Date
        ? Utilities.formatDate(r[0], 'Asia/Seoul', 'yyyy-MM-dd')
        : String(r[0]).trim();
      return v === today;
    });
  }
  Logger.log('브리핑완료 오늘 기록: ' + (briefingDone ? '있음(트리거 이미 돎)' : '없음(안전)'));

  // Drive reports 폴더
  var rootId = PropertiesService.getScriptProperties().getProperty('REPORTS_ROOT_FOLDER_ID');
  if (!rootId) { Logger.log('❌ REPORTS_ROOT_FOLDER_ID 프로퍼티 없음'); return; }
  var root = DriveApp.getFolderById(rootId);
  var reportsIter = root.getFoldersByName('reports');
  if (!reportsIter.hasNext()) { Logger.log('❌ reports 폴더 없음'); return; }
  var reportsF = reportsIter.next();

  var folderCache = {};
  [yestYMD, todayYMD].forEach(function(d) {
    var iter = reportsF.getFoldersByName(d);
    if (!iter.hasNext()) { folderCache[d] = null; return; }
    var f = iter.next();
    var list = [];
    var fIter = f.getFiles();
    while (fIter.hasNext()) list.push(fIter.next().getName());
    folderCache[d] = list;
  });
  Logger.log('폴더 ' + yestYMD + ': ' + (folderCache[yestYMD] === null ? '없음' : folderCache[yestYMD].length + '개 파일'));
  Logger.log('폴더 ' + todayYMD + ': ' + (folderCache[todayYMD] === null ? '없음' : folderCache[todayYMD].length + '개 파일'));

  var lastRow = queue.getLastRow();
  if (lastRow < 2) { Logger.log('큐 데이터 없음'); return; }
  var rows = queue.getRange(2, 1, lastRow - 1, 9).getValues();

  var todayRows = [];
  rows.forEach(function(r, idx) {
    var t;
    try { t = r[1] instanceof Date ? r[1] : new Date(r[1]); } catch(e) { return; }
    if (t < cutoff || t > now) return;

    var parsed = {};
    try { parsed = JSON.parse(r[7]); } catch(e) {}
    var isEmpty = !parsed.pj && !parsed.meeting && !parsed.issue && !parsed.dir && !parsed.schedule;
    var hasRaw  = typeof parsed.raw === 'string' && parsed.raw.length > 0;

    var prefix = 'report_' + r[2] + '_';
    var matches = [];
    [yestYMD, todayYMD].forEach(function(d) {
      if (folderCache[d] === null) return;
      folderCache[d].forEach(function(fn) {
        if (fn.indexOf(prefix) === 0) matches.push(d + '/' + fn);
      });
    });

    todayRows.push({
      row:         idx + 2,
      name:        r[2],
      grade:       r[5],
      submittedAt: Utilities.formatDate(t, 'Asia/Seoul', 'yyyy-MM-dd HH:mm'),
      reportDate:  parsed.date || '',
      structuredEmpty: isEmpty,
      queueHasRaw:     hasRaw,
      rawCandidates:   matches
    });
  });

  Logger.log('=== 오늘 큐 행 ' + todayRows.length + '건 ===');
  todayRows.forEach(function(r) { Logger.log(JSON.stringify(r)); });

  var emptyCnt   = todayRows.filter(function(r){return r.structuredEmpty}).length;
  var noRawCnt   = todayRows.filter(function(r){return r.rawCandidates.length === 0}).length;
  var multiRawCnt= todayRows.filter(function(r){return r.rawCandidates.length >  1}).length;

  Logger.log('─── 요약 ───');
  Logger.log('공란 structured: ' + emptyCnt + '/' + todayRows.length);
  Logger.log('Drive raw 후보 없음(복구 불가): ' + noRawCnt + '/' + todayRows.length);
  Logger.log('Drive raw 후보 2개 이상(최신 선택 필요): ' + multiRawCnt + '/' + todayRows.length);
  Logger.log('=== diagRecovery 종료 ===');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// [사고대응 검증] 현재 큐 + 백업 탭들의 오늘 행 structured 상태
//   - 현재 큐: structured 정상으로 채워졌나
//   - 백업: structured 공란 상태로 보존됐나 (복구 전 상태)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function verifyQueueAndBackups() {
  var ss     = SpreadsheetApp.openById(SHEETS_ID);
  var sheets = ss.getSheets();
  var targets = sheets.filter(function(sh) {
    var n = sh.getName();
    return n === '큐' || n.indexOf('큐_백업_') === 0;
  });
  targets.sort(function(a, b) {
    if (a.getName() === '큐') return -1;
    if (b.getName() === '큐') return 1;
    return a.getName().localeCompare(b.getName());
  });

  var now    = new Date();
  var cutoff = new Date(now); cutoff.setDate(cutoff.getDate() - 1); cutoff.setHours(16, 0, 0, 0);

  Logger.log('=== verifyQueueAndBackups ===');
  Logger.log('기준 범위: ' + Utilities.formatDate(cutoff, 'Asia/Seoul', 'yyyy-MM-dd HH:mm') +
             ' ~ ' + Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd HH:mm') + ' (오늘 보고)');

  targets.forEach(function(sh) {
    var name    = sh.getName();
    var lastRow = sh.getLastRow();
    if (lastRow < 2) {
      Logger.log('─── [' + name + '] 비어있음 ───');
      return;
    }
    var rows = sh.getRange(2, 1, lastRow - 1, 9).getValues();

    var todayCount = 0, emptyCount = 0, filledCount = 0, parseFailCount = 0;
    var names = [];

    rows.forEach(function(r) {
      var t;
      try { t = r[1] instanceof Date ? r[1] : new Date(r[1]); } catch(e) { return; }
      if (!t || isNaN(t.getTime())) return;
      if (t < cutoff || t > now) return;
      todayCount++;
      names.push(r[2]);

      var parsed = null;
      try { parsed = JSON.parse(r[7]); } catch(e) { parseFailCount++; return; }
      var isEmpty = !parsed.pj && !parsed.meeting && !parsed.issue && !parsed.dir && !parsed.schedule;
      if (isEmpty) emptyCount++;
      else filledCount++;
    });

    Logger.log('─── [' + name + '] 전체 ' + (lastRow - 1) + '행 | 오늘 ' + todayCount +
               '건 (공란 ' + emptyCount + ' / 정상 ' + filledCount +
               (parseFailCount ? ' / 파싱실패 ' + parseFailCount : '') + ') ───');
    Logger.log('  이름: ' + names.join(', '));
  });

  Logger.log('=== 종료 ===');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// [백업 관리] 큐 백업 탭 목록·정리
//   - listQueueBackups()   — 백업 탭 목록 + 행 수·시각
//   - deleteQueueBackups() — 모든 '큐_백업_*' 탭 일괄 삭제
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function listQueueBackups() {
  var ss = SpreadsheetApp.openById(SHEETS_ID);
  var sheets = ss.getSheets();
  var backups = sheets.filter(function(sh) { return sh.getName().indexOf('큐_백업_') === 0; });

  Logger.log('=== listQueueBackups ===');
  Logger.log('전체 탭 ' + sheets.length + '개 중 백업 ' + backups.length + '개');
  backups.forEach(function(sh) {
    Logger.log(JSON.stringify({
      name: sh.getName(),
      lastRow: sh.getLastRow(),
      lastCol: sh.getLastColumn(),
      sheetId: sh.getSheetId()
    }));
  });
  if (backups.length === 0) Logger.log('(삭제할 백업 없음)');
  Logger.log('=== 삭제하려면 deleteQueueBackups() 실행 ===');
}

function deleteQueueBackups() {
  var ss = SpreadsheetApp.openById(SHEETS_ID);
  var sheets = ss.getSheets();
  var backups = sheets.filter(function(sh) { return sh.getName().indexOf('큐_백업_') === 0; });

  Logger.log('=== deleteQueueBackups 시작 — 삭제 대상 ' + backups.length + '개 ===');
  var deleted = 0;
  backups.forEach(function(sh) {
    try {
      var name = sh.getName();
      ss.deleteSheet(sh);
      Logger.log('🗑️ 삭제: ' + name);
      deleted++;
    } catch(e) {
      Logger.log('❌ 삭제 실패 — ' + sh.getName() + ': ' + e.message);
    }
  });
  Logger.log('=== 완료: ' + deleted + '/' + backups.length + ' 삭제 ===');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// [핵심 보정] Drive raw-only 보고 자동 복구 + 큐 동기화
//   - generateBriefing 안에서 자동 호출 (라이브 모드, 12h)
//   - 수동 실행: runRawOnlyDry/Live (24h) 또는 recoverRawOnlyReports(false, N)
//
// 동작:
//   1. reports/YYYYMMDD/report_*.json 중 structured 5필드 빈 + raw 있는 파일 수집
//   2. 각 파일에 대해 raw → Claude 재구성 → 5필드 + reporter 시트 기준 보정
//   3. Drive JSON 덮어쓰기
//   4. 같은 이름 + 시각 ±10분 큐 행 매칭
//      - 큐 5필드 비었으면: 5필드 + dept/grade 모두 갱신
//      - 큐 5필드 채워져 있으면: dept/grade만 갱신 (사용자 편집 5필드 보존)
//      - 매칭 없으면: Drive만 수정
// 안전:
//   - LIVE 모드에서만 큐 백업 자동 생성·자동 정리 (실패 0건이면 삭제, 실패 시 보존)
//   - Drive 자체 버전이력으로 복원 가능
//   - dry/live 분리, Claude rate sleep
//   - 멱등 — 이미 보정된 파일은 후보에서 제외
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function recoverRawOnlyReports(dryRun, hoursBack) {
  if (typeof dryRun === 'undefined') dryRun = true;
  if (typeof hoursBack === 'undefined') hoursBack = 24;
  var mode = dryRun ? '[DRY RUN]' : '[LIVE]';
  Logger.log('=== recoverRawOnlyReports ' + mode + ' (최근 ' + hoursBack + 'h) 시작 ===');

  var ss = SpreadsheetApp.openById(SHEETS_ID);
  var queue = ss.getSheetByName('큐');
  if (!queue) { Logger.log('❌ 큐 시트 없음'); return; }

  var staffSheet = ss.getSheetByName('직원목록');
  var staffMap = {};
  if (staffSheet) {
    var staffData = staffSheet.getDataRange().getValues();
    for (var i = 1; i < staffData.length; i++) {
      var s = staffData[i];
      if (!s[0]) continue;
      staffMap[s[0]] = { role: s[1], dept: s[2], grade: s[3], email: s[4] };
    }
  }
  Logger.log('직원목록 로드: ' + Object.keys(staffMap).length + '명');

  var now = new Date();
  var windowStart = new Date(now.getTime() - hoursBack * 3600 * 1000);
  Logger.log('윈도우: ' + Utilities.formatDate(windowStart, 'Asia/Seoul', 'yyyy-MM-dd HH:mm') +
             ' ~ ' + Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd HH:mm'));

  var backup = null;
  if (!dryRun) {
    var ts = Utilities.formatDate(now, 'Asia/Seoul', 'yyyyMMdd_HHmmss');
    backup = queue.copyTo(ss).setName('큐_백업_' + ts);
    Logger.log('✅ 큐 백업: ' + backup.getName());
  }

  var rootId = PropertiesService.getScriptProperties().getProperty('REPORTS_ROOT_FOLDER_ID');
  if (!rootId) { Logger.log('❌ REPORTS_ROOT_FOLDER_ID 없음'); return; }
  var reportsIter = DriveApp.getFolderById(rootId).getFoldersByName('reports');
  if (!reportsIter.hasNext()) { Logger.log('❌ reports 폴더 없음'); return; }
  var reportsF = reportsIter.next();

  var datesToScan = {};
  var d = new Date(windowStart);
  while (d <= now) {
    datesToScan[Utilities.formatDate(d, 'Asia/Seoul', 'yyyyMMdd')] = true;
    d.setDate(d.getDate() + 1);
  }

  var rawOnlyFiles = [];
  Object.keys(datesToScan).forEach(function(ymd) {
    var iter = reportsF.getFoldersByName(ymd);
    if (!iter.hasNext()) return;
    var folder = iter.next();
    var fIter = folder.getFiles();
    while (fIter.hasNext()) {
      var file = fIter.next();
      var fn = file.getName();
      if (fn.indexOf('report_') !== 0 || fn.indexOf('.json') === -1) continue;
      var ftime = parseFilenameTime_(fn);
      if (!ftime || ftime < windowStart || ftime > now) continue;
      try {
        var payload = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
        var s = payload.structured || {};
        var isEmpty = ['pj','meeting','issue','dir','schedule'].every(function(k) {
          return !s[k] || String(s[k]).trim() === '';
        });
        if (isEmpty && payload.raw) {
          rawOnlyFiles.push({ file: file, payload: payload, ymd: ymd, fname: fn, ftime: ftime });
        }
      } catch(e) { /* skip */ }
    }
  });
  Logger.log('Drive raw-only 후보: ' + rawOnlyFiles.length + '건');

  var lastRow = queue.getLastRow();
  var queueRows = lastRow > 1 ? queue.getRange(2, 1, lastRow - 1, 9).getValues() : [];

  var ok = 0, failed = 0, results = [];

  rawOnlyFiles.forEach(function(item) {
    var name = (item.payload.reporter && item.payload.reporter.name) || '';
    if (!name) {
      results.push({ file: item.fname, action: '❌ name 없음' }); failed++; return;
    }

    var fiveFields;
    try {
      var ai = callClaudeForStructure(item.payload.raw);
      fiveFields = flattenToFiveFieldsServer(ai);
    } catch(e) {
      results.push({ file: item.fname, name: name, action: '❌ Claude 실패: ' + e.message });
      failed++; return;
    }

    var staffFix = staffMap[name];
    var origRep  = item.payload.reporter || {};
    var role  = staffFix ? staffFix.role  : (origRep.role  || '');
    var dept  = staffFix ? staffFix.dept  : (origRep.dept  || '');
    var grade = staffFix ? staffFix.grade : (origRep.grade || '');
    var date  = item.payload.date || '';

    // 큐 매칭 (이름 + 시각 ±10분)
    var matchedIdx = -1, bestDiff = Infinity;
    for (var qi = 0; qi < queueRows.length; qi++) {
      if (queueRows[qi][2] !== name) continue;
      var qt;
      try { qt = queueRows[qi][1] instanceof Date ? queueRows[qi][1] : new Date(queueRows[qi][1]); } catch(e) { continue; }
      if (!qt || isNaN(qt.getTime())) continue;
      var diff = Math.abs(qt.getTime() - item.ftime.getTime());
      if (diff <= 10 * 60 * 1000 && diff < bestDiff) { bestDiff = diff; matchedIdx = qi; }
    }
    var queueRowNum = matchedIdx >= 0 ? matchedIdx + 2 : null;

    // 큐 body 분석
    var queueBody = null, queuePreserve = false;
    if (queueRowNum) {
      try { queueBody = JSON.parse(queueRows[matchedIdx][7]); } catch(e) { queueBody = {}; }
      queuePreserve = ['pj','meeting','issue','dir','schedule'].some(function(k) {
        return queueBody[k] && String(queueBody[k]).trim();
      });
    }

    var summary = {
      file: item.fname, name: name,
      reporter_orig:  (origRep.dept || '') + '/' + (origRep.grade || ''),
      reporter_fixed: dept + '/' + grade,
      pj_new: fiveFields.pj.substring(0, 40),
      queueRow: queueRowNum,
      queueAction: queueRowNum ? (queuePreserve ? 'dept/grade만 보정 (5필드 보존)' : '전체 갱신') : '큐 매칭 없음 (Drive만)'
    };

    if (dryRun) {
      results.push(summary); ok++; return;
    }

    // ── LIVE: Drive 갱신 ──
    item.payload.reporter = { name: name, role: role, dept: dept, grade: grade };
    item.payload.structured = {
      pj: fiveFields.pj, meeting: fiveFields.meeting, issue: fiveFields.issue,
      dir: fiveFields.dir, schedule: fiveFields.schedule,
      name: name, role: role, dept: dept, grade: grade, date: date
    };
    item.file.setContent(JSON.stringify(item.payload, null, 2));

    // ── LIVE: 큐 갱신 ──
    if (queueRowNum) {
      var newBody;
      if (queuePreserve) {
        newBody = queueBody;
        newBody.name = name; newBody.role = role; newBody.dept = dept; newBody.grade = grade;
      } else {
        newBody = {
          pj: fiveFields.pj, meeting: fiveFields.meeting, issue: fiveFields.issue,
          dir: fiveFields.dir, schedule: fiveFields.schedule,
          name: name, role: role, dept: dept, grade: grade,
          date: date || queueBody.date || ''
        };
      }
      queue.getRange(queueRowNum, 4).setValue(role);
      queue.getRange(queueRowNum, 5).setValue(dept);
      queue.getRange(queueRowNum, 6).setValue(grade);
      queue.getRange(queueRowNum, 8).setValue(JSON.stringify(newBody, null, 2));
    }

    results.push(summary); ok++;
    Utilities.sleep(300); // Claude rate
  });

  Logger.log('─── 결과 (' + mode + ') ───');
  results.forEach(function(r) { Logger.log(JSON.stringify(r)); });
  Logger.log('처리: ' + ok + ' | 실패: ' + failed + ' | 후보 총: ' + rawOnlyFiles.length);

  // ── LIVE: 큐 백업 자동 정리 ──
  // 실패 0건이면 백업 삭제 (raw-only 없음 확인 또는 전 건 보정 완료).
  // 실패 있으면 백업 보존 → 수동 검토 후 deleteQueueBackups 로 정리.
  if (!dryRun && backup) {
    if (failed === 0) {
      try {
        var bname = backup.getName();
        ss.deleteSheet(backup);
        Logger.log('🗑️ 백업 자동 삭제: ' + bname + ' (실패 0건)');
      } catch(e) {
        Logger.log('⚠️ 백업 삭제 실패 — 수동 정리 필요: ' + e.message);
      }
    } else {
      Logger.log('⚠️ 실패 ' + failed + '건 — 백업 보존: ' + backup.getName() + ' (수동 검토 후 deleteQueueBackups 로 정리)');
    }
  }

  Logger.log('=== recoverRawOnlyReports 종료 ===');
}

function parseFilenameTime_(fname) {
  var m = fname.match(/_(\d{8})_(\d{6})\.json$/);
  if (!m) return null;
  var ymd = m[1], hms = m[2];
  return new Date(
    parseInt(ymd.substr(0,4), 10),
    parseInt(ymd.substr(4,2), 10) - 1,
    parseInt(ymd.substr(6,2), 10),
    parseInt(hms.substr(0,2), 10),
    parseInt(hms.substr(2,2), 10),
    parseInt(hms.substr(4,2), 10)
  );
}

function runRawOnlyDry()  { recoverRawOnlyReports(true,  24); }
function runRawOnlyLive() { recoverRawOnlyReports(false, 24); }

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// [헬퍼] 클라 flattenToFiveFields (힘클로드_v1.html) 서버 포팅
// {projects:[...], common:{...}} → {pj, meeting, issue, dir, schedule}
// 사용처: WebhookHandler.sendDailyReport fallback + recoverRawOnlyReports
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function flattenToFiveFieldsServer(s) {
  s = s || {};
  var projects = Array.isArray(s.projects) ? s.projects : [];
  var common   = (s.common && typeof s.common === 'object') ? s.common : {};
  projects = projects.map(function(p) {
    p = p || {};
    return {
      name:     typeof p.name     === 'string' ? p.name     : '',
      meeting:  typeof p.meeting  === 'string' ? p.meeting  : '',
      issue:    typeof p.issue    === 'string' ? p.issue    : '',
      dir:      typeof p.dir      === 'string' ? p.dir      : '',
      schedule: typeof p.schedule === 'string' ? p.schedule : ''
    };
  });
  ['meeting','issue','dir','schedule'].forEach(function(k) {
    if (typeof common[k] !== 'string') common[k] = '';
  });
  var valid = projects.filter(function(p){ return p.name; });
  var multi = valid.length > 1;
  function agg(field) {
    var parts = valid.map(function(p) {
      if (!p[field]) return '';
      return multi ? '[' + p.name + '] ' + p[field] : p[field];
    }).filter(Boolean);
    if (common[field]) parts.push(common[field]);
    return parts.join(' / ');
  }
  return {
    pj:       valid.map(function(p){return p.name;}).join(', '),
    meeting:  agg('meeting'),
    issue:    agg('issue'),
    dir:      agg('dir'),
    schedule: agg('schedule')
  };
}
