// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 챗봇 — 브리핑 아카이브 자연어 대화 (test)
//   흐름: chat_send(session, convId, message) →
//         시트 '대화기록' 에서 같은 convId 의 turn 들 로드 →
//         Sonnet tool-use 루프 (tool: load_briefings) →
//         새 turn 들 시트 append + 같은 convId 의 expires_at 일괄 갱신 →
//         답변 반환
//
//   convId 는 클라가 발급 (UUID). "+ 새 대화" = 클라가 새 convId 생성.
//   만료 = 마지막 turn 으로부터 7일. cleanupExpiredChatTurns 가 daily 청소.
//
//   QueryAPI.js 의 글로벌 헬퍼들 재사용:
//     - QUERY_SHEETS_ID, QUERY_BRIEFING_FOLDERS
//     - lookupStaffByEmail_, loadBriefingsMultiRange_, matchesAnyKeyword_, peekUpperFolderHits_
//     - jsonRes
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var CHAT_LOG_SHEET   = '대화기록';
var CHAT_TTL_DAYS    = 7;
var CHAT_MODEL       = 'claude-sonnet-4-6';
var CHAT_MAX_ITER    = 10;       // tool-use 무한 루프 안전장치
var CHAT_MAX_TOKENS  = 4096;     // 답변 max_tokens
var CHAT_LOAD_LIMIT  = 60;       // load_briefings 매칭 파일 수 한도 (2026-04-29 30→60: 1주일~10일 단위 검색 허용)
var CHAT_LOAD_BYTES  = 240000;   // 매칭 본문 합산 char 한도 — 약 96K 토큰 (2026-04-29 80000→240000: 1주일+ 검색 통과용. ITPM Tier 2+ 가정)

// 등급별 사전 차단 키워드 — 사용자 메시지 substring 매칭 시 LLM 호출 없이 즉시 차단.
// L1 은 제한 없음. 운영하며 조정 가능.
var BLOCKED_KEYWORDS_BY_GRADE = {
  L3: ['공무원 접대', '접대비', '재무', '회계', '재무제표', '급여명세', '급여 명세', '인사평가', '성과평가'],
  L2: ['임원 재무', '재무제표', '급여명세']
};
var CHAT_BLOCKED_MSG = '🔒 이 주제는 검색이 제한되어 있어요. 상급자에게 문의해주세요.';

var CHAT_TOOLS = [{
  name: 'load_briefings',
  description: '일일 업무보고 아카이브에서 기간/키워드 조건의 일일 브리핑을 가져옵니다. 등급별 폴더는 서버가 자동 적용합니다. 매칭 30건 초과 시 _too_many:true 가 반환되며, 그 경우 사용자에게 자연스럽게 범위 좁힘을 요청하세요. ※ 회의·통화·녹취 관련 질문은 load_meetings 사용.',
  input_schema: {
    type: 'object',
    properties: {
      from:    { type: 'string', description: 'YYYY-MM-DD 시작일' },
      to:      { type: 'string', description: 'YYYY-MM-DD 종료일 (from 과 같거나 이후)' },
      keyword: { type: 'string', description: '선택적 키워드 필터. 빈 문자열 또는 미지정이면 기간 내 전체 브리핑.' }
    },
    required: ['from', 'to']
  }
}, {
  name: 'load_ai_index',
  description: 'AI 인덱스 시트 — 사용자 검증된 매핑 (A_인덱스) 과 Claude 학습 누적 (B_학습) 을 한 번에 read. 약칭·정정·키워드 alias·사내 시스템·부서 매핑 등 검색 hint. 본격 검색 (load_briefings/load_meetings) 전에 우선 호출하면 실패 호출 횟수와 토큰을 줄일 수 있습니다. 인자 없음.',
  input_schema: {
    type: 'object',
    properties: {},
    required: []
  }
}, {
  name: 'note_learning',
  description: '검색·답변 중 발견한 새 매핑·약칭·정정을 AI 인덱스 (B_학습 영역) 에 append. 같은 (category, key, value) 이 이미 있으면 자동 스킵. 사용자가 자주 헷갈려하는 약칭, 매핑 오류 발견 시 호출.',
  input_schema: {
    type: 'object',
    properties: {
      category: { type: 'string', description: '분류 — PJ 약칭 / 사내 시스템 / 부서 매핑 / 외부 키워드 / 정정 등' },
      key:      { type: 'string', description: '검색·매칭에 쓰일 키워드' },
      value:    { type: 'string', description: '그 키가 매핑되는 정보 (정식명·코드·의미)' }
    },
    required: ['category', 'key', 'value']
  }
}];

function getAllChatTools_() {
  var meetingTools = (typeof MEETING_TOOLS !== 'undefined' && Array.isArray(MEETING_TOOLS)) ? MEETING_TOOLS : [];
  return CHAT_TOOLS.concat(meetingTools);
}

