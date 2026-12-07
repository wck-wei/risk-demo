"use strict";

const $ = (selector) => document.querySelector(selector);
const num = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
const pct = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "UTC", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const time = (value) => value ? clock.format(new Date(value)) : "—";
const nameFor = {
  order_amt_7d: "近 7 天订单金额", repay_capacity_score: "还款能力指标", available_credit: "可用额度",
  cust_risk_prob: "客户风险指标", device_risk_score: "设备风险指标", term_months: "申请期限",
};
const routes = { LOCAL: "本地取值", TABLE: "读快照", OUTER_API: "请求计算服务" };
const calendar = new Intl.DateTimeFormat("zh-CN", { timeZone: "UTC", month: "long", day: "numeric" });
const hours = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const date = (value) => calendar.format(new Date(value));
const at = (value) => hours.format(new Date(value));
const dated = (value) => `${date(value)} ${at(value)}`;
const decisionName = { ALLOW: "放行", CHALLENGE: "二次验证", REVIEW: "人工复核" };
const inputTable = (prediction) => Object.entries(prediction.inputs).map(([key, value]) => [nameFor[key] || key, num.format(value)]);

function trace(response, event) {
  return response.component_results.component_trace.filter((row) => row.event === event);
}
function data(caption, columns, rows) {
  return { caption, columns, rows };
}
function step(actor, title, text, table = null, teaching = null) {
  return { actor, title, text, table, teaching };
}

function card(title, value, note, tone = "") {
  return { title, value, note, tone };
}

function orderWindow(window, lateId) {
  const reasons = {
    INCLUDED: ["算进去", "发生在过去 7 天内，查询时平台已经收到。", "in"],
    OUTSIDE_WINDOW: ["已超过 7 天", "记录在平台里，但这次统计只看过去 7 天。"],
    NOT_YET_AVAILABLE: ["平台还没收到", "订单已经发生，查询时这条记录还在上报途中。", "wait"],
    AT_OR_AFTER_CUTOFF: ["不计入历史", "订单发生在查询时刻或之后。"],
  };
  const added = window.rows.filter((row) => row.status === "INCLUDED").map((row) => num.format(row.amount));
  return {
    cards: window.rows.map((row) => {
      const [status, reason, tone] = reasons[row.status];
      const title = row.event_id === lateId ? "迟到的订单" : `${date(row.occurred_at)}的订单`;
      return card(title, `${num.format(row.amount)} · ${status}`,
        `${dated(row.occurred_at)} 发生，${dated(row.available_at)} 收到。${reason}`, tone);
    }),
    summary: `${at(window.as_of)} 查到的近 7 天订单金额 · ${added.length ? added.join(" + ") : "0"} = ${num.format(window.amount)}`,
    records: window.rows.map((row) => `${row.event_id} · ${num.format(row.amount)} · ${reasons[row.status][0]}`),
  };
}

function eventLesson([early, later]) {
  const delayed = early.rows.find((row) => row.status === "NOT_YET_AVAILABLE");
  const earlyView = orderWindow(early, delayed.event_id);
  const laterView = orderWindow(later, delayed.event_id);
  return {
    title: "事件与实时计算",
    description: "同一个客户，间隔半小时查了两次。为什么「近 7 天订单金额」变了？",
    takeaway: "特征值带着查询时间。排查两次查询结果不一致时，先核对它们是否用了同一个查询时点。",
    intervalMs: 11000,
    steps: [
      step("订单系统 → 特征平台", "一笔订单，两种时间", "客户买东西时，订单系统留下一条记录。订单系统把记录传到特征平台，这一步叫上报。两边记下的时间可能不同。", null, {
        heading: `跟踪金额为 ${num.format(delayed.amount)} 的那笔订单`,
        cards: [
          card("客户完成下单", dated(delayed.occurred_at), "订单系统记录了这笔交易。"),
          card("特征平台收到记录", dated(delayed.available_at), "平台从此刻开始可以把这条记录用于计算。", "in"),
        ],
        summary: "同一个订单编号重复上报时，相同内容只用于统计一次。",
      }),
      step("特征平台 → 风控规则", "选时间，算一次", "页面列出事后能核对的订单。切换查询时间，看看当时哪些能用。平台只累加过去 7 天内发生且当时已经收到的订单。", null, {
        heading: "切换查询时间，观察同一笔订单",
        views: [
          { label: `${at(early.as_of)} 第一次查`, ...earlyView },
          { label: `${at(later.as_of)} 半小时后再查`, ...laterView },
        ],
      }),
      step("运维排查", "看到金额变化，查哪里？",
        `两次计算的差额是 ${num.format(later.amount - early.amount)}，正好对应那条晚到的记录。`, null, {
          heading: "排查顺序",
          cards: [
            card("先查请求记录", "客户编号、查询时间", "按同一个客户重放原查询时间，再和之后的结果比较。"),
            card("再查上报记录", "订单编号、发生时间、收到时间", "用订单编号串起订单系统和特征平台，确认何时收到，有没有重复。"),
          ],
          summary: "已知客户的窗口里没有可计入的记录，合计为 0。查不到客户或取数失败应按缺失处理。",
        }),
      step("自测", "替同事解释这笔差额",
        `两次查询之间，为什么合计增加了 ${num.format(delayed.amount)}？`, null, {
          choices: [
            ["客户刚下了一笔新单", `看订单发生时间，这笔单在 ${date(delayed.occurred_at)}就发生了。再看平台收到时间。`],
            ["平台刚收到一笔早就发生的订单", `对。平台在 ${dated(delayed.available_at)} 才收到它，所以第一次查不到，第二次才能算进去。`],
          ],
        }),
    ],
  };
}

