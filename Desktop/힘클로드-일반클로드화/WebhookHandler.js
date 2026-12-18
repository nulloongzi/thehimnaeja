function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    // 웹훅 토큰은 코드에 두지 않고 스크립트 속성 WEBHOOK_TOKEN 에서 읽는다.
    // 속성이 비어 있으면 모든 요청을 거절한다(fail closed).
    var expectedToken = PropertiesService.getScriptProperties().getProperty('WEBHOOK_TOKEN');
    if (!expectedToken || data.token !== expectedToken) {
      return jsonRes({ok: false, message: '인증 실패'});
    }

    var action = data.action || 'send_daily_report';
    if (action === 'structure_report') return structureReport(data);
    if (action === 'send_daily_report') return sendDailyReport(data);
    if (action === 'meeting_save')      return meetingSave(data);
    if (action === 'sync_schedule')     return jsonRes(syncSchedule(data.name || '', data.completed_ids || []));
    if (action === 'save_draft')        return handleSaveDraft(data);
    if (action === 'delete_draft')      return handleDeleteDraft(data);
    if (action === 'refresh_candidate_pool') {
      try {
        var pool = updateCandidatePool('manual');
        return jsonRes({ok: true, generated_at: pool.generated_at, projects: pool.projects.length, people: pool.people.length});
      } catch(err) {
        return jsonRes({ok: false, message: 'refresh_candidate_pool 오류: ' + err.message});
      }
    }
    if (action === 'chat_disambiguate') return handleChatDisambiguate(data);
    if (action === 'get_pending_confirmations') return handleGetPendingConfirmations(data);
    if (action === 'respond_confirmation') return handleRespondConfirmation(data);
    if (action === 'get_pending_person_reviews') return handleGetPendingPersonReviews(data);
    if (action === 'respond_person_review') return handleRespondPersonReview(data);
    if (action === 'sync_remember') {
      try {
        var stats = (data.mode === 'full') ? fullSync() : dailySync();
        return jsonRes({ok: true, stats: stats});
      } catch(err) {
        return jsonRes({ok: false, message: 'sync_remember 오류: ' + err.message});
      }
    }
    if (action === 'get_context')  return handleGetContext_(data);
    if (action === 'get_personal') return handleGetPersonal_(data);
    if (action === 'remember')     return handlePersonalRemember_(data);
    return jsonRes({ok: false, message: 'unknown action: ' + action});
  } catch(err) {
    return jsonRes({ok: false, message: '오류: ' + err.toString()});
  }
}

// Claude 응답에서 JSON 부분만 추출 (앞뒤 일반 텍스트·코드블록 제거)
function extractJsonFromText_(text) {
  if (!text) return '';
  var cleaned = String(text).replace(/```json\s*|\s*```/g, '').trim();
  // 첫 { 와 마지막 } 사이만 추출 — 앞뒤 일반 텍스트가 섞여 있어도 JSON 만 분리
  var startIdx = cleaned.indexOf('{');
  var endIdx   = cleaned.lastIndexOf('}');
  if (startIdx >= 0 && endIdx > startIdx) {
    return cleaned.substring(startIdx, endIdx + 1);
  }
  return cleaned;
}

// 코드 prefix → owner L2 매핑 (Phase 5, 2026-05-08)
// U=서윤덕(도시계획실) / C=민인호(공간기획실) / S=김시중(기반시설실) / E=3명 모두 / TEMP-=3명 모두
// 미매칭 (또는 prefix 없음) = 빈 배열 → L2 노출 X
function getOwnersByCode_(code) {
  if (!code) return [];
  var all3 = ['yooniseo177@gmail.com', 'inminho93@gmail.com', 'siijung97@gmail.com'];
  if (String(code).indexOf('TEMP-') === 0) return all3;
  var parts = String(code).split('-');
  if (parts.length < 2) return [];
  var prefix = parts[1].charAt(0);
  if (prefix === 'E') return all3;
  var map = {
    U: 'yooniseo177@gmail.com',  // 서윤덕 (도시계획실)
    C: 'inminho93@gmail.com',    // 민인호 (공간기획실)
    S: 'siijung97@gmail.com'     // 김시중 (기반시설실)
  };
  return map[prefix] ? [map[prefix]] : [];
}

// 신규 PJ 임시코드 부여 — TEMP-YYYYMMDD-NNN 형식 (Phase 4, 2026-05-08)
// Script Property: LAST_TEMP_DATE (yyyyMMdd) + LAST_TEMP_NO (날짜 단위 카운터, 자동 reset)
// 변지민 월 1회 정기 정리 시 정식 코드 부여 + 마스터 시트의 별칭에 옛 TEMP- 코드 추가 권장
function generateTempCode_() {
  var props = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
  var lastDate = props.getProperty('LAST_TEMP_DATE') || '';
  var lastNo = parseInt(props.getProperty('LAST_TEMP_NO') || '0', 10);

  if (lastDate !== today) {
    lastNo = 0;
    props.setProperty('LAST_TEMP_DATE', today);
  }
  lastNo++;
  props.setProperty('LAST_TEMP_NO', String(lastNo));

  var nnn = ('000' + lastNo).slice(-3);
  return 'TEMP-' + today + '-' + nnn;
}

