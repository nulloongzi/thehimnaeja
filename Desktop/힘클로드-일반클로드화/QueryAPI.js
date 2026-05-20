// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 브리핑 DB 조회 API
//   흐름: 이메일 입력 → OTP 발송 → 코드 검증 → 세션 발급(무기한)
//         → 세션으로 검색 → 서버에서 등급 재조회 → 해당 등급 폴더 스캔
//         → 기간·키워드 필터 → Claude 요약 → 조회로그 append
//
//   Script Property 키:
//     otp_{email}   = {code, exp}    (5분 TTL, 검증 후 삭제)
//     sess_{token}  = {email, issued} (만료 없음)
//     CLAUDE_KEY                      (기존)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var QUERY_SHEETS_ID = '14bAtpwn7FOER8lAd0bKFWqn8wWv5jlGOLqadRmRh6nA';
var QUERY_LOG_SHEET = '조회로그';
var QUERY_BRIEFING_FOLDERS = {
  L1: '1bI19fyXf69CLr3EbmfyITqOkx0V3tfga',
  L2: '1v-yqddVqpw9rWuSPL2Ds-NyVjVYHZtms',
  L3: '1XemmGYAFTYQJ4ttSW8ooWErYubkEYFDi'
};
var QUERY_GRADE_ORDER  = { L1: 1, L2: 2, L3: 3 };
var QUERY_OTP_TTL_MS   = 5 * 60 * 1000;
var QUERY_CLAUDE_MODEL = 'claude-sonnet-4-6';
var QUERY_HAIKU_MODEL  = 'claude-haiku-4-5-20251001';
var QUERY_MAX_RANGES   = 5;

// ─ Action: otp_request ─────────────────────────────
function otpRequest(email) {
  try {
    email = String(email || '').trim().toLowerCase();
    if (!email) return jsonRes({ok: false, error: '이메일이 비어있습니다'});

    var staff = lookupStaffByEmail_(email);
    if (!staff) return jsonRes({ok: false, error: '등록되지 않은 이메일입니다'});

    var code = String(Math.floor(100000 + Math.random() * 900000));
    var exp  = new Date().getTime() + QUERY_OTP_TTL_MS;

    PropertiesService.getScriptProperties().setProperty(
      'otp_' + email,
      JSON.stringify({code: code, exp: exp})
    );

    var subject = '[힘클로드 조회] 인증코드 ' + code;
    var body = staff.name + '님,\n\n'
      + '힘클로드 브리핑 조회 인증코드:\n\n'
      + '    ' + code + '\n\n'
      + '5분 안에 입력해 주세요.\n'
      + '(본인이 요청하지 않은 경우 무시하셔도 됩니다)\n';

    testGuardedSend_(email, subject, body);

    return jsonRes({ok: true, message: '인증코드를 이메일로 발송했습니다'});
  } catch(err) {
    return jsonRes({ok: false, error: 'OTP 요청 오류: ' + err.message});
  }
}

// ─ Action: otp_verify ──────────────────────────────
function otpVerify(email, code) {
  try {
    email = String(email || '').trim().toLowerCase();
    code  = String(code  || '').trim();
    if (!email || !code) return jsonRes({ok: false, error: 'email·code 누락'});

    var props  = PropertiesService.getScriptProperties();
    var stored = props.getProperty('otp_' + email);
    if (!stored) return jsonRes({ok: false, error: '코드 요청 내역이 없습니다. 다시 요청해 주세요'});

    var parsed;
    try { parsed = JSON.parse(stored); }
    catch(e) {
      props.deleteProperty('otp_' + email);
      return jsonRes({ok: false, error: '코드 손상 — 다시 요청해 주세요'});
    }

    if (new Date().getTime() > parsed.exp) {
      props.deleteProperty('otp_' + email);
      return jsonRes({ok: false, error: '코드가 만료되었습니다. 다시 요청해 주세요'});
    }
    if (parsed.code !== code) {
      return jsonRes({ok: false, error: '인증코드가 일치하지 않습니다'});
    }

    props.deleteProperty('otp_' + email);
    var token = 'sess_' + Utilities.getUuid();
    props.setProperty(
      'sess_' + token,
      JSON.stringify({email: email, issued: new Date().getTime()})
    );

    return jsonRes({ok: true, session: token});
  } catch(err) {
    return jsonRes({ok: false, error: 'OTP 검증 오류: ' + err.message});
  }
}

