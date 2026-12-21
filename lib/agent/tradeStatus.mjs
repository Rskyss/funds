// 两个方向分别取值。即使同一基金的不同份额也不能共用状态。
const purchaseLabels = new Map([
  ["开放", "开放申购"], ["暂停", "暂停申购"], ["封闭", "申购处于封闭期"],
  ["场内交易", "申购状态为场内交易"], ["认购期", "申购状态为认购期"],
]);
const redeemLabels = new Map([
  ["开放", "开放赎回"], ["暂停", "暂停赎回"], ["封闭", "赎回处于封闭期"],
  ["场内交易", "赎回状态为场内交易"], ["认购期", "赎回状态为认购期"],
]);

export function tradeLine(f) {
  const limit = f.purchaseLimitYuan;
  const buy = f.purchaseStatus === "限购"
    ? Number.isFinite(limit) && limit > 0 ? `限购（${limit}元/日）` : "限购（额度待核实）"
    : purchaseLabels.get(f.purchaseStatus) || "申购状态待核实";
  const sell = redeemLabels.get(f.redeemStatus) || "赎回状态待核实";
  return `・${f.code} ${buy}，${sell}`;
}

export function asksTradeStatus(user) {
  return /申赎|申购(?!费|成本)|赎回(?!费|成本|到账|时间|流程)|限购|交易状态|(?:能否|能不能|可以|还能|能|可)(?:买|卖)|买不了|卖不了/.test(user);
}

// 仅识别目标明确、只问交易状态的消息。混合问题和规则解释仍交给原规划流程。
export function statusQuery(user, lastCodes, history) {
  if (!asksTradeStatus(user)) return null;
  const codes = [...new Set(user.match(/(?<!\d)\d{6}(?!\d)/g) || [])];
  const rest = user.replace(/(?<!\d)\d{6}(?!\d)|[\s，,、。？！?：:]/g, "");
  const other = rest
    .replace(/请问|查询|看看|对比|比较|现在|目前|今天|当前|刚才|上面|之前|这|那|两只|几只|只|基金|的|和|与|都|分别|还/g, "")
    .replace(/是否|可以|能否|能不能|不能|能|可|买入?|卖出?|申赎|交易状态|申购|赎回|限购|状态|情况|开放|暂停|受限|正常|怎么样|如何|吗|呢|了|是|什么/g, "");
  if (other || codes.length > 12) return null;
  if (!codes.length) {
    if (/是什么/.test(rest) && !/这|那|刚才|上面|之前|状态/.test(rest)) return null;
    const cards = history?.at(-1)?.cards;
    const previous = new Set(cards?.flatMap((f) => [f.code, ...(f.altShares || []).map((a) => a.code)]));
    if (!lastCodes.length || !lastCodes.every((c) => previous.has(c))) return null;
    if (/这只|那只/.test(rest) && lastCodes.length !== 1) return null;
    if (/两只/.test(rest) && lastCodes.length !== 2) return null;
    codes.push(...lastCodes);
  }
  return {
    intent: codes.length === 1 ? "concept" : "compare", codes, filter: null,
    conceptQuery: user, needF10: false, statusOnly: true, model: null, _userMessage: user,
  };
}

// 拦截模型自行归纳的交易状态，尤其是跨多个流式片段的“申赎受限”。
// 费用、到账时间及无具体候选基金的概念解释不属于当前交易状态。
function claimsStatus(clause, shown) {
  const text = clause.replace(/[\s*_`]/g, "").replace(/(?:申购|赎回)(?:费率?|成本|到账|时间|流程)/g, "");
  // 这些说法未必出现“申购”或“赎回”，但同样在断言交易权限。
  if (/(?:只|仅)(?:能|可|允许|支持)(?:继续|选择|进行|做)?(?:持有|持仓|卖|买|赎回|申购|减仓|退出)|只[进出买卖]不[进出买卖]/.test(text)) return true;
  if (shown && /(?:无法|不能|不可|不支持|没法|不得)(?:再|继续|新增)?(?:加仓|建仓|买|卖|交易|退出)/.test(text)) return true;
  if (/申[、/和与]?赎|申购[和与及、/]赎回|买卖受限|卖不了|(?:不能|无法)卖/.test(text)) return true;
  // 普通筛选中允许单独说明申购条件，避免为一句限购提示重复列出全部份额。
  if (!shown && !/赎回|卖出/.test(text)) return false;
  if (/限购|买不了|(?:不能|无法)买/.test(text)) return true;
  if (!/申购|赎回|买入|卖出/.test(text)) return false;
  return /开放|暂停|受限|限制|关闭|封闭|正常|不限|不能|可以|不允许|无法|[可能](?:申购|赎回)|不支持|限额|停止|不让|受阻|受影响|困难|不可|不影响|没法/.test(text);
}

export function tradeGuard(funds, shown) {
  let pending = "";
  let included = shown;
  function clean(sentence) {
    const clauses = sentence.split(/[，；]|,(?!\d)/);
    const kept = clauses.filter((part) => !claimsStatus(part, shown));
    if (kept.length === clauses.length) return sentence;
    const rows = included ? "" : "\n" + funds.map(tradeLine).join("\n") + "\n";
    included = true;
    const rest = kept.join("，").trim();
    if (!rest || /^[。！？；]$/.test(rest)) return rows;
    return rows + rest + (/[。！？；]$/.test(rest) ? "" : "。");
  }
  return (chunk, end = false) => {
    pending += chunk;
    const pieces = pending.split(/(?<=[。！？\n])/);
    pending = !end && !/[。！？\n]$/.test(pending) ? pieces.pop() : "";
    return pieces.map(clean).join("");
  };
}
