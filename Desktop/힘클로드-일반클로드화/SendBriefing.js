// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 더힘이앤씨(주) 브리핑 개인화 HTML 발송
// generateBriefing() 이후 호출됨
// 직원별 등급·담당PJ에 맞춰 HTML 조립 후 Gmail 발송
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

var STAFF_FOLDER_ID = '1qmcpiWjdR7u9QOz0fZivhU8SkC028eTw';
var GRADE_ORDER     = { L1: 1, L2: 2, L3: 3 };

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 유틸 — 등급 체계 통일 (2026-04-22 1회 실행)
// Drive 직원 txt 파일의 "등급:" 필드를 아래 매핑으로 일괄 갱신
// 실행: GAS 에디터에서 updateStaffGrades 선택 후 ▶
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
function updateStaffGrades() {
  var MAPPING = {
    // L1 (2명)
    '양희승':'L1', '김태실':'L1',
    // L2 — 실장 이상 (10명)
    '우남직':'L2', '최영수':'L2', '유병욱':'L2', '강중구':'L2',
    '최락현':'L2', '김시중':'L2', '김대근':'L2', '이희영':'L2',
    '민인호':'L2', '서윤덕':'L2',
    // L3 — 팀장·대리·사원 (14명)
    '이현석':'L3', '박대기':'L3', '김정희':'L3', '팽은영':'L3',
    '염지혜':'L3', '이경현':'L3', '박민준':'L3', '김명훈':'L3',
    '유성원':'L3', '강지연':'L3', '변지민':'L3', '유정범':'L3',
    '김윤지':'L3', '송예원':'L3'
  };

  var folder = DriveApp.getFolderById(STAFF_FOLDER_ID);
  var files  = folder.getFilesByType('text/plain');
  var updated = [], skipped = [], unknown = [];

  while (files.hasNext()) {
    var file    = files.next();
    var text    = file.getBlob().getDataAsString('UTF-8');
    var lines   = text.split(/\r?\n/);
    var name    = '';
    var curGrade = '';
    var gradeLineIdx = -1;

    for (var i = 0; i < lines.length; i++) {
      var idx = lines[i].indexOf(':');
      if (idx === -1) continue;
      var key = lines[i].substring(0, idx).trim();
      var val = lines[i].substring(idx + 1).trim();
      if (key === '이름') name = val;
      if (key === '등급') { curGrade = val; gradeLineIdx = i; }
    }

    if (!name) { skipped.push(file.getName() + ' (이름 필드 없음)'); continue; }
    var newGrade = MAPPING[name];
    if (!newGrade) { unknown.push(name); continue; }
    if (curGrade === newGrade) { skipped.push(name + ' (이미 ' + newGrade + ')'); continue; }

    if (gradeLineIdx >= 0) {
      lines[gradeLineIdx] = '등급: ' + newGrade;
    } else {
      lines.push('등급: ' + newGrade);
    }
    file.setContent(lines.join('\n'));
    updated.push(name + ': ' + curGrade + ' → ' + newGrade);
  }

  Logger.log('=== 갱신 완료 ===');
  Logger.log('갱신: ' + updated.length + '명');
  updated.forEach(function(s) { Logger.log('  ' + s); });
  Logger.log('변경 없음: ' + skipped.length + '건');
  skipped.forEach(function(s) { Logger.log('  ' + s); });
  if (unknown.length) {
    Logger.log('⚠ 매핑 없음: ' + unknown.length + '명');
    unknown.forEach(function(s) { Logger.log('  ' + s); });
  }
}

