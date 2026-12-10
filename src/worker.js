// 와치메이트 웹 화면의 서버.
// 하는 일은 셋뿐이다. (1) 빌더에 배포한 에이전트를 API 키를 숨긴 채 부른다.
// (2) 가족 확인 링크의 요청과 답을 기억한다. (3) 호출 횟수를 제한한다.
// 시간 계산과 상태 판정은 여기서 하지 않는다. 전부 에이전트가 한다.
import { DurableObject } from "cloudflare:workers";
import { parseAnswer, isTimetable } from "../public/parse.js";

const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 기록은 7일 뒤 지운다
const MAX_TEXT = 2000; // 부모가 넣는 글 길이
const MAX_BODY = 20000; // 요청 본문 바이트
const MAX_NOTE = 80; // 가족이 남기는 말 길이
const MAX_NAME = 12; // 호칭 길이
const MAX_REQUESTS = 12; // 일정 하나에 만들 수 있는 확인 링크 수
const MAX_CALLS_PER_PLAN = 15; // 일정 하나가 에이전트를 부를 수 있는 횟수
const MAX_ANSWER = 6000; // 에이전트 답 길이. 이보다 길면 정상 답이 아니다
const ATTEMPT_TIMEOUT_MS = 50 * 1000; // 에이전트 호출 한 번을 기다리는 시간
const RETRY_UNTIL_MS = 60 * 1000; // 첫 호출부터 이 시간이 지나면 다시 부르지 않는다
const RUN_STALE_MS = 150 * 1000; // 이보다 오래 "계산 중"이면 끊긴 것으로 본다. 호출이 가장 오래 걸려도(약 105초) 이보다 짧다
const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX = 30; // 같은 곳에서 10분 동안 부를 수 있는 횟수(통신사 공용 주소를 여럿이 같이 쓰는 경우를 고려)
const IP_DAY_MAX = 60; // 같은 곳에서 하루 동안 부를 수 있는 횟수. 한 곳이 하루 상한을 혼자 다 쓰지 못하게 한다
const MINUTE_MAX = 30; // 1분 동안 전체가 부를 수 있는 횟수. 분이 바뀌는 앞뒤를 합쳐도 키 하나당 1분 70건 한도보다 낮다
const BUSY = "새 작업 공간을 만들 수 없습니다"; // 세션 한도에 걸리면 200으로 오는 문구
const DAY_FULL = { 월: "월요일", 화: "화요일", 수: "수요일", 목: "목요일", 금: "금요일", 토: "토요일", 일: "일요일" };

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
const fail = (status, code, message) => json({ error: { code, message } }, status);