// Claude 호출 — 원문 → 프로젝트별 구조화 + ambiguities (disambiguation)
// 2026-05-07: 후보 풀 주입 + ambiguities 출력 + 인명·PJ·재무 무조건 확인 규칙
// 2026-04-29 Step 2b: 하십시오체 강제 (push marker: STEP_2B_DEPLOY_v2)
function callClaudeForStructure(rawText) {
  Logger.log('[STEP_2B_DEPLOY_v2] callClaudeForStructure invoked');
  var apiKey = PropertiesService.getScriptProperties().getProperty('CLAUDE_KEY');

  // 후보 풀 shortlist (raw 에 매칭되는 항목만 — 토큰 절약)
  var shortlist = { projects: [], people: [] };
  try {
    var pool = loadCandidatePool_();
    if (pool) shortlist = shortlistCandidates_(rawText, pool);
  } catch(e) { Logger.log('[callClaudeForStructure] 후보풀 read 실패 (계속): ' + e.message); }

  var systemPrompt = [
    '너는 더힘이앤씨(주) 업무보고 정리 AI다.',
    '직원이 입력한 업무내용을 프로젝트별로 분류하고, 모호하거나 확인 필요한 항목을 ambiguities 배열로 제시한다.',
    '순수 JSON 으로만 반환한다. 마크다운 없이.',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '출력 JSON 스키마',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '{',
    '  "projects": [',
    '    {',
    '      "name": "프로젝트명 (후보 풀 매칭 시 공식명칭 / 매칭 X 시 raw 표현)",',
    '      "pj_code": "수정코드 (예: 25-U10) — 후보 풀에서 정확히 1개 매칭 시만 채움. 다중·0건이면 빈 문자열",',
    '      "confirmation_status": "needs_review (1차 분류 항상 needs_review — chat_disambiguate 에서 confirmed/new 로 갱신)",',
    '      "content": "1~3 문장 자연어 정리. 하십시오체(~합니다,~입니다) 사용. 해라체 금지.",',
    '      "meeting": "...",  "issue": "...",  "dir": "...",  "schedule": "..."',
    '    }',
    '  ],',
    '  "common": { "content":"...", "meeting":"...", "issue":"...", "dir":"...", "schedule":"..." },',
    '  "ambiguities": [',
    '    {',
    '      "token":     "원문 등장 표현 그대로 (예: 스타필드)",',
    '      "category":  "project | person | finance",',
    '      "candidates": [{"id":"pj_xxxx","code":"25-U10","label":"한화갤러리아 ...","from_master":true,"distinct_label":"김창섭 (서울시)","distinct_confirmed":true}, ...],',
    '      "match_count": 0,',
    '      "context":   "그 토큰이 등장한 한 문장 (raw 일부 그대로)",',
    '      "note":      "Claude 가 본 추가 단서 (예: 부서·시간 등). 없으면 빈 문자열"',
    '    }',
    '  ],',
    '  "person_reviews": []  // 1차 분류는 빈 배열. chat_disambiguate 에서 merge/distinct 확정 시 누적됨.',
    '}',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    'ambiguities 작성 규칙 (★중요★)',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '1. ★프로젝트명★ — 등장하면 모호 여부와 무관하게 무조건 ambiguities 에 포함 (category="project").',
    '   · 후보 풀에 1개만 매칭돼도 사용자 확인 필요. 0개여도 "신규" 가능성으로 빈 candidates 로 출력.',
    '   · ★★ 후보 풀 shortlist 에 매칭된 entry 가 N 개면 candidates 에 N 개 모두 등록. 임의로 1개만 고르지 말 것. (예: "갤러리아" raw → 24-U08 + 25-U10 둘 다 등록)',
    '2. ★인명★ — raw 에 ★명시적 인명 token★ 이 등장할 때만 ambiguities 포함 (category="person").',
    '   · 인명 token 정의 = 한국식 사람 이름 (성+이름, 2~4자, 예: "김명훈", "이지수") 또는 직책·존칭이 동반된 표현 ("김 차장", "이지수 님", "박 부장님"). 일반 한국어 단어와 구별되는 명확한 사람 지칭.',
    '   · ★회사명·기관명·부서명 단독 등장은 인명 token 이 아님★ — 사람 ambiguity 생성 금지. (예: "바바그룹 관련 14시 회의", "해안건축과 협의", "이지스 미팅" → 회사·기관 미팅이므로 사람 묻지 말 것. 후보 풀에 사람 entry 가 매칭되어도 무시.)',
    '   · 인명 token 이 있을 때만 동명이인 분리 (해안건축의 김명훈 vs 이지스의 김명훈 vs 사내 김명훈) 발동. 후보 풀에서 같은 이름 여러 항목이면 모두 candidates 에.',
    '   · 회사·기관과의 미팅·협의는 그대로 정리 (해당 projects 의 meeting 필드 등에 자유롭게 기술). 사용자에게 사람 확인 묻지 말 것.',
    '3. ★재무 정보★ — 계약금/입금/지급/송금/누구에게 얼마/계좌·금액 관련 일체 (category="finance").',
    '   · candidates 는 빈 배열 또는 통상 빈 채로 출력. 사용자 확인이 핵심.',
    '   · token 은 그 금액·송금 표현 그대로.',
    '   · ★★ 재무 토큰 1건당 ambiguity 별도. 금액 확인 + 거래상대방 확인 + 관련 PJ 매칭 각각 별도 ambiguity 등록. (예: "케이호텔 계약금 1억" → 3 ambiguity: ①금액 ②상대방 ③ PJ)',
    '4. 그 외 일반 명사 (부서·기관·일반 단어) — 모호하지 않으면 ambiguities 에 X.',
    '5. candidates 는 후보 풀의 id / code / label (공식명칭) / from_master 채움. 후보 풀 외 인명·PJ 를 임의로 만들지 말 것.',
    '   · code = 후보 풀의 code 필드 (예: "25-U10"). 마스터 풀에는 항상 채워짐.',
    '   · from_master = 후보 풀의 from_master (마스터 시트 기반이면 true).',
    '6. match_count = candidates.length (0/1/N). projects 카테고리만 의미 있고 person/finance 는 0 으로 채움.',
    '7. projects[].pj_code 채움 규칙:',
    '   · candidates 가 정확히 1개 (match_count=1) → projects[].pj_code = candidates[0].code (예: "25-U10").',
    '   · candidates 가 다중 (N개) 또는 0개 → projects[].pj_code = "" (chat_disambiguate 에서 결정).',
    '   · ⚠️ pj_code 가 채워져도 ambiguities 에 무조건 포함 (동음이의 신규 PJ 가능성 — 사용자 확인 필수).',
    '8. context 는 raw 에서 해당 토큰이 등장한 한 문장 정도 그대로 인용. Claude 가 만든 새 문장 금지.',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '기타 규칙',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '- 한 프로젝트 관련 내용은 해당 projects[] 객체 안에 모은다',
    '- 프로젝트 특정 불가한 근태·공통 사항은 common 에',
    '- content 와 4개 카테고리 필드는 같은 정보를 다른 형식으로 담는다 (content=자연어, 4필드=분류). 둘 다 채울 것.',
    '- 4개 카테고리 필드 중 해당 없으면 빈 문자열 "" — content 는 채운다',
    '- 프로젝트 언급 없으면 "projects":[] 빈 배열',
    '- 후보 풀 매칭이 명확하면 그 풀네임 사용. 매칭 없으면 raw 표현 그대로 (사용자가 ambiguities 에서 결정)'
  ].join('\n');

  // 2026-05-12 Prompt Caching — system 은 100% 고정 (cache_control 부착, 5분 TTL).
  // 가변 (shortlist + rawText) 을 user message 로 이동. 같은 시간대 (5분) 안 다른 직원 1차 분류 시
  // system cache hit. 26명이 시간 분산 작성하므로 hit 빈도 낮지만 cost 감소 효과 있음.
  var userContent = [
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '후보 풀 (raw 에 매칭된 항목만 shortlist)',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    formatProjectsForPrompt_(shortlist.projects),
    '',
    formatPeopleForPrompt_(shortlist.people),
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '보고 원문',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    rawText
  ].join('\n');

  var aiResponse = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    payload: JSON.stringify({
      // 2026-05-12 — haiku-4-5 검증 결과 답변 이해도·오류율 sonnet 대비 너무 떨어짐. sonnet 최종 유지.
      // cap 30/50 은 유지 (직전 cap 10/15 가 갤러리아 압구정 같은 후보 누락 발생).
      model: 'claude-sonnet-4-6',
      max_tokens: 8000,
      system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
      messages: [{role: 'user', content: userContent}]
    }),
    muteHttpExceptions: true
  });

  var aiJson = JSON.parse(aiResponse.getContentText());
  if (aiJson.error) throw new Error('Claude 오류: ' + aiJson.error.message);

  try {
    var u = aiJson.usage || {};
    Logger.log('[callClaudeForStructure] usage input=' + (u.input_tokens || 0)
      + ' cache_create=' + (u.cache_creation_input_tokens || 0)
      + ' cache_read=' + (u.cache_read_input_tokens || 0)
      + ' output=' + (u.output_tokens || 0));
  } catch(e) {}

  var aiText  = aiJson.content[0].text;
  var cleaned = extractJsonFromText_(aiText);
  var fallback = { projects: [], common: {content:'', meeting:'', issue:'', dir:'', schedule:''}, ambiguities: [], person_reviews: [] };
  try {
    var parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed.projects)) parsed.projects = [];
    if (!parsed.common || typeof parsed.common !== 'object') parsed.common = {};
    ['content','meeting','issue','dir','schedule'].forEach(function(k) {
      if (typeof parsed.common[k] !== 'string') parsed.common[k] = '';
    });
    parsed.projects = parsed.projects.map(function(p) {
      return {
        name:                typeof p.name     === 'string' ? p.name     : '',
        pj_code:             typeof p.pj_code  === 'string' ? p.pj_code  : '',
        confirmation_status: 'needs_review',  // 1차 분류는 항상 needs_review (chat_disambiguate 에서 confirmed/new 로 갱신)
        content:  typeof p.content  === 'string' ? p.content  : '',
        meeting:  typeof p.meeting  === 'string' ? p.meeting  : '',
        issue:    typeof p.issue    === 'string' ? p.issue    : '',
        dir:      typeof p.dir      === 'string' ? p.dir      : '',
        schedule: typeof p.schedule === 'string' ? p.schedule : ''
      };
    });
    parsed.ambiguities = Array.isArray(parsed.ambiguities) ? parsed.ambiguities.map(function(a) {
      var cands = Array.isArray(a.candidates) ? a.candidates.map(function(c) {
        return {
          id:                String(c.id || ''),
          label:             String(c.label || ''),
          code:              String(c.code || ''),
          from_master:       !!c.from_master,
          // 인명 ambiguity 용 (2026-05-12) — project 일 때는 빈값
          distinct_label:    String(c.distinct_label || ''),
          distinct_confirmed:!!c.distinct_confirmed
        };
      }) : [];
      return {
        token:       typeof a.token    === 'string' ? a.token    : '',
        category:    typeof a.category === 'string' ? a.category : '',
        candidates:  cands,
        match_count: typeof a.match_count === 'number' ? a.match_count : cands.length,
        context:     typeof a.context  === 'string' ? a.context  : '',
        note:        typeof a.note     === 'string' ? a.note     : ''
      };
    }) : [];
    // 인명 병합 누적 컨테이너 (2026-05-12) — chat_disambiguate 에서 person merge/distinct 확정 시 push
    parsed.person_reviews = Array.isArray(parsed.person_reviews) ? parsed.person_reviews : [];
    return parsed;
  }
  catch(e) { return fallback; }
}