// ─ Action: get_range ───────────────────────────────
// 본인 등급 폴더의 브리핑 파일 중 가장 오래된/최신 날짜 반환.
// 클라이언트가 date picker 의 min/max 에 적용해서 범위 밖 선택 차단.
function getDateRange(params) {
  try {
    var token  = String(params.session || '').trim();
    var props  = PropertiesService.getScriptProperties();
    var stored = token ? props.getProperty('sess_' + token) : null;
    if (!stored) return jsonRes({ok: false, error: 'session_invalid'});

    var sess;
    try { sess = JSON.parse(stored); }
    catch(e) { return jsonRes({ok: false, error: 'session_invalid'}); }

    var staff = lookupStaffByEmail_(sess.email);
    if (!staff) return jsonRes({ok: false, error: 'session_invalid'});

    var folderId = QUERY_BRIEFING_FOLDERS[staff.grade];
    if (!folderId) return jsonRes({ok: false, error: '등급 확인 실패'});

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
    return jsonRes({ok: true, earliest: earliest, latest: latest});
  } catch(err) {
    return jsonRes({ok: false, error: '범위 조회 오류: ' + err.message});
  }
}

// ─ Action: analyze_query ───────────────────────────
// 사용자 자연어 입력 → Haiku → 검색어 추출·확장 (3~7개).
// 클라는 이 결과를 보여주고 사용자가 확인·수정 후 query 호출.
function analyzeQuery(params) {
  try {
    var token  = String(params.session || '').trim();
    var props  = PropertiesService.getScriptProperties();
    var stored = token ? props.getProperty('sess_' + token) : null;
    if (!stored) return jsonRes({ok: false, error: 'session_invalid', message: '로그인이 필요합니다'});

    var raw = String(params.raw || '').trim();
    if (!raw) {
      return jsonRes({ok: true, keywords: [], note: 'empty_input'});
    }

    var extracted;
    try {
      extracted = callHaikuForKeywords_(raw);
    } catch(e) {
      Logger.log('[analyzeQuery] Haiku 실패, fallback: ' + e.message);
      extracted = raw.split(/\s+/).filter(function(s){ return s.length > 0; });
    }

    return jsonRes({ok: true, keywords: extracted, original: raw});
  } catch(err) {
    return jsonRes({ok: false, error: '분석 오류: ' + err.message});
  }
}

// Haiku 호출 — 자연어 → 검색어 3~7개 JSON 반환
function callHaikuForKeywords_(raw) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('CLAUDE_KEY');
  if (!apiKey) throw new Error('CLAUDE_KEY 미설정');

  var systemPrompt = [
    '너는 브리핑 아카이브 검색어 정리 도우미다.',
    '사용자 자연어·키워드 입력을 1차 거름망용 검색어 리스트로 변환한다.',
    '',
    '**핵심 원칙**: 적은 게 좋다. 넓히지 말고 좁혀라.',
    '일반적인 단어 하나가 포함되면 거의 모든 브리핑이 매칭되어 검색 의미가 사라진다.',
    '',
    '규칙:',
    '- 고유명사(프로젝트명·인명·회사명)는 원문 그대로 유지',
    '- **입력이 단일 명사·짧은 명사구면 확장 금지**. 원문 그대로 1~2개만 반환',
    '  (예: "접대" 입력 → ["접대"] 만. "식사","회식","만남" 추가 금지)',
    '  (예: "갤러리아" 입력 → ["갤러리아"] 만.)',
    '- 자연어 문장 입력이면 핵심 명사 1~3개 추출 + 좁은 유사어 각 최대 1개',
    '  (예: "바바그룹이랑 협의한 건" → ["바바그룹", "협의", "회의"])',
    '- **원문에 없는 개념은 절대 추가 금지**. 아무리 관련 있어 보여도.',
    '- **부정·제외 조건은 키워드에 포함하지 말 것**',
    '  (예: "공무원 협의는 제외" → "공무원" 넣지 마. 제외 처리는 Sonnet 이 원본 질문 보고 함)',
    '- **절대 금지 일반어** (브리핑 대부분에 있음): ',
    '  "일정","업무","일","것","내용","정보","사항","건","오늘","내일","이번주","지난주",',
    '  "식사","미팅","회의","만남" (이 단어들은 원문에 명시된 경우에만 사용, 유사어 확장 금지)',
    '- 조사·어미 제거 명사형 ("만났어" → "미팅" — 단 원문에 있을 때만)',
    '- **출력 2~5개. 단일 입력은 1~2개로 충분. 무리해서 늘리지 말 것.**',
    '- 순수 JSON 만 반환. 마크다운 코드블록 금지.',
    '',
    '형식: {"keywords": ["단어1","단어2", ...]}'
  ].join('\n');

  var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    headers: {
      'x-api-key':         apiKey,
      'anthropic-version': '2023-06-01',
      'content-type':      'application/json'
    },
    payload: JSON.stringify({
      model:      QUERY_HAIKU_MODEL,
      max_tokens: 512,
      system:     systemPrompt,
      messages:   [{role: 'user', content: raw}]
    }),
    muteHttpExceptions: true
  });

  var aiJson = JSON.parse(resp.getContentText());
  if (aiJson.error) throw new Error(aiJson.error.message);
  var text    = aiJson.content[0].text;
  var cleaned = text.replace(/```json\n?|\n?```/g, '').trim();
  var parsed  = JSON.parse(cleaned);
  if (!Array.isArray(parsed.keywords)) throw new Error('keywords 배열 아님');
  return parsed.keywords
    .map(function(k){ return String(k).trim(); })
    .filter(function(k){ return k.length > 0; })
    .slice(0, 7);
}