// 화면에 그대로 보일 한 줄짜리 글: 제어 문자와 줄바꿈을 없애고 길이를 자른다
function oneLine(value, max) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// 가족 답을 에이전트가 읽을 문장으로 바꾼다. 지시문의 규칙 5("본인 말로 확정이라고 적으면 확정")와
// 규칙 1(거절은 불가)에 맞춘 표현이다. 가족이 남긴 말이 있으면 확정이라고 단정하지 않고 그 말을 그대로 넘겨
// 에이전트가 맡을 수 있는 시간을 판단하게 한다. 남긴 말에서 큰따옴표는 빼서 인용 밖으로 나오지 못하게 한다.
function updateLine(u) {
  const when = `${u.day ? DAY_FULL[u.day] + " " : ""}${u.start}-${u.end}`;
  const note = u.note ? u.note.replace(/["“”]/g, "'") : "";
  if (u.answer === "yes") {
    return note
      ? `- ${u.to}: ${when} 부탁에 확인 링크에서 맡겠다고 답하면서 "${note}"라고 남겼어. 이 답은 내가 확인했어. 남긴 말대로 맡을 수 있는 시간만 확정이고, ${u.to}는 그 밖의 시간은 못 맡아.`
      : `- ${u.to} ${when} 확정. 확인 링크에서 맡겠다고 답했고 내가 확인했어.`;
  }
  return `- ${u.to}: ${when}은 못 맡는다고 답했어.${note ? ` 남긴 말: "${note}"` : ""}`;
}

export function composeText(base, updates) {
  if (!updates.length) return base;
  return [
    base,
    "",
    "아래는 그 뒤에 가족 확인 링크로 받은 최신 답이야. 같은 사람의 같은 시간에 대해 위 내용과 다르면 아래를 따라 줘.",
    ...updates.map(updateLine),
  ].join("\n");
}

// 에이전트를 부른다. take()는 HTTP 시도 한 번마다 호출 예산을 하나 쓴다(재시도도 센다).
async function callAgent(env, text, take) {
  const base = env.AGENT_URL.replace(/\/+$/, "");
  const url = base.endsWith("/agent/v1/run") ? base : base + "/agent/v1/run";
  const body = JSON.stringify({ input_value: text, input_type: "chat", output_type: "chat" });
  const started = Date.now();
  let last = "agent failed";
  // 플랫폼이 바로 돌려준 일시 오류(429, 5xx, 세션 한도 문구)만 잠깐 쉬고 두 번까지 다시 부른다
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) {
      if (Date.now() - started > RETRY_UNTIL_MS) break;
      await new Promise((r) => setTimeout(r, 2500 * attempt));
    }
    const pass = await take();
    if (!pass.ok) return { denied: pass.reason };
    let response;
    let data = null;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "x-api-key": env.AGENT_KEY, "content-type": "application/json" },
        body,
        redirect: "manual", // 다른 주소로 넘기는 응답에 키가 따라가지 않게 한다
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      if (response.ok) data = await response.json().catch(() => null);
    } catch (error) {
      // 시간 초과나 끊긴 연결은 에이전트가 요청을 받았는지 알 수 없어서 다시 보내지 않는다(같은 계산을 두 번 시키지 않는다)
      return { failed: `agent network ${error?.name || ""}` };
    }
    if (response.status === 429 || response.status >= 500) {
      last = `agent ${response.status}`;
      continue;
    }
    if (!response.ok) return { failed: `agent ${response.status}` };
    const answer = data?.outputs?.[0]?.outputs?.[0]?.results?.message?.text;
    if (typeof answer !== "string" || !answer.trim()) {
      last = "agent empty";
      continue;
    }
    if (answer.includes(BUSY)) {
      last = "agent busy";
      continue;
    }
    if (answer.length > MAX_ANSWER) return { failed: "agent too long" };
    return { answer: answer.trim() };
  }
  return { failed: last };
}

// 일정 하나. 주소에 들어가는 id로 찾고, 부모만 아는 owner 값이 있어야 읽고 고칠 수 있다.
export class Plan extends DurableObject {
  async load() {
    const plan = (await this.ctx.storage.get("plan")) || null;
    if (plan && Date.now() > plan.createdAt + TTL_MS) {
      // 알람이 늦더라도 7일이 지난 기록은 읽히지 않게 한다
      await this.ctx.storage.deleteAll();
      return null;
    }
    return plan;
  }

  async save(plan) {
    await this.ctx.storage.put("plan", plan);
  }

  view(plan) {
    return {
      text: plan.base,
      answer: plan.answer,
      answeredAt: plan.answeredAt,
      expiresAt: plan.createdAt + TTL_MS,
      requests: plan.requests.map(({ rid, day, start, end, to, message, createdAt, response, applied }) => ({
        rid, day, start, end, to, message, createdAt, response, applied,
      })),
    };
  }

  // 만들기 시작. 같은 id로 다시 오면(연결이 끊겨 다시 누른 경우) 새로 부르지 않고 지금 상태를 알려 준다.
  async begin(owner, text) {
    const now = Date.now();
    const plan = await this.load();
    if (plan) {
      if (plan.owner !== owner) return { state: "taken" };
      if (plan.state === "ready") return { state: "ready", view: this.view(plan) };
      if (plan.state === "running" && now - plan.startedAt < RUN_STALE_MS) return { state: "running" };
      if (plan.calls >= MAX_CALLS_PER_PLAN) return { state: "capped" };
      plan.state = "running";
      plan.startedAt = now;
      plan.op = randomId(6);
      plan.base = text;
      plan.calls += 1;
      await this.save(plan);
      return { state: "new", op: plan.op };
    }
    const op = randomId(6);
    await this.ctx.storage.setAlarm(now + TTL_MS);
    await this.save({ owner, base: text, state: "running", startedAt: now, op, updates: [], requests: [], answer: "", answeredAt: 0, createdAt: now, calls: 1, applying: null });
    return { state: "new", op };
  }