// ─ Action: chat_load ───────────────────────────────
//   같은 convId 의 user/assistant turn 만 turnIdx 오름차순 반환.
//   tool turn 은 UI 노출 안 함 (서버 내부용).
//   convId 가 비었거나 만료됐으면 빈 배열.
function chatLoad(params) {
  try {
    var sess = chatCheckSession_(params.session);
    if (!sess.ok) return jsonRes({ok: false, error: sess.error, message: sess.message});

    var convId = String(params.convId || '').trim();
    if (!convId) return jsonRes({ok: true, turns: []});

    var turns = readChatTurnsForConv_(convId, sess.email);
    var visible = turns
      .filter(function(t){ return t.role === 'user' || t.role === 'assistant'; })
      .map(function(t){
        return {
          role:    t.role,
          content: extractDisplayText_(t.content)
        };
      })
      .filter(function(t){ return t.content; });   // 빈 문자열(tool-use 만 있던 assistant turn) 제외

    return jsonRes({ok: true, turns: visible});
  } catch(err) {
    return jsonRes({ok: false, error: 'chat_load 오류: ' + err.message});
  }
}

// ─ Action: chat_send ───────────────────────────────
function chatSend(params) {
  try {
    var sess = chatCheckSession_(params.session);
    if (!sess.ok) return jsonRes({ok: false, error: sess.error, message: sess.message});

    var convId      = String(params.convId  || '').trim();
    var userMessage = String(params.message || '').trim();
    if (!convId)      return jsonRes({ok: false, error: 'convId 누락'});
    if (!userMessage) return jsonRes({ok: false, error: '메시지 비어있음'});

    var email    = sess.email;
    var grade    = sess.grade;
    var folderId = QUERY_BRIEFING_FOLDERS[grade];
    if (!folderId) return jsonRes({ok: false, error: '등급 확인 실패: ' + grade});

    // 1. 기존 turn 로드 (만료된 row 자동 필터)
    var existing = readChatTurnsForConv_(convId, email);
    var nextIdx  = existing.length;

    // 1-A. 사전 차단 layer — 등급별 금지 키워드 매칭 시 LLM 호출 없이 즉시 차단 메시지 반환.
    //      차단된 user/assistant turn 도 시트에 기록 (운영 분석용).
    var blockedKw = checkBlockedKeyword_(userMessage, grade);
    if (blockedKw) {
      var bNow       = new Date();
      var bExpiresAt = new Date(bNow.getTime() + CHAT_TTL_DAYS * 24 * 60 * 60 * 1000);
      writeChatTurn_(convId, nextIdx,     email, grade, 'user',      userMessage,      bNow, bExpiresAt);
      writeChatTurn_(convId, nextIdx + 1, email, grade, 'assistant', CHAT_BLOCKED_MSG, bNow, bExpiresAt);
      if (existing.length > 0) bumpExpiryForConv_(convId, bExpiresAt);
      Logger.log('[chatSend] blocked email=' + email + ' grade=' + grade + ' kw=' + blockedKw);
      return jsonRes({
        ok:          true,
        reply:       CHAT_BLOCKED_MSG,
        turns_added: 2,
        blocked:     true
      });
    }

    // 2. messages 배열 빌드 (Anthropic API 형식)
    //    시트엔 'tool' role 로 저장돼 있지만, Anthropic 은 user/assistant 만 허용.
    //    tool_result content blocks 는 user role 안에 넣어야 함.
    var messages = existing.map(function(t){
      return {
        role:    (t.role === 'tool') ? 'user' : t.role,
        content: t.content
      };
    });
    messages.push({role: 'user', content: userMessage});

    // 3. 시스템 프롬프트
    var dateRange    = getChatDateRangeForFolder_(folderId);
    var todayStr     = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
    var systemPrompt = buildChatSystemPrompt_(grade, todayStr, dateRange);

    // 4. tool-use 루프
    var newTurns = [{role: 'user', content: userMessage}];
    var assistantText = '';
    var stoppedNormally = false;

    var allTools = getAllChatTools_();
    for (var iter = 0; iter < CHAT_MAX_ITER; iter++) {
      var resp = callSonnetWithTools_(messages, systemPrompt, allTools);
      if (resp.error) {
        Logger.log('[chatSend] Claude raw error: ' + resp.error);   // 디버깅용 원문 보존
        return jsonRes({ok: false, error: friendlyClaudeError_(resp.error)});
      }

      // assistant 응답 추가 (content = blocks 배열)
      messages.push({role: 'assistant', content: resp.content});
      newTurns.push({role: 'assistant', content: resp.content});

      if (resp.stop_reason === 'tool_use') {
        var toolUses = resp.content.filter(function(b){ return b.type === 'tool_use'; });
        var toolResults = toolUses.map(function(tu){
          var result = executeChatTool_(tu.name, tu.input, grade, folderId, email, convId);
          return {
            type:        'tool_result',
            tool_use_id: tu.id,
            content:     JSON.stringify(result)
          };
        });
        // tool_result 들은 user role 에 묶여 들어감 (Anthropic 형식)
        messages.push({role: 'user', content: toolResults});
        newTurns.push({role: 'tool', content: toolResults});
        continue;
      }

      // end_turn / max_tokens / stop_sequence
      assistantText   = extractTextFromBlocks_(resp.content);
      stoppedNormally = true;
      break;
    }

    if (!stoppedNormally) {
      assistantText = '대화가 너무 길어졌어요. 새 대화로 다시 시작해 주세요.';
    }

    // 5. 새 turn 들 시트에 append + 같은 convId 의 모든 row expiry 갱신
    var now       = new Date();
    var expiresAt = new Date(now.getTime() + CHAT_TTL_DAYS * 24 * 60 * 60 * 1000);
    newTurns.forEach(function(t, i){
      writeChatTurn_(convId, nextIdx + i, email, grade, t.role, t.content, now, expiresAt);
    });
    if (existing.length > 0) {
      bumpExpiryForConv_(convId, expiresAt);
    }

    return jsonRes({
      ok:          true,
      reply:       assistantText,
      turns_added: newTurns.length
    });
  } catch(err) {
    return jsonRes({ok: false, error: 'chat_send 오류: ' + err.message});
  }
}

