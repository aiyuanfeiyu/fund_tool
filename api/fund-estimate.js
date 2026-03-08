/**
 * Vercel Serverless：代理天天基金估值接口（HTTP），避免前端 HTTPS 混合内容被拦截
 * GET /api/fund-estimate?code=320007
 */
export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  const code = req.query.code;
  if (!code || !String(code).trim()) {
    return res.status(400).json({ error: "缺少参数 code" });
  }
  const cleanCode = String(code).trim();
  const url = `http://fundgz.1234567.com.cn/js/${encodeURIComponent(cleanCode)}.js?rt=${Date.now()}`;
  try {
    const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; FundTool/1)" } });
    const text = await resp.text();
    const match = text.match(/jsonpgz\((.*)\)\s*;?\s*$/);
    if (!match) {
      return res.status(502).json({ error: "接口返回格式异常" });
    }
    const data = JSON.parse(match[1]);
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate");
    return res.status(200).json(data);
  } catch (e) {
    return res.status(502).json({ error: e.message || "请求估值接口失败" });
  }
}
