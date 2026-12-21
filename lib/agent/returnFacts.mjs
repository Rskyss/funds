// 只展示站内已有的区间收益，不用模型换算、补零或猜测缺失数据。
const periods = [
  ["return1m", "近1月", /(?:近|过去)(?:[1一]个?|个)月/],
  ["return3m", "近3月", /(?:近|过去)(?:3|三)个?月/],
  ["return6m", "近6月", /(?:近|过去)(?:(?:6|六)个?月|半年)/],
  ["return1y", "近1年", /(?:近|过去)(?:1|一)年|(?:近|过去)12个?月/],
  ["return3y", "近3年", /(?:近|过去)(?:3|三)年/],
  ["returnYtd", "今年以来", /今年|年初至今/],
];

function formatReturn(value) {
  if (!Number.isFinite(value)) return "暂无";
  return (value > 0 ? "+" : "") + value.toFixed(2) + "%";
}

function asksOnlyForReturns(question, period, intent) {
  const match = question.match(/(只|仅)?(?:列出?|给出?|展示|显示|要)[两三几各每这那只的\d]*(?:基金)?代码[和及与、，](.+)$/);
  if (!match || (!match[1] && intent !== "filter")) return false;
  if (/分析|解释|为什么|原因|建议|区别|差多少|说明|点评|风险|申购|赎回|费率|回撤|跟踪|对比/.test(question)) return false;
  const tail = match[2].replace(period, "").replace(/[。！.!？?]$/, "").replace(/[。。，,](?:只|仅)(?:用|看)站内数据$/, "");
  return /^(?:收益率?|涨幅|回报率?|涨跌幅)(?:[，,]?(?:从高到低|从低到高|升序|降序)(?:排序)?)?$/.test(tail);
}

export function returnFacts(user, state) {
  const { plan, funds } = state;
  if (!funds?.length || !["filter", "compare"].includes(plan?.intent) || plan.holdingQuery) return null;
  const question = user.replace(/\s/g, "");
  if (!/收益|涨幅|回报|涨跌幅/.test(question) ||
      /定投|年化|预期|未来|预测|不要.*(?:收益|涨幅|回报)|不看|不列|超额收益|风险收益比|收益债/.test(question)) return null;
  if (plan.intent === "compare" && plan.codes?.some((code) => !funds.some((f) => f.code === code))) return null;
  const fields = periods.filter(([, , pattern]) => pattern.test(question));
  // “按收益率排序，给出数值”没有写周期时，按工具的实际排序周期标注。
  if (!fields.length && plan.intent === "filter") {
    const sortPeriod = periods.find(([key]) => key === plan.filter?.sort);
    if (sortPeriod) fields.push(sortPeriod);
  }
  if (!fields.length) return null;

  // 筛选沿用工具的排序。比较中仅在明确指定单个指标的方向时调整展示顺序。
  const rows = [...funds];
  if (plan.intent === "compare" && fields.length === 1) {
    const key = fields[0][0];
    const direction = /低到高|升序|从小到大|更低|最低/.test(question) ? 1
      : /高到低|降序|从大到小|更高|最高/.test(question) ? -1 : 0;
    const available = (f) => !f.navStaleDays && Number.isFinite(f[key]);
    if (direction) rows.sort((a, b) => available(a) && available(b)
      ? direction * (a[key] - b[key]) : Number(available(b)) - Number(available(a)));
  }

  const text = rows.map((f) => {
    if (f.navStaleDays) return `・${f.code} 净值停更${f.navDate ? "（截至 " + f.navDate + "）" : ""}，不参与比较`;
    const values = fields.map(([key, label]) => label + " " + formatReturn(f[key]));
    return `・${f.code} ${values.join("，")}`;
  }).join("\n");

  // 只有明确限定仅列代码及收益时才结束。其他问题继续由模型回答剩余部分。
  const onlyReturns = fields.length === 1 && !plan.needF10 && asksOnlyForReturns(question, fields[0][2], plan.intent);
  return { text, onlyReturns };
}