// ─ Action: query ───────────────────────────────────
//   다중 기간 (ranges = "from~to,from~to,...") + 다중 키워드 (keywords = "a,b,c") OR 매칭.
//   4-case 분류 (키워드 있을 때만 상위 폴더 peek):
//     (1) 본인=0, 상위>0  → 침묵 차단. log grade_block:L{N}
//     (2) 본인>0, 상위>0  → 결과 + notice 필드. log grade_notice:L{N}
//     (3) 본인>0, 상위=0  → 일반 답변
//     (4) 본인=0, 상위=0  → "없음" (Case 1과 식별 불가)
function queryAction(params) {
  var email = '';
  var grade = '';
  var rangesStr   = String(params.ranges   || '').trim();
  var keywordsStr = String(params.keywords || '').trim();
  var original    = String(params.original || '').trim();

  try {
    var token  = String(params.session || '').trim();
    var props  = PropertiesService.getScriptProperties();
    var stored = token ? props.getProperty('sess_' + token) : null;
    if (!stored) return jsonRes({ok: false, error: 'session_invalid', message: '로그인이 필요합니다'});

    var sess;
    try { sess = JSON.parse(stored); }
    catch(e) { return jsonRes({ok: false, error: 'session_invalid', message: '세션 손상 — 재로그인해 주세요'}); }

    email = sess.email;
    var staff = lookupStaffByEmail_(email);
    if (!staff) {
      props.deleteProperty('sess_' + token);
      return jsonRes({ok: false, error: 'session_invalid', message: '등록된 이메일이 아닙니다'});
    }
    grade = staff.grade;

    var ranges = parseRanges_(rangesStr);
    if (ranges.error) {
      logQuery_({email: email, grade: grade, ranges: rangesStr, kw: keywordsStr, count: 0, ok: false, note: ranges.error});
      return jsonRes({ok: false, error: ranges.error});
    }

    var keywords = keywordsStr
      ? keywordsStr.split(',').map(function(k){ return k.trim(); }).filter(function(k){ return k.length > 0; })
      : [];

    var folderId = QUERY_BRIEFING_FOLDERS[grade];
    if (!folderId) {
      logQuery_({email: email, grade: grade, ranges: rangesStr, kw: keywordsStr, count: 0, ok: false, note: 'unknown grade: ' + grade});
      return jsonRes({ok: false, error: '등급 확인 실패: ' + grade});
    }

    // 본인 등급 폴더 스캔 (여러 기간 → 날짜별 dedup) + 키워드 OR 필터
    var files   = loadBriefingsMultiRange_(folderId, ranges.list);
    var matched = keywords.length ? files.filter(function(f){ return matchesAnyKeyword_(f.text, keywords); }) : files;

    // 상위 폴더 peek (키워드 있을 때만)
    var upperRequired = keywords.length ? peekUpperFolderHits_(grade, ranges.list, keywords) : null;

    // ── 본인 0건: Case 1 또는 Case 4 ──
    if (matched.length === 0) {
      var emptyNote = upperRequired
        ? 'grade_block:' + upperRequired
        : (keywords.length ? 'empty' : 'empty_no_kw');
      logQuery_({email: email, grade: grade, ranges: rangesStr, kw: keywordsStr, count: 0, ok: true, note: emptyNote});
      return jsonRes({
        ok: true,
        matched: 0,
        scanned: files.length,
        answer: keywords.length
          ? '이 기간에 관련 정보가 없습니다.'
          : '해당 기간에 저장된 브리핑이 없습니다.',
        dates: []
      });
    }

    // ── 본인 >0건: Case 2 또는 Case 3 ──
    var answer = askClaudeOnBriefings_(matched, keywords, original, grade);
    var resultNote = upperRequired ? ('grade_notice:' + upperRequired) : '';
    logQuery_({email: email, grade: grade, ranges: rangesStr, kw: keywordsStr, count: matched.length, ok: true, note: resultNote});

    var resp = {
      ok:      true,
      matched: matched.length,
      scanned: files.length,
      answer:  answer,
      dates:   matched.map(function(f) { return f.date; })
    };
    if (upperRequired) {
      resp.notice = '관련된 상위 등급 자료도 존재합니다. 필요하시다면 상급자에게 문의해주세요.';
    }
    return jsonRes(resp);
  } catch(err) {
    logQuery_({email: email, grade: grade, ranges: rangesStr, kw: keywordsStr, count: 0, ok: false, note: 'exception: ' + err.message});
    return jsonRes({ok: false, error: '조회 오류: ' + err.message});
  }
}