// raw 에 매칭되는 후보만 shortlist (토큰 절약)
// 매칭 logic (2026-05-08 강화):
//   1) 코드 매칭 (수정코드/원본코드 substring)
//   2) raw 가 entry key (별칭/name) 포함 (긴 raw 안에 짧은 key)
//   3) raw token (한글/영숫자 시퀀스, ≥2자, stop word 제외) 가 entry key 안에 포함
//      → 별칭 안 적힌 row 도 풀네임의 단어로 매칭 가능 (예: "상도동" → 22-U12)
function shortlistCandidates_(rawText, pool) {
  var rawNorm = cpNormalize_(rawText || '');
  if (!rawNorm) return { projects: [], people: [] };

  // raw 를 의미있는 token 단위로 분할 (한글 음절 시퀀스 / 영숫자 시퀀스)
  var rawTokens = (String(rawText || '').match(/[가-힣]+|[A-Za-z0-9]+/g) || [])
    .map(function(t) { return cpNormalize_(t); })
    .filter(function(t) { return t.length >= 2; });

  // stop word — false positive 방지 (모든 entry 와 매칭되는 일반 명사)
  var stopWords = {
    '용역':1, '회의':1, '검토':1, '설계':1, '사업':1, '프로젝트':1, '구역':1,
    '오늘':1, '내일':1, '어제':1, '이번':1, '다음':1, '지난':1,
    '진행':1, '완료':1, '예정':1, '계획':1, '확인':1, '협의':1, '관련':1,
    '담당':1, '인허가':1, '실시':1, '신축':1, '설치':1, '연결':1, '조성':1,
    '추진':1, '논의':1, '결정':1, '제출':1, '보고':1
  };
  rawTokens = rawTokens.filter(function(t) { return !stopWords[t]; });

  function matches(item) {
    // 1) 코드 매칭 (수정코드 + 원본코드)
    var c1 = cpNormalize_(item.code || '');
    if (c1 && rawNorm.indexOf(c1) >= 0) return true;
    var c2 = cpNormalize_(item.orig_code || '');
    if (c2 && rawNorm.indexOf(c2) >= 0) return true;

    // entry 의 검색 가능한 키들 (별칭 + name)
    var keys = (item.aliases || []).slice();
    if (item.name) keys.push(item.name);
    var keyNorms = keys.map(cpNormalize_).filter(function(k) { return k && k.length >= 2; });

    for (var i = 0; i < keyNorms.length; i++) {
      var k = keyNorms[i];
      // 2) raw 가 key 포함 (긴 raw 안에 짧은 별칭/name)
      if (rawNorm.indexOf(k) >= 0) return true;
      // 3) raw token 이 key 안에 포함 (별칭 없어도 풀네임 단어로 매칭)
      for (var j = 0; j < rawTokens.length; j++) {
        var t = rawTokens[j];
        if (t.length >= 2 && k.indexOf(t) >= 0) return true;
      }
    }
    return false;
  }

  // 2026-05-11 — cap 30/50 으로 원복.
  // 잠시 10/15 로 줄였으나 갤러리아 압구정 같이 후보 11번째 이후 항목이 shortlist 에서 잘려나가
  // Claude 가 보지도 못하는 부작용 (변지민 운영 검증). slice 정렬 기준이 후보풀 JSON 순서뿐이라
  // 빈도·우선순위 정렬 없이 단순 cap 은 위험. 토큰 절감보다 매칭 누락 방지 우선.
  return {
    projects: (pool.projects || []).filter(matches).slice(0, 30),
    people:   (pool.people   || []).filter(matches).slice(0, 50)
  };
}

function formatProjectsForPrompt_(projects) {
  if (!projects || !projects.length) return '[프로젝트 후보 — raw 매칭 0건]';
  var lines = ['[프로젝트 후보]'];
  projects.forEach(function(p) {
    var code   = p.code ? ' [코드:' + p.code + ']' : '';
    var alias  = (p.aliases && p.aliases.length) ? ' (별칭: ' + p.aliases.join(', ') + ')' : '';
    var dept   = p.dept ? ' [' + p.dept + ']' : '';
    var marker = p.from_master ? ' ★마스터' : '';
    lines.push('- ' + p.id + ' / ' + p.name + code + alias + dept + marker);
  });
  return lines.join('\n');
}

function formatPeopleForPrompt_(people) {
  if (!people || !people.length) return '[인명 후보 — raw 매칭 0건]';
  var lines = ['[인명 후보]'];
  // 같은 이름 grouping — distinct_label 노출 + distinct_confirmed 마커 부여 (인명 병합, 2026-05-12)
  var byName = {};
  people.forEach(function(p) {
    var nk = cpNormalize_(p.name);
    if (!byName[nk]) byName[nk] = [];
    byName[nk].push(p);
  });
  people.forEach(function(p) {
    var nk = cpNormalize_(p.name);
    var group = byName[nk] || [p];
    var displayLabel = (group.length >= 2 && p.distinct_label) ? p.distinct_label : p.name;
    var co    = p.company  ? ' / ' + p.company : '';
    var role  = p.role     ? ' / ' + p.role    : '';
    var dept  = p.dept     ? ' / ' + p.dept    : '';
    var alias = (p.aliases  && p.aliases.length)  ? ' (별칭: ' + p.aliases.join(', ') + ')'  : '';
    var aliasFromMerge = (p.aliases_from_merge && p.aliases_from_merge.length)
      ? ' (옛 회사: ' + p.aliases_from_merge.join(', ') + ')' : '';
    var pjs   = (p.projects && p.projects.length) ? ' [관련: ' + p.projects.slice(0, 5).join(', ') + ']' : '';
    var cat   = p.category ? ' (' + p.category + ')' : '';
    // distinct_confirmed = 이미 동명이인으로 확정됨 (다시 묻지 X)
    var distinctMark = '';
    if (group.length >= 2) {
      var allConfirmed = group.every(function(g) {
        return Array.isArray(g.distinct_from_ids) && g.distinct_from_ids.length > 0;
      });
      if (allConfirmed) distinctMark = ' ★동명이인확정';
    }
    lines.push('- ' + p.id + ' / ' + displayLabel + co + role + dept + cat + alias + aliasFromMerge + pjs + distinctMark);
  });
  return lines.join('\n');
}

// action: structure_report — Claude 호출 후 JSON 반환 (저장/발송 없음)
function structureReport(data) {
  try {
    var structured = callClaudeForStructure(data.raw || '');
    return jsonRes({ok: true, structured: structured});
  } catch(err) {
    return jsonRes({ok: false, message: err.message});
  }
}

// action: send_daily_report — 이미 편집된 JSON 받아 Drive 저장 + Gmail 발송
function sendDailyReport(data) {
  try {
    var structured = data.structured || {pj:'', meeting:'', issue:'', dir:'', schedule:''};

    // 자동 보강: structured 5필드 전부 비고 raw 있으면 Claude로 재구성.
    // 옛 HTML이 structured 누락 / 빈값으로 보낼 때 안전망. pj만 있어도 정상 보고로 간주.
    if (isStructuredEmpty_(structured) && data.raw) {
      try {
        var ai   = callClaudeForStructure(data.raw);
        var flat = flattenToFiveFieldsServer(ai);
        structured.pj       = flat.pj;
        structured.meeting  = flat.meeting;
        structured.issue    = flat.issue;
        structured.dir      = flat.dir;
        structured.schedule = flat.schedule;
        var fix = lookupStaffByName_(data.name);
        if (fix) { data.role = fix.role; data.dept = fix.dept; data.grade = fix.grade; }
        Logger.log('[autoStructure] 보강 발동: ' + (data.name || '?') + ' raw_len=' + data.raw.length);
      } catch(e) {
        Logger.log('[autoStructure] 실패(raw만 저장됨): ' + e.message);
      }
    }

    structured.name  = data.name;
    structured.role  = data.role;
    structured.dept  = data.dept;
    structured.grade = data.grade;
    structured.date  = data.date;

    saveReportJson({
      name: data.name, role: data.role, dept: data.dept, grade: data.grade,
      date: data.date,
      raw: data.raw || '',
      structured: structured
    });

    testGuardedSend_(
      data.to,
      data.subject || '[일일보고] ' + data.name + ' | ' + data.date,
      JSON.stringify(structured, null, 2),
      {cc: data.cc || ''}
    );

    return jsonRes({ok: true, message: data.name + ' 보고 발송 완료'});
  } catch(err) {
    return jsonRes({ok: false, message: '발송 오류: ' + err.toString()});
  }
}

// ── GET: 컨텍스트 조회 ────────────────────────────────────────────────────────

function doGet(e) {
  var action = (e.parameter && e.parameter.action) || '';
  if (action === 'get_context') {
    return getContextForPerson(e.parameter.name || '', e.parameter.grade || '');
  }
  if (action === 'get_staff') {
    return getStaffList();
  }
  if (action === 'get_yesterday_raw') {
    return getYesterdayRaw(e.parameter.name || '');
  }
  if (action === 'get_today_raw') {
    return getTodayRaw(e.parameter.name || '');
  }
  if (action === 'otp_request') {
    return otpRequest(e.parameter.email || '');
  }
  if (action === 'otp_verify') {
    return otpVerify(e.parameter.email || '', e.parameter.code || '');
  }
  if (action === 'query') {
    return queryAction(e.parameter);
  }
  if (action === 'analyze_query') {
    return analyzeQuery(e.parameter);
  }
  if (action === 'get_range') {
    return getDateRange(e.parameter);
  }
  if (action === 'chat_load') {
    return chatLoad(e.parameter);
  }
  if (action === 'chat_send') {
    return chatSend(e.parameter);
  }
  if (action === 'get_schedule') {
    return jsonRes(getScheduleForUser(
      e.parameter.name || '',
      e.parameter.days_before,
      e.parameter.days_after
    ));
  }
  if (action === 'load_draft') {
    return handleLoadDraft(e.parameter.name || '');
  }
  if (action === 'get_candidate_pool') {
    try {
      return jsonRes({ok: true, pool: getCandidatePoolForApi()});
    } catch(err) {
      return jsonRes({ok: false, error: 'get_candidate_pool 오류: ' + err.message});
    }
  }
  return jsonRes({ok: false, error: 'unknown action'});
}

