const crypto = require("node:crypto");

const { id } = require("./id");
const { resolveCharacterAccess } = require("./characterAccess");
const { listCharacterReferences } = require("./characterReferences");
const { sanitizeSnapshotValue } = require("./characterSnapshot");
const { isEnabledStatus } = require("./lifecycle");
const { canAccessProject } = require("./permissions");
const { VISUAL_TYPES, validateShotRoute } = require("./shotRouter");
const { executeStoryboardNode } = require("./storyboardAi");
const { getVideoProject } = require("./videoProjects");

const VISUAL_TYPE_SET = new Set(VISUAL_TYPES);
const ORDINARY_ASSET_SOURCES = new Set(["project_asset", "account_asset"]);
const MOVING_ASSET_TYPES = new Set(["video", "screen_recording", "ui_demo", "avatar"]);
const REFERENCE_ROUTES = new Set(["ai_video", "image", "avatar"]);
const INPUT_REQUIREMENT_FIELDS = new Set(["route", "notes", "constraints"]);
const MAX_TITLE_LENGTH = 200;
const MAX_REASON_LENGTH = 500;
const MAX_CANDIDATES = 100;
const MAX_NOTE_LENGTH = 1000;
const MAX_CONSTRAINTS = 20;
const ASPECT_RATIO_TOLERANCE = 0.02;
const ASPECT_ORIENTATIONS = new Set(["portrait", "landscape", "square"]);

const ROUTE_TYPES = Object.freeze({
  ai_video: new Set(["video", "image", "character_reference"]),
  project_asset: new Set(["video", "image", "project_asset"]),
  screen_recording: new Set(["screen_recording", "video"]),
  image: new Set(["image", "screenshot", "character_reference"]),
  ui_demo: new Set(["ui_demo", "screenshot", "image", "video"]),
  text_animation: new Set(["text_animation", "template", "image"]),
  chart: new Set(["chart", "template", "image"]),
  avatar: new Set(["avatar", "video", "image", "character_reference"])
});

function errorWithStatus(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw errorWithStatus(`${field} is required`);
  return text;
}

function collection(db, name) {
  if (!db || typeof db !== "object") throw errorWithStatus("database is required");
  db[name] ||= [];
  if (!Array.isArray(db[name])) throw errorWithStatus(`${name} must be an array`);
  return db[name];
}

function clone(value) {
  return structuredClone(value);
}

function boundedText(value, limit = MAX_TITLE_LENGTH) {
  if (typeof value !== "string") return "";
  const safe = sanitizeSnapshotValue(value);
  return typeof safe === "string" ? safe.trim().slice(0, limit) : "";
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stableHash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizedStringList(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean))]
    : [];
}

function assetVersion(asset) {
  const value = asset.version ?? asset.assetVersion ?? asset.contentVersion ?? asset.updatedAt ?? "1";
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return "1";
  const safe = sanitizeSnapshotValue(value);
  return typeof safe === "string" && safe.trim() ? safe.trim().slice(0, 200) : "1";
}

function dimensionEvidence(asset) {
  const widthProvided = asset.width !== undefined;
  const heightProvided = asset.height !== undefined;
  const resolutionProvided = asset.resolution !== undefined;
  let width = finiteNumber(asset.width);
  let height = finiteNumber(asset.height);
  let valid = (!widthProvided || (width !== undefined && width > 0))
    && (!heightProvided || (height !== undefined && height > 0));
  if (resolutionProvided) {
    const match = typeof asset.resolution === "string"
      ? asset.resolution.trim().match(/^(\d{2,5})\s*[x\u00d7]\s*(\d{2,5})$/i)
      : null;
    if (!match) {
      valid = false;
    } else {
      const resolutionWidth = Number(match[1]);
      const resolutionHeight = Number(match[2]);
      if ((width !== undefined && width !== resolutionWidth)
        || (height !== undefined && height !== resolutionHeight)) valid = false;
      width ??= resolutionWidth;
      height ??= resolutionHeight;
    }
  }
  return {
    valid,
    width,
    height,
    resolutionKnown: valid && width !== undefined && height !== undefined
  };
}

function parseResolution(asset) {
  const { width, height } = dimensionEvidence(asset);
  return { width, height };
}

function normalizedAspectRatio(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const pair = text.match(/^(\d+(?:\.\d+)?)\s*[:/x\u00d7]\s*(\d+(?:\.\d+)?)$/i);
  if (pair) {
    const width = Number(pair[1]);
    const height = Number(pair[2]);
    return width > 0 && height > 0 ? width / height : undefined;
  }
  const decimal = Number(text);
  return Number.isFinite(decimal) && decimal > 0 ? decimal : undefined;
}

