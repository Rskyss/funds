import test from "node:test";
import assert from "node:assert/strict";
import { plan } from "../lib/agent/planner.mjs";
import { pickCards, replyFacts, synthesize, synthesizeStream } from "../lib/agent/synth.mjs";

const creds = { apiKey: "test-only", model: "qwen3.7-plus" };
const funds = [
  { code: "270042", name: "甲", purchaseStatus: "限购", purchaseLimitYuan: 5, redeemStatus: "开放", return1y: 4.17 },
  { code: "050025", name: "乙", purchaseStatus: "暂停", redeemStatus: "开放", return1y: 2.16 },
];
const codes = funds.map((f) => f.code);
const state = { funds, plan: { intent: "compare", codes } };
const user = "对比270042和050025，分别跟踪什么指数、近一年收益率、当前申购状态？";
const original = "・270042 跟踪纳斯达克100指数，限购5元/日。\n・050025 跟踪标普500指数，暂停申购。\n两者均受美股波动及汇率双向影响，且当前申赎受限，需注意流动性风险。";

function mockText(t, content) {
  return t.mock.method(globalThis, "fetch", async (_, init) => {
    const request = JSON.parse(init.body);
    if (!request.stream) return Response.json({ choices: [{ message: { content } }] });
    // 每个字一个 delta，覆盖“申”“赎”“受”“限”拆成不同事件。
    return new Response([...content].map((ch) =>
      "data: " + JSON.stringify({ choices: [{ delta: { content: ch } }] }) + "\n\n").join(""));
  });
}

test("线上原例：收益已提前发送，模型混写申赎时保留指数并逐只标明真实状态", async (t) => {
  mockText(t, original);
  const sentFacts = replyFacts(user, state);
  assert.match(sentFacts.text, /270042 近1年 \+4.17%/);
  assert.match(sentFacts.text, /050025 暂停申购，开放赎回/);
  const chunks = [sentFacts.text + "\n\n"];
  const result = await synthesizeStream({ user, state, creds, sentFacts, onDelta: (d) => chunks.push(d) });
  const json = await synthesize({ user, state, creds });
  assert.equal(result.ok, true);
  assert.equal(result.reply, json.reply);
  assert.equal(chunks.join(""), result.reply);
  assert.doesNotMatch(result.reply, /申赎受限|暂停赎回|赎回受限/);
  assert.match(result.reply, /270042[^\n]*限购[^\n]*5元[^\n]*开放赎回/);
  assert.match(result.reply, /050025[^\n]*暂停申购[^\n]*开放赎回/);
  assert.match(result.reply, /纳斯达克100指数/);
  assert.match(result.reply, /标普500指数/);
  assert.equal(result.reply.match(/开放赎回/g)?.length, 2);
});

test("仅查交易状态和紧接的追问直接查数据，不需要调用模型", async (t) => {
  const calls = mockText(t, "错误总结");
  const plan1 = await plan({ user: "270042和050025的申购状态如何？", creds });
  assert.equal(plan1.statusOnly, true);
  const args = { user: plan1._userMessage, state: { funds, plan: plan1 }, creds };
  const first = await synthesize(args);
  const follow = await plan({
    user: "那这两只还能赎回吗？", creds, lastCodes: codes,
    history: [{ role: "assistant", content: first.reply, cards: pickCards(state) }],
  });
  assert.equal(follow.statusOnly, true);
  assert.deepEqual(follow.codes, codes);
  const chunks = [];
  const second = await synthesizeStream({ ...args, user: follow._userMessage, state: { plan: follow, funds }, onDelta: (d) => chunks.push(d) });
  assert.equal(second.reply, chunks.join(""));
  assert.equal(first.reply, second.reply);
  assert.equal(first.reply, "・270042 限购（5元/日），开放赎回\n・050025 暂停申购，开放赎回");
  assert.equal(calls.mock.callCount(), 0);
});

test("所有申购与赎回组合独立判定，未知、未返回和无额度不推断", async (t) => {
  const calls = mockText(t, "错误总结");
  const p = await plan({ user: "270042能赎回吗？", creds });
  assert.equal(p.intent, "concept");
  const single = async (rows) => (await synthesize({ user: p._userMessage, state: { funds: rows, plan: p }, creds })).reply;
  for (const [purchaseStatus, buy] of [["开放","开放申购"],["限购","限购（额度待核实）"],["暂停","暂停申购"],["封闭","申购处于封闭期"],[null,"申购状态待核实"]]) {
    for (const [redeemStatus, sell] of [["开放","开放赎回"],["暂停","暂停赎回"],["封闭","赎回处于封闭期"],["未知","赎回状态待核实"],[null,"赎回状态待核实"]]) {
      const reply = await single([{ code: "270042", purchaseStatus, redeemStatus }]);
      assert.equal(reply, "・270042 " + buy + "，" + sell);
    }
  }
  assert.equal(await single([]), "・270042 未查到该份额的交易状态");
  assert.equal(calls.mock.callCount(), 0);
});