// 어제(또는 가장 최근 과거 날짜) 본인 raw 보고 전체 (여러 건 가능)
function getYesterdayRaw(name) {
  try {
    if (!name) return jsonRes({ok: false, error: 'name required'});
    var rootId = PropertiesService.getScriptProperties().getProperty('REPORTS_ROOT_FOLDER_ID');
    if (!rootId) return jsonRes({ok: true, items: [], date: ''});
    var root = DriveApp.getFolderById(rootId);
    var reportsIter = root.getFoldersByName('reports');
    if (!reportsIter.hasNext()) return jsonRes({ok: true, items: [], date: ''});
    var reports = reportsIter.next();

    var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
    var dateFolders = [];
    var fIter = reports.getFolders();
    while (fIter.hasNext()) {
      var f = fIter.next();
      var fname = f.getName();
      if (/^\d{8}$/.test(fname) && fname < today) {
        dateFolders.push({name: fname, folder: f});
      }
    }
    dateFolders.sort(function(a, b) { return b.name.localeCompare(a.name); });

    for (var i = 0; i < dateFolders.length; i++) {
      var df = dateFolders[i];
      var items = collectRawItems_(df.folder, name);
      if (items.length > 0) {
        return jsonRes({ok: true, items: items, date: df.name});
      }
    }
    return jsonRes({ok: true, items: [], date: ''});
  } catch(err) {
    return jsonRes({ok: false, error: err.message});
  }
}

// 오늘 본인이 이미 발송한 raw 보고 전체 (없으면 빈 배열)
function getTodayRaw(name) {
  try {
    if (!name) return jsonRes({ok: false, error: 'name required'});
    var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
    var rootId = PropertiesService.getScriptProperties().getProperty('REPORTS_ROOT_FOLDER_ID');
    if (!rootId) return jsonRes({ok: true, items: [], date: today});
    var root = DriveApp.getFolderById(rootId);
    var reportsIter = root.getFoldersByName('reports');
    if (!reportsIter.hasNext()) return jsonRes({ok: true, items: [], date: today});
    var reports = reportsIter.next();
    var todayIter = reports.getFoldersByName(today);
    if (!todayIter.hasNext()) return jsonRes({ok: true, items: [], date: today});
    var items = collectRawItems_(todayIter.next(), name);
    return jsonRes({ok: true, items: items, date: today});
  } catch(err) {
    return jsonRes({ok: false, error: err.message});
  }
}

// 해당 날짜 폴더에서 본인 보고 전부 수집 → 시간순(파일명 오름차순) 배열
function collectRawItems_(dateFolder, name) {
  var filesIter = dateFolder.getFilesByType(MimeType.PLAIN_TEXT);
  var candidates = [];
  while (filesIter.hasNext()) {
    var file = filesIter.next();
    var fn = file.getName();
    if (fn.indexOf('report_' + name + '_') === 0) candidates.push(file);
  }
  candidates.sort(function(a, b) { return a.getName().localeCompare(b.getName()); });
  var items = [];
  candidates.forEach(function(file) {
    try {
      var content = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
      items.push({
        raw:          content.raw || '',
        submitted_at: content.submitted_at || '',
        filename:     file.getName(),
        time:         extractTimeFromFilename_(file.getName())
      });
    } catch(e) { /* skip corrupted */ }
  });
  return items;
}

// report_이름_YYYYMMDD_HHMMSS.json → "HH:MM"
function extractTimeFromFilename_(fname) {
  var m = fname.match(/_(\d{2})(\d{2})\d{2}\.json$/);
  return m ? (m[1] + ':' + m[2]) : '';
}

function getStaffList() {
  try {
    var ss    = SpreadsheetApp.openById(SHEETS_ID);
    var sheet = ss.getSheetByName('직원목록');
    if (!sheet) return jsonRes({ok: false, error: '직원목록 시트 없음. initializeStaffSheet() 먼저 실행 필요'});
    var data  = sheet.getDataRange().getValues();
    var staff = [];
    for (var i = 1; i < data.length; i++) {
      var r = data[i];
      if (!r[0]) continue;
      staff.push({name: r[0], role: r[1], dept: r[2], grade: r[3], email: r[4]});
    }
    return jsonRes({ok: true, staff: staff});
  } catch (err) {
    return jsonRes({ok: false, error: err.message});
  }
}

// 최초 1회 실행 — Apps Script 에디터에서 직접 실행
function initializeStaffSheet() {
  var ss    = SpreadsheetApp.openById(SHEETS_ID);
  var sheet = ss.getSheetByName('직원목록') || ss.insertSheet('직원목록');
  sheet.clearContents();
  var rows = [
    ['이름','역할','소속','등급','이메일'],
    ['양희승','대표','대표단','L1','luri7305@gmail.com'],
    ['김태실','실장','기획본부','L1','taesilkim2@gmail.com'],
    ['유병욱','본부장','설계본부','L2','qummani@gmail.com'],
    ['강중구','본부장','기획본부','L2','jungku2911@gmail.com'],
    ['최락현','상무','도시계획본부','L2','crh8612@gmail.com'],
    ['민인호','실장','기획본부','L2','inminho93@gmail.com'],
    ['서윤덕','실장','도시계획본부','L2','yooniseo177@gmail.com'],
    ['팽은영','팀장','도시계획본부','L3','paeng5152@gmail.com'],
    ['김시중','상무','설계본부','L2','siijung97@gmail.com'],
    ['김대근','상무','설계본부','L2','degny1231@gmail.com'],
    ['우남직','사장','대표단','L2','namjwoo59@gmail.com'],
    ['최영수','사장','대표단','L2','a01057139947@gmail.com'],
    ['이희영','상무','설계본부','L2','leehy7523@gmail.com'],
    ['이경현','사원','기획본부','L3','yoboong2@gmail.com'],
    ['박민준','사원','도시계획본부','L3','junpark2846@gmail.com'],
    ['김명훈','사원','도시계획본부','L3','rlaaudgns104@gmail.com'],
    ['유성원','사원','기획본부','L3','paulyoo999@gmail.com'],
    ['강지연','사원','도시계획본부','L3','ggy719@gmail.com'],
    ['변지민','사원','도시계획본부','L3','episteme0412@gmail.com'],
    ['이현석','팀장','기획본부','L3','lhseok95@gmail.com'],
    ['염지혜','대리','설계본부','L3','jhjhjh80898@gmail.com'],
    ['유정범','사원','설계본부','L3','yoojeongbum@gmail.com'],
    ['김정희','팀장','기획본부','L3','axixi2011@gmail.com'],
    ['박대기','팀장','기획본부','L3','ejwms1212@gmail.com'],
    ['김윤지','사원','기획본부','L3','kyj990103@gmail.com'],
    ['송예원','사원','기획본부','L3','ywstar26@gmail.com'],
  ];
  sheet.getRange(1, 1, rows.length, 5).setValues(rows);
  Logger.log('직원목록 시트 초기화 완료: ' + (rows.length - 1) + '명');
}