  // 만들기 끝. 이 실행(op)이 지금도 진행 중인 그 실행일 때만 결과를 적는다.
  // 늦게 끝난 옛 실행이 새 결과를 덮어쓰지 못한다. 상한에 걸려 부르지도 못한 일정(drop)은 남기지 않는다.
  async finishCreate(owner, op, answer, drop) {
    const plan = await this.load();
    if (!plan || plan.owner !== owner || plan.op !== op || plan.state !== "running") return null;
    if (!answer && drop) {
      await this.ctx.storage.deleteAll();
      return null;
    }
    plan.state = answer ? "ready" : "failed";
    plan.answer = answer || "";
    plan.answeredAt = Date.now();
    await this.save(plan);
    return answer ? this.view(plan) : null;
  }

  async read(owner) {
    const plan = await this.load();
    if (!plan || plan.owner !== owner) return { state: "none" };
    if (plan.state === "ready") return { state: "ready", view: this.view(plan) };
    if (plan.state === "running" && Date.now() - plan.startedAt < RUN_STALE_MS) return { state: "running" };
    return { state: "failed" };
  }

  // 확인 링크 만들기. 문장·요일·시간은 화면이 보낸 값이 아니라 저장해 둔 에이전트의 답에서 꺼낸다.
  // version은 부모 화면이 보고 있던 시간표의 시각이다. 그사이 시간표가 바뀌었으면 부탁 번호가 다른 부탁을 가리킬 수 있어 거절한다.
  async addRequest(owner, index, name, version) {
    const plan = await this.load();
    if (!plan || plan.owner !== owner || plan.state !== "ready") return { error: "not_found" };
    if (version !== plan.answeredAt) return { error: "changed" };
    const ask = parseAnswer(plan.answer).asks[index];
    if (!ask || !ask.linkable) return { error: "bad_ask" };
    const to = oneLine(ask.to || name, MAX_NAME);
    if (!to) return { error: "no_name" };
    const same = plan.requests.find((r) => r.day === ask.day && r.start === ask.start && r.end === ask.end && r.to === to && !r.applied);
    if (same) return { rid: same.rid };
    if (plan.requests.length >= MAX_REQUESTS) return { error: "too_many" };
    const rid = randomId(9);
    plan.requests.push({ rid, day: ask.day, start: ask.start, end: ask.end, to, message: oneLine(ask.message, 200), createdAt: Date.now(), response: null, applied: false });
    await this.save(plan);
    return { rid };
  }

  async familyRead(rid) {
    const plan = await this.load();
    const r = plan?.requests.find((x) => x.rid === rid);
    if (!r) return null;
    // 가족 화면에 필요한 것만 준다. 전에 남긴 말은 내용 없이 있었는지만 알려 준다.
    return { day: r.day, start: r.start, end: r.end, to: r.to, message: r.message, answer: r.response?.answer || null, hasNote: Boolean(r.response?.note), applied: r.applied };
  }

  applyingNow(plan, rid) {
    return Boolean(plan.applying && plan.applying.rid === rid && Date.now() - plan.applying.at < RUN_STALE_MS);
  }

  async familyRespond(rid, answer, note) {
    const plan = await this.load();
    const r = plan?.requests.find((x) => x.rid === rid);
    if (!r) return { error: "not_found" };
    if (r.applied) return { error: "applied" };
    if (this.applyingNow(plan, rid)) return { error: "busy" }; // 부모가 반영하는 중에는 답을 바꾸지 못한다
    if (r.response && r.response.answer === answer && r.response.note === note) return { ok: true }; // 같은 답은 다시 쓰지 않는다
    // at은 답의 판 번호로도 쓴다. 같은 순간에 두 번 바뀌어도 값이 달라지게 항상 커지게 한다.
    r.response = { answer, note, at: Math.max(Date.now(), (r.response?.at || 0) + 1) };
    await this.save(plan);
    return { ok: true };
  }