// ─ Tool 디스패처 ───────────────────────────────────
function executeChatTool_(name, input, grade, folderId, email, convId) {
  if (name === 'load_briefings') {
    return chatToolLoadBriefings_(input || {}, grade, folderId, email, convId);
  }
  if (name === 'load_meetings') {
    return meetingToolLoad_(input || {}, grade, email);
  }
  if (name === 'load_meeting_full') {
    return meetingToolLoadFull_(input || {}, grade, email);
  }
  if (name === 'load_ai_index') {
    try {
      var entries = loadAIIndex();
      return { ok: true, count: entries.length, entries: entries };
    } catch(e) {
      return { ok: false, error: 'load_ai_index 실패: ' + e.message };
    }
  }
  if (name === 'note_learning') {
    try {
      var i = input || {};
      // 영어 키 (Anthropic schema) → 한글 시트 컬럼 매핑
      var cat = String(i.category || i['카테고리'] || '');
      var key = String(i.key      || i['키']       || '');
      var val = String(i.value    || i['값']       || '');
      var added = appendAIIndexIfNew('B_학습', cat, key, val, 'chat');
      return { ok: true, added: added, message: added ? '인덱스에 추가됨' : '중복 항목 스킵' };
    } catch(e) {
      return { ok: false, error: 'note_learning 실패: ' + e.message };
    }
  }
  return {error: 'unknown_tool: ' + name};
}

// load_briefings 구현 — QueryAPI 의 4-case 로직 재사용
function chatToolLoadBriefings_(input, grade, folderId, email, convId) {
  var from    = String(input.from    || '').trim();
  var to      = String(input.to      || '').trim();
  var keyword = String(input.keyword || '').trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return {error: 'invalid_date_format', expected: 'YYYY-MM-DD'};
  }
  if (from > to) return {error: 'from_after_to', hint: 'from 은 to 보다 같거나 이전이어야 합니다'};

  var ranges  = [{from: from, to: to}];
  var files   = loadBriefingsMultiRange_(folderId, ranges);
  var matched = keyword ? files.filter(function(f){ return matchesAnyKeyword_(f.text, [keyword]); }) : files;

  // 30건 초과 → 본문 안 보내고 거절 메타만
  if (matched.length > CHAT_LOAD_LIMIT) {
    Logger.log('[chatTool] load_briefings_too_many email=' + email + ' from=' + from + ' to=' + to + ' kw=' + keyword + ' matched=' + matched.length);
    return {
      _too_many:     true,
      matched_count: matched.length,
      scanned:       files.length,
      limit:         CHAT_LOAD_LIMIT,
      suggestion:    '매칭 ' + matched.length + '건 — 한도 ' + CHAT_LOAD_LIMIT + '건 초과. 기간을 좁히거나 키워드를 더 구체화해주세요.'
    };
  }

  // 본문 합산 사이즈 가드 — Anthropic ITPM(input tokens per minute) 한도 보호
  var totalChars = matched.reduce(function(sum, f){ return sum + (f.text ? f.text.length : 0); }, 0);
  if (totalChars > CHAT_LOAD_BYTES) {
    Logger.log('[chatTool] load_briefings_too_large email=' + email + ' from=' + from + ' to=' + to + ' kw=' + keyword + ' matched=' + matched.length + ' chars=' + totalChars);
    return {
      _too_large:    true,
      matched_count: matched.length,
      total_chars:   totalChars,
      limit_chars:   CHAT_LOAD_BYTES,
      suggestion:    '매칭은 ' + matched.length + '건이지만 본문 합계 ' + Math.round(totalChars/1000) + 'KB — 한 번에 처리 가능한 양 초과. 키워드를 더 구체화하거나 기간을 좁혀주세요.'
    };
  }

  // 4-case peek (키워드 있을 때만)
  var upperRequired = keyword ? peekUpperFolderHits_(grade, ranges, [keyword]) : null;

  if (matched.length === 0) {
    Logger.log('[chatTool] load_briefings_empty email=' + email + ' from=' + from + ' to=' + to + ' kw=' + keyword + ' upper=' + (upperRequired || ''));
    // case 1 (silent block) 과 case 4 (진짜 없음) 둘 다 동일하게 빈 결과
    return { briefings: [], scanned: files.length };
  }

  var briefings = matched.map(function(f){
    return { date: f.date, content: f.text };
  });

  Logger.log('[chatTool] load_briefings_ok email=' + email + ' from=' + from + ' to=' + to + ' kw=' + keyword + ' matched=' + matched.length + ' upper=' + (upperRequired || ''));

  var result = { briefings: briefings, scanned: files.length };
  if (upperRequired) result._upper_grade_exists = true;
  return result;
}