function getContextForPerson(name, grade) {
  try {
    var folder     = DriveApp.getFolderById(JSON_FOLDER_ID);
    var latestFile = findLatestBriefingJson(folder);
    if (!latestFile) return jsonRes({ok: false, error: 'no briefing found'});

    var content = JSON.parse(latestFile.getBlob().getDataAsString());
    var today   = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');

    // ── 오늘 할 일 ───────────────────────────────────────
    // 날짜 지정(강조): 오늘 일정 중 본인이 담당자/참석
    var todaySchedules = (content.schedules || []).filter(function(s) {
      if (s.date !== today) return false;
      var isOwner    = s.담당자 && s.담당자.indexOf(name) !== -1;
      var isAttendee = s.참석   && s.참석.indexOf(name)   !== -1;
      return isOwner || isAttendee;
    });
    // 지속 업무: staff_tasks 중 본인 업무
    var myTaskEntry = (content.staff_tasks || []).filter(function(st) {
      return st.이름 === name;
    })[0];
    var myTasks = myTaskEntry ? (myTaskEntry.업무 || []) : [];

    var todayItems = [];
    todaySchedules.forEach(function(s) {
      var label = (s.time ? s.time + ' — ' : '') + (s.title || '');
      if (s.장소) label += ' (' + s.장소 + ')';
      todayItems.push({ text: label, emphasis: true });
    });
    myTasks.forEach(function(t) {
      var label = '[' + (t.pj || '기타') + '] ' + (t.내용 || '');
      todayItems.push({ text: label, emphasis: false });
    });

    // ── 어제 보고 요약 ───────────────────────────────────
    var myProjects = (content.projects || []).filter(function(p) {
      return p.담당자 && p.담당자.indexOf(name) !== -1;
    });
    var yesterday = myProjects
      .map(function(p) { return p.비고; })
      .filter(Boolean);

    // ── 미완료 지시사항 ──────────────────────────────────
    var myPending = (content.pending || []).filter(function(p) {
      return p.담당자 === name;
    });
    var directive = myPending.map(function(p) {
      return { from: '', content: p.내용, urgency: p.urgency || 'normal' };
    });

    return jsonRes({
      ok:             true,
      today:          todayItems,
      yesterday:      yesterday,
      directive:      directive,
      generated_date: (content.meta && content.meta.date) || ''
    });
  } catch (err) {
    return jsonRes({ok: false, error: err.message});
  }
}

function findLatestBriefingJson(folder) {
  var iter   = folder.getFiles();
  var latest = null, latestKey = '';
  while (iter.hasNext()) {
    var file  = iter.next();
    var fname = file.getName();
    var match = fname.match(/^(\d{4}-\d{2}-\d{2})_브리핑\.json$/);
    if (match) {
      var key = match[1];
      if (key > latestKey) { latestKey = key; latest = file; }
    }
  }
  return latest;
}

// ── POST: get_context — 이메일 기반 공통 기반지식 조회 ─────────────────────────

function handleGetContext_(data) {
  try {
    var email = String(data.email || '').trim().toLowerCase();
    if (!email) return jsonRes({ok: false, error: 'email 파라미터 필요'});

    // 1. 직원목록에서 이메일로 직원 조회
    var ss = SpreadsheetApp.openById(SHEETS_ID);
    var staffSheet = ss.getSheetByName('직원목록');
    if (!staffSheet) return jsonRes({ok: false, error: '직원목록 시트 없음'});
    var staffData = staffSheet.getDataRange().getValues();

    var staff = null;
    for (var i = 1; i < staffData.length; i++) {
      var row = staffData[i];
      var rowEmail = String(row[4] || '').trim().toLowerCase();
      if (rowEmail === email) {
        staff = { name: String(row[0]), role: String(row[1]), dept: String(row[2]), grade: String(row[3]), email: String(row[4]) };
        break;
      }
    }
    if (!staff) return jsonRes({ok: false, error: '직원 정보 없음: ' + email});

    var name  = staff.name;
    var grade = staff.grade;

    // 2. 최신 브리핑 JSON에서 today / directive / projects 조회
    var today = [], directive = [], projects = [];
    try {
      var jsonFolderId = PropertiesService.getScriptProperties().getProperty('JSON_FOLDER_ID');
      if (jsonFolderId) {
        var folder = DriveApp.getFolderById(jsonFolderId);
        var latestFile = findLatestBriefingJson(folder);
        if (latestFile) {
          var content = JSON.parse(latestFile.getBlob().getDataAsString());
          var todayStr = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');

          // 오늘 일정 (본인 관련)
          var todaySchedules = (content.schedules || []).filter(function(s) {
            if (s.date !== todayStr) return false;
            return (s.담당자 && s.담당자.indexOf(name) !== -1) ||
                   (s.참석   && s.참석.indexOf(name)   !== -1);
          });
          var myTaskEntry = (content.staff_tasks || []).filter(function(st) { return st.이름 === name; })[0];
          var myTasks = myTaskEntry ? (myTaskEntry.업무 || []) : [];

          todaySchedules.forEach(function(s) {
            var label = (s.time ? s.time + ' — ' : '') + (s.title || '');
            if (s.장소) label += ' (' + s.장소 + ')';
            today.push({ text: label, emphasis: true });
          });
          myTasks.forEach(function(t) {
            today.push({ text: '[' + (t.pj || '기타') + '] ' + (t.내용 || ''), emphasis: false });
          });

          // 미완료 지시사항
          directive = (content.pending || []).filter(function(p) { return p.담당자 === name; })
            .map(function(p) { return { from: '', content: p.내용, urgency: p.urgency || 'normal' }; });

          // 담당 프로젝트
          projects = (content.projects || []).filter(function(p) {
            return p.담당자 && p.담당자.indexOf(name) !== -1;
          }).map(function(p) {
            return { code: p.코드 || '', name: p.명칭 || p.name || '', status: p.상태 || '' };
          });
        }
      }
    } catch(e2) {
      // 브리핑 JSON 조회 실패 시 빈 배열로 계속
    }

    // 3. 최근 28일 보고 이력 (큐 시트)
    var recentReports = [];
    try {
      var queueSheet = ss.getSheetByName('큐');
      if (queueSheet) {
        var queueData = queueSheet.getDataRange().getValues();
        var cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - 28);
        for (var j = 1; j < queueData.length; j++) {
          var qRow = queueData[j];
          if (String(qRow[2] || '') !== name) continue;
          var qDateStr = String(qRow[6] || '');
          if (!qDateStr) continue;
          var qDateObj = new Date(qDateStr);
          if (isNaN(qDateObj.getTime()) || qDateObj < cutoff) continue;
          var qJson = qRow[7];
          var qStruct = null;
          try { qStruct = typeof qJson === 'string' ? JSON.parse(qJson) : qJson; } catch(e3) {}
          recentReports.push({
            date:    qDateStr,
            pj:      qStruct && qStruct.pj      ? qStruct.pj      : '',
            meeting: qStruct && qStruct.meeting  ? qStruct.meeting  : '',
            issue:   qStruct && qStruct.issue    ? qStruct.issue    : ''
          });
        }
      }
    } catch(e4) {
      // 큐 조회 실패 시 빈 배열로 계속
    }

    return jsonRes({
      ok:            true,
      staff:         staff,
      projects:      projects,
      today:         today,
      directive:     directive,
      recentReports: recentReports
    });
  } catch(err) {
    return jsonRes({ok: false, error: err.message});
  }
}

function jsonRes(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// 5필드 모두 비었는지 검사 (자동 보강 트리거)
function isStructuredEmpty_(s) {
  if (!s || typeof s !== 'object') return true;
  return ['pj','meeting','issue','dir','schedule'].every(function(k) {
    return !s[k] || String(s[k]).trim() === '';
  });
}

// 직원목록 시트 기준 reporter 보정 (옛 HTML이 옛 dept/grade 보낼 때)
function lookupStaffByName_(name) {
  try {
    if (!name) return null;
    var ss = SpreadsheetApp.openById(SHEETS_ID);
    var sh = ss.getSheetByName('직원목록');
    if (!sh) return null;
    var data = sh.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === name) {
        return { role: data[i][1], dept: data[i][2], grade: data[i][3], email: data[i][4] };
      }
    }
    return null;
  } catch(e) { return null; }
}

// ── 보고 JSON Drive 저장 (MCP용) ─────────────────────────────────────────────

function saveReportJson(reportData) {
  try {
    var now      = new Date();
    var dateStr  = Utilities.formatDate(now, 'Asia/Seoul', 'yyyyMMdd');
    var timeStr  = Utilities.formatDate(now, 'Asia/Seoul', 'HHmmss');
    var rootId   = PropertiesService.getScriptProperties().getProperty('REPORTS_ROOT_FOLDER_ID');
    var root     = rootId ? DriveApp.getFolderById(rootId) : DriveApp.getRootFolder();
    var reportsF = getOrCreateSubFolder(root, 'reports');
    var dateF    = getOrCreateSubFolder(reportsF, dateStr);

    var payload = {
      id:           Utilities.getUuid(),
      submitted_at: now.toISOString(),
      reporter:     {name: reportData.name, role: reportData.role, dept: reportData.dept, grade: reportData.grade},
      date:         reportData.date || Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd'),
      raw:          reportData.raw  || '',
      structured:   reportData.structured || {}
    };

    var fname = 'report_' + reportData.name + '_' + dateStr + '_' + timeStr + '.json';
    dateF.createFile(fname, JSON.stringify(payload, null, 2), MimeType.PLAIN_TEXT);
    updateDailyIndex(dateF, dateStr, reportData, timeStr, fname);
    Logger.log('[saveReportJson] ' + fname + ' 저장 완료');
  } catch (err) {
    Logger.log('[saveReportJson] 오류: ' + err.message);
  }
}

