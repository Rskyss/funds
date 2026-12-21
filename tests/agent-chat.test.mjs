import test from "node:test";
import assert from "node:assert/strict";
import { plan } from "../lib/agent/planner.mjs";
import { returnFacts } from "../lib/agent/returnFacts.mjs";
import { synthesize, synthesizeStream } from "../lib/agent/synth.mjs";

const creds = { apiKey: "test-only", model: "qwen3.7-plus" };
const funds = [
  { code: "050025", name: "示例甲", return1y: 2.16, return3m: 0 },
  { code: "270042", name: "示例乙", return1y: 4.17, return3m: -1.3 },
];
const codes = funds.map((f) => f.code);
const state = { funds, plan: { intent: "compare", codes } };
const followup = "刚才那两只，哪只近一年收益更高？只列两只的代码和近一年收益率，从高到低排序。";
const filterUser = "筛选近一年收益率大于0的美国科技基金，按近一年收益率降序列出前3只，给代码和近一年收益率。";
const filtered = { funds: [...funds].reverse(), plan: { intent: "filter", filter: { sort: "return1y" } } };

function mockCompletion(t, callback) {
  return t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    const content = callback(body);
    if (!body.stream) return Response.json({ choices: [{ message: { content } }] });
    const frame = JSON.stringify({ choices: [{ delta: { content } }] });
    return new Response("data: " + frame + "\n\ndata: [DONE]\n\n");
  });
}

test("明确对比、两只基金追问和纯收益答复均无需模型请求", async (t) => {
  const fetch = mockCompletion(t, () => { throw Error("unexpected call"); });
  const first = await plan({ user: "对比050025和270042，分别跟踪什么指数？", creds });
  assert.equal(first.intent, "compare");
  assert.equal(first.needF10, true);
  assert.deepEqual(first.codes, codes);
  const second = await plan({ user: followup, lastCodes: codes, history: [{ role: "assistant", cards: funds }], creds });
  assert.deepEqual(second.codes, codes);
  const args = { user: followup, state: { funds, plan: second }, creds };
  let text = "";
  const stream = await synthesizeStream({ ...args, onDelta: (d) => { text += d; } });
  assert.equal(text, "・270042 近1年 +4.17%\n・050025 近1年 +2.16%");
  assert.equal(stream.reply, text);
  assert.equal((await synthesize(args)).reply, text);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(funds.map((f) => f.code), codes);
});

test("持仓、新闻、指代不明及混合任务交给规划模型，规划不启用深度思考", async (t) => {
  const bodies = [];
  mockCompletion(t, (body) => {
    bodies.push(body);
    return JSON.stringify({ intent: "mixed", codes });
  });
  for (const user of ["比较050025和270042的重仓股", "对比050025和270042的最新新闻", "对比050025和270042，再推荐几只", followup]) {
    const p = await plan({ user, creds, lastCodes: codes, history: [{ role: "assistant", content: "新话题" }] });
    assert.equal(p.intent, "mixed");
  }
  assert.equal(bodies.length, 4);
  assert.ok(bodies.every((body) => body.enable_thinking === false && !body.thinking_budget));
});

test("筛选只要求代码和收益时直接按工具顺序展示，一只一行不重复", async (t) => {
  const fetch = mockCompletion(t, () => { throw Error("unexpected call"); });
  const args = { user: filterUser + "只用站内数据。", state: filtered, creds };
  const result = await synthesize(args);
  const deltas = [];
  const stream = await synthesizeStream({ ...args, onDelta: (d) => deltas.push(d) });
  assert.equal(result.reply, "・270042 近1年 +4.17%\n・050025 近1年 +2.16%");
  assert.deepEqual(deltas, [result.reply]);
  assert.equal(stream.reply, result.reply);
  assert.equal(fetch.mock.callCount(), 0);
});

