import test from "node:test";
import assert from "node:assert/strict";
import { classifyFund, fetchFundStatus, fetchFundHoldings } from "../lib/eastmoney.mjs";
import { fundLine } from "../lib/agent/synth.mjs";
import { mergeShareClassCards } from "../lib/agent/shareClass.mjs";
import { fillMissingFromPrevious } from "../lib/mergeMetrics.mjs";
import { parseHoldings, validHoldings } from "../lib/holdings.mjs";
import { purchaseMode, purchaseLabel, redeemLabel, beijingDate, searchFunds } from "../frontend/src/fundDisplay.js";

function table(date, extra, ratio, value = "191.52") {
  const cells = (tag, texts) => texts.map((t) => "<" + tag + ">" + t + "</" + tag + ">").join("");
  const prices = extra ? ["最新价", "涨跌幅"] : [];
  return '截止至：<font class="px12">' + date + '</font><table><thead><tr>' +
    cells("th", ["序号", "股票代码", "股票名称", ...prices, "相关资讯", "占净值比例", "持股数", "持仓市值"]) +
    '</tr></thead><tbody><tr>' + cells("td", ["1", "AAPL", "<a>苹果</a>", ...prices, "-", ratio, "0.06", value]) +
    "</tr></tbody></table>";
}

test("050025 只按最新报告的表头解析，不把旧季市值当占比", () => {
  const latest = table("2014-06-30", true, "0.09%");
  const older = table("2014-03-31", false, "0.71%");
  for (const html of [latest + older, older + latest]) {
    assert.deepEqual(parseHoldings(html), { reportDate: "2014-06-30", holdings: [
      { rank: 1, stockCode: "AAPL", stockName: "苹果", ratio: 0.09 },
    ] });
  }
  assert.equal(parseHoldings(older).holdings[0].ratio, 0.71);
});

test("表头漂移、错误比例和跨期脏缓存不能进入持仓结果", () => {
  const sample = table("2026-09-30", true, "8.89%");
  for (const html of [sample.replace("占净值比例", "市值"), sample.replace("8.89%", "878.49"), sample.replace("8.89%", "878.49%"), "异常页面"]) {
    assert.throws(() => parseHoldings(html));
  }
  const { holdings: [h] } = parseHoldings(sample);
  assert.ok(validHoldings([]));
  assert.ok(validHoldings([h]));
  for (const rows of [[h,h], [h,{ ...h, rank: 2 }], [{ ...h, ratio: null }], [h,{ ...h, rank: 2, stockCode: "MSFT", ratio: 95 }]]) {
    assert.equal(validHoldings(rows), false);
  }
});

test("交易状态明确映射，未知、认购期与暂停不能混为开放", () => {
  for (const raw of [null, undefined, "认购期", "暂停", "封闭", "场内交易", "未知", "限购"]) {
    assert.notEqual(purchaseMode(raw), "open");
  }
  assert.equal(purchaseMode("开放"), "open");
  assert.equal(purchaseLabel("subscribe"), "认购期");
  assert.equal(purchaseLabel("unknown"), "待核实");
  assert.equal(purchaseLabel("limit", 5), "限购 5元/日");
  assert.equal(redeemLabel("暂停"), "暂停赎回");
  assert.equal(redeemLabel("开放"), "开放赎回");
  assert.equal(redeemLabel(null), "待核实");
  assert.equal(redeemLabel("封闭"), "封闭期");
  assert.equal(redeemLabel("场内交易"), "场内交易");
  assert.equal(redeemLabel("认购期"), "认购期");
});

test("状态按北京时间显示，刷新成功后不混入昨日状态或限额", () => {
  assert.equal(beijingDate("2026-12-19T23:03:43.911+00:00"), "2026-12-20");
  assert.equal(beijingDate("2026-12-31T16:00:00Z"), "2027-01-01");
  assert.equal(beijingDate("2026-12-19T15:59:59Z"), "2026-12-19");
  assert.equal(beijingDate(null), "—");
  const prev = { statusFetchedAt: "old", redeemStatus: "开放", purchaseLimitYuan: 5 };
  const { fund } = fillMissingFromPrevious({ statusFetchedAt: "new", redeemStatus: null, purchaseLimitYuan: null }, prev);
  assert.equal(fund.redeemStatus, null);
  assert.equal(fund.purchaseLimitYuan, null);
  assert.equal(fillMissingFromPrevious({}, prev).fund.statusFetchedAt, "old");
});

test("003244 搜到美元份额自己的数据，默认保持折叠", () => {
  const cards = mergeShareClassCards([
    { code: "003243", name: "摩根中国世纪人民币", purchaseStatus: "开放", return1y: 6 },
    { code: "003244", name: "摩根中国世纪美元", purchaseStatus: "暂停", return1y: -2 },
  ], { fullShares: true });
  assert.equal(cards.length, 1);
  const [alt] = searchFunds(cards, "003244");
  assert.equal(alt.code, "003244");
  assert.equal(alt.return1y, -2);
  assert.equal(alt.purchaseStatus, "暂停");
  assert.equal(searchFunds(cards, "美元")[0].code, "003244");
  assert.equal(searchFunds(cards, "摩根").length, 1);
});

test("纳指100 与纳斯达克 100 同地区、主题、风险和角色", () => {
  const expected = classifyFund("纳斯达克100ETF联接");
  for (const alias of ["纳指100", "纳指 100", "NASDAQ-100"]) {
    assert.deepEqual(classifyFund(alias + "ETF联接"), expected);
  }
});

test("东财未开放不能误判为开放，投顾明确区分申购与赎回", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ Datas: { SGZT: "暂停申购", SHZT: "暂停赎回" } }));
  const stopped = await fetchFundStatus("019266");
  assert.match(fundLine(stopped), /申购状态 暂停，赎回状态 暂停/);
  fetch.mock.mockImplementation(async () =>
    Response.json({ Datas: { SGZT: "未开放申购", SHZT: "尚未开放赎回" } }));
  const closed = await fetchFundStatus("000001");
  assert.equal(closed.purchaseStatus, "封闭");
  assert.equal(closed.redeemStatus, "封闭");
});

test("东财持仓 JSONP 明确空表允许缓存，异常页面拒绝写入", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response('var apidata={ content:"",arryear:[],curyear:2026};'));
  assert.deepEqual(await fetchFundHoldings("029677"), { holdings: [], reportDate: null });
  fetch.mock.mockImplementation(async () => new Response("请求过于频繁"));
  await assert.rejects(fetchFundHoldings("029677"), /持仓页缺少报告期/);
});