function trainingLesson([pending, ready], laterWindow, newerSnapshot, customer) {
  const values = ready.features;
  const repayment = ready.feature_meta.repay_capacity_score;
  const fixedInputs = (sample) => [
    card("下单时的近 7 天订单金额", num.format(sample.features.order_amt_7d), "保持原查询时点。"),
    card("下单时的还款能力指标", num.format(sample.features.repay_capacity_score), `当时已发布的 ${sample.feature_meta.repay_capacity_score.batch} 批次显示，统计期内实还占应还的 ${pct.format(sample.features.repay_capacity_score)}。`),
  ];
  const exportView = (sample) => ({
    label: `${date(sample.dataset_cutoff)}导出`,
    cards: [
      ...fixedInputs(sample),
      sample.label === null
        ? card("后来有没有逾期？", "结果还没出来", "这行先等贷后结果。", "wait")
        : card("后来有没有逾期？", `${sample.label === 1 ? "后来出现逾期" : "后来未出现逾期"} · 标签 ${sample.label}`, "贷后结果已经确认，可以用于训练。", "in"),
    ],
    summary: sample.label === null ? "本次导出 · 等待结果，暂不加入训练数据" : "本次导出 · 原来的题目 + 后来确认的结果，组成一条训练样本",
  });

  return {
    title: "训练样本回放",
    description: "以预测逾期为例，把一笔历史分期整理成一道有答案的练习题。",
    takeaway: "取特征时看原来下单的时间，取结果时看这次导出的时间。两次导出来的结果状态可以不同，原来那一刻的特征值应一致。",
    intervalMs: 11000,
    steps: [
      step("一笔历史分期", "先分清题目和答案",
        `用客户 ${customer} 在 ${dated(ready.observed_at)} 的下单记录举例。客户之后有没有逾期，要等还款一段时间才知道。`, null, {
          heading: "一条训练样本需要两部分",
          cards: [
            card("题目 · 当时知道什么", "特征", "下单时能查到的订单累计、历史还款指标等。"),
            card("答案 · 后来实际怎样", "标签", "贷后确认有没有逾期。1 表示出现逾期，0 表示未出现逾期。结果尚未确认时留空。"),
          ],
        }),
      step("特征平台", "把时间拨回下单那一刻",
        `今天来做训练，也要查回 ${dated(ready.observed_at)} 当时平台能给出的值。这个过程就叫回放。`, null, {
          heading: "找回原来那一刻能查到的两个指标",
          cards: fixedInputs(ready),
          summary: `晚到订单让之后的累计变成 ${num.format(laterWindow.amount)}，新批次也后来才给出 ${num.format(newerSnapshot.value)}。这些值在原下单时尚不可用。`,
          records: [
            `原下单时间 · ${dated(ready.observed_at)}`,
            `实际使用批次 · ${repayment.batch}（${dated(repayment.published_at)} 发布）`,
            `后来发布批次 · ${newerSnapshot.batch}（${dated(newerSnapshot.published_at)} 发布）`,
            `特征版本 · ${ready.feature_version}`,
          ],
        }),
      step("贷后结果 → 训练数据", "换一天导出，看看答案",
        `这里的贷后结果到 ${dated(ready.label_available_at)} 才能取得。点击不同导出日期，比较题目和答案分别有没有变。`, null, {
          heading: "比较两次导出",
          views: [exportView(pending), exportView(ready)],
        }),
      step("运维排查与自测", "核对原下单时间，再查结果",
        "训练数据对不上时，先用原订单号查下单时间与当时上线的特征批次，再查贷后结果是否已经产出。", null, {
          heading: `${date(ready.dataset_cutoff)}导出时，应该给这笔历史订单填哪个累计值？`,
          choices: [
            [num.format(laterWindow.amount), "这是稍后重查时的值，包含原下单时尚未收到的订单。"],
            [num.format(values.order_amt_7d), "对。下单当时只看到了这些订单。后来的导出可以补上逾期结果，题目仍用当时看到的值。"],
          ],
        }),
    ],
  };
}

