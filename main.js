const STORAGE_KEY = "fund_portfolio_v1";
const AUTO_REFRESH_INTERVAL_MS = 60_000; // 1 分钟刷新一次

/**
 * 从本地存储读取持仓列表
 */
function loadPortfolio() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data;
  } catch {
    return [];
  }
}

/**
 * 保存持仓列表到本地存储
 */
function savePortfolio(portfolio) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(portfolio));
}

/**
 * 调用天天基金估值接口
 * - 部署在 Vercel 等 HTTPS 环境时走同源 /api/fund-estimate 代理，避免混合内容被拦截
 * - 本地 file:// 打开时走 JSONP，直接请求 http://fundgz.1234567.com.cn
 */
function fetchFundEstimate(code) {
  const cleanCode = String(code || "").trim();
  if (!cleanCode) {
    return Promise.reject(new Error("基金代码不能为空"));
  }

  var apiUrl = "/api/fund-estimate?code=" + encodeURIComponent(cleanCode);
  return fetch(apiUrl)
    .then(function (r) {
      if (!r.ok) throw new Error("请求失败");
      return r.json();
    })
    .catch(function () {
      return new Promise(function (resolve, reject) {
        var script = document.createElement("script");
        var url =
          "http://fundgz.1234567.com.cn/js/" +
          encodeURIComponent(cleanCode) +
          ".js?rt=" +
          Date.now();
        var previous = window.jsonpgz;
        var handled = false;
        window.jsonpgz = function (data) {
          handled = true;
          script.remove();
          if (previous) window.jsonpgz = previous;
          else delete window.jsonpgz;
          if (!data || typeof data !== "object") {
            reject(new Error("未获取到基金数据"));
            return;
          }
          resolve(data);
        };
        script.onerror = function () {
          script.remove();
          if (previous) window.jsonpgz = previous;
          else delete window.jsonpgz;
          if (!handled) reject(new Error("请求基金估值接口失败"));
        };
        document.body.appendChild(script);
        setTimeout(function () {
          if (handled) return;
          script.remove();
          if (previous) window.jsonpgz = previous;
          else delete window.jsonpgz;
          reject(new Error("请求超时"));
        }, 10000);
      });
    });
}

/**
 * 从东方财富 pingzhongdata 接口获取基金历史净值中“最新已公布净值”
 * 示例：https://fund.eastmoney.com/pingzhongdata/320007.js
 * 该 JS 会在全局挂载 Data_netWorthTrend 数组
 */
