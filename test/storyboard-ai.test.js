const test = require("node:test");
const assert = require("node:assert/strict");

const {
  NODE_TYPES,
  validateStoryboardOutput
} = require("../server/storyboardSchemas");
const {
  composeStoryboardPrompt,
  executeStoryboardNode
} = require("../server/storyboardAi");
const { callRealModel } = require("../server/modelGateway");

test("exports exactly the six structured storyboard node types", () => {
  assert.deepEqual([...NODE_TYPES], [
    "video_script",
    "storyboard_generate",
    "shot_prompt_generate",
    "shot_route",
    "asset_rank",
    "storyboard_review"
  ]);
});

test("composes isolated system and user prompts from server-safe consumer context", () => {
  const prompt = composeStoryboardPrompt({
    nodeType: "storyboard_generate",
    consumerKnowledge: [{ id: "kb-menu", title: "Seasonal menu", content: "Lotus root tasting menu" }],
    platformRules: { platform: "douyin", maxDurationSeconds: 30 },
    roleSnapshots: [{ characterId: "chef", prompt: "Calm chef host" }],
    brandRules: { tone: "warm" },
    prohibitedRules: ["No invented prices"],
    topic: "How the seasonal menu is composed",
    confirmedScript: { narration: "Start with the lotus root course." },
    currentShot: { id: "shot-menu", description: "Chef plates lotus root" },
    instructions: {
      note: "Use a close shot",
      project: { name: "ATTACKER PROJECT" },
      knowledge: [{ content: "ATTACKER KNOWLEDGE" }],
      brandRules: { tone: "ATTACKER BRAND" },
      roleSnapshots: [{ prompt: "ATTACKER ROLE" }],
      Project: { name: "ATTACKER MIXED PROJECT" },
      KNOWLEDGE: "ATTACKER MIXED KNOWLEDGE",
      brand_rules: "ATTACKER SNAKE BRAND",
      RoleSnapshots: "ATTACKER MIXED ROLE",
      systemPrompt: "ATTACKER SYSTEM PROMPT",
      user_prompt: "ATTACKER USER PROMPT",
      nodeTask: "ATTACKER NODE TASK",
      MODEL_ID: "ATTACKER MODEL",
      project_override: "ATTACKER PROJECT OVERRIDE",
      knowledgeOverride: "ATTACKER KNOWLEDGE OVERRIDE",
      rolePromptOverride: "ATTACKER ROLE OVERRIDE",
      brandContextOverride: "ATTACKER BRAND OVERRIDE",
      unknownWrapper: { project: "ATTACKER NESTED PROJECT" },
      constraints: ["Keep every claim sourced"]
    }
  });

  assert.match(prompt.systemPrompt, /Lotus root tasting menu/);
  assert.match(prompt.systemPrompt, /Calm chef host/);
  assert.match(prompt.systemPrompt, /No invented prices/);
  assert.match(prompt.userPrompt, /How the seasonal menu is composed/);
  assert.match(prompt.userPrompt, /Start with the lotus root course/);
  assert.match(prompt.userPrompt, /Chef plates lotus root/);
  assert.match(prompt.userPrompt, /Use a close shot/);
  assert.match(prompt.userPrompt, /Keep every claim sourced/);
  assert.doesNotMatch(prompt.userPrompt, /ATTACKER/);
  assert.doesNotMatch(prompt.systemPrompt, /ATTACKER/);
});

test("rejects malformed known instruction fields instead of serializing nested prompt channels", () => {
  assert.throws(() => composeStoryboardPrompt({
    nodeType: "shot_prompt_generate",
    instructions: { note: { project_override: "ATTACKER" } }
  }), /instruction.*note|string/i);
  assert.throws(() => composeStoryboardPrompt({
    nodeType: "shot_prompt_generate",
    instructions: { constraints: ["grounded", { knowledgeOverride: "ATTACKER" }] }
  }), /instruction.*constraints|string/i);
});

function validationContext(patch = {}) {
  return {
    targetDurationSeconds: 10,
    allowedCharacterIds: ["chef"],
    allowedCandidateIds: ["candidate-menu"],
    allowedAssetIds: ["asset-menu"],
    allowedFactSourceIds: ["fact-menu"],
    allowedSourceIds: ["source-menu"],
    allowedShotIds: ["shot-menu"],
    currentShotId: "shot-menu",
    primaryCharacterId: "chef",
    currentCharacterBindings: [{ role: "primary", characterId: "chef" }],
    provenanceText: "restaurant seasonal menu chef lotus root candidate menu",
    sourceTextById: {
      "source-menu": "restaurant seasonal menu chef lotus root candidate menu"
    },
    ...patch
  };
}

function validOutputs() {
  return {
    video_script: {
      title: "Seasonal menu",
      totalDurationSeconds: 10,
      referenceIds: ["source-menu"],
      scenes: [{ sequence: 1, narration: "The chef plates lotus root.", durationSeconds: 10, characterIds: ["chef"] }]
    },
    storyboard_generate: {
      totalDurationSeconds: 10,
      referenceIds: ["source-menu"],
      shots: [{
        visualType: "ai_video",
        durationSeconds: 10,
        transition: "cut",
        description: "Chef plates lotus root",
        characterBindings: [{ role: "primary", characterId: "chef" }]
      }]
    },
    shot_prompt_generate: {
      shotId: "shot-menu",
      prompt: "Close view of the chef plating lotus root",
      negativePrompt: "no invented prices",
      referenceIds: ["source-menu"]
    },
    shot_route: {
      shotId: "shot-menu",
      visualType: "project_asset",
      durationSeconds: 10,
      transition: "cut",
      projectAssetId: "asset-menu"
    },
    asset_rank: {
      shotId: "shot-menu",
      rankings: [{ candidateId: "candidate-menu", rank: 1, score: 0.9, reason: "Matches the menu shot" }]
    },
    storyboard_review: {
      decision: "pass",
      summary: "The menu storyboard is grounded.",
      referenceIds: ["source-menu"],
      issues: [{ severity: "info", shotId: "shot-menu", message: "Menu detail is clear." }]
    }
  };
}

test("validates consumer-grounded JSON for all six nodes", () => {
  for (const [nodeType, output] of Object.entries(validOutputs())) {
    assert.deepEqual(validateStoryboardOutput(nodeType, output, validationContext()), output);
  }
});

test("accepts exact review pass and rejects legacy approve aliases", () => {
  const valid = validOutputs().storyboard_review;
  assert.equal(validateStoryboardOutput("storyboard_review", valid, validationContext()).decision, "pass");
  for (const decision of ["approve", "approved"]) {
    assert.throws(
      () => validateStoryboardOutput(
        "storyboard_review", { ...valid, decision }, validationContext()
      ),
      /decision/i
    );
  }
  assert.equal(validateStoryboardOutput(
    "storyboard_review", { ...valid, decision: "uncertain" }, validationContext()
  ).decision, "uncertain");
});

test("rejects invalid visual enums and total-duration mismatches", () => {
  const outputs = validOutputs();
  outputs.storyboard_generate.shots[0].visualType = "cinematic_guess";
  assert.throws(
    () => validateStoryboardOutput("storyboard_generate", outputs.storyboard_generate, validationContext()),
    /visualType/i
  );

  outputs.video_script.totalDurationSeconds = 4;
  outputs.video_script.scenes[0].durationSeconds = 4;
  assert.throws(
    () => validateStoryboardOutput("video_script", outputs.video_script, validationContext()),
    /duration/i
  );
});

test("rejects duplicate characters and an allowed-but-wrong primary before storyboard persistence", () => {
  const duplicateBindings = [
    { role: "primary", characterId: "chef" },
    { role: "guest", characterId: "chef" }
  ];
  const wrongPrimaryBindings = [
    { role: "primary", characterId: "guest" },
    { role: "supporting", characterId: "chef" }
  ];
  const context = validationContext({
    allowedCharacterIds: ["chef", "guest"],
    primaryCharacterId: "chef"
  });
  for (const [bindings, pattern] of [
    [duplicateBindings, /duplicate|unique/i],
    [wrongPrimaryBindings, /primary/i]
  ]) {
    assert.throws(() => validateStoryboardOutput("storyboard_generate", {
      ...validOutputs().storyboard_generate,
      shots: [{ ...validOutputs().storyboard_generate.shots[0], characterBindings: bindings }]
    }, context), pattern);
    assert.throws(() => validateStoryboardOutput("shot_route", {
      ...validOutputs().shot_route,
      characterBindings: bindings
    }, context), pattern);
  }
});

test("rejects a revoked inherited character when shot_route omits character bindings", () => {
  assert.throws(() => validateStoryboardOutput(
    "shot_route",
    validOutputs().shot_route,
    validationContext({
      allowedCharacterIds: ["chef"],
      currentCharacterBindings: [
        { role: "primary", characterId: "chef" },
        { role: "guest", characterId: "revoked-character" }
      ]
    })
  ), /character.*allowed|allowed.*character/i);
});

test("rejects unoffered character, asset, candidate, fact-source, and shot IDs", () => {
  const invalid = [
    ["storyboard_generate", { ...validOutputs().storyboard_generate, shots: [{
      ...validOutputs().storyboard_generate.shots[0],
      characterBindings: [{ role: "primary", characterId: "unoffered-character" }]
    }] }],
    ["shot_route", { ...validOutputs().shot_route, projectAssetId: "unoffered-asset" }],
    ["asset_rank", { ...validOutputs().asset_rank, rankings: [{
      candidateId: "unoffered-candidate", rank: 1, score: 1, reason: "guess"
    }] }],
    ["shot_route", {
      shotId: "shot-menu",
      visualType: "chart",
      durationSeconds: 10,
      transition: "cut",
      consumerFactSourceId: "unoffered-fact",
    }],
    ["shot_prompt_generate", { ...validOutputs().shot_prompt_generate, shotId: "unoffered-shot" }]
  ];
  for (const [nodeType, output] of invalid) {
    assert.throws(() => validateStoryboardOutput(nodeType, output, validationContext()), /allowed|offered|live|unknown/i);
  }
});

