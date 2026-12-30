/**
 * 简体中文文案（Agent 专属区：模式、隐私行、模板、补丁建议条与阶段文案）。
 */
export const AGENT_ZONE_MESSAGES: Record<string, string> = {
  // 标题条与模式
  "agent.zone.mode.online": "在线",
  "agent.zone.mode.degraded": "已降级",
  "agent.zone.mode.configured": "已配置",
  "agent.zone.mode.offline": "离线模板",
  "agent.privacy.local": "离线模板 · 本地执行 · 不上传音频",
  "agent.privacy.text": "仅发送文字摘要，不上传音频",
  "agent.privacy.device": "本机处理 · 音频不上传",
  "agent.zone.confirm": "先看差异，再确认全曲应用",
  "agent.zone.auto": "自动准备试听",
  "agent.zone.example": "比如，让人声更清楚一点",

  "agent.scene.choose": "选曲",
  "agent.scene.read": "读取中",
  "agent.scene.diagnose": "听诊",
  "agent.scene.tune": "调音",
  "agent.scene.loading": "正在读取音频…",
  "agent.scene.start": "先选一段声音",
  "agent.scene.hint": "导入后自动诊断，想怎么调，直接说。",
  "agent.scene.sample": "用内置样片试试",
  "agent.scene.pause": "暂停原声",
  "agent.scene.listen": "试听原声",
  "agent.scene.ready": "音频已就绪",
  "agent.scene.band": "关注频段",
  "agent.key.clear": "更清晰",
  "agent.key.harsh": "别太刺耳",
  "agent.key.quiet": "放大弱声",
  "agent.key.noise": "去噪声",
  "agent.key.explain": "看说明",
  "agent.scene.analyze": "分析这段声音的问题在哪",
  "agent.scene.review": "查看方案 · {action}",
  "agent.scene.action.TONE_MUD": "减轻闷感，让声音更清楚",
  "agent.scene.action.TONE_HARSH": "减轻高频刺耳感",
  "agent.scene.action.NOISE_FLOOR_HIGH": "减轻底噪",
  "agent.scene.action.REVERB_HIGH": "去混响，保留自然尾音",
  "agent.scene.action.SIBILANCE_HIGH": "控制齿音，保留咬字",

  "agent.settings.title": "调音助手设置",
  "agent.settings.timeoutMs": "超时 (ms)",
  "agent.settings.maxRetries": "重试次数",
  "agent.settings.maxIterations": "调音迭代",
  "agent.settings.maxTurns": "对话轮数",
  "agent.settings.unlimitedTurns": "0 表示不限",
  "agent.settings.maxToolCalls": "工具调用",
  "agent.settings.saved": "已保存，下次调音生效",
  "agent.settings.saveFailed": "未能保存参数，请检查浏览器存储权限",
  "agent.settings.save": "保存参数",

  // 控制条与输入区
  "agent.clear.action": "清空会话",
  "agent.clear.title": "清空会话",
  "agent.clear.note": "清空后消息、事务与待确认记录会全部移除，参数保持不变。",
  "agent.clear.confirm": "清空",
  "agent.clear.cancel": "取消",
  "agent.zone.inputLabel": "想调整哪里？",
  "agent.zone.evaluation": "最近评估",

  // 快捷模板
  "agent.zone.templates": "快捷模板",
  "agent.template.clear": "让声音更清晰一点",
  "agent.template.harsh": "别太刺耳",
  "agent.template.quiet": "小声的地方提上来",
  "agent.template.noise": "去掉底噪和混响",
  "agent.template.explain": "解释这个模块在做什么",
  "agent.template.explainModule": "解释「{module}」模块在做什么",
  "agent.askModulePrompt": "请帮我调整「{module}」模块，先给建议，不要直接应用。",

  // 阶段
  "agent.zone.stageLabel": "Agent 阶段",
  "agent.stage.understanding": "正在理解你的需求",
  "agent.stage.planning": "正在制定方案",
  "agent.stage.executing": "正在应用修改",
  "agent.stage.evaluating": "正在测量与评估",
  "agent.stage.done": "已完成",
  "agent.stage.awaiting": "等待你确认",
  "agent.stage.error": "执行中断",
  "agent.zone.turn": "第 {turn} 轮",
  "agent.zone.stepMode.direct": "direct",
  "agent.zone.stepMode.suggest": "suggest",
  "agent.zone.stepMode.confirm": "confirm",

  // 审批
  "agent.approval.expired": "已过期，请重新发起请求",
  "agent.approval.remaining": "剩余 {time}",
  "agent.approval.ttl": "5 分钟内有效",

  // 补丁建议条
  "agent.patch.title": "Agent 建议修改 {count} 项参数",
  "agent.patch.view": "查看",
};
