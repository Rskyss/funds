import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "scheduled-refresh.mjs");

function runScript(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function mock(handler) {
  return new Promise((resolve) => {
    const srv = createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test("刷新脚本：带 token，服务端延迟很久才回响应头也能等到（不受 fetch 5 分钟限制）", async () => {
  let gotToken = null;
  const { srv, base } = await mock((req, res) => {
    gotToken = req.headers["x-refresh-token"];
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 5, fetchedAtText: "2026/9/1 07:00" }));
    }, 1500); // 模拟“跑完才回”
  });
  try {
    const r = await runScript({ APP_BASE_URL: base, DATA_REFRESH_TOKEN: "t0k", REFRESH_TIMEOUT_MS: "10000" });
    assert.equal(r.code, 0, r.err);
    assert.equal(gotToken, "t0k");
    assert.match(r.out, /刷新完成：5 只基金/);
  } finally {
    srv.close();
  }
});

test("刷新脚本：冷却期跳过 → 退出码 0 并说明；401 → 退出码 1", async () => {
  let mode = "cooldown";
  const { srv, base } = await mock((req, res) => {
    if (mode === "cooldown") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 5, fetchedAtText: "x", refreshSkipped: "cooldown" }));
    } else {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "刷新数据需要授权" }));
    }
  });
  try {
    const a = await runScript({ APP_BASE_URL: base, DATA_REFRESH_TOKEN: "t0k" });
    assert.equal(a.code, 0);
    assert.match(a.out, /刚刷新过/);
    mode = "401";
    const b = await runScript({ APP_BASE_URL: base, DATA_REFRESH_TOKEN: "" });
    assert.equal(b.code, 1);
    assert.match(b.err, /HTTP 401/);
  } finally {
    srv.close();
  }
});

test("刷新脚本：超过空闲超时则失败退出（退出码 1）", async () => {
  const { srv, base } = await mock(() => { /* 永不响应 */ });
  try {
    const r = await runScript({ APP_BASE_URL: base, DATA_REFRESH_TOKEN: "t0k", REFRESH_TIMEOUT_MS: "800" });
    assert.equal(r.code, 1);
    assert.match(r.err, /超过/);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test("定时刷新只补缺失短评，优先主卡，遵守上限且冷却时不调用模型", async () => {
  const writes = [];
  let calls = 0;
  let skip = false;
  const { srv, base } = await mock(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/api/funds?")) {
      res.end(JSON.stringify({ total: 3, refreshSkipped: skip ? "cooldown" : null, funds: [
        { code: "000001", name: "已有", aiSummary: "保留原文", altShares: [{ code: "000004", name: "折叠" }] },
        { code: "000002", name: "缺失", aiSummary: null },
        { code: "000003", name: "空白", aiSummary: "  " },
      ] }));
    } else if (req.url === "/chat/completions") {
      calls++;
      res.end(JSON.stringify({ choices: [{ message: { content: "模拟短评" } }] }));
    } else if (req.url.startsWith("/rest/v1/fund_ai_summary") && req.method === "POST") {
      let text = "";
      for await (const chunk of req) text += chunk;
      writes.push(JSON.parse(text));
      res.end("[]");
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  const env = {
    APP_BASE_URL: base, SUPABASE_URL: base, SUPABASE_SECRET_KEY: "test",
    TOKEN_PLAN_API_KEY: "", FALLBACK_DASHSCOPE_API_KEY: "",
    DASHSCOPE_BASE_URL: base, DASHSCOPE_API_KEY: "test", DASHSCOPE_CHAT_MODELS: "test",
  };
  try {
    for (const limit of [0, 1, 3]) {
      const r = await runScript({ ...env, AI_REFRESH_LIMIT: String(limit) });
      assert.equal(r.code, 0, r.err);
      assert.equal(calls, limit === 3 ? 4 : limit);
    }
    skip = true;
    const r = await runScript({ ...env, AI_REFRESH_LIMIT: "10" });
    assert.equal(r.code, 0, r.err);
    assert.equal(calls, 4);
    assert.deepEqual(writes.map((v) => v.code), ["000002", "000002", "000003", "000004"]);
    assert.ok(writes.every((v) => v.summary === "模拟短评"));
  } finally {
    srv.close();
  }
});