// ─ 등급별 사전 차단 키워드 매칭 ─
// 사용자 메시지에 금지 키워드(substring)가 포함됐으면 첫 매칭 키워드 반환, 아니면 null.
function checkBlockedKeyword_(message, grade) {
  var list = BLOCKED_KEYWORDS_BY_GRADE[grade] || [];
  for (var i = 0; i < list.length; i++) {
    if (message.indexOf(list[i]) !== -1) return list[i];
  }
  return null;
}

// ─ Claude API raw 에러를 일반 사용자도 이해할 한국어로 변환 ─
// 영어 raw 메시지는 Logger 에 보존 (운영 디버깅용), 사용자에겐 친화적 메시지만.
function friendlyClaudeError_(rawErr) {
  var s = String(rawErr || '');
  if (/rate.?limit|exceed|tokens? per minute|tpm|rpm|450,000|too many requests/i.test(s)) {
    return '한 번에 처리할 수 있는 양을 초과했어요. 검색 범위를 좁혀서 다시 물어봐 주세요. (또는 잠시 후 다시 시도)';
  }
  if (/overloaded/i.test(s)) {
    return '지금 힘클로드 서버가 많이 바빠요. 잠시 후 다시 시도해주세요.';
  }
  if (/quota|credit|billing|insufficient/i.test(s)) {
    return '서비스 사용량 한도에 도달했어요. 관리자에게 문의해주세요.';
  }
  if (/authentication|api.?key|unauthorized|invalid_api/i.test(s)) {
    return '인증 오류가 발생했어요. 관리자에게 문의해주세요.';
  }
  if (/timeout|timed out|deadline/i.test(s)) {
    return '응답이 너무 오래 걸리고 있어요. 잠시 후 다시 시도해주세요.';
  }
  return '일시적인 오류가 발생했어요. 잠시 후 다시 시도해주세요.';
}

// ─ Sonnet 호출 (tool use 지원) ──────────────────────
// 2026-05-12 Prompt Caching 적용:
//   - system 을 block array 로 wrap, 마지막 block 에 cache_control: ephemeral (5분 TTL)
//   - tools 마지막 tool 에 cache_control: ephemeral
//   - tool-use 루프 안 매 iter 마다 system + tools 동일 → cache hit (첫 호출만 write 비용)
//   - 같은 사용자 같은 날 새 chat_send → todayStr·grade·dateRange 동일 → cache hit
//   - 응답 usage 로그로 cache_creation_input_tokens / cache_read_input_tokens 검증
//   - 호출 자체·tool 정의 내용·system prompt 텍스트 전부 보존. cache 메타만 부착.
function callSonnetWithTools_(messages, systemPrompt, tools) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('CLAUDE_KEY');
  if (!apiKey) return {error: 'CLAUDE_KEY 미설정'};

  var systemBlocks = [{
    type: 'text',
    text: String(systemPrompt || ''),
    cache_control: { type: 'ephemeral' }
  }];

  // tools 원본 mutate 방지 — 마지막 tool 만 cache_control 부여한 새 객체로 교체
  var toolsCached = (tools || []).map(function(t, i, arr){
    if (i !== arr.length - 1) return t;
    var copy = {};
    for (var k in t) if (Object.prototype.hasOwnProperty.call(t, k)) copy[k] = t[k];
    copy.cache_control = { type: 'ephemeral' };
    return copy;
  });

  var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    headers: {
      'x-api-key':         apiKey,
      'anthropic-version': '2023-06-01',
      'content-type':      'application/json'
    },
    payload: JSON.stringify({
      model:      CHAT_MODEL,
      max_tokens: CHAT_MAX_TOKENS,
      system:     systemBlocks,
      messages:   messages,
      tools:      toolsCached
    }),
    muteHttpExceptions: true
  });

  var jsonResp;
  try { jsonResp = JSON.parse(resp.getContentText()); }
  catch(e) { return {error: 'Sonnet 응답 파싱 실패: ' + e.message}; }
  if (jsonResp.error) return {error: jsonResp.error.message || JSON.stringify(jsonResp.error)};

  try {
    var u = jsonResp.usage || {};
    Logger.log('[callSonnetWithTools_] usage input=' + (u.input_tokens || 0)
      + ' cache_create=' + (u.cache_creation_input_tokens || 0)
      + ' cache_read=' + (u.cache_read_input_tokens || 0)
      + ' output=' + (u.output_tokens || 0));
  } catch(e) {}

  return {
    content:     jsonResp.content,
    stop_reason: jsonResp.stop_reason
  };
}