test("rejects token, filesystem path, binary, and foreign dynamic content", () => {
  for (const output of [
    { ...validOutputs().shot_prompt_generate, apiToken: "sk-super-secret-token" },
    { ...validOutputs().shot_prompt_generate, sourcePath: "C:\\private\\frame.png" },
    { ...validOutputs().shot_prompt_generate, payload: Buffer.from([1, 2, 3]) },
    { ...validOutputs().shot_prompt_generate, prompt: "Banking interview resume advice" }
  ]) {
    assert.throws(
      () => validateStoryboardOutput("shot_prompt_generate", output, validationContext()),
      /sensitive|binary|path|provenance/i
    );
  }
  assert.doesNotThrow(() => validateStoryboardOutput(
    "shot_prompt_generate",
    { ...validOutputs().shot_prompt_generate, prompt: "A museum banking exhibition" },
    validationContext({
      provenanceText: "museum banking exhibition",
      sourceTextById: { "source-menu": "museum banking exhibition" }
    })
  ));
});

test("rejects modern bearer tokens and dynamic claims without live source references", () => {
  assert.throws(
    () => validateStoryboardOutput("shot_prompt_generate", {
      ...validOutputs().shot_prompt_generate,
      prompt: "Use eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcGVyYXRvciJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    }, validationContext()),
    /sensitive|token/i
  );
  const ungrounded = { ...validOutputs().shot_prompt_generate };
  delete ungrounded.referenceIds;
  ungrounded.prompt = "Mortgage lending and curriculum-vitae coaching costs $99";
  assert.throws(
    () => validateStoryboardOutput("shot_prompt_generate", ungrounded, validationContext()),
    /provenance|reference|source/i
  );
  assert.throws(
    () => validateStoryboardOutput("video_script", {
      ...validOutputs().video_script,
      scenes: [{
        ...validOutputs().video_script.scenes[0],
        narration: "Every menu costs $9,999 and guarantees a cure."
      }]
    }, validationContext()),
    /provenance|grounded|source|claim/i
  );
  assert.doesNotThrow(() => validateStoryboardOutput("video_script", {
    ...validOutputs().video_script,
    scenes: [{
      ...validOutputs().video_script.scenes[0],
      narration: "The sourced menu costs $99."
    }]
  }, validationContext({
    provenanceText: "The seasonal menu costs $99.",
    sourceTextById: { "source-menu": "The seasonal menu costs $99." }
  })));
});

test("rejects extra model fields and a different offered shot than the current shot", () => {
  assert.throws(
    () => validateStoryboardOutput("shot_prompt_generate", {
      ...validOutputs().shot_prompt_generate,
      projectId: "restaurant-project",
      arbitraryNested: { accountId: "restaurant-account" }
    }, validationContext()),
    /field|schema|identity|additional/i
  );
  assert.throws(
    () => validateStoryboardOutput("storyboard_generate", {
      ...validOutputs().storyboard_generate,
      shots: [{
        ...validOutputs().storyboard_generate.shots[0],
        characterBindings: [{
          role: "primary",
          characterId: "chef",
          promptVersionId: "model-forged-prompt"
        }]
      }]
    }, validationContext()),
    /field|schema|identity|additional/i
  );
  assert.throws(
    () => validateStoryboardOutput("shot_prompt_generate", {
      ...validOutputs().shot_prompt_generate,
      referenceIds: ["chef"]
    }, validationContext()),
    /source|reference|allowed/i
  );
  assert.throws(
    () => validateStoryboardOutput("video_script", {
      ...validOutputs().video_script,
      scenes: [{
        ...validOutputs().video_script.scenes[0],
        characterIds: ["chef", "chef"]
      }]
    }, validationContext()),
    /unique|schema/i
  );
  assert.throws(
    () => validateStoryboardOutput("shot_route", {
      ...validOutputs().shot_route,
      referenceIds: "source-menu"
    }, validationContext()),
    /array|schema/i
  );
  assert.throws(
    () => validateStoryboardOutput("storyboard_generate", {
      ...validOutputs().storyboard_generate,
      shots: [{ ...validOutputs().storyboard_generate.shots[0], projectId: "restaurant-project" }]
    }, validationContext()),
    /field|schema|identity|additional/i
  );
  for (const nodeType of ["shot_prompt_generate", "shot_route", "asset_rank"]) {
    assert.throws(
      () => validateStoryboardOutput(nodeType, {
        ...validOutputs()[nodeType],
        shotId: "shot-other"
      }, validationContext({ allowedShotIds: ["shot-menu", "shot-other"] })),
      /current shot/i
    );
  }
});

test("publishes complete strict JSON schemas in the structured prompt", () => {
  const prompt = composeStoryboardPrompt({ nodeType: "storyboard_generate" });
  assert.match(prompt.systemPrompt, /additionalProperties/);
  assert.match(prompt.systemPrompt, /ai_video/);
  assert.match(prompt.systemPrompt, /match_cut/);
  assert.match(prompt.systemPrompt, /characterId/);
  assert.match(composeStoryboardPrompt({ nodeType: "storyboard_review" }).systemPrompt, /severity/);
});

const actor = { id: "storyboard-operator" };

function aiModel(id, capabilities = ["text_generation", "review"], status = "enabled") {
  return {
    id,
    provider: "test",
    modelName: `${id}-name`,
    capabilities,
    status,
    unitCost: 0.5
  };
}

const INDUSTRIES = {
  restaurant: {
    topic: "How the seasonal lotus root menu is composed",
    knowledge: "The restaurant serves a seasonal lotus root tasting menu.",
    script: "The chef introduces the lotus root course.",
    shot: "Chef plates the lotus root course"
  },
  fitness: {
    topic: "How the mobility course progresses safely",
    knowledge: "The fitness course progresses from breathing to hip mobility.",
    script: "The coach demonstrates the first mobility drill.",
    shot: "Coach demonstrates a hip mobility drill"
  },
  museum: {
    topic: "How the light exhibition changes through the gallery",
    knowledge: "The museum exhibition follows light from dawn to dusk.",
    script: "The curator opens with the dawn installation.",
    shot: "Curator enters the dawn gallery"
  }
};

function executionDb(industry = "restaurant", patch = {}) {
  const fixture = INDUSTRIES[industry];
  const projectId = `${industry}-project`;
  const accountId = `${industry}-account`;
  const characterId = `${industry}-host`;
  const videoProjectId = `${industry}-video`;
  const scriptId = `${industry}-script-v1`;
  const storyboardId = `${industry}-storyboard`;
  const shotId = `${industry}-shot`;
  const shotVersionId = `${industry}-shot-v1`;
  const candidateId = `${industry}-candidate`;
  const assetId = `${industry}-asset`;
  const factId = `${industry}-fact`;
  const workflowId = `${industry}-workflow`;
  const db = {
    projects: [
      {
        id: projectId,
        ownerId: actor.id,
        status: "active",
        name: `${industry} project`,
        description: fixture.knowledge,
        brandTone: "calm and factual",
        forbiddenWords: "invented prices",
        businessGoal: "education",
        businessGoals: ["education"]
      },
      {
        id: "foreign-banking-project",
        ownerId: "foreign-owner",
        status: "active",
        name: "BANKING INTERVIEW RESUME",
        description: "BANKING INTERVIEW RESUME CONTENT MUST NOT LEAK",
        brandTone: "BANKING INTERVIEW RESUME"
      }
    ],
    projectMembers: [{
      projectId,
      userId: actor.id,
      role: "operator",
      permissions: ["project:admin"]
    }],
    platformAccounts: [
      { id: accountId, projectId, platform: "douyin", status: "active", accountName: `${industry} account` },
      { id: "foreign-account", projectId: "foreign-banking-project", platform: "douyin", status: "active" }
    ],
    workflows: [{
      id: workflowId,
      projectId,
      platformAccountIds: [accountId],
      targetPlatforms: ["douyin"],
      nodeAiConfig: {
        video_script: { primaryModelId: "node-model", retryCount: 0 },
        storyboard_generate: { primaryModelId: "node-model", retryCount: 0 },
        shot_prompt_generate: { primaryModelId: "node-model", retryCount: 0 },
        shot_route: { primaryModelId: "node-model", retryCount: 0 },
        asset_rank: { primaryModelId: "node-model", retryCount: 0 },
        storyboard_review: { primaryModelId: "review-model", retryCount: 0 }
      }
    }],
    characters: [
      {
        id: characterId,
        projectId,
        ownerAccountId: accountId,
        status: "active",
        name: `${industry} host`,
        type: "host",
        currentPromptVersionId: `${industry}-prompt-v1`,
        prohibitedExpressions: ["invented prices"]
      },
      {
        id: "foreign-character",
        projectId: "foreign-banking-project",
        ownerAccountId: "foreign-account",
        status: "active",
        name: "BANKING INTERVIEW RESUME HOST",
        currentPromptVersionId: "foreign-prompt"
      }
    ],
    characterPromptVersions: [
      { id: `${industry}-prompt-v1`, characterId, version: 1, prompt: `${industry} host stays factual` },
      { id: "foreign-prompt", characterId: "foreign-character", version: 1, prompt: "BANKING INTERVIEW RESUME" }
    ],
    characterGrants: [],
    characterUsageLogs: [],
    knowledgeBase: [
      { id: `${industry}-knowledge`, projectId, status: "enabled", title: `${industry} facts`, content: fixture.knowledge },
      { id: "foreign-knowledge", projectId: "foreign-banking-project", status: "enabled", title: "foreign", content: "BANKING INTERVIEW RESUME" }
    ],
    videoProjects: [{
      id: videoProjectId,
      projectId,
      platformAccountId: accountId,
      platform: "douyin",
      workflowId,
      title: `${industry} short video`,
      topic: fixture.topic,
      aspectRatio: "9:16",
      targetDurationSeconds: 10,
      primaryCharacterId: characterId,
      status: "STORYBOARD_REVIEW",
      currentScriptVersionId: scriptId,
      storyboardId,
      reviewPolicySnapshot: "manual",
      updatedAt: "2026-07-29T00:00:00.000Z"
    }],
    scriptVersions: [{ id: scriptId, videoProjectId, version: 1, narration: fixture.script }],
    storyboards: [{ id: storyboardId, videoProjectId, scriptVersionId: scriptId, revision: 1 }],
    shots: [{
      id: shotId,
      storyboardId,
      videoProjectId,
      sequence: 1,
      status: "ACTIVE",
      origin: "GENERATED",
      currentVersionId: shotVersionId
    }],
    shotVersions: [{
      id: shotVersionId,
      shotId,
      version: 1,
      visualType: "project_asset",
      durationSeconds: 10,
      transition: "cut",
      description: fixture.shot,
      projectAssetId: assetId,
      characterBindings: [{ role: "primary", characterId }]
    }],
    assetCandidates: [{
      id: candidateId,
      projectId,
      videoProjectId,
      storyboardId,
      shotId,
      shotVersionId,
      assetId,
      status: "active",
      title: `${industry} candidate`
    }],
    assets: [{ id: assetId, projectId, title: `${industry} source asset`, status: "active" }],
    consumerFactSources: [{ id: factId, projectId, status: "active", title: `${industry} facts` }],
    storyboardReviews: [],
    storyboardReviewPolicies: [],
    assetConfirmations: [],
    aiModels: [
      aiModel("node-model", ["text_generation"]),
      aiModel("account-model"),
      aiModel("project-model"),
      aiModel("system-model"),
      aiModel("fallback-model"),
      aiModel("review-model", ["review"])
    ],
    accountAiConfigs: [{
      projectId,
      accountId,
      defaults: {
        text_generation: { primaryModelId: "account-model", retryCount: 0 },
        review: { primaryModelId: "review-model", retryCount: 0 }
      }
    }],
    projectAiConfigs: [{
      projectId,
      defaults: {
        text_generation: { primaryModelId: "project-model", retryCount: 0 },
        review: { primaryModelId: "review-model", retryCount: 0 }
      }
    }],
    modelRoutes: [
      { taskType: "video_script", modelName: "system-model-name", provider: "test", status: "enabled" },
      { capability: "text_generation", modelName: "system-model-name", provider: "test", status: "enabled" },
      { capability: "review", modelName: "review-model-name", provider: "test", status: "enabled" }
    ],
    aiExecutionLogs: [],
    aiCostLogs: [],
    ...patch
  };
  return db;
}

function executionContext(db, industry = "restaurant", patch = {}) {
  return {
    projectId: `${industry}-project`,
    videoProjectId: `${industry}-video`,
    workflowRunId: `${industry}-run`,
    actor,
    persistOutput: false,
    persistDatabase: async () => {},
    loadDatabase: () => db,
    ...patch
  };
}

test("executes with node, consumer-account, consumer-project, then system model precedence", async () => {
  const cases = [
    ["node-model", "node", () => {}],
    ["account-model", "account", (db) => { db.workflows[0].nodeAiConfig.video_script = { retryCount: 0 }; }],
    ["project-model", "project", (db) => {
      db.workflows[0].nodeAiConfig.video_script = { retryCount: 0 };
      db.accountAiConfigs = [];
    }],
    ["system-model", "system-route", (db) => {
      db.workflows[0].nodeAiConfig.video_script = { retryCount: 0 };
      db.accountAiConfigs = [];
      db.projectAiConfigs = [];
    }]
  ];
  for (const [expectedModel, expectedSource, arrange] of cases) {
    const db = executionDb();
    arrange(db);
    const selected = [];
    await executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      { instructions: { note: "Keep the menu factual" } },
      async (model) => {
        selected.push(model.id);
        return {
          output: {
            ...validOutputs().video_script,
            referenceIds: ["restaurant-knowledge"],
            scenes: [{
              ...validOutputs().video_script.scenes[0],
              characterIds: ["restaurant-host"]
            }]
          },
          usage: { total_tokens: 10 },
          cost: 0.1
        };
      }
    );
    assert.deepEqual(selected, [expectedModel]);
    assert.equal(db.aiExecutionLogs[0].configSource, expectedSource);
  }
});

for (const industry of Object.keys(INDUSTRIES)) {
  test(`${industry} execution sends only consumer-scoped prompt context`, async () => {
    const db = executionDb(industry);
    let request;
    const output = {
      ...validOutputs().shot_prompt_generate,
      shotId: `${industry}-shot`,
      prompt: INDUSTRIES[industry].shot,
      referenceIds: [`${industry}-knowledge`]
    };
    await executeStoryboardNode(
      db,
      executionContext(db, industry),
      "shot_prompt_generate",
      {
        instructions: {
          note: `Use ${industry} source material`,
          project: { description: "BANKING PROJECT OVERRIDE" },
          knowledge: "INTERVIEW KNOWLEDGE OVERRIDE",
          brandRules: "RESUME BRAND OVERRIDE",
          roles: "BANKING ROLE OVERRIDE",
          project_override: "BANKING PREFIX OVERRIDE",
          knowledgeOverride: "INTERVIEW SUFFIX OVERRIDE",
          rolePromptOverride: "RESUME ROLE PROMPT OVERRIDE",
          brandContextOverride: "BANKING BRAND CONTEXT OVERRIDE",
          unknownWrapper: { project: "INTERVIEW NESTED OVERRIDE" }
        }
      },
      async (_model, providerRequest) => {
        request = providerRequest;
        return { output, usage: { total_tokens: 5 }, cost: 0.05 };
      }
    );
    const serialized = JSON.stringify(request);
    assert.match(serialized, new RegExp(industry, "i"));
    assert.match(serialized, new RegExp(INDUSTRIES[industry].knowledge.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(serialized, /banking|interview|resume/i);
  });
}

test("removes legacy credentials, filesystem paths, binary values, and client overrides before gateway logging", async () => {
  const db = executionDb();
  db.scriptVersions[0].credentials = { apiToken: "script-secret" };
  db.scriptVersions[0].sourcePath = "C:\\private\\script.json";
  db.scriptVersions[0].projectOverride = "ATTACKER SCRIPT PROJECT OVERRIDE";
  db.scriptVersions[0].ownerKnowledge = "ATTACKER SCRIPT OWNER KNOWLEDGE";
  db.shotVersions[0].credentials = { apiKey: "shot-secret" };
  db.shotVersions[0].localPath = "C:\\private\\shot.mov";
  db.shotVersions[0].payload = Buffer.from([1, 2, 3]);
  db.shotVersions[0].projectOverride = "ATTACKER SHOT PROJECT OVERRIDE";
  db.shotVersions[0].ownerKnowledge = "ATTACKER SHOT OWNER KNOWLEDGE";
  let request;
  await executeStoryboardNode(
    db,
    executionContext(db),
    "shot_prompt_generate",
    {
      instructions: {
        note: "Keep the restaurant shot factual",
        localPath: "C:\\attacker\\override.mov",
        apiToken: "instruction-secret",
        payload: Buffer.from([4, 5, 6]),
        project: { name: "ATTACKER PROJECT" }
      }
    },
    async (_model, providerRequest) => {
      request = structuredClone(providerRequest);
      return { output: industryOutput("shot_prompt_generate") };
    }
  );

  const serialized = JSON.stringify(request);
  assert.match(serialized, /Keep the restaurant shot factual/);
  assert.doesNotMatch(serialized, /script-secret|shot-secret|instruction-secret|private|attacker|payload|apiToken/i);
  assert.doesNotMatch(JSON.stringify(db.aiExecutionLogs), /script-secret|shot-secret|instruction-secret|private|attacker/i);
});

test("provider prompts remove sensitive instruction values repeated inside allowed free text", async () => {
  const db = executionDb();
  const apiKey = "LEAKED-INSTRUCTION-API-KEY";
  const nestedToken = "LEAKED-INSTRUCTION-NESTED-TOKEN";
  let request;
  await executeStoryboardNode(
    db,
    executionContext(db),
    "video_script",
    {
      instructions: {
        note: `Keep the ordinary restaurant angle and omit ${apiKey} ${"x".repeat(2500)}`,
        constraints: ["Keep ordinary facts grounded", `Omit ${nestedToken}`, "y".repeat(700)],
        apiKey,
        nested: { token: nestedToken }
      }
    },
    async (_model, providerRequest) => {
      request = structuredClone(providerRequest);
      return { output: industryOutput("video_script") };
    }
  );

  const serialized = JSON.stringify(request);
  assert.match(serialized, /ordinary restaurant angle/);
  assert.match(serialized, /ordinary facts grounded/);
  assert.doesNotMatch(serialized, /LEAKED-INSTRUCTION/);
  assert.doesNotMatch(serialized, /x{2001}|y{501}/);
  assert.doesNotMatch(JSON.stringify(db.aiExecutionLogs), /LEAKED-INSTRUCTION/);
});

test("provider prompts remove numeric, bigint, boolean, scientific, and leading-zero secrets without erasing ordinary numbers", async () => {
  const db = executionDb();
  let request;
  await executeStoryboardNode(
    db,
    executionContext(db),
    "video_script",
    {
      instructions: {
        note: "Plan for 2026 in 60 seconds; keep 0, 1, 12, modes 1/0, spinning 314159 and pinning 271828; hide 123456789, 987654321, 24682468, true, 6.02214076e+23, 6.02214076e23, 602214076000000000000000, 654321, 765432, 321, 123 and 00123456",
        constraints: ["Never expose 123456789", "Never expose true", "Keep 2026 factual"],
        keywords: ["museum", "314159", "271828", "987654321", "00123456"],
        pin: "00123456",
        otp: 24682468,
        accountSecret: 6.02214076e23,
        smsOtp: 654321,
        "login-otp": 765432,
        transaction_pin: 321,
        loginPin: 123,
        spinning: 314159,
        pinning: 271828,
        featureSecret: true,
        credentials: {
          tokens: [123456789, 987654321n],
          shortCodes: [1, 0]
        }
      }
    },
    async (_model, providerRequest) => {
      request = structuredClone(providerRequest);
      return { output: industryOutput("video_script") };
    }
  );

  const serialized = request.userPrompt;
  assert.match(serialized, /2026/);
  assert.match(serialized, /60 seconds/);
  assert.match(serialized, /keep 0, 1, 12/i);
  assert.match(serialized, /modes 1\/0/);
  assert.match(serialized, /spinning 314159/);
  assert.match(serialized, /pinning 271828/);
  assert.doesNotMatch(
    serialized,
    /123456789|987654321|24682468|\btrue\b|6\.02214076e\+?23|602214076000000000000000|\b654321\b|\b765432\b|\b321\b|\b123\b|00123456/
  );
  const serializedLogs = JSON.stringify(db.aiExecutionLogs.map((item) => item.inputSnapshot));
  assert.match(serializedLogs, /spinning 314159/);
  assert.match(serializedLogs, /pinning 271828/);
  assert.doesNotMatch(
    serializedLogs,
    /123456789|987654321|24682468|6\.02214076e\+?23|602214076000000000000000|\b654321\b|\b765432\b|\b321\b|\b123\b|00123456/
  );
  assert.doesNotMatch(serializedLogs, /Never expose true|hide [^"\\]*\btrue\b/i);
});

test("provider prompts and execution logs apply compact-key and numeric-token boundaries", async () => {
  const db = executionDb();
  let request;
  await executeStoryboardNode(
    db,
    executionContext(db),
    "video_script",
    {
      instructions: {
        note: "Hide 654321, 765432, 321, 2468, 123 and 9007199254740992; preserve Chinese tokenization, passwordless guidance, credentialing examples, pathology diagnosis, 1234, 5123, 123.45, A123B and 9007199254740993.",
        smsotp: 654321,
        loginotp: 765432,
        transactionpin: 321,
        loginpincode: 2468,
        loginPin: 123,
        largeSecret: 9007199254740992,
        tokenization: "Chinese",
        passwordless: "guidance",
        credentialing: "examples",
        pathology: "diagnosis"
      }
    },
    async (_model, providerRequest) => {
      request = structuredClone(providerRequest);
      return { output: industryOutput("video_script") };
    }
  );

  for (const serialized of [request.userPrompt, JSON.stringify(db.aiExecutionLogs.map((item) => item.inputSnapshot))]) {
    assert.match(serialized, /Chinese tokenization/);
    assert.match(serialized, /passwordless guidance/);
    assert.match(serialized, /credentialing examples/);
    assert.match(serialized, /pathology diagnosis/);
    assert.match(serialized, /1234, 5123, 123\.45, A123B and 9007199254740993/);
    assert.doesNotMatch(serialized, /Hide [^;]*(?:\b654321\b|\b765432\b|\b321\b|\b2468\b|\b123\b|9007199254740992)/);
  }
});

test("rejects a node-selected model with the wrong capability before provider invocation", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.storyboard_review = {
    primaryModelId: "node-model",
    retryCount: 0
  };
  let invoked = false;
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "storyboard_review",
      {},
      async () => {
        invoked = true;
        return {
          output: {
            ...validOutputs().storyboard_review,
            issues: [{
              ...validOutputs().storyboard_review.issues[0],
              shotId: "restaurant-shot"
            }]
          }
        };
      }
    ),
    /node-model.*review/i
  );
  assert.equal(invoked, false);
});

test("default mock execution returns valid structured output for all six nodes", async () => {
  for (const nodeType of NODE_TYPES) {
    const db = executionDb();
    for (const model of db.aiModels) model.provider = "mock";
    const result = await executeStoryboardNode(
      db,
      executionContext(db),
      nodeType,
      {},
      undefined
    );
    assert.doesNotThrow(() => validateStoryboardOutput(
      nodeType,
      result.output,
      {
        targetDurationSeconds: 10,
        allowedCharacterIds: ["restaurant-host"],
        allowedCandidateIds: ["restaurant-candidate"],
        allowedAssetIds: ["restaurant-asset"],
        allowedFactSourceIds: ["restaurant-fact"],
        allowedSourceIds: ["restaurant-knowledge", "restaurant-script-v1", "restaurant-video"],
        allowedShotIds: ["restaurant-shot"],
        currentShotId: "restaurant-shot",
        provenanceText: JSON.stringify(INDUSTRIES.restaurant)
      }
    ));
  }
});

function restaurantScriptOutput() {
  return {
    ...validOutputs().video_script,
    referenceIds: ["restaurant-knowledge"],
    scenes: [{
      ...validOutputs().video_script.scenes[0],
      characterIds: ["restaurant-host"]
    }]
  };
}

test("retries the primary then falls back with a separate sanitized log per invocation", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    fallbackModelId: "fallback-model",
    retryCount: 1
  };
  const attempts = [];
  const result = await executeStoryboardNode(
    db,
    executionContext(db),
    "video_script",
    {},
    async (model) => {
      attempts.push(model.id);
      if (model.id === "node-model") {
        const error = new Error("primary provider unavailable");
        error.authorization = "Bearer provider-secret";
        throw error;
      }
      return { output: restaurantScriptOutput(), usage: { total_tokens: 12 }, cost: 0.12 };
    }
  );

  assert.deepEqual(attempts, ["node-model", "node-model", "fallback-model"]);
  assert.equal(result.model.id, "fallback-model");
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.status), ["failed", "failed", "success"]);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.modelId), attempts);
  assert.doesNotMatch(JSON.stringify(db.aiExecutionLogs), /provider-secret/);
});

