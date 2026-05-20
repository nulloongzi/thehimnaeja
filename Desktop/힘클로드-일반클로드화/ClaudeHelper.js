function sendDraftToJsonGate() {
  var drafts = GmailApp.getDraftMessages();
  if (drafts.length === 0) {
    Logger.log("❌ 임시보관함에 Draft 없음");
    return;
  }

  var latest = drafts[0];
  var body = latest.getPlainBody();
  Logger.log("📨 Draft 내용 읽음");

  var systemPrompt = "당신은 업무 분석 AI입니다. 반드시 JSON으로만 응답하세요. 형식: {\"pj\":\"프로젝트\",\"dir\":\"지시\",\"meeting\":\"미팅\",\"issue\":\"이슈\",\"schedule\":\"일정\"}";
  var aiResponse = callClaudeV4_Final(body, systemPrompt);
  var cleaned = aiResponse.replace(/```json\n?|\n?```/g, "").trim();
  var jsonData = JSON.parse(cleaned);
  jsonData.author = "박제형";
  jsonData.date = new Date().toLocaleString();

  var payload = JSON.stringify(jsonData, null, 2);
  var subject = "[JSON_GATE][" + (jsonData.pj || "일반") + "] 박제형_" + Utilities.formatDate(new Date(), "GMT+9", "yyyyMMdd");

  testGuardedSend_("luri7305@gmail.com", subject, payload);
  Logger.log("✅ 성공! HIMCEO_DATA로 발송 완료");

  latest.moveToTrash();
}

function callClaudeV4_Final(prompt, systemPrompt) {
  var apiKey = PropertiesService.getScriptProperties().getProperty("CLAUDE_KEY");
  if (!apiKey) throw new Error("API 키 없음");

  var url = "https://api.anthropic.com/v1/messages";
  var payload = {
    "model": "claude-haiku-4-5-20251001",
    "max_tokens": 1024,
    "system": systemPrompt,
    "messages": [{"role": "user", "content": prompt}]
  };

  var options = {
    "method": "post",
    "contentType": "application/json",
    "headers": {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    "payload": JSON.stringify(payload),
    "muteHttpExceptions": true
  };

  var response = UrlFetchApp.fetch(url, options);
  var json = JSON.parse(response.getContentText());
  if (json.error) throw new Error(json.error.message);
  return json.content[0].text;
}