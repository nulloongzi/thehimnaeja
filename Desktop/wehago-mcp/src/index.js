import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ProxyAgent } from "undici";
import { z } from "zod";
import { randomUUID } from "node:crypto";

const BASE_URL = process.env.WEHAGO_BASE_URL || "https://gwapi.weharang.com:443";
const API_KEY = process.env.WEHAGO_API_KEY || "";
const DEFAULT_EMP_NO = process.env.WEHAGO_DEFAULT_EMP_NO || "";
// 위하랑 일정 폴더 ID는 거의 변하지 않는데 aclfolder 조회는 1일 1회로 제한된다.
// 한 번 받아 이 env에 박아두면 일정 조회에서 aclfolder를 다시 부를 필요가 없다.
const SCHEDULE_FOLDER_IDS = process.env.WEHAGO_SCHEDULE_FOLDER_IDS || "";

// 위하랑은 등록된 고정 IP만 허용. Railway 무료는 송신 IP가 동적이라,
// 고정 IP를 가진 VM의 포워드 프록시를 경유시켜 그 IP를 위하랑에 화이트리스트 등록한다.
//   WEHAGO_HTTP_PROXY=http://user:pass@VM고정IP:8888
const PROXY_URL = process.env.WEHAGO_HTTP_PROXY || "";
const proxyDispatcher = PROXY_URL ? makeProxyDispatcher(PROXY_URL) : undefined;

function makeProxyDispatcher(proxyUrl) {
  const u = new URL(proxyUrl);
  const opts = { uri: `${u.protocol}//${u.host}` };
  if (u.username || u.password) {
    const creds = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
    opts.token = `Basic ${Buffer.from(creds).toString("base64")}`;
  }
  return new ProxyAgent(opts);
}

console.log(`[wehago-mcp] BASE_URL=${BASE_URL} apiKey=${API_KEY ? "set" : "MISSING"} defaultEmpNo=${DEFAULT_EMP_NO || "none"} proxy=${PROXY_URL ? "set" : "none"} scheduleFolders=${SCHEDULE_FOLDER_IDS ? "set" : "none"}`);

// 위하랑 인증 헤더. 발급 키가 'Bearer' 접두사를 요구하면 아래 한 줄만 교체.
//   const authHeader = `Bearer ${API_KEY}`;
const authHeader = API_KEY;

async function callWehago(method, path, query) {
  const url = new URL(BASE_URL + path);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  console.log(`[callWehago] ${method} ${url.pathname}${url.search}`);
  try {
    const res = await fetch(url, { method, headers: { Authorization: authHeader }, dispatcher: proxyDispatcher });
    const text = await res.text();
    console.log(`[callWehago] HTTP ${res.status} len=${text.length}`);
    try {
      return JSON.parse(text);
    } catch {
      return { _httpStatus: res.status, _raw: text.slice(0, 500) };
    }
  } catch (err) {
    const c = err.cause;
    console.error("[callWehago] ERROR:", err.message, "| cause:", c?.code || c?.message || c, "| inner:", c?.cause?.code || c?.cause?.message);
    throw err;
  }
}

// empNo 미지정 시 env 폴백, 둘 다 없으면 에러
function resolveEmpNo(empNo) {
  const v = empNo || DEFAULT_EMP_NO;
  if (!v) throw new Error("empNo가 필요합니다. 도구 파라미터로 전달하거나 WEHAGO_DEFAULT_EMP_NO 환경변수를 설정하세요.");
  return v;
}

// 위하랑 aclfolder(일정 폴더 목록)는 1일 1회 + 실패해도 차감되는 운영 제한이 있다.
// 성공 결과만 24h 캐시하고, 한 번 호출한 뒤(성공 캐시 없을 때)에는 쿨다운으로 재호출을
// 막아 쿼터 낭비를 방지한다. force=true면 캐시/쿨다운을 무시하고 실제 호출(쿼터 소모).
const ACL_TTL_MS = 24 * 60 * 60 * 1000;
const aclCache = new Map();   // emp -> { data, at }
const aclAttempt = new Map(); // emp -> at (마지막 실제 호출 시각)

async function getAclFolder(emp, { allowFetch = false, force = false } = {}) {
  const hit = aclCache.get(emp);
  if (!force && hit && Date.now() - hit.at < ACL_TTL_MS) return { data: hit.data, source: "cache" };
  if (!allowFetch && !force) return { data: null, source: "none" };
  const last = aclAttempt.get(emp);
  if (!force && last && Date.now() - last < ACL_TTL_MS) return { data: null, source: "cooldown" };
  aclAttempt.set(emp, Date.now());
  const data = await callWehago("GET", "/api/v1/schedule/aclfolder", { empNo: emp });
  if (data && data.status !== "FAIL") aclCache.set(emp, { data, at: Date.now() }); // 실패 응답은 캐시 안 함
  return { data, source: "live" };
}

