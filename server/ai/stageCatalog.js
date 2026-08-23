const AI_STAGE_SPECS = Object.freeze({
  topic: Object.freeze({ label: "选题生成", capability: "reasoning", taskType: "选题生成" }),
  material: Object.freeze({ label: "素材整理", capability: "text_generation", taskType: "素材整理" }),
  content: Object.freeze({ label: "文案生成", capability: "text_generation", taskType: "文案生成" }),
  review: Object.freeze({ label: "内容审核", capability: "review", taskType: "风险审核" }),
  retro: Object.freeze({ label: "数据复盘", capability: "reasoning", taskType: "数据复盘" }),
  video_script: Object.freeze({ label: "视频脚本", capability: "text_generation", taskType: "video_script" }),
  storyboard_generate: Object.freeze({ label: "自动分镜", capability: "text_generation", taskType: "storyboard_generate" }),
  shot_prompt_generate: Object.freeze({ label: "镜头提示词", capability: "text_generation", taskType: "shot_prompt_generate" }),
  shot_route: Object.freeze({ label: "镜头路由", capability: "text_generation", taskType: "shot_route" }),
  asset_rank: Object.freeze({ label: "素材排序", capability: "text_generation", taskType: "asset_rank" }),
  storyboard_review: Object.freeze({ label: "分镜审核", capability: "review", taskType: "storyboard_review" }),
  video_generate: Object.freeze({ label: "视频生成", capability: "video_generation", taskType: "video_generate", reserved: true }),
  final_review: Object.freeze({ label: "成片审核", capability: "review", taskType: "final_review", reserved: true })
});

function stageSpec(stageKey) {
  return AI_STAGE_SPECS[stageKey] || null;
}

module.exports = { AI_STAGE_SPECS, stageSpec };
