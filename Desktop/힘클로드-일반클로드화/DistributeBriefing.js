// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 더힘이앤씨(주) 브리핑 등급별 자동 배포 스크립트
// 버전: v1.0 | 2026-04-07
// 작성: AI 힘쎄오(Himceo)
// 실행: Google Sheets (직원등급 시트) 또는 독립 스크립트
// 트리거: 힘쎄오 "송부" 확인 → 실장님이 이 스크립트 실행
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// ── 설정값 ──────────────────────────────────
var CONFIG = {
  SHEET_ID:   '1FUsy2EzmlahpbND9IBYhr2CS0c0I5mitp-R8xLVFURY',
  SHEET_NAME: '직원등급',       // 시트 탭 이름 (없으면 첫 번째 시트)
  FROM_NAME:  '더힘이앤씨 AI 힘쎄오',
  REPLY_TO:   'taesilkim2@gmail.com',  // 김태실 실장

  // 브리핑 내용 저장 위치 (힘쎄오가 채팅창에 생성한 내용을 여기 붙여넣기)
  // 또는 Gmail에서 자동으로 최신 브리핑 읽어오기
  BRIEFING_SUBJECT_PREFIX: '[브리핑]',   // 힘쎄오가 발송한 브리핑 메일 제목 접두어
  REPORT_SEARCH_QUERY: 'subject:[일일보고] to:luri7305@gmail.com newer_than:1d'
};

// 직원 등급별 Gmail (직원 목록 시트 기준 — dept = 세부소속, 2026-05-08 통일)
var STAFF = [
  // L1
  { name: '양희승', grade: 'L1', email: 'luri7305@gmail.com',     dept: '대표단' },
  { name: '김태실', grade: 'L1', email: 'taesilkim2@gmail.com',   dept: '경영지원실' },
  // L2 (실장 이상 — 사장·본부장·상무·실장)
  { name: '우남직', grade: 'L2', email: 'namjwoo59@gmail.com',    dept: '대표단' },
  { name: '최영수', grade: 'L2', email: 'a01057139947@gmail.com', dept: '대표단' },
  { name: '유병욱', grade: 'L2', email: 'qummani@gmail.com',      dept: '설계본부' },
  { name: '강중구', grade: 'L2', email: 'jungku2911@gmail.com',   dept: '기획본부' },
  { name: '최락현', grade: 'L2', email: 'crh8612@gmail.com',      dept: '도시계획본부' },
  { name: '김시중', grade: 'L2', email: 'siijung97@gmail.com',    dept: '기반시설실' },
  { name: '김대근', grade: 'L2', email: 'degny1231@gmail.com',    dept: 'PCM' },
  { name: '이희영', grade: 'L2', email: 'leehy7523@gmail.com',    dept: 'PCM' },
  { name: '민인호', grade: 'L2', email: 'inminho93@gmail.com',    dept: '공간기획실' },
  { name: '서윤덕', grade: 'L2', email: 'yooniseo177@gmail.com',  dept: '도시계획실' },
  // L3 (팀장·대리·사원)
  { name: '이현석', grade: 'L3', email: 'lhseok95@gmail.com',     dept: '공간기획실' },
  { name: '박대기', grade: 'L3', email: 'ejwms1212@gmail.com',    dept: '공간기획실' },
  { name: '김정희', grade: 'L3', email: 'axixi2011@gmail.com',    dept: '경영지원실' },
  { name: '팽은영', grade: 'L3', email: 'paeng5152@gmail.com',    dept: '도시계획실' },
  { name: '염지혜', grade: 'L3', email: 'jhjhjh80898@gmail.com',  dept: '기반시설실' },
  { name: '유성원', grade: 'L3', email: 'paulyoo999@gmail.com',   dept: '공간기획실' },
  { name: '이경현', grade: 'L3', email: 'yoboong2@gmail.com',     dept: '공간기획실' },
  { name: '박민준', grade: 'L3', email: 'junpark2846@gmail.com',  dept: '도시계획실' },
  { name: '강지연', grade: 'L3', email: 'ggy719@gmail.com',       dept: '도시계획실' },
  { name: '김명훈', grade: 'L3', email: 'rlaaudgns104@gmail.com', dept: '도시계획실' },
  { name: '변지민', grade: 'L3', email: 'episteme0412@gmail.com', dept: '도시계획실' },
  { name: '유정범', grade: 'L3', email: 'yoojeongbum@gmail.com',  dept: '기반시설실' },
  { name: '김윤지', grade: 'L3', email: 'kyj990103@gmail.com',    dept: '공간기획실' },
  { name: '송예원', grade: 'L3', email: 'ywstar26@gmail.com',     dept: '공간기획실' }
];