// aclfolder 응답에서 folderID 목록을 콤마 문자열로 추출 (read 권한 우선, 없으면 view)
function pickFolderIds(acl) {
  const pick = (acl?.read?.length ? acl.read : acl?.view) || [];
  return pick.map((f) => f.folderID).filter(Boolean).join(",");
}

// 'yyyy-MM-dd'만 오면 위하랑이 요구하는 'yyyy-MM-dd HH:mm'으로 보정
function normalizeDate(value, fallbackTime) {
  if (!value) return value;
  return /\d{2}:\d{2}/.test(value) ? value : `${value} ${fallbackTime}`;
}

function asText(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function buildServer() {
  const server = new McpServer({ name: "wehago-mcp", version: "1.0.0" });

  server.tool(
    "wehago_schedule_folders",
    "위하랑 일정 폴더 ID 목록 조회 (GET /schedule/aclfolder). ⚠️ 위하랑이 이 API를 1일 1회로 제한하고 실패해도 차감하므로 서버가 결과를 24h 캐시한다. 폴더 ID는 거의 안 변하니 한 번 받아 WEHAGO_SCHEDULE_FOLDER_IDS 환경변수에 박아두는 것을 권장. 재호출은 캐시를 반환하며, 강제 갱신은 force=Y (쿼터 1회 소모).",
    {
      empNo: z.string().optional().describe("사용자 사번 (생략 시 서버 기본 사번)"),
      force: z.enum(["Y", "N"]).optional().describe("Y면 캐시/쿨다운 무시하고 실제 호출 (1일 1회 쿼터 소모). 기본 N"),
    },
    async ({ empNo, force }) => {
      const emp = resolveEmpNo(empNo);
      const r = await getAclFolder(emp, { allowFetch: true, force: force === "Y" });
      if (r.source === "cooldown") {
        return asText({
          error: "오늘 이미 aclfolder를 호출했고 캐시된 성공 결과가 없습니다 (1일 1회 제한, 실패도 차감). force=Y로 강제 호출하거나 내일 다시 시도하세요.",
          source: r.source,
        });
      }
      return asText({ source: r.source, folderIDs: pickFolderIds(r.data), data: r.data });
    }
  );

  server.tool(
    "wehago_list_schedule",
    "위하랑 사용자 일정 목록 조회. folderIDs 우선순위: 인자 → WEHAGO_SCHEDULE_FOLDER_IDS env → 캐시. aclfolder는 1일 1회 제한이라 기본적으로 자동 호출하지 않음(꼭 필요하면 autoResolveFolders=Y). 날짜는 'yyyy-MM-dd' 또는 'yyyy-MM-dd HH:mm'.",
    {
      empNo:           z.string().optional().describe("사용자 사번 (생략 시 서버 기본 사번)"),
      startDate:       z.string().describe("조회 시작일 (yyyy-MM-dd 또는 yyyy-MM-dd HH:mm)"),
      endDate:         z.string().describe("조회 종료일 (yyyy-MM-dd 또는 yyyy-MM-dd HH:mm)"),
      folderIDs:       z.string().optional().describe("일정 폴더 ID 목록(콤마 구분). 생략 시 env(WEHAGO_SCHEDULE_FOLDER_IDS)→캐시 순으로 사용"),
      isShareCheck:    z.enum(["Y", "N"]).optional().describe("공유일정 포함 여부 (기본 N)"),
      importanceState: z.enum(["Y", "N"]).optional().describe("중요일정만 조회 (기본 N)"),
      hasAnniversary:  z.enum(["Y", "N"]).optional().describe("기념일 포함 여부 (기본 N)"),
      autoResolveFolders: z.enum(["Y", "N"]).optional().describe("folderIDs/env/캐시 모두 없을 때 aclfolder를 자동 호출할지 (1일 1회 쿼터 소모). 기본 N"),
    },
    async ({ empNo, startDate, endDate, folderIDs, isShareCheck, importanceState, hasAnniversary, autoResolveFolders }) => {
      const emp = resolveEmpNo(empNo);

      let folders = folderIDs || SCHEDULE_FOLDER_IDS;
      if (!folders) {
        // env에도 없으면 캐시 확인. aclfolder 자동 호출은 옵트인(autoResolveFolders=Y)일 때만 — 1일 1회 쿼터 보호.
        const acl = await getAclFolder(emp, { allowFetch: autoResolveFolders === "Y" });
        folders = pickFolderIds(acl.data);
        if (!folders) {
          return asText({
            error: "folderIDs가 없습니다. WEHAGO_SCHEDULE_FOLDER_IDS 환경변수를 설정하거나, folderIDs를 직접 넘기거나, wehago_schedule_folders를 1회 실행해 폴더 ID를 확보하세요. (aclfolder는 1일 1회 제한이라 자동 호출하지 않습니다. 꼭 지금 받아야 하면 autoResolveFolders=Y)",
            source: acl.source,
          });
        }
      }

      const data = await callWehago("GET", "/api/v1/schedule/list", {
        empNo: emp,
        folderIDs: folders,
        startDate: normalizeDate(startDate, "00:00"),
        endDate: normalizeDate(endDate, "23:59"),
        isShareCheck,
        importanceState,
        hasAnniversary,
      });
      return asText(data);
    }
  );

  server.tool(
    "wehago_view_schedule",
    "위하랑 일정 상세 조회. wehago_list_schedule 결과의 eventId·dateId·folderId를 사용.",
    {
      empNo:       z.string().optional().describe("사용자 사번 (생략 시 서버 기본 사번)"),
      eventId:     z.string().describe("일정 ID"),
      dateId:      z.string().describe("날짜 ID"),
      folderId:    z.string().describe("폴더 ID"),
      isRepeat:    z.enum(["Y", "N"]).optional().describe("반복 여부 (기본 N)"),
      isRepeatAll: z.enum(["Y", "N"]).optional().describe("반복 전체 여부 (기본 N)"),
    },
    async ({ empNo, eventId, dateId, folderId, isRepeat, isRepeatAll }) => {
      const data = await callWehago("GET", "/api/v1/schedule/view", {
        empNo: resolveEmpNo(empNo),
        eventId,
        dateId,
        folderId,
        isRepeat: isRepeat || "N",
        isRepeatAll: isRepeatAll || "N",
      });
      return asText(data);
    }
  );

  server.tool(
    "wehago_list_mail",
    "위하랑 메일 목록 조회. 기본은 받은메일함(INBOX) 최근 7일 20건. contentViewYn=Y면 본문 포함.",
    {
      empNo:         z.string().optional().describe("사용자 사번 (생략 시 서버 기본 사번)"),
      mailBox:       z.string().optional().describe("사서함 (ALL:전체, INBOX:받은메일함 — 기본 INBOX)"),
      type:          z.enum(["ALL", "NSL", "URG"]).optional().describe("타입 (ALL:전체, NSL:안읽음, URG:긴급 — 기본 ALL)"),
      isToYn:        z.enum(["Y", "N"]).optional().describe("to메일 여부 (기본 N)"),
      viewNum:       z.string().optional().describe("조회 개수 (기본 20)"),
      viewDay:       z.string().optional().describe("조회 기간(일) (기본 7)"),
      childFolYn:    z.enum(["Y", "N"]).optional().describe("하위폴더 포함 (기본 N)"),
      contentViewYn: z.enum(["Y", "N"]).optional().describe("본문 포함 (기본 N)"),
    },
    async ({ empNo, mailBox, type, isToYn, viewNum, viewDay, childFolYn, contentViewYn }) => {
      const data = await callWehago("GET", "/api/v1/mail/list", {
        empNo: resolveEmpNo(empNo),
        mailBox: mailBox || "INBOX",
        type: type || "ALL",
        isToYn: isToYn || "N",
        viewNum: viewNum || "20",
        viewDay: viewDay || "7",
        childFolYn: childFolYn || "N",
        contentViewYn: contentViewYn || "N",
      });
      return asText(data);
    }
  );

  server.tool(
    "wehago_view_mail",
    "위하랑 메일 상세 조회. wehago_list_mail 결과의 사서함(mailBox)과 UID를 사용.",
    {
      empNo:   z.string().optional().describe("사용자 사번 (생략 시 서버 기본 사번)"),
      mailBox: z.string().describe("폴더(사서함)"),
      uid:     z.string().describe("메일 UID"),
    },
    async ({ empNo, mailBox, uid }) => {
      const data = await callWehago("GET", "/api/v1/mail/view", {
        empNo: resolveEmpNo(empNo),
        mailBox,
        uid,
      });
      return asText(data);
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

// 헬스체크 (Railway healthcheck + 브라우저 확인용)
app.get("/", (_req, res) => {
  res.json({ ok: true, service: "wehago-mcp", apiKey: API_KEY ? "set" : "missing" });
});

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
app.listen(PORT, () => console.log(`wehago-mcp on :${PORT}`));