function ratiosAgree(left, right) {
  return Math.abs(left - right) <= ASPECT_RATIO_TOLERANCE;
}

function ratioOrientation(ratio) {
  if (ratiosAgree(ratio, 1)) return "square";
  return ratio < 1 ? "portrait" : "landscape";
}

function analyzeAspectEvidence(asset, targetRatio) {
  const target = normalizedAspectRatio(targetRatio);
  const dimensions = dimensionEvidence(asset);
  const declaredPresent = asset.aspectRatio !== undefined;
  const declared = declaredPresent ? normalizedAspectRatio(asset.aspectRatio) : undefined;
  const orientationPresent = asset.orientation !== undefined;
  const orientation = orientationPresent && typeof asset.orientation === "string"
    ? asset.orientation.trim().toLowerCase()
    : undefined;
  const dimensionRatio = dimensions.resolutionKnown ? dimensions.width / dimensions.height : undefined;
  const valid = target !== undefined
    && dimensions.valid
    && (!declaredPresent || declared !== undefined)
    && (!orientationPresent || ASPECT_ORIENTATIONS.has(orientation));
  let compatible = valid;
  if (compatible && declared !== undefined && !ratiosAgree(declared, target)) compatible = false;
  if (compatible && dimensionRatio !== undefined && !ratiosAgree(dimensionRatio, target)) compatible = false;
  if (compatible && declared !== undefined && dimensionRatio !== undefined
    && !ratiosAgree(declared, dimensionRatio)) compatible = false;
  if (compatible && orientation !== undefined) {
    if (orientation !== ratioOrientation(target)) compatible = false;
    if (declared !== undefined && orientation !== ratioOrientation(declared)) compatible = false;
    if (dimensionRatio !== undefined && orientation !== ratioOrientation(dimensionRatio)) compatible = false;
  }
  return {
    valid,
    compatible,
    declared,
    orientation,
    width: dimensions.width,
    height: dimensions.height,
    resolutionKnown: dimensions.resolutionKnown,
    ratioKnown: declared !== undefined || dimensionRatio !== undefined
  };
}

function compatibleAspect(asset, targetRatio) {
  const evidence = analyzeAspectEvidence(asset, targetRatio);
  return evidence.valid && evidence.compatible && evidence.ratioKnown;
}

function sufficientResolution(asset) {
  const { width, height } = parseResolution(asset);
  return Boolean(width && height && width >= 720 && height >= 1280);
}

function inferredType(asset) {
  const explicit = asset.assetType || asset.type;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim().toLowerCase();
  const mimeType = typeof asset.mimeType === "string" ? asset.mimeType.toLowerCase() : "";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  return "";
}

function routeCompatible(asset, route, source) {
  const capabilities = normalizedStringList(asset.compatibleVisualTypes || asset.capabilities)
    .map((item) => item.toLowerCase());
  if (capabilities.length && !capabilities.includes(route)) return false;
  const type = source === "character_reference" ? "character_reference" : inferredType(asset);
  return ROUTE_TYPES[route]?.has(type) === true;
}

function accountCompatible(asset, state, source) {
  const accountIds = normalizedStringList(asset.allowedAccountIds || asset.platformAccountIds);
  const boundAccountId = asset.platformAccountId || asset.accountId;
  if (source === "account_asset" && !boundAccountId && !accountIds.length) return false;
  if (accountIds.length && !accountIds.includes(state.account.id)) return false;
  if (boundAccountId && boundAccountId !== state.account.id) return false;
  const platforms = normalizedStringList(asset.platforms || asset.targetPlatforms);
  if (platforms.length && !platforms.includes(state.account.platform)) return false;
  if (asset.platform && asset.platform !== state.account.platform) return false;
  return true;
}

function durationCompatible(asset, version) {
  const type = inferredType(asset);
  if (!MOVING_ASSET_TYPES.has(type)) return true;
  const duration = finiteNumber(asset.durationSeconds ?? asset.duration);
  if (duration === undefined || duration < version.durationSeconds) return false;
  if (finiteNumber(asset.minDurationSeconds) !== undefined
    && version.durationSeconds < asset.minDurationSeconds) return false;
  if (finiteNumber(asset.maxDurationSeconds) !== undefined
    && version.durationSeconds > asset.maxDurationSeconds) return false;
  return true;
}