// ─ 시스템 프롬프트 ────────────────────────────────

// 프로젝트 마스터 시트 압축형 — 챗봇 system prompt 주입용 (Phase 5b, 2026-05-08)
// 코드별 통합 (도시·구조 같은 코드 → 한 entry, 별칭 합침)
function buildProjectMasterShortSection_() {
  try {
    var sheetId = PropertiesService.getScriptProperties().getProperty('PROJECT_MASTER_SHEET_ID');
    if (!sheetId) return [];
    var ss = SpreadsheetApp.openById(sheetId);
    var sh = ss.getSheets()[0];
    var values = sh.getDataRange().getValues();
    if (values.length < 2) return [];

    var byCode = {};
    for (var i = 1; i < values.length; i++) {
      var origCode = String(values[i][0] || '').trim();
      var newCode  = String(values[i][1] || '').trim();
      var name     = String(values[i][2] || '').trim();
      var aliasStr = String(values[i][3] || '').trim();
      var code = newCode || origCode;
      if (!code || !name) continue;
      if (!byCode[code]) {
        byCode[code] = { code: code, name: name, aliases: [] };
      }
      if (aliasStr) {
        aliasStr.split(',').map(function(s){return s.trim();}).filter(Boolean).forEach(function(a) {
          if (byCode[code].aliases.indexOf(a) < 0) byCode[code].aliases.push(a);
        });
      }
      if (name !== byCode[code].name && byCode[code].aliases.indexOf(name) < 0) {
        byCode[code].aliases.push(name);
      }
    }

    var lines = [
      '[프로젝트 코드 매핑]',
      '코드 prefix: U=도시계획, C=공간기획, S=구조, E=검토·견적, TEMP-=신규 임시'
    ];
    Object.keys(byCode).sort().forEach(function(code) {
      var e = byCode[code];
      var line = code + ': ' + e.name;
      if (e.aliases.length) line += ' [' + e.aliases.join(', ') + ']';
      lines.push(line);
    });
    return lines;
  } catch(e) {
    Logger.log('[buildProjectMasterShortSection_] read 실패: ' + e.message);
    return [];
  }
}

