var SHEETS_ID = '1FUsy2EzmlahpbND9IBYhr2CS0c0I5mitp-R8xLVFURY';

function checkAndSaveToQueue() {
  var ss = SpreadsheetApp.openById(SHEETS_ID);
  var queue = ss.getSheetByName('큐');
  if (!queue) {
    queue = ss.insertSheet('큐');
    queue.appendRow(['메시지ID', '수신시각', '이름', '직급', '부서', '등급', '날짜', 'JSON내용', '처리여부']);
  }
  var threads = GmailApp.search('subject:[일일보고] to:thehim180724@gmail.com newer_than:28d', 0, 500);
  var lastRow = queue.getLastRow();
  var existingIds = [];
  if (lastRow > 1) {
    var data = queue.getRange(2, 1, lastRow - 1, 1).getValues();
    existingIds = data.map(function(r) { return r[0]; });
  }
  var count = 0;
  threads.forEach(function(thread) {
    var msg = thread.getMessages()[0];
    var msgId = msg.getId();
    if (existingIds.indexOf(msgId) !== -1) return;
    var body = msg.getPlainBody().trim();
    var receivedAt = Utilities.formatDate(msg.getDate(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
    var jsonData;
    try { jsonData = JSON.parse(body); }
    catch(e) { jsonData = {name:'', role:'', dept:'', grade:'', date:''}; }
    queue.appendRow([
      msgId,
      receivedAt,
      jsonData.name || '',
      jsonData.role || '',
      jsonData.dept || '',
      jsonData.grade || '',
      jsonData.date || '',
      body,
      '미처리'
    ]);
    existingIds.push(msgId);
    count++;
  });
  Logger.log('새로 저장된 보고: ' + count + '건');
}