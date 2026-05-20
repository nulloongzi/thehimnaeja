/**
 * 힘클로바 녹취록 → Drive 영구 저장 + 시트 색인 + .doc 다운로드 콘텐츠 응답.
 *
 * 흐름:
 *   1) doPost meeting_save → meetingSave(data)
 *   2) token + session 이중 인증
 *   3) 등급별 폴더 자동 생성 (My Drive/녹취록/voice_L1·L2·L3)
 *   4) Drive 에 {stamp}_{title}_{shortId}.json + .md 두 파일 생성
 *   5) 시트 `녹취기록` 탭에 row append (색인)
 *   6) 응답에 docContent (HTML→.doc) 포함 — 클라가 즉시 다운로드 트리거
 *
 * 의존:
 *   - QUERY_SHEETS_ID (prod 시트 ID, QueryAPI.js 정의)
 *   - lookupStaffByEmail_ (QueryAPI.js)
 *   - jsonRes (WebhookHandler.js)
 *
 * 폴더 위치: My Drive 직속 (`녹취록`). 첫 meetingSave 호출 시 자동 생성.
 */

// ─ 상수 ──────────────────────────────────────────────────────
var MEETING_ROOT_NAME      = '녹취록';
var MEETING_LEVEL_FOLDERS  = { L1: 'voice_L1', L2: 'voice_L2', L3: 'voice_L3' };
var MEETING_SHEET_NAME     = '녹취기록';
var MEETING_SHEET_HEADERS  = [
  'id', 'createdAt', 'email', 'title', 'meetingDate', 'project', 'level',
  'duration', 'speakersCount', 'segmentsCount',
  'agenda', 'decisions', 'actionItems', 'kbApplied',
  'levelRationale', 'memo', 'transcriptHead',
  'jsonFileId', 'mdFileId'
];

// ─ Action: meeting_save ─────────────────────────────────────
function meetingSave(data) {
  try {
    // 1) 세션 검증 (token 은 doPost 에서 이미 검증됨)
    var sess = meetingCheckSession_(data && data.session);
    if (!sess.ok) return jsonRes(sess);

    // 2) payload 검증 (data.payload 는 클라가 보낸 객체)
    var payload = data && data.payload;
    var v = validateMeetingPayload_(payload);
    if (!v.ok) return jsonRes(v);

    // 3) 등급 폴더
    var level = String(payload.level || 'L3').toUpperCase();
    if (!MEETING_LEVEL_FOLDERS[level]) level = 'L3';
    var levelFolder = getOrCreateLevelFolder_(level);

    // 4) record 객체 + 파일명
    var id    = Utilities.getUuid().slice(0, 8);
    var now   = new Date();
    var stamp = Utilities.formatDate(now, 'Asia/Seoul', 'yyyyMMdd_HHmmss');
    var titleSafe = safeFilename_((payload.meta && payload.meta.title) || 'untitled');
    var baseName  = stamp + '_' + titleSafe + '_' + id;
    var record    = buildMeetingRecord_(id, sess.email, level, payload, now);

    // 5) Drive 파일 2개 생성
    var jsonFile = levelFolder.createFile(
      baseName + '.json',
      JSON.stringify(record, null, 2),
      'application/json'
    );
    var mdFile = levelFolder.createFile(
      baseName + '.md',
      buildMeetingMarkdown_(record),
      'text/markdown'
    );

    // 6) 시트 색인 row append
    appendMeetingRow_(record, jsonFile.getId(), mdFile.getId());

    // 7) 응답 — 클라가 .doc 다운로드 트리거하도록 docContent 포함
    return jsonRes({
      ok:          true,
      id:          id,
      jsonFileId:  jsonFile.getId(),
      mdFileId:    mdFile.getId(),
      docContent:  buildMeetingDocHtml_(record),
      docFilename: baseName + '.doc'
    });
  } catch (err) {
    Logger.log('[meetingSave] error: ' + (err && err.stack || err));
    return jsonRes({
      ok: false,
      error: 'server_error',
      message: (err && err.message) || String(err)
    });
  }
}