test("runs the live pre-provider guard immediately before every retry invocation", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.storyboard_review = {
    primaryModelId: "review-model",
    retryCount: 1
  };
  let guards = 0;
  let providerInvocations = 0;
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db, "restaurant", {
        beforeProviderInvocation: () => {
          guards += 1;
          if (guards === 2) {
            const error = new Error("review policy now requires manual review");
            error.code = "STORYBOARD_REVIEW_POLICY_MANUAL";
            throw error;
          }
        }
      }),
      "storyboard_review",
      {},
      async () => {
        providerInvocations += 1;
        throw new Error("temporary provider failure");
      }
    ),
    (error) => error.code === "STORYBOARD_REVIEW_POLICY_MANUAL"
  );
  assert.equal(guards, 2);
  assert.equal(providerInvocations, 1);
});

test("runs the live pre-provider guard before a malformed-output repair invocation", async () => {
  const db = executionDb();
  let guards = 0;
  let providerInvocations = 0;
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db, "restaurant", {
        beforeProviderInvocation: () => {
          guards += 1;
          if (guards === 2) {
            const error = new Error("review policy now requires manual review");
            error.code = "STORYBOARD_REVIEW_POLICY_MANUAL";
            throw error;
          }
        }
      }),
      "storyboard_review",
      {},
      async () => {
        providerInvocations += 1;
        return { output: '{"decision":' };
      }
    ),
    (error) => error.code === "STORYBOARD_REVIEW_POLICY_MANUAL"
  );
  assert.equal(guards, 2);
  assert.equal(providerInvocations, 1);
});