function fetchLatestNavFromProfile(code) {
  return new Promise((resolve, reject) => {
    const cleanCode = String(code || "").trim();
    if (!cleanCode) {
      reject(new Error("基金代码不能为空"));
      return;
    }

    const previousData = window.Data_netWorthTrend;
    const script = document.createElement("script");
    const url =
      "https://fund.eastmoney.com/pingzhongdata/" +
      encodeURIComponent(cleanCode) +
      ".js?rt=" +
      Date.now();

    script.src = url;
    script.onload = () => {
      try {
        const arr = window.Data_netWorthTrend;
        if (!Array.isArray(arr) || arr.length === 0) {
          throw new Error("未获取到历史净值数据");
        }
        const last = arr[arr.length - 1];
        const ts = last.x || last[0];
        const nav = last.y || last[1];
        if (!ts || !nav) {
          throw new Error("历史净值数据格式异常");
        }
        const d = new Date(ts);
        const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
          2,
          "0"
        )}-${String(d.getDate()).padStart(2, "0")}`;
        resolve({ nav: Number(nav), date: iso });
      } catch (err) {
        reject(err);
      } finally {
        script.remove();
        // 尽量恢复现场，避免污染全局
        if (previousData !== undefined) {
          window.Data_netWorthTrend = previousData;
        } else {
          delete window.Data_netWorthTrend;
        }
      }
    };

    script.onerror = () => {
      script.remove();
      if (previousData !== undefined) {
        window.Data_netWorthTrend = previousData;
      } else {
        delete window.Data_netWorthTrend;
      }
      reject(new Error("获取基金历史净值失败"));
    };

    document.body.appendChild(script);
  });
}

/**
 * 根据估值数据和持仓金额计算预估收益（以当日涨跌幅估算）
 */
function calcEstimatedProfit(amount, gszzl) {
  const numAmount = Number(amount) || 0;
  const numPercent = Number(gszzl) || 0;
  return (numAmount * numPercent) / 100;
}

function formatDateLabel(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-");
  const mm = Number(m) || 0;
  const dd = Number(d) || 0;
  if (!mm || !dd) return isoDate;
  return `${mm}月${dd}日`;
}

/**
 * 根据基金代码 + 名称推断：
 * - fundType: 基金类型（如：混合型-偏股、指数型等）
 * - category: 方向 / 行业（如：半导体、白酒）
 * - style: 风格（如：成长、价值）
 *
 * 规则以名称关键字为主，并允许针对个别基金代码进行精细覆写。
 */
function inferFundMeta(code, name) {
  const id = String(code || "").trim();
  const n = (name || "").replace(/\s+/g, "");

  // 1. 基金类型
  let fundType = "";
  if (/货币|现金/.test(n)) {
    fundType = "货币型";
  } else if (/纯债|债券/.test(n)) {
    fundType = "债券型";
  } else if (/指数|ETF|LOF/i.test(n)) {
    fundType = "指数型";
  } else if (/混合/.test(n)) {
    fundType = "混合型";
    if (/偏股/.test(n) || (/成长/.test(n) && /混合/.test(n))) {
      fundType = "混合型-偏股";
    } else if (/偏债/.test(n)) {
      fundType = "混合型-偏债";
    }
  } else if (/股票/.test(n)) {
    fundType = "股票型";
  } else {
    fundType = "其他";
  }

  // 2. 风格（成长 / 价值 / 红利等）
  let style = "";
  if (/成长/.test(n)) {
    style = "成长";
  } else if (/价值/.test(n)) {
    style = "价值";
  } else if (/红利|分红|高股息/.test(n)) {
    style = "红利";
  } else if (/稳健|均衡/.test(n)) {
    style = "均衡";
  }

  // 3. 行业 / 方向（默认从名称中提取）
  let category = "";
  const mapping = [
    ["半导体", "半导体"],
    ["芯片", "半导体"],
    ["集成电路", "半导体"],
    ["白酒", "白酒"],
    ["消费", "消费"],
    ["医药", "医药"],
    ["新能源", "新能源"],
    ["科技", "科技"],
    ["电子", "电子"],
    ["军工", "军工"],
    ["环保", "环保"],
    ["地产", "地产"],
    ["不动产", "不动产"],
    ["金融", "金融"],
    ["银行", "银行"],
    ["证券", "券商"],
    ["券商", "券商"],
    ["红利", "红利"],
    ["高股息", "高股息"],
  ];

  for (const [kw, label] of mapping) {
    if (n.includes(kw)) {
      category = label;
      break;
    }
  }

  if (!category) {
    const m = n.match(/中证(.+?)指数/);
    if (m && m[1]) {
      category = m[1];
    }
  }

  // 4. 针对部分基金代码进行精细覆写（示例：320007 -> 半导体 / 成长 / 混合型-偏股）
  const overrides = {
    "320007": {
      fundType: "混合型-偏股",
      category: "半导体",
      style: "成长",
    },
  };
  if (id && Object.prototype.hasOwnProperty.call(overrides, id)) {
    const o = overrides[id];
    fundType = o.fundType || fundType;
    category = o.category || category;
    style = o.style || style;
  }

  return { fundType, category, style };
}

/**
 * 渲染持仓列表到表格
 */
function renderTable(portfolio) {
  const tbody = document.getElementById("fund-tbody");
  tbody.innerHTML = "";

  portfolio.forEach((item, index) => {
    const tr = document.createElement("tr");

    const profit = calcEstimatedProfit(item.amount, item.gszzl);
    const realized = Number(item.realizedProfit) || 0;
    const isUp = Number(item.gszzl) > 0;
    const isDown = Number(item.gszzl) < 0;

    tr.innerHTML = `
      <td>${index + 1}</td>
      <td>${item.code || ""}</td>
      <td>${item.name || ""}</td>
      <td class="text-right">
        ${item.dwjz ? Number(item.dwjz).toFixed(4) : "-"}
        ${
          item.dwjzDate
            ? `<div class="muted">${formatDateLabel(item.dwjzDate)}</div>`
            : ""
        }
      </td>
      <td class="text-right">
        ${item.gsz ? Number(item.gsz).toFixed(4) : "-"}
        ${
          item.gszDate
            ? `<div class="muted">${formatDateLabel(item.gszDate)}</div>`
            : ""
        }
      </td>
      <td class="text-right ${
        isUp ? "changes-up" : isDown ? "changes-down" : "muted"
      }">
        ${item.gszzl === undefined || item.gszzl === null || item.gszzl === ""
          ? "-"
          : Number(item.gszzl).toFixed(2) + "%"}
      </td>
      <td class="text-right">
        <input
          type="number"
          class="editable-input"
          value="${item.amount ?? ""}"
          min="0"
          step="0.01"
          data-role="amount-input"
        />
      </td>
      <td class="text-right">
        <input
          type="number"
          class="editable-input"
          value="${realized ? realized.toFixed(2) : ""}"
          placeholder="可手动填写"
          step="0.01"
          data-role="realized-input"
        />
      </td>
      <td class="text-right ${
        profit > 0 ? "changes-up" : profit < 0 ? "changes-down" : "muted"
      }">
        ${profit ? profit.toFixed(2) : "-"}
      </td>
      <td>
        ${
          item.fundType
            ? `<div class="chip type">${item.fundType}</div>`
            : ""
        }
        <input
          type="text"
          class="editable-input"
          value="${item.category ?? ""}"
          placeholder="如：半导体"
          data-role="category-input"
        />
      </td>
      <td>
        <input
          type="text"
          class="editable-input"
          value="${item.style ?? ""}"
          placeholder="如：成长"
          data-role="style-input"
        />
      </td>
      <td>
        <span class="status-badge ${
          item.status === "final"
            ? "status-final"
            : item.status === "error"
            ? "status-error"
            : "status-estimated"
        }">
          ${
            item.status === "final"
              ? "已更新"
              : item.status === "error"
              ? "异常"
              : "估算中"
          }
        </span>
      </td>
      <td>
        <button class="btn small secondary" data-role="refresh-row">刷新</button>
        <button class="btn small danger" data-role="delete-row">删除</button>
      </td>
    `;

    // 行内事件绑定
    tr.querySelector('[data-role="amount-input"]').addEventListener(
      "change",
      (e) => {
        const value = Number(e.target.value) || 0;
        portfolio[index].amount = value;
        savePortfolio(portfolio);
        renderSummary(portfolio);
        renderTable(portfolio);
      }
    );

    const realizedInput = tr.querySelector('[data-role="realized-input"]');
    if (realizedInput) {
      realizedInput.addEventListener("change", (e) => {
        const v = e.target.value.trim();
        portfolio[index].realizedProfit =
          v === "" ? 0 : Number(v) || 0;
        savePortfolio(portfolio);
        renderSummary(portfolio);
        renderTable(portfolio);
      });
    }

    tr.querySelector('[data-role="category-input"]').addEventListener(
      "change",
      (e) => {
        portfolio[index].category = e.target.value.trim();
        savePortfolio(portfolio);
      }
    );

    tr.querySelector('[data-role="style-input"]').addEventListener(
      "change",
      (e) => {
        portfolio[index].style = e.target.value.trim();
        savePortfolio(portfolio);
      }
    );

    tr.querySelector('[data-role="refresh-row"]').addEventListener(
      "click",
      async () => {
        await refreshSingleFund(portfolio, index);
      }
    );

    tr.querySelector('[data-role="delete-row"]').addEventListener(
      "click",
      () => {
        if (!confirm("确认删除该基金持仓吗？")) return;
        portfolio.splice(index, 1);
        savePortfolio(portfolio);
        renderSummary(portfolio);
        renderTable(portfolio);
      }
    );

    tbody.appendChild(tr);
  });
}

/**
 * 渲染汇总信息
 */
function renderSummary(portfolio) {
  const container = document.getElementById("portfolio-summary");
  const totalAmount = portfolio.reduce(
    (sum, item) => sum + (Number(item.amount) || 0),
    0
  );
  const totalProfit = portfolio.reduce(
    (sum, item) =>
      sum + calcEstimatedProfit(item.amount, item.gszzl),
    0
  );

  container.innerHTML = `
    <div class="summary-item">
      <span class="summary-label">持仓基金数：</span>
      <span class="summary-value">${portfolio.length}</span>
    </div>
    <div class="summary-item">
      <span class="summary-label">总持仓金额：</span>
      <span class="summary-value">${totalAmount.toFixed(2)} 元</span>
    </div>
    <div class="summary-item">
      <span class="summary-label">当日预估收益：</span>
      <span class="summary-value ${
        totalProfit > 0 ? "changes-up" : totalProfit < 0 ? "changes-down" : "muted"
      }">${totalProfit.toFixed(2)} 元</span>
    </div>
  `;
}

/**
 * 刷新单只基金数据
 */
async function refreshSingleFund(portfolio, index) {
  const item = portfolio[index];
  if (!item) return;

  try {
    const estimate = await fetchFundEstimate(item.code);
    let profile = null;
    try {
      profile = await fetchLatestNavFromProfile(item.code);
    } catch {
      profile = null;
    }

    const today = new Date();
    const todayStr = today.toISOString().slice(0, 10);

    // 以历史数据中的“最新已公布净值”作为基准最新净值
    let latestNav = estimate.dwjz;
    let latestNavDate = estimate.jzrq;
    if (profile && profile.nav) {
      latestNav = profile.nav;
      latestNavDate = profile.date;
    }

    let gzDate = null;
    if (estimate.gztime && typeof estimate.gztime === "string") {
      const m = estimate.gztime.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) gzDate = m[1];
    }

    let gsz = estimate.gsz;
    let gszzl = estimate.gszzl;
    let gszDate = gzDate;

    // 如果估值时间不是今天（非交易日或未更新），则直接用最新已公布净值替代估值
    if (!gzDate || gzDate !== todayStr) {
      gsz = latestNav;
      gszzl = 0;
      gszDate = latestNavDate;
    }

    portfolio[index] = {
      ...item,
      code: estimate.fundcode,
      name: estimate.name,
      dwjz: latestNav,
      dwjzDate: latestNavDate,
      gsz,
      gszDate,
      gszzl,
      gztime: estimate.gztime,
      jzrq: estimate.jzrq,
      status: item.status === "final" ? "final" : "estimated",
    };
    savePortfolio(portfolio);
    renderSummary(portfolio);
    renderTable(portfolio);
  } catch (err) {
    console.error(err);
    portfolio[index].status = "error";
    savePortfolio(portfolio);
    renderSummary(portfolio);
    renderTable(portfolio);
  }
}

/**
 * 刷新全部基金数据（串行，避免 JSONP 回调冲突）
 */
async function refreshAll(portfolio) {
  for (let i = 0; i < portfolio.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await refreshSingleFund(portfolio, i);
  }
}

/**
 * 同步当日净值：将当日估值视为已确认净值，并标记“已更新”
 * 简化处理：把当前 gsz 写入 dwjz，并将涨跌幅清零，状态设为 final
 */
function syncTodayAsFinal(portfolio) {
  const todayStr = new Date().toISOString().slice(0, 10);
  portfolio.forEach((item) => {
    if (!item.gsz) return;
    const dayProfit = calcEstimatedProfit(item.amount, item.gszzl);
    item.realizedProfit =
      (Number(item.realizedProfit) || 0) + (Number(dayProfit) || 0);
    item.dwjz = item.gsz;
    item.dwjzDate = todayStr;
    item.gszzl = 0;
    item.gszDate = todayStr;
    item.status = "final";
    item.settleDate = todayStr;
  });
  savePortfolio(portfolio);
  renderSummary(portfolio);
  renderTable(portfolio);
}

/**
 * 初始化页面事件
 */
function setup() {
  const portfolio = loadPortfolio();
  renderSummary(portfolio);
  renderTable(portfolio);

  const addForm = document.getElementById("add-form");
  const codeInput = document.getElementById("fund-code-input");
  const amountInput = document.getElementById("fund-amount-input");
  const messageEl = document.getElementById("add-form-message");
  const refreshAllBtn = document.getElementById("refresh-all-btn");
  const syncTodayBtn = document.getElementById("sync-today-btn");

  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    messageEl.textContent = "";
    messageEl.className = "form-message";

    const code = codeInput.value.trim();
    if (!code) {
      messageEl.textContent = "请输入基金代码";
      messageEl.classList.add("error");
      return;
    }

    if (portfolio.some((p) => p.code === code)) {
      messageEl.textContent = "该基金已在持仓列表中";
      messageEl.classList.add("error");
      return;
    }

    try {
      messageEl.textContent = "正在查询基金信息...";
      const estimate = await fetchFundEstimate(code);
      let profile = null;
      try {
        profile = await fetchLatestNavFromProfile(code);
      } catch {
        profile = null;
      }

      const today = new Date();
      const todayStr = today.toISOString().slice(0, 10);

      let latestNav = estimate.dwjz;
      let latestNavDate = estimate.jzrq;
      if (profile && profile.nav) {
        latestNav = profile.nav;
        latestNavDate = profile.date;
      }

      let gzDate = null;
      if (estimate.gztime && typeof estimate.gztime === "string") {
        const m = estimate.gztime.match(/^(\d{4}-\d{2}-\d{2})/);
        if (m) gzDate = m[1];
      }

      let gsz = estimate.gsz;
      let gszzl = estimate.gszzl;
      let gszDate = gzDate;

      if (!gzDate || gzDate !== todayStr) {
        gsz = latestNav;
        gszzl = 0;
        gszDate = latestNavDate;
      }

      const amount =
        amountInput.value.trim() === ""
          ? 0
          : Number(amountInput.value) || 0;

      const inferred = inferFundMeta(code, estimate.name);

      const newItem = {
        code: estimate.fundcode,
        name: estimate.name,
        dwjz: latestNav,
        dwjzDate: latestNavDate,
        gsz,
        gszDate,
        gszzl,
        gztime: estimate.gztime,
        jzrq: estimate.jzrq,
        amount,
        fundType: inferred.fundType,
        category: inferred.category,
        style: inferred.style,
        status: "estimated",
      };

      portfolio.push(newItem);
      savePortfolio(portfolio);
      renderSummary(portfolio);
      renderTable(portfolio);

      messageEl.textContent = "添加成功";
      messageEl.classList.add("success");
      addForm.reset();
    } catch (err) {
      console.error(err);
      messageEl.textContent = "查询失败，请检查基金代码是否正确或稍后重试";
      messageEl.classList.add("error");
    }
  });

  refreshAllBtn.addEventListener("click", async () => {
    await refreshAll(portfolio);
  });

  syncTodayBtn.addEventListener("click", () => {
    if (!portfolio.length) return;
    if (
      confirm(
        "该操作会把当前预估净值视为今日最终净值，并标记为“已更新”，确认继续？"
      )
    ) {
      syncTodayAsFinal(portfolio);
    }
  });

  // 自动定时刷新
  setInterval(() => {
    if (!document.hidden && portfolio.length > 0) {
      refreshAll(portfolio);
    }
  }, AUTO_REFRESH_INTERVAL_MS);
}

document.addEventListener("DOMContentLoaded", setup);

