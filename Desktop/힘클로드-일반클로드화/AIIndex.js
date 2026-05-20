// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// AI 인덱스 시트 read/write helper
// 위치: 지식 데이터 / AI 인덱스 (lazy create — 첫 호출 시 자동 생성)
// 영역 분리:
//   A_인덱스 — 사용자 수동 편집 (신뢰 가능 매핑)
//   B_학습   — Claude append-only (학습 누적, 사용자 검토 후 A 로 승격)
// 사용처: GenerateBriefing (learnings 필드) + ChatAPI (load_ai_index / note_learning tool)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var AI_INDEX_KNOWLEDGE_FOLDER_ID = '1iaFxIkROrb_TsA5Hf0TaZl_cIaeYygW_'; // 지식 데이터 (prod)
var AI_INDEX_FILENAME            = 'AI 인덱스';
var AI_INDEX_HEADER              = ['영역', '카테고리', '키', '값', '출처', '갱신일'];

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getOrCreateAIIndexSheet() {
  var props = PropertiesService.getScriptProperties();
  var cached = props.getProperty('AI_INDEX_SHEET_ID');
  if (cached) {
    try { return SpreadsheetApp.openById(cached); } catch(e) { /* fall through */ }
  }
  var folder = DriveApp.getFolderById(AI_INDEX_KNOWLEDGE_FOLDER_ID);
  var iter = folder.getFilesByName(AI_INDEX_FILENAME);
  var ssId;
  if (iter.hasNext()) {
    ssId = iter.next().getId();
  } else {
    var ss = SpreadsheetApp.create(AI_INDEX_FILENAME);
    var sh = ss.getSheets()[0];
    sh.setName('인덱스');
    sh.getRange(1, 1, 1, AI_INDEX_HEADER.length)
      .setValues([AI_INDEX_HEADER])
      .setFontWeight('bold')
      .setBackground('#f0f0f0');
    sh.setColumnWidth(1, 80);   // 영역
    sh.setColumnWidth(2, 120);  // 카테고리
    sh.setColumnWidth(3, 150);  // 키
    sh.setColumnWidth(4, 400);  // 값
    sh.setColumnWidth(5, 100);  // 출처
    sh.setColumnWidth(6, 100);  // 갱신일
    sh.setFrozenRows(1);
    // 지식 데이터 폴더로 이동 (My Drive 루트에서 빠짐)
    var file = DriveApp.getFileById(ss.getId());
    folder.addFile(file);
    DriveApp.getRootFolder().removeFile(file);
    ssId = ss.getId();
    Logger.log('[AIIndex] 시트 신규 생성: ' + ssId);
  }
  props.setProperty('AI_INDEX_SHEET_ID', ssId);
  return SpreadsheetApp.openById(ssId);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadAIIndex() {
  try {
    var ss = getOrCreateAIIndexSheet();
    var sh = ss.getSheets()[0];
    var lastRow = sh.getLastRow();
    if (lastRow < 2) return [];
    var values = sh.getRange(2, 1, lastRow - 1, AI_INDEX_HEADER.length).getValues();
    var rows = [];
    values.forEach(function(r) {
      var key = String(r[2] || '').trim();
      var val = String(r[3] || '').trim();
      if (!key && !val) return;
      rows.push({
        영역:     String(r[0] || 'B_학습').trim(),
        카테고리: String(r[1] || '').trim(),
        키:       key,
        값:       val,
        출처:     String(r[4] || '').trim(),
        갱신일:   r[5] instanceof Date
                    ? Utilities.formatDate(r[5], 'Asia/Seoul', 'yyyy-MM-dd')
                    : String(r[5] || '')
      });
    });
    return rows;
  } catch(e) {
    Logger.log('[loadAIIndex] 실패 (빈 배열 반환): ' + e.message);
    return [];
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function appendAIIndex(영역, 카테고리, 키, 값, 출처) {
  try {
    var ss = getOrCreateAIIndexSheet();
    var sh = ss.getSheets()[0];
    var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
    sh.appendRow([영역 || 'B_학습', 카테고리 || '', 키 || '', 값 || '', 출처 || '', today]);
    return true;
  } catch(e) {
    Logger.log('[appendAIIndex] 실패: ' + e.message);
    return false;
  }
}

// 중복 체크 — 같은 (카테고리, 키, 값) 이미 있으면 append 안 함
function appendAIIndexIfNew(영역, 카테고리, 키, 값, 출처) {
  if (!키 && !값) return false;
  var existing = loadAIIndex();
  var dup = existing.some(function(e) {
    return e.카테고리 === String(카테고리 || '').trim()
        && e.키       === String(키 || '').trim()
        && e.값       === String(값 || '').trim();
  });
  if (dup) return false;
  return appendAIIndex(영역, 카테고리, 키, 값, 출처);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 프롬프트 주입용 섹션 (GenerateBriefing 시스템 프롬프트에 동적 포함)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getAIIndexAsPromptSection() {
  var entries = loadAIIndex();
  if (entries.length === 0) {
    return [
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      'AI 인덱스 (학습 누적 — 비어있음)',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      '(아직 학습 데이터 없음. 분석 중 발견한 매핑·정정·약칭은 learnings 필드로 출력)',
      ''
    ];
  }
  // 영역 → 카테고리 → entry 그룹화
  var grouped = { 'A_인덱스': {}, 'B_학습': {} };
  entries.forEach(function(e) {
    var area = (e.영역 === 'A_인덱스') ? 'A_인덱스' : 'B_학습';
    var cat = e.카테고리 || '기타';
    if (!grouped[area][cat]) grouped[area][cat] = [];
    grouped[area][cat].push(e);
  });
  var lines = [
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    'AI 인덱스 (시트 자동 주입 — 매번 read)',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '※ 보고 분석 시 약칭·정정·매핑·검색 hint 로 활용. 이미 있는 항목은 learnings 에 중복 추가 금지.',
    ''
  ];
  ['A_인덱스', 'B_학습'].forEach(function(area) {
    var byCat = grouped[area];
    var keys = Object.keys(byCat);
    if (keys.length === 0) return;
    lines.push('## ' + area + (area === 'A_인덱스' ? ' (사용자 수동, 신뢰 가능)' : ' (Claude 학습 누적)'));
    keys.sort().forEach(function(cat) {
      lines.push('[' + cat + ']');
      byCat[cat].forEach(function(e) {
        lines.push('- ' + e.키 + ' = ' + e.값 + (e.출처 ? ' (' + e.출처 + ')' : ''));
      });
    });
    lines.push('');
  });
  return lines;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 진단 — 시트 dump + 신규 시트 강제 초기화
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function debugAIIndex() {
  var rows = loadAIIndex();
  Logger.log('=== AI 인덱스 (' + rows.length + ' row) ===');
  rows.forEach(function(e, i) {
    Logger.log((i+1) + '. [' + e.영역 + '/' + e.카테고리 + '] ' + e.키 + ' = ' + e.값 + ' (' + e.출처 + ', ' + e.갱신일 + ')');
  });
}
