const modes = new Map([
  ["开放", "open"], ["暂停", "stop"], ["限购", "limit"], ["认购期", "subscribe"],
  ["场内交易", "exchange"], ["封闭", "closed"],
]);

export function purchaseMode(raw) {
  return modes.get(raw) || "unknown";
}

export function purchaseLabel(mode, limit, detail = false) {
  switch (mode) {
    case "open": return detail ? "开放申购" : "可申购";
    case "limit":
      if (!Number.isFinite(limit) || limit <= 0) return "大额限购";
      return "限购 " + (limit >= 10000 ? limit / 10000 + "万" : limit + "元") + "/日";
    case "stop": return "暂停申购";
    case "subscribe": return "认购期";
    case "exchange": return detail ? "场内交易（券商账户买卖）" : "场内交易";
    case "closed": return "封闭期";
    default: return "待核实";
  }
}

export function redeemLabel(raw) {
  switch (raw) {
    case "开放": return "开放赎回";
    case "暂停": return "暂停赎回";
    case "封闭": return "封闭期";
    case "认购期":
    case "场内交易": return raw;
    default: return "待核实";
  }
}

const dateFormatter = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
export function beijingDate(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? dateFormatter.format(ms) : "—";
}

export function searchFunds(funds, query, includeShares = true) {
  const key = query.trim().toLowerCase();
  if (!key) return funds;
  const matches = (f) => [f.code, f.name, f.theme, f.region, f.manager]
    .some((field) => field?.toLowerCase().includes(key));
  // 主卡已命中就保留合并展示，单独搜索其它份额时按其自身代码打开详情。
  if (!includeShares) return funds.filter(matches);
  return funds.flatMap((f) => matches(f) ? [f] : (f.altShares || []).filter(matches));
}