function compatibility(asset, targetRatio) {
  const { width, height } = parseResolution(asset);
  const durationSeconds = finiteNumber(asset.durationSeconds ?? asset.duration);
  return {
    aspectRatio: targetRatio,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {})
  };
}

function rawReferenceCompatibility(reference) {
  const dimensions = dimensionEvidence(reference);
  const declared = reference.aspectRatio !== undefined
    ? normalizedAspectRatio(reference.aspectRatio)
    : undefined;
  const dimensionAspectRatio = dimensions.resolutionKnown
    ? dimensions.width / dimensions.height
    : undefined;
  const orientation = typeof reference.orientation === "string"
    ? reference.orientation.trim().toLowerCase()
    : undefined;
  const durationSeconds = finiteNumber(reference.durationSeconds ?? reference.duration);
  return {
    ...(declared !== undefined ? { aspectRatio: declared } : {}),
    ...(dimensionAspectRatio !== undefined ? { dimensionAspectRatio } : {}),
    ...(orientation !== undefined ? { orientation } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(dimensions.width !== undefined ? { width: dimensions.width } : {}),
    ...(dimensions.height !== undefined ? { height: dimensions.height } : {})
  };
}

function referenceCompatibility(reference, targetRatio) {
  const evidence = analyzeAspectEvidence(reference, targetRatio);
  const durationSeconds = finiteNumber(reference.durationSeconds ?? reference.duration);
  const aspectRatio = evidence.ratioKnown ? targetRatio : "unknown";
  const durationNeeded = inferredType(reference) === "video";
  const needsValidation = aspectRatio === "unknown" || !evidence.resolutionKnown
    || (durationNeeded && durationSeconds === undefined);
  return {
    aspectRatio,
    ...(evidence.orientation !== undefined ? { orientation: evidence.orientation } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(evidence.width !== undefined ? { width: evidence.width } : {}),
    ...(evidence.height !== undefined ? { height: evidence.height } : {}),
    ...(!evidence.resolutionKnown ? { resolution: "unknown" } : {}),
    validationStatus: needsValidation ? "needs_validation" : "validated"
  };
}

function authoritativeAssetIdentity(asset) {
  return {
    id: asset.id,
    projectId: asset.projectId,
    status: asset.status,
    assetSource: asset.assetSource || "project_asset",
    assetType: asset.assetType || asset.type || "",
    version: assetVersion(asset),
    contentId: asset.contentId,
    contentVersion: asset.contentVersion,
    contentHash: asset.contentHash,
    checksum: asset.checksum,
    etag: asset.etag,
    updatedAt: asset.updatedAt,
    platformAccountId: asset.platformAccountId || asset.accountId || null,
    allowedAccountIds: normalizedStringList(asset.allowedAccountIds || asset.platformAccountIds),
    platforms: normalizedStringList(asset.platforms || asset.targetPlatforms),
    capabilities: normalizedStringList(asset.compatibleVisualTypes || asset.capabilities),
    compatibility: compatibility(asset, "9:16")
  };
}

function authoritativeReferenceIdentity(reference) {
  return {
    id: reference.id,
    characterId: reference.characterId,
    status: reference.status,
    mimeType: reference.mimeType,
    referenceType: reference.referenceType,
    sha256: reference.sha256,
    updatedAt: reference.updatedAt,
    capabilities: normalizedStringList(reference.compatibleVisualTypes || reference.capabilities),
    compatibility: rawReferenceCompatibility(reference)
  };
}

function candidateDto(candidate) {
  return clone({
    id: candidate.id,
    assetSource: candidate.assetSource,
    assetId: candidate.assetId,
    assetVersion: candidate.assetVersion,
    assetType: candidate.assetType,
    title: boundedText(candidate.title),
    compatibility: candidate.compatibility,
    authorizationSnapshot: candidate.authorizationSnapshot,
    ...(Number.isFinite(candidate.rank) ? { rank: candidate.rank } : {}),
    ...(Number.isFinite(candidate.score) ? { score: candidate.score } : {}),
    ...(typeof candidate.rankReason === "string" ? { reason: candidate.rankReason } : {})
  });
}

function liveState(db, context, shotId, now = new Date()) {
  const projectId = requiredText(context?.projectId, "projectId");
  const videoProjectId = requiredText(context?.videoProjectId || context?.id, "videoProjectId");
  const parsedNow = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(parsedNow.valueOf())) throw errorWithStatus("now must be a valid timestamp");
  const videoProject = getVideoProject(db, projectId, videoProjectId);
  const account = collection(db, "platformAccounts").find((item) => item.id === videoProject.platformAccountId
    && item.projectId === projectId && isEnabledStatus(item.status));
  if (!account) throw errorWithStatus("Consumer account is not active", 409);
  if (videoProject.platform !== account.platform) {
    throw errorWithStatus("Consumer account platform changed", 409);
  }
  const shot = collection(db, "shots").find((item) => item.id === requiredText(shotId, "shotId")
    && item.videoProjectId === videoProject.id && item.storyboardId === videoProject.storyboardId
    && item.status !== "INACTIVE");
  if (!shot) throw errorWithStatus("Shot is not current for this video project", 404);
  const version = collection(db, "shotVersions").find((item) => item.id === shot.currentVersionId
    && item.shotId === shot.id);
  if (!version) throw errorWithStatus("Current shot version is not available", 409);
  const script = collection(db, "scriptVersions").find((item) => item.id === videoProject.currentScriptVersionId
    && item.videoProjectId === videoProject.id);
  if (!script) throw errorWithStatus("Current script version is not available", 409);
  validateShotRoute(version, {
    consumerFactSourceIds: collection(db, "consumerFactSources")
      .filter((item) => item.projectId === projectId && isEnabledStatus(item.status, { missingIsEnabled: true }))
      .map((item) => item.id)
  });
  const bindings = Array.isArray(version.characterBindings) ? version.characterBindings : [];
  if (!bindings.length) throw errorWithStatus("Shot character authorization is required", 409);
  const accesses = bindings.map((binding) => {
    let access;
    try {
      access = resolveCharacterAccess(db, {
        consumerProjectId: projectId,
        consumerAccountId: account.id,
        characterId: binding.characterId,
        now: parsedNow
      });
    } catch {
      throw errorWithStatus("Shot character authorization is no longer current", 409);
    }
    if (binding.accessSource && binding.accessSource !== access.source) {
      throw errorWithStatus("Shot character authorization source changed", 409);
    }
    const liveGrantId = access.grant?.id || null;
    if ((binding.grantId || null) !== liveGrantId) {
      throw errorWithStatus("Shot character grant changed", 409);
    }
    return { binding, access };
  });
  return { projectId, videoProject, account, shot, version, script, accesses, now: parsedNow };
}

function assetAuthorization(state, asset) {
  const authorizationVersion = stableHash({
    projectId: state.projectId,
    consumerAccountId: state.account.id,
    status: asset.status,
    assetVersion: assetVersion(asset),
    platformAccountId: asset.platformAccountId || asset.accountId || null,
    allowedAccountIds: normalizedStringList(asset.allowedAccountIds || asset.platformAccountIds),
    platforms: normalizedStringList(asset.platforms || asset.targetPlatforms),
    usageRight: boundedText(asset.usageRight, 100),
    updatedAt: asset.updatedAt || null
  });
  return {
    authorizationId: `project-asset:${asset.id}`,
    authorizationVersion,
    projectId: state.projectId,
    consumerProjectId: state.projectId,
    accountId: state.account.id,
    platformAccountId: state.account.id,
    consumerAccountId: state.account.id,
    assetId: asset.id,
    assetVersion: assetVersion(asset),
    status: asset.status,
    scope: asset.assetSource === "account_asset" || asset.platformAccountId || asset.accountId
      || normalizedStringList(asset.allowedAccountIds || asset.platformAccountIds).length
      ? "account"
      : "project",
    usageRight: boundedText(asset.usageRight, 100),
    updatedAt: asset.updatedAt || null
  };
}

function referenceAuthorization(state, reference, access) {
  return {
    authorizationId: access.grant?.id || `owned-character:${reference.characterId}`,
    authorizationVersion: stableHash({
      source: access.source,
      grant: access.grant || null,
      referenceId: reference.id,
      referenceUpdatedAt: reference.updatedAt || null
    }),
    projectId: state.projectId,
    consumerProjectId: state.projectId,
    accountId: state.account.id,
    platformAccountId: state.account.id,
    consumerAccountId: state.account.id,
    characterId: reference.characterId,
    grantId: access.grant?.id || null,
    referenceId: reference.id,
    assetId: reference.id,
    assetVersion: reference.updatedAt || "1",
    status: reference.status,
    scope: access.source,
    validFrom: access.grant?.startsAt || null,
    expiresAt: access.grant?.expiresAt || null
  };
}

function offerFromProjectAsset(state, asset) {
  const source = asset.assetSource || (asset.platformAccountId || asset.accountId ? "account_asset" : "project_asset");
  const type = inferredType(asset);
  const authorizationSnapshot = assetAuthorization(state, asset);
  return {
    sourceKey: `${source}:${asset.id}:${assetVersion(asset)}`,
    assetSource: source,
    assetId: asset.id,
    assetVersion: assetVersion(asset),
    assetType: type,
    title: boundedText(asset.title || asset.name || asset.id),
    compatibility: compatibility(asset, state.videoProject.aspectRatio),
    authorizationSnapshot,
    sourceFingerprint: stableHash(authoritativeAssetIdentity(asset)),
    identityFingerprint: stableHash({
      source,
      asset: authoritativeAssetIdentity(asset),
      authorization: authorizationSnapshot
    })
  };
}

function offerFromReference(state, reference, access) {
  const authorizationSnapshot = referenceAuthorization(state, reference, access);
  return {
    sourceKey: `character_reference:${reference.id}:${reference.updatedAt || "1"}`,
    assetSource: "character_reference",
    assetId: reference.id,
    assetVersion: reference.updatedAt || "1",
    assetType: "character_reference",
    title: boundedText(reference.filename || reference.referenceType || reference.id),
    compatibility: referenceCompatibility(reference, state.videoProject.aspectRatio),
    authorizationSnapshot,
    sourceFingerprint: stableHash(authoritativeReferenceIdentity(reference)),
    identityFingerprint: stableHash({
      source: "character_reference",
      reference: authoritativeReferenceIdentity(reference),
      authorization: authorizationSnapshot
    })
  };
}

function suitableAsset(asset, state, source) {
  return isEnabledStatus(asset.status)
    && accountCompatible(asset, state, source)
    && routeCompatible(asset, state.version.visualType, source)
    && compatibleAspect(asset, state.videoProject.aspectRatio)
    && sufficientResolution(asset)
    && durationCompatible(asset, state.version);
}

function suitableReference(reference, state) {
  if (!isEnabledStatus(reference.status)
    || !routeCompatible(reference, state.version.visualType, "character_reference")) return false;
  const evidence = analyzeAspectEvidence(reference, state.videoProject.aspectRatio);
  if (!evidence.valid || !evidence.compatible) return false;
  if ((evidence.width !== undefined && evidence.width < 720)
    || (evidence.height !== undefined && evidence.height < 1280)) return false;
  if (evidence.resolutionKnown && !sufficientResolution(reference)) return false;
  const durationSeconds = finiteNumber(reference.durationSeconds ?? reference.duration);
  if (durationSeconds !== undefined && durationSeconds < state.version.durationSeconds) return false;
  return true;
}

function buildOffers(db, state) {
  const offers = [];
  for (const asset of collection(db, "assets")) {
    if (asset.projectId !== state.projectId) continue;
    const source = asset.assetSource || (asset.platformAccountId || asset.accountId ? "account_asset" : "project_asset");
    if (!ORDINARY_ASSET_SOURCES.has(source)) continue;
    if (!suitableAsset(asset, state, source)) continue;
    offers.push(offerFromProjectAsset(state, asset));
  }
  if (REFERENCE_ROUTES.has(state.version.visualType)) {
    for (const { binding, access } of state.accesses) {
      const references = listCharacterReferences(db, {
        consumerProjectId: state.projectId,
        consumerAccountId: state.account.id,
        characterId: binding.characterId,
        now: state.now
      });
      for (const reference of references) {
        if (reference.status !== "active" || !suitableReference(reference, state)) continue;
        offers.push(offerFromReference(state, reference, access));
      }
    }
  }
  const unique = new Map();
  for (const offer of offers) unique.set(`${offer.assetSource}:${offer.assetId}:${offer.assetVersion}`, offer);
  return [...unique.values()]
    .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey))
    .slice(0, MAX_CANDIDATES);
}