  // 부모가 가족 답을 확인하고 반영할 때: 한 번에 하나만 진행하고, 부모가 화면에서 본 답과 같은 답인지 확인한다.
  async prepareApply(owner, rid, seenAt) {
    const plan = await this.load();
    if (!plan || plan.owner !== owner || plan.state !== "ready") return { error: "not_found" };
    const r = plan.requests.find((x) => x.rid === rid);
    if (!r || !r.response) return { error: "no_response" };
    if (r.applied) return { error: "applied" };
    if (r.response.at !== seenAt) return { error: "changed" };
    if (plan.applying && Date.now() - plan.applying.at < RUN_STALE_MS) return { error: "busy" };
    if (plan.calls >= MAX_CALLS_PER_PLAN) return { error: "plan_cap" };
    const update = { to: r.to, day: r.day, start: r.start, end: r.end, answer: r.response.answer, note: r.response.note };
    const op = randomId(6);
    plan.applying = { op, rid, at: Date.now(), responseAt: r.response.at, update };
    plan.calls += 1;
    await this.save(plan);
    return { text: composeText(plan.base, [...plan.updates, update]), op };
  }

  // 반영 끝. 잠금을 건 바로 그 실행(op)만 잠금을 풀고 결과를 적는다.
  // 너무 늦게 끝나 잠금이 다른 실행으로 넘어갔으면 아무것도 바꾸지 않는다.
  async finishApply(owner, op, answer) {
    const plan = await this.load();
    if (!plan || plan.owner !== owner) return { error: "not_found" };
    const lock = plan.applying;
    if (!lock || lock.op !== op) return { error: "stale" };
    plan.applying = null;
    const r = plan.requests.find((x) => x.rid === lock.rid);
    if (!answer || !r || !r.response || r.response.at !== lock.responseAt) {
      await this.save(plan); // 실패했거나 그사이 답이 바뀌었으면 결과를 버리고 잠금만 푼다
      return { error: answer ? "changed" : "failed" };
    }
    r.applied = true;
    plan.updates.push(lock.update);
    plan.answer = answer;
    plan.answeredAt = Math.max(Date.now(), plan.answeredAt + 1);
    await this.save(plan);
    return { view: this.view(plan) };
  }

  async destroy(owner) {
    const plan = await this.load();
    if (!plan || plan.owner !== owner) return false;
    await this.ctx.storage.deleteAll();
    return true;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

// 에이전트 호출 문지기. 하루 상한(팀 토큰 한도 보호), 1분 상한(키 호출 한도 보호), 같은 곳에서 몰아 부르기를 막는다.
// 주소(IP)는 그대로 저장하지 않고, 서버 비밀값을 섞어 만든 짧은 표식만 10분 단위로 센다.
export class Gate extends DurableObject {
  async take(who, cap) {
    const now = Date.now();
    const today = new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10); // 한국 날짜
    const minute = Math.floor(now / 60000);
    const bucket = Math.floor(now / IP_WINDOW_MS);
    const ipKey = `ip:${bucket}:${who}`;
    const dayKey = `ipday:${today}:${who}`;
    const stored = await this.ctx.storage.get(["count", "minute", ipKey, dayKey]);
    let count = stored.get("count") || { day: today, n: 0 };
    if (count.day !== today) count = { day: today, n: 0 };
    let perMinute = stored.get("minute") || { m: minute, n: 0 };
    if (perMinute.m !== minute) perMinute = { m: minute, n: 0 };
    const mine = stored.get(ipKey) || 0;
    const mineToday = stored.get(dayKey) || 0;
    if (count.n >= cap) return { ok: false, reason: "daily" };
    if (perMinute.n >= MINUTE_MAX) return { ok: false, reason: "minute" };
    if (mine >= IP_MAX) return { ok: false, reason: "ip" };
    if (mineToday >= IP_DAY_MAX) return { ok: false, reason: "ip_day" };
    count.n += 1;
    perMinute.n += 1;
    await this.ctx.storage.put({ count, minute: perMinute, [ipKey]: mine + 1, [dayKey]: mineToday + 1 });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + 60 * 60 * 1000);
    return { ok: true };
  }

