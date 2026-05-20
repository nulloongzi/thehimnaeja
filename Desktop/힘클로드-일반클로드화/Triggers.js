// ============================================
// 운영 트리거 일괄 등록·해제·조회
// ============================================
//
// 등록 함수 (▶ 실행):
//   - installAllTriggers   : 운영 트리거 3개 일괄 등록 (기존 중복 자동 정리 후 재등록)
//   - uninstallAllTriggers : 운영 트리거 3개 일괄 삭제
//   - listAllTriggers      : 현재 등록된 트리거 목록 출력
//
// 등록 대상:
//   1. checkAndSaveToQueue       : 5분마다       (Gmail [일일보고] → 큐 시트)
//   2. triggerGenerateBriefing   : 5분마다       (08:50 이전 게이트 차단 → 08:50 첫 boundary 에 generateBriefing 본 로직 1회 실행 + alreadyDone 시트 가드로 같은 날 추가 호출 차단)
//   3. cleanupExpiredChatTurns   : 매일 03:00    (대화기록 7일 만료 row 청소)
//
// ※ 직접 generateBriefing 일일 트리거를 안 쓰는 이유:
//   GAS atHour/nearMinute 는 ±15분 윈도우라 08:35 같이 08:50 이전 발화 가능.
//   "무조건 08:50 이후" 보장 위해 5분 트리거 + 명시적 시간 게이트로 우회.
//
// ★ 주의: ▶ 실행한 사용자 계정이 trigger owner 가 됨.
//   GmailApp.search / GmailApp.sendEmail 은 owner inbox·발신만 사용.
//   2026-04-30 운영 hub 를 thehim180724@gmail.com 으로 이관:
//     - 직원 일일보고 수신 = thehim180724 inbox
//     - 일반 발송자 = thehim180724
//     - 양희승 L1 브리핑 수신은 직원목록 데이터의 luri7305@gmail.com 그대로 (코드 변경 X)
//   ★ thehim180724 계정에서 ▶ 실행할 것.

// 정리 대상 함수 — 기존 'generateBriefing' 도 포함해 이전 등록분 자동 정리
var TRIGGER_FUNCTIONS = ['checkAndSaveToQueue', 'generateBriefing', 'triggerGenerateBriefing', 'cleanupExpiredChatTurns'];

// 08:50 이전 발화는 차단하고, 08:50 이후 첫 5분 boundary 에서만 generateBriefing 본 로직을 호출하는 게이트
function triggerGenerateBriefing() {
  var now = new Date();
  var h = now.getHours(), m = now.getMinutes();
  if (h < 8 || (h === 8 && m < 50)) {
    Logger.log('[gate] ' + h + ':' + (m < 10 ? '0' + m : m) + ' — 08:50 이전이라 skip');
    return;
  }
  generateBriefing();
}

function installAllTriggers() {
  // 1. 기존 동일 함수 트리거 모두 삭제 (중복 방지)
  uninstallAllTriggers();

  // 2. 신규 등록
  ScriptApp.newTrigger('checkAndSaveToQueue')
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log('✅ checkAndSaveToQueue : 5분마다');

  ScriptApp.newTrigger('triggerGenerateBriefing')
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log('✅ triggerGenerateBriefing : 5분마다 (08:50 게이트 + alreadyDone 가드 = 그 날 1회)');

  ScriptApp.newTrigger('cleanupExpiredChatTurns')
    .timeBased()
    .everyDays(1)
    .atHour(3)
    .create();
  Logger.log('✅ cleanupExpiredChatTurns : 매일 03:00');

  var owner = '';
  try { owner = Session.getActiveUser().getEmail(); } catch(e) { owner = '(권한 부족으로 owner 표시 불가)'; }
  Logger.log('=== 트리거 3개 등록 완료. owner: ' + owner + ' ===');

  listAllTriggers();
}

function uninstallAllTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    var t = triggers[i];
    if (TRIGGER_FUNCTIONS.indexOf(t.getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(t);
      removed++;
      Logger.log('🗑 삭제: ' + t.getHandlerFunction() + ' (id=' + t.getUniqueId() + ')');
    }
  }
  Logger.log('=== ' + removed + '개 트리거 삭제 완료 ===');
}

function listAllTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  var owner = '';
  try { owner = Session.getActiveUser().getEmail(); } catch(e) { owner = '(unknown)'; }

  Logger.log('=== 현재 GAS 트리거 ' + triggers.length + '개 (조회 계정=' + owner + ') ===');
  for (var i = 0; i < triggers.length; i++) {
    var t = triggers[i];
    Logger.log((i+1) + '. ' + t.getHandlerFunction() + ' [' + t.getEventType() + '] id=' + t.getUniqueId());
  }
}
