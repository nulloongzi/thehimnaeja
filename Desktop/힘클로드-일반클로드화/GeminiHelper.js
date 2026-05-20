const GEMINI_API_KEY = "AIzaSyCWzvjjVcpCuwY4sYu-KcAoYxIgkPf6b7Y";

function batchAskGemini() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getActiveSheet();
  
  // A2부터 A열의 마지막 데이터까지 가져옵니다 (A1은 제목줄로 비워두세요)
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    SpreadsheetApp.getUi().alert("A2 셀부터 질문을 입력해주세요!");
    return;
  }
  
  const range = sheet.getRange(2, 1, lastRow - 1, 1); // A2부터 데이터 끝까지
  const prompts = range.getValues();
  
  // 결과를 담을 배열
  const results = [];

  // 하나씩 Gemini에게 물어봅니다
  for (let i = 0; i < prompts.length; i++) {
    const prompt = prompts[i][0];
    if (!prompt) {
      results.push(["질문 없음"]);
      continue;
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_API_KEY}`;
    const payload = { "contents": [{ "parts": [{ "text": prompt }] }] };
    const options = {
      "method": "post",
      "contentType": "application/json",
      "payload": JSON.stringify(payload),
      "muteHttpExceptions": true
    };

    try {
      const response = UrlFetchApp.fetch(url, options);
      const json = JSON.parse(response.getContentText());
      const answer = json.candidates[0].content.parts[0].text;
      results.push([answer]);
    } catch (e) {
      results.push(["에러 발생"]);
    }
  }

  // B2부터 답변을 한꺼번에 채워넣습니다
  sheet.getRange(2, 2, results.length, 1).setValues(results);
  SpreadsheetApp.getUi().alert("모든 업무 처리가 완료되었습니다!");
}