function candidateScopeMatches(candidate, state) {
  return candidate.projectId === state.projectId
    && candidate.videoProjectId === state.videoProject.id
    && candidate.storyboardId === state.videoProject.storyboardId
    && candidate.shotId === state.shot.id;
}

function retireCandidate(candidate, now = new Date().toISOString()) {
  if (candidate.confirmationStatus === "confirmed") candidate.confirmationStatus = "needs_reconfirmation";
  candidate.status = "superseded";
  candidate.updatedAt = now;
}

function markHistoricalConfirmations(db, state) {
  for (const confirmation of collection(db, "assetConfirmations")) {
    if (confirmation.shotId !== state.shot.id || confirmation.status !== "confirmed") continue;
    if (confirmation.shotVersionId !== state.version.id) confirmation.status = "needs_reconfirmation";
  }
}

function installOffers(db, state, offers) {
  const candidates = collection(db, "assetCandidates");
  const activeIdentities = new Set(offers.map((offer) => JSON.stringify([
    offer.sourceKey, offer.identityFingerprint
  ])));
  const retired = candidates.filter((candidate) => candidateScopeMatches(candidate, state)
    && candidate.status !== "superseded"
    && (candidate.shotVersionId !== state.version.id
      || !activeIdentities.has(JSON.stringify([candidate.sourceKey, candidate.identityFingerprint]))));
  const now = state.now.toISOString();
  const invalidatesCurrentSelection = retired.some((candidate) => candidate.confirmationStatus === "confirmed");
  const retiredIds = new Set(retired.map((candidate) => candidate.id));
  let invalidatedConfirmation = false;
  for (const candidate of retired) retireCandidate(candidate, now);
  for (const confirmation of collection(db, "assetConfirmations")) {
    if (!candidateScopeMatches(confirmation, state) || confirmation.status !== "confirmed"
      || !retiredIds.has(confirmation.candidateId)) continue;
    confirmation.status = "needs_reconfirmation";
    confirmation.reconfirmationRequiredAt = now;
    invalidatedConfirmation = true;
  }
  if (invalidatesCurrentSelection || invalidatedConfirmation) {
    state.shot.assetConfirmationStatus = "needs_reconfirmation";
    state.shot.updatedAt = now;
  }
  return offers.map((offer) => {
    let candidate = candidates.find((item) => candidateScopeMatches(item, state)
      && item.shotVersionId === state.version.id
      && item.sourceKey === offer.sourceKey
      && item.identityFingerprint === offer.identityFingerprint
      && item.status === "active");
    if (!candidate) {
      candidate = {
        id: id("asset_candidate"),
        projectId: state.projectId,
        videoProjectId: state.videoProject.id,
        storyboardId: state.videoProject.storyboardId,
        shotId: state.shot.id,
        shotVersionId: state.version.id,
        ...clone(offer),
        status: "active",
        confirmationStatus: "unconfirmed",
        createdAt: now,
        updatedAt: now
      };
      candidates.push(candidate);
    }
    return candidate;
  });
}