// ─ 세션 검증 (chat 패턴 그대로) ──────────────────────────────
function meetingCheckSession_(token) {
  token = String(token || '').trim();
  if (!token) return { ok: false, error: 'session_invalid', message: '로그인이 필요합니다' };
  var stored = PropertiesService.getScriptProperties().getProperty('sess_' + token);
  if (!stored) return { ok: false, error: 'session_invalid', message: '로그인이 필요합니다' };
  var sess;
  try { sess = JSON.parse(stored); }
  catch (e) { return { ok: false, error: 'session_invalid', message: '세션 손상 — 재로그인해 주세요' }; }
  var staff = lookupStaffByEmail_(sess.email);
  if (!staff) return { ok: false, error: 'session_invalid', message: '등록된 이메일이 아닙니다' };
  return { ok: true, email: sess.email, grade: staff.grade };
}

// ─ payload 검증 ─────────────────────────────────────────────
function validateMeetingPayload_(p) {
  if (!p || typeof p !== 'object') {
    return { ok: false, error: 'payload_invalid', message: 'payload 가 비어있음' };
  }
  if (!p.data || typeof p.data !== 'object') {
    return { ok: false, error: 'payload_invalid', message: 'data 누락' };
  }
  if (!p.meta || typeof p.meta !== 'object') {
    return { ok: false, error: 'payload_invalid', message: 'meta 누락' };
  }
  if (!String(p.meta.title || '').trim()) {
    return { ok: false, error: 'payload_invalid', message: '제목 누락' };
  }
  return { ok: true };
}

// ─ record 객체 (시트·파일 공용) ─────────────────────────────
function buildMeetingRecord_(id, email, level, payload, now) {
  var d = payload.data || {};
  var m = payload.meta || {};
  var s = d.summary    || {};
  var safeLen = function(v){
    return (v && typeof v.length === 'number') ? v.length : 0;
  };
  return {
    id:                  id,
    createdAt:           now.toISOString(),
    email:               email,
    title:               m.title       || '',
    meetingDate:         m.meetingDate || '',
    project:             m.project     || '',
    memo:                m.memo        || '',
    level:               level,
    levelRationale:      d.level_rationale || '',
    duration:            Number(d.duration || 0),
    speakersCount:       safeLen(d.speakers),
    segmentsCount:       safeLen(d.segments),
    correctedTranscript: d.corrected_transcript || '',
    transcript:          d.transcript || '',
    summary: {
      agenda:      Array.isArray(s.agenda)       ? s.agenda       : [],
      decisions:   Array.isArray(s.decisions)    ? s.decisions    : [],
      actionItems: Array.isArray(s.action_items) ? s.action_items : []
    },
    kbApplied:          Array.isArray(d.kb_applied) ? d.kb_applied : [],
    postprocessApplied: !!d.postprocess_applied,
    postprocessMeta:    d.postprocess_meta || null,
    elapsedSec:         Number(payload.elapsedSec || 0)
  };
}

// ─ 폴더 자동 생성·캐싱 ──────────────────────────────────────
function getOrCreateMeetingRoot_() {
  var props  = PropertiesService.getScriptProperties();
  var cached = props.getProperty('MEETING_ROOT_FOLDER_ID');
  if (cached) {
    try { return DriveApp.getFolderById(cached); }
    catch (e) { /* 캐시 무효, 재생성 */ }
  }
  var parent = DriveApp.getRootFolder(); // My Drive 직속
  var iter   = parent.getFoldersByName(MEETING_ROOT_NAME);
  var root   = iter.hasNext() ? iter.next() : parent.createFolder(MEETING_ROOT_NAME);
  props.setProperty('MEETING_ROOT_FOLDER_ID', root.getId());
  return root;
}

