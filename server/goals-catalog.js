// 运营短期目标目录 —— 覆盖整个运营漏斗，由用户（决策者）在每个项目上挑选当前方向。
// 每个目标带一句 steering 提示，供 AI 选题/文案生成时对齐，同时驱动 Mock 输出。
const GOAL_CATALOG = [
  { value: "品牌曝光", hint: "扩大认知与种草：追求转发、收藏、话题声量，弱化硬广和转化引导。" },
  { value: "获取用户", hint: "涨粉与关注：钩子强、门槛低，结尾引导点赞收藏和关注账号。" },
  { value: "获取线索", hint: "引导留资/私信/咨询：突出免费领取、评论互动、加微信，制造进一步沟通的理由。" },
  { value: "获取订单", hint: "推动成交：强调真实案例、套餐与报价、限时权益，给出清晰的下单或预约路径。" },
  { value: "入驻合作", hint: "面向渠道/机构/异业伙伴：突出资质、合作分成与共赢，语气偏 B 端与专业。" },
  { value: "复购转介", hint: "面向老客户：强调复购权益、口碑与转介绍激励，唤醒沉默客户。" }
];

const DEFAULT_GOAL = "获取用户";

function goalValues() {
  return GOAL_CATALOG.map((item) => item.value);
}

function goalHint(value) {
  const found = GOAL_CATALOG.find((item) => item.value === value);
  return found ? found.hint : "";
}

function isKnownGoal(value) {
  return GOAL_CATALOG.some((item) => item.value === value);
}

module.exports = { GOAL_CATALOG, DEFAULT_GOAL, goalValues, goalHint, isKnownGoal };
