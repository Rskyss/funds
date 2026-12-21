import { chatCompletion, withModelFallback } from "../ai.mjs";
import { PLANNER_SYSTEM, PLANNER_FALLBACK } from "./prompts.mjs";
import { statusQuery } from "./tradeStatus.mjs";

function normalizeFilter(raw) {
  if (!raw || typeof raw !== "object") return null;
  const arr = (v) => (Array.isArray(v) ? v.filter(Boolean) : v ? [v] : []);
  const num = (v) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
  return {
    region: arr(raw.region),
    theme: arr(raw.theme),
    role: arr(raw.role),
    fundType: arr(raw.fundType),
    risk: arr(raw.risk),
    return1yMin: num(raw.return1yMin),
    return3mMin: num(raw.return3mMin),
    returnYtdMin: num(raw.returnYtdMin),
    discountFeeMax: num(raw.discountFeeMax),
    ageYearsMin: num(raw.ageYearsMin),
    ageYearsMax: num(raw.ageYearsMax),
    ratingMin: num(raw.ratingMin),
    purchaseLimitYuanMin: num(raw.purchaseLimitYuanMin),
    sort: typeof raw.sort === "string" && raw.sort ? raw.sort : "score",
    order: raw.order === "asc" || (!raw.order && raw.sort === "discountFee") ? "asc" : "desc",
    limit: Math.max(1, Math.min(20, Number.isFinite(Number(raw.limit)) ? Number(raw.limit) : 8)),
  };
}

function normalizeCodes(codes) {
  if (!Array.isArray(codes)) return [];
  return Array.from(new Set(codes.map((c) => String(c).trim()).filter((c) => /^\d{6}$/.test(c))));
}

function trimHistory(history, maxTurns = 6) {
  if (!Array.isArray(history)) return [];
  return history.slice(-maxTurns * 2);
}

// 仅在对比对象明确时跳过规划模型。涉及筛选、行情、持仓或指代不清时仍由模型规划。
function directComparison(user, lastCodes, history) {
  if (/筛选|推荐|找出|还有哪些|持仓|持有了|重仓|新闻|行情|消息|最近发生|为什么|原因|事件|走势|预测|剔除|排除|除了|不要|换成|再加|另外/.test(user)) return null;
  const named = normalizeCodes(user.match(/(?<!\d)\d{6}(?!\d|\s*(?:元|美元|万|%|年|个月))/g));
  const refersToPair = /(?:刚才|上面|之前|这|那)(?:的|这|那)?(?:两|2)只/.test(user);
  const previous = history?.at(-1);
  const pairIsCurrent = !previous || lastCodes.every((code) => previous.cards?.some((card) => card.code === code));
  const codes = named.length ? named : refersToPair && pairIsCurrent && lastCodes.length === 2 ? normalizeCodes(lastCodes) : [];
  if (codes.length < 2 || codes.length > 6 || !/对比|比较|区别|差异|哪[一只个]|谁|分别|\bvs\b/i.test(user)) return null;
  return {
    intent: "compare", codes, filter: null, holdingQuery: null,
    needF10: /跟踪|追踪|投什么|投资范围|投资目标|基准|投向/.test(user),
    model: null, _userMessage: user,
  };
}

export async function plan({ user, history = [], lastCodes = [], lastFilters = null, profile = null, creds = null } = {}) {
  if (!user || typeof user !== "string" || !user.trim()) {
    return { ...PLANNER_FALLBACK, conceptQuery: "", _reason: "empty input" };
  }

  const status = statusQuery(user, lastCodes, history);
  if (status) return status;
  const comparison = directComparison(user, lastCodes, history);
  if (comparison) return comparison;

  const contextLines = [];
  if (lastCodes.length) contextLines.push(`lastCodes=${JSON.stringify(lastCodes)}`);
  if (lastFilters) contextLines.push(`lastFilters=${JSON.stringify(lastFilters)}`);
  if (profile) {
    const bits = [];
    if (profile.risk_pref) bits.push(`风险偏好=${profile.risk_pref}`);
    if (profile.horizon) bits.push(`持有期=${profile.horizon}`);
    if (profile.regions && profile.regions.length) bits.push(`已配区域=${profile.regions.join(",")}`);
    if (profile.amount_band) bits.push(`金额=${profile.amount_band}`);
    if (bits.length) contextLines.push(`userProfile(软约束，仅当用户没有显式条件时参考)=${bits.join("; ")}`);
  }
  const contextBlock = contextLines.length ? `# 上下文\n${contextLines.join("\n")}\n\n` : "";

  const turns = trimHistory(history);
  const messages = [
    { role: "system", content: PLANNER_SYSTEM },
    ...turns.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: `${contextBlock}# 本轮用户消息\n${user}` },
  ];

  try {
    const result = await withModelFallback(
      (model) =>
        chatCompletion({
          model,
          messages,
          json: true,
          enableThinking: false,
          temperature: 0.1,
          topP: 0.7,
          maxTokens: 600,
          apiKey: creds?.apiKey,
        }),
      { label: "planner", models: creds?.model ? [creds.model] : undefined }
    );
    const j = result.json || {};
    const intent = ["filter", "compare", "concept", "event", "mixed"].includes(j.intent) ? j.intent : "concept";
    const plan = {
      intent,
      filter: normalizeFilter(j.filter),
      codes: normalizeCodes(j.codes),
      conceptQuery: typeof j.conceptQuery === "string" ? j.conceptQuery.trim() : null,
      eventQuery: typeof j.eventQuery === "string" ? j.eventQuery.trim() : null,
      holdingQuery: typeof j.holdingQuery === "string" && j.holdingQuery.trim() ? j.holdingQuery.trim() : null,
      needF10: Boolean(j.needF10),
      rationale: typeof j.rationale === "string" ? j.rationale : "",
      model: result.model,
      _userMessage: user,
    };

    if (plan.intent === "compare" && !plan.codes.length && lastCodes.length) {
      plan.codes = lastCodes.slice(0, 6);
    }
    if (plan.intent === "filter" && !plan.filter) plan.filter = normalizeFilter({});
    if (plan.intent === "concept" && !plan.conceptQuery) plan.conceptQuery = user.trim();
    if (plan.intent === "event" && !plan.eventQuery) plan.eventQuery = user.trim();

    return plan;
  } catch (err) {
    return {
      ...PLANNER_FALLBACK,
      conceptQuery: user.trim(),
      _reason: `planner failed: ${err.message}`,
    };
  }
}