function buildChatSystemPrompt_(grade, todayStr, dateRange) {
  var now = new Date();
  var fmt = function(d){ return Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd'); };
  var dow = function(d){ return ['일','월','화','수','목','금','토'][d.getDay()]; };

  // 어제
  var yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);

  // 한국식 주(월~일) 시작·끝 — JS getDay(): 일=0, 월=1, ..., 토=6
  var jsDay = now.getDay();
  var diffToMonday = (jsDay === 0) ? -6 : (1 - jsDay);
  var thisMonday = new Date(now); thisMonday.setDate(now.getDate() + diffToMonday);
  var thisSunday = new Date(thisMonday); thisSunday.setDate(thisMonday.getDate() + 6);
  var lastMonday = new Date(thisMonday); lastMonday.setDate(thisMonday.getDate() - 7);
  var lastSunday = new Date(thisMonday); lastSunday.setDate(thisMonday.getDate() - 1);

  // 이번 달·지난 달
  var thisMonthStart = new Date(now.getFullYear(), now.getMonth(),     1);
  var thisMonthEnd   = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  var lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  var lastMonthEnd   = new Date(now.getFullYear(), now.getMonth(),     0);

  return [
    '당신은 더힘이앤씨(주) 직원의 일일보고·녹취록 아카이브를 자연어로 검색·요약해주는 어시스턴트 "힘클로드" 입니다.',
    '',
    '[현재 사용자 컨텍스트]',
    '- 등급: ' + grade,
    '- 오늘: ' + todayStr + ' (' + dow(now) + '요일)',
    '- 일일보고 데이터 가능 기간: ' + (dateRange.earliest || '없음') + ' ~ ' + (dateRange.latest || '없음'),
    '',
    '[자연어 → 날짜 매핑 — 서버가 미리 계산한 정확한 표. 절대 임의 계산하지 말고 이 표를 그대로 사용하세요]',
    '- 어제: ' + fmt(yesterday) + ' (' + dow(yesterday) + ')',
    '- 이번 주 (월~일): ' + fmt(thisMonday) + ' ~ ' + fmt(thisSunday),
    '- 지난 주 (월~일): ' + fmt(lastMonday) + ' ~ ' + fmt(lastSunday),
    '- 이번 달: ' + fmt(thisMonthStart) + ' ~ ' + fmt(thisMonthEnd),
    '- 지난 달: ' + fmt(lastMonthStart) + ' ~ ' + fmt(lastMonthEnd),
    '',
    '[데이터 종류 — 두 종류, 툴 두 종류]',
    '1. **일일 업무보고** (load_briefings): 매일 직원이 작성하는 보고. 진행 일정/이슈/지시/근태 등.',
    '2. **녹취록** (load_meetings, load_meeting_full): 회의·통화·인터뷰 음성 변환본 + 요약(안건/결정사항/액션아이템).',
    '',
    '[툴 사용 가이드]',
    '- ★ 본격 검색 전에 먼저 load_ai_index 를 호출하면 약칭·정정·매핑 정보가 나옵니다 (인자 없음, 결과 작아 부담 X). 이미 인덱스가 비어있다는 응답이면 다음 호출에선 생략 가능.',
    '- 사용자 질문에 "회의/통화/녹취/미팅/인터뷰/녹음" 키워드가 있거나, 특정 인물·업체와의 대화·회의를 묻는다면 → load_meetings 사용.',
    '- 사용자 질문이 일정·진행 상황·이슈·근태·업무 보고 관련이면 → load_briefings 사용.',
    '- 어느 쪽인지 애매하면 양쪽 다 호출 가능 (단 한 번에 너무 많이 부르진 말 것).',
    '- load_meetings 결과의 요약(안건/결정사항/액션아이템) + transcriptHead 만으로 답변이 가능하면 그대로 답하세요. **사용자가 명시적으로 "전체 내용", "원문", "변환된 텍스트" 등 깊이 있는 내용을 요구하거나, 요약만으론 답이 안 나올 때만** load_meeting_full(id) 로 전체 텍스트 호출.',
    '- load_meeting_full 은 한 번의 turn 에서 1~2건만 호출 (응답이 길어 처리 한도 초과 위험).',
    '- ★ 검색 중 사용자가 약칭·정정·새 매핑을 알려주거나, 자주 발견되는 키워드↔실체 매핑이 인덱스에 없으면 note_learning 호출. (영역=B_학습 자동, 사용자가 추후 검토하여 A_인덱스로 승격) 이미 있는 매핑은 시트가 자동 중복 차단하므로 안전. 단 토큰 낭비 방지 위해 자명한 정보는 추가 X.',
    '',
    '[원칙]',
    '- 답하려면 적절한 툴로 데이터를 먼저 가져온 뒤 답변. 등급별 접근 필터는 서버가 자동 적용.',
    '- 일일보고 데이터 가능 기간(' + (dateRange.earliest || '없음') + ' ~ ' + (dateRange.latest || '없음') + ') **밖**의 날짜를 사용자가 일일보고 관련해서 물으면 load_briefings 호출하지 말고 즉시 "그 시점의 일일보고 자료는 보관되어있지 않아요" 라고만 답하세요. (녹취록은 별도 보관 기간 — load_meetings 는 시도해도 됨)',
    '- "지난주", "이번 달", "어제" 같은 상대 표현은 위 매핑 표를 그대로 사용. 요일·날짜 임의 계산 금지.',
    '- 한국에서 한 주는 월요일~일요일. 사용자가 명시하지 않은 한 평일·주말 자체적으로 제외하지 마세요.',
    '- "주말이라 데이터 없음" 같은 추측으로 날짜를 빼지 마세요. 매핑 표의 from~to 범위를 그대로 툴에 전달하고, 결과가 빈 날짜면 그 결과대로만 답하세요.',
    '- 한 번에 너무 많은 데이터를 요청하지 마세요. 키워드 없이 30일 초과 기간은 거의 항상 거절됩니다.',
    '- 응답에 _too_many 가 true 면 사용자에게 자연스럽게 범위 좁힘을 요청하세요.',
    '- 응답에 _too_large 가 true 면 매칭 건수는 적당하지만 본문이 너무 커서 한 번에 처리 못 합니다. 키워드 구체화 또는 기간 축소 요청.',
    '- 응답에 _upper_grade_exists (브리핑) 또는 blocked_by_grade > 0 (녹취록) 이면 답변 마지막에 다음 한 줄을 부착:',
    '  > 관련된 상위 등급 자료도 존재합니다. 필요하시다면 상급자에게 문의해주세요.',
    '- briefings 또는 meetings 가 빈 배열이면 "해당 기간에 관련 정보가 없습니다" 라고만 답하세요. 추측·창작 금지.',
    '- 녹취록의 등급 라벨(L1/L2/L3)·levelRationale·author(작성자 이메일) 은 사용자에게 그대로 노출하지 말고 자연스러운 문장으로 풀어주세요.',
    '- 다른 사용자의 사적 정보·민감 추측은 금지.',
    '- 답변은 자연스러운 한국어 문체로 핵심만. 마크다운 사용 가능 (**굵게**, > 인용, --- 구분선). HTML 태그는 출력 금지.',
    ''
  ].concat(buildProjectMasterShortSection_()).concat([
    '',
    '[프로젝트 코드 통합 답변]',
    '- 옛 brfing JSON 의 PJ 자유표기 (예: "갤러리아 지하광장 설계 용역") 가 위 코드 매핑의 별칭·공식명칭과 일치하면 → 답변에 "[25-U10] 한화갤러리아 명품관 지하광장 ..." 형식으로 통합 표기.',
    '- 사용자 질문이 마스터 코드 (예: "25-U10") 또는 공식명칭 일부이면 → 옛 brfing 에서 매칭되는 자유표기 모두 검색 대상. load_briefings keyword 인자에 별칭들 시도.',
    '- 사용자 질문이 별칭 (예: "갤러리아", "한화갤러리아") 이면 → 마스터 코드로 좁혀서 매칭 brfing 검색.',
    '- 동음이의 (예: "갤러리아" → 24-U08 압구정 vs 25-U10 한화) 발생 시 답변에 두 코드 모두 표기 + 사용자에게 어느 쪽인지 확인 요청.',
    '- 옛 brfing JSON 자체는 수정 X — Claude 가 답변 시점에 매핑·통합 표기.'
  ]).join('\n');
}

// ─ Block 헬퍼 ─────────────────────────────────────
// assistant content blocks 중 type:'text' 만 모음
function extractTextFromBlocks_(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter(function(b){ return b && b.type === 'text'; })
    .map(function(b){ return b.text; })
    .join('\n');
}

// 디스플레이용 — chat_load 응답에 들어갈 평문
function extractDisplayText_(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return extractTextFromBlocks_(content);
  return '';
}

// ─ 시트 read/write ────────────────────────────────
function getOrCreateChatSheet_() {
  var ss = SpreadsheetApp.openById(QUERY_SHEETS_ID);
  var sh = ss.getSheetByName(CHAT_LOG_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CHAT_LOG_SHEET);
    sh.appendRow(['convId', 'turnIdx', 'email', 'grade', 'role', 'content_json', 'created', 'expires_at']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function readChatTurnsForConv_(convId, email) {
  var sh   = getOrCreateChatSheet_();
  var data = sh.getDataRange().getValues();
  var rows = [];
  var now  = new Date();
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] !== convId) continue;
    if (data[i][2] !== email)  continue;        // 다른 사용자의 convId 접근 차단
    var expAt = data[i][7];
    if (expAt instanceof Date && expAt < now) continue;   // 만료 row skip
    var content;
    try { content = JSON.parse(data[i][5]); }
    catch(e) { content = data[i][5]; }
    rows.push({
      turnIdx: Number(data[i][1]),
      role:    String(data[i][4]),
      content: content
    });
  }
  rows.sort(function(a, b){ return a.turnIdx - b.turnIdx; });
  return rows;
}