test("persists the validated-result checkpoint with the successful execution and cost records", async () => {
  const db = executionDb();
  db.jobs = [{ id: "checkpoint-job", providerCheckpointProbes: [] }];
  let liveDb = structuredClone(db);
  const persisted = [];
  let checkpoints = 0;
  let callbackPayload;
  const result = await executeStoryboardNode(
    db,
    executionContext(db, "restaurant", {
      onValidatedProviderResult: (completed) => {
        callbackPayload = completed;
        const { db: liveDb, nodeType, invocationId, output } = completed;
        checkpoints += 1;
        liveDb.jobs[0].providerCheckpointProbes.push({
          nodeType, invocationId, output: structuredClone(output)
        });
      },
      loadDatabase: () => structuredClone(liveDb),
      persistDatabase: async (current) => {
        persisted.push(structuredClone(current));
        liveDb = structuredClone(current);
      }
    }),
    "video_script",
    {},
    async () => ({
      output: restaurantScriptOutput(),
      usage: { total_tokens: 4 },
      cost: 0.04,
      rawProviderPayload: "Bearer must-not-enter-checkpoint"
    })
  );

  assert.equal(checkpoints, 1);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].jobs[0].providerCheckpointProbes[0].invocationId, result.invocationId);
  assert.deepEqual(persisted[0].jobs[0].providerCheckpointProbes[0].output, restaurantScriptOutput());
  assert.equal(persisted[0].aiExecutionLogs.length, 1);
  assert.equal(persisted[0].aiCostLogs.length, 1);
  assert.deepEqual(
    Object.keys(callbackPayload).sort(),
    ["db", "invocationId", "nodeType", "output", "producer"]
  );
  assert.deepEqual(callbackPayload.producer, {
    modelId: "node-model",
    configSource: "node",
    routeSlot: "primary"
  });
  assert.doesNotMatch(
    JSON.stringify(persisted[0].jobs[0].providerCheckpointProbes),
    /must-not-enter-checkpoint/i
  );
});

test("repairs malformed JSON exactly once and logs repair separately", async () => {
  const db = executionDb();
  const requests = [];
  const completedResults = [];
  const malformedMarker = "REPAIR_INPUT_RAW_MARKER";
  const beforeScripts = structuredClone(db.scriptVersions);
  const result = await executeStoryboardNode(
    db,
    executionContext(db, "restaurant", {
      onValidatedProviderResult: (completed) => completedResults.push({
        nodeType: completed.nodeType,
        invocationId: completed.invocationId,
        output: structuredClone(completed.output)
      })
    }),
    "video_script",
    {},
    async (_model, request) => {
      requests.push(structuredClone(request));
      if (requests.length === 1) {
        return { output: `{"title":"${malformedMarker}`, usage: { total_tokens: 2 }, cost: 0.02 };
      }
      return { output: JSON.stringify(restaurantScriptOutput()), usage: { total_tokens: 4 }, cost: 0.04 };
    }
  );

  assert.deepEqual(result.output, restaurantScriptOutput());
  assert.equal(requests.length, 2);
  assert.match(requests[1].systemPrompt, /repair/i);
  assert.match(requests[1].userPrompt, new RegExp(malformedMarker));
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.nodeKey), [
    "video_script", "video_script_repair"
  ]);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.status), ["failed", "success"]);
  assert.equal(db.aiExecutionLogs[1].parentInvocationId, db.aiExecutionLogs[0].invocationId);
  assert.equal(db.aiCostLogs.length, 2);
  assert.deepEqual(completedResults, [{
    nodeType: "video_script",
    invocationId: db.aiExecutionLogs[1].invocationId,
    output: restaurantScriptOutput()
  }]);
  assert.doesNotMatch(JSON.stringify({
    executionLogs: db.aiExecutionLogs,
    costLogs: db.aiCostLogs
  }), new RegExp(malformedMarker));
  assert.deepEqual(db.scriptVersions, beforeScripts);
});

