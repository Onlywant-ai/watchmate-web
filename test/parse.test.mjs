import test from "node:test";
import assert from "node:assert/strict";
import { parseAnswer, durationText, isTimetable } from "../public/parse.js";

const DAY = `**화요일 하원 시간표** · 빈칸 1곳, 20분
하원 15:30 → 본인 도착 16:30

| 시간 | 맡는 사람 |
|---|---|
| 15:30-16:10 | 가 보호자 |
| **16:10-16:30** | **빈칸 20분** |

대기: 나 보호자 16:10-16:30 "아마 갈 수 있어"
검산: 필요 60분 = 확정 40분 + 빈칸 20분

가 보호자에게 보낼 문장
> 혹시 오후 4시 10분부터 20분만 더 맡아주실 수 있을까요?

나 보호자 답이 확실해지면 시간표에서 확정으로 고쳐 다시 보내 주세요.`;

const WEEK = `**이번 주 하원 시간표** · 빈칸 2곳, 총 1시간 20분
하원 15:30 → 본인 도착 16:30

| 요일 | 시간 | 맡는 사람 |
|---|---|---|
| 월 | 15:30-16:30 | 할머니 |
| 화 | 15:30-16:10 | 가 보호자 |
|  | **16:10-16:30** | **빈칸 20분** |
| 목 | **15:30-16:30** | **빈칸 1시간** |

대기: 화 나 보호자 16:10-16:30 "아마 갈 수 있을 듯?"
불가: 목 다 보호자
검산 합계: 필요 240분 = 확정 160분 + 빈칸 80분

화 16:10-16:30 · 가 보호자에게 보낼 문장
> 혹시 오후 4시 10분부터 20분만 더 맡아주실 수 있을까요?

목 15:30-16:30 · 받는 사람을 골라 주세요
> 혹시 오후 3시 반부터 4시 반까지 1시간만 맡아주실 수 있을까요?`;

test("하루 시간표", () => {
  const p = parseAnswer(DAY);
  assert.equal(p.ok, true);
  assert.equal(p.title, "화요일 하원 시간표");
  assert.equal(p.summary, "빈칸 1곳, 20분");
  assert.equal(p.day, "화");
  assert.deepEqual(p.times, ["하원 15:30 → 본인 도착 16:30"]);
  assert.equal(p.rows.length, 2);
  assert.deepEqual([p.rows[1].gap, p.rows[1].start, p.rows[1].end, p.rows[1].minutes], [true, "16:10", "16:30", 20]);
  assert.deepEqual(p.people, [{ label: "대기", text: '나 보호자 16:10-16:30 "아마 갈 수 있어"' }]);
  assert.equal(p.check, "필요 60분 = 확정 40분 + 빈칸 20분");
  assert.equal(p.asks.length, 1);
  assert.deepEqual([p.asks[0].to, p.asks[0].day, p.asks[0].start, p.asks[0].end, p.asks[0].minutes], ["가 보호자", "화", "16:10", "16:30", 20]);
  assert.equal(p.asks[0].message, "혹시 오후 4시 10분부터 20분만 더 맡아주실 수 있을까요?");
  assert.equal(p.notes.length, 1);
});

test("주간 시간표", () => {
  const p = parseAnswer(WEEK);
  assert.equal(p.week, true);
  assert.equal(p.rows.length, 4);
  assert.deepEqual(p.rows.map((r) => r.day), ["월", "화", "화", "목"]);
  assert.deepEqual(p.rows.map((r) => r.showDay), ["월", "화", "", "목"]);
  assert.equal(p.asks.length, 2);
  assert.deepEqual([p.asks[0].to, p.asks[0].day, p.asks[0].start], ["가 보호자", "화", "16:10"]);
  assert.deepEqual([p.asks[1].to, p.asks[1].day, p.asks[1].start, p.asks[1].minutes], ["", "목", "15:30", 60]);
});

test("빈칸 없음과 본인이 먼저 오는 날", () => {
  const p = parseAnswer("**화요일 하원 시간표** · 빈칸 없음\n하원 15:30 → 본인 도착 16:30\n\n| 시간 | 맡는 사람 |\n|---|---|\n| 15:30-16:30 | 할머니 |\n\n검산: 필요 60분 = 확정 60분 + 빈칸 0분");
  assert.equal(p.ok, true);
  assert.equal(p.gapCount, 0);
  assert.equal(p.asks.length, 0);
  const q = parseAnswer("**수요일 하원 시간표** · 빈칸 없음\n\n본인이 15:00에 도착해서 하원 15:30부터 직접 맡아요.");
  assert.equal(q.ok, true);
  assert.equal(q.rows.length, 0);
});

test("양식을 되묻는 답은 원문 그대로 보여 준다", () => {
  const p = parseAnswer("금요일 계산에 필요한 값이 둘 빠졌어요.\n\n요일: 금\n하원 시각:");
  assert.equal(p.ok, false);
  assert.ok(p.raw.includes("하원 시각:"));
});

test("부탁을 표의 빈칸과 이어야 링크로 보낼 수 있다", () => {
  const day = parseAnswer(DAY);
  assert.equal(day.asks[0].linkable, true);
  const week = parseAnswer(WEEK);
  assert.deepEqual(week.asks.map((a) => a.linkable), [true, true]);
  // 표에 없는 시간을 말하는 부탁은 문장 복사만 한다
  const odd = parseAnswer(DAY.replace("가 보호자에게 보낼 문장", "화 17:00-17:30 · 가 보호자에게 보낼 문장"));
  assert.equal(odd.asks.length, 1);
  assert.equal(odd.asks[0].linkable, false);
});

