// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 후보 풀 (Candidate Pool) — disambiguation 용 PJ·인명 마스터
// 위치: 지식 데이터 / 후보풀.json
//
// 흐름:
//   1) 일일 트리거 (generateBriefing 직후) → updateCandidatePool('auto')
//   2) 사용자 수동 갱신 → POST refresh_candidate_pool → updateCandidatePool('manual')
//   3) 클라가 disambiguation 필요 시 GET get_candidate_pool → 단일 JSON 반환
//
// 출처:
//   - 직원목록 시트 26명 (사내 인명, source: internal_staff)
//   - brfing JSON 누적 (1~3개월) — projects/schedules/gov_meetings/staff_tasks/pending
//   - 직원 데이터 .txt (1인 1 txt — Claude 가 누적한 사람별 history)
//   - 리멤버 명함 엑셀 baseline (현재 stub — 사용자가 Sheets 변환 + ID 등록 시 활성)
//   - 큐 28일 raw (1차 skip — Claude 통한 추출은 비용 우려)
//
// 데이터 모델: README in updateCandidatePool() 참조
// 2026-05-07 신설
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var CP_KNOWLEDGE_PARENT_ID = '1iaFxIkROrb_TsA5Hf0TaZl_cIaeYygW_'; // 지식 데이터 (prod)
var CP_FILENAME            = '후보풀.json';
var CP_BRIEFING_L1_FOLDER  = '1bI19fyXf69CLr3EbmfyITqOkx0V3tfga'; // L1 풀본 (모든 항목 포함, prod)
var CP_STAFF_FOLDER_ID     = '1qmcpiWjdR7u9QOz0fZivhU8SkC028eTw'; // 직원 데이터 (prod)
var CP_REMEMBER_SHEET_PROP = 'REMEMBER_SHEET_ID';                   // 사용자가 엑셀을 Sheets 변환 후 등록 (stub)
var CP_BRIEFING_DAYS       = 90;                                    // 90일치 brfing read

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 진입점
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function updateCandidatePool(mode) {
  var startedAt = new Date();
  mode = mode || 'auto';

  var projects = {};  // map: key → { name, code, orig_code, aliases:Set, dept, occurrences, from_master }
  var people   = {};  // map: normKey → { name, company, role, dept, aliases:Set, occurrences, source }

  var stats = { master: 0, briefings: 0, staff_txt: 0, remember: 0, org_chart: 0, internal: 0 };

  // 0) PJ 마스터 시트 (2026-05-08) — 최우선. 다른 source 의 자유표기가 매칭할 수 있도록 먼저 박음
  try { stats.master = loadProjectMasterSheet_(projects); }
  catch(e) { Logger.log('[CandidatePool] master sheet 실패: ' + e.message); }

  // 1) 직원목록 시트 — 사내 26명
  try { stats.internal = loadInternalStaffPeople_(people); }
  catch(e) { Logger.log('[CandidatePool] internal staff 실패: ' + e.message); }

  // 2) brfing JSON 누적 (90일)
  try { stats.briefings = loadBriefingsCandidates_(projects, people); }
  catch(e) { Logger.log('[CandidatePool] briefings 실패: ' + e.message); }

  // 3) 직원 .txt 누적
  try { stats.staff_txt = loadStaffTxtCandidates_(projects, people); }
  catch(e) { Logger.log('[CandidatePool] staff_txt 실패: ' + e.message); }

  // 4) 리멤버 명함 시트 (정리본 + RememberSync API 보강)
  try { stats.remember = loadRememberXlsxCandidates_(projects, people); }
  catch(e) { Logger.log('[CandidatePool] remember 실패: ' + e.message); }

  // 5) 조직도 시트 (REMEMBER ME project_data.csv → Sheets)
  try { stats.org_chart = loadOrgChartCandidates_(projects, people); }
  catch(e) { Logger.log('[CandidatePool] org_chart 실패: ' + e.message); }

  // 합산 → 정렬 → 단일 JSON
  var pool = buildPool_(projects, people, stats, startedAt, mode);
  saveCandidatePool_(pool);
  Logger.log('[CandidatePool] ' + mode + ' 완료. projects=' + pool.projects.length +
             ' / people=' + pool.people.length +
             ' / sources=' + JSON.stringify(stats));
  return pool;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 폴더 / 파일 헬퍼
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getCandidatePoolFile_() {
  var parent = DriveApp.getFolderById(CP_KNOWLEDGE_PARENT_ID);
  var iter   = parent.getFilesByName(CP_FILENAME);
  return iter.hasNext() ? iter.next() : null;
}

function saveCandidatePool_(pool) {
  var parent  = DriveApp.getFolderById(CP_KNOWLEDGE_PARENT_ID);
  var content = JSON.stringify(pool, null, 2);
  var file    = getCandidatePoolFile_();
  if (file) file.setContent(content);
  else      parent.createFile(CP_FILENAME, content, 'application/json');
}

function loadCandidatePool_() {
  var file = getCandidatePoolFile_();
  if (!file) return null;
  try {
    return JSON.parse(file.getBlob().getDataAsString('UTF-8'));
  } catch(e) {
    Logger.log('[CandidatePool] read JSON 파싱 실패: ' + e.message);
    return null;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 정규화 / 키
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function cpNormalize_(s) {
  return String(s || '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .replace(/[^\w가-힣]/g, '');
}

function cpHash12_(s) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(s || ''), Utilities.Charset.UTF_8);
  return bytes.map(function(b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('').substring(0, 12);
}

function cpAddProject_(out, name, dept) {
  name = String(name || '').trim();
  if (!name) return;
  if (name === '내부' || name === '기타') return;  // skip generic placeholders
  var nKey = cpNormalize_(name);
  if (!nKey) return;

  // 마스터 매칭 — 입력 normalize 가 마스터 entry 의 name·코드·별칭과 정확 일치
  var keys = Object.keys(out);
  var matches = [];
  for (var i = 0; i < keys.length; i++) {
    var entry = out[keys[i]];
    if (!entry.from_master) continue;
    if (cpNormalize_(entry.name) === nKey) { matches.push(entry); continue; }
    if (entry.code && cpNormalize_(entry.code) === nKey) { matches.push(entry); continue; }
    if (entry.orig_code && cpNormalize_(entry.orig_code) === nKey) { matches.push(entry); continue; }
    var aliasKeys = Object.keys(entry.aliases || {});
    var aliasHit = false;
    for (var j = 0; j < aliasKeys.length; j++) {
      if (cpNormalize_(aliasKeys[j]) === nKey) { aliasHit = true; break; }
    }
    if (aliasHit) matches.push(entry);
  }
  if (matches.length > 0) {
    // 단일·다중 매칭 모두 — 모든 매칭 entry occurrence 누적 (자유 entry 만들기 X)
    matches.forEach(function(m) { m.occurrences++; });
    return;
  }

  // 마스터 매칭 X — 자유 entry 등록 (기존 동작)
  if (!out[nKey]) {
    out[nKey] = { name: name, aliases: {}, dept: dept || '', occurrences: 0, from_master: false };
  }
  out[nKey].occurrences++;
  if (out[nKey].name !== name) out[nKey].aliases[name] = true;
  if (dept && !out[nKey].dept) out[nKey].dept = dept;
}

// PJ 마스터 시트 row 등록 — 수정코드 기준 key (도시·구조 같은 코드 → 같은 entry)
function cpAddMasterProject_(out, code, name, origCode, aliases) {
  name = String(name || '').trim();
  if (!name) return;
  var keyCode = code || origCode || '';
  var key = keyCode ? 'code:' + cpNormalize_(keyCode) : cpNormalize_(name);
  if (!key) return;

  if (out[key] && out[key].from_master) {
    // 같은 코드의 row 가 이미 있음 (도시 row + 매칭된 구조 row) — 별칭만 합침
    (aliases || []).forEach(function(a) { if (a) out[key].aliases[a] = true; });
    if (origCode && origCode !== code) out[key].aliases[origCode] = true;
    out[key].occurrences++;
    return;
  }

  out[key] = {
    name:        name,
    code:        keyCode,
    orig_code:   origCode || '',
    aliases:     {},
    dept:        '',
    occurrences: 1,
    from_master: true
  };
  (aliases || []).forEach(function(a) { if (a) out[key].aliases[a] = true; });
  if (origCode && origCode !== code) out[key].aliases[origCode] = true;
}

function cpAddPerson_(out, name, company, role, dept, source, extras) {
  name = String(name || '').trim();
  if (!name) return;
  // 동명이인 분리: name + company 조합으로 키
  var key = cpNormalize_(name) + '|' + cpNormalize_(company || '');
  if (!key) return;
  if (!out[key]) {
    out[key] = {
      name: name, company: company || '', role: role || '',
      dept: dept || '', email: '', mobile: '', category: '',
      projects: [], aliases: {}, occurrences: 0, source: source || 'unknown',
      // 인명 병합 메타 (2026-05-12 신설)
      stack_id: '', canonical_id: '', merge_status: '',
      distinct_from_ids: [], aliases_from_merge: [], history_from_merge: []
    };
  }
  out[key].occurrences++;
  if (out[key].name !== name) out[key].aliases[name] = true;
  var rec = out[key];
  // 더 풍부한 정보로 업그레이드 (빈 필드만 채움)
  if (company && !rec.company) rec.company = company;
  if (role    && !rec.role)    rec.role    = role;
  if (dept    && !rec.dept)    rec.dept    = dept;
  if (extras) {
    if (extras.email    && !rec.email)    rec.email    = extras.email;
    if (extras.mobile   && !rec.mobile)   rec.mobile   = extras.mobile;
    if (extras.category && !rec.category) rec.category = extras.category;
    if (Array.isArray(extras.projects)) {
      extras.projects.forEach(function(p) {
        if (p && rec.projects.indexOf(p) < 0) rec.projects.push(p);
      });
    }
    // 인명 병합 메타 (리멤버 source 만 채움. 다른 source 는 undefined → skip)
    if (extras.stack_id     && !rec.stack_id)     rec.stack_id     = extras.stack_id;
    if (extras.canonical_id && !rec.canonical_id) rec.canonical_id = extras.canonical_id;
    if (extras.merge_status && !rec.merge_status) rec.merge_status = extras.merge_status;
    if (Array.isArray(extras.distinct_from_ids)) {
      extras.distinct_from_ids.forEach(function(id) {
        if (id && rec.distinct_from_ids.indexOf(id) < 0) rec.distinct_from_ids.push(id);
      });
    }
    if (Array.isArray(extras.aliases_from_merge)) {
      extras.aliases_from_merge.forEach(function(a) {
        if (a && rec.aliases_from_merge.indexOf(a) < 0) rec.aliases_from_merge.push(a);
      });
    }
    if (Array.isArray(extras.history_from_merge)) {
      extras.history_from_merge.forEach(function(h) { rec.history_from_merge.push(h); });
    }
  }
  // source priority: internal_staff > remember_xlsx > org_chart > brfing > staff_txt
  var prio = { internal_staff: 5, remember_xlsx: 4, org_chart: 3, brfing: 2, staff_txt: 1, unknown: 0 };
  if ((prio[source] || 0) > (prio[rec.source] || 0)) rec.source = source;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 0) PJ 마스터 시트 (2026-05-08 신설)
// Script Property `PROJECT_MASTER_SHEET_ID` (Phase 1 의 setupNewMasterSheets 에서 등록)
// 헤더: 원본코드 / 수정코드 / 공식명칭 / 별칭 (콤마 구분)
// 같은 수정코드의 row 들은 같은 entry 로 통합 (도시 row + 구조 row → umbrella)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadProjectMasterSheet_(projOut) {
  var sheetId = PropertiesService.getScriptProperties().getProperty('PROJECT_MASTER_SHEET_ID');
  if (!sheetId) {
    Logger.log('[CandidatePool] PROJECT_MASTER_SHEET_ID 미등록 — master skip');
    return 0;
  }
  try {
    var ss    = SpreadsheetApp.openById(sheetId);
    var sheet = ss.getSheets()[0];
    var data  = sheet.getDataRange().getValues();
    if (data.length < 2) return 0;

    var added = 0;
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var origCode     = String(row[0] || '').trim();
      var newCode      = String(row[1] || '').trim();
      var officialName = String(row[2] || '').trim();
      var aliasStr     = String(row[3] || '').trim();
      if (!officialName) continue;
      var aliases = aliasStr ? aliasStr.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : [];
      cpAddMasterProject_(projOut, newCode, officialName, origCode, aliases);
      added++;
    }
    Logger.log('[CandidatePool] master sheet — ' + added + ' rows 처리');
    return added;
  } catch(e) {
    Logger.log('[CandidatePool] master sheet read 실패: ' + e.message);
    return 0;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 1) 직원목록 시트 — 사내 26명
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadInternalStaffPeople_(out) {
  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var sheet = ss.getSheetByName('직원목록');
  if (!sheet) return 0;
  var data  = sheet.getDataRange().getValues();
  var added = 0;
  for (var i = 1; i < data.length; i++) {
    var row = data[i];
    if (!row[0]) continue;
    cpAddPerson_(out, row[0], '더힘이앤씨', row[1] || '', row[2] || '', 'internal_staff');
    added++;
  }
  return added;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 2) brfing JSON 누적 (90일치)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadBriefingsCandidates_(projOut, peopleOut) {
  var folder = DriveApp.getFolderById(CP_BRIEFING_L1_FOLDER);
  var iter   = folder.getFilesByType(MimeType.PLAIN_TEXT);
  // L1 폴더의 파일은 application/json 타입이지만 .json 으로 createFile 한 거라 검색 더 확실히:
  var files  = [];
  var allIter = folder.getFiles();
  while (allIter.hasNext()) {
    var f = allIter.next();
    if (/_브리핑_L1\.json$/.test(f.getName())) files.push(f);
  }
  // 최근 90일치만
  var cutoff = new Date(); cutoff.setDate(cutoff.getDate() - CP_BRIEFING_DAYS);
  var cutoffStr = Utilities.formatDate(cutoff, 'Asia/Seoul', 'yyyy-MM-dd');
  files = files.filter(function(f) {
    var m = f.getName().match(/^(\d{4}-\d{2}-\d{2})_브리핑/);
    return m && m[1] >= cutoffStr;
  });

  var processed = 0;
  files.forEach(function(file) {
    try {
      var json = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
      extractFromBriefing_(json, projOut, peopleOut);
      processed++;
    } catch(e) { /* skip corrupted */ }
  });
  return processed;
}

function extractFromBriefing_(json, projOut, peopleOut) {
  // projects[] — PJ 자체는 마스터 시트가 권위. brfing 의 자유표기는 후보풀에 등록 X (2026-05-08).
  // 마스터 매칭은 cpAddProject_ 가 처리하나, brfing 의 자유표기는 마스터 alias 와 정확 매칭 어려움 → 호출 자체 제거.
  // 사람 (발주처·담당자) 만 추출.
  (json.projects || []).forEach(function(p) {
    var dept = (p.부서 && p.부서[0]) || '';
    if (p.발주처) cpAddPerson_(peopleOut, p.발주처, p.발주처, '', '', 'brfing');
    (p.담당자 || []).forEach(function(n) {
      cpAddPerson_(peopleOut, n, '더힘이앤씨', '', dept, 'brfing');
    });
  });
  // schedules[]
  (json.schedules || []).forEach(function(s) {
    (s.담당자 || []).forEach(function(n) { cpAddPerson_(peopleOut, n, '더힘이앤씨', '', '', 'brfing'); });
    (s.참석   || []).forEach(function(n) { cpAddPerson_(peopleOut, n, '더힘이앤씨', '', '', 'brfing'); });
    if (s.장소) cpAddPerson_(peopleOut, s.장소, s.장소, '', '', 'brfing');
  });
  // gov_meetings[] — project_id 는 자유표기일 수 있어 후보풀 등록 X
  (json.gov_meetings || []).forEach(function(g) {
    if (g.기관)         cpAddPerson_(peopleOut, g.기관, g.기관, '', '', 'brfing');
    if (g.담당공무원)   cpAddPerson_(peopleOut, g.담당공무원, g.기관 || '', '공무원', '', 'brfing');
    (g.담당자 || []).forEach(function(n) { cpAddPerson_(peopleOut, n, '더힘이앤씨', '', '', 'brfing'); });
  });
  // staff_tasks[] — t.pj 자유표기 후보풀 등록 X. 사람만 추출.
  (json.staff_tasks || []).forEach(function(st) {
    if (st.이름) cpAddPerson_(peopleOut, st.이름, '더힘이앤씨', '', st.부서 || '', 'brfing');
  });
  // pending[]
  (json.pending || []).forEach(function(p) {
    if (p.담당자) cpAddPerson_(peopleOut, p.담당자, '더힘이앤씨', '', '', 'brfing');
  });
  // attendance[]
  (json.attendance || []).forEach(function(a) {
    if (a.이름) cpAddPerson_(peopleOut, a.이름, '더힘이앤씨', '', '', 'brfing');
  });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 3) 직원 데이터 .txt (1인 1 txt) — 텍스트 파싱 (간단)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadStaffTxtCandidates_(projOut, peopleOut) {
  var folder = DriveApp.getFolderById(CP_STAFF_FOLDER_ID);
  var iter   = folder.getFilesByType(MimeType.PLAIN_TEXT);
  var processed = 0;
  while (iter.hasNext()) {
    var f = iter.next();
    var nameMatch = f.getName().match(/^(.+?)\.txt$/);
    if (!nameMatch) continue;
    var staffName = nameMatch[1];
    cpAddPerson_(peopleOut, staffName, '더힘이앤씨', '', '', 'staff_txt');
    // .txt 본문 파싱은 1차에서 skip (정규식만으로 PJ/인명 추출 어려움 — 향후 Claude 호출로 분리)
    processed++;
  }
  return processed;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 4) 리멤버 명함 시트 (정리본 + RememberSync 갱신 — 사용자 가공 우선, API 보강)
// Script Property `REMEMBER_SHEET_ID` (RememberSync 와 공용)
// 헤더: 구분/이름/휴대폰/회사/부서/직함/메일 주소/참여 프로젝트1~5/특이사항/비고/
//       api_stack_id/api_updated_at/api_company_raw/api_dept_raw/api_role_raw/api_email_raw/api_mobile_raw/api_status
// trashed/deleted 는 후보 풀 제외.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadRememberXlsxCandidates_(projOut, peopleOut) {
  var sheetId = PropertiesService.getScriptProperties().getProperty(CP_REMEMBER_SHEET_PROP);
  if (!sheetId) {
    Logger.log('[CandidatePool] REMEMBER_SHEET_ID 미등록 — 리멤버 baseline skip');
    return 0;
  }
  try {
    var ss    = SpreadsheetApp.openById(sheetId);
    var sheet = _resolveCpRememberSheet_(ss);
    var data  = sheet.getDataRange().getValues();
    if (data.length < 2) return 0;
    var headers = data[0].map(function(h) { return String(h || '').trim(); });
    var col = {};
    headers.forEach(function(h, i) { col[h] = i; });
    function get(row, h) { return col[h] !== undefined ? String(row[col[h]] || '').trim() : ''; }

    // ── 1st pass: stack_id 인덱싱 + canonical 별 duplicate 그룹화 (2026-05-12 인명 병합) ──
    // merge_status = 'duplicate_of:stack_X' 인 행을 모아 canonical 의 stack_X 에 매핑.
    // merge_* 컬럼 없으면 빈 map — 기존 동작 유지.
    var dupsOfCanonical = {};
    for (var k = 1; k < data.length; k++) {
      var dRow = data[k];
      var dStatus = get(dRow, 'merge_status');
      if (!dStatus || dStatus.indexOf('duplicate_of:') !== 0) continue;
      var canonId = dStatus.substring('duplicate_of:'.length).trim();
      if (!canonId) continue;
      if (!dupsOfCanonical[canonId]) dupsOfCanonical[canonId] = [];
      dupsOfCanonical[canonId].push(k);
    }

    // ── 2nd pass: 행마다 후보풀 등록. duplicate 는 skip, canonical 은 dups 흡수 ──
    var added = 0, skipped_dup = 0, dup_absorbed = 0;
    for (var i = 1; i < data.length; i++) {
      var row    = data[i];
      var name   = get(row, '이름');
      if (!name) continue;
      var status = get(row, 'api_status');
      if (status === 'trashed' || status === 'deleted') continue;
      var mergeStatus = get(row, 'merge_status');
      if (mergeStatus && mergeStatus.indexOf('duplicate_of:') === 0) {
        // duplicate 행은 사람 entry 생성 X — canonical 단계에서 흡수
        skipped_dup++;
        continue;
      }

      var stackId  = get(row, 'api_stack_id');
      var canonical_id = get(row, 'merge_canonical_id') || stackId;  // 자기 자신 default
      var distinctIdsRaw = get(row, 'distinct_from_ids');
      var distinctIds = distinctIdsRaw
        ? distinctIdsRaw.split(',').map(function(s) { return s.trim(); }).filter(Boolean)
        : [];

      var company  = get(row, '회사')     || get(row, 'api_company_raw');
      var role     = get(row, '직함')     || get(row, 'api_role_raw');
      var dept     = get(row, '부서')     || get(row, 'api_dept_raw');
      var email    = get(row, '메일 주소') || get(row, 'api_email_raw');
      var mobile   = get(row, '휴대폰')   || get(row, 'api_mobile_raw');
      var category = get(row, '구분');
      var projects = ['참여 프로젝트1','참여 프로젝트2','참여 프로젝트3','참여 프로젝트4','참여 프로젝트5']
        .map(function(h) { return get(row, h); })
        .filter(Boolean);

      // duplicate 흡수 — 이 행이 canonical 이면 duplicate 들의 회사·번호·email 을 alias·history 로
      var aliasesFromMerge = [];
      var historyFromMerge = [];
      if (stackId && dupsOfCanonical[stackId]) {
        dupsOfCanonical[stackId].forEach(function(dupRowIdx) {
          var dRow       = data[dupRowIdx];
          var dCompany   = String(dRow[col['회사']] || dRow[col['api_company_raw']] || '').trim();
          var dRole      = String(dRow[col['직함']] || dRow[col['api_role_raw']] || '').trim();
          var dMobile    = String(dRow[col['휴대폰']] || dRow[col['api_mobile_raw']] || '').trim();
          var dEmail     = String(dRow[col['메일 주소']] || dRow[col['api_email_raw']] || '').trim();
          var dStackId   = String(dRow[col['api_stack_id']] || '').trim();
          if (dCompany && aliasesFromMerge.indexOf(dCompany) < 0) aliasesFromMerge.push(dCompany);
          historyFromMerge.push({
            stack_id: dStackId, company: dCompany, role: dRole,
            mobile: dMobile, email: dEmail
          });
          dup_absorbed++;
        });
      }

      // 정리본 참여 프로젝트 = 사람 메타로만 보존. 후보풀 projects 풀 등록 X (2026-05-08 마스터 시트 권위화)
      cpAddPerson_(peopleOut, name, company, role, dept, 'remember_xlsx', {
        email: email, mobile: mobile, category: category, projects: projects,
        stack_id: stackId, canonical_id: canonical_id, merge_status: mergeStatus,
        distinct_from_ids: distinctIds,
        aliases_from_merge: aliasesFromMerge,
        history_from_merge: historyFromMerge
      });
      added++;
    }
    Logger.log('[CandidatePool] 리멤버 시트 — people ' + added + ' / duplicate skip ' + skipped_dup + ' / dup 흡수 ' + dup_absorbed);
    return added;
  } catch(e) {
    Logger.log('[CandidatePool] 리멤버 시트 read 실패: ' + e.message);
    return 0;
  }
}

// 리멤버 시트 정확한 탭 선택 — REMEMBER_SHEET_GID 우선, 미설정 시 행 수 가장 많은 시트
function _resolveCpRememberSheet_(ss) {
  var gid = PropertiesService.getScriptProperties().getProperty('REMEMBER_SHEET_GID');
  if (gid) {
    var gidNum = parseInt(gid, 10);
    var sheets = ss.getSheets();
    for (var i = 0; i < sheets.length; i++) {
      if (sheets[i].getSheetId() === gidNum) return sheets[i];
    }
  }
  var sheets = ss.getSheets();
  if (sheets.length === 0) throw new Error('스프레드시트에 시트 0개');
  var best = sheets[0], bestRows = best.getLastRow();
  for (var i = 1; i < sheets.length; i++) {
    var r = sheets[i].getLastRow();
    if (r > bestRows) { best = sheets[i]; bestRows = r; }
  }
  return best;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 5) 조직도 시트 (REMEMBER ME 의 project_data.csv 를 Sheets 변환)
// Script Property `ORG_CHART_SHEET_ID`
// 헤더: project_name, organization, name, position, details
// 미등록이면 자동 skip.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadOrgChartCandidates_(projOut, peopleOut) {
  var sheetId = PropertiesService.getScriptProperties().getProperty('ORG_CHART_SHEET_ID');
  if (!sheetId) {
    Logger.log('[CandidatePool] ORG_CHART_SHEET_ID 미등록 — 조직도 skip');
    return 0;
  }
  try {
    var ss    = SpreadsheetApp.openById(sheetId);
    var sheet = ss.getSheets()[0];
    var data  = sheet.getDataRange().getValues();
    if (data.length < 2) return 0;
    var headers = data[0].map(function(h) { return String(h || '').trim(); });
    var col = {};
    headers.forEach(function(h, i) { col[h] = i; });
    function get(row, h) { return col[h] !== undefined ? String(row[col[h]] || '').trim() : ''; }

    var added = 0;
    for (var i = 1; i < data.length; i++) {
      var row     = data[i];
      var name    = get(row, 'name');
      if (!name) continue;
      var pjName  = get(row, 'project_name');
      var org     = get(row, 'organization');
      var pos     = get(row, 'position');
      var details = get(row, 'details');
      // 회사 = organization 의 첫 segment (예: "서울시-도시계획국-..." → "서울시")
      var company = org.split(/[-\/]/)[0].trim() || pjName.indexOf('서울시') >= 0 ? '서울특별시' : '';

      // 조직도 project_name = 사람 메타로만 보존. 후보풀 projects 풀 등록 X (2026-05-08 마스터 시트 권위화)
      cpAddPerson_(peopleOut, name, company, pos, org, 'org_chart', {
        projects: pjName ? [pjName] : [],
        category: details ? details.substring(0, 60) : ''
      });
      added++;
    }
    return added;
  } catch(e) {
    Logger.log('[CandidatePool] 조직도 시트 read 실패: ' + e.message);
    return 0;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 합산 → 단일 JSON
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function buildPool_(projMap, peopleMap, stats, startedAt, mode) {
  function aliasArr(o) { return Object.keys(o || {}); }
  var projects = Object.keys(projMap).map(function(k) {
    var p = projMap[k];
    return {
      id:          'pj_' + cpHash12_(k),
      name:        p.name,
      code:        p.code || '',
      orig_code:   p.orig_code || '',
      aliases:     aliasArr(p.aliases),
      dept:        p.dept || '',
      occurrences: p.occurrences,
      from_master: !!p.from_master
    };
  }).sort(function(a, b) {
    // master entry 우선, 그 다음 occurrence 내림차순
    if (a.from_master !== b.from_master) return a.from_master ? -1 : 1;
    return b.occurrences - a.occurrences;
  });

  var people = Object.keys(peopleMap).map(function(k) {
    var p = peopleMap[k];
    return {
      id:          'pp_' + cpHash12_(k),
      name:        p.name,
      company:     p.company,
      role:        p.role,
      dept:        p.dept,
      email:       p.email    || '',
      mobile:      p.mobile   || '',
      category:    p.category || '',
      projects:    p.projects || [],
      aliases:     aliasArr(p.aliases),
      occurrences: p.occurrences,
      source:      p.source,
      // 인명 병합 메타 (2026-05-12)
      stack_id:           p.stack_id || '',
      canonical_id:       p.canonical_id || '',
      merge_status:       p.merge_status || '',
      distinct_from_ids:  p.distinct_from_ids || [],
      aliases_from_merge: p.aliases_from_merge || [],
      history_from_merge: p.history_from_merge || [],
      distinct_label:     p.name  // 아래 후처리에서 회사 라벨 결합
    };
  }).sort(function(a, b) {
    var prio = { internal_staff: 5, remember_xlsx: 4, org_chart: 3, brfing: 2, staff_txt: 1 };
    var pa = prio[a.source] || 0, pb = prio[b.source] || 0;
    if (pa !== pb) return pb - pa;
    return b.occurrences - a.occurrences;
  });

  // distinct_label 자동 부여 — 같은 name 의 entry ≥2 면 "이름 (회사)", 단일이면 이름 그대로
  var nameGroups = {};
  people.forEach(function(p) {
    var nk = cpNormalize_(p.name);
    if (!nameGroups[nk]) nameGroups[nk] = [];
    nameGroups[nk].push(p);
  });
  Object.keys(nameGroups).forEach(function(nk) {
    var group = nameGroups[nk];
    if (group.length >= 2) {
      group.forEach(function(p) {
        p.distinct_label = p.company ? p.name + ' (' + p.company + ')' : p.name;
      });
    }
    // 단일 entry 면 distinct_label = name 그대로 (위에서 default 설정됨)
  });

  return {
    generated_at: Utilities.formatDate(startedAt, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'),
    generated_by: mode,
    sources:      stats,
    projects:     projects,
    people:       people
  };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// API 응답용 — 클라가 fetch
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getCandidatePoolForApi() {
  var pool = loadCandidatePool_();
  if (!pool) {
    // 파일 없음 — lazy 1회 생성
    pool = updateCandidatePool('auto');
  }
  return pool;
}