function discoverAssetCandidates(db, context = {}, shotId, now = new Date()) {
  const state = liveState(db, context, shotId, now);
  const offers = buildOffers(db, state);
  markHistoricalConfirmations(db, state);
  const candidates = installOffers(db, state, offers);
  if (!candidates.length) createAssetRequirement(db, context, shotId, { route: state.version.visualType });
  return candidates.map(candidateDto);
}

function liveCandidateRecords(db, state, requestedCandidates) {
  if (!Array.isArray(requestedCandidates) || !requestedCandidates.length) {
    throw errorWithStatus("At least one filtered asset candidate is required", 409);
  }
  const ids = requestedCandidates.map((item) => requiredText(item?.id, "candidate id"));
  if (new Set(ids).size !== ids.length) throw errorWithStatus("Asset candidates must be unique", 409);
  const offers = buildOffers(db, state);
  const offerByIdentity = new Map(offers.map((offer) => [offer.identityFingerprint, offer]));
  return ids.map((candidateId) => {
    const stored = collection(db, "assetCandidates").find((item) => item.id === candidateId
      && candidateScopeMatches(item, state) && item.shotVersionId === state.version.id
      && item.status === "active");
    if (!stored) throw errorWithStatus("Asset candidate is no longer currently offered", 409);
    const offered = offerByIdentity.get(stored.identityFingerprint);
    if (!offered || offered.sourceKey !== stored.sourceKey
      || offered.assetId !== stored.assetId || offered.assetVersion !== stored.assetVersion
      || offered.sourceFingerprint !== stored.sourceFingerprint) {
      throw errorWithStatus("Asset candidate identity or authorization changed", 409);
    }
    const supplied = requestedCandidates.find((item) => item.id === candidateId);
    if (supplied.assetId !== stored.assetId || supplied.assetVersion !== stored.assetVersion
      || supplied.assetSource !== stored.assetSource || supplied.assetType !== stored.assetType) {
      throw errorWithStatus("Client asset candidate identity is not authoritative", 409);
    }
    return stored;
  });
}