test("표기가 조금 달라도 같은 값으로 읽는다", () => {
  const p = parseAnswer(
    "**화요일 하원 시간표** · 빈칸 1곳, 20분\n하원 15:30 → 본인 도착 16:30\n\n| 시간 | 맡는 사람 |\n|---|---|\n| 15:30~16:10 | 가 보호자 |\n| **16:10 – 16:30** | **빈칸 20분** |\n\n화요일 16:10~16:30 · 가 보호자에게 보낼 문장\n> 20분만 더 맡아주실 수 있을까요?",
  );
  assert.deepEqual([p.rows[0].start, p.rows[0].end, p.rows[1].start, p.rows[1].end], ["15:30", "16:10", "16:10", "16:30"]);
  assert.deepEqual([p.asks[0].day, p.asks[0].start, p.asks[0].end, p.asks[0].linkable], ["화", "16:10", "16:30", true]);
});

const withTable = (rows, ask) =>
  `**화요일 하원 시간표** · 빈칸 1곳, 20분\n하원 15:30 → 본인 도착 16:30\n\n| 시간 | 맡는 사람 |\n|---|---|\n${rows}\n\n검산: 필요 60분 = 확정 40분 + 빈칸 20분\n\n${ask}\n> 20분만 더 맡아주실 수 있을까요?`;

test("하원부터 도착까지의 시간을 벗어난 빈칸은 링크로 보내지 않는다", () => {
  // 오후 4시 10분이 4:10으로 적혀 새벽 시간으로 읽히는 경우
  const p = parseAnswer(withTable("| 3:30-4:10 | 가 보호자 |\n| **4:10-4:30** | **빈칸 20분** |", "가 보호자에게 보낼 문장"));
  assert.equal(p.asks.length, 1);
  assert.equal(p.asks[0].linkable, false);
});

test("없는 시각과 뒤집힌 시간은 읽지 않는다", () => {
  const bad = parseAnswer(withTable("| 15:30-16:10 | 가 보호자 |\n| **15:75-16:80** | **빈칸 20분** |", "가 보호자에게 보낼 문장"));
  assert.equal(bad.asks[0].linkable, false);
  assert.equal(isTimetable(bad), false);
  // 제목에 시간이 적혀 있는데 표의 빈칸과 다르면, 빈칸이 하나뿐이어도 잇지 않는다
  const flipped = parseAnswer(withTable("| 15:30-16:10 | 가 보호자 |\n| **16:10-16:30** | **빈칸 20분** |", "화 16:30-16:10 · 가 보호자에게 보낼 문장"));
  assert.equal(flipped.asks[0].linkable, false);
});

test("요일이 없는 부탁은 같은 시간의 빈칸이 두 요일에 있으면 잇지 않는다", () => {
  const p = parseAnswer(
    "**이번 주 하원 시간표** · 빈칸 2곳, 총 40분\n하원 15:30 → 본인 도착 16:30\n\n| 요일 | 시간 | 맡는 사람 |\n|---|---|---|\n| 화 | 15:30-16:10 | 가 보호자 |\n|  | **16:10-16:30** | **빈칸 20분** |\n| 목 | 15:30-16:10 | 가 보호자 |\n|  | **16:10-16:30** | **빈칸 20분** |\n\n검산 합계: 필요 120분 = 확정 80분 + 빈칸 40분\n\n16:10-16:30 · 가 보호자에게 보낼 문장\n> 20분만 더 맡아주실 수 있을까요?",
  );
  assert.equal(p.gapCount, 2);
  assert.equal(p.asks[0].linkable, false);
});

test("반영해도 되는 시간표와 되묻는 글을 가른다", () => {
  assert.equal(isTimetable(parseAnswer(DAY)), true);
  assert.equal(isTimetable(parseAnswer(WEEK)), true);
  assert.equal(isTimetable(parseAnswer("**수요일 하원 시간표** · 빈칸 없음\n\n본인이 15:00에 도착해서 하원 15:30부터 직접 맡아요.")), true);
  // 제목은 시간표인데 내용은 되묻는 글
  assert.equal(isTimetable(parseAnswer("**화요일 하원 시간표** · 확인 필요\n\n도착 시각을 알려 주세요.")), false);
  assert.equal(isTimetable(parseAnswer("도착 시각을 알려 주세요.")), false);
  // 표는 있는데 검산이 없는 답
  assert.equal(isTimetable(parseAnswer("**화요일 하원 시간표** · 빈칸 없음\n\n| 시간 | 맡는 사람 |\n|---|---|\n| 15:30-16:30 | 할머니 |")), false);
});

test("문장이 빠진 부탁은 버린다", () => {
  const p = parseAnswer(DAY.replace("> 혹시 오후 4시 10분부터 20분만 더 맡아주실 수 있을까요?\n", "검산: 필요 60분 = 확정 40분 + 빈칸 20분\n"));
  assert.equal(p.asks.length, 0);
  assert.equal(p.ok, true);
});

test("빈칸이 둘인 날에 시간이 없는 부탁은 링크로 보내지 않는다", () => {
  const p = parseAnswer(
    "**화요일 하원 시간표** · 빈칸 2곳, 총 30분\n하원 15:30 → 본인 도착 16:30\n\n| 시간 | 맡는 사람 |\n|---|---|\n| **15:30-15:40** | **빈칸 10분** |\n| 15:40-16:10 | 가 보호자 |\n| **16:10-16:30** | **빈칸 20분** |\n\n가 보호자에게 보낼 문장\n> 조금 더 맡아주실 수 있을까요?",
  );
  assert.equal(p.gapCount, 2);
  assert.equal(p.asks[0].linkable, false);
});

test("길이 표기", () => {
  assert.equal(durationText(20), "20분");
  assert.equal(durationText(60), "1시간");
  assert.equal(durationText(80), "1시간 20분");
});