  // 지난 10분 단위와 지난 날짜의 표식을 지운다
  async alarm() {
    const now = Date.now();
    const current = Math.floor(now / IP_WINDOW_MS);
    const today = new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const old = await this.ctx.storage.list({ prefix: "ip", limit: 1000 });
    const dead = [...old.keys()].filter((k) => {
      const [kind, stamp] = k.split(":");
      return kind === "ip" ? Number(stamp) < current : kind === "ipday" ? stamp !== today : false;
    });
    for (let i = 0; i < dead.length; i += 100) await this.ctx.storage.delete(dead.slice(i, i + 100));
    // 남은 표식이 있거나 한 번에 다 못 봤으면 한 시간 뒤에 다시 치운다
    if (old.size > dead.length || old.size >= 1000) await this.ctx.storage.setAlarm(now + 60 * 60 * 1000);
  }
}

function randomId(bytes) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function whoIs(request, env) {
  const ip = request.headers.get("cf-connecting-ip") || "local";
  const data = new TextEncoder().encode(`${env.AGENT_KEY}|${ip}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const configured = (env) => Boolean(env.AGENT_URL && env.AGENT_KEY);
const NOT_CONFIGURED = () => fail(500, "not_configured", "서버 설정이 끝나지 않았어요.");

// 돌려주는 값: { answer } 또는 { error(응답), denied(상한에 걸려 부르지 못했으면 true) }
async function guardedCall(request, env, text) {
  const who = await whoIs(request, env);
  const gate = env.GATE.get(env.GATE.idFromName("gate"));
  const raw = Number(env.DAILY_CAP);
  const cap = Number.isSafeInteger(raw) && raw > 0 ? raw : 300; // 설정값이 잘못돼도 상한 없이 부르지 않는다
  let result;
  try {
    result = await callAgent(env, text, () => gate.take(who, cap));
  } catch (error) {
    result = { failed: String(error?.message || error) };
  }
  if (result.answer) return { answer: result.answer };
  if (result.denied === "daily") return { denied: true, error: fail(429, "daily_cap", "오늘 계산할 수 있는 횟수를 다 썼어요. 내일 다시 이용해 주세요.") };
  if (result.denied === "minute") return { denied: true, error: fail(429, "busy", "지금 이용자가 많아요. 1분 뒤에 다시 눌러 주세요.") };
  if (result.denied === "ip") return { denied: true, error: fail(429, "slow_down", "짧은 시간에 여러 번 계산했어요. 10분 뒤에 다시 해 주세요.") };
  if (result.denied === "ip_day") return { denied: true, error: fail(429, "slow_down", "오늘 이곳에서 계산할 수 있는 횟수를 다 썼어요. 내일 다시 이용해 주세요.") };
  console.log("agent call failed:", result.failed);
  return { error: fail(502, "agent_failed", "지금은 계산하지 못했어요. 잠시 뒤 다시 눌러 주세요.") };
}

// 본문을 정해 둔 크기까지만 읽는다
async function readJson(request) {
  try {
    const reader = request.body?.getReader();
    if (!reader) return null;
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    const data = JSON.parse(new TextDecoder().decode(bytes));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

const planStub = (env, id) => env.PLAN.get(env.PLAN.idFromName(id));
const okId = (v, min = 8) => typeof v === "string" && v.length >= min && v.length <= 40 && /^[A-Za-z0-9_-]+$/.test(v);
const ownerOf = (request) => (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
const NOT_FOUND = "일정을 찾지 못했어요. 지워졌거나 7일이 지났어요.";

// 에이전트를 부르고 결과를 적는 일은 화면과의 연결이 끊겨도 끝까지 하게 한다(끊긴 뒤 최대 30초).
function keepGoing(ctx, work) {
  const promise = work();
  ctx?.waitUntil?.(promise.catch(() => {}));
  return promise;
}

async function api(request, env, ctx, path) {
  const method = request.method;
  const owner = ownerOf(request);
  let m;

  // 일정 만들기. id와 owner는 화면이 정해서 보낸다. 연결이 끊겨 다시 눌러도 에이전트를 두 번 부르지 않는다.
  if (path === "/api/plans" && method === "POST") {
    if (!configured(env)) return NOT_CONFIGURED();
    const body = await readJson(request);
    const text = String(body?.text ?? "").replace(/\r/g, "").trim();
    if (!okId(body?.id, 16) || !okId(owner, 22)) return fail(400, "bad_request", "요청을 읽지 못했어요. 화면을 새로 고쳐 주세요.");
    if (!text) return fail(400, "empty", "하원 시각과 가족 답장을 적어 주세요.");
    if (text.length > MAX_TEXT) return fail(400, "too_long", `글이 너무 길어요. ${MAX_TEXT}자 안으로 줄여 주세요.`);
    const stub = planStub(env, body.id);
    const started = await stub.begin(owner, text);
    if (started.state === "taken") return fail(409, "taken", "화면을 새로 고친 뒤 다시 눌러 주세요.");
    if (started.state === "capped") return fail(429, "plan_cap", "여러 번 실패했어요. 화면을 새로 고친 뒤 다시 해 주세요.");
    if (started.state === "ready") return json({ plan: started.view });
    if (started.state === "running") return json({ state: "running" }, 202);
    return keepGoing(ctx, async () => {
      const result = await guardedCall(request, env, text);
      const view = await stub.finishCreate(owner, started.op, result.answer || "", Boolean(result.denied));
      if (result.error) return result.error;
      return view ? json({ plan: view }, 201) : fail(409, "changed", "화면을 새로 고쳐 주세요.");
    });
  }

  if ((m = path.match(/^\/api\/plans\/([^/]+)$/)) && okId(m[1], 16) && okId(owner, 22)) {
    if (method === "GET") {
      const got = await planStub(env, m[1]).read(owner);
      if (got.state === "ready") return json({ plan: got.view });
      if (got.state === "running") return json({ state: "running" }, 202);
      if (got.state === "failed") return fail(502, "agent_failed", "계산하지 못했어요. 다시 눌러 주세요.");
      return fail(404, "not_found", NOT_FOUND);
    }
    if (method === "DELETE") {
      const done = await planStub(env, m[1]).destroy(owner);
      return done ? json({ ok: true }) : fail(404, "not_found", NOT_FOUND);
    }
  }

  // 확인 링크 만들기
  if ((m = path.match(/^\/api\/plans\/([^/]+)\/requests$/)) && method === "POST" && okId(m[1], 16) && okId(owner, 22)) {
    const body = await readJson(request);
    const index = Number(body?.ask);
    if (!Number.isInteger(index) || index < 0 || index > 30 || !Number.isFinite(body?.v)) return fail(400, "bad_request", "요청을 읽지 못했어요.");
    const result = await planStub(env, m[1]).addRequest(owner, index, oneLine(body?.to, MAX_NAME), body.v);
    if (result.error === "not_found") return fail(404, "not_found", NOT_FOUND);
    if (result.error === "changed") return fail(409, "changed", "그사이 시간표가 바뀌었어요. 새 시간표에서 다시 눌러 주세요.");
    if (result.error === "no_name") return fail(400, "no_name", "받는 사람의 호칭을 적어 주세요.");
    if (result.error === "too_many") return fail(429, "too_many", "이 일정에서 만들 수 있는 링크를 다 썼어요.");
    if (result.error) return fail(400, "bad_ask", "이 부탁은 링크로 보낼 수 없어요. 문장을 복사해 보내 주세요.");
    return json({ rid: result.rid }, 201);
  }

  // 가족 답을 확인하고 반영: 에이전트를 다시 부른다
  if ((m = path.match(/^\/api\/plans\/([^/]+)\/apply$/)) && method === "POST" && okId(m[1], 16) && okId(owner, 22)) {
    if (!configured(env)) return NOT_CONFIGURED();
    const body = await readJson(request);
    if (!okId(body?.rid) || !Number.isFinite(body?.seenAt)) return fail(400, "bad_request", "요청을 읽지 못했어요.");
    const stub = planStub(env, m[1]);
    const prepared = await stub.prepareApply(owner, body.rid, body.seenAt);
    if (prepared.error === "not_found") return fail(404, "not_found", NOT_FOUND);
    if (prepared.error === "no_response") return fail(409, "no_response", "아직 답이 오지 않았어요.");
    if (prepared.error === "applied") return fail(409, "applied", "이미 반영한 답이에요.");
    if (prepared.error === "changed") return fail(409, "changed", "가족이 답을 바꿨어요. 바뀐 답을 확인해 주세요.");
    if (prepared.error === "busy") return fail(409, "busy", "다른 답을 반영하는 중이에요. 끝난 뒤 다시 눌러 주세요.");
    if (prepared.error === "plan_cap") return fail(429, "plan_cap", "이 일정은 다시 계산할 수 있는 횟수를 다 썼어요. 새로 시작해 주세요.");
    return keepGoing(ctx, async () => {
      const result = await guardedCall(request, env, prepared.text);
      // 에이전트가 시간표가 아니라 되묻는 글을 돌려주면 기존 시간표를 지키고 반영하지 않는다
      const usable = result.answer && isTimetable(parseAnswer(result.answer)) ? result.answer : "";
      const done = await stub.finishApply(owner, prepared.op, usable);
      if (result.error) return result.error;
      if (done.error === "changed") return fail(409, "changed", "그사이 가족이 답을 바꿨어요. 바뀐 답을 확인해 주세요.");
      if (done.error === "stale") return fail(409, "changed", "시간이 오래 걸려 이번 결과는 쓰지 않았어요. 화면을 확인한 뒤 다시 눌러 주세요.");
      if (done.error) return fail(502, "agent_failed", "이번에는 시간표를 다시 만들지 못했어요. 잠시 뒤 다시 눌러 주세요.");
      return json({ plan: done.view });
    });
  }

  // 가족 화면: 부탁 하나만 읽고 답한다. 부모의 시간표 전체는 볼 수 없다.
  if ((m = path.match(/^\/api\/r\/([^/.]+)\.([^/.]+)$/)) && okId(m[1], 16) && okId(m[2])) {
    const stub = planStub(env, m[1]);
    if (method === "GET") {
      const view = await stub.familyRead(m[2]);
      return view ? json({ request: view }) : fail(404, "not_found", "부탁을 찾지 못했어요. 지워졌거나 7일이 지났어요.");
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (body?.answer !== "yes" && body?.answer !== "no") return fail(400, "bad_answer", "답을 골라 주세요.");
      const result = await stub.familyRespond(m[2], body.answer, oneLine(body.note, MAX_NOTE));
      if (result.error === "not_found") return fail(404, "not_found", "부탁을 찾지 못했어요.");
      if (result.error === "applied") return fail(409, "applied", "이미 시간표에 반영돼서 바꿀 수 없어요. 직접 연락해 주세요.");
      if (result.error === "busy") return fail(409, "busy", "지금 시간표에 반영하는 중이에요. 잠시 뒤 다시 눌러 주세요.");
      return json({ ok: true });
    }
  }

  return fail(404, "no_route", "없는 주소예요.");
}

// 가족 링크를 카톡에 붙였을 때 보이는 미리보기 문구만 바꿔 준다
class Meta {
  constructor(content) {
    this.content = content;
  }
  element(el) {
    el.setAttribute("content", this.content);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      // 다른 사이트의 화면이 이 서버를 대신 부르지 못하게 한다
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return fail(403, "forbidden", "허용되지 않은 요청이에요.");
      // 같은 곳에서 1분에 120번 넘게 부르면 잠시 막는다(에이전트를 부르지 않는 요청 포함)
      if (env.LIMIT) {
        const { success } = await env.LIMIT.limit({ key: await whoIs(request, env) });
        if (!success) return fail(429, "slow_down", "요청이 너무 많아요. 잠시 뒤 다시 해 주세요.");
      }
      try {
        return await api(request, env, ctx, url.pathname);
      } catch (error) {
        console.log("api error:", String(error?.message || error));
        return fail(500, "server_error", "문제가 생겼어요. 잠시 뒤 다시 해 주세요.");
      }
    }
    if (url.pathname.startsWith("/r/") && request.method === "GET") {
      const page = await env.ASSETS.fetch(new Request(new URL("/", url), request));
      return new HTMLRewriter()
        .on('meta[property="og:title"]', new Meta("하원 돌봄 부탁이 왔어요"))
        .on('meta[property="og:description"]', new Meta("눌러서 맡을 수 있는지 답해 주세요."))
        .transform(page);
    }
    return env.ASSETS.fetch(request);
  },
};
