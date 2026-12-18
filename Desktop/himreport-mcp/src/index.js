import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";

const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL ||
  "https://script.google.com/macros/s/AKfycbxz2Am_ilDq_qv2N76Ca1QGC8s-NUd8LsTGILT4IwRim7ffsgRP_give7PCsuxpxU8P/exec";
const TOKEN = process.env.TOKEN;
if (!TOKEN) {
  console.error("[himreport-mcp] TOKEN 환경변수가 설정되지 않았습니다. TOKEN 환경변수를 설정한 뒤 다시 실행하세요.");
  process.exit(1);
}
const MODE = APPS_SCRIPT_URL.includes("AKfycbzmZxOy") ? "PROD" : "DEV";
console.log(`[himreport-mcp] MODE=${MODE} URL=${APPS_SCRIPT_URL.slice(0,80)}...`);

async function callAppsScript(payload) {
  console.log("[callAppsScript] action:", payload.action, "email:", payload.email || "");
  try {
    const res = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "follow",
    });
    console.log("[callAppsScript] HTTP status:", res.status, "url:", res.url);
    const text = await res.text();
    console.log("[callAppsScript] response:", text.substring(0, 300));
    return JSON.parse(text);
  } catch (err) {
    console.error("[callAppsScript] ERROR:", err.message);
    throw err;
  }
}

function buildServer() {
  const server = new McpServer({ name: "himreport-mcp", version: "1.0.0" });

  server.tool(
    "get_context",
    "힘클로드 공통 기반지식 조회 — 직원정보·프로젝트 목록·최근 28일 보고·오늘 일정",
    { email: z.string().describe("직원 이메일") },
    async ({ email }) => {
      const data = await callAppsScript({ token: TOKEN, action: "get_context", email });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "get_personal",
    "개인 사전 조회 — 사용자(email)별 별칭·인물·메모·일정 누적본. 응답: { ok, personal: { alias[], person[], memo[], schedule[], other[] } }. 보고 모드 진입 시 1회 호출 권장.",
    { email: z.string().describe("직원 이메일") },
    async ({ email }) => {
      const data = await callAppsScript({ token: TOKEN, action: "get_personal", email });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "remember",
    "개인 사전에 항목 저장. 같은 (email, category, key) 있으면 값 업데이트, 완전 동일하면 스킵.",
    {
      email:    z.string().describe("직원 이메일"),
      category: z.enum(["alias", "person", "memo", "schedule"]).describe("alias=프로젝트 별칭, person=인물 정보, memo=프로젝트 진행/이슈, schedule=일정·약속"),
      key:      z.string().describe("검색 키 (예: '용산', '양 대표님')"),
      value:    z.string().describe("매핑 값 (예: '25-U09 용산전자상가...', '양희승 대표')"),
      source:   z.string().optional().describe("출처 라벨 (기본 'mcp')"),
    },
    async (params) => {
      const data = await callAppsScript({ token: TOKEN, action: "remember", ...params });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "load_briefings",
    "일일 업무보고 아카이브 검색 — 기간·키워드로 본인 등급에서 접근 가능한 보고서 가져옴. 응답에 `_too_many:true`면 30건 초과로 범위 좁힘 필요, `_too_large:true`면 본문 240KB 초과, `_upper_grade_exists:true`면 상위 등급에 추가 자료 있음 안내. 키워드 없으면 기간 전체. 30일 초과 + 키워드 없는 요청은 거의 거절됨.",
    {
      email:   z.string().describe("직원 이메일 (등급 확인용)"),
      from:    z.string().describe("YYYY-MM-DD 시작일"),
      to:      z.string().describe("YYYY-MM-DD 종료일 (from과 같거나 이후)"),
      keyword: z.string().optional().describe("선택적 키워드 필터 (예: '25-U09', '협의체')"),
    },
    async ({ email, from, to, keyword }) => {
      const data = await callAppsScript({
        token: TOKEN,
        action: "load_briefings",
        email, from, to,
        keyword: keyword || ""
      });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "send_daily_report",
    "일일보고 최종 발송 (Google Drive 저장 + Gmail 발송)",
    {
      name:    z.string().describe("보고자 이름"),
      role:    z.string().describe("직책"),
      dept:    z.string().describe("부서"),
      grade:   z.string().describe("등급 (L1~L4)"),
      date:    z.string().describe("날짜 yyyy-MM-dd"),
      to:      z.string().describe("수신 이메일"),
      cc:      z.string().optional().describe("참조 이메일"),
      subject: z.string().describe("이메일 제목"),
      raw:     z.string().describe("원문"),
      structured: z.object({
        pj:       z.string(),
        meeting:  z.string(),
        issue:    z.string(),
        dir:      z.string(),
        schedule: z.string(),
      }).describe("보고 5개 필드 — pj·meeting·issue·dir·schedule"),
    },
    async (params) => {
      const data = await callAppsScript({ token: TOKEN, action: "send_daily_report", ...params });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  return server;
}

// 세션별 transport 보관
const sessions = new Map();

const app = express();
app.use(express.json());
app.use((_req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, mcp-session-id");
  next();
});
app.options("*", (_req, res) => res.sendStatus(204));

async function getOrCreateTransport(req) {
  const sid = req.headers["mcp-session-id"];
  if (sid && sessions.has(sid)) return sessions.get(sid);

  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => sessions.set(id, transport),
  });
  await server.connect(transport);
  return transport;
}

app.post("/mcp", async (req, res) => {
  const sid = req.headers["mcp-session-id"];
  const method = req.body?.method;
  console.log(`[POST /mcp] method=${method} sid=${sid || "none"} sessions=${sessions.size}`);

  try {
    // 세션이 있는데 서버에 없으면 (재배포 후 만료) → 404로 재초기화 유도
    if (sid && !sessions.has(sid) && method !== "initialize") {
      console.log("[POST /mcp] session expired, returning 404");
      return res.status(404).json({ error: "Session expired. Re-initialize." });
    }
    const t = await getOrCreateTransport(req);
    await t.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[POST /mcp] error:", err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.get("/mcp", async (req, res) => {
  const t = sessions.get(req.headers["mcp-session-id"]);
  if (!t) return res.status(400).json({ error: "unknown session" });
  try {
    await t.handleRequest(req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.delete("/mcp", async (req, res) => {
  const sid = req.headers["mcp-session-id"];
  if (sessions.has(sid)) {
    await sessions.get(sid).close();
    sessions.delete(sid);
  }
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`himreport-mcp on :${PORT}`));