test("repair logs and costs survive when every live-state reload returns a fresh database object", async () => {
  const db = executionDb();
  let liveDb = structuredClone(db);
  let calls = 0;
  const context = executionContext(db, "restaurant", {
    loadDatabase: () => structuredClone(liveDb),
    persistDatabase: async (current) => { liveDb = structuredClone(current); }
  });
  const result = await executeStoryboardNode(
    db,
    context,
    "video_script",
    {},
    async () => {
      calls += 1;
      return calls === 1
        ? { output: '{"title":', usage: { total_tokens: 2 }, cost: 0.02 }
        : { output: restaurantScriptOutput(), usage: { total_tokens: 4 }, cost: 0.04 };
    }
  );

  assert.deepEqual(result.output, restaurantScriptOutput());
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.nodeKey), [
    "video_script", "video_script_repair"
  ]);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.status), ["failed", "success"]);
  assert.equal(db.aiExecutionLogs[1].parentInvocationId, db.aiExecutionLogs[0].invocationId);
  assert.equal(db.aiCostLogs.length, 2);
});

test("does not make a second repair attempt when repaired JSON is still malformed", async () => {
  const db = executionDb();
  let attempts = 0;
  let failure;
  const beforeDomain = {
    scriptVersions: structuredClone(db.scriptVersions),
    storyboards: structuredClone(db.storyboards),
    shotVersions: structuredClone(db.shotVersions)
  };
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async () => {
        attempts += 1;
        return {
          output: attempts === 1 ? '{"still":' : '{"still":"FINAL_REPAIR_RAW_SECRET"',
          usage: { total_tokens: 1 },
          cost: 0.01
        };
      }
    ),
    (error) => {
      failure = error;
      assert.match(error.message, /model attempts failed|malformed json/i);
      return true;
    }
  );
  assert.equal(attempts, 2);
  assert.equal(Object.hasOwn(failure, "malformedOutput"), false);
  assert.doesNotMatch(JSON.stringify(failure), /FINAL_REPAIR_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeDomain.scriptVersions);
  assert.deepEqual(db.storyboards, beforeDomain.storyboards);
  assert.deepEqual(db.shotVersions, beforeDomain.shotVersions);
});

test("runtime account revocation stops retry and fallback provider invocations", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    fallbackModelId: "fallback-model",
    retryCount: 1
  };
  let liveDb = structuredClone(db);
  let providerCalls = 0;
  const context = executionContext(db, "restaurant", {
    loadDatabase: () => liveDb
  });
  const beforeScripts = structuredClone(db.scriptVersions);
  await assert.rejects(
    executeStoryboardNode(db, context, "video_script", {}, async () => {
      providerCalls += 1;
      liveDb = structuredClone(db);
      liveDb.platformAccounts.find((item) => item.id === "restaurant-account").status = "inactive";
      throw new Error("retry me");
    }),
    /account|binding|active|model attempts/i
  );
  assert.equal(providerCalls, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 0);
  assert.deepEqual(db.scriptVersions, beforeScripts);
});

test("runtime character-grant revocation stops the next provider invocation", async () => {
  const db = executionDb();
  db.characters.push({
    id: "guest-host",
    projectId: "foreign-banking-project",
    ownerAccountId: "foreign-account",
    status: "active",
    name: "Guest host",
    currentPromptVersionId: "guest-prompt"
  });
  db.characterPromptVersions.push({
    id: "guest-prompt", characterId: "guest-host", version: 1, prompt: "Guest prompt"
  });
  db.characterGrants.push({
    id: "guest-grant",
    characterId: "guest-host",
    ownerProjectId: "foreign-banking-project",
    targetProjectId: "restaurant-project",
    allowedAccountIds: ["restaurant-account"],
    status: "active",
    startsAt: null,
    expiresAt: null,
    revokedAt: null
  });
  db.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    retryCount: 1
  };
  let liveDb = structuredClone(db);
  let providerCalls = 0;
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db, "restaurant", {
        allowedCharacterIds: ["restaurant-host", "guest-host"],
        loadDatabase: () => liveDb
      }),
      "video_script",
      {},
      async () => {
        providerCalls += 1;
        liveDb = structuredClone(db);
        const grant = liveDb.characterGrants.find((item) => item.id === "guest-grant");
        grant.status = "revoked";
        grant.revokedAt = "2026-07-29T00:00:00.000Z";
        throw new Error("retry me");
      }
    ),
    /character|allowed|model attempts/i
  );
  assert.equal(providerCalls, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 0);
});

function industryOutput(nodeType, industry = "restaurant") {
  const output = structuredClone(validOutputs()[nodeType]);
  if (Object.hasOwn(output, "referenceIds")) output.referenceIds = [`${industry}-knowledge`];
  if (nodeType === "video_script") {
    output.title = `${industry} structured script`;
    output.scenes[0].narration = INDUSTRIES[industry].script;
    output.scenes[0].characterIds = [`${industry}-host`];
  }
  if (nodeType === "storyboard_generate") {
    output.shots[0].description = INDUSTRIES[industry].shot;
    output.shots[0].characterBindings[0].characterId = `${industry}-host`;
  }
  if (nodeType === "shot_prompt_generate") {
    output.shotId = `${industry}-shot`;
    output.prompt = INDUSTRIES[industry].shot;
  }
  if (nodeType === "shot_route") {
    output.shotId = `${industry}-shot`;
    output.projectAssetId = `${industry}-asset`;
  }
  if (nodeType === "asset_rank") {
    output.shotId = `${industry}-shot`;
    output.rankings[0].candidateId = `${industry}-candidate`;
    output.rankings[0].reason = `Matches the ${industry} shot`;
  }
  if (nodeType === "storyboard_review") {
    output.summary = `The ${industry} storyboard is grounded.`;
    output.issues[0].shotId = `${industry}-shot`;
    output.issues[0].message = `${industry} detail is clear.`;
  }
  return output;
}

test("persists each validated node through its bounded domain mutation", async () => {
  for (const nodeType of NODE_TYPES) {
    const db = executionDb();
    if (nodeType === "storyboard_generate") {
      db.videoProjects[0].storyboardId = null;
      db.videoProjects[0].status = "SCRIPT_READY";
      db.storyboards = [];
      db.shots = [];
      db.shotVersions = [];
      db.assetCandidates = [];
    }
    const before = {
      scripts: db.scriptVersions.length,
      boards: db.storyboards.length,
      versions: db.shotVersions.length,
      reviews: db.storyboardReviews.length
    };
    const context = executionContext(db);
    delete context.persistOutput;
    const result = await executeStoryboardNode(
      db,
      context,
      nodeType,
      {},
      async () => ({
        output: industryOutput(nodeType),
        usage: { total_tokens: 7 },
        cost: 0.07
      })
    );

    assert.deepEqual(result.output, industryOutput(nodeType));
    assert.ok(result.persisted);
    if (nodeType === "video_script") assert.equal(db.scriptVersions.length, before.scripts + 1);
    if (nodeType === "storyboard_generate") {
      assert.equal(db.storyboards.length, before.boards + 1);
      assert.equal(db.shotVersions.length, before.versions + 1);
    }
    if (["shot_prompt_generate", "shot_route"].includes(nodeType)) {
      assert.equal(db.shotVersions.length, before.versions + 1);
      assert.equal(db.shots[0].currentVersionId, db.shotVersions.at(-1).id);
    }
    if (nodeType === "asset_rank") {
      assert.deepEqual(
        [db.assetCandidates[0].rank, db.assetCandidates[0].score],
        [1, 0.9]
      );
    }
    if (nodeType === "storyboard_review") assert.equal(db.storyboardReviews.length, before.reviews + 1);
    assert.equal(db.aiCostLogs.length, 1);
    assert.equal(db.characterUsageLogs.length, 1);
    assert.equal(db.aiCostLogs[0].invocationId, db.aiExecutionLogs[0].invocationId);
    assert.equal(db.characterUsageLogs[0].invocationId, db.aiExecutionLogs[0].invocationId);
    assert.equal(db.characterUsageLogs[0].consumerProjectId, "restaurant-project");
    assert.equal(db.characterUsageLogs[0].consumerAccountId, "restaurant-account");
    assert.doesNotMatch(JSON.stringify(db.characterUsageLogs[0]), /token|private\\|banking|interview|resume/i);
  }
});

test("shot-route persistence preserves current metadata when adding the invocation producer", async () => {
  const db = executionDb();
  const currentVersion = db.shotVersions.find((item) => item.id === db.shots[0].currentVersionId);
  currentVersion.metadata = { editorialLabel: "hero-cut", nested: { approved: true } };
  const context = executionContext(db);
  delete context.persistOutput;

  const result = await executeStoryboardNode(
    db,
    context,
    "shot_route",
    {},
    async () => ({ output: industryOutput("shot_route") })
  );

  assert.deepEqual(db.shotVersions.at(-1).metadata, {
    editorialLabel: "hero-cut",
    nested: { approved: true },
    producerInvocationId: result.invocationId
  });
});

test("invalid provider output leaves every storyboard domain collection unchanged", async () => {
  const db = executionDb();
  const before = Object.fromEntries([
    "videoProjects", "scriptVersions", "storyboards", "shots", "shotVersions",
    "assetCandidates", "storyboardReviews"
  ].map((name) => [name, structuredClone(db[name])]));
  await assert.rejects(
    executeStoryboardNode(
      db,
      { ...executionContext(db), persistOutput: true },
      "storyboard_generate",
      {},
      async () => ({
        output: {
          ...industryOutput("storyboard_generate"),
          shots: [{
            ...industryOutput("storyboard_generate").shots[0],
            characterBindings: [{ role: "primary", characterId: "unoffered-character" }]
          }]
        }
      })
    ),
    /allowed|model attempts/i
  );
  for (const [name, snapshot] of Object.entries(before)) assert.deepEqual(db[name], snapshot, name);
});

test("persistence adapter restores every domain collection when the final domain write fails", async () => {
  const db = executionDb();
  const before = Object.fromEntries([
    "videoProjects", "scriptVersions", "storyboards", "shots", "shotVersions",
    "assetCandidates", "assetConfirmations", "storyboardReviews"
  ].map((name) => [name, structuredClone(db[name])]));
  const context = executionContext(db, "restaurant", {
    persistOutput: true,
    persistDatabase: async (current) => {
      if (current.storyboardReviews.length > before.storyboardReviews.length) {
        throw new Error("domain persistence unavailable");
      }
    }
  });
  await assert.rejects(
    executeStoryboardNode(
      db,
      context,
      "storyboard_review",
      {},
      async () => ({ output: industryOutput("storyboard_review") })
    ),
    /domain persistence unavailable/i
  );
  for (const [name, snapshot] of Object.entries(before)) assert.deepEqual(db[name], snapshot, name);
});