function chapters(lab) {
  const { offline_before: offline, online_before: old, online_after: active } = lab.warehouse;
  const [before, after] = lab.models;
  const [prediction] = trace(before, "model.predict");
  const [nextPrediction] = trace(after, "model.predict");
  const { stale, blocked } = lab.quality;
  const staleMeta = stale.component_results.features.feature_meta.repay_capacity_score;
  const [stalePrediction] = trace(stale, "model.predict");
  const batches = data("批次链路 · UTC", ["批次", "指标截至", "数仓可用", "线上发布", "指标值"],
    [old, offline].map((row) => [row.batch, time(row.effective_at), time(row.available_at),
      time(row.published_at), num.format(row.value)]));

  return [
    {
      title: "定义与口径",
      description: "先确定业务要问什么，再明确数据、粒度、算法和时效。",
      takeaway: "同一份定义供取数和回溯使用。客户指标、订单指标和设备指标有各自的实体键，粒度或窗口变更时需要确认对规则和模型的影响。",
      steps: [
        step("风控分析", "提出业务问题", "分期申请到来时，经办方需要知道近期交易活跃程度、已有授信还剩多少，以及客户的历史还款情况。",
          data("原始记录与特征的区别", ["业务记录", "加工后的指标", "主要消费者"], [
            ["订单金额及时间", "近 7 天订单金额", "RCMS 规则流"],
            ["账单实还及应还汇总", "还款能力指标", "Magic Cube"],
            ["账户当前额度", "可用额度", "额度规则"],
          ])),
        step("元信息平台", "发布数据口径", "实体键决定向哪个客户取值。定义记录窗口、默认值和允许的数据年龄，发布版本随请求进入审计。",
          data(`目录版本 ${lab.metadata_version} · 特征集 ${lab.version}`, ["指标", "来源", "取数方式", "缺失策略"],
            lab.features.map((feature) => [nameFor[feature.id], feature.label, routes[feature.route],
              feature.critical ? "必需，转备用流程" : `缺项默认 ${num.format(feature.default)}`]))),
        step("特征网关", "按用途组织指标", "规则优先查询额度和近期交易等特征。模型用自己的输入清单另行查询。两者共享同一个请求时点与元信息版本。",
          data("三类数据进入线上决策", ["种类", "本例", "典型特点"], [
            ["实时聚合", "近 7 天订单金额", "根据事件的业务时间滚动计算"],
            ["账户快照", "可用额度", "来源与更新时间影响能否使用"],
            ["批次指标", "还款能力指标", "可追溯到数仓统计口径和发布批次"],
          ])),
      ],
    },
    eventLesson(lab.windows),
    {
      title: "数仓加工与发布",
      description: "查看账单汇总怎样变成按客户、时间和版本可查的线上特征。",
      takeaway: "批次产出和线上发布有时间差。查数问题先核对批次、统计时点、发布时点和业务口径。",
      steps: [
        step("账务明细 → 数仓", "汇总账单事实", "数仓按账单编号去重，排除已作废、尚未记录和窗口外的账单，再按客户汇总近 30 天应还与实还。",
          data("账单汇总", ["批次", "纳入账单", "实还", "应还", "实还 / 应还"],
            [old, offline].map((row) => [row.batch, row.bill_count, num.format(row.paid), num.format(row.due), num.format(row.value)]))),
        step("数仓 → 离线特征", "质量校验与批次产出", "应还为正、实还介于 0 和应还之间，并记录汇总截至时间、可用时间和特征版本。校验通过才允许发布。", batches),
        step("离线特征 → 线上快照", "发布到线上查询",
          `10:00 时数仓已有 ${offline.batch}。线上仍读取 ${old.batch}，新批次到 ${time(active.published_at)}（UTC）才对客户请求可见。`, batches),
        step("特征网关 → Magic Cube", "按决策时点读取",
          "线上查找同版本下已经发布且统计时点最新的快照，并核对时效。晚发布的旧统计批次不会覆盖更新的统计结果。",
          data("模型实际读取的快照 · UTC", ["请求时点", "线上批次", "还款能力"],
            [[time(lab.before), old.batch, num.format(old.value)], [time(lab.after), active.batch, num.format(active.value)]])),
      ],
    },
    {
      title: "在线模型取数",
      description: "跟着一次订单请求，看规则特征与模型特征如何分别到达消费者。",
      takeaway: "对比模型线上日志时，先核对模型版本、特征版本、单项来源与实际入参，再看分数。",
      steps: [
        step("业务 → RCMS", "按规则批取", "引擎选定规则流，批量查询额度、订单窗口等特征。规则完成后才通过 Magic Cube 调用在线模型。",
          data("引擎获取的代表性指标", ["特征", "值", "来源"],
            ["available_credit", "order_amt_7d"].map((key) => [nameFor[key],
              num.format(before.component_results.features.feature_values[key]),
              before.component_results.features.feature_meta[key].source_label]))),
        step("Magic Cube → 特征网关", "按模型输入清单查数",
          `Magic Cube 固定版本 ${prediction.model_version}，仅查询该模型所需输入。次要特征可以使用配置默认值，必需输入持续缺失则进入备用流程。`,
          data("10:00 实际进入推理的向量", ["指标", "值"], inputTable(prediction))),
        step("推理 → 决策引擎", "比较两次模型输出",
          "这组独立演示只切换数仓快照观察时点，规则和模型配置相同。还款能力指标变化后，模拟欺诈概率随之变化。",
          data("在线模型执行结果 · UTC", ["请求时点", "还款能力", "模拟欺诈概率", "最终动作"],
            [[time(lab.before), num.format(prediction.inputs.repay_capacity_score), pct.format(prediction.score), decisionName[before.decision]],
              [time(lab.after), num.format(nextPrediction.inputs.repay_capacity_score), pct.format(nextPrediction.score), decisionName[after.decision]]])),
      ],
    },
    trainingLesson(lab.training, lab.windows[1], active, lab.customer),
    {
      title: "时效与降级",
      description: "对比弱依赖过期和规则强依赖取不到时的处理。",
      takeaway: "可按来源和批次监控延迟、缺失率、默认值使用率，以及线上与训练的数据分布差异。",
      steps: [
        step("特征网关", "发现快照过期",
          `还款能力的快照来自 ${staleMeta.batch}。查询时已超过允许时效（${staleMeta.ttl / 3600} 小时），网关在返回中记录超期。`,
          data("时效证据 · UTC", ["指标", "统计截至", "处理状态"],
            [["还款能力指标", time(staleMeta.calculated_at), "快照过期"]])),
        step("Magic Cube", "按弱依赖策略降级",
          "该指标允许用已配置的中性默认值继续评估，运行日志会同时留下过期和默认值标记。",
          data("模型收到的值", ["指标", "默认值", "业务动作"],
            [["还款能力指标", num.format(stalePrediction.inputs.repay_capacity_score), decisionName[stale.decision]]])),
        step("RCMS", "强依赖不足时分流",
          "可用额度缺失时，引擎无法完成额度规则。本例改走二次验证，未执行模型。",
          data("关键字段缺项", ["指标", "模型执行次数", "业务动作"],
            [["可用额度", trace(blocked, "model.predict").length, decisionName[blocked.decision]]])),
      ],
    },
  ];
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function showCards(target, { cards, summary, records }) {
  const list = document.createElement("dl");
  list.className = "teach-cards";
  list.append(...cards.map(({ title, value, note, tone }) => {
    const item = document.createElement("div");
    item.className = "teach-card";
    item.dataset.tone = tone;
    item.append(element("dt", title), element("dd", value), element("dd", note));
    return item;
  }));
  target.replaceChildren();
  if (summary) {
    const result = element("p", summary);
    result.className = "teach-summary";
    target.append(result);
  }
  target.append(list);
  if (records) {
    const details = document.createElement("details");
    details.className = "teach-records";
    details.append(element("summary", "查看排查字段"), ...records.map((row) => element("p", row)));
    target.append(details);
  }
}

function teach(activity, pause) {
  const panel = $("#teaching");
  panel.hidden = !activity;
  panel.replaceChildren();
  if (!activity) return;
  if (activity.heading) panel.append(element("h4", activity.heading));

  if (activity.cards) {
    const board = document.createElement("div");
    showCards(board, activity);
    panel.append(board);
    return;
  }

  const options = document.createElement("div");
  options.className = "teach-options";
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", activity.heading || "选择答案");
  const output = document.createElement("div");
  output.setAttribute("aria-live", "polite");
  panel.append(options, output);

  const labels = activity.views ? activity.views.map((view) => view.label) : activity.choices.map(([label]) => label);
  const buttons = labels.map((label, index) => {
    const button = element("button", label);
    button.type = "button";
    button.onclick = () => {
      pause();
      show(index);
    };
    return button;
  });
  function show(index) {
    buttons.forEach((button, offset) => button.setAttribute("aria-pressed", String(offset === index)));
    if (activity.views) {
      showCards(output, activity.views[index]);
    } else {
      const feedback = element("p", activity.choices[index][1]);
      feedback.className = "teach-feedback";
      output.replaceChildren(feedback);
    }
  }
  options.append(...buttons);
  if (activity.views) show(0);
  else buttons.forEach((button) => button.setAttribute("aria-pressed", "false"));
}

function start(lessons) {
  let chapter = 0;
  let index = 0;
  let timer = null;
  let chapterButtons = [];
  let stepButtons = [];

  const play = $("#play");
  const previous = $("#previous");
  const next = $("#next");
  const stop = () => {
    window.clearInterval(timer);
    timer = null;
  };

  function renderControls() {
    previous.disabled = index === 0;
    next.disabled = index + 1 === lessons[chapter].steps.length;
    play.textContent = timer !== null ? "暂停" : next.disabled ? "重播" : "播放流程";
  }

  function render() {
    const lesson = lessons[chapter];
    const item = lesson.steps[index];
    $("#progress").textContent = `${index + 1} / ${lesson.steps.length} 步`;
    $("#detail-actor").textContent = item.actor;
    $("#detail-title").textContent = item.title;
    $("#detail-text").textContent = item.text;
    stepButtons.forEach((button, position) => {
      if (position === index) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    });
    teach(item.teaching, () => {
      stop();
      renderControls();
    });
    $("#evidence").hidden = !item.table;
    if (item.table) {
      const { caption, columns, rows } = item.table;
      $("#data-caption").textContent = caption;
      const head = document.createElement("tr");
      head.append(...columns.map((text) => {
        const header = element("th", text);
        header.scope = "col";
        return header;
      }));
      $("#data-head").replaceChildren(head);
      $("#data-body").replaceChildren(...rows.map((cells) => {
        const row = document.createElement("tr");
        row.append(...cells.map((text) => element("td", text)));
        return row;
      }));
    }
    renderControls();
  }

  function select(position) {
    stop();
    chapter = position;
    index = 0;
    const lesson = lessons[chapter];
    $("#lesson-title").textContent = lesson.title;
    $("#lesson-description").textContent = lesson.description;
    $("#takeaway").textContent = lesson.takeaway;
    chapterButtons.forEach((button, offset) => button.setAttribute("aria-pressed", String(offset === chapter)));
    const flow = $("#flow");
    flow.style.setProperty("--steps", lesson.steps.length);
    const nodes = lesson.steps.map((item, offset) => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.append(element("small", item.actor), element("span", item.title));
      button.onclick = () => { stop(); index = offset; render(); };
      row.append(button);
      return row;
    });
    flow.replaceChildren(...nodes);
    stepButtons = nodes.map((node) => node.firstElementChild);
    render();
  }

  chapterButtons = lessons.map((lesson, position) => {
    const button = element("button", lesson.title);
    button.type = "button";
    button.onclick = () => select(position);
    return button;
  });
  $("#chapters").replaceChildren(...chapterButtons);
  previous.onclick = () => { stop(); index -= 1; render(); };
  next.onclick = () => { stop(); index += 1; render(); };
  play.onclick = () => {
    if (timer !== null) {
      stop();
    } else {
      const restarting = next.disabled;
      if (restarting) index = 0;
      const lesson = lessons[chapter];
      timer = window.setInterval(() => {
        index += 1;
        if (index + 1 === lesson.steps.length) stop();
        render();
      }, lesson.intervalMs || 2500);
      if (restarting) render();
    }
    renderControls();
  };
  select(0);
}

if (window.featureLab) {
  start(chapters(window.featureLab));
} else {
  $("#detail-title").textContent = "演示数据未加载";
  $("#detail-text").textContent = "请解压完整交付包后重新打开本页。";
  document.querySelectorAll(".controls button").forEach((button) => { button.disabled = true; });
}