// "2026-03-20~2026-03-22,2026-03-26~2026-03-27" → [{from,to}, ...] 파싱
function parseRanges_(s) {
  if (!s) return {error: '기간이 비어있습니다'};
  var parts = s.split(',').map(function(p){ return p.trim(); }).filter(function(p){ return p.length > 0; });
  if (parts.length === 0) return {error: '기간 형식 오류'};
  if (parts.length > QUERY_MAX_RANGES) return {error: '기간은 최대 ' + QUERY_MAX_RANGES + '개까지 지원합니다'};

  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var m = parts[i].match(/^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/);
    if (!m) return {error: '기간 형식 오류 (YYYY-MM-DD~YYYY-MM-DD)'};
    if (m[1] > m[2]) return {error: '시작일이 종료일보다 뒤입니다: ' + parts[i]};
    out.push({from: m[1], to: m[2]});
  }
  return {list: out};
}

// 본인 등급보다 높은 등급 폴더들에서 키워드 hit 여부만 체크.
// 본인에 가까운 등급부터 (L3→L2→L1) 검사해서 첫 hit 반환.
function peekUpperFolderHits_(userGrade, rangesList, keywords) {
  if (!keywords || keywords.length === 0) return null;
  var order = ['L1', 'L2', 'L3'];
  var userIdx = order.indexOf(userGrade);
  if (userIdx <= 0) return null;

  var toCheck = order.slice(0, userIdx).reverse();
  for (var i = 0; i < toCheck.length; i++) {
    var g = toCheck[i];
    var fid = QUERY_BRIEFING_FOLDERS[g];
    if (!fid) continue;
    if (hasAnyMatchingBriefing_(fid, rangesList, keywords)) return g;
  }
  return null;
}

// 상위 폴더에서 OR 매칭 '존재 여부'만 확인. 첫 히트 즉시 return.
function hasAnyMatchingBriefing_(folderId, rangesList, keywords) {
  var folder = DriveApp.getFolderById(folderId);
  var iter   = folder.getFiles();
  while (iter.hasNext()) {
    var f = iter.next();
    var fname = f.getName();
    // 옛 brfing + 보강 brfing 양쪽 매칭 (`_보강` 옵션, SupplementBriefingTrigger.js)
    var m = fname.match(/^(\d{4}-\d{2}-\d{2})_브리핑(?:_보강)?_L[123]\.json$/);
    if (!m) continue;
    if (!dateInAnyRange_(m[1], rangesList)) continue;
    try {
      var text = f.getBlob().getDataAsString('UTF-8');
      if (matchesAnyKeyword_(text, keywords)) return true;
    } catch(e) {}
  }
  return false;
}