async function rankAssetCandidates(db, context = {}, shotId, candidates, invoker) {
  const initial = liveState(db, context, shotId, context.now || new Date());
  const offered = liveCandidateRecords(db, initial, candidates);
  const candidateIds = offered.map((item) => item.id);
  let result;
  try {
    result = await executeStoryboardNode(db, {
      ...context,
      projectId: initial.projectId,
      videoProjectId: initial.videoProject.id,
      currentShotId: initial.shot.id,
      allowedCandidateIds: candidateIds,
      persistOutput: false
    }, "asset_rank", { shotId: initial.shot.id }, invoker);
  } catch (error) {
    const failure = errorWithStatus("Asset ranking response, route, or authorization is no longer valid", 409);
    failure.cause = error;
    throw failure;
  }
  const live = liveState(db, context, shotId, context.now || new Date());
  const current = liveCandidateRecords(db, live, candidates);
  const currentIds = new Set(current.map((item) => item.id));
  const rankings = result.output?.rankings;
  if (!Array.isArray(rankings) || rankings.length !== current.length) {
    throw errorWithStatus("Asset ranking must rank the complete filtered candidate set", 409);
  }
  for (const ranking of rankings) {
    if (!currentIds.has(ranking.candidateId)) throw errorWithStatus("Asset ranking introduced a candidate", 409);
    if (typeof ranking.reason !== "string" || !ranking.reason.trim()
      || ranking.reason.length > MAX_REASON_LENGTH) {
      throw errorWithStatus("Asset ranking reason is invalid or unbounded", 409);
    }
  }
  const before = clone(collection(db, "assetCandidates"));
  const rankedAt = new Date().toISOString();
  try {
    for (const ranking of rankings) {
      const candidate = collection(db, "assetCandidates").find((item) => item.id === ranking.candidateId);
      Object.assign(candidate, {
        rank: ranking.rank,
        score: ranking.score,
        rankReason: ranking.reason.trim(),
        rankedByInvocationId: result.invocationId || "",
        rankedAt
      });
    }
    if (typeof context.persistDatabase === "function") await context.persistDatabase(db);
  } catch (error) {
    db.assetCandidates = before;
    throw error;
  }
  return rankings
    .slice()
    .sort((left, right) => left.rank - right.rank)
    .map((ranking) => candidateDto(collection(db, "assetCandidates").find((item) => item.id === ranking.candidateId)));
}