test("筛选正文不依赖模型复述，先推送真实数据，流式、普通回复相同", async (t) => {
  const deltas = [];
  const bodies = [];
  mockCompletion(t, (body) => {
    bodies.push({ ...body, delivered: deltas.length });
    return "这两只目前均限购。";
  });
  const args = { user: filterUser + "请解释风险。", state: filtered, creds };
  const streaming = await synthesizeStream({ ...args, onDelta: (d) => deltas.push(d) });
  const plain = await synthesize(args);
  assert.equal(bodies[0].delivered, 1);
  assert.ok(bodies.every((b) => b.enable_thinking === false && b.model === creds.model));
  assert.equal(streaming.ok, true);
  assert.equal(streaming.reply, "・270042 近1年 +4.17%\n・050025 近1年 +2.16%\n\n这两只目前均限购。");
  assert.equal(streaming.reply, deltas.join(""));
  assert.equal(plain.reply, streaming.reply);
});

test("F10 等待期间已发出的数据不会二次推送，补充分析也不会丢失", async (t) => {
  mockCompletion(t, () => "补充指数信息。");
  const user = "对比050025和270042近一年收益率、跟踪指数。";
  const sentFacts = returnFacts(user, state);
  const deltas = [];
  const result = await synthesizeStream({ user, state, sentFacts, creds, onDelta: (d) => deltas.push(d) });
  assert.deepEqual(deltas, ["补充指数信息。"]);
  assert.equal(result.reply, sentFacts.text + "\n\n" + deltas.join(""));
});

test("收益率带周期，区分负数、零、缺失和停更，不把旧数据排在前面", () => {
  const rows = [...funds, { code: "000003", return1y: null }, { code: "000004", return1y: 99, navStaleDays: 90, navDate: "2026-09-01" }];
  const result = returnFacts("近3个月和今年以来、近1年收益率", { ...state, funds: rows });
  assert.match(result.text, /近3月 0\.00%，近1年 \+2\.16%，今年以来 暂无/);
  assert.match(result.text, /近3月 -1.30%/);
  assert.match(result.text, /000004 净值停更（截至 2026-09-01）/);
  assert.doesNotMatch(result.text, /99.00%|NaN/);
  const sorted = returnFacts("近一年收益从低到高", { ...state, funds: rows });
  assert.ok(sorted.text.startsWith("・050025"));
  assert.match(sorted.text, /000003 近1年 暂无/);
});

test("行情没有检索结果时快速答复，有来源或要求深度分析时保留原推理设置", async (t) => {
  const saved = process.env.DASHSCOPE_ENABLE_THINKING;
  t.after(() => {
    if (saved === undefined) delete process.env.DASHSCOPE_ENABLE_THINKING;
    else process.env.DASHSCOPE_ENABLE_THINKING = saved;
  });
  process.env.DASHSCOPE_ENABLE_THINKING = "1";
  const options = [];
  mockCompletion(t, (body) => {
    options.push(body.enable_thinking);
    return "测试回复";
  });
  const event = { plan: { intent: "event" }, event: { degraded: true }, sources: [] };
  await synthesize({ user: "最近为什么跌", state: event, creds });
  await synthesize({ user: "最近为什么跌", state: { ...event, event: { results: [] }, sources: [{ title: "行情" }] }, creds });
  await synthesizeStream({ user: "深度分析两只基金", state, creds });
  assert.deepEqual(options, [false, true, true]);
});

test("不把区间收益误作定投、预测或年化，不漏掉额外问题", () => {
  for (const user of ["近一年定投收益率", "近3个月的年化收益", "预测未来一年的收益", "不要列近一年收益率", "近一年最大回撤"]) {
    assert.equal(returnFacts(user, state), null);
  }
  assert.equal(returnFacts(followup, { ...state, funds: [funds[0]] }), null);
  assert.equal(returnFacts(followup, { ...state, funds: [] }), null);
  assert.equal(returnFacts("只列代码和近一年收益率、费率", state).onlyReturns, false);
  assert.ok(returnFacts("按收益率排序，给出数值", filtered).text.includes("近1年"));
});

test("模型失败时保留先发出的收益率，明确标记未完成", async (t) => {
  t.mock.method(console, "warn", () => {});
  mockCompletion(t, () => { throw Error("unavailable"); });
  const deltas = [];
  const result = await synthesizeStream({ user: filterUser + "请解释风险。", state: filtered, creds, onDelta: (d) => deltas.push(d) });
  assert.equal(result.ok, false);
  assert.equal(result.reply, deltas.join(""));
  assert.match(result.reply, /270042 近1年 \+4.17%/);
  assert.match(result.reply, /稍后/);
});