function getOrCreateLevelFolder_(level) {
  var root = getOrCreateMeetingRoot_();
  var name = MEETING_LEVEL_FOLDERS[level] || MEETING_LEVEL_FOLDERS.L3;
  var iter = root.getFoldersByName(name);
  return iter.hasNext() ? iter.next() : root.createFolder(name);
}

// ─ 시트 색인 ────────────────────────────────────────────────
function getOrCreateMeetingSheet_() {
  var ss = SpreadsheetApp.openById(QUERY_SHEETS_ID);
  var sh = ss.getSheetByName(MEETING_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(MEETING_SHEET_NAME);
    sh.appendRow(MEETING_SHEET_HEADERS);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, MEETING_SHEET_HEADERS.length).setFontWeight('bold');
  }
  return sh;
}

function appendMeetingRow_(record, jsonFileId, mdFileId) {
  var sh = getOrCreateMeetingSheet_();
  var transcriptHead = (record.correctedTranscript || record.transcript || '').slice(0, 300);
  sh.appendRow([
    record.id,
    record.createdAt,
    record.email,
    record.title,
    record.meetingDate,
    record.project,
    record.level,
    record.duration,
    record.speakersCount,
    record.segmentsCount,
    JSON.stringify(record.summary.agenda),
    JSON.stringify(record.summary.decisions),
    JSON.stringify(record.summary.actionItems),
    JSON.stringify(record.kbApplied),
    record.levelRationale,
    record.memo,
    transcriptHead,
    jsonFileId,
    mdFileId
  ]);
}

