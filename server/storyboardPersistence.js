const { id } = require("./id");
const { createScriptVersion } = require("./videoProjects");
const { createStoryboard, createShotVersion, replaceGeneratedShots } = require("./storyboards");

const DOMAIN_COLLECTIONS = Object.freeze([
  "videoProjects", "scriptVersions", "storyboards", "shots", "shotVersions",
  "assetCandidates", "assetConfirmations", "storyboardReviews"
]);

function persistenceContext(state) {
  return {
    projectId: state.videoProject.projectId,
    videoProjectId: state.videoProject.id,
    consumerFactSourceIds: state.facts.map((item) => item.id)
  };
}

function withProducerMetadata(value, invocationId, inheritedMetadata) {
  return {
    ...structuredClone(value),
    metadata: {
      ...(inheritedMetadata && typeof inheritedMetadata === "object" && !Array.isArray(inheritedMetadata)
        ? structuredClone(inheritedMetadata)
        : {}),
      ...(value?.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata)
        ? structuredClone(value.metadata)
        : {}),
      producerInvocationId: invocationId
    }
  };
}

function currentVersionInput(state, output, invocationId) {
  if (!state.currentShot?.shot || !state.currentShot?.version) {
    throw new Error("Current shot is required for this storyboard node");
  }
  const merged = {
    ...structuredClone(state.currentShot.version),
    ...withProducerMetadata(output, invocationId, state.currentShot.version.metadata)
  };
  for (const key of ["id", "shotId", "version", "sourceVersionId", "createdAt", "createdBy"]) {
    delete merged[key];
  }
  return merged;
}

function applyValidatedOutput(db, state, context, nodeType, output, invocationId) {
  const actor = context.actor || { id: context.actorId || "storyboard-ai" };
  const domainContext = persistenceContext(state);
  if (nodeType === "video_script") {
    return createScriptVersion(db, domainContext, {
      ...structuredClone(output),
      producerInvocationId: invocationId,
      expectedCurrentVersionId: state.videoProject.currentScriptVersionId
    }, actor);
  }
  if (nodeType === "storyboard_generate") {
    const shots = output.shots.map((shot) => withProducerMetadata(shot, invocationId));
    if (state.videoProject.storyboardId) {
      const board = db.storyboards.find((item) => item.id === state.videoProject.storyboardId
        && item.videoProjectId === state.videoProject.id);
      if (!board) throw new Error("Current storyboard is not available");
      return replaceGeneratedShots(db, domainContext, {
        expectedRevision: board.revision,
        shots
      }, actor);
    }
    return createStoryboard(db, domainContext, { shots }, actor);
  }
  if (["shot_prompt_generate", "shot_route"].includes(nodeType)) {
    return createShotVersion(
      db,
      domainContext,
      state.currentShot.shot.id,
      currentVersionInput(state, output, invocationId),
      state.currentShot.shot.currentVersionId,
      actor
    );
  }
  if (nodeType === "asset_rank") {
    const rankedAt = new Date().toISOString();
    return output.rankings.map((ranking) => {
      const candidate = db.assetCandidates.find((item) => item.id === ranking.candidateId
        && state.candidates.some((offered) => offered.id === item.id));
      if (!candidate) throw new Error(`Asset candidate ${ranking.candidateId} is no longer offered`);
      Object.assign(candidate, {
        rank: ranking.rank,
        score: ranking.score,
        rankReason: ranking.reason,
        rankedByInvocationId: invocationId,
        rankedAt
      });
      return structuredClone(candidate);
    });
  }
  if (nodeType === "storyboard_review") {
    const review = {
      ...structuredClone(output),
      id: id("storyboard_review"),
      invocationId,
      projectId: state.videoProject.projectId,
      videoProjectId: state.videoProject.id,
      storyboardId: state.videoProject.storyboardId,
      createdBy: actor.id,
      createdAt: new Date().toISOString()
    };
    db.storyboardReviews ||= [];
    db.storyboardReviews.push(review);
    return structuredClone(review);
  }
  throw new Error(`Unsupported storyboard node type "${nodeType}"`);
}

async function persistValidatedOutput(db, state, context, nodeType, output, invocationId, persistDatabase) {
  const before = Object.fromEntries(DOMAIN_COLLECTIONS.map((name) => [
    name,
    structuredClone(Array.isArray(db[name]) ? db[name] : [])
  ]));
  try {
    const persisted = applyValidatedOutput(db, state, context, nodeType, output, invocationId);
    await persistDatabase(db);
    return structuredClone(persisted);
  } catch (error) {
    for (const [name, snapshot] of Object.entries(before)) db[name] = snapshot;
    throw error;
  }
}

module.exports = { persistValidatedOutput };