// 다중 기간에서 파일 수집 (날짜별 dedup — 같은 날 옛+보강 둘 다 있으면 content concat)
function loadBriefingsMultiRange_(folderId, rangesList) {
  var folder = DriveApp.getFolderById(folderId);
  var iter   = folder.getFiles();
  var seen   = {};   // date → entry 참조
  var out    = [];
  while (iter.hasNext()) {
    var f = iter.next();
    var fname = f.getName();
    // 옛 brfing + 보강 brfing 양쪽 매칭 (`_보강` 옵션, SupplementBriefingTrigger.js)
    var m = fname.match(/^(\d{4}-\d{2}-\d{2})_브리핑(?:_보강)?_L[123]\.json$/);
    if (!m) continue;
    var date = m[1];
    if (!dateInAnyRange_(date, rangesList)) continue;
    try {
      var text = f.getBlob().getDataAsString('UTF-8');
      var isSupplement = fname.indexOf('_보강_') !== -1;
      var header = isSupplement
        ? '\n\n=== ' + date + ' 보강 (8:50~16:00 누락분, SupplementBriefingTrigger) ===\n'
        : '';
      if (seen[date]) {
        // 같은 날짜 옛+보강 동시 존재 — content 합침. 옛 먼저 / 보강 나중 순서로 정렬 (filename localeCompare)
        if (fname < seen[date].filename) {
          // 새 파일이 사전순 앞 (= 옛 brfing) → 앞에 prepend
          seen[date].text = text + (header || '\n\n=== ' + date + ' 보강 ===\n') + seen[date].text;
          seen[date].filename = fname;
        } else {
          // 새 파일이 사전순 뒤 (= 보강) → append
          seen[date].text += header + text;
        }
      } else {
        var entry = { date: date, filename: fname, text: text };
        seen[date] = entry;
        out.push(entry);
      }
    } catch(e) {
      Logger.log('[loadBriefingsMultiRange_] read fail: ' + fname);
    }
  }
  out.sort(function(a, b) { return a.date.localeCompare(b.date); });
  return out;
}

function dateInAnyRange_(date, rangesList) {
  for (var i = 0; i < rangesList.length; i++) {
    if (date >= rangesList[i].from && date <= rangesList[i].to) return true;
  }
  return false;
}

function matchesAnyKeyword_(text, keywords) {
  var lower = text.toLowerCase();
  for (var i = 0; i < keywords.length; i++) {
    if (lower.indexOf(keywords[i].toLowerCase()) !== -1) return true;
  }
  return false;
}

// ─ Helpers ─────────────────────────────────────────
function lookupStaffByEmail_(email) {
  try {
    var ss    = SpreadsheetApp.openById(QUERY_SHEETS_ID);
    var sheet = ss.getSheetByName('직원목록');
    if (!sheet) return null;
    var data  = sheet.getDataRange().getValues();
    var needle = String(email).trim().toLowerCase();
    for (var i = 1; i < data.length; i++) {
      var r = data[i];
      if (!r[0]) continue;
      if (String(r[4] || '').trim().toLowerCase() === needle) {
        return {name: r[0], role: r[1], dept: r[2], grade: r[3], email: r[4]};
      }
    }
    return null;
  } catch(e) {
    Logger.log('[lookupStaffByEmail_] 오류: ' + e.message);
    return null;
  }
}

// 조회로그 시트 append (없으면 헤더와 함께 생성)
function logQuery_(info) {
  try {
    var ss    = SpreadsheetApp.openById(QUERY_SHEETS_ID);
    var sheet = ss.getSheetByName(QUERY_LOG_SHEET);
    if (!sheet) {
      sheet = ss.insertSheet(QUERY_LOG_SHEET);
      sheet.appendRow(['시각','email','grade','ranges','keywords','결과건수','ok','note']);
    }
    sheet.appendRow([
      Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'),
      info.email  || '',
      info.grade  || '',
      info.ranges || '',
      info.kw     || '',
      info.count  || 0,
      info.ok ? 'ok' : 'fail',
      info.note   || ''
    ]);
  } catch(e) {
    Logger.log('[logQuery_] 기록 실패: ' + e.message);
  }
}

