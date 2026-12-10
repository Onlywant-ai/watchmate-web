// 에이전트가 돌려준 답(마크다운)을 화면에 쓸 조각으로 나눈다. 서버(src/worker.js)도 같은 파일을 쓴다.
// 답의 모양은 MCP 서버의 render.py가 정한다. 모양이 다르면 ok=false로 두고 원문을 그대로 보여 준다.

const clean = (s) => s.replace(/\*\*/g, "").replace(/^#+\s*/, "").trim();
const toMinutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const pad = (t) => (t.length === 4 ? "0" + t : t);
const SPAN = /(\d{1,2}:\d\d)\s*[-~–—]\s*(\d{1,2}:\d\d)/;
const DAYS = "월화수목금토일";
const PEOPLE = /^(대기|확정 후보|불가):\s*(.+)$/;
const CHECK = /^검산(?: 합계)?:\s*(.+)$/;
const ASK = /^(?:(.+?)\s*·\s*)?(?:(.+)에게 보낼 문장|받는 사람을 골라 주세요)$/;
const TIMES = /하원 \d{1,2}:\d\d\s*→\s*본인 도착 \d{1,2}:\d\d/;

export function durationText(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h && m ? `${h}시간 ${m}분` : h ? `${h}시간` : `${m}분`;
}

const validTime = (t) => Number(t.slice(0, 2)) <= 23 && Number(t.slice(3)) <= 59;

function span(text) {
  const m = text.match(SPAN);
  if (!m) return null;
  const start = pad(m[1]);
  const end = pad(m[2]);
  if (!validTime(start) || !validTime(end)) return null; // 25:00, 15:75 같은 값은 시간으로 치지 않는다
  const minutes = toMinutes(end) - toMinutes(start);
  return minutes > 0 ? { start, end, minutes } : null;
}

// 반영해도 되는 시간표인가: 표와 검산이 있거나, 본인이 먼저 도착해 빈칸이 없는 날이다.
// 제목만 시간표이고 내용은 되묻는 글이면 시간표로 치지 않는다.
export function isTimetable(parsed) {
  if (!parsed.ok) return false;
  if (parsed.rows.length > 0) return Boolean(parsed.check) && parsed.rows.every((r) => r.start);
  return /빈칸 없음/.test(parsed.summary);
}

export function parseAnswer(markdown) {
  const raw = String(markdown ?? "").replace(/\r/g, "").trim();
  const out = { ok: false, raw, title: "", summary: "", day: "", times: [], week: false, rows: [], people: [], check: "", asks: [], notes: [], gapCount: 0 };
  let lastDay = "";
  let pendingAsk = null;
  let note = [];
  const flushNote = () => {
    if (note.length) out.notes.push(note.join("\n"));
    note = [];
  };

  for (const lineRaw of raw.split("\n")) {
    const line = lineRaw.trim();
    if (!line) {
      flushNote();
      continue;
    }
    const text = clean(line);

    // 보낼 문장 제목 바로 다음 줄이 문장이다. 표나 검산 줄이 오면 문장이 빠진 것이므로 그 부탁은 버린다.
    if (pendingAsk) {
      const ask = pendingAsk;
      pendingAsk = null;
      const isOther = line.startsWith("|") || PEOPLE.test(text) || CHECK.test(text) || ASK.test(text) || TIMES.test(text);
      if (!isOther) {
        ask.message = clean(line.replace(/^>\s*/, ""));
        if (ask.message) out.asks.push(ask);
        continue;
      }
    }

    let m;
    if (!out.title && (m = text.match(/^(.*하원 시간표)\s*·\s*(.+)$/))) {
      out.title = m[1].trim();
      out.summary = m[2].trim();
      const d = out.title.match(new RegExp(`([${DAYS}])요일`));
      out.day = d ? d[1] : "";
      continue;
    }
    if (TIMES.test(text)) {
      out.times.push(text);
      continue;
    }
    if (line.startsWith("|")) {
      const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue; // 구분선
      if (cells.includes("맡는 사람")) {
        out.week = cells.length === 3;
        continue;
      }
      const three = cells.length === 3;
      const dayCell = three ? clean(cells[0]).replace(/요일$/, "") : "";
      if (dayCell) lastDay = dayCell;
      const when = clean(cells[three ? 1 : 0]);
      const who = clean(cells[three ? 2 : 1] ?? "");
      out.rows.push({ day: three ? lastDay : out.day, showDay: three ? dayCell : "", when, who, gap: /^빈칸/.test(who), ...(span(when) || {}) });
      continue;
    }
    if ((m = text.match(PEOPLE))) {
      out.people.push({ label: m[1], text: m[2] });
      continue;
    }
    if ((m = text.match(CHECK))) {
      out.check = m[1];
      continue;
    }
    if ((m = text.match(ASK))) {
      flushNote();
      const head = m[1] || "";
      const day = head.match(new RegExp(`^([${DAYS}])(?:요일)?(?:\\s|$)`));
      pendingAsk = { head, to: m[2] ? m[2].trim() : "", day: day ? day[1] : "", start: "", end: "", minutes: 0, message: "", linkable: false, ...(span(head) || {}) };
      continue;
    }
    note.push(clean(line.replace(/^>\s*/, "")));
  }
  flushNote();

  // 부탁을 표의 빈칸 줄과 잇는다. 이어지지 않는 부탁은 링크로 보내지 않고 문장 복사만 하게 한다.
  // 잇는 조건: 맞는 빈칸이 정확히 하나이고, 그 빈칸이 하원부터 도착까지의 시간 안에 있어야 한다.
  // 조금이라도 애매하면 잇지 않는다. 틀린 시간으로 가족에게 부탁이 가는 것보다 링크가 없는 편이 낫다.
  const gaps = out.rows.filter((r) => r.gap && r.start);
  const win = out.times.length === 1 ? out.times[0].match(/하원 (\d{1,2}:\d\d)\s*→\s*본인 도착 (\d{1,2}:\d\d)/) : null;
  const from = win ? pad(win[1]) : "";
  const until = win ? pad(win[2]) : "";
  for (const ask of out.asks) {
    const headHasTime = /\d{1,2}:\d\d/.test(ask.head);
    let candidates = [];
    if (ask.start) {
      const day = ask.day || (out.week ? "" : out.day);
      candidates = gaps.filter((g) => g.start === ask.start && g.end === ask.end && (!day || g.day === day));
    } else if (!headHasTime) {
      // 제목에 시간이 아예 없을 때만 빈칸이 하나뿐인지로 잇는다. 시간이 적혀 있는데 읽지 못했으면 잇지 않는다.
      candidates = ask.day ? gaps.filter((g) => g.day === ask.day) : gaps;
    }
    let gap = candidates.length === 1 ? candidates[0] : null;
    if (gap && win && (gap.start < from || gap.end > until)) gap = null;
    if (gap && out.week && !gap.day) gap = null;
    if (gap) {
      ask.start = gap.start;
      ask.end = gap.end;
      ask.minutes = gap.minutes;
      ask.day = ask.day || gap.day || out.day;
      ask.linkable = true;
    }
  }

  out.gapCount = out.rows.filter((r) => r.gap).length;
  out.ok = Boolean(out.title) && (out.rows.length > 0 || out.notes.length > 0);
  return out;
}
