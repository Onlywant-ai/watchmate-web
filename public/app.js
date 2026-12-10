import { parseAnswer, durationText } from "/parse.js";

const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const barNew = document.getElementById("bar-new");
const DAYS = ["월", "화", "수", "목", "금"];
const DAY_FULL = { 월: "월요일", 화: "화요일", 수: "수요일", 목: "목요일", 금: "금요일", 토: "토요일", 일: "일요일" };
const EXAMPLE = {
  days: ["화"],
  pickup: "15:30",
  arrival: "16:30",
  replies: [
    "[할머니] [오후 8:12] 화요일 3시 반에 데리러 가서 4시 10분까지는 볼 수 있어",
    "[이모] [오후 8:31] 4시 10분부터는 아마 갈 수 있을 듯?",
    "할머니는 내가 전화로 확인했어. 확정이야.",
  ].join("\n"),
};

// 화면을 바꿀 때마다 번호를 올린다. 늦게 도착한 응답이 지금 화면을 덮어쓰지 못하게 하는 데 쓴다.
let viewNo = 0;
let stopView = () => {};

// ---------- 작은 도구 ----------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === false || value == null) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(3)) {
    if (child == null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
}

let toastTimer;
function toast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 3000);
}

async function call(method, path, { owner, body } = {}) {
  try {
    const response = await fetch(path, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(owner ? { authorization: `Bearer ${owner}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) return { error: data?.error?.message || "문제가 생겼어요. 잠시 뒤 다시 해 주세요.", code: data?.error?.code, status: response.status };
    // 성공인데 본문을 읽지 못했으면(중간에 끊긴 응답) 성공으로 치지 않는다
    if (!data) return { error: "응답을 끝까지 받지 못했어요. 다시 해 주세요.", code: "network", status: response.status };
    return { data, status: response.status };
  } catch {
    return { error: "인터넷 연결을 확인하고 다시 해 주세요.", code: "network" };
  }
}

function newId(bytes) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 저장: 이 기기에는 "지난 시간표 주소"만 남기고(만료 시각 포함), 가족 답장 같은 입력 내용은 탭을 닫으면 사라지는 곳에만 둔다.
function box(storage, key) {
  return {
    get() {
      try {
        return JSON.parse(storage.getItem(key) || "null");
      } catch {
        return null;
      }
    },
    set(value) {
      try {
        if (value) storage.setItem(key, JSON.stringify(value));
        else storage.removeItem(key);
      } catch {
        /* 저장이 막힌 브라우저에서도 화면은 그대로 쓴다 */
      }
    },
  };
}
const safeStorage = (name) => {
  try {
    return window[name];
  } catch {
    return { getItem: () => null, setItem() {}, removeItem() {} };
  }
};
const lastPlan = box(safeStorage("localStorage"), "watchmate.plan");
const formDraft = box(safeStorage("sessionStorage"), "watchmate.form");
const pendingCreate = box(safeStorage("sessionStorage"), "watchmate.pending");
function lastPlanAlive() {
  const last = lastPlan.get();
  if (last && last.expiresAt > Date.now()) return last;
  if (last) lastPlan.set(null);
  return null;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = h("textarea", { class: "offscreen" });
    area.value = text;
    document.body.append(area);
    area.select();
    let done = false;
    try {
      done = document.execCommand("copy");
    } catch {
      done = false;
    }
    area.remove();
    return done;
  }
}

const whenText = (r) => `${r.day ? DAY_FULL[r.day] + " " : ""}${r.start}-${r.end}`;
const spanMinutes = (r) => Number(r.end.slice(0, 2)) * 60 + Number(r.end.slice(3)) - Number(r.start.slice(0, 2)) * 60 - Number(r.start.slice(3));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function show(...nodes) {
  stopView();
  stopView = () => {};
  viewNo += 1;
  app.replaceChildren(...nodes);
  window.scrollTo(0, 0);
  return viewNo;
}

function go(path) {
  history.pushState(null, "", path);
  route();
}

// ---------- 입력 화면 ----------
function nextWeekday() {
  const day = new Date(Date.now() + 24 * 3600 * 1000).getDay(); // 내일
  return day >= 1 && day <= 5 ? DAYS[day - 1] : "월";
}

function composeInput(form) {
  const days = DAYS.filter((d) => form.days.includes(d));
  const dayText = days.length === 5 ? "월요일부터 금요일까지 매일" : days.map((d) => DAY_FULL[d]).join(", ");
  const replies = form.replies.trim();
  return [
    `${dayText} 하원은 ${form.pickup}이고 나는 ${form.arrival}에 도착해.`,
    replies ? `가족 답장은 아래와 같아.\n${replies}` : "아직 맡기로 한 사람은 없어.",
  ].join("\n");
}

function viewForm() {
  barNew.hidden = true;
  const form = formDraft.get() || { days: [nextWeekday()], pickup: "15:30", arrival: "", replies: "" };
  const last = lastPlanAlive();

  const chips = DAYS.map((d) =>
    h("button", {
      type: "button",
      class: "chip",
      "aria-pressed": String(form.days.includes(d)),
      onclick: (e) => {
        form.days = form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d];
        e.currentTarget.setAttribute("aria-pressed", String(form.days.includes(d)));
      },
    }, d),
  );
  const pickup = h("input", { class: "input", type: "time", id: "pickup", value: form.pickup });
  const arrival = h("input", { class: "input", type: "time", id: "arrival", value: form.arrival });
  const replies = h("textarea", {
    class: "textarea",
    id: "replies",
    maxlength: "1600",
    placeholder: "예) 할머니가 3시 반부터 4시 10분까지 맡기로 했고 전화로 확인했어.\n이모는 그 뒤에 아마 갈 수 있대.",
  });
  replies.value = form.replies;
  const errorBox = h("p", { class: "error", role: "alert", hidden: true });
  const submit = h("button", { class: "btn btn-primary", type: "submit" }, "빈 시간 찾기");
  const waiting = h("p", { class: "waiting", hidden: true }, "가족 답장을 읽고 시간을 맞춰 보고 있어요. 보통 10초, 길면 1분쯤 걸려요.");

  const fill = () => {
    form.days = [...EXAMPLE.days];
    chips.forEach((c, i) => c.setAttribute("aria-pressed", String(form.days.includes(DAYS[i]))));
    pickup.value = EXAMPLE.pickup;
    arrival.value = EXAMPLE.arrival;
    replies.value = EXAMPLE.replies;
    errorBox.hidden = true;
  };
  const showError = (message) => {
    errorBox.textContent = message;
    errorBox.hidden = false;
    errorBox.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  const onSubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    Object.assign(form, { pickup: pickup.value, arrival: arrival.value, replies: replies.value });
    if (!form.days.length) return showError("요일을 하나 이상 골라 주세요.");
    if (!form.pickup || !form.arrival) return showError("하원 시각과 내 도착 시각을 넣어 주세요.");
    errorBox.hidden = true;
    formDraft.set(form);
    const text = composeInput(form);
    // 같은 글로 다시 누르면 같은 번호로 보낸다. 연결이 끊겼다 다시 눌러도 계산은 한 번만 한다.
    let pending = pendingCreate.get();
    if (!pending || pending.text !== text) pending = { id: newId(12), owner: newId(16), text };
    pendingCreate.set(pending);
    const mine = viewNo;
    submit.disabled = true;
    submit.textContent = "계산하는 중";
    waiting.hidden = false;

    let result = await call("POST", "/api/plans", { owner: pending.owner, body: { id: pending.id, text: pending.text } });
    // 응답을 못 받았거나(연결 끊김) 아직 계산 중이면 같은 번호로 결과를 기다린다
    for (let i = 0; i < 50 && (result.status === 202 || result.code === "network") && mine === viewNo; i++) {
      await sleep(2500);
      result = await call("GET", `/api/plans/${pending.id}`, { owner: pending.owner });
      if (result.status === 404 && i > 2) break; // 서버에 기록이 없다. 다시 누르면 같은 번호로 새로 계산한다
    }
    if (mine !== viewNo) return;
    if (result.error || !result.data?.plan) {
      submit.disabled = false;
      submit.textContent = "빈 시간 찾기";
      waiting.hidden = true;
      // 번호는 버리지 않는다. 같은 글로 다시 누르면 같은 번호로 이어서 확인하므로 계산이 겹치지 않는다.
      // 서버가 이 번호를 받지 않겠다고 한 경우에만 새 번호를 쓴다.
      if (result.status === 400 || result.code === "taken" || result.code === "plan_cap") pendingCreate.set(null);
      return showError(result.status === 404 ? "계산이 끝나지 않았어요. 다시 눌러 주세요." : result.error || "계산이 오래 걸리고 있어요. 잠시 뒤 다시 눌러 주세요.");
    }
    pendingCreate.set(null);
    formDraft.set({ ...form, planId: pending.id });
    lastPlan.set({ id: pending.id, owner: pending.owner, expiresAt: result.data.plan.expiresAt });
    history.pushState(null, "", `/p/${pending.id}#${pending.owner}`);
    viewPlan(pending.id, pending.owner, result.data.plan);
  };

  show(
    h("form", { onsubmit: onSubmit, novalidate: true, class: "fill" },
      h("div", { class: "page" },
        h("h1", null, "하원부터 내가 도착할 때까지", h("br"), "비는 시간이 있는지 확인해요"),
        h("p", { class: "lead" }, "가족이 보낸 답을 붙여 넣으면, 확실히 정해진 약속만으로 시간표를 맞춰 봐요."),
        errorBox,
        h("div", { class: "field" }, h("div", { class: "label" }, "요일"), h("div", { class: "chips" }, chips)),
        h("div", { class: "field pair" },
          h("div", null, h("label", { class: "label", for: "pickup" }, "하원 시각"), pickup),
          h("div", null, h("label", { class: "label", for: "arrival" }, "내 도착 시각"), arrival),
        ),
        h("div", { class: "field" },
          h("div", { class: "label" }, h("label", { for: "replies" }, "가족 답장"), h("button", { type: "button", onclick: fill }, "예시 넣기")),
          replies,
          h("p", { class: "hint" }, "카톡 답장을 그대로 붙여 넣어도 돼요. 이름과 연락처는 지우고 할머니, 이모 같은 호칭만 남겨 주세요. 넣은 글은 계산을 위해 와치메이트 에이전트로 보내고 7일 뒤 지워요."),
        ),
        last && h("p", { class: "hint" }, h("a", { href: `/p/${last.id}#${last.owner}`, "data-link": true, class: "quiet-link" }, "지난 시간표 이어 보기")),
      ),
      h("div", { class: "dock" }, submit, waiting),
    ),
  );
}

// ---------- 시간표 화면 ----------
function viewPlan(id, owner, firstPlan) {
  barNew.hidden = false;
  let plan = firstPlan;
  let timer = null;
  let busy = false; // 반영(다시 계산) 중
  let changes = 0; // 이 화면이 시간표를 바꾼 횟수. 그 전에 보낸 조회의 응답이 늦게 와서 새 화면을 되돌리지 못하게 한다
  let watchFrom = Date.now(); // 자동 확인을 시작한 때
  let lastPoll = 0;
  let paused = false; // 30분이 지나 자동 확인을 멈춘 상태
  const linkOf = (req) => `${location.origin}/r/${id}.${req.rid}`;

  const mine = show();
  const alive = () => mine === viewNo;

  // 서버의 최신 상태를 받아 온다. 받아 왔으면 true.
  const refresh = async (manual, quiet) => {
    if (busy || (!manual && document.hidden)) return false;
    const seen = changes;
    const { data, error, status } = await call("GET", `/api/plans/${id}`, { owner });
    if (!alive()) return false;
    if (error) {
      if (status === 404) {
        if (lastPlan.get()?.id === id) lastPlan.set(null);
        viewMissing("시간표를 찾지 못했어요", error);
        return false;
      }
      if (manual && !quiet) toast(error);
      return false;
    }
    // 조회를 보낸 뒤 이 화면에서 반영이 시작됐거나 끝났으면, 그 전 상태인 이 응답은 버린다
    if (!data.plan || busy || seen !== changes || data.plan.answeredAt < plan.answeredAt) return false;
    const before = JSON.stringify(plan.requests);
    const arrivedBefore = plan.requests.filter((r) => r.response).map((r) => `${r.rid}:${r.response.at}`).join();
    const changed = data.plan.answeredAt !== plan.answeredAt || JSON.stringify(data.plan.requests) !== before;
    plan = data.plan;
    if (manual) {
      paused = false;
      watchFrom = Date.now();
    }
    if (manual || changed) render();
    if (quiet) return true;
    const arrivedNow = plan.requests.filter((r) => r.response).map((r) => `${r.rid}:${r.response.at}`).join();
    if (arrivedNow !== arrivedBefore) toast("가족 답이 도착했어요");
    else if (manual) toast("새 답은 아직 없어요");
    return true;
  };
  // 반영하지 않은 링크가 있는 동안에는 답이 오거나 바뀌는지 계속 확인한다.
  // 처음 2분은 5초마다, 그 뒤로는 12초마다, 30분이 지나면 멈추고 "답 새로 확인"을 누르게 한다.
  const schedule = () => {
    clearInterval(timer);
    timer = null;
    if (paused || !plan.requests.some((r) => !r.applied)) return;
    timer = setInterval(() => {
      const now = Date.now();
      const waited = now - watchFrom;
      if (waited > 30 * 60 * 1000) {
        clearInterval(timer);
        timer = null;
        paused = true;
        if (alive()) render();
        return;
      }
      if (now - lastPoll < (waited > 2 * 60 * 1000 ? 12000 : 5000) - 200) return;
      lastPoll = now;
      refresh(false);
    }, 1000);
  };
  const onVisible = () => !document.hidden && alive() && !paused && refresh(false);
  document.addEventListener("visibilitychange", onVisible);
  stopView = () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };

  const shareText = (req) => `${req.message}\n아래 링크에서 눌러서 답해 주세요.`;
  const copyLink = async (req) =>
    toast((await copyText(`${shareText(req)}\n${linkOf(req)}`)) ? "링크를 복사했어요. 카톡에 붙여 넣어 보내세요." : "복사하지 못했어요. 아래 주소를 길게 눌러 복사해 주세요.");
  const shareLink = async (req) => {
    const url = linkOf(req);
    const text = shareText(req);
    if (navigator.share) {
      try {
        await navigator.share({ text, url });
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    copyLink(req);
  };

  const makeLink = async (index, name, button) => {
    if (busy) return toast("다시 계산이 끝난 뒤 눌러 주세요");
    button.disabled = true;
    // 지금 보고 있는 시간표의 시각을 같이 보낸다. 그사이 시간표가 바뀌었으면 서버가 거절한다.
    const { error, code } = await call("POST", `/api/plans/${id}/requests`, { owner, body: { ask: index, to: name, v: plan.answeredAt } });
    if (!alive()) return;
    if (error && code !== "changed") {
      button.disabled = false;
      return toast(error);
    }
    // 링크는 서버에 만들어졌다. 화면을 새로 받지 못했으면 버튼을 되살린다(다시 눌러도 같은 링크가 나온다).
    const got = await refresh(true, true);
    if (!alive()) return;
    if (!got) {
      button.disabled = false;
      return toast("화면을 새로 받지 못했어요. 다시 눌러 주세요.");
    }
    toast(error || "링크를 만들었어요. 가족에게 보내 주세요.");
  };

  const applyAnswer = async (req, button) => {
    if (busy) return;
    busy = true;
    changes += 1;
    // 다시 계산하는 동안에는 반영 버튼을 모두 잠근다
    app.querySelectorAll("button.apply, .ask .btn-primary").forEach((b) => (b.disabled = true));
    button.textContent = "다시 계산하는 중";
    const { data, error, code } = await call("POST", `/api/plans/${id}/apply`, { owner, body: { rid: req.rid, seenAt: req.response.at } });
    busy = false;
    changes += 1;
    if (!alive()) return;
    if (error) {
      toast(error);
      render();
      // 답이 바뀌었거나, 응답을 못 받아 반영됐는지 모를 때는 서버의 상태를 다시 받아 그대로 보여 준다
      if (code === "changed" || code === "applied" || code === "network") refresh(true, true);
      return;
    }
    plan = data.plan;
    watchFrom = Date.now();
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
    toast("시간표를 다시 계산했어요");
  };

  // 입력 화면에 남아 있는 글이 이 일정의 것이 아니면(다른 기기에서 만든 일정 등) 빈 양식으로 연다
  const editInput = () => {
    if (formDraft.get()?.planId !== id) formDraft.set(null);
    go("/");
  };
  const erase = async () => {
    if (!confirm("이 시간표와 가족 답을 지울까요? 보낸 링크도 더는 열리지 않아요.")) return;
    const { error } = await call("DELETE", `/api/plans/${id}`, { owner });
    if (lastPlan.get()?.id === id && !error) lastPlan.set(null);
    if (!error && formDraft.get()?.planId === id) formDraft.set(null);
    if (!alive()) return;
    if (error) return toast(error);
    go("/");
    toast("지웠어요");
  };

  const sameGap = (r, ask) => r.day === ask.day && r.start === ask.start && r.end === ask.end;
  // 서버는 호칭을 12자까지만 저장한다. 같은 사람인지 볼 때도 같은 길이로 맞춘다.
  const sameName = (r, ask) => !ask.to || r.to === ask.to || r.to === ask.to.replace(/\s+/g, " ").trim().slice(0, 12);

  function requestItem(req) {
    const who = `${req.to} · ${whenText(req)}`;
    if (!req.response) {
      return h("div", { class: "status" }, h("span", { class: "dot" }), h("span", { class: "grow" }, h("b", null, who), " 답을 기다리는 중"),
        h("button", { class: "btn btn-soft btn-sm btn-auto", type: "button", onclick: () => shareLink(req) }, "다시 보내기"));
    }
    const yes = req.response.answer === "yes";
    const line = h("div", { class: `status ${yes ? "yes" : "no"}` },
      h("span", { class: "grow" }, h("b", null, who), yes ? " 맡을게요" : " 어려워요", req.response.note ? ` · "${req.response.note}"` : "", req.applied ? " · 반영함" : ""));
    if (req.applied) return line;
    const button = h("button", { class: "btn btn-primary btn-sm apply", type: "button" }, yes ? "확인했어요, 시간표에 반영" : "시간표에 반영하고 다시 찾기");
    button.addEventListener("click", () => applyAnswer(req, button));
    return h("div", null, line, button);
  }

  function askCard(ask, index) {
    const mineReq = (r) => sameGap(r, ask) && sameName(r, ask);
    const sent = ask.linkable && plan.requests.find((r) => !r.response && mineReq(r));
    const arrived = ask.linkable && plan.requests.find((r) => r.response && !r.applied && mineReq(r));
    const nameInput = ask.to || sent || arrived ? null : h("input", { class: "input name-input", type: "text", maxlength: "12", placeholder: "받는 사람 호칭 (예: 고모)", "aria-label": "받는 사람 호칭" });
    const copyButton = h("button", { class: "btn btn-soft btn-sm", type: "button", onclick: async () => toast((await copyText(ask.message)) ? "문장을 복사했어요" : "복사하지 못했어요") }, "문장 복사");
    let actions;
    if (arrived) {
      actions = [h("div", { class: "status" }, h("span", { class: "grow" }, "답이 도착했어요. 위에서 확인하고 반영해 주세요."))];
    } else if (sent) {
      actions = [
        h("div", { class: "status" }, h("span", { class: "dot" }), h("span", { class: "grow" }, `${sent.to}에게 보낼 링크가 준비됐어요. 보내면 답이 이 화면에 도착해요.`)),
        h("p", { class: "linktext" }, linkOf(sent)),
        h("div", { class: "btn-row apply" },
          h("button", { class: "btn btn-primary btn-sm", type: "button", onclick: () => shareLink(sent) }, "링크 보내기"),
          h("button", { class: "btn btn-soft btn-sm", type: "button", onclick: () => copyLink(sent) }, "링크 복사")),
      ];
    } else {
      const make = ask.linkable && h("button", { class: "btn btn-primary btn-sm", type: "button" }, "확인 링크 만들기");
      if (make) {
        make.addEventListener("click", () => {
          const name = ask.to || nameInput.value.trim();
          if (!name) return toast("받는 사람의 호칭을 적어 주세요");
          makeLink(index, name, make);
        });
      }
      actions = [nameInput, h("div", { class: make ? "btn-row" : "" }, make, copyButton)];
    }
    return h("div", { class: "ask" },
      h("p", { class: "to" }, ask.to ? `${ask.to}에게 보낼 문장` : sent || arrived ? `${(sent || arrived).to}에게 보낼 문장` : "받는 사람을 골라 주세요"),
      ask.linkable && h("p", { class: "when" }, `${whenText(ask)} · ${durationText(ask.minutes)}`),
      h("p", { class: "say" }, ask.message),
      actions,
    );
  }

  function render() {
    const parsed = parseAnswer(plan.answer);
    const nodes = [];
    if (!parsed.ok) {
      nodes.push(h("div", { class: "section" }, h("p", { class: "rawtext" }, parsed.raw.replace(/\*\*/g, ""))));
      nodes.push(h("div", { class: "dock" }, h("button", { class: "btn btn-primary", type: "button", onclick: editInput }, "입력을 고쳐 다시 계산")));
    } else {
      const hasGap = !/빈칸 없음/.test(parsed.summary);
      nodes.push(h("div", { class: "result-head" },
        h("p", { class: "kicker" }, parsed.title),
        h("p", { class: `big ${hasGap ? "has-gap" : "no-gap"}` }, parsed.summary),
        parsed.times.map((t) => h("p", { class: "times" }, t)),
      ));
      const arrived = plan.requests.filter((r) => r.response && !r.applied);
      if (arrived.length) {
        nodes.push(h("hr", { class: "divider" }), h("div", { class: "section" }, h("h2", null, "도착한 답"),
          arrived.map((r) => h("div", { class: "req" }, requestItem(r))),
          h("p", { class: "hint" }, "반영하면 이 답을 넣어 시간표를 다시 계산해요. 가족이 답을 바꾸면 여기에 바로 보여요.")));
      }
      if (parsed.rows.length) {
        nodes.push(h("hr", { class: "divider" }), h("div", { class: "section" },
          h("table", { class: "table" },
            h("thead", null, h("tr", null, parsed.week && h("th", { class: "c-day" }, "요일"), h("th", { class: "c-time" }, "시간"), h("th", null, "맡는 사람"))),
            h("tbody", null, parsed.rows.map((r) => h("tr", { class: r.gap ? "gap" : "" },
              parsed.week && h("td", { class: "c-day" }, r.showDay), h("td", { class: "c-time" }, r.when), h("td", null, r.who)))),
          ),
          (parsed.people.length || parsed.check) && h("ul", { class: "facts" },
            parsed.people.map((p) => h("li", null, h("span", { class: "k" }, p.label), h("span", { class: "v" }, p.text))),
            parsed.check && h("li", null, h("span", { class: "k" }, "검산"), h("span", { class: "v" }, parsed.check)),
          ),
        ));
      }
      if (parsed.asks.length) {
        nodes.push(h("hr", { class: "divider" }), h("div", { class: "section" }, h("h2", null, "빈칸을 채울 부탁"), parsed.asks.map(askCard)));
      }
      const orphans = plan.requests.filter((r) => !r.response && !parsed.asks.some((k) => k.linkable && sameGap(r, k) && sameName(r, k)));
      const applied = plan.requests.filter((r) => r.applied);
      if (orphans.length || applied.length) {
        nodes.push(h("hr", { class: "divider" }), h("div", { class: "section" }, h("h2", null, "보낸 확인 링크"),
          [...orphans, ...applied].reverse().map((r) => h("div", { class: "req" }, requestItem(r)))));
      }
      if (parsed.notes.length) {
        nodes.push(h("hr", { class: "divider" }), h("div", { class: "section" }, parsed.notes.map((n) => h("p", { class: "note" }, n))));
      }
    }
    const waitingAny = plan.requests.some((r) => !r.applied);
    nodes.push(h("div", { class: "foot" },
      waitingAny && h("button", { type: "button", onclick: () => refresh(true) }, paused ? "답 새로 확인 (자동 확인이 멈췄어요)" : "답 새로 확인"),
      parsed.ok && h("button", { type: "button", onclick: editInput }, "입력을 고쳐 새로 계산"),
      h("button", { type: "button", onclick: erase }, "기록 지우기"),
      h("p", null, "지금 보는 주소는 내 시간표를 고칠 수 있는 주소예요. 가족에게는 확인 링크만 보내 주세요."),
      h("p", null, "계산은 Be My Agent에 배포한 와치메이트 에이전트가 해요. 이 화면은 가족 답만 기억하고, 기록은 7일 뒤 지워져요."),
    ));
    app.replaceChildren(...nodes);
    schedule();
  }

  render();
}

async function openPlan(id, owner) {
  const mine = show(h("div", { class: "center" }, h("div", { class: "spinner" }), "시간표를 불러오는 중"));
  let result = await call("GET", `/api/plans/${id}`, { owner });
  for (let i = 0; i < 40 && result.status === 202 && mine === viewNo; i++) {
    await sleep(2500);
    result = await call("GET", `/api/plans/${id}`, { owner });
  }
  if (mine !== viewNo) return;
  if (result.error || !result.data?.plan) {
    if (result.status === 404 && lastPlan.get()?.id === id) lastPlan.set(null);
    return viewMissing("시간표를 찾지 못했어요", result.error || "잠시 뒤 다시 열어 주세요.");
  }
  viewPlan(id, owner, result.data.plan);
}

function viewMissing(title, detail) {
  barNew.hidden = true;
  show(h("div", { class: "center" }, h("h1", null, title), h("p", null, detail)),
    h("div", { class: "dock" }, h("a", { class: "btn btn-primary", href: "/", "data-link": true }, "처음으로")));
}

// ---------- 가족 화면 ----------
async function viewFamily(token) {
  barNew.hidden = true;
  const mine = show(h("div", { class: "center" }, h("div", { class: "spinner" }), "부탁을 불러오는 중"));
  const { data, error } = await call("GET", `/api/r/${token}`);
  if (mine !== viewNo) return;
  if (error) return show(h("div", { class: "center" }, h("h1", null, "부탁을 찾지 못했어요"), h("p", null, error)));
  let req = data.request;

  const done = () => {
    const yes = req.answer === "yes";
    show(h("div", { class: "done" },
      h("div", { class: `mark ${yes ? "" : "no"}` }),
      h("h1", null, yes ? "맡겠다고 전했어요" : "어렵다고 전했어요"),
      h("p", null, `${whenText(req)} · ${durationText(spanMinutes(req))}`),
      h("p", { class: "small" }, req.applied ? "부모가 확인해서 시간표에 반영했어요." : yes ? "부모가 확인하면 시간표에 확정으로 들어가요." : "부모가 다른 분께 다시 부탁할 거예요."),
      !req.applied && h("button", { class: "link", type: "button", onclick: ask }, "답 바꾸기"),
    ));
  };

  const ask = () => {
    const note = h("input", { class: "input", type: "text", maxlength: "80", id: "note", placeholder: "예: 4시 20분까지만 가능해요" });
    const no = h("button", { class: "btn btn-soft", type: "button" }, "어려워요");
    const yes = h("button", { class: "btn btn-primary", type: "button" }, "맡을게요");
    const view = show(
      h("div", { class: "family" },
        h("p", { class: "kicker" }, `${req.to}께 온 하원 돌봄 부탁`),
        h("h1", null, "이 시간에 아이를 맡아 주실 수 있나요?"),
        h("div", { class: "slip" }, h("dl", null,
          req.day && h("div", { class: "rowline" }, h("dt", null, "요일"), h("dd", null, DAY_FULL[req.day])),
          h("div", { class: "rowline" }, h("dt", null, "시간"), h("dd", null, `${req.start} - ${req.end}`)),
          h("div", { class: "rowline" }, h("dt", null, "길이"), h("dd", null, durationText(spanMinutes(req)))),
        )),
        h("p", { class: "say" }, req.message),
        h("div", { class: "field" }, h("label", { class: "label", for: "note" }, "남길 말 (선택)"), note,
          req.hasNote && h("p", { class: "hint warn" }, "답을 다시 보내면 전에 남긴 말은 지워져요. 일부 시간만 되면 여기에 다시 적어 주세요."),
          h("p", { class: "hint" }, "일부 시간만 되면 여기에 적어 주세요. 이름이나 연락처는 적지 않아도 돼요. 답과 남긴 말은 부탁한 부모에게 전해지고, 시간표를 다시 계산하는 데 쓰여요.")),
      ),
      h("div", { class: "dock" }, h("div", { class: "btn-row" }, no, yes)),
    );
    const send = async (answer) => {
      no.disabled = yes.disabled = true;
      const { error: sendError, code } = await call("POST", `/api/r/${token}`, { body: { answer, note: note.value } });
      if (view !== viewNo) return;
      if (sendError) {
        toast(sendError);
        // 부모가 이미 반영했으면 더 바꿀 수 없다. 지금 상태를 다시 받아 보여 준다.
        if (code === "applied") return viewFamily(token);
        no.disabled = yes.disabled = false;
        return;
      }
      req = { ...req, answer, hasNote: Boolean(note.value.trim()) };
      done();
    };
    no.addEventListener("click", () => send("no"));
    yes.addEventListener("click", () => send("yes"));
  };

  if (req.answer) done();
  else ask();
}

// ---------- 주소에 따라 화면 고르기 ----------
function route() {
  const path = location.pathname;
  let m;
  if ((m = path.match(/^\/p\/([A-Za-z0-9_-]+)$/))) {
    const last = lastPlanAlive();
    const owner = location.hash.slice(1) || (last?.id === m[1] ? last.owner : "");
    return owner ? openPlan(m[1], owner) : viewMissing("이 주소로는 열 수 없어요", "시간표를 만든 기기에서 다시 열어 주세요.");
  }
  if ((m = path.match(/^\/r\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/))) return viewFamily(m[1]);
  if (path !== "/") history.replaceState(null, "", "/");
  viewForm();
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[data-link]");
  if (!link || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  history.pushState(null, "", link.getAttribute("href"));
  route();
});
window.addEventListener("popstate", route);
route();