// ─ 파일명 정화 ──────────────────────────────────────────────
function safeFilename_(s) {
  s = String(s || '').trim();
  if (!s) return 'untitled';
  s = s.replace(/[\\/:*?"<>|\r\n\t]+/g, ''); // 파일시스템 금지 문자
  s = s.replace(/\s+/g, '_');
  if (s.length > 80) s = s.slice(0, 80);
  return s || 'untitled';
}

function formatDuration_(sec) {
  sec = Number(sec) || 0;
  var m = Math.floor(sec / 60);
  var s = Math.round(sec % 60);
  return m + '분 ' + s + '초';
}

// ─ Markdown 회의록 ──────────────────────────────────────────
function buildMeetingMarkdown_(r) {
  var out = [];
  out.push('# ' + r.title);
  out.push('');
  out.push('- **일자**: ' + r.meetingDate);
  out.push('- **프로젝트**: ' + (r.project || '(미지정)'));
  out.push('- **등급**: ' + r.level);
  if (r.levelRationale) out.push('  📌 판단 근거: ' + r.levelRationale);
  out.push('- **작성자**: ' + r.email);
  out.push('- **처리**: ' + formatDuration_(r.duration) +
           ' / 화자 ' + r.speakersCount + '명 / 세그먼트 ' + r.segmentsCount + '개');
  out.push('');

  out.push('## 회의 요약');
  out.push('');
  var hasAny = false;
  if (r.summary.agenda.length) {
    hasAny = true;
    out.push('### 📋 안건');
    r.summary.agenda.forEach(function(a){ out.push('- ' + a); });
    out.push('');
  }
  if (r.summary.decisions.length) {
    hasAny = true;
    out.push('### ✅ 결정사항');
    r.summary.decisions.forEach(function(d){ out.push('- ' + d); });
    out.push('');
  }
  if (r.summary.actionItems.length) {
    hasAny = true;
    out.push('### ▶ 액션아이템');
    r.summary.actionItems.forEach(function(a){
      var who = a && a.who ? '**' + a.who + '**: ' : '';
      var due = a && a.due ? ' (~' + a.due + ')'   : '';
      out.push('- ' + who + ((a && a.what) || '') + due);
    });
    out.push('');
  }
  if (!hasAny) out.push('_(요약 없음)_\n');

  if (r.kbApplied.length) {
    out.push('## 🏷️ 적용 사전 단어');
    out.push(r.kbApplied.join(', '));
    out.push('');
  }

  out.push('## 📝 변환된 텍스트');
  out.push('');
  // 각 줄을 별도 단락으로 (빈 줄로 분리) — Markdown 뷰어에서 [화자]별 줄바꿈 보장
  var transcriptText = r.correctedTranscript || r.transcript || '';
  if (transcriptText){
    var lines = transcriptText.split('\n')
      .map(function(s){ return s.trim(); })
      .filter(function(s){ return s; });
    out.push(lines.join('\n\n'));
  } else {
    out.push('_(텍스트 없음)_');
  }
  out.push('');

  if (r.memo) {
    out.push('---');
    out.push('## 📎 메모 (작성자 입력)');
    out.push(r.memo);
    out.push('');
  }

  out.push('---');
  out.push('*저장 ID: `' + r.id + '` · 저장 시각: ' + r.createdAt + '*');
  return out.join('\n');
}

// ─ Doc 다운로드용 HTML (Word·한글 인식. 확장자 .doc + MIME application/msword) ──
function buildMeetingDocHtml_(r) {
  var esc = function(s){
    return String(s == null ? '' : s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;');
  };
  var nl2br = function(s){ return esc(s).replace(/\n/g, '<br>'); };

  var html = [];
  html.push('<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">');
  html.push('<head>');
  html.push('<meta charset="utf-8">');
  html.push('<title>' + esc(r.title) + '</title>');
  html.push('<style>');
  html.push('body{font-family:"맑은 고딕","Malgun Gothic",sans-serif;font-size:11pt;line-height:1.6;color:#222;}');
  html.push('h1{font-size:20pt;border-bottom:2px solid #444;padding-bottom:6pt;margin-bottom:12pt;}');
  html.push('h2{font-size:14pt;margin-top:18pt;border-bottom:1px solid #888;padding-bottom:3pt;}');
  html.push('h3{font-size:12pt;margin-top:12pt;}');
  html.push('ul.meta{margin:8pt 0 16pt 0;padding:0;}');
  html.push('ul.meta li{list-style:none;padding:1pt 0;}');
  html.push('.transcript{border:1px solid #ddd;padding:10pt;background:#fafafa;}');
  html.push('.transcript p{margin:4pt 0;line-height:1.55;}');
  html.push('.kb{color:#1a73e8;}');
  html.push('.rationale{color:#555;font-style:italic;}');
  html.push('.footer{color:#888;font-size:9pt;margin-top:24pt;border-top:1px solid #ccc;padding-top:6pt;}');
  html.push('</style>');
  html.push('</head><body>');

  html.push('<h1>' + esc(r.title) + '</h1>');
  html.push('<ul class="meta">');
  html.push('<li><b>일자</b>: ' + esc(r.meetingDate) + '</li>');
  html.push('<li><b>프로젝트</b>: ' + esc(r.project || '(미지정)') + '</li>');
  html.push('<li><b>등급</b>: ' + esc(r.level) +
           (r.levelRationale ? ' &nbsp; <span class="rationale">📌 ' + esc(r.levelRationale) + '</span>' : '') +
           '</li>');
  html.push('<li><b>작성자</b>: ' + esc(r.email) + '</li>');
  html.push('<li><b>처리</b>: ' + esc(formatDuration_(r.duration)) +
           ' / 화자 ' + r.speakersCount + '명 / 세그먼트 ' + r.segmentsCount + '개</li>');
  html.push('</ul>');

  html.push('<h2>회의 요약</h2>');
  var hasAny = false;
  if (r.summary.agenda.length) {
    hasAny = true;
    html.push('<h3>📋 안건</h3><ul>');
    r.summary.agenda.forEach(function(a){ html.push('<li>' + esc(a) + '</li>'); });
    html.push('</ul>');
  }
  if (r.summary.decisions.length) {
    hasAny = true;
    html.push('<h3>✅ 결정사항</h3><ul>');
    r.summary.decisions.forEach(function(d){ html.push('<li>' + esc(d) + '</li>'); });
    html.push('</ul>');
  }
  if (r.summary.actionItems.length) {
    hasAny = true;
    html.push('<h3>▶ 액션아이템</h3><ul>');
    r.summary.actionItems.forEach(function(a){
      var who = a && a.who ? '<b>' + esc(a.who) + '</b>: ' : '';
      var due = a && a.due ? ' (~' + esc(a.due) + ')'      : '';
      html.push('<li>' + who + esc((a && a.what) || '') + due + '</li>');
    });
    html.push('</ul>');
  }
  if (!hasAny) html.push('<p><i>(요약 없음)</i></p>');

  if (r.kbApplied.length) {
    html.push('<h2>🏷️ 적용 사전 단어</h2>');
    html.push('<p class="kb">' + r.kbApplied.map(esc).join(', ') + '</p>');
  }

  html.push('<h2>📝 변환된 텍스트</h2>');
  // 각 줄을 별도 <p> 단락으로 — Word·한글이 [화자]별 줄바꿈 확실하게 인식
  var transcriptText = r.correctedTranscript || r.transcript || '';
  if (transcriptText){
    var lines = transcriptText.split('\n')
      .map(function(s){ return s.trim(); })
      .filter(function(s){ return s; });
    html.push('<div class="transcript">');
    lines.forEach(function(ln){
      html.push('<p>' + esc(ln) + '</p>');
    });
    html.push('</div>');
  } else {
    html.push('<div class="transcript"><p>(텍스트 없음)</p></div>');
  }

  if (r.memo) {
    html.push('<h2>📎 메모 (작성자 입력)</h2>');
    html.push('<p>' + nl2br(r.memo) + '</p>');
  }

  html.push('<div class="footer">저장 ID: ' + esc(r.id) + ' &middot; 저장 시각: ' + esc(r.createdAt) + '</div>');
  html.push('</body></html>');
  return html.join('\n');
}

// ─ 수동 검증용 (GAS 에디터 ▶ 실행) ──────────────────────────
// 사용법: 함수명 선택 → ▶ 클릭. 아래 함수가 폴더·시트 자동 생성을 별도 검증.
function _meetingSelfTest() {
  var root = getOrCreateMeetingRoot_();
  var l1   = getOrCreateLevelFolder_('L1');
  var l2   = getOrCreateLevelFolder_('L2');
  var l3   = getOrCreateLevelFolder_('L3');
  var sh   = getOrCreateMeetingSheet_();
  Logger.log('[meeting] root: ' + root.getName() + ' (' + root.getId() + ')');
  Logger.log('[meeting] L1:   ' + l1.getName());
  Logger.log('[meeting] L2:   ' + l2.getName());
  Logger.log('[meeting] L3:   ' + l3.getName());
  Logger.log('[meeting] sheet: ' + sh.getName() + ' rows=' + sh.getLastRow());
}

// ━━━ 챗봇 tool 통합 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ChatAPI.js 의 CHAT_TOOLS 와 합류 (getAllChatTools_). dispatch 는 executeChatTool_.
// QUERY_GRADE_ORDER (QueryAPI.js) 재사용 — { L1:1, L2:2, L3:3 }.
//   접근 규칙: userOrder <= rowOrder 이면 열람 가능 (L1 user 는 L1/L2/L3, L3 user 는 L3 만).

var MEETING_CHAT_LOAD_LIMIT = 30;          // 매칭 한도 (브리핑 60 보다 낮게 — 한 건당 정보량이 큼)
var MEETING_FULL_TEXT_CAP   = 30000;       // load_meeting_full 단일 응답 char 한도

var MEETING_TOOLS = [
  {
    name: 'load_meetings',
    description: '녹취록(회의·통화·인터뷰) 아카이브에서 기간/키워드 조건의 녹취록 메타+요약을 가져옵니다. 등급별 접근 필터는 서버가 자동 적용. 30건 초과 시 _too_many:true 반환 — 사용자에게 범위 좁힘 요청. 본문은 안건/결정사항/액션아이템 + transcriptHead(앞 300자)만 포함. 전체 변환 텍스트가 필요하면 load_meeting_full 호출.',
    input_schema: {
      type: 'object',
      properties: {
        from:    { type: 'string', description: 'YYYY-MM-DD 시작일 (녹취 일자 meetingDate 기준)' },
        to:      { type: 'string', description: 'YYYY-MM-DD 종료일 (from 과 같거나 이후)' },
        keyword: { type: 'string', description: '제목·프로젝트·메모·요약·녹취 head 에서 검색할 키워드. 빈 문자열이면 기간 내 전체.' }
      },
      required: ['from', 'to']
    }
  },
  {
    name: 'load_meeting_full',
    description: '특정 녹취록 한 건의 전체 변환 텍스트(.md)를 반환합니다. id 는 load_meetings 결과의 id 필드. 사용자 등급보다 높은 등급의 녹취록이면 거절. 30000자 초과 시 잘려서 반환됨.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '녹취록 id (load_meetings 결과 항목의 id)' }
      },
      required: ['id']
    }
  }
];

// ─ Tool: load_meetings ─────────────────────────
function meetingToolLoad_(input, grade, email) {
  var from    = String(input.from    || '').trim();
  var to      = String(input.to      || '').trim();
  var keyword = String(input.keyword || '').trim().toLowerCase();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return { error: 'invalid_date_format', expected: 'YYYY-MM-DD' };
  }
  if (from > to) return { error: 'from_after_to', hint: 'from 은 to 보다 같거나 이전이어야 합니다' };

  var userOrder = QUERY_GRADE_ORDER[grade] || 3;

  var ss = SpreadsheetApp.openById(QUERY_SHEETS_ID);
  var sh = ss.getSheetByName(MEETING_SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) {
    Logger.log('[meetingTool] load_meetings_empty_sheet email=' + email + ' from=' + from + ' to=' + to);
    return { meetings: [], scanned: 0 };
  }

  var values  = sh.getDataRange().getValues();
  var headers = values[0];
  var idx = function(name) { return headers.indexOf(name); };
  var I = {
    id:             idx('id'),
    email:          idx('email'),
    title:          idx('title'),
    meetingDate:    idx('meetingDate'),
    project:        idx('project'),
    level:          idx('level'),
    duration:       idx('duration'),
    speakersCount:  idx('speakersCount'),
    segmentsCount:  idx('segmentsCount'),
    agenda:         idx('agenda'),
    decisions:      idx('decisions'),
    actionItems:    idx('actionItems'),
    levelRationale: idx('levelRationale'),
    memo:           idx('memo'),
    transcriptHead: idx('transcriptHead')
  };

  var matched = [];
  var scanned = 0;
  var blockedByGrade = 0;

  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    // Sheets 가 'YYYY-MM-DD' 문자열을 자동으로 Date 객체로 변환해 저장하는 경우가 많음.
    // getValues() 가 그걸 그대로 Date 로 돌려주므로 두 케이스 모두 처리.
    var rawDate = row[I.meetingDate];
    var meetingDate;
    if (rawDate instanceof Date) {
      meetingDate = Utilities.formatDate(rawDate, 'Asia/Seoul', 'yyyy-MM-dd');
    } else {
      meetingDate = String(rawDate || '').slice(0, 10);
    }
    if (!meetingDate || meetingDate.length < 10) continue;
    if (meetingDate < from || meetingDate > to) continue;
    scanned++;

    var rowLevel = String(row[I.level] || 'L3').toUpperCase();
    var rowOrder = QUERY_GRADE_ORDER[rowLevel] || 3;
    if (userOrder > rowOrder) { blockedByGrade++; continue; }

    if (keyword) {
      var hay = [
        row[I.title], row[I.project], row[I.memo], row[I.transcriptHead],
        row[I.agenda], row[I.decisions], row[I.actionItems], row[I.levelRationale]
      ].map(function(v){ return String(v || '').toLowerCase(); }).join(' ');
      if (hay.indexOf(keyword) === -1) continue;
    }

    var parseArr = function(s) {
      if (!s) return [];
      try { var a = JSON.parse(s); return Array.isArray(a) ? a : []; }
      catch(e) { return []; }
    };

    matched.push({
      id:             String(row[I.id]),
      title:          String(row[I.title] || ''),
      meetingDate:    meetingDate,
      project:        String(row[I.project] || ''),
      level:          rowLevel,
      duration:       Number(row[I.duration] || 0),
      speakersCount:  Number(row[I.speakersCount] || 0),
      segmentsCount:  Number(row[I.segmentsCount] || 0),
      summary: {
        agenda:      parseArr(row[I.agenda]),
        decisions:   parseArr(row[I.decisions]),
        actionItems: parseArr(row[I.actionItems])
      },
      memo:           String(row[I.memo] || ''),
      transcriptHead: String(row[I.transcriptHead] || ''),
      author:         String(row[I.email] || ''),
      levelRationale: String(row[I.levelRationale] || '')
    });
  }

  if (matched.length > MEETING_CHAT_LOAD_LIMIT) {
    Logger.log('[meetingTool] load_meetings_too_many email=' + email + ' from=' + from + ' to=' + to + ' kw=' + keyword + ' matched=' + matched.length);
    return {
      _too_many:     true,
      matched_count: matched.length,
      scanned:       scanned,
      limit:         MEETING_CHAT_LOAD_LIMIT,
      suggestion:    '매칭 ' + matched.length + '건 — 한도 ' + MEETING_CHAT_LOAD_LIMIT + '건 초과. 기간을 좁히거나 키워드를 더 구체화해주세요.'
    };
  }

  Logger.log('[meetingTool] load_meetings_ok email=' + email + ' from=' + from + ' to=' + to + ' kw=' + keyword + ' matched=' + matched.length + ' blocked=' + blockedByGrade);
  return {
    meetings: matched,
    scanned:  scanned,
    blocked_by_grade: blockedByGrade  // 사용자 등급으로 가려진 건수 (UI 비공개, LLM 컨텍스트용)
  };
}