test("非交易问题也不放行模型补充的错误状态，未指定的状态缺失时标待核实", async (t) => {
  mockText(t, "两只均不能赎回。注意汇率风险。");
  const rows = [funds[0], { ...funds[1], redeemStatus: null }];
  const chunks = [];
  const result = await synthesizeStream({ user: "两只基金的风险呢？", state: { ...state, funds: rows }, creds, onDelta: (d) => chunks.push(d) });
  assert.equal(chunks.join(""), result.reply);
  assert.doesNotMatch(result.reply, /均不能赎回/);
  assert.match(result.reply, /270042 .*开放赎回/);
  assert.match(result.reply, /050025 .*赎回状态待核实/);
  assert.match(result.reply, /汇率风险/);
});

test("模型只返回冲突状态时正文保留数据，所有片段与最终回复一致", async (t) => {
  mockText(t, "两只申赎均暂停，无法卖出。");
  const chunks = [];
  const result = await synthesizeStream({ user: "对比两只当前申赎情况和投资方向", state, creds, onDelta: (d) => chunks.push(d) });
  assert.equal(chunks.join(""), result.reply);
  assert.equal(result.reply, "・270042 限购（5元/日），开放赎回\n・050025 暂停申购，开放赎回");
});

test("费率、到账说明、无基金的通用概念不被当成具体交易状态", async (t) => {
  const content = "申购费率按渠道确认。赎回到账时间以公告为准。";
  const calls = mockText(t, content);
  const reply = await synthesize({ user: "申购费率和赎回到账时间呢？", state, creds });
  assert.equal(reply.reply, content);
  assert.equal(calls.mock.callCount(), 1);
  const concept = await synthesize({ user: "暂停申购是什么？", state: { plan: { intent: "concept" }, funds: [] }, creds });
  assert.equal(concept.reply, content);
});

test("主卡与折叠份额携带各自的赎回状态", () => {
  const cards = pickCards({ funds: [
    { ...funds[0], name: "测试基金人民币A" },
    { ...funds[1], name: "测试基金美元现汇A", redeemStatus: "暂停" },
  ] });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].redeemStatus, "开放");
  assert.equal(cards[0].altShares[0].redeemStatus, "暂停");
});

test("筛选解释可以保留单独的申购说明，避免重复罗列状态", async (t) => {
  const content = "两只都存在申购限制，注意汇率波动。";
  mockText(t, content);
  const result = await synthesize({ user: "这两只基金怎么样？", state, creds });
  assert.equal(result.reply, content);
});

test("混合问题、费率和含糊指代不走纯状态查询", async (t) => {
  const calls = mockText(t, JSON.stringify({ intent: "concept", codes: [] }));
  for (const question of ["申购是什么？", "这只能赎回吗？", "270042赎回费是多少？", "270042申购时限购的原因是什么？"]) {
    const p = await plan({ user: question, creds, lastCodes: codes, history: [{ role: "assistant", cards: pickCards(state) }] });
    assert.ok(!p.statusOnly);
  }
  assert.equal(calls.mock.callCount(), 4);
});

test("v1.8.3 线上回放：限购不能被补充解释成只能持有或卖出", async (t) => {
  const content = "・270042 跟踪纳斯达克100指数\n・050025 跟踪标普500指数\n\n科技股波动大，270042 近一年回撤超两成；只能持有或卖出。";
  mockText(t, content);
  const chunks = [];
  const args = { user, state, creds };
  const result = await synthesizeStream({ ...args, onDelta: (d) => chunks.push(d) });
  assert.equal(result.reply, (await synthesize(args)).reply);
  assert.equal(chunks.join(""), result.reply);
  assert.doesNotMatch(result.reply, /只能持有|卖出|；$/);
  assert.match(result.reply, /270042 限购（5元\/日），开放赎回/);
  assert.match(result.reply, /标普500指数/);
  assert.match(result.reply, /回撤超两成/);
});

test("交易限制的口语变体不出现在正文，保留费用和其他风险", async (t) => {
  const source = "目前只出不进。仅可卖出。不能再加仓。只能继续持有。申购费率按渠道确认。注意汇率波动。";
  mockText(t, source);
  const result = await synthesize({ user, state, creds });
  assert.doesNotMatch(result.reply, /只出不进|仅可卖出|不能再加仓|只能继续持有/);
  assert.match(result.reply, /申购费率按渠道确认。注意汇率波动。/);
});