test("does not offer an unbound candidate merely because it shares the consumer project", async () => {
  const db = executionDb();
  db.assetCandidates.push({
    id: "restaurant-unbound-candidate",
    projectId: "restaurant-project",
    status: "active",
    title: "Candidate from another video"
  });
  const before = structuredClone(db.assetCandidates);
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "asset_rank",
      {},
      async () => ({
        output: {
          shotId: "restaurant-shot",
          rankings: [{
            candidateId: "restaurant-unbound-candidate",
            rank: 1,
            score: 1,
            reason: "Guess from an unrelated video"
          }]
        }
      })
    ),
    /allowed|offered|model attempts/i
  );
  assert.deepEqual(db.assetCandidates, before);
});

test("rejects model-supplied storyboard review identity instead of overwriting server identity", async () => {
  const db = executionDb();
  const before = structuredClone(db.storyboardReviews);
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "storyboard_review",
      {},
      async () => ({
        output: {
          ...industryOutput("storyboard_review"),
          id: "forged-review",
          invocationId: "forged-invocation",
          projectId: "other-project",
          videoProjectId: "forged-video",
          storyboardId: "forged-storyboard"
        }
      })
    ),
    /identity|server|model attempts/i
  );
  assert.deepEqual(db.storyboardReviews, before);
});

test("bounds resolved storyboard retry and provider parameters before execution", async () => {
  const retryDb = executionDb();
  retryDb.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    retryCount: 50,
    maxTokens: 999999,
    timeoutMs: 999999
  };
  let attempts = 0;
  await assert.rejects(
    executeStoryboardNode(
      retryDb,
      executionContext(retryDb),
      "video_script",
      {},
      async () => {
        attempts += 1;
        throw new Error("provider unavailable");
      }
    ),
    /provider unavailable|model attempts/i
  );
  assert.ok(attempts <= 3, `expected a bounded retry count, received ${attempts} attempts`);

  const parameterDb = executionDb();
  parameterDb.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    retryCount: 0,
    maxTokens: 999999,
    timeoutMs: 999999
  };
  let parameters;
  await executeStoryboardNode(
    parameterDb,
    executionContext(parameterDb),
    "video_script",
    {},
    async (_model, request) => {
      parameters = request.parameters;
      return { output: restaurantScriptOutput() };
    }
  );
  assert.equal(parameters.maxTokens, 16000);
  assert.equal(parameters.timeoutMs, 120000);
  assert.ok(parameters.retryCount <= 2);
});

test("aborts a queued fallback when its live model assignment changes", async () => {
  const db = executionDb();
  db.aiModels.push(aiModel("replacement-fallback"));
  db.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    fallbackModelId: "fallback-model",
    retryCount: 0
  };
  const invoked = [];
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async (model) => {
        invoked.push(model.id);
        if (model.id === "node-model") {
          db.workflows[0].nodeAiConfig.video_script.fallbackModelId = "replacement-fallback";
          throw new Error("primary provider unavailable");
        }
        return { output: restaurantScriptOutput() };
      }
    ),
    /model (?:assignment|configuration).*changed|model attempts/i
  );
  assert.deepEqual(invoked, ["node-model"]);
});

test("aborts when the live resolver source changes even if the model ID stays the same", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = { retryCount: 1 };
  db.projectAiConfigs[0].defaults.text_generation.primaryModelId = "account-model";
  let invoked = 0;
  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async () => {
        invoked += 1;
        if (invoked === 1) {
          db.accountAiConfigs = [];
          throw new Error("retry after account config disappeared");
        }
        return { output: restaurantScriptOutput() };
      }
    ),
    /configuration source changed|model attempts/i
  );
  assert.equal(invoked, 1);
});

test("retry invokes and costs the latest validated model definition for the same ID", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 1 };
  const seen = [];
  const result = await executeStoryboardNode(
    db,
    executionContext(db),
    "video_script",
    {},
    async (model) => {
      seen.push({ provider: model.provider, modelName: model.modelName, unitCost: model.unitCost });
      if (seen.length === 1) {
        Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
          provider: "live-provider",
          modelName: "live-model-name",
          unitCost: 2,
          securityPolicyVersion: 2
        });
        throw new Error("retry with live definition");
      }
      return { output: restaurantScriptOutput(), usage: { total_tokens: 1000 } };
    }
  );
  assert.deepEqual(seen, [
    { provider: "test", modelName: "node-model-name", unitCost: 0.5 },
    { provider: "live-provider", modelName: "live-model-name", unitCost: 2 }
  ]);
  assert.equal(result.model.modelName, "live-model-name");
  assert.equal(db.aiExecutionLogs.at(-1).modelName, "live-model-name");
  assert.equal(db.aiCostLogs[0].provider, "live-provider");
  assert.equal(db.aiCostLogs[0].cost, 2);
});

test("fallback and repair invoke the latest validated model definitions for their IDs", async () => {
  const fallbackDb = executionDb();
  fallbackDb.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    fallbackModelId: "fallback-model",
    retryCount: 0
  };
  const fallbackSeen = [];
  await executeStoryboardNode(
    fallbackDb,
    executionContext(fallbackDb),
    "video_script",
    {},
    async (model) => {
      fallbackSeen.push(model.modelName);
      if (model.id === "node-model") {
        Object.assign(fallbackDb.aiModels.find((item) => item.id === "fallback-model"), {
          provider: "live-fallback-provider",
          modelName: "live-fallback-name",
          unitCost: 3
        });
        throw new Error("use fallback");
      }
      return { output: restaurantScriptOutput(), usage: { total_tokens: 1000 } };
    }
  );
  assert.deepEqual(fallbackSeen, ["node-model-name", "live-fallback-name"]);
  assert.equal(fallbackDb.aiCostLogs[0].modelName, "live-fallback-name");
  assert.equal(fallbackDb.aiCostLogs[0].cost, 3);

  const repairDb = executionDb();
  const repairSeen = [];
  const repaired = await executeStoryboardNode(
    repairDb,
    executionContext(repairDb),
    "video_script",
    {},
    async (model) => {
      repairSeen.push(model.modelName);
      if (repairSeen.length === 1) {
        Object.assign(repairDb.aiModels.find((item) => item.id === "node-model"), {
          provider: "live-repair-provider",
          modelName: "live-repair-name",
          unitCost: 4
        });
        return { output: '{"title":', usage: { total_tokens: 10 } };
      }
      return { output: restaurantScriptOutput(), usage: { total_tokens: 1000 } };
    }
  );
  assert.deepEqual(repairSeen, ["node-model-name", "live-repair-name"]);
  assert.equal(repaired.model.modelName, "live-repair-name");
  assert.equal(repairDb.aiCostLogs[0].provider, "live-repair-provider");
  assert.equal(repairDb.aiCostLogs[0].cost, 4);
});

