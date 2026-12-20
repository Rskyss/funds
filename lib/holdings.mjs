// 东财一份响应会包含多个季度，旧季度还缺少最新价、涨跌幅两列。
export function validHoldings(rows) {
  if (!Array.isArray(rows) || rows.length > 10) return false;
  const codes = new Set();
  const ranks = new Set();
  let total = 0;
  for (const h of rows) {
    if (!h?.stockCode || !h.stockName || codes.has(h.stockCode)) return false;
    if (!Number.isInteger(h.rank) || h.rank < 1 || h.rank > 10 || ranks.has(h.rank)) return false;
    if (!Number.isFinite(h.ratio) || h.ratio < 0 || h.ratio > 100) return false;
    codes.add(h.stockCode);
    ranks.add(h.rank);
    total += h.ratio;
  }
  return total <= 100 + 1e-8;
}

function cells(row) {
  return Array.from(row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi), ([, html]) =>
    html.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim());
}

export function parseHoldings(content) {
  const dates = [...content.matchAll(/截止至[：:]\s*(?:<font[^>]*>)?\s*(\d{4}-\d{2}-\d{2})/gi)];
  if (!dates.length) throw new Error("持仓页缺少报告期");
  const latest = dates.reduce((a, b) => a[1] >= b[1] ? a : b);
  const section = content.slice(latest.index, dates[dates.indexOf(latest) + 1]?.index);
  const table = section.match(/<table\b[^>]*>[\s\S]*?<\/table>/i)?.[0];
  const rows = (table?.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || []).map(cells);
  const header = rows.shift() || [];
  const [rank, code, name, ratio] = ["序号", "股票代码", "股票名称", "占净值比例"].map((key) => header.indexOf(key));
  if ([rank, code, name, ratio].includes(-1) || !rows.length) throw new Error("持仓表头或数据异常");
  const holdings = rows.slice(0, 10).map((row) => {
    const pct = row[ratio]?.match(/^(\d+(?:\.\d+)?)\s*%$/);
    return {
      rank: Number(row[rank]),
      stockCode: row[code],
      stockName: row[name],
      ratio: pct ? Number(pct[1]) : null,
    };
  });
  if (!validHoldings(holdings)) throw new Error("持仓排名、代码或比例异常");
  return { holdings: holdings.sort((a, b) => a.rank - b.rank), reportDate: latest[1] };
}

export function holdingsText(holdings, reportDate) {
  if (!validHoldings(holdings) || !holdings.length || !reportDate) return "";
  const items = [...holdings].sort((a, b) => a.rank - b.rank)
    .map((h) => h.stockName + "（" + h.stockCode + "） " + h.ratio + "%");
  return "截至 " + reportDate + "，前十大重仓股：" + items.join("、") + "。";
}