function sendBriefingToStaff(briefingJson, today, seq) {
  var employees = getEmployeeData();
  if (!employees || employees.length === 0) {
    // 2026-05-13 PM fix: throw 시 generateBriefing 마킹 안 박힘 → 다음 트리거 자동 재시도
    throw new Error('[sendBriefingToStaff] 직원 데이터 0건 — Drive STAFF_FOLDER_ID 확인 필요');
  }

  var successCount = 0;
  employees.forEach(function(emp) {
    try {
      var html    = buildPersonalHTML(emp, briefingJson, today, seq);
      var subject = '[더힘이앤씨] ' + today + ' 경영 브리핑 (' + emp.등급 + ')';

      var blob = Utilities.newBlob(html, 'application/octet-stream',
        today + '_브리핑_' + emp.이름 + '_' + emp.등급 + '.html');

      var plainBody = buildPlainText(emp, briefingJson, today, seq);

      testGuardedSend_(emp.이메일, subject, plainBody, {
        attachments: [blob],
        name: '힘클로드 브리핑 시스템'
      });

      successCount++;
      Logger.log('발송 완료: ' + emp.이름 + ' <' + emp.이메일 + '>');
      Utilities.sleep(200);
    } catch(e) {
      Logger.log('발송 실패 — ' + emp.이름 + ': ' + e.message);
    }
  });

  Logger.log('이메일 발송 완료: ' + successCount + '/' + employees.length + '명');

  // 2026-05-13 PM fix: 0건이면 throw → 마킹 안 박힘 → 다음 트리거 재시도
  // 1건이라도 성공하면 부분 성공으로 간주, 마킹 박음 (중복 발송 risk 방지)
  if (successCount === 0) {
    throw new Error('[sendBriefingToStaff] 발송 0건 — 모든 직원 실패 (' + employees.length + '명 시도). Gmail 쿼터·권한 확인 필요');
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 직원 데이터 로드 (Drive txt 파일 1인 1파일)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getEmployeeData() {
  try {
    var folder    = DriveApp.getFolderById(STAFF_FOLDER_ID);
    var files     = folder.getFilesByType('text/plain');
    var employees = [];
    while (files.hasNext()) {
      var file = files.next();
      var text = file.getBlob().getDataAsString('UTF-8');
      var emp  = parseTxt(text);
      if (emp && emp.이름 && emp.이메일) employees.push(emp);
    }
    return employees;
  } catch(e) {
    Logger.log('[getEmployeeData] Drive 폴더 읽기 실패: ' + e.message);
    return [];
  }
}

function parseTxt(text) {
  var emp   = {};
  var lines = text.split('\n');
  lines.forEach(function(line) {
    var idx = line.indexOf(':');
    if (idx === -1) return;
    var key = line.substring(0, idx).trim();
    var val = line.substring(idx + 1).trim();
    if (key === '담당PJ') {
      emp[key] = val ? val.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : [];
    } else if (key === '전부서PJ표시' || key === '전사PJ표시') {
      emp[key] = (val === 'true');
    } else {
      emp[key] = val;
    }
  });
  return emp;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 개인화 HTML 조립
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function buildPersonalHTML(emp, json, today, seq) {
  var grade    = emp.등급;
  var gradeNum = GRADE_ORDER[grade] || 3;

  // level이 직원 등급 이하인 경우에만 표시
  function canSee(itemLevel) {
    return (GRADE_ORDER[itemLevel] || 3) >= gradeNum;
  }

  // PJ 필터: 담당자 포함 OR 전부서 OR 전사
  function matchPJ(pj) {
    if (!canSee(pj.level)) return false;
    if (emp.전사PJ표시) return true;
    if (emp.전부서PJ표시 && pj.부서 && pj.부서.indexOf(emp.부서) !== -1) return true;
    return pj.담당자 && pj.담당자.indexOf(emp.이름) !== -1;
  }

  var myProjects  = (json.projects  || []).filter(matchPJ);
  var mySchedules = (json.schedules || []).filter(function(s) {
    if (!canSee(s.level)) return false;
    if (emp.전사PJ표시) return true;
    if (emp.전부서PJ표시 && s.부서 && s.부서.indexOf(emp.부서) !== -1) return true;
    return s.담당자 && s.담당자.indexOf(emp.이름) !== -1;
  });
  var myPending = (json.pending || []).filter(function(p) {
    if (!canSee(p.level)) return false;
    return p.담당자 === emp.이름 || emp.전사PJ표시;
  });
  var myGovMeetings = (json.gov_meetings || []).filter(function(g) {
    if (!canSee(g.level)) return false;
    if (emp.전사PJ표시) return true;
    return g.담당자 && g.담당자.indexOf(emp.이름) !== -1;
  });
  var myFinance      = (json.finance       || []).filter(function(f) { return canSee(f.level); });
  var myGovEntertain = (json.gov_entertain || []).filter(function(g) { return canSee(g.level); });
  var announcements  = (json.announcements || []).filter(function(a) { return canSee(a.level); });

  var urgentPJ  = myProjects.filter(function(p) { return p.status === 'urgent'; });
  var newPJ     = myProjects.filter(function(p) { return p.status === 'new'; });
  var ongoingPJ = myProjects.filter(function(p) { return p.status === 'ongoing'; });
  var pendingPJ = myProjects.filter(function(p) { return p.status === 'pending'; });
  var stallPJ   = myProjects.filter(function(p) { return p.status === 'stall'; });
  var donePJ    = myProjects.filter(function(p) { return p.status === 'done'; });

  var todaySchedules = mySchedules.filter(function(s) { return s.date === today; });
  var nextSchedules  = mySchedules.filter(function(s) { return s.date > today; });

  var att = json.attendance || [];

  // ── 등급별 설정 ───────────────────────────────────────────
  var headerGrad, accentColor, bannerHtml, headerTop, tabbarTop, titleLabel;
  if (grade === 'L1') {
    headerGrad  = 'linear-gradient(135deg,#991B1B 0%,#7F1D1D 100%)';
    accentColor = '#991B1B';
    bannerHtml  = '<div style="background:#7F1D1D;color:#FCA5A5;font-size:12px;font-weight:700;text-align:center;padding:6px;position:sticky;top:0;z-index:200;">\uD83D\uDD34 기밀 — 대표·김태실 실장 전용 · 외부 유출 금지</div>';
    headerTop   = '33px';
    tabbarTop   = '113px';
    titleLabel  = '\uD83D\uDD34 더힘이앤씨(주) 경영 브리핑 L1대표재무';
  } else if (grade === 'L2') {
    headerGrad  = 'linear-gradient(135deg,#C2410C 0%,#7C2D12 100%)';
    accentColor = '#C2410C';
    bannerHtml  = '<div style="background:#7C2D12;color:#FED7AA;font-size:12px;font-weight:700;text-align:center;padding:6px;position:sticky;top:0;z-index:200;">\uD83D\uDFE0 보안 — L2 수신자 전용 · 외부 유출 금지</div>';
    headerTop   = '33px';
    tabbarTop   = '113px';
    titleLabel  = '\uD83D\uDFE0 더힘이앤씨(주) 경영 브리핑 L2공무원기밀';
  } else {
    headerGrad  = 'linear-gradient(135deg,#1D4ED8 0%,#1E40AF 100%)';
    accentColor = '#2563EB';
    bannerHtml  = '';
    headerTop   = '0';
    tabbarTop   = '80px';
    titleLabel  = '\uD83D\uDD35 더힘이앤씨(주) 경영 브리핑 L3전직원';
  }

  // ── 탭 구성 ──────────────────────────────────────────────
  // L1: 요약 | 신규 | 긴급 | 재무기밀 | PJ | 부서별 | 인물 | 근태
  // L2: 요약 | 긴급 | 접대기밀 | 재무 | PJ | 부서별 | 근태
  // L3: 요약 | 신규 | 긴급 | 공무원협의 | PJ | 부서별 | 근태
  var tabBtns, tabContents;
  if (grade === 'L1') {
    tabBtns = ['\uD83D\uDCCB 요약','\uD83C\uDD95 신규','\uD83D\uDD34 긴급','\uD83D\uDCB0 재무기밀','\uD83C\uDFD7 PJ','\uD83D\uDC65 부서별','\uD83E\uDD1D 인물','\uD83D\uDCC5 근태'];
    tabContents = [
      buildTab0(json, urgentPJ, todaySchedules, nextSchedules, accentColor),
      buildTabNew(newPJ),
      buildTabUrgent(urgentPJ, myPending),
      buildTabFinance(myFinance, accentColor),
      buildTabPJ(urgentPJ, ongoingPJ, newPJ, pendingPJ, stallPJ, donePJ, grade),
      buildTabDept(json.staff_tasks || [], grade),
      buildTabGovMeetings(myGovMeetings, myGovEntertain, grade),
      buildTabAttendance(att)
    ];
  } else if (grade === 'L2') {
    tabBtns = ['\uD83D\uDCCB 요약','\uD83D\uDD34 긴급','⚠ 접대기밀','\uD83D\uDCB5 재무','\uD83C\uDFD7 PJ','\uD83D\uDC65 부서별','\uD83D\uDCC5 근태'];
    tabContents = [
      buildTab0(json, urgentPJ, todaySchedules, nextSchedules, accentColor),
      buildTabUrgent(urgentPJ, myPending),
      buildTabGovEntertain(myGovEntertain),
      buildTabFinance(myFinance, accentColor),
      buildTabPJ(urgentPJ, ongoingPJ, newPJ, pendingPJ, stallPJ, donePJ, grade),
      buildTabDept(json.staff_tasks || [], grade),
      buildTabAttendance(att)
    ];
  } else {
    tabBtns = ['\uD83D\uDCCB 요약','\uD83C\uDD95 신규','\uD83D\uDD34 긴급','\uD83C\uDFDB 공무원협의','\uD83C\uDFD7 PJ','\uD83D\uDC65 부서별','\uD83D\uDCC5 근태'];
    tabContents = [
      buildTab0(json, urgentPJ, todaySchedules, nextSchedules, accentColor),
      buildTabNew(newPJ),
      buildTabUrgent(urgentPJ, myPending),
      buildTabGovMeetingsL3(myGovMeetings),
      buildTabPJ(urgentPJ, ongoingPJ, newPJ, pendingPJ, stallPJ, donePJ, grade),
      buildTabDept(json.staff_tasks || [], grade),
      buildTabAttendance(att)
    ];
  }

  var tabBarHtml = tabBtns.map(function(label, i) {
    return '<button class="tab-btn' + (i === 0 ? ' active' : '') + '" onclick="st(' + i + ')">' + label + '</button>';
  }).join('');

  var tabsArr = tabBtns.map(function(_, i) { return 'tab' + i; });
  var tabContentHtml = tabContents.map(function(content, i) {
    return '<div class="tab-content' + (i === 0 ? ' active' : '') + '" id="tab' + i + '">' + content + '</div>';
  }).join('');

  return '<!DOCTYPE html>\n<html lang="ko">\n<head>\n' +
    '<meta charset="UTF-8">\n' +
    '<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=5">\n' +
    '<title>더힘이앤씨 브리핑 ' + grade + ' ' + emp.이름 + ' | ' + today + '</title>\n' +
    '<style>\n' + getCSS(accentColor, headerGrad, headerTop, tabbarTop) + '\n</style>\n' +
    '</head>\n<body>\n' +
    bannerHtml +
    '<div class="header">' +
      '<h1>' + titleLabel + '</h1>' +
      '<div class="meta">' +
        '<span>\uD83D\uDCC5 ' + today + '</span>' +
        '<span>\uD83D\uDC64 ' + emp.이름 + ' ' + emp.직급 + '</span>' +
        '<span>\uD83C\uDFD7 PJ ' + myProjects.length + '건</span>' +
        '<span>\uD83D\uDD16 seq:' + seq + '</span>' +
      '</div>' +
    '</div>\n' +
    '<div class="tab-bar">' + tabBarHtml + '</div>\n' +
    tabContentHtml + '\n' +
    '<div class="footer">더힘이앤씨(주) 브리핑 시스템 · ' + today + ' · ' + grade + ' ' + emp.이름 + '</div>\n' +
    '<script>\n' +
    'var TABS=' + JSON.stringify(tabsArr) + ';\n' +
    'var BTNS=document.querySelectorAll(\'.tab-btn\');\n' +
    'function st(n){TABS.forEach(function(id,i){document.getElementById(id).classList.toggle(\'active\',i===n);BTNS[i].classList.toggle(\'active\',i===n);});window.scrollTo(0,0);}\n' +
    '</script>\n' +
    '</body>\n</html>';
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 탭 빌더
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// 탭0: 요약
function buildTab0(json, urgentPJ, todaySchedules, nextSchedules, accentColor) {
  var meta = json.meta || {};
  var att  = json.attendance || [];
  var absentList    = att.filter(function(a) { return a.상태 === 'holiday'; }).map(function(a){ return a.이름; });
  var morningList   = att.filter(function(a) { return a.상태 === 'morning'; }).map(function(a){ return a.이름; });
  var afternoonList = att.filter(function(a) { return a.상태 === 'afternoon'; }).map(function(a){ return a.이름; });
  var tripList      = att.filter(function(a) { return a.상태 === 'trip'; }).map(function(a){ return a.이름; });

  var chips = '';
  if (urgentPJ.length)      chips += '<span class="summary-chip urgent">\uD83D\uDD34 긴급 ' + urgentPJ.length + '건</span>';
  if (absentList.length)    chips += '<span class="summary-chip urgent">\uD83C\uDFD6 부재 ' + absentList.length + '명</span>';
  if (morningList.length)   chips += '<span class="summary-chip done">\uD83C\uDF05 오전근무 ' + morningList.length + '명</span>';
  if (afternoonList.length) chips += '<span class="summary-chip warn">\uD83C\uDF24 오후근무 ' + afternoonList.length + '명</span>';
  if (tripList.length)      chips += '<span class="summary-chip change">\uD83D\uDE83 출장 ' + tripList.length + '명</span>';

  var html = '<div class="summary">' + chips + '</div>';
  if (meta.summary_text) {
    html += '<div class="summary-box">' + esc(meta.summary_text).replace(/\n/g,'<br>') + '</div>';
  }

  var top3urgent = urgentPJ.slice(0, 3);
  if (top3urgent.length) {
    html += '<details class="section" open><summary>\uD83D\uDD34 오늘 긴급 현안 ' + top3urgent.length + '건</summary><div class="section-body">';
    top3urgent.forEach(function(pj) { html += pjCard(pj, 'urgent'); });
    html += '</div></details>';
  }

  if (todaySchedules.length) {
    html += '<details class="section" open><summary>\uD83D\uDCC5 오늘 주요 일정 (' + todaySchedules.length + '건)</summary><div class="section-body">';
    todaySchedules.forEach(function(s) { html += scheduleCard(s); });
    html += '</div></details>';
  }

  if (nextSchedules.length) {
    html += '<details class="section"><summary>\uD83D\uDCC6 차주 예정 일정 (' + nextSchedules.length + '건)</summary><div class="section-body">';
    nextSchedules.forEach(function(s) { html += scheduleCard(s); });
    html += '</div></details>';
  }

  return html;
}

// 탭: 신규
function buildTabNew(newPJ) {
  if (!newPJ.length) return '<div class="summary"><span class="summary-chip">신규 항목 없음</span></div>';
  var html = '<div class="summary"><span class="summary-chip new">\uD83D\uDFE3 신규·수주 ' + newPJ.length + '건</span></div>';
  html += '<details class="section" open><summary>\uD83C\uDD95 신규 프로젝트·수주 파이프라인 (' + newPJ.length + '건)</summary><div class="section-body">';
  newPJ.forEach(function(pj) { html += pjCard(pj, 'new-item'); });
  html += '</div></details>';
  return html;
}

// 탭: 긴급
function buildTabUrgent(urgentPJ, myPending) {
  var html = '<div class="summary">';
  if (urgentPJ.length)  html += '<span class="summary-chip urgent">\uD83D\uDD34 긴급 ' + urgentPJ.length + '건</span>';
  if (myPending.length) html += '<span class="summary-chip warn">⚠ 확인대기 ' + myPending.length + '건</span>';
  html += '</div>';

  if (urgentPJ.length) {
    html += '<details class="section" open><summary>\uD83D\uDD34 긴급 현안 (' + urgentPJ.length + '건)</summary><div class="section-body">';
    urgentPJ.forEach(function(pj) { html += pjCard(pj, 'urgent'); });
    html += '</div></details>';
  }

  if (myPending.length) {
    html += '<details class="section" open><summary>⚠ 확인 대기 (' + myPending.length + '건)</summary><div class="section-body"><div class="dept-section">';
    myPending.forEach(function(p) {
      html += '<div class="dept-item"><span>[' + esc(p.담당자) + ']</span><span>' + esc(p.내용) + '</span></div>';
    });
    html += '</div></div></details>';
  }

  return html;
}

// 탭: PJ 전체
function buildTabPJ(urgentPJ, ongoingPJ, newPJ, pendingPJ, stallPJ, donePJ, grade) {
  var html = '';
  var groups = [
    { label: '\uD83D\uDD34 긴급',       items: urgentPJ,  cls: 'urgent',   open: true  },
    { label: '\uD83D\uDD35 진행 중',    items: ongoingPJ, cls: '',         open: true  },
    { label: '\uD83D\uDFE3 신규·수주',  items: newPJ,     cls: 'new-item', open: false },
    { label: '\uD83D\uDFE1 확인대기',   items: pendingPJ, cls: 'warn',     open: false },
    { label: '⏸ 중단·보류',   items: stallPJ,   cls: 'stall',    open: false },
    { label: '✅ 완료',       items: donePJ,    cls: 'done',     open: false }
  ];
  groups.forEach(function(g) {
    if (!g.items.length) return;
    html += '<details class="section"' + (g.open ? ' open' : '') + '>';
    html += '<summary>' + g.label + ' (' + g.items.length + '건)</summary><div class="section-body">';
    g.items.forEach(function(pj) { html += pjCard(pj, g.cls, grade); });
    html += '</div></details>';
  });
  return html || '<div class="summary"><span class="summary-chip">해당 PJ 없음</span></div>';
}

// 탭: 부서별 (staff_tasks 기반 — 인물 중심)
function buildTabDept(staffTasks, grade) {
  if (!staffTasks || !staffTasks.length) {
    return '<div class="summary"><span class="summary-chip">부서별 업무 데이터 없음</span></div>';
  }

  var deptOrder = ['대표단','공간기획실','경영지원실','도시계획실','기반시설실','PCM','기획본부','설계본부','도시계획본부','기타'];
  var deptMap   = {};
  staffTasks.forEach(function(st) {
    var dept = st.부서 || '기타';
    if (!deptMap[dept]) deptMap[dept] = [];
    deptMap[dept].push(st);
  });

  function attBadge(근태) {
    if (근태 === 'holiday')   return ' <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;background:#FEE2E2;color:#DC2626;">\uD83C\uDFD6 휴가</span>';
    if (근태 === 'morning')   return ' <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;background:#E0F2FE;color:#0284C7;">\uD83C\uDF05 오전근무</span>';
    if (근태 === 'afternoon') return ' <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;background:#FFF7ED;color:#C2410C;">\uD83C\uDF24 오후근무</span>';
    if (근태 === 'military')  return ' <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;background:#F3F4F6;color:#374151;">🪖 훈련</span>';
    if (근태 === 'trip')      return ' <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;background:#F0FDF4;color:#15803D;">\uD83D\uDE83 출장</span>';
    return '';
  }

  var html = '';
  deptOrder.forEach(function(dept) {
    var members = deptMap[dept];
    if (!members || !members.length) return;
    var nonNormal = members.filter(function(m) { return m.근태 && m.근태 !== 'normal'; });
    var deptLabel = dept;
    html += '<details class="section" open><summary>' + deptLabel + ' (' + members.length + '명)</summary><div class="section-body">';
    members.forEach(function(st) {
      var badge = attBadge(st.근태 || 'normal');
      html += '<div class="dept-section">';
      html += '<h3>' + esc(st.이름) + (st.직급 ? ' <span style="font-size:12px;color:var(--text-sub);">' + esc(st.직급) + '</span>' : '') + badge + '</h3>';
      if (!st.업무 || !st.업무.length) {
        var note = (st.근태 === 'holiday')
          ? (st.근태비고 || '휴가 — 부재')
          : (st.근태비고 === '미제출' ? '업무현황 미제출 — 취합 파일 미포함' : (st.근태비고 || '업무 미제출'));
        html += '<div class="dept-item"><span>상태</span><span>' + esc(note) + '</span></div>';
      } else {
        st.업무.forEach(function(task) {
          html += '<div class="dept-item"><span>' + esc(task.pj || '') + '</span><span>' + esc(task.내용 || '') + '</span></div>';
        });
        if (st.근태비고 && st.근태 !== 'normal') {
          html += '<div class="dept-item"><span>근태</span><span>' + esc(st.근태비고) + '</span></div>';
        }
      }
      html += '</div>';
    });
    html += '</div></details>';
  });

  return html || '<div class="summary"><span class="summary-chip">해당 항목 없음</span></div>';
}

// 탭: 근태 — L4 양식 (특이사항만 인라인 att-badge)
function buildTabAttendance(att) {
  var holiday   = att.filter(function(a){ return a.상태==='holiday'; });
  var morning   = att.filter(function(a){ return a.상태==='morning'; });
  var afternoon = att.filter(function(a){ return a.상태==='afternoon'; });
  var evening   = att.filter(function(a){ return a.상태==='evening'; });
  var military  = att.filter(function(a){ return a.상태==='military'; });
  var trip      = att.filter(function(a){ return a.상태==='trip'; });
  var normal    = att.filter(function(a){ return a.상태==='normal'; });

  var html = '<div class="summary">';
  if (holiday.length)   html += '<span class="summary-chip urgent">\uD83C\uDFD6 부재 ' + holiday.length + '명</span>';
  if (morning.length)   html += '<span class="summary-chip done">\uD83C\uDF05 오전근무 ' + morning.length + '명</span>';
  if (afternoon.length) html += '<span class="summary-chip warn">\uD83C\uDF24 오후근무 ' + afternoon.length + '명</span>';
  if (evening.length)   html += '<span class="summary-chip warn">\uD83C\uDF19 야근 ' + evening.length + '명</span>';
  if (military.length)  html += '<span class="summary-chip">🪖 훈련 ' + military.length + '명</span>';
  if (trip.length)      html += '<span class="summary-chip change">\uD83D\uDE83 출장 ' + trip.length + '명</span>';
  if (normal.length)    html += '<span class="summary-chip">\uD83D\uDFE2 정상출근 ' + normal.length + '명</span>';
  html += '</div>';

  var abnormal = holiday.concat(morning, afternoon, evening, military, trip);
  if (!abnormal.length) {
    return html + '<div class="summary" style="padding-top:0"><span class="summary-chip">특이사항 없음</span></div>';
  }

  function badgeFor(state) {
    if (state === 'holiday')   return { cls: 'att-absent',   label: '\uD83C\uDFD6 부재' };
    if (state === 'morning')   return { cls: 'att-am',       label: '\uD83C\uDF05 오전근무' };
    if (state === 'afternoon') return { cls: 'att-pm',       label: '\uD83C\uDF24 오후근무' };
    if (state === 'evening')   return { cls: 'att-pm',       label: '\uD83C\uDF19 야근' };
    if (state === 'military')  return { cls: 'att-military', label: '🪖 훈련' };
    if (state === 'trip')      return { cls: 'att-trip',     label: '\uD83D\uDE83 출장' };
    return { cls: '', label: esc(state) };
  }

  html += '<p class="section-title">\uD83D\uDCC5 근태 특이사항</p>';
  html += '<div class="pj-card" style="margin:0 16px 10px">';
  abnormal.forEach(function(a) {
    var b = badgeFor(a.상태);
    var note = a.비고 ? ' ' + esc(a.비고) : '';
    html += '<div class="pj-row">' +
      '<span class="pj-label">' + esc(a.이름) + ' ' + esc(a.직급 || '') + '</span>' +
      '<span class="pj-value"><span class="att-badge ' + b.cls + '">' + b.label + note + '</span></span>' +
    '</div>';
  });
  html += '</div>';
  return html;
}

// 탭: 공무원협의 (L3용 — 접대 제외, 업무협의만)
function buildTabGovMeetingsL3(govMeetings) {
  var html = '<div class="summary-box" style="background:#FFFBEB;border-left-color:#B45309">';
  html += '<b>\uD83C\uDFDB 공무원 협의 기록 — L3 전직원 공유</b><br>';
  html += '※ 공무원 <b>접대·여행</b>·<b>재무</b> 관련 기밀은 별도 L1/L2 브리핑에 포함. 이 탭은 업무상 협의 기록만 표시.';
  html += '</div>';

  if (!govMeetings.length) {
    return html + '<div class="summary"><span class="summary-chip">공무원 협의 기록 없음</span></div>';
  }

  html += '<details class="section" open><summary>\uD83C\uDFDB 최근 공무원 협의 기록 (' + govMeetings.length + '건)</summary><div class="section-body">';
  govMeetings.forEach(function(g) {
    html += '<div class="pj-card gov">';
    html += '<div class="pj-name">\uD83C\uDFDB ' + esc(g.기관) + ' — ' + esc(g.project_id || '') + '</div>';
    if (g.담당공무원) html += '<div class="pj-row"><span class="pj-label">담당공무원</span><span class="pj-value">' + esc(g.담당공무원) + '</span></div>';
    if (g.담당자 && g.담당자.length) html += '<div class="pj-row"><span class="pj-label">담당</span><span class="pj-value">' + esc(g.담당자.join('·')) + '</span></div>';
    if (g.날짜) html += '<div class="pj-row"><span class="pj-label">날짜</span><span class="pj-value">' + esc(g.날짜) + '</span></div>';
    if (g.내용) html += '<div class="pj-note">' + esc(g.내용) + '</div>';
    html += '</div>';
  });
  html += '</div></details>';
  return html;
}

// 탭: 공무원협의 + 인물 (L1용)
function buildTabGovMeetings(govMeetings, govEntertain, grade) {
  return buildTabGovMeetingsL3(govMeetings) + buildTabGovEntertain(govEntertain);
}

// 탭: 접대기밀 (L2용)
function buildTabGovEntertain(govEntertain) {
  var html = '<div class="summary-box" style="background:#FFF7ED;border-left-color:#C2410C">';
  html += '<b>⚠ 공무원 접대·여행 기록 — L2 수신자 이상 열람 가능</b>';
  html += '</div>';

  if (!govEntertain || !govEntertain.length) {
    return html + '<div class="summary"><span class="summary-chip">해당 기록 없음</span></div>';
  }

  html += '<details class="section" open><summary>⚠ 접대·여행 기록 (' + govEntertain.length + '건)</summary><div class="section-body">';
  govEntertain.forEach(function(g) {
    html += '<div class="conf-box">';
    html += '<div class="pj-name">' + esc(g.내용) + '</div>';
    if (g.날짜) html += '<div class="pj-row"><span class="pj-label">날짜</span><span class="pj-value">' + esc(g.날짜) + '</span></div>';
    if (g.담당자 && g.담당자.length) html += '<div class="pj-row"><span class="pj-label">담당</span><span class="pj-value">' + esc(g.담당자.join('·')) + '</span></div>';
    if (g.비고) html += '<div class="pj-note">' + esc(g.비고) + '</div>';
    html += '</div>';
  });
  html += '</div></details>';
  return html;
}

// 탭: 재무기밀 (L1·L2 공통)
function buildTabFinance(finance, accentColor) {
  if (!finance || !finance.length) {
    return '<div class="summary"><span class="summary-chip">재무 데이터 없음</span></div>';
  }
  var html = '<details class="section" open><summary>\uD83D\uDCB0 재무 현황</summary><div class="section-body">';
  finance.forEach(function(f) {
    if (f.level === 'L1') {
      html += '<div class="fin-secret"><div class="fin-label">' + esc(f.항목) + '</div>';
      html += '<div class="fin-val">' + esc(f.값) + '</div>';
      if (f.비고) html += '<div style="font-size:12px;color:#6B7280;margin-top:4px;">' + esc(f.비고) + '</div>';
      html += '</div>';
    } else {
      html += '<div class="pj-card">';
      html += '<div class="pj-name">' + esc(f.항목) + '</div>';
      html += '<div class="pj-row"><span class="pj-label">내용</span><span class="pj-value">' + esc(f.값) + '</span></div>';
      if (f.비고) html += '<div class="pj-note">' + esc(f.비고) + '</div>';
      html += '</div>';
    }
  });
  html += '</div></details>';
  return html;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 공통 카드 렌더러
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function pjCard(pj, cls, grade) {
  var cardClass = 'pj-card' + (cls ? ' ' + cls : '');
  var html = '<div class="' + cardClass + '">';
  html += '<div class="pj-name">' + esc(pj.name || pj.id) + ' ' + statusBadge(pj.status) + '</div>';
  if (pj.발주처) html += '<div class="pj-row"><span class="pj-label">발주</span><span class="pj-value">' + esc(pj.발주처) + '</span></div>';
  if (pj.담당자 && pj.담당자.length) html += '<div class="pj-row"><span class="pj-label">담당</span><span class="pj-value">' + esc(pj.담당자.join('·')) + '</span></div>';
  // 계약금액은 L2 이상만 표시
  if (pj.계약금액 && grade !== 'L3') {
    html += '<div class="pj-row"><span class="pj-label">계약</span><span class="pj-value">' + esc(pj.계약금액) + '</span></div>';
  }
  if (pj.비고) html += '<div class="pj-note">' + esc(pj.비고) + '</div>';
  html += '</div>';
  return html;
}

function scheduleCard(s) {
  var time  = esc(s.time || '종일');
  var title = esc(s.title || '');
  var notes = [];
  if (s.담당자 && s.담당자.length) notes.push(esc(s.담당자.join('·')));
  if (s.장소) notes.push(esc(s.장소));
  var noteHtml = notes.length ? '<div class="si-note">' + notes.join(' / ') + '</div>' : '';
  return '<div class="schedule-item">' +
    '<div class="schedule-time">' + time + '</div>' +
    '<div class="si-body">' +
      '<div class="si-title">' + title + '</div>' +
      noteHtml +
    '</div>' +
  '</div>';
}

function statusBadge(status) {
  var map = {
    urgent:  '<span class="badge badge-urgent">\uD83D\uDD34 긴급</span>',
    ongoing: '<span class="badge badge-ongoing">\uD83D\uDD35 진행</span>',
    new:     '<span class="badge badge-new">\uD83D\uDFE3 신규</span>',
    pending: '<span class="badge badge-pending">\uD83D\uDFE1 확인대기</span>',
    stall:   '<span class="badge badge-stall">⏸ 보류</span>',
    done:    '<span class="badge badge-done">✅ 완료</span>'
  };
  return map[status] || '';
}

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 등급별 Plain Text 본문 (첨부파일 안내 + 요약)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function buildPlainText(emp, json, today, seq) {
  var meta  = json.meta || {};
  var grade = emp.등급;
  var lines = [];

  lines.push('더힘이앤씨(주) 경영 브리핑 — ' + today + ' (' + grade + ')');
  lines.push('수신: ' + emp.이름 + ' ' + (emp.직급 || ''));
  lines.push('seq: ' + seq);
  lines.push('');
  lines.push('※ 브리핑 전문은 첨부 HTML 파일을 열어 확인하세요.');
  lines.push('');
  lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  if (grade === 'L1') {
    lines.push('[L1 기밀 요약 — 대표·김태실 전용]');
    lines.push('');
    if (meta.summary_text) lines.push(meta.summary_text);
    lines.push('');
    var finL1 = (json.finance || []).filter(function(f){ return f.level === 'L1'; });
    if (finL1.length) {
      lines.push('[재무 기밀]');
      finL1.forEach(function(f){ lines.push('· ' + f.항목 + ': ' + f.값 + (f.비고 ? ' (' + f.비고 + ')' : '')); });
    }
  } else if (grade === 'L2') {
    lines.push('[L2 요약 — 본부장·상무·실장급 이상]');
    lines.push('');
    if (meta.summary_text) lines.push(meta.summary_text);
    lines.push('');
    var urgentItems = (json.projects || []).filter(function(p){ return p.status === 'urgent'; });
    if (urgentItems.length) {
      lines.push('[긴급 현안]');
      urgentItems.slice(0, 5).forEach(function(p){ lines.push('· ' + (p.name || p.id) + ': ' + (p.비고 || '')); });
    }
  } else {
    lines.push('[L3 요약 — 전직원]');
    lines.push('');
    if (meta.summary_text) lines.push(meta.summary_text);
    lines.push('');
    var urgentL3 = (json.projects || []).filter(function(p){ return p.status === 'urgent'; });
    if (urgentL3.length) {
      lines.push('[긴급 현안 ' + urgentL3.length + '건]');
      urgentL3.slice(0, 3).forEach(function(p){ lines.push('· ' + (p.name || p.id) + ': ' + (p.비고 || '')); });
    }
    var absentees = (json.attendance || []).filter(function(a){ return a.상태 === 'holiday'; });
    if (absentees.length) {
      lines.push('');
      lines.push('[부재] ' + absentees.map(function(a){ return a.이름; }).join('·'));
    }
  }

  lines.push('');
  lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  lines.push('힘클로드 브리핑 시스템 · 더힘이앤씨(주)');

  return lines.join('\n');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// CSS 템플릿
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getCSS(accentColor, headerGrad, headerTop, tabbarTop) {
  return [
    "@import url('https://cdn.jsdelivr.net/gh/orioncactus/pretendard/dist/web/static/pretendard.css');",
    "*{margin:0;padding:0;box-sizing:border-box}",
    ":root{--bg:#FFFFFF;--bg-card:#F8FAFC;--text:#1A1A2E;--text-sub:#64748B;--border:#E2E8F0;--accent:" + accentColor + ";--urgent:#DC2626;--done:#16A34A;--pending:#F59E0B;--new:#8B5CF6;--change:#0EA5E9}",
    "body{font-family:'Pretendard',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);font-size:16px;line-height:1.6;max-width:100vw;overflow-x:hidden;padding:0 0 80px 0}",
    ".header{background:" + headerGrad + ";color:#F0F0F0;padding:20px 16px;position:sticky;top:" + headerTop + ";z-index:100}",
    ".header h1{font-size:18px;font-weight:700}",
    ".header .meta{font-size:13px;color:#BFDBFE;margin-top:4px;display:flex;gap:12px;flex-wrap:wrap}",
    ".tab-bar{display:flex;overflow-x:auto;background:#fff;border-bottom:2px solid var(--border);position:sticky;top:" + tabbarTop + ";z-index:99;scrollbar-width:none}",
    ".tab-bar::-webkit-scrollbar{display:none}",
    ".tab-btn{flex-shrink:0;padding:10px 14px;font-size:13px;font-weight:600;color:var(--text-sub);cursor:pointer;border-bottom:3px solid transparent;white-space:nowrap;background:none;border-top:none;border-left:none;border-right:none;-webkit-tap-highlight-color:transparent;min-height:44px}",
    ".tab-btn.active{color:var(--accent);border-bottom-color:var(--accent)}",
    ".tab-content{display:none}",
    ".tab-content.active{display:block}",
    ".summary{padding:16px;display:flex;gap:8px;flex-wrap:wrap}",
    ".summary-chip{display:inline-flex;align-items:center;gap:4px;padding:6px 12px;border-radius:20px;font-size:13px;font-weight:600;background:var(--bg-card);border:1px solid var(--border)}",
    ".summary-chip.urgent{border-color:var(--urgent);color:var(--urgent)}",
    ".summary-chip.change{border-color:var(--change);color:var(--change)}",
    ".summary-chip.new{border-color:var(--new);color:var(--new)}",
    ".summary-chip.warn{border-color:var(--pending);color:var(--pending)}",
    ".summary-chip.done{border-color:var(--done);color:var(--done)}",
    ".summary-box{margin:0 16px 12px;padding:14px 16px;background:#EFF6FF;border-left:4px solid var(--accent);border-radius:0 10px 10px 0;font-size:15px;line-height:1.7}",
    "details.section{margin:0 16px 8px;border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--bg)}",
    "details.section>summary{display:flex;justify-content:space-between;align-items:center;padding:14px 16px;min-height:48px;cursor:pointer;-webkit-tap-highlight-color:transparent;user-select:none;background:var(--bg-card);font-size:15px;font-weight:700;list-style:none}",
    "details.section>summary::-webkit-details-marker{display:none}",
    "details.section>summary::after{content:'▼';font-size:12px;color:var(--text-sub);transition:transform .2s}",
    "details.section[open]>summary::after{transform:rotate(180deg)}",
    "details.section[open]>summary{border-bottom:1px solid var(--border)}",
    "details.section>.section-body{padding:12px 16px 16px}",
    ".badge{display:inline-block;padding:2px 10px;border-radius:12px;font-size:12px;font-weight:600;line-height:20px}",
    ".badge-ongoing{background:#DBEAFE;color:#1D4ED8}",
    ".badge-new{background:#EDE9FE;color:#7C3AED}",
    ".badge-done{background:#DCFCE7;color:#15803D}",
    ".badge-urgent{background:#FEE2E2;color:#DC2626}",
    ".badge-pending{background:#FEF3C7;color:#B45309}",
    ".badge-stall{background:#F1F5F9;color:#475569}",
    ".pj-card{background:var(--bg-card);border-radius:10px;padding:14px;margin-bottom:10px;border-left:4px solid var(--accent)}",
    ".pj-card.urgent{border-left-color:var(--urgent);background:#FFF5F5}",
    ".pj-card.warn{border-left-color:var(--pending);background:#FFFBEB}",
    ".pj-card.done{border-left-color:var(--done);background:#F0FFF4}",
    ".pj-card.new-item{border-left-color:var(--new);background:#FAF5FF}",
    ".pj-card.gov{border-left-color:#B45309;background:#FFFBEB}",
    ".pj-card.stall{border-left-color:#94A3B8;background:#F8FAFC}",
    ".pj-name{font-size:15px;font-weight:700;margin-bottom:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
    ".pj-row{display:flex;justify-content:space-between;align-items:baseline;padding:4px 0;font-size:14px;gap:8px}",
    ".pj-label{color:var(--text-sub);flex-shrink:0}",
    ".pj-value{font-weight:600;text-align:right;word-break:keep-all}",
    ".pj-note{margin-top:8px;padding:8px 10px;background:#FFF;border-radius:6px;font-size:13px;color:var(--text-sub);border:1px solid var(--border)}",
    ".schedule-item{background:var(--bg-card);border-radius:10px;padding:12px 14px;margin-bottom:8px;border-left:4px solid var(--accent);display:flex;gap:12px;align-items:flex-start}",
    ".schedule-time{font-size:14px;font-weight:700;color:var(--accent);flex-shrink:0;min-width:56px}",
    ".si-body{flex:1;min-width:0}",
    ".si-title{font-size:14px;font-weight:700;word-break:keep-all}",
    ".si-note{font-size:13px;color:var(--text-sub);margin-top:2px;word-break:keep-all}",
    ".section-title{font-size:15px;font-weight:700;margin:16px 16px 8px}",
    ".att-badge{display:inline-block;padding:3px 10px;border-radius:10px;font-size:12px;font-weight:600}",
    ".att-absent{background:#FEE2E2;color:#DC2626}",
    ".att-am{background:#DBEAFE;color:#1D4ED8}",
    ".att-pm{background:#FEF3C7;color:#B45309}",
    ".att-military{background:#F3F4F6;color:#374151}",
    ".att-trip{background:#DCFCE7;color:#15803D}",
    ".dept-header{font-size:13px;font-weight:700;color:var(--text-sub);padding:8px 0 4px;border-bottom:1px solid var(--border);margin-bottom:8px}",
    ".dept-section{background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:10px}",
    ".dept-section h3{font-size:14px;font-weight:700;color:var(--text);padding-bottom:8px;border-bottom:1px solid var(--border);margin-bottom:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
    ".dept-item{display:flex;gap:10px;padding:7px 0;border-bottom:1px dashed var(--border);font-size:14px;align-items:flex-start}",
    ".dept-item:last-child{border-bottom:none}",
    ".dept-item span:first-child{flex-shrink:0;min-width:80px;max-width:140px;font-weight:700;color:var(--accent);font-size:13px}",
    ".dept-item span:last-child{color:var(--text);line-height:1.5;word-break:keep-all}",
    ".fin-secret{background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:14px;margin-bottom:10px}",
    ".fin-secret .fin-label{font-size:12px;color:#991B1B;font-weight:700;margin-bottom:4px}",
    ".fin-secret .fin-val{font-size:18px;font-weight:700;color:#1A1A2E}",
    ".conf-box{background:#FFF7ED;border:1px solid #FED7AA;border-radius:10px;padding:14px;margin-bottom:10px;border-left:4px solid #C2410C}",
    ".footer{text-align:center;padding:24px 16px;font-size:12px;color:var(--text-sub);border-top:1px solid var(--border);margin-top:20px}"
  ].join('\n');
}
