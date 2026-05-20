// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 직원별 일정 데이터 저장소 (Step 4 — p1 통합 일정카드)
// 위치: 지식 데이터 / 직원 일정 / {이름}.json
// 매일 generateBriefing() 직후 updateScheduleStores() 자동 호출
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// 직원 일정 폴더 = 지식 데이터 직속 (lazy create — 첫 호출 시 자동 생성)
var KNOWLEDGE_DATA_FOLDER_ID = '1iaFxIkROrb_TsA5Hf0TaZl_cIaeYygW_'; // 지식 데이터 (prod)
var SCHEDULES_SUBFOLDER_NAME = '직원 일정';
var COMPLETED_TTL_DAYS            = 2;

var STAFF_LIST_26 = [
  '양희승','김태실',
  '우남직','최영수','강중구','민인호','최락현','서윤덕',
  '유병욱','김시중','김대근','이희영',
  '이현석','박대기','김정희','유성원','김윤지','이경현','송예원',
  '팽은영','박민준','강지연','김명훈','변지민',
  '염지혜','유정범'
];

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 폴더 헬퍼
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getOrCreateSchedulesFolder() {
  var props = PropertiesService.getScriptProperties();
  var cached = props.getProperty('SCHEDULES_FOLDER_ID');
  if (cached) {
    try { return DriveApp.getFolderById(cached); } catch(e) { /* fall through */ }
  }
  var parent = DriveApp.getFolderById(KNOWLEDGE_DATA_FOLDER_ID);
  var iter = parent.getFoldersByName(SCHEDULES_SUBFOLDER_NAME);
  var folder = iter.hasNext() ? iter.next() : parent.createFolder(SCHEDULES_SUBFOLDER_NAME);
  props.setProperty('SCHEDULES_FOLDER_ID', folder.getId());
  return folder;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 저장소 read / write
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadScheduleStore(name) {
  var folder = getOrCreateSchedulesFolder();
  var iter = folder.getFilesByName(name + '.json');
  if (!iter.hasNext()) return [];
  try {
    return JSON.parse(iter.next().getBlob().getDataAsString('UTF-8'));
  } catch(e) {
    Logger.log('[loadScheduleStore] ' + name + ' JSON 파싱 실패: ' + e.message);
    return [];
  }
}

function saveScheduleStore(name, entries) {
  var folder = getOrCreateSchedulesFolder();
  var content = JSON.stringify(entries, null, 2);
  var iter = folder.getFilesByName(name + '.json');
  if (iter.hasNext()) iter.next().setContent(content);
  else folder.createFile(name + '.json', content, 'application/json');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 정규화 · ID 생성
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function normalizeTitle_(t) {
  return String(t || '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .replace(/[^\w가-힣]/g, '');
}

function makeEntryId_(name, origin, pj, title) {
  var raw = name + '|' + origin + '|' + (pj || '') + '|' + normalizeTitle_(title);
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, raw, Utilities.Charset.UTF_8);
  return bytes.map(function(b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('').substring(0, 12);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// brfing JSON → 26명 항목 추출
// origin 매핑:
//   task      ← staff_tasks[].업무[]   (본인 = 이름 매칭)
//   schedule  ← schedules[]            (담당자 또는 참석 포함)
//             + gov_meetings[]         (담당자)
//   directive ← pending[]              (담당자)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function extractEntriesFromBriefing_(briefingJson, briefingDate) {
  var byName = {};
  STAFF_LIST_26.forEach(function(n) { byName[n] = []; });

  // 1) staff_tasks → origin: task
  (briefingJson.staff_tasks || []).forEach(function(st) {
    var name = String(st['이름'] || '').trim();
    if (!byName[name]) return;
    (st['업무'] || []).forEach(function(w) {
      var title = String(w['내용'] || '').trim();
      if (!title) return;
      var pj = String(w.pj || '').trim();
      byName[name].push({
        id: makeEntryId_(name, 'task', pj, title),
        date: briefingDate,
        origin: 'task',
        title: title,
        meta: { pj: pj || '기타' },
        status: 'pending',
        completed_at: null,
        source_briefing: briefingDate
      });
    });
  });

  // 2) schedules → origin: schedule
  (briefingJson.schedules || []).forEach(function(s) {
    var people = [].concat(s['담당자'] || []).concat(s['참석'] || []);
    var unique = {};
    people.forEach(function(p) { p = String(p || '').trim(); if (p) unique[p] = true; });
    var title = String(s['title'] || '').trim();
    if (!title) return;
    var pj = String(s['project_id'] || '').trim();
    Object.keys(unique).forEach(function(name) {
      if (!byName[name]) return;
      byName[name].push({
        id: makeEntryId_(name, 'schedule', pj, title),
        date: String(s['date'] || briefingDate),
        origin: 'schedule',
        title: title,
        meta: {
          time:  String(s['time']  || ''),
          place: String(s['장소']  || ''),
          pj:    pj || '기타'
        },
        status: 'pending',
        completed_at: null,
        source_briefing: briefingDate
      });
    });
  });

  // 3) gov_meetings → origin: schedule
  (briefingJson.gov_meetings || []).forEach(function(g) {
    var people = [].concat(g['담당자'] || []);
    var pj = String(g['project_id'] || '').trim();
    var title = '공무원 협의 — ' + String(g['기관'] || '').trim();
    people.forEach(function(name) {
      name = String(name || '').trim();
      if (!byName[name]) return;
      byName[name].push({
        id: makeEntryId_(name, 'schedule', pj, title),
        date: String(g['날짜'] || briefingDate),
        origin: 'schedule',
        title: title,
        meta: {
          place: String(g['기관'] || ''),
          pj:    pj || '기타'
        },
        status: 'pending',
        completed_at: null,
        source_briefing: briefingDate
      });
    });
  });

  // 4) pending → origin: directive
  (briefingJson.pending || []).forEach(function(p) {
    var raw = p['담당자'];
    var people = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    var title = String(p['내용'] || '').trim();
    if (!title) return;
    var pj = String(p['project_id'] || '').trim();
    people.forEach(function(name) {
      name = String(name || '').trim();
      if (!byName[name]) return;
      byName[name].push({
        id: makeEntryId_(name, 'directive', pj, title),
        date: briefingDate,
        origin: 'directive',
        title: title,
        meta: {
          urgency: String(p['urgency'] || 'medium'),
          pj:      pj || '기타'
        },
        status: 'pending',
        completed_at: null,
        source_briefing: briefingDate
      });
    });
  });

  return byName;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 머지 (de-dup 옵션 B + 상태 전환 + 만료 정리)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function mergeEntries_(existing, newEntries, briefingDate) {
  var todayStr = briefingDate;
  var todayDate = new Date(todayStr + 'T00:00:00');

  var byId = {};
  existing.forEach(function(e) { byId[e.id] = e; });

  // 1) 새 entry 머지 — 매칭 시 source_briefing/date/meta refresh, status 가 review 였으면 pending 으로 복원
  var newIds = {};
  newEntries.forEach(function(ne) {
    newIds[ne.id] = true;
    var e = byId[ne.id];
    if (e) {
      e.source_briefing = ne.source_briefing;
      e.date            = ne.date;
      e.meta            = ne.meta;
      if (e.status === 'review') e.status = 'pending';
      // completed 인 entry 는 그대로 두면 +2일 후 자동 삭제됨 (사용자가 이미 체크 완료)
    } else {
      byId[ne.id] = ne;
    }
  });

  // 2) 기존 entry 중 오늘 brfing 에 매칭 안된 것 처리
  existing.forEach(function(e) {
    if (newIds[e.id]) return;
    if (e.status === 'pending') {
      e.status = 'review';
    } else if (e.status === 'review') {
      e.status = 'completed';
      if (!e.completed_at) e.completed_at = todayStr;
    }
  });

  // 3) completed +2일 만료 정리
  var result = [];
  Object.keys(byId).forEach(function(id) {
    var e = byId[id];
    if (e.status === 'completed' && e.completed_at) {
      var ca = new Date(e.completed_at + 'T00:00:00');
      var diff = (todayDate - ca) / (24 * 60 * 60 * 1000);
      if (diff > COMPLETED_TTL_DAYS) return;
    }
    result.push(e);
  });

  return result;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 메인 진입점 — 매일 generateBriefing() 직후 자동 호출
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function updateScheduleStores(briefingJson, briefingDate) {
  if (!briefingJson) {
    Logger.log('[updateScheduleStores] briefingJson 없음 — skip');
    return;
  }
  briefingDate = briefingDate
    || (briefingJson.meta && briefingJson.meta.date)
    || Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');

  Logger.log('[updateScheduleStores] 시작 — ' + briefingDate);
  var perPerson = extractEntriesFromBriefing_(briefingJson, briefingDate);

  var ok = 0, fail = 0, totalNew = 0;
  STAFF_LIST_26.forEach(function(name) {
    try {
      var existing = loadScheduleStore(name);
      var merged = mergeEntries_(existing, perPerson[name] || [], briefingDate);
      saveScheduleStore(name, merged);
      totalNew += (perPerson[name] || []).length;
      ok++;
    } catch(e) {
      Logger.log('[updateScheduleStores] ' + name + ' 실패: ' + e.message);
      fail++;
    }
  });

  Logger.log('[updateScheduleStores] 완료 — 성공 ' + ok + ' / 실패 ' + fail + ' / 신규 entry 합계 ' + totalNew);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 보강 brfing append-only — 누락 보고 1회성 복구 + 영구 자동화 (SupplementBriefingTrigger.js)
// updateScheduleStores 와의 차이:
//   - mergeEntries_ 의 "오늘 brfing 에 매칭 안 된 옛 entry → review/completed 전이"
//     분기를 안 탐. 보강 brfing 은 누락분만 처리하므로 옛 entry 가 매칭 안 되는 게
//     정상이고, 이를 review 로 전이하면 정상 운영의 상태머신을 왜곡함.
//   - 같은 id 가 이미 있으면 source_briefing/date/meta 만 refresh (status 보존)
//   - 새 id 면 단순 append
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function appendSupplementEntries_(briefingJson, briefingDate) {
  if (!briefingJson) {
    Logger.log('[appendSupplementEntries_] briefingJson 없음 — skip');
    return { ok: 0, fail: 0, added: 0 };
  }
  briefingDate = briefingDate
    || (briefingJson.meta && briefingJson.meta.date)
    || Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');

  Logger.log('[appendSupplementEntries_] 시작 — ' + briefingDate);
  var perPerson = extractEntriesFromBriefing_(briefingJson, briefingDate);

  var ok = 0, fail = 0, added = 0;
  STAFF_LIST_26.forEach(function(name) {
    try {
      var existing = loadScheduleStore(name);
      var newEntries = perPerson[name] || [];
      if (newEntries.length === 0) { ok++; return; }

      var byId = {};
      existing.forEach(function(e) { byId[e.id] = e; });

      newEntries.forEach(function(ne) {
        var e = byId[ne.id];
        if (e) {
          // 같은 id 이미 존재 — 메타만 refresh (status 보존)
          e.source_briefing = ne.source_briefing;
          e.date            = ne.date;
          e.meta            = ne.meta;
        } else {
          existing.push(ne);
          byId[ne.id] = ne;
          added++;
        }
      });

      saveScheduleStore(name, existing);
      ok++;
    } catch(e) {
      Logger.log('[appendSupplementEntries_] ' + name + ' 실패: ' + e.message);
      fail++;
    }
  });

  Logger.log('[appendSupplementEntries_] 완료 — 성공 ' + ok + ' / 실패 ' + fail + ' / 신규 entry ' + added);
  return { ok: ok, fail: fail, added: added };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 클라이언트 API — get_schedule (HTML p1 진입 시)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getScheduleForUser(name, daysBefore, daysAfter) {
  daysBefore = parseInt(daysBefore || 2);
  daysAfter  = parseInt(daysAfter  || 2);

  var entries = loadScheduleStore(name);
  var todayStr = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var todayDate = new Date(todayStr + 'T00:00:00');

  var lower = new Date(todayDate); lower.setDate(lower.getDate() - daysBefore);
  var upper = new Date(todayDate); upper.setDate(upper.getDate() + daysAfter);

  var byProjectMap = {};
  var review = [];

  entries.forEach(function(e) {
    if (e.status === 'review') {
      review.push(e);
      return;
    }
    if (e.status === 'completed') return;

    var d;
    try { d = new Date(String(e.date) + 'T00:00:00'); } catch(_) { d = todayDate; }
    if (d < lower || d > upper) return;

    var pj = (e.meta && e.meta.pj) || '기타';
    if (!byProjectMap[pj]) byProjectMap[pj] = { name: pj, items: [], hasToday: false };
    byProjectMap[pj].items.push(e);
    if (e.date === todayStr) byProjectMap[pj].hasToday = true;
  });

  var byProject = Object.keys(byProjectMap).map(function(k) { return byProjectMap[k]; });
  byProject.sort(function(a, b) {
    if (a.hasToday !== b.hasToday) return a.hasToday ? -1 : 1;
    return a.name < b.name ? -1 : 1;
  });

  return { ok: true, name: name, today: todayStr, byProject: byProject, review: review };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 클라이언트 API — sync_schedule (사용자 체크 후 "수정사항 업로드" 클릭)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function syncSchedule(name, completedIds) {
  if (!name || !Array.isArray(completedIds) || completedIds.length === 0) {
    return { ok: false, count: 0, error: 'invalid input' };
  }

  var entries = loadScheduleStore(name);
  var todayStr = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var idSet = {};
  completedIds.forEach(function(id) { idSet[id] = true; });

  var count = 0;
  entries.forEach(function(e) {
    if (idSet[e.id] && e.status !== 'completed') {
      e.status = 'completed';
      e.completed_at = todayStr;
      count++;
    }
  });

  saveScheduleStore(name, entries);
  return { ok: true, count: count };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 진단 — 단일 직원 일정 dump (디버깅용)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function debugScheduleStore(name) {
  name = name || '변지민';
  var entries = loadScheduleStore(name);
  Logger.log('=== ' + name + ' 일정 (' + entries.length + ' entry) ===');
  entries.forEach(function(e, i) {
    Logger.log((i+1) + '. [' + e.status + '] ' + e.date + ' | ' + e.origin + ' | ' + (e.meta && e.meta.pj) + ' | ' + e.title);
  });
}