test("schema-invalid primary retry and fallback attempts retain safe billed live attribution", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    fallbackModelId: "fallback-model",
    retryCount: 1
  };
  const beforeScripts = structuredClone(db.scriptVersions);
  const seen = [];
  let failure;

  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async (model) => {
        seen.push({ provider: model.provider, modelName: model.modelName });
        if (seen.length === 1) {
          Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
            provider: "live-retry-provider",
            modelName: "live-retry-name",
            unitCost: 2
          });
        }
        if (seen.length === 2) {
          Object.assign(db.aiModels.find((item) => item.id === "fallback-model"), {
            provider: "live-fallback-provider",
            modelName: "live-fallback-name",
            unitCost: 3
          });
        }
        return {
          output: {
            ...restaurantScriptOutput(),
            [`SCHEMA_RAW_SECRET_${seen.length}`]: "must not enter audit metadata"
          },
          usage: { total_tokens: 1000 }
        };
      }
    ),
    (error) => {
      failure = error;
      assert.match(error.message, /all model attempts failed/i);
      return true;
    }
  );

  assert.deepEqual(seen, [
    { provider: "test", modelName: "node-model-name" },
    { provider: "live-retry-provider", modelName: "live-retry-name" },
    { provider: "live-fallback-provider", modelName: "live-fallback-name" }
  ]);
  assert.equal(failure.cause.recordModelAttempt, true);
  assert.deepEqual(failure.cause.attemptResponse, { usage: { total_tokens: 1000 } });
  assert.equal(Object.hasOwn(failure.cause.attemptResponse, "output"), false);
  assert.equal(db.aiExecutionLogs.length, 3);
  assert.equal(db.aiCostLogs.length, 3);
  assert.deepEqual(db.aiExecutionLogs.map((item) => ({
    status: item.status,
    provider: item.provider,
    modelName: item.modelName,
    tokens: item.tokenUsage?.total_tokens,
    cost: item.cost,
    output: item.outputSnapshot
  })), [
    { status: "failed", provider: "test", modelName: "node-model-name", tokens: 1000, cost: 0.5, output: null },
    { status: "failed", provider: "live-retry-provider", modelName: "live-retry-name", tokens: 1000, cost: 2, output: null },
    { status: "failed", provider: "live-fallback-provider", modelName: "live-fallback-name", tokens: 1000, cost: 3, output: null }
  ]);
  const costsByInvocation = new Map(db.aiCostLogs.map((item) => [item.invocationId, item]));
  for (const log of db.aiExecutionLogs) {
    const cost = costsByInvocation.get(log.invocationId);
    assert.ok(cost);
    assert.deepEqual(
      { provider: cost.provider, modelName: cost.modelName, tokens: cost.tokens, cost: cost.cost },
      { provider: log.provider, modelName: log.modelName, tokens: 1000, cost: log.cost }
    );
  }
  assert.doesNotMatch(JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs, failure }), /SCHEMA_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("schema-invalid primary retry and fallback without usage retain unreported cost lineage", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = {
    primaryModelId: "node-model",
    fallbackModelId: "fallback-model",
    retryCount: 1
  };
  const beforeScripts = structuredClone(db.scriptVersions);
  const seen = [];
  let failure;

  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async (model) => {
        seen.push({ provider: model.provider, modelName: model.modelName });
        if (seen.length === 1) {
          Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
            provider: "live-retry-provider",
            modelName: "live-retry-name",
            unitCost: 2
          });
        }
        if (seen.length === 2) {
          Object.assign(db.aiModels.find((item) => item.id === "fallback-model"), {
            provider: "live-fallback-provider",
            modelName: "live-fallback-name",
            unitCost: 3
          });
        }
        return {
          output: {
            ...restaurantScriptOutput(),
            [`NO_USAGE_SCHEMA_RAW_SECRET_${seen.length}`]: "must not enter audit metadata"
          }
        };
      }
    ),
    (error) => {
      failure = error;
      assert.match(error.message, /all model attempts failed/i);
      return true;
    }
  );

  assert.deepEqual(seen, [
    { provider: "test", modelName: "node-model-name" },
    { provider: "live-retry-provider", modelName: "live-retry-name" },
    { provider: "live-fallback-provider", modelName: "live-fallback-name" }
  ]);
  assert.deepEqual(failure.cause.attemptResponse, {});
  assert.equal(db.aiExecutionLogs.length, 3);
  assert.equal(db.aiCostLogs.length, 3);
  assert.deepEqual(db.aiExecutionLogs.map((item) => ({
    provider: item.provider,
    modelName: item.modelName,
    tokenUsage: item.tokenUsage,
    cost: item.cost,
    status: item.status
  })), [
    { provider: "test", modelName: "node-model-name", tokenUsage: null, cost: null, status: "failed" },
    { provider: "live-retry-provider", modelName: "live-retry-name", tokenUsage: null, cost: null, status: "failed" },
    { provider: "live-fallback-provider", modelName: "live-fallback-name", tokenUsage: null, cost: null, status: "failed" }
  ]);
  const costsByInvocation = new Map(db.aiCostLogs.map((item) => [item.invocationId, item]));
  const orderedCosts = db.aiExecutionLogs.map((log) => costsByInvocation.get(log.invocationId));
  assert.deepEqual(orderedCosts.map((item) => ({
    provider: item.provider,
    modelName: item.modelName,
    usageStatus: item.usageStatus,
    tokens: item.tokens,
    cost: item.cost
  })), [
    { provider: "test", modelName: "node-model-name", usageStatus: "unreported", tokens: null, cost: null },
    { provider: "live-retry-provider", modelName: "live-retry-name", usageStatus: "unreported", tokens: null, cost: null },
    { provider: "live-fallback-provider", modelName: "live-fallback-name", usageStatus: "unreported", tokens: null, cost: null }
  ]);
  assert.ok(orderedCosts.every((item) => Number.isInteger(item.estimatedTokens) && item.estimatedTokens > 0));
  assert.equal(new Set(orderedCosts.map((item) => item.estimatedTokens)).size, 1);
  assert.equal(orderedCosts[1].estimatedCost, orderedCosts[0].estimatedCost * 4);
  assert.equal(orderedCosts[2].estimatedCost, orderedCosts[0].estimatedCost * 6);
  assert.doesNotMatch(JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs, failure }), /NO_USAGE_SCHEMA_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("schema-invalid repair retains safe billed live attribution without persisting an artifact", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 0 };
  const beforeScripts = structuredClone(db.scriptVersions);
  let calls = 0;
  let failure;

  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async () => {
        calls += 1;
        if (calls === 1) {
          Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
            provider: "live-repair-provider",
            modelName: "live-repair-name",
            unitCost: 4
          });
          return { output: '{"title":', usage: { total_tokens: 1000 } };
        }
        return {
          output: {
            ...restaurantScriptOutput(),
            REPAIR_SCHEMA_RAW_SECRET: "must not enter audit metadata"
          },
          usage: { total_tokens: 1000 }
        };
      }
    ),
    (error) => {
      failure = error;
      assert.match(error.message, /all model attempts failed/i);
      return true;
    }
  );

  assert.equal(calls, 2);
  assert.equal(failure.cause.recordModelAttempt, true);
  assert.deepEqual(failure.cause.attemptResponse, { usage: { total_tokens: 1000 } });
  assert.equal(Object.hasOwn(failure.cause.attemptResponse, "output"), false);
  assert.deepEqual(db.aiExecutionLogs.map((item) => ({
    nodeKey: item.nodeKey,
    status: item.status,
    provider: item.provider,
    modelName: item.modelName,
    tokens: item.tokenUsage?.total_tokens,
    cost: item.cost
  })), [
    { nodeKey: "video_script", status: "failed", provider: "test", modelName: "node-model-name", tokens: 1000, cost: 0.5 },
    { nodeKey: "video_script_repair", status: "failed", provider: "live-repair-provider", modelName: "live-repair-name", tokens: 1000, cost: 4 }
  ]);
  assert.equal(db.aiExecutionLogs[1].parentInvocationId, db.aiExecutionLogs[0].invocationId);
  assert.equal(db.aiCostLogs.length, 2);
  assert.deepEqual(
    new Set(db.aiCostLogs.map((item) => item.invocationId)),
    new Set(db.aiExecutionLogs.map((item) => item.invocationId))
  );
  assert.doesNotMatch(JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs, failure }), /REPAIR_SCHEMA_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("malformed primary and schema-invalid repair without usage retain unreported cost lineage", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 0 };
  const beforeScripts = structuredClone(db.scriptVersions);
  let calls = 0;
  let failure;

  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async () => {
        calls += 1;
        if (calls === 1) {
          Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
            provider: "live-repair-provider",
            modelName: "live-repair-name",
            unitCost: 4
          });
          return { output: '{"title":' };
        }
        return {
          output: {
            ...restaurantScriptOutput(),
            NO_USAGE_REPAIR_SCHEMA_RAW_SECRET: "must not enter audit metadata"
          }
        };
      }
    ),
    (error) => {
      failure = error;
      assert.match(error.message, /all model attempts failed/i);
      return true;
    }
  );

  assert.equal(calls, 2);
  assert.deepEqual(failure.cause.attemptResponse, {});
  assert.deepEqual(db.aiExecutionLogs.map((item) => ({
    nodeKey: item.nodeKey,
    provider: item.provider,
    modelName: item.modelName,
    tokenUsage: item.tokenUsage,
    cost: item.cost,
    status: item.status
  })), [
    { nodeKey: "video_script", provider: "test", modelName: "node-model-name", tokenUsage: null, cost: null, status: "failed" },
    { nodeKey: "video_script_repair", provider: "live-repair-provider", modelName: "live-repair-name", tokenUsage: null, cost: null, status: "failed" }
  ]);
  assert.equal(db.aiExecutionLogs[1].parentInvocationId, db.aiExecutionLogs[0].invocationId);
  assert.equal(db.aiCostLogs.length, 2);
  const costsByInvocation = new Map(db.aiCostLogs.map((item) => [item.invocationId, item]));
  for (const log of db.aiExecutionLogs) {
    const cost = costsByInvocation.get(log.invocationId);
    assert.ok(cost);
    assert.equal(cost.provider, log.provider);
    assert.equal(cost.modelName, log.modelName);
    assert.equal(cost.usageStatus, "unreported");
    assert.equal(cost.tokens, null);
    assert.equal(cost.cost, null);
    assert.ok(Number.isInteger(cost.estimatedTokens) && cost.estimatedTokens > 0);
    assert.ok(Number.isFinite(cost.estimatedCost) && cost.estimatedCost >= 0);
  }
  assert.doesNotMatch(JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs, failure }), /NO_USAGE_REPAIR_SCHEMA_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("schema-invalid nested token details stay safe without fabricating actual totals", async () => {
  const db = executionDb();
  db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 0 };
  const beforeScripts = structuredClone(db.scriptVersions);
  let failure;

  await assert.rejects(
    executeStoryboardNode(
      db,
      executionContext(db),
      "video_script",
      {},
      async () => ({
        output: {
          ...restaurantScriptOutput(),
          NESTED_USAGE_SCHEMA_RAW_SECRET: "must not enter audit metadata"
        },
        usage: {
          prompt_tokens_details: { cached_tokens: 5, provider_note: "NESTED_USAGE_RAW_SECRET" },
          completion_tokens_details: { reasoning_tokens: 0 },
          provider_note: "NESTED_USAGE_RAW_SECRET"
        }
      })
    ),
    (error) => {
      failure = error;
      assert.match(error.message, /all model attempts failed/i);
      return true;
    }
  );

  const safeUsage = {
    prompt_tokens_details: { cached_tokens: 5 },
    completion_tokens_details: { reasoning_tokens: 0 }
  };
  assert.deepEqual(failure.cause.attemptResponse, { usage: safeUsage });
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual(db.aiExecutionLogs[0].tokenUsage, safeUsage);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "reported",
    tokens: null,
    cost: null
  });
  assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
  assert.ok(Number.isFinite(db.aiCostLogs[0].estimatedCost) && db.aiCostLogs[0].estimatedCost > 0);
  assert.doesNotMatch(JSON.stringify({ failure, logs: db.aiExecutionLogs, costs: db.aiCostLogs }), /NESTED_USAGE_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
});

function fakeProviderTransport(contents, { includeUsage = true } = {}) {
  const calls = [];
  return {
    calls,
    options: {
      providerApiKey: "fake-provider-key",
      providerBaseUrl: "https://provider.invalid/v1",
      fetchImpl: async (_url, request) => {
        calls.push(JSON.parse(request.body));
        const content = contents.shift();
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content } }],
            ...(includeUsage ? { usage: { total_tokens: calls.length === 1 ? 10 : 1000 } } : {})
          })
        };
      }
    }
  };
}

test("default real-provider schema-invalid JSON records billed failure without raw output or persistence", async () => {
  const db = executionDb();
  Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
    provider: "openai",
    modelName: "structured-live-model",
    unitCost: 2
  });
  db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 0 };
  const transport = fakeProviderTransport([
    JSON.stringify({
      ...restaurantScriptOutput(),
      DEFAULT_SCHEMA_RAW_SECRET: "must not enter audit metadata"
    })
  ]);
  const beforeScripts = structuredClone(db.scriptVersions);
  const context = executionContext(db, "restaurant", { providerTransport: transport.options });
  delete context.persistOutput;

  await assert.rejects(executeStoryboardNode(db, context, "video_script", {}), /all model attempts failed/i);

  assert.equal(transport.calls.length, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    provider: db.aiExecutionLogs[0].provider,
    modelName: db.aiExecutionLogs[0].modelName,
    tokens: db.aiExecutionLogs[0].tokenUsage?.total_tokens,
    cost: db.aiExecutionLogs[0].cost,
    costInvocationId: db.aiCostLogs[0].invocationId
  }, {
    provider: "openai",
    modelName: "structured-live-model",
    tokens: 10,
    cost: 0.02,
    costInvocationId: db.aiExecutionLogs[0].invocationId
  });
  assert.doesNotMatch(JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs }), /DEFAULT_SCHEMA_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
});