// 등급별 포함 범위 (낮은 등급도 상위 등급 정보 수신 안 함)
var GRADE_INCLUDE = {
  'L1': ['L1', 'L2', 'L3'],  // 전체 수신
  'L2': ['L2', 'L3'],
  'L3': ['L3']
};


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 메인 함수 — Sheets 메뉴에서 실행
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function distributeBriefing() {
  var ui = SpreadsheetApp.getUi
    ? SpreadsheetApp.getUi()
    : null;

  // 1. 오늘 날짜
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
  var dateStr = today.substr(0,4) + '-' + today.substr(4,2) + '-' + today.substr(6,2);

  // 2. 힘쎄오가 생성한 브리핑 Gmail에서 읽기
  var briefings = fetchBriefingsFromGmail(today);

  if (!briefings || !briefings.L3) {
    var msg = '⚠ 브리핑 메일을 찾을 수 없습니다.\n힘쎄오가 브리핑을 생성했는지 확인해주세요.';
    if (ui) ui.alert(msg);
    else Logger.log(msg);
    return;
  }

  // 3. 등급별 발송
  var results = { success: 0, fail: 0, details: [] };

  STAFF.forEach(function(staff) {
    if (!staff.email) return;

    // 해당 직원 등급에 맞는 브리핑 선택
    var grade = staff.grade;
    var content = getBriefingForGrade(briefings, grade);
    if (!content) return;

    var subject = '[브리핑] ' + dateStr + '_' + grade + ' | 더힘이앤씨';

    try {
      testGuardedSend_(
        staff.email,
        subject,
        content,
        {
          name: CONFIG.FROM_NAME,
          replyTo: CONFIG.REPLY_TO
        }
      );
      results.success++;
      results.details.push('✅ ' + staff.name + ' (' + grade + ') → ' + staff.email);
      Logger.log('발송: ' + staff.name + ' ' + staff.email);

    } catch(e) {
      results.fail++;
      results.details.push('❌ ' + staff.name + ' 실패: ' + e.message);
      Logger.log('실패: ' + staff.name + ' - ' + e.message);
    }

    // 발송 간격 (Gmail 할당량 보호)
    Utilities.sleep(200);
  });

  // 4. 결과 보고
  var summary = '브리핑 배포 완료 ✅\n\n'
    + '✅ 성공: ' + results.success + '명\n'
    + '❌ 실패: ' + results.fail + '명\n\n'
    + results.details.join('\n');

  Logger.log(summary);
  if (ui) ui.alert(summary);

  // 5. 배포 이력 시트에 기록
  logDistribution(today, results);
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Gmail에서 브리핑 내용 읽기
// 힘쎄오가 luri7305로 보낸 [브리핑] 메일 파싱
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function fetchBriefingsFromGmail(today) {
  var briefings = {};

  // L1~L3 각각 검색
  ['L1','L2','L3'].forEach(function(grade) {
    var query = 'subject:[브리핑] subject:' + grade + ' newer_than:1d to:luri7305@gmail.com';
    var threads = GmailApp.search(query, 0, 1);

    if (threads.length > 0) {
      var msg = threads[0].getMessages()[0];
      briefings[grade] = msg.getPlainBody();
      Logger.log('브리핑 읽기 완료: ' + grade);
    } else {
      Logger.log('브리핑 없음: ' + grade);
    }
  });

  // 하나도 없으면 전체 실패로 간주
  return Object.keys(briefings).length > 0 ? briefings : null;
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 등급에 맞는 브리핑 내용 반환
// L1 → L1 브리핑 / L3 → L3 브리핑 (상위 내용 차단)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getBriefingForGrade(briefings, grade) {
  // 본인 등급 브리핑 우선
  if (briefings[grade]) return briefings[grade];

  // 없으면 한 단계 낮은 등급으로 fallback
  var fallback = { 'L1':'L2', 'L2':'L3' };
  var next = fallback[grade];
  if (next && briefings[next]) return briefings[next];

  return briefings['L3'] || null;
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 배포 이력 Sheets에 기록
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function logDistribution(today, results) {
  try {
    var ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
    var logSheet = ss.getSheetByName('배포이력');

    // 시트 없으면 생성
    if (!logSheet) {
      logSheet = ss.insertSheet('배포이력');
      logSheet.appendRow(['날짜', '성공', '실패', '상세', '시각']);
    }

    logSheet.appendRow([
      today,
      results.success,
      results.fail,
      results.details.join(' | '),
      Utilities.formatDate(new Date(), 'Asia/Seoul', 'HH:mm:ss')
    ]);
  } catch(e) {
    Logger.log('이력 기록 실패: ' + e.message);
  }
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 테스트 발송 (본인만)
// 실제 배포 전 내용 확인용
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testSendToSelf() {
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
  var briefings = fetchBriefingsFromGmail(today);

  if (!briefings) {
    Logger.log('⚠ 브리핑 없음 — 힘쎄오에서 먼저 생성 필요');
    return;
  }

  var myEmail = Session.getActiveUser().getEmail();
  var content = briefings['L1'] || briefings['L3'] || '(내용 없음)';

  testGuardedSend_(
    myEmail,
    '[테스트] 브리핑 배포 확인 — ' + today,
    content,
    { name: CONFIG.FROM_NAME }
  );

  Logger.log('✅ 테스트 발송 완료 → ' + myEmail);
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 미제출자 재촉 발송
// Make.com 트리거 대체 또는 수동 실행
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function sendReminder() {
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');

  // 오늘 보고한 직원 목록
  var submitted = getSubmittedStaff(today);

  // 미제출자 필터
  var missing = STAFF.filter(function(s) {
    return submitted.indexOf(s.name) === -1 && s.grade !== 'L1';
  });

  if (missing.length === 0) {
    Logger.log('✅ 전원 제출 완료');
    return;
  }

  // 미제출자에게 재촉 이메일
  missing.forEach(function(staff) {
    if (!staff.email) return;
    try {
      testGuardedSend_(
        staff.email,
        '[힘쎄오] 일일보고 미제출 안내 — ' + today,
        staff.name + ' ' + (staff.dept || '') + ' 님,\n\n'
        + '오늘 일일보고가 아직 접수되지 않았습니다.\n'
        + 'Google Docs 보고서를 작성하고 제출 버튼을 눌러주세요.\n\n'
        + '감사합니다.\n더힘이앤씨 AI 힘쎄오',
        { name: CONFIG.FROM_NAME, replyTo: CONFIG.REPLY_TO }
      );
      Logger.log('재촉 발송: ' + staff.name);
    } catch(e) {
      Logger.log('재촉 실패: ' + staff.name + ' - ' + e.message);
    }
    Utilities.sleep(200);
  });

  Logger.log('재촉 발송 완료: ' + missing.length + '명');
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 오늘 보고 제출자 목록 추출
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getSubmittedStaff(today) {
  var query = 'subject:[일일보고] to:luri7305@gmail.com newer_than:1d';
  var threads = GmailApp.search(query, 0, 50);
  var submitted = [];

  threads.forEach(function(thread) {
    var msg = thread.getMessages()[0];
    var subject = msg.getSubject();
    // 제목: [일일보고] 이름_YYYYMMDD
    var match = subject.match(/\[일일보고\]\s*(.+?)_/);
    if (match && match[1]) {
      submitted.push(match[1].trim());
    }
  });

  return submitted;
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Sheets 메뉴 추가 (onOpen)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('\uD83D\uDCCA 힘쎄오 브리핑')
    .addItem('\uD83D\uDCE4 브리핑 등급별 배포', 'distributeBriefing')
    .addSeparator()
    .addItem('\uD83E\uDDEA 테스트 발송 (본인만)', 'testSendToSelf')
    .addItem('\uD83D\uDD14 미제출자 재촉', 'sendReminder')
    .addSeparator()
    .addItem('\uD83D\uDCCB 배포 이력 확인', 'viewLog')
    .addToUi();
}

function viewLog() {
  var ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  var logSheet = ss.getSheetByName('배포이력');
  if (!logSheet) {
    SpreadsheetApp.getUi().alert('배포 이력이 없습니다.');
    return;
  }
  ss.setActiveSheet(logSheet);
}
