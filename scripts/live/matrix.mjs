// 只从锁定的规范提取验收原文。分支名用于索引，不能替代判据。
export const specHash = "5ba097d54a498778b93cd8417df4b800dd3974307ee4a045941601807c6599c5";
const pad = (i) => String(i).padStart(2, "0");
const range = (prefix, n, first = 1) => Array.from({ length: n }, (_, i) => prefix + pad(i + first));
function rows(text, prefix) {
  return text
    .split("\n")
    .filter((line) => line.startsWith(`| ${prefix}`) && /^\| (?:OUT|[FLTHP])\d/.test(line))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((s) => s.trim()),
    );
}
function section(text, start, end) {
  const a = text.indexOf(start),
    b = text.indexOf(end, a + start.length);
  if (a < 0 || b < a) throw Error("规范未找到章节 " + start);
  return text.slice(a, b).trim();
}
function exact(ids, expected) {
  if (ids.join() !== expected.join()) throw Error(`清单不全 ${expected.filter((id) => !ids.includes(id)).join()}`);
}
function surfaces(value) {
  const names = value.replaceAll("、", "").split("");
  if (names.includes("N") && !names.includes("D")) names.push("D");
  return names;
}
export const clients = {
  W: ["chrome", "msedge"],
  N: ["local"],
  D: ["webview2"],
  R: ["android-chrome", "ios-safari"],
  C: ["cli"],
};
const outBranches = [
  "样片 扫频 语音 强弱交替 双声道差分 四项专业对照 撤销 单项旁路 EQ与耳机同频叠加 无麦克风请求 余量 保护",
  "全零 宽峰 相邻交替 取消 确认 二次编辑 换设备 重启 丢弃草稿 恢复源快照 保留新编辑 误差复算",
  "同名端点 手选 拔插 重连 优先级 冷启动 两物理端点 主混音 虚拟麦克风 干轨 四路径 缺一路拒绝",
  "增强 旁路 紧急静音 恢复系统 退出 静音后归还 归还后静音 系统音量 静音状态 通讯端点 单应用输出",
  "暂停 缺音轨 送错端点 虚拟线缺失 路由闭环 系统静音 总线静音 设备占用 格式读取失败 不可观测 双故障 旁观增强器 只读 复测 隐私 非目标泄漏",
  "设备通知先到 会话断开先到 重复 旧通知迟到 新流打开失败 USB重连 蓝牙重连 HDMI唤醒 格式变化 静音切换",
  "同版本并发 成功重放 切设备 迟到补丁 真实输出 事件收敛",
  "暂停 数字零 总线静音 过期音频块 起始缺帧 静音被覆盖 帧号回绕 2^31 2^32 2^53",
];
const extras = {
  F01: "合法 越界 未知版本 重复 同ID异文 乱序 过期 整批拒绝 状态散列 PCM不变",
  F05: "人声更清楚 低音更足 音量更稳 空间更宽 自定义",
  F07: "AGC NS AEC 仅默认输出 两声卡独立录回",
  F08: "输入 处理后 主输出 过期 静音 左声道 右声道",
  F11: "10段 31段 8段参数 峰型 低架 高架 高通 低通",
  F12: [
    "原声直通",
    ..."流行 电子 现场演出 纯净人声 电影 深夜 网课 游戏 长时间聆听"
      .split(" ")
      .flatMap((p) => ["轻", "标准", "强"].map((i) => p + i)),
  ].join(" "),
  F14: "低沉播音 明亮清透 机器人 电话 对讲机 复古磁带 空间混响 舞台演唱 干端 湿端 关闭恢复",
  F21: "输入过载 无有效声 设备掉线 底噪升高 人声过小 处理链削波 音频中断",
  F22: "亮一点但不刺耳 风扇声小一点 播音腔 背景音乐让人声 电影对白太小 减半 继续 撤销 恢复",
  F26: "写段中断 提交索引中断 关闭中断 导出中断 文件系统 OPFS 无可用后端",
  F33: "capabilities devices status scene route param preset record mute undo watch diagnose render export stop --json --help 超时 幂等重试 本机确认",
};
export function compile(source) {
  const text = source.replaceAll("\r", "");
  if (!text.trimEnd().endsWith("**规范结束 · AudioLens Live 1.1**")) throw Error("缺少规范结束标记");
  const section3 = section(text, "## 3.", "## 4.");
  const stages = rows(section(text, "## 5.", "## 6."), "L").map(([id, dep, criteria]) => ({
    id,
    requires: dep.match(/L\d\d/g) ?? [],
    criteria,
  }));
  exact(
    stages.map((s) => s.id),
    range("L", 13, 0),
  );
  const tests = section(text, "## 7.", "## 8.")
    .split(/^### (?=T\d\d )/m)
    .slice(1)
    .map((t) => ({ id: t.slice(0, 3), criteria: t.split("### 播放增强")[0].trim() }));
  exact(
    tests.map((t) => t.id),
    range("T", 14),
  );
  const trace = new Map();
  for (const [interval, list] of rows(section(text, "### 9.1", "### 9.2"), "F")) {
    const [a, b = a] = interval.match(/\d+/g).map(Number);
    for (const id of range("F", b - a + 1, a)) trace.set(id, list.match(/T\d\d/g));
  }
  const evidence = section(text, "### 8.3", "### 8.4");
  const features = rows(section3, "F").map(([id, stage, face, criteria]) => {
    if (!trace.get(id)?.length) throw Error("未映射 " + id);
    const actions = [
      ...new Set([...criteria.split(/[，。、“”与及]+/).filter(Boolean), ...(extras[id]?.split(" ") ?? [])]),
    ];
    const testIds = [...new Set([...trace.get(id), "T01", "T07", "T10", "T13", "T14"])].sort();
    return {
      id,
      stage,
      surfaces: surfaces(face),
      criteria,
      testIds,
      subcases: actions.map((action, i) => ({ id: `${id}-${pad(i + 1)}`, action })),
      outputs: [],
    };
  });
  exact(
    features.map((f) => f.id),
    range("F", 36),
  );
  const methods = rows(section(text, "### 播放增强子项的实测方法", "## 8."), "OUT");
  const outputs = rows(section3, "OUT").map(([id, parents, phase, face, criteria], i) => {
    const [name, method, assertions] = methods[i];
    if (name !== id) throw Error("缺少测法 " + id);
    const parentIds = parents.split("、"),
      testIds = criteria.match(/T\d\d/g);
    if (!testIds?.length) throw Error("缺少定向测试 " + id);
    for (const parent of parentIds) {
      const f = features.find((f) => f.id === parent);
      if (!f) throw Error(parent);
      f.outputs.push(id);
    }
    return {
      id,
      parentIds,
      stages: phase.split("、"),
      surfaces: surfaces(face),
      criteria,
      testIds,
      method,
      assertions,
      branches: outBranches[i].split(" "),
    };
  });
  exact(
    outputs.map((o) => o.id),
    range("OUT", 8),
  );
  exact(
    [...new Set(features.flatMap((f) => f.testIds))].sort(),
    tests.map((t) => t.id),
  );
  const budget = {
    version: 1,
    specHash,
    tests,
    outputAcceptance: section(text, "### 播放增强子项的实测方法", "## 8."),
    limits: {
      callback: { P0: [0.4, 0.6], P1: [0.4, 0.6], P2: [0.4, 0.6], P3: [0.6, 0.8], P4: [0.6, 0.8], exclusiveMax: 1 },
      roundTripMs: {
        native: [
          [15, 20, 30],
          [30, 40, 60],
          [80, 100, 130],
        ],
        web: [
          [45, 60, 80],
          [60, 80, 100],
          [110, 140, 180],
        ],
      },
      gainMs: [50, 80],
      muteMs: 30,
      queryP99Ms: 100,
      eqDb: 0.3,
      peakDbtp: -0.9,
      replayAbs: 1e-5,
      coverage: { line: 0.95, branch: 0.9, critical: 1 },
    },
    voiceTargets: {
      broadcastSemitones: -4,
      brightnessDbAt8kHz: 3,
      robotHz: 42,
      phoneHz: [300, 3400],
      radioHz: [450, 2900],
      tapeHz: 4,
      stageReflectionsMs: [25, 55],
    },
  };
  const matrix = {
    version: 1,
    specHash,
    seed: 20261220,
    design: section(text, "## 6.", "## 7."),
    clients,
    graphs: rows(section(text, "### 6.2", "### 6.3"), "P"),
    K: {
      kernels: ["rust", "wasm"],
      rates: [44100, 48000, 96000],
      channels: [1, 2],
      blocks: [64, 128, 256, 512, 1024, [1, 127, 240, 17, 480, 513]],
      seconds: 60,
    },
    S: { machines: ["H1", "H2"], surfaces: ["W", "N", "D"], rounds: 3, warmupSeconds: 60, seconds: 600 },
    soak: [
      ["H2", "N", "local", "P4", 24],
      ["H2", "D", "webview2", "P4", 8],
      ["H2", "W", "chrome", "P4", 8],
      ["H2", "W", "msedge", "P4", 8],
      ["H1", "N", "local", "P1", 8],
      ["H1", "W", "chrome", "P1", 8],
    ],
    intermittent: { cycles: 180, seconds: 10800, actions: ["pause", "zero", "mute"] },
  };
  const requirements = {
    version: "1.1",
    specHash,
    features,
    outputs,
    stages,
    tests,
    evidence,
    contract: section(text, "## 4.", "## 5."),
    release: section(text, "## 9.", "## 10."),
  };
  return { requirements, matrix, budget };
}
export function expand({ requirements, matrix }) {
  const cells = [];
  function add(group, tests, sub, machine, face, client, graph, input, layout, rate, period, round, seconds, ids) {
    const cellId = [group, tests.join("+"), sub, machine, face, client, graph, input, layout, rate, period, round].join(
      "_",
    );
    cells.push({
      cellId,
      group,
      tests,
      machine,
      face,
      client,
      graph,
      input,
      layout,
      rate,
      period,
      round,
      seconds,
      requirementIds: ids,
    });
  }
  const graphs = matrix.graphs.map(([name]) => name);
  for (const kernel of matrix.K.kernels)
    for (const graph of graphs)
      for (const rate of matrix.K.rates)
        for (const count of matrix.K.channels)
          for (const block of matrix.K.blocks)
            add(
              "K",
              ["T03"],
              "numeric",
              "adapter",
              kernel === "rust" ? "N" : "W",
              kernel,
              graph,
              "seed20261220",
              `${count}ch`,
              rate,
              [block].flat().join("-"),
              1,
              60,
              ["global"],
            );
  let state = matrix.seed;
  for (const machine of matrix.S.machines)
    for (const face of matrix.S.surfaces)
      for (const client of clients[face]) {
        for (let round = 1; round <= 3; round++) {
          const order = [...graphs];
          for (let i = order.length - 1; i > 0; i--) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            const j = state % (i + 1);
            [order[i], order[j]] = [order[j], order[i]];
          }
          for (const graph of order) {
            const trial = (rate, period) =>
              add(
                "S",
                ["T01", "T11"],
                "steady",
                machine,
                face,
                client,
                graph,
                "wired",
                "A1",
                rate,
                period,
                round,
                660,
                ["global"],
              );
            trial(48000, "actual");
            if (graph <= "P2") trial(44100, "actual");
            if (machine === "H2" && face !== "W" && ["P0", "P2"].includes(graph)) trial(96000, "actual");
            if (machine === "H2" && face === "N" && graph <= "P1") trial(48000, "short");
          }
          if (machine === "H2") {
            add("X", ["T11"], "stress", machine, face, client, "P4", "cpu50", "A2", 48000, "actual", round, 1800, [
              "global",
            ]);
            for (const graph of graphs)
              add(
                "RTL",
                ["T02"],
                "1000marks",
                machine,
                face,
                client,
                graph,
                "split",
                "A2",
                48000,
                face !== "W" && graph <= "P1" ? "short" : "actual",
                round,
                null,
                ["global"],
              );
          }
        }
        if (machine === "H2")
          add(
            "OUT08",
            ["T01", "T11", "T12", "T14"],
            "intermittent",
            machine,
            face,
            client,
            "P2",
            "180cycles",
            "wired",
            48000,
            "actual",
            1,
            10800,
            ["OUT08"],
          );
        add("extra", ["T01"], "mono", machine, face, client, "P0", "mono", "A1", 48000, "actual", 1, 660, ["F02"]);
      }
  for (const [machine, face, client, graph, hours] of matrix.soak)
    add(
      "X",
      ["T12", "T01", "T06", "T11"],
      "soak",
      machine,
      face,
      client,
      graph,
      "loop",
      "A1",
      48000,
      "actual",
      1,
      hours * 3600,
      ["global"],
    );
  for (const f of requirements.features)
    for (const action of f.subcases)
      for (const face of f.surfaces)
        for (const client of clients[face])
          add(
            f.id,
            f.testIds,
            action.id,
            "H2",
            face,
            client,
            "scenario",
            f.stage,
            "scenario",
            "actual",
            "actual",
            1,
            null,
            [f.id],
          );
  for (const o of requirements.outputs)
    for (const face of o.surfaces)
      for (const client of clients[face])
        for (const [i] of o.branches.entries()) {
          const variants =
            o.id === "OUT02"
              ? ["10-31-10", "31-10-31"]
              : o.id === "OUT07"
                ? ["NC", "ND", "CD"].filter((p) => p.includes(face))
                : ["scenario"];
          const n = o.id === "OUT02" || o.id === "OUT07" ? 100 : o.id === "OUT06" ? (i < 5 ? 30 : 10) : 1;
          for (const input of variants)
            for (const rate of o.id === "OUT02" ? [44100, 48000] : ["actual"])
              for (let round = 1; round <= n; round++)
                add(
                  o.id,
                  o.testIds,
                  pad(i + 1),
                  "H2",
                  face,
                  client,
                  "scenario",
                  input,
                  "scenario",
                  rate,
                  "actual",
                  round,
                  null,
                  [o.id, ...o.parentIds],
                );
        }
  if (
    new Set(cells.map((c) => c.cellId)).size !== cells.length ||
    cells.filter((c) => c.group === "K").length !== 360 ||
    cells.filter((c) => c.group === "S").length !== 210
  )
    throw Error("矩阵数量或唯一性错误");
  return cells;
}