// Sonnet 호출 — 매칭된 브리핑 context + 사용자 원본 질문으로 요약
function askClaudeOnBriefings_(matched, keywords, original, grade) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('CLAUDE_KEY');
  if (!apiKey) throw new Error('CLAUDE_KEY 미설정');

  var context = matched.map(function(f) {
    return '=== ' + f.date + ' 브리핑 (' + grade + ' 뷰) ===\n' + f.text;
  }).join('\n\n');

  var kwDisplay = keywords && keywords.length ? keywords.join(', ') : '';
  var headKw    = keywords && keywords.length ? keywords[0] : '';

  var userQuery;
  if (original) {
    userQuery = '사용자 질문: "' + original + '"\n'
              + '검색 키워드: ' + kwDisplay + '\n\n'
              + '위 브리핑들에서 사용자 질문·키워드와 관련된 내용만 찾아 아래 지시된 형식으로 답변해 주세요.';
  } else if (kwDisplay) {
    userQuery = '검색 키워드: ' + kwDisplay + '\n\n'
              + '위 브리핑들에서 이 키워드와 관련된 내용만 찾아 아래 지시된 형식으로 답변해 주세요.';
  } else {
    userQuery = '위 브리핑들의 핵심 내용을 날짜별로 간략히 요약해 주세요.';
  }

  var formatBlock = [
    '답변 형식:',
    '- 각 날짜는 아래 템플릿으로 작성:',
    '',
    '    📄 YYYY-MM-DD 브리핑',
    (headKw ? "    '" + headKw + "' 관련:" : '    주요 내용:'),
    '    • bullet 1',
    '    • bullet 2',
    '',
    '**빈 날짜 출력 절대 금지 (중요)**:',
    '- 관련 내용이 있는 날짜만 섹션 생성. 관련 없는 날짜는 **섹션 자체를 만들지 마라**.',
    '- "해당 날짜 브리핑에는 ~가 확인되지 않습니다", "관련 일정이 없습니다" 같은 **빈 섹션 금지**.',
    '- "참고: 나머지 날짜에는…", "이 기간 전체에서 확인되는 ~는 위 N건입니다" 같은 **메타-요약·참고 블록도 금지**.',
    '- 관련된 날짜만 남기고 그 외는 **완전한 침묵**. 기간 끝나면 그냥 답변 끝냄.',
    '',
    '모든 날짜에 관련 내용이 전혀 없을 때만 딱 한 줄 출력:',
    '    "이 기간에 관련 정보가 없습니다."',
    '',
    '기타 규칙:',
    '- bullet 은 날짜당 2~5개, 간결한 문장으로',
    '- 프로젝트명·담당자·일정·회사명 등 고유정보는 원문 그대로 인용',
    '- 추측·가정 금지. JSON 에 있는 내용만 사용',
    '',
    '**사용자 질문에 포함·제외 조건이 있으면 엄격히 준수**:',
    '- "X 제외", "X 빼고", "X 말고" 등 부정 조건 → 해당 항목은 결과에서 빼고 나머지만 제시',
    '- "A에 관해서만", "B 프로젝트만" 등 범위 한정 → 지정 범위 밖은 제외',
    '- 검색 키워드에 매칭돼서 1차로 들어온 브리핑이라도, 원본 질문 조건에 안 맞으면 답변에서 빼야 함',
    '- 예: 원본 질문이 "공무원 협의는 제외" 라면 "공무원 협의" 관련 bullet 은 빼고 나머지 협의만 제시'
  ].join('\n');

  var systemPrompt = [
    '너는 더힘이앤씨(주)의 브리핑 아카이브 조회 도우미다.',
    '사용자 등급: ' + grade + '. 제공되는 JSON 은 이미 해당 등급이 볼 수 있는 내용만 필터링된 상태다.',
    '',
    formatBlock
  ].join('\n');

  var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    headers: {
      'x-api-key':         apiKey,
      'anthropic-version': '2023-06-01',
      'content-type':      'application/json'
    },
    payload: JSON.stringify({
      model:      QUERY_CLAUDE_MODEL,
      max_tokens: 4096,
      system:     systemPrompt,
      messages:   [{role: 'user', content: userQuery + '\n\n' + context}]
    }),
    muteHttpExceptions: true
  });

  var aiJson = JSON.parse(resp.getContentText());
  if (aiJson.error) throw new Error('Claude 오류: ' + aiJson.error.message);
  return aiJson.content[0].text;
}

// ─ Maintenance (수동 실행용) ──────────────────────
function listSessions() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var count = 0;
  Object.keys(props).forEach(function(k) {
    if (k.indexOf('sess_') === 0) {
      count++;
      try {
        var v = JSON.parse(props[k]);
        var issued = v.issued ? new Date(v.issued).toISOString() : '?';
        Logger.log('  ' + k + ' → ' + v.email + ' (issued ' + issued + ')');
      } catch(e) { Logger.log('  ' + k + ' → 손상'); }
    }
  });
  Logger.log('총 ' + count + '개 세션');
}

function clearAllSessions() {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var removed = 0;
  Object.keys(all).forEach(function(k) {
    if (k.indexOf('sess_') === 0) { props.deleteProperty(k); removed++; }
  });
  Logger.log('✅ 세션 ' + removed + '개 삭제');
}

function clearAllOtps() {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var removed = 0;
  Object.keys(all).forEach(function(k) {
    if (k.indexOf('otp_') === 0) { props.deleteProperty(k); removed++; }
  });
  Logger.log('✅ OTP ' + removed + '개 삭제');
}