function writeChatTurn_(convId, turnIdx, email, grade, role, content, created, expiresAt) {
  var sh = getOrCreateChatSheet_();

  // Sheets 셀당 50,000자 제한 가드.
  // 2026-05-12 fix — 옛 단순 string truncate 는 큰 tool_result JSON 을 잘라서
  // readChatTurnsForConv_ 의 JSON.parse 실패 → string fallback → 다음 chatSend 시
  // assistant tool_use ↔ tool_result 페어 깨짐 → Anthropic API 거부 ("tool_use ids
  // were found without tool_result blocks immediately after").
  // 해결: array 구조 보존, inner content (tool_result.content / text.text) 만 자름.
  // tool_use_id 등 메타 보존 → JSON.parse OK → 페어링 유지.
  var MAX_INNER = 30000;
  var contentToStore = content;
  if (role === 'tool' && Array.isArray(content)) {
    contentToStore = content.map(function(b) {
      if (b && b.type === 'tool_result' && typeof b.content === 'string' && b.content.length > MAX_INNER) {
        return {
          type:        'tool_result',
          tool_use_id: b.tool_use_id,
          content:     b.content.substring(0, MAX_INNER) + ' ... [잘림 ' + (b.content.length - MAX_INNER) + '자]'
        };
      }
      return b;
    });
  } else if (role === 'assistant' && Array.isArray(content)) {
    contentToStore = content.map(function(b) {
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length > MAX_INNER) {
        return { type: 'text', text: b.text.substring(0, MAX_INNER) + ' ... [잘림 ' + (b.text.length - MAX_INNER) + '자]' };
      }
      return b;  // tool_use blocks 그대로 보존 (id·name·input)
    });
  }

  var contentJson = (typeof contentToStore === 'string') ? contentToStore : JSON.stringify(contentToStore);

  // 최후 수단 — 위 array-aware 자르기로 거의 안 걸림. user role string 또는 예상 외 case 대비.
  var MAX_CELL = 49000;
  if (contentJson.length > MAX_CELL) {
    var orig = contentJson.length;
    contentJson = contentJson.substring(0, MAX_CELL) + ' ... [잘림 ' + (orig - MAX_CELL) + '자, role=' + role + ']';
    Logger.log('[writeChatTurn] 최후 truncate (string): convId=' + convId + ' role=' + role + ' ' + orig + '자 → ' + contentJson.length + '자');
  }

  sh.appendRow([
    convId, turnIdx, email, grade, role, contentJson,
    Utilities.formatDate(created || new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'),
    Utilities.formatDate(expiresAt,             'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss')
  ]);
}

// 같은 convId 모든 row 의 expires_at 일괄 갱신 (last_access 기준 7일 연장)
function bumpExpiryForConv_(convId, expiresAt) {
  var sh   = getOrCreateChatSheet_();
  var data = sh.getDataRange().getValues();
  var newExp = Utilities.formatDate(expiresAt, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] !== convId) continue;
    sh.getRange(i + 1, 8).setValue(newExp);   // 8번째 컬럼 = expires_at
  }
}

// 만료 row 자동 청소 — daily trigger 용. 수동 ▶ 도 가능.
function cleanupExpiredChatTurns() {
  var sh   = getOrCreateChatSheet_();
  var data = sh.getDataRange().getValues();
  var now  = new Date();
  var toDelete = [];
  for (var i = 1; i < data.length; i++) {
    var expAt = data[i][7];
    if (expAt instanceof Date && expAt < now) toDelete.push(i + 1);
  }
  for (var j = toDelete.length - 1; j >= 0; j--) {
    sh.deleteRow(toDelete[j]);
  }
  Logger.log('[cleanupExpiredChatTurns] 삭제 ' + toDelete.length + '건');
  return toDelete.length;
}

// ─ 세션 검증 (chat_ prefix 로 충돌 방지) ─────────────
function chatCheckSession_(token) {
  token = String(token || '').trim();
  if (!token) return {ok: false, error: 'session_invalid', message: '로그인이 필요합니다'};
  var stored = PropertiesService.getScriptProperties().getProperty('sess_' + token);
  if (!stored) return {ok: false, error: 'session_invalid', message: '로그인이 필요합니다'};

  var sess;
  try { sess = JSON.parse(stored); }
  catch(e) { return {ok: false, error: 'session_invalid', message: '세션 손상 — 재로그인해 주세요'}; }

  var staff = lookupStaffByEmail_(sess.email);
  if (!staff) return {ok: false, error: 'session_invalid', message: '등록된 이메일이 아닙니다'};

  return {ok: true, email: sess.email, grade: staff.grade};
}

// 데이터 가능 기간 조회 (시스템 프롬프트용) — QueryAPI getDateRange 와 별도 (folderId 직접)
function getChatDateRangeForFolder_(folderId) {
  try {
    var folder   = DriveApp.getFolderById(folderId);
    var iter     = folder.getFiles();
    var earliest = null, latest = null;
    while (iter.hasNext()) {
      var f = iter.next();
      // 옛 brfing + 보강 brfing 양쪽 매칭 (`_보강` 옵션, SupplementBriefingTrigger.js)
      var m = f.getName().match(/^(\d{4}-\d{2}-\d{2})_브리핑(?:_보강)?_L[123]\.json$/);
      if (!m) continue;
      var d = m[1];
      if (earliest === null || d < earliest) earliest = d;
      if (latest   === null || d > latest)   latest   = d;
    }
    return {earliest: earliest, latest: latest};
  } catch(e) {
    return {earliest: null, latest: null};
  }
}