// ─ Tool: load_meeting_full ─────────────────────
function meetingToolLoadFull_(input, grade, email) {
  var id = String(input.id || '').trim();
  if (!id) return { error: 'id_missing' };

  var userOrder = QUERY_GRADE_ORDER[grade] || 3;

  var ss = SpreadsheetApp.openById(QUERY_SHEETS_ID);
  var sh = ss.getSheetByName(MEETING_SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) return { error: 'not_found' };

  var values  = sh.getDataRange().getValues();
  var headers = values[0];
  var iId      = headers.indexOf('id');
  var iLevel   = headers.indexOf('level');
  var iMd      = headers.indexOf('mdFileId');
  var iTitle   = headers.indexOf('title');
  var iDate    = headers.indexOf('meetingDate');
  var iProject = headers.indexOf('project');

  for (var r = 1; r < values.length; r++) {
    if (String(values[r][iId]) !== id) continue;

    var rowLevel = String(values[r][iLevel] || 'L3').toUpperCase();
    var rowOrder = QUERY_GRADE_ORDER[rowLevel] || 3;
    if (userOrder > rowOrder) {
      Logger.log('[meetingTool] load_meeting_full_blocked email=' + email + ' id=' + id + ' rowLevel=' + rowLevel);
      return { error: 'grade_blocked', message: '이 녹취록은 더 높은 등급에서만 열람 가능합니다.' };
    }

    var mdId = String(values[r][iMd] || '');
    if (!mdId) return { error: 'no_md_file' };

    try {
      var content = DriveApp.getFileById(mdId).getBlob().getDataAsString();
      var truncated = content.length > MEETING_FULL_TEXT_CAP;
      var capped = truncated ? content.slice(0, MEETING_FULL_TEXT_CAP) + '\n\n... (이하 ' + (content.length - MEETING_FULL_TEXT_CAP) + '자 생략 — 전체는 사본 다운로드)' : content;
      Logger.log('[meetingTool] load_meeting_full_ok email=' + email + ' id=' + id + ' chars=' + content.length + ' truncated=' + truncated);
      var rawDate = values[r][iDate];
      var meetingDate = (rawDate instanceof Date)
        ? Utilities.formatDate(rawDate, 'Asia/Seoul', 'yyyy-MM-dd')
        : String(rawDate || '').slice(0, 10);
      return {
        id:          id,
        title:       String(values[r][iTitle] || ''),
        meetingDate: meetingDate,
        project:     String(values[r][iProject] || ''),
        level:       rowLevel,
        markdown:    capped,
        truncated:   truncated
      };
    } catch(e) {
      Logger.log('[meetingTool] load_meeting_full_fetch_failed id=' + id + ' err=' + e.message);
      return { error: 'fetch_failed', message: e.message };
    }
  }
  return { error: 'not_found' };
}