function assertActorAccess(db, projectId, actor) {
  if (!canAccessProject(actor, projectId, db)) {
    throw errorWithStatus("Actor project authority is required", 403);
  }
}

function confirmAssetCandidate(db, context = {}, shotId, candidateId, expectedShotVersionId, actor = {}) {
  const state = liveState(db, context, shotId, context.now || new Date());
  assertActorAccess(db, state.projectId, actor);
  if (state.version.id !== requiredText(expectedShotVersionId, "expectedShotVersionId")) {
    throw errorWithStatus("Current shot version changed before asset confirmation", 409);
  }
  const candidate = collection(db, "assetCandidates").find((item) => item.id === requiredText(candidateId, "candidateId"));
  if (!candidate || !candidateScopeMatches(candidate, state)
    || candidate.shotVersionId !== state.version.id || candidate.status !== "active") {
    throw errorWithStatus("Asset candidate is not current for this project and shot", 409);
  }
  const safeCandidate = candidateDto(candidate);
  const [liveCandidate] = liveCandidateRecords(db, state, [safeCandidate]);
  if (liveCandidate.identityFingerprint !== candidate.identityFingerprint) {
    throw errorWithStatus("Asset candidate was replaced or changed", 409);
  }
  const now = new Date().toISOString();
  const confirmation = {
    id: id("asset_confirmation"),
    projectId: state.projectId,
    videoProjectId: state.videoProject.id,
    storyboardId: state.videoProject.storyboardId,
    platformAccountId: state.account.id,
    platform: state.account.platform,
    shotId: state.shot.id,
    shotVersionId: state.version.id,
    candidateId: candidate.id,
    assetSource: candidate.assetSource,
    assetId: candidate.assetId,
    assetVersion: candidate.assetVersion,
    candidateIdentityFingerprint: candidate.identityFingerprint,
    authorizationSnapshot: clone(candidate.authorizationSnapshot),
    status: "confirmed",
    confirmedBy: actor.id,
    confirmedAt: now
  };
  for (const previous of collection(db, "assetConfirmations")) {
    if (candidateScopeMatches(previous, state) && previous.status === "confirmed") {
      previous.status = "superseded";
      previous.supersededAt = now;
      previous.supersededByCandidateId = candidate.id;
    }
  }
  for (const previousCandidate of collection(db, "assetCandidates")) {
    if (!candidateScopeMatches(previousCandidate, state)
      || previousCandidate.shotVersionId !== state.version.id
      || previousCandidate.id === candidate.id
      || previousCandidate.confirmationStatus !== "confirmed") {
      continue;
    }
    previousCandidate.confirmationStatus = "superseded";
    previousCandidate.supersededAt = now;
    previousCandidate.supersededByCandidateId = candidate.id;
    previousCandidate.updatedAt = now;
  }
  collection(db, "assetConfirmations").push(confirmation);
  delete candidate.supersededAt;
  delete candidate.supersededByCandidateId;
  candidate.confirmationStatus = "confirmed";
  candidate.confirmedBy = actor.id;
  candidate.confirmedAt = now;
  candidate.updatedAt = now;
  state.shot.assetConfirmationStatus = "confirmed";
  state.shot.updatedAt = now;
  return clone(confirmation);
}

function sanitizeRequirementInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw errorWithStatus("Asset requirement input is required");
  }
  for (const field of Object.keys(input)) {
    if (!INPUT_REQUIREMENT_FIELDS.has(field)) {
      throw errorWithStatus("Asset requirement contains an unsupported media or ownership field");
    }
  }
  const notes = input.notes === undefined ? "" : boundedText(input.notes, MAX_NOTE_LENGTH);
  if (input.notes !== undefined && (!notes || input.notes.length > MAX_NOTE_LENGTH)) {
    throw errorWithStatus("Asset requirement notes are invalid");
  }
  const constraints = input.constraints === undefined ? [] : input.constraints;
  if (!Array.isArray(constraints) || constraints.length > MAX_CONSTRAINTS
    || constraints.some((item) => typeof item !== "string" || !item.trim() || item.length > 200)) {
    throw errorWithStatus("Asset requirement constraints are invalid");
  }
  const safeConstraints = constraints.map((item) => boundedText(item, 200));
  if (safeConstraints.some((item) => !item)) throw errorWithStatus("Asset requirement constraints are invalid");
  return { notes, constraints: safeConstraints };
}

function createAssetRequirement(db, context = {}, shotId, input = {}) {
  const state = liveState(db, context, shotId, context.now || new Date());
  const route = requiredText(input.route || state.version.visualType, "route");
  if (!VISUAL_TYPE_SET.has(route)) throw errorWithStatus("Asset requirement route is invalid");
  if (route !== state.version.visualType) throw errorWithStatus("Asset requirement must match the current shot route", 409);
  const safeInput = sanitizeRequirementInput({ ...input, route });
  const requirements = collection(db, "assetRequirements");
  const existing = requirements.find((item) => item.projectId === state.projectId
    && item.videoProjectId === state.videoProject.id && item.storyboardId === state.videoProject.storyboardId
    && item.shotId === state.shot.id && item.shotVersionId === state.version.id
    && item.route === route && item.status === "required");
  if (existing) return clone(existing);
  for (const item of requirements) {
    if (item.shotId === state.shot.id && item.status === "required") item.status = "superseded";
  }
  const now = new Date().toISOString();
  const requirement = {
    id: id("asset_requirement"),
    projectId: state.projectId,
    videoProjectId: state.videoProject.id,
    storyboardId: state.videoProject.storyboardId,
    platformAccountId: state.account.id,
    platform: state.account.platform,
    shotId: state.shot.id,
    shotVersionId: state.version.id,
    scriptVersionId: state.script.id,
    route,
    topic: boundedText(state.videoProject.topic, 2000),
    description: boundedText(state.version.description || state.version.scene || state.videoProject.topic, 2000),
    scene: boundedText(state.version.scene, 1000),
    action: boundedText(state.version.action, 1000),
    durationSeconds: state.version.durationSeconds,
    aspectRatio: state.videoProject.aspectRatio,
    characterIds: state.accesses.map(({ binding }) => binding.characterId),
    ...(safeInput.notes ? { notes: safeInput.notes } : {}),
    ...(safeInput.constraints.length ? { constraints: safeInput.constraints } : {}),
    status: "required",
    createdAt: now,
    updatedAt: now
  };
  requirements.push(requirement);
  return clone(requirement);
}

module.exports = {
  discoverAssetCandidates,
  rankAssetCandidates,
  confirmAssetCandidate,
  createAssetRequirement
};