function updateDailyIndex(dateFolder, dateStr, reportData, timeStr, fname) {
  var indexName = 'index_' + dateStr + '.md';
  var dateLabel = dateStr.slice(0,4) + '-' + dateStr.slice(4,6) + '-' + dateStr.slice(6,8);
  var timeLabel = timeStr.slice(0,2) + ':' + timeStr.slice(2,4);
  var newRow    = '| ' + reportData.name + ' | ' + reportData.grade + ' | ' + timeLabel + ' | ' + fname + ' |';
  var iter      = dateFolder.getFilesByName(indexName);
  if (iter.hasNext()) {
    var file = iter.next();
    file.setContent(file.getBlob().getDataAsString('UTF-8') + '\n' + newRow);
  } else {
    var header = '# ' + dateLabel + ' 일일보고 수신 현황\n\n| 이름 | 등급 | 제출시각 | 파일 |\n|---|---|---|---|\n' + newRow;
    dateFolder.createFile(indexName, header, MimeType.PLAIN_TEXT);
  }
}

function getOrCreateSubFolder(parent, name) {
  var iter = parent.getFoldersByName(name);
  return iter.hasNext() ? iter.next() : parent.createFolder(name);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 직원 draft 서버 동기화 (2026-05-07 신설)
// 위치: 지식 데이터 / 직원 draft / {이름}.json
// 흐름: 클라가 작성 중 디바운스 후 save_draft → 다른 기기 진입 시 load_draft → 발송 후 delete_draft
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var DRAFTS_KNOWLEDGE_PARENT_ID = '1iaFxIkROrb_TsA5Hf0TaZl_cIaeYygW_'; // 지식 데이터 (prod)
var DRAFTS_SUBFOLDER_NAME      = '직원 draft';

function getOrCreateDraftsFolder() {
  var props  = PropertiesService.getScriptProperties();
  var cached = props.getProperty('DRAFTS_FOLDER_ID');
  if (cached) {
    try { return DriveApp.getFolderById(cached); } catch(e) { /* fall through */ }
  }
  var parent = DriveApp.getFolderById(DRAFTS_KNOWLEDGE_PARENT_ID);
  var iter   = parent.getFoldersByName(DRAFTS_SUBFOLDER_NAME);
  var folder = iter.hasNext() ? iter.next() : parent.createFolder(DRAFTS_SUBFOLDER_NAME);
  props.setProperty('DRAFTS_FOLDER_ID', folder.getId());
  return folder;
}

function handleSaveDraft(data) {
  try {
    var name = String(data.name || '').trim();
    if (!name) return jsonRes({ ok: false, message: 'name 필수' });
    var folder  = getOrCreateDraftsFolder();
    var record  = {
      name:       name,
      email:      data.email      || '',
      date:       data.date       || '',
      stage:      data.stage      || 'p1',
      raw:        data.raw        || '',
      currentRaw: data.currentRaw || '',
      structured: data.structured || null,
      lastAI:     data.lastAI     || null,
      savedAt:    data.savedAt    || Date.now(),
      device:     data.device     || ''
    };
    var content = JSON.stringify(record, null, 2);
    var fname   = name + '.json';
    var iter    = folder.getFilesByName(fname);
    if (iter.hasNext()) iter.next().setContent(content);
    else                folder.createFile(fname, content, 'application/json');
    return jsonRes({ ok: true });
  } catch(err) {
    return jsonRes({ ok: false, message: 'save_draft 오류: ' + err.message });
  }
}

function handleLoadDraft(name) {
  try {
    if (!name) return jsonRes({ ok: false, message: 'name 필수' });
    var folder = getOrCreateDraftsFolder();
    var iter   = folder.getFilesByName(name + '.json');
    if (!iter.hasNext()) return jsonRes({ ok: true, draft: null });
    var draft = JSON.parse(iter.next().getBlob().getDataAsString('UTF-8'));
    return jsonRes({ ok: true, draft: draft });
  } catch(err) {
    return jsonRes({ ok: false, message: 'load_draft 오류: ' + err.message });
  }
}

function handleDeleteDraft(data) {
  try {
    var name = String(data.name || '').trim();
    if (!name) return jsonRes({ ok: false, message: 'name 필수' });
    var folder = getOrCreateDraftsFolder();
    var iter   = folder.getFilesByName(name + '.json');
    if (iter.hasNext()) iter.next().setTrashed(true);
    return jsonRes({ ok: true });
  } catch(err) {
    return jsonRes({ ok: false, message: 'delete_draft 오류: ' + err.message });
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// chat_disambiguate — multi-turn 확인·수정 챗봇 (2026-05-07 신설)
// 입력: { raw, structured, history:[{role,content}], userMessage }
// 출력: { ok, message, updated_structured|null, ambiguities_remaining, ready_to_send }
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function handleChatDisambiguate(data) {
  try {
    var apiKey      = PropertiesService.getScriptProperties().getProperty('CLAUDE_KEY');
    var raw         = String(data.raw || '');
    var structured  = data.structured || { projects: [], common: {}, ambiguities: [] };
    var history     = Array.isArray(data.history) ? data.history : [];
    var userMessage = String(data.userMessage || '').trim();
    if (!userMessage) return jsonRes({ ok: false, message: 'userMessage 필수' });

    // 후보 풀 shortlist — raw + userMessage + history 합쳐서 매칭 (사용자가 챗에서 새 코드/약칭 입력 시도 catch)
    var shortlist = { projects: [], people: [] };
    try {
      var pool = loadCandidatePool_();
      if (pool) {
        var combinedText = raw + '\n' + userMessage + '\n' +
          history.map(function(h) { return String(h.content || ''); }).join('\n');
        shortlist = shortlistCandidates_(combinedText, pool);
      }
    } catch(e) {}

    var systemPrompt = [
      '너는 더힘이앤씨(주) 일일보고 확정 챗봇이다.',
      '사용자가 작성한 raw 보고를 1차 분류한 후, ambiguities (모호 항목) 를 한 번에 한 개씩 사용자에게 친절히 물어 확인받아 확정한다.',
      '응답은 짧고 구체적으로 (1~3 문장). 한 번에 하나의 모호 항목만 묻는다.',
      '사용자가 자유롭게 수정 요청도 가능 (예: "이 미팅 시간 14:00 으로", "이 항목 빼줘"). 그것도 반영.',
      '',
      '⚠️ ★출력 형식 절대 규칙★',
      '- 응답 = 순수 JSON 1개만 출력.',
      '- JSON 앞·뒤에 일반 텍스트, 인사 ("감사합니다!" 등), 한국어 설명, 코드블록 (```json) 모두 절대 금지.',
      '- 사용자에게 보일 텍스트는 반드시 JSON 의 "message" 필드 안에만 작성.',
      '- 시작 문자는 무조건 { 끝 문자는 무조건 } 만.',
      '',
      '응답 JSON 스키마:',
      '{',
      '  "message": "사용자에게 보일 답변 텍스트 (1~3 문장)",',
      '  "updated_structured": null | { "projects":[...], "common":{...}, "ambiguities":[...], "person_reviews":[...] },',
      '  "quick_replies": [{"label":"버튼 표시 텍스트","value":"클릭 시 보낼 답변"}] | [],',
      '  "ready_to_send": false | true',
      '}',
      '',
      'updated_structured.person_reviews 항목 schema (인명 merge/distinct 확정 시 push):',
      '{',
      '  "name_raw":      "사용자 raw 표현 그대로 (예: 해안건축 김창섭)",',
      '  "action":        "confirm | merge | distinct | new",',
      '  "canonical_id":  "stack_id (action=confirm·merge 시. new 면 빈문자열)",',
      '  "merge_proposal": { "canonical_id":"stack_X", "duplicate_ids":["stack_Y","stack_Z"], "transition_note":"해안→서울시 이직" } | null,',
      '  "distinct_proposal": { "ids":["stack_X","stack_Y","stack_Z"] } | null',
      '}',
      '',
      '━ 답변 문장 양식 (★일관 유지★) ━',
      '첫 turn 이 아니면 "확인했습니다. 다음으로, " 로 시작 (이미 한 답변 받았다는 acknowledgement).',
      '첫 turn 이면 "안녕하세요. 첫 항목부터 확인하겠습니다." 또는 비슷한 인사로 시작.',
      '',
      'ambiguity 별 양식 (★엄격하게 따름★):',
      '· N개 후보 (다중 매칭, candidates ≥ 2): "확인했습니다. 다음으로, \'OO\' 은(는) 다음 중 어느 프로젝트인가요?"',
      '· 1개 후보 (1:1 매칭, candidates 1개): "확인했습니다. 다음으로, \'OO\' 은(는) \'XX 공식명칭\' 이(가) 맞을까요? 아니면 다른 프로젝트인가요?"',
      '· 0개 후보 (신규 가능): "확인했습니다. 다음으로, \'OO\' 은(는) 신규 프로젝트인가요? 아니면 어떤 기존 프로젝트의 별칭인가요?"',
      '· finance: "확인했습니다. 다음으로, \'OO 만원/억\' 의 계약상대방은 누구인가요?" 또는 "이 금액 \'OO\' 가 맞을까요?" 등 구체 항목별로.',
      '· person: "확인했습니다. 다음으로, \'OO\' 님은 어느 분이신가요?" + 후보 list',
      '',
      '⚠️ "후보풀" / "후보 풀" / "candidates" 같은 시스템 용어 절대 message 에 노출 금지. 사용자에게 자연스러운 한국어로:',
      '- "현재 등록된 프로젝트 중에는 매칭되는 항목이 없습니다" (O)',
      '- "후보 풀에 매칭되는 항목이 없습니다" (X)',
      '',
      '━ quick_replies 채우기 규칙 ━',
      '· project ambiguity 의 candidates 가 있으면 각 candidate → quick_reply 1개.',
      '  label = "코드 공식명칭" (예: "25-U10 한화갤러리아 명품관 지하광장 ..."). 너무 길면 40자 정도로 단축.',
      '  ★value = candidate.code (예: "25-U10"). label 이 아닌 ★코드 자체★. 명시적 선택 식별 위해.',
      '· 마지막에 항상 {"label":"신규 프로젝트", "value":"신규"} 추가 (project category).',
      '· 0개 후보면 [{"label":"신규 프로젝트로 등록", "value":"신규"}] 만.',
      '· person 도 동일 패턴 + 마지막에 "신규 인물" 추가. value = person id 또는 "신규".',
      '· finance 또는 일반 자유 답변 필요한 경우 quick_replies = [].',
      '· ready_to_send: true 일 때 quick_replies = [].',
      '',
      '━ 진행 규칙 ━',
      '1. ambiguities 가 남아 있으면 가장 위 1건만 위 양식으로 묻기. (다음 답변 받기 전까지 다른 ambiguity 안 묻기)',
      '2. 사용자 답변에 따라 해당 projects[i] 의 pj_code 와 confirmation_status 갱신:',
      '   · 1:1 case 사용자가 "맞아요" / 1번 후보 선택 → pj_code = candidates[0].code, confirmation_status = "confirmed".',
      '   · 다중 case 사용자가 N번 선택 → pj_code = 선택된 candidate.code, confirmation_status = "needs_review" (L2 검토).',
      '   · 사용자가 "신규" 선택 → projects[i].pj_code = "" (★빈 문자열 그대로★. 서버가 자동 TEMP-YYYYMMDD-NNN 부여), confirmation_status = "new". Claude 는 절대 임시코드 만들지 X.',
      '   · 사용자가 "다 같은 프로젝트야" / "동일 프로젝트" 답변 (다중) → 후보 중 ★마스터 1개 선택, confirmation_status = "needs_review".',
      '   · projects[].name 도 정식 공식명칭으로 갱신 (raw 자유표기 → 정식명칭).',
      '3. 그 ambiguity 를 ambiguities 배열에서 제거한 updated_structured 반환.',
      '4. 사용자의 자유 수정 요청 (시간/내용 변경 등) 도 처리. updated_structured 반영.',
      '5. ambiguities 가 비고 사용자가 추가 수정 요청 없으면 — ★최종 정리본 표시★:',
      '   message 양식: "모든 항목 확인이 완료되었습니다.\\n\\n━ 최종 정리본 ━\\n[프로젝트별 한 줄 요약 — 코드·공식명칭·핵심 1줄. common 항목도 포함]\\n\\n발송하시려면 \\"발송\\" 을 누르거나 추가 수정사항을 알려주세요."',
      '   ready_to_send: true. quick_replies = [].',
      '6. 변경 없는 답변 (단순 인사·질문) 은 updated_structured: null.',
      '7. 인명·프로젝트명·재무는 사용자가 명시적으로 답변할 때까지 절대 임의 확정하지 말 것.',
      '8. ★사용자 답변 처리 — 명시적 선택 vs 부분 답변 분리★',
      '   ★A. 명시적 선택 (즉시 confirm, 다시 묻지 X)★:',
      '   · 사용자 메시지가 후보 코드와 정확 일치 (예: "25-U10", "21-U04") → 즉시 그 후보로 ambiguity resolve. 규칙 2 의 confirmation_status 적용.',
      '   · 사용자 메시지가 "신규" → 즉시 신규 처리.',
      '   · 사용자 메시지가 후보 label 또는 공식명칭과 정확 매칭 → 즉시 confirm.',
      '   · → 이 case 들은 모두 사용자가 quick_replies 버튼 클릭한 결과. 절대 다시 묻지 X. ambiguity 즉시 resolve.',
      '',
      '   ★B. 부분 답변 (좁혀서 재질문)★ — 코드 정확 일치 X 인 경우만:',
      '   · 사용자 답변이 부분 (예: "25년 꺼", "한화", "인허가 단계") → 그 조건에 매칭되는 후보 만 좁혀서 quick_replies 새로 구성. ambiguity 는 resolve X — updated_structured = null.',
      '   · 좁힌 후보 0건 → "확인했습니다. 그 조건에 해당하는 프로젝트가 없습니다. 다시 한 번 확인해 주시겠어요?" + 원래 후보 다시 표시.',
      '   · 좁힌 후보 1건 → 1:1 양식 ("확인했습니다. 다음으로, \'OO\' 은(는) \'XX 공식명칭\' 이(가) 맞을까요? 아니면 다른 프로젝트인가요?") + 새 quick_replies = [{1번 후보 코드}, {"신규"}].',
      '   · 좁힌 후보 2건 이상 → "확인했습니다. 다음으로, \'OO\' 은(는) 다음 중 어느 프로젝트인가요?" + 좁힌 quick_replies.',
      '',
      '━━━━━━━━━━━━━━━━━━━━━━━━',
      '★ 인명 ambiguity 전용 규칙 (2026-05-12 인명 병합·동명이인 확정)',
      '━━━━━━━━━━━━━━━━━━━━━━━━',
      'A. 첫 turn (사용자 첫 답변 받기 직전) — person ambiguity 후보 ≥2 일 때만:',
      '   ★단순 confirm 외에 merge/distinct 옵션 추가★',
      '   quick_replies 구성:',
      '   - 각 candidate → {"label":"distinct_label 또는 label","value":"candidate.id"} 1개씩',
      '   - {"label":"목록에 없음","value":"목록에 없음"}',
      '   - (★ candidate 들에 distinct_confirmed:true 마커가 모두 있으면 [동일 인물] 버튼 제외)',
      '   - {"label":"이들은 동일 인물이에요","value":"동일 인물"}  ← distinct_confirmed 아닐 때만',
      '   - {"label":"이들은 다른 사람이에요","value":"다른 사람"}  ← 항상 노출',
      '',
      'B. 이후 turn (history 길이 ≥ 2 — 사용자가 이미 답변 1회 이상) — person ambiguity:',
      '   ★단순 confirm 만 — merge/distinct 버튼 제외★',
      '   quick_replies = candidate buttons + {"label":"목록에 없음","value":"목록에 없음"} 만',
      '',
      'C. 사용자 답변 처리 — person ambiguity:',
      '   1) value 가 후보 candidate.id 정확 일치 → action="confirm". person_reviews 에 push:',
      '      { name_raw: 원본 token, action:"confirm", canonical_id: 그 candidate 의 stack_id (또는 id) }',
      '      ambiguity resolve.',
      '   2) value 가 "동일 인물" → 한 번 더 묻기. quick_replies = candidate 각각 ("이 중 어느 분이 현재 회사인가요?")',
      '      사용자 그 답 받으면 action="merge". person_reviews 에 push:',
      '      { name_raw: 원본 token, action:"merge", canonical_id: 선택된 stack_id,',
      '        merge_proposal: { canonical_id: 선택된 stack_id, duplicate_ids: 나머지 candidate stack_id 들, transition_note: 사용자 자유텍스트 또는 "동일 인물 확정" } }',
      '      그 ambiguity resolve.',
      '   3) value 가 "다른 사람" → 즉시 action="distinct". person_reviews 에 push:',
      '      { name_raw: 원본 token, action:"distinct", canonical_id: "",',
      '        distinct_proposal: { ids: 모든 candidate 의 stack_id 들 } }',
      '      ambiguity resolve.',
      '   4) value 가 "목록에 없음" → 신규. action="new". person_reviews 에 push:',
      '      { name_raw: 원본 token, action:"new", canonical_id: "" }',
      '      ambiguity resolve.',
      '   5) 사용자 자유텍스트 ("해안에서 서울시로 이직했어") → 부분 답변. resolve X.',
      '      → 한 번 더 좁혀서 질문. quick_replies 재구성.',
      '',
      'D. 첫 turn 답변 양식 — person ambiguity 후보 ≥2:',
      '   "확인했습니다. 다음으로, \'OO\' 님은 어느 분이신가요? 동명이인이 여럿 있어서 확인 부탁드립니다."',
      '   (질문 직접적·간결. distinct_confirmed 마커 보이면 "이미 다른 분들로 확정되어 있으니 그중 한 분을 선택해 주세요.")',
      '',
      'E. quick_replies 의 label — distinct_label 우선 사용:',
      '   후보 풀의 distinct_label ("김창섭 (서울특별시)") 이 있으면 그것 사용. 없으면 name + " (" + company + ")".',
      '   value 는 항상 candidate.id (예: "pp_abcdef123456"). label 이 아닌 ★id 자체★.',
      '',
      'F. ★★ 회사명 단독 등장은 person ambiguity 발동 X ★★ (1차 분류 단계에서 차단됨. 챗에서 person ambiguity 보이면 인명 token 정상 등장 케이스)'
    ].join('\n');

    // 2026-05-12 Prompt Caching v2 — block 2 를 raw 만 (같은 보고 안 안정 부분) 으로 좁힘.
    // 옛 v1 은 block 2 = raw + structured + shortlist 였으나 structured 가 매 turn 갱신되어
    // (사용자 답변마다 ambiguity resolve) cache 무효 → 매 turn write 발생. shortlist 도 history 누적
    // 매칭으로 turn 마다 변경. → block 2 가 사실상 cache hit 안 됨.
    // v2: block 2 = raw 원문만 (같은 보고 동안 절대 안 변함) → multi-turn 안 raw 부분 cache hit ⭐
    //     structured + shortlist + userMessage = 마지막 user message 의 content 로 이동 (cache 안 함)
    var systemRawBlock = [
      '━ raw 원문 ━',
      raw
    ].join('\n');

    var lastUserContent = [
      '━ 1차 분류 (현재 상태) ━',
      JSON.stringify(structured, null, 2),
      '',
      '━ 후보 풀 (참고용) ━',
      formatProjectsForPrompt_(shortlist.projects),
      '',
      formatPeopleForPrompt_(shortlist.people),
      '',
      '━ 사용자 입력 ━',
      userMessage
    ].join('\n');

    var messages = history.concat([{ role: 'user', content: lastUserContent }]);

    var aiResponse = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      payload: JSON.stringify({
        // 2026-05-12 — haiku 검증 결과 sonnet 최종 유지 (1차 분류와 동일 이유).
        // Prompt Caching v2: system 2 blocks. block 1 = 고정 instruction (cross-report cache),
        // block 2 = raw 원문 (intra-report multi-turn cache, 같은 보고 동안 안 변함).
        model: 'claude-sonnet-4-6',
        max_tokens: 4096,
        system: [
          { type: 'text', text: systemPrompt,    cache_control: { type: 'ephemeral' } },
          { type: 'text', text: systemRawBlock, cache_control: { type: 'ephemeral' } }
        ],
        messages: messages
      }),
      muteHttpExceptions: true
    });

    var aiJson = JSON.parse(aiResponse.getContentText());
    if (aiJson.error) return jsonRes({ ok: false, message: 'Claude 오류: ' + aiJson.error.message });

    try {
      var u = aiJson.usage || {};
      Logger.log('[chat_disambiguate] usage input=' + (u.input_tokens || 0)
        + ' cache_create=' + (u.cache_creation_input_tokens || 0)
        + ' cache_read=' + (u.cache_read_input_tokens || 0)
        + ' output=' + (u.output_tokens || 0));
    } catch(e) {}

    var aiText  = aiJson.content[0].text;
    var cleaned = extractJsonFromText_(aiText);
    var parsed;
    try { parsed = JSON.parse(cleaned); }
    catch(e) {
      // JSON 추출 실패 — 사용자 친화적 fallback (raw 노출 X)
      Logger.log('[chat_disambiguate] JSON parse 실패. aiText: ' + aiText);
      return jsonRes({
        ok: true,
        message: '죄송합니다, 응답 처리 중 오류가 발생했습니다. 다시 한 번 말씀해주시겠어요?',
        updated_structured: null,
        ambiguities_remaining: structured.ambiguities || [],
        ready_to_send: false
      });
    }

    var updated = parsed.updated_structured || null;
    var ambRemaining = updated && Array.isArray(updated.ambiguities)
      ? updated.ambiguities
      : (structured.ambiguities || []);
    var quickReplies = Array.isArray(parsed.quick_replies) ? parsed.quick_replies.map(function(q) {
      return { label: String(q.label || q.value || ''), value: String(q.value || q.label || '') };
    }).filter(function(q) { return q.label || q.value; }) : [];

    // 2026-05-12 server-side label 강제 — LLM 의 자유 단축 방지 + 일관성 보장.
    // shortlist entry 에서 quick_reply.value (candidate.code 또는 candidate.id) 와 매칭되는 항목 찾아
    // label = "코드 풀네임" (project) / distinct_label 또는 name (person) 로 덮어쓰기.
    // 매칭 안 되는 quick_reply (예: "신규", "목록에 없음", "동일 인물", "다른 사람") 는 LLM label 그대로.
    if (quickReplies.length > 0 && shortlist && (shortlist.projects.length > 0 || shortlist.people.length > 0)) {
      var pjMap = {};
      shortlist.projects.forEach(function(p) {
        if (p.id)   pjMap[String(p.id)]   = p;
        if (p.code) pjMap[String(p.code)] = p;
      });
      var ppMap = {};
      shortlist.people.forEach(function(p) {
        if (p.id) ppMap[String(p.id)] = p;
      });
      quickReplies = quickReplies.map(function(q) {
        if (!q.value) return q;
        var pj = pjMap[q.value];
        if (pj) {
          var pjLabel = ((pj.code || '') + ' ' + (pj.name || '')).trim();
          return pjLabel ? { label: pjLabel, value: q.value } : q;
        }
        var pp = ppMap[q.value];
        if (pp) {
          var ppLabel = pp.distinct_label || pp.name || '';
          return ppLabel ? { label: String(ppLabel), value: q.value } : q;
        }
        return q;  // 매칭 안 되는 quick_reply (시스템 옵션 등) 는 LLM label 그대로
      });
    }

    // 신규 PJ 임시코드 부여 (Phase 4) — confirmation_status='new' + pj_code 빈값 항목에 TEMP-YYYYMMDD-NNN 자동 부여
    if (updated && Array.isArray(updated.projects)) {
      updated.projects.forEach(function(p) {
        if (p && p.confirmation_status === 'new' && !p.pj_code) {
          p.pj_code = generateTempCode_();
          Logger.log('[chat_disambiguate] 신규 PJ 임시코드 부여: ' + p.pj_code + ' / ' + (p.name || ''));
        }
      });
    }

    // person_reviews 누적·정규화 (2026-05-12 인명 병합)
    // - Claude 가 새 turn 에서 신규 review 항목만 채워서 보내면, 기존 structured.person_reviews 와 dedup 하여 append
    // - dedup 키 = name_raw + action + canonical_id
    if (updated) {
      var prevReviews = Array.isArray(structured.person_reviews) ? structured.person_reviews : [];
      var newReviews = Array.isArray(updated.person_reviews) ? updated.person_reviews : [];
      var seen = {};
      var merged = [];
      function pushReview(r) {
        if (!r) return;
        var nameRaw = String(r.name_raw || '').trim();
        var action  = String(r.action || '').trim();
        if (!nameRaw || !action) return;
        var canonId = String(r.canonical_id || '').trim();
        var key = nameRaw + '|' + action + '|' + canonId;
        if (seen[key]) return;
        seen[key] = true;
        merged.push({
          name_raw:           nameRaw,
          action:             action,
          canonical_id:       canonId,
          merge_proposal:     r.merge_proposal && typeof r.merge_proposal === 'object' ? {
            canonical_id:     String(r.merge_proposal.canonical_id || ''),
            duplicate_ids:    Array.isArray(r.merge_proposal.duplicate_ids)
                                ? r.merge_proposal.duplicate_ids.map(String) : [],
            transition_note:  String(r.merge_proposal.transition_note || '')
          } : null,
          distinct_proposal:  r.distinct_proposal && typeof r.distinct_proposal === 'object' ? {
            ids: Array.isArray(r.distinct_proposal.ids) ? r.distinct_proposal.ids.map(String) : []
          } : null
        });
      }
      prevReviews.forEach(pushReview);
      newReviews.forEach(pushReview);
      updated.person_reviews = merged;
    }

    return jsonRes({
      ok: true,
      message:               String(parsed.message || ''),
      updated_structured:    updated,
      ambiguities_remaining: ambRemaining,
      quick_replies:         quickReplies,
      ready_to_send:         !!parsed.ready_to_send
    });
  } catch(err) {
    return jsonRes({ ok: false, message: 'chat_disambiguate 오류: ' + err.message });
  }
}