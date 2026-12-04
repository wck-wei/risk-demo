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
const eventStatus = {
  INCLUDED: "计入", OUTSIDE_WINDOW: "早于窗口", NOT_YET_AVAILABLE: "尚未可见", AT_OR_AFTER_CUTOFF: "到达或晚于观察时点",
};
const decisionName = { ALLOW: "放行", CHALLENGE: "二次验证", REVIEW: "人工复核" };
const inputTable = (prediction) => Object.entries(prediction.inputs).map(([key, value]) => [nameFor[key] || key, num.format(value)]);
const featureTable = (sample) => Object.entries(sample.features).map(([key, value]) => [nameFor[key], num.format(value)]);

function trace(response, event) {
  return response.component_results.component_trace.filter((row) => row.event === event);
}
function data(caption, columns, rows) {
  return { caption, columns, rows };
}
function step(actor, title, text, table = null) {
  return { actor, title, text, table };
}

function chapters(lab) {
  const [early, late] = lab.windows;
  const { offline_before: offline, online_before: old, online_after: active } = lab.warehouse;
  const [before, after] = lab.models;
  const [prediction] = trace(before, "model.predict");
  const [nextPrediction] = trace(after, "model.predict");
  const [pending, ready] = lab.training;
  const { stale, blocked } = lab.quality;
  const staleMeta = stale.component_results.features.feature_meta.repay_capacity_score;
  const [stalePrediction] = trace(stale, "model.predict");
  const events = (window) => data("合成订单事件 · UTC", ["事件", "金额", "发生", "可见", "取舍"],
    window.rows.map((row) => [row.event_id, num.format(row.amount), time(row.occurred_at),
      time(row.available_at), eventStatus[row.status]]));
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
    {
      title: "事件与实时计算",
      description: "一笔订单已经发生，但上报晚到。对比两个决策时点的看见范围。",
      takeaway: "已知客户的空窗口得到 0。未知客户或数据源取不到时属于缺项，二者在风控中含义不同。",
      steps: [
        step("业务系统 → 特征网关", "事件上报和去重", "业务系统重复送来同一个事件编号时，相同内容只记一次。同一编号对应不同内容时，入口会报冲突。", events(early)),
        step("特征计算", "还原 10:00 可见事件",
          `窗口从观察时点向前看 7 天。迟到事件当时尚未可见，累计为 ${num.format(early.amount)}，本次订单${decisionName[early.decision]}。`, events(early)),
        step("特征计算", "重查 10:30 窗口",
          `迟到订单此时已经可见，累计变为 ${num.format(late.amount)}。加上本单后，规则要求${decisionName[late.decision]}。`, events(late)),
        step("审计回溯", "保留两次决策依据", "回放 10:00 的决策时仍按 10:00 的可见数据计算。后续补到的数据影响之后的查询。",
          data("同一客户两次查询 · UTC", ["决策时点", "历史窗口金额", "订单处理"],
            lab.windows.map((window) => [time(window.as_of), num.format(window.amount), decisionName[window.decision]]))),
      ],
    },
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
    {
      title: "训练样本回放",
      description: "沿着历史决策时点拼特征，并在表现期结束后拼表现标签。",
      takeaway: "样本观察时点控制特征可见性，样本集截止时间控制标签能否使用。把两者分开可以避免穿越。",
      steps: [
        step("样本表", "确定观察时点",
          `演示样本为 ${lab.customer} 在 ${time(ready.observed_at)}（UTC）的订单。训练回放从历史事件和上线快照中重建该时点能读到的值。`),
        step("历史特征", "重建当时的输入",
          "稍后到达的订单和后来上线的批次仍然排除。保留特征版本，以便和原决策记录对照。",
          data(`样本特征 · ${ready.feature_version}`, ["历史指标", "值"], featureTable(ready))),
        step("贷后表现", "等待标签成熟",
          "本案例将表现期后的模拟逾期结果作为标签。样本截止时间早于标签可用时间时，该样本还不进入可训练集合。",
          data("标签成熟检查 · UTC", ["样本集截止", "标签可用", "标签", "样本状态"],
            [[time(pending.dataset_cutoff), time(pending.label_available_at), "待观察", "等待标签"],
              [time(ready.dataset_cutoff), time(ready.label_available_at), String(ready.label), "样本就绪"]])),
      ],
    },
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
    previous.disabled = index === 0;
    next.disabled = index + 1 === lesson.steps.length;
    play.textContent = timer !== null ? "暂停" : next.disabled ? "重播" : "播放流程";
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
      if (next.disabled) index = 0;
      timer = window.setInterval(() => {
        index += 1;
        if (index + 1 === lessons[chapter].steps.length) stop();
        render();
      }, 2500);
    }
    render();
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