// ─ 진단용 (GAS 에디터 ▶ 실행) ─────────────────────────────
// 녹취기록 시트의 모든 row 와 검색 매칭 시뮬레이션을 로그로 출력.
// 사용자가 GAS 에디터에서 함수 선택 → ▶ 클릭 → 실행 로그 탭 확인.
function _meetingSearchDiag() {
  var ss = SpreadsheetApp.openById(QUERY_SHEETS_ID);
  var sh = ss.getSheetByName(MEETING_SHEET_NAME);
  if (!sh) { Logger.log('[diag] 녹취기록 탭이 없습니다 — 녹취록이 아직 한 건도 저장되지 않았거나 다른 시트를 보고 있음. QUERY_SHEETS_ID=' + QUERY_SHEETS_ID); return; }
  Logger.log('[diag] sheet=' + sh.getName() + ' rows=' + sh.getLastRow() + ' (시트ID=' + QUERY_SHEETS_ID + ')');
  if (sh.getLastRow() < 2) { Logger.log('[diag] row 0건 — 녹취록 저장이 시트에 도달하지 않았습니다'); return; }
  var values = sh.getDataRange().getValues();
  Logger.log('[diag] headers=' + JSON.stringify(values[0]));
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var iDate = values[0].indexOf('meetingDate');
    var iTitle = values[0].indexOf('title');
    var iLevel = values[0].indexOf('level');
    var iId = values[0].indexOf('id');
    var raw = row[iDate];
    var rawType = (raw instanceof Date) ? 'Date' : (typeof raw);
    var formatted = (raw instanceof Date)
      ? Utilities.formatDate(raw, 'Asia/Seoul', 'yyyy-MM-dd')
      : String(raw || '').slice(0, 10);
    Logger.log('[diag] row#' + r
      + ' id=' + row[iId]
      + ' title=' + row[iTitle]
      + ' level=' + row[iLevel]
      + ' meetingDate(raw type=' + rawType + ', value=' + raw + ')'
      + ' formatted=' + formatted);
  }
  Logger.log('[diag] 검색 시뮬: from=2026-04-30 to=2026-04-30 keyword=""');
  var sim = meetingToolLoad_({from:'2026-04-30', to:'2026-04-30', keyword:''}, 'L1', 'diag@local');
  Logger.log('[diag] 시뮬결과: matched=' + (sim.meetings ? sim.meetings.length : 'err') + ' scanned=' + sim.scanned + ' blocked=' + sim.blocked_by_grade + (sim.error ? ' error=' + sim.error : ''));
}