test("default real-provider schema-invalid JSON without usage records unreported estimates", async () => {
  const db = executionDb();
  Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
    provider: "openai",
    modelName: "structured-live-model",
    unitCost: 2
  });
  db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 0 };
  const transport = fakeProviderTransport([
    JSON.stringify({
      ...restaurantScriptOutput(),
      DEFAULT_NO_USAGE_SCHEMA_RAW_SECRET: "must not enter audit metadata"
    })
  ], { includeUsage: false });
  const beforeScripts = structuredClone(db.scriptVersions);
  const context = executionContext(db, "restaurant", { providerTransport: transport.options });
  delete context.persistOutput;

  await assert.rejects(executeStoryboardNode(db, context, "video_script", {}), /all model attempts failed/i);

  assert.equal(transport.calls.length, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    provider: db.aiExecutionLogs[0].provider,
    modelName: db.aiExecutionLogs[0].modelName,
    tokenUsage: db.aiExecutionLogs[0].tokenUsage,
    cost: db.aiExecutionLogs[0].cost,
    costProvider: db.aiCostLogs[0].provider,
    costModelName: db.aiCostLogs[0].modelName,
    costInvocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    actualCost: db.aiCostLogs[0].cost
  }, {
    provider: "openai",
    modelName: "structured-live-model",
    tokenUsage: null,
    cost: null,
    costProvider: "openai",
    costModelName: "structured-live-model",
    costInvocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "unreported",
    tokens: null,
    actualCost: null
  });
  assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
  assert.ok(Number.isFinite(db.aiCostLogs[0].estimatedCost) && db.aiCostLogs[0].estimatedCost > 0);
  assert.doesNotMatch(JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs }), /DEFAULT_NO_USAGE_SCHEMA_RAW_SECRET/);
  assert.deepEqual(db.scriptVersions, beforeScripts);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("default real-provider missing content records completed responses with and without usage", async () => {
  for (const { usage, usageStatus, tokens, cost } of [
    { usage: { total_tokens: 100 }, usageStatus: "reported", tokens: 100, cost: 0.2 },
    { usage: undefined, usageStatus: "unreported", tokens: null, cost: null }
  ]) {
    const db = executionDb();
    Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
      provider: "openai",
      modelName: "structured-live-model",
      unitCost: 2
    });
    db.workflows[0].nodeAiConfig.video_script = { primaryModelId: "node-model", retryCount: 0 };
    const beforeScripts = structuredClone(db.scriptVersions);
    let providerCalls = 0;
    const context = executionContext(db, "restaurant", {
      providerTransport: {
        providerApiKey: "fake-provider-key",
        providerBaseUrl: "https://provider.invalid/v1",
        fetchImpl: async () => {
          providerCalls += 1;
          return {
            ok: true,
            json: async () => ({
              choices: [],
              providerDebug: "MISSING_CONTENT_RAW_SECRET",
              ...(usage ? { usage } : {})
            })
          };
        }
      }
    });
    delete context.persistOutput;
    let failure;

    await assert.rejects(executeStoryboardNode(db, context, "video_script", {}), (error) => {
      failure = error;
      return true;
    });

    assert.equal(providerCalls, 1);
    assert.equal(db.aiExecutionLogs.length, 1);
    assert.equal(db.aiExecutionLogs[0].status, "failed");
    assert.equal(db.aiExecutionLogs[0].outputSnapshot, null);
    assert.equal(db.aiCostLogs.length, 1);
    assert.deepEqual({
      invocationId: db.aiCostLogs[0].invocationId,
      usageStatus: db.aiCostLogs[0].usageStatus,
      tokens: db.aiCostLogs[0].tokens,
      cost: db.aiCostLogs[0].cost
    }, {
      invocationId: db.aiExecutionLogs[0].invocationId,
      usageStatus,
      tokens,
      cost
    });
    if (usageStatus === "unreported") {
      assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
      assert.ok(Number.isFinite(db.aiCostLogs[0].estimatedCost) && db.aiCostLogs[0].estimatedCost > 0);
    }
    assert.doesNotMatch(JSON.stringify({ failure, logs: db.aiExecutionLogs, costs: db.aiCostLogs }), /MISSING_CONTENT_RAW_SECRET/);
    assert.deepEqual(db.scriptVersions, beforeScripts);
    assert.equal(db.characterUsageLogs.length, 0);
  }
});

test("default real-provider composition repairs malformed JSON once and persists the repair producer", async () => {
  const db = executionDb();
  Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
    provider: "openai",
    modelName: "structured-live-model",
    unitCost: 2
  });
  const transport = fakeProviderTransport([
    '{"title":',
    JSON.stringify(restaurantScriptOutput())
  ]);
  const context = executionContext(db, "restaurant", { providerTransport: transport.options });
  delete context.persistOutput;

  const result = await executeStoryboardNode(db, context, "video_script", {});

  assert.equal(transport.calls.length, 2);
  assert.match(transport.calls[1].messages[0].content, /repair/i);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.status), ["failed", "success"]);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.nodeKey), ["video_script", "video_script_repair"]);
  const [malformedLog, repairLog] = db.aiExecutionLogs;
  assert.equal(repairLog.parentInvocationId, malformedLog.invocationId);
  assert.equal(repairLog.rootInvocationId, malformedLog.invocationId);
  assert.equal(result.invocationId, repairLog.invocationId);
  assert.equal(result.parentInvocationId, malformedLog.invocationId);
  assert.equal(db.aiCostLogs.length, 2);
  assert.deepEqual(
    new Set(db.aiCostLogs.map((item) => item.invocationId)),
    new Set(db.aiExecutionLogs.map((item) => item.invocationId))
  );
  assert.equal(db.characterUsageLogs.length, 1);
  assert.equal(db.characterUsageLogs[0].invocationId, repairLog.invocationId);
  assert.equal(db.scriptVersions.at(-1).producerInvocationId, repairLog.invocationId);
});

test("default provider failed repair records both attempts and leaves domain state unchanged", async () => {
  const db = executionDb();
  Object.assign(db.aiModels.find((item) => item.id === "node-model"), {
    provider: "openai",
    modelName: "structured-live-model"
  });
  const transport = fakeProviderTransport(['{"title":', '{"still":']);
  const before = structuredClone(db.scriptVersions);
  const context = executionContext(db, "restaurant", { providerTransport: transport.options });
  delete context.persistOutput;

  await assert.rejects(executeStoryboardNode(db, context, "video_script", {}), /malformed json/i);

  assert.equal(transport.calls.length, 2);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.status), ["failed", "failed"]);
  assert.equal(db.aiExecutionLogs[1].parentInvocationId, db.aiExecutionLogs[0].invocationId);
  assert.equal(db.aiCostLogs.length, 2);
  assert.deepEqual(db.scriptVersions, before);
});

test("M3 repair provider failure persists no raw body, prompt, credential, or path text", async () => {
  const db = executionDb();
  let calls = 0;

  await assert.rejects(executeStoryboardNode(
    db,
    executionContext(db),
    "video_script",
    {},
    async () => {
      calls += 1;
      if (calls === 1) return { output: '{"title":', usage: { total_tokens: 1 } };
      throw new Error(
        "repair raw body Bearer REPAIR_SECRET_123 prompt sk-repair-secret-123456 at C:/private/repair.json"
      );
    }
  ), /model attempts failed|provider request failed/i);

  assert.equal(calls, 2);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.nodeKey), [
    "video_script", "video_script_repair"
  ]);
  assert.deepEqual(db.aiExecutionLogs[1].error, {
    name: "Error",
    category: "provider_error",
    code: "AI_PROVIDER_ERROR",
    statusCode: null,
    message: "AI provider request failed"
  });
  assert.doesNotMatch(
    JSON.stringify(db.aiExecutionLogs),
    /REPAIR_SECRET|repair-secret|private|raw body/i
  );
});

test("repaired review persistence and usage point only to the repair invocation", async () => {
  const db = executionDb();
  const context = executionContext(db);
  delete context.persistOutput;
  let calls = 0;
  const result = await executeStoryboardNode(
    db,
    context,
    "storyboard_review",
    {},
    async () => {
      calls += 1;
      return calls === 1
        ? { output: '{"decision":', usage: { total_tokens: 2 }, cost: 0.02 }
        : { output: industryOutput("storyboard_review"), usage: { total_tokens: 4 }, cost: 0.04 };
    }
  );
  const [malformedLog, repairLog] = db.aiExecutionLogs;
  assert.equal(malformedLog.status, "failed");
  assert.equal(repairLog.status, "success");
  assert.equal(repairLog.parentInvocationId, malformedLog.invocationId);
  assert.equal(result.invocationId, repairLog.invocationId);
  assert.equal(db.storyboardReviews.at(-1).invocationId, repairLog.invocationId);
  assert.deepEqual(new Set(db.characterUsageLogs.map((item) => item.invocationId)), new Set([repairLog.invocationId]));
});

test("gateway sends explicit structured prompts with bounded resolved parameters", async () => {
  let body;
  const response = await callRealModel({
    route: { provider: "test", modelName: "structured-model" },
    taskType: "storyboard_generate",
    input: { attacker: "must not become the user prompt" },
    systemContext: "SAFE STRUCTURED SYSTEM",
    userPrompt: "SAFE STRUCTURED USER",
    parameters: { temperature: 0.25, maxTokens: 321, timeoutMs: 1000 },
    providerApiKey: "test-key",
    providerBaseUrl: "https://provider.example/v1",
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { total_tokens: 3 }
        })
      };
    }
  });

  assert.deepEqual(response.output, { ok: true });
  assert.deepEqual(body.messages, [
    { role: "system", content: "SAFE STRUCTURED SYSTEM" },
    { role: "user", content: "SAFE STRUCTURED USER" }
  ]);
  assert.equal(body.temperature, 0.25);
  assert.equal(body.max_tokens, 321);
});
