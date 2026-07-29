const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-character-references-"));
process.env.DATA_DIR = dataDir;
process.env.CHARACTER_REFERENCE_MAX_ACTIVE = "21";
process.env.CHARACTER_REFERENCE_IMAGE_MAX_BYTES = String((10 * 1024 * 1024) + 1);
process.env.CHARACTER_REFERENCE_VIDEO_MAX_BYTES = String((100 * 1024 * 1024) + 1);
delete require.cache[require.resolve("../server/config")];

const { config } = require("../server/config");
const { createCharacter } = require("../server/characters");
const {
  saveCharacterReference,
  listCharacterReferences,
  deactivateCharacterReference,
  readCharacterReference,
  characterReferenceRoot,
  persistCharacterReference,
  resumePendingCharacterReferenceCleanups,
  MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS
} = require("../server/characterReferences");
const { createCharacterGrant } = require("../server/characterAccess");

const owner = { id: "owner-user" };
const consumer = { id: "consumer-user" };

function database() {
  return {
    projects: [{ id: "owner-project", ownerId: owner.id }, { id: "consumer-project", ownerId: consumer.id }],
    projectMembers: [
      { projectId: "owner-project", userId: owner.id, role: "operator", permissions: [] },
      { projectId: "consumer-project", userId: consumer.id, role: "operator", permissions: [] }
    ],
    platformAccounts: [
      { id: "owner-account", projectId: "owner-project", status: "active" },
      { id: "consumer-account", projectId: "consumer-project", status: "active" }
    ],
    characters: [],
    characterPromptVersions: [],
    characterReferences: [],
    characterGrants: []
  };
}

function create(db) {
  return createCharacter(db, {
    projectId: "owner-project",
    ownerAccountId: "owner-account",
    name: "Character A",
    type: "creator",
    prompt: "Stay helpful."
  }, owner);
}

function context(character) {
  return {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account"
  };
}

function consumerContext(character) {
  return {
    characterId: character.id,
    consumerProjectId: "consumer-project",
    consumerAccountId: "consumer-account"
  };
}

function payload(filename, mimeType, bytes = Buffer.from("asset")) {
  return {
    filename,
    mimeType,
    referenceType: "identity",
    contentBase64: bytes.toString("base64")
  };
}

function withReferenceLimits(limits, run) {
  const original = {
    characterReferenceMaxActive: config.characterReferenceMaxActive,
    characterReferenceImageMaxBytes: config.characterReferenceImageMaxBytes,
    characterReferenceVideoMaxBytes: config.characterReferenceVideoMaxBytes
  };
  Object.assign(config, limits);
  try {
    return run();
  } finally {
    Object.assign(config, original);
  }
}

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.CHARACTER_REFERENCE_MAX_ACTIVE;
  delete process.env.CHARACTER_REFERENCE_IMAGE_MAX_BYTES;
  delete process.env.CHARACTER_REFERENCE_VIDEO_MAX_BYTES;
});

test("clamps over-ceiling reference environment limits to the hard 20, 10 MB, and 100 MB maxima", () => {
  assert.equal(config.characterReferenceMaxActive, 20);
  assert.equal(config.characterReferenceImageMaxBytes, 10 * 1024 * 1024);
  assert.equal(config.characterReferenceVideoMaxBytes, 100 * 1024 * 1024);
});

test("stores allowed assets under the exact character root without persisting bytes or absolute paths", () => {
  const db = database();
  const character = create(db);
  const reference = saveCharacterReference(db, context(character), payload("portrait.png", "image/png"), owner);
  const stored = db.characterReferences[0];
  const root = characterReferenceRoot("owner-project", character.id);

  assert.equal(reference.mimeType, "image/png");
  assert.equal(reference.relativePath, undefined);
  assert.equal(reference.contentBase64, undefined);
  assert.equal(reference.buffer, undefined);
  assert.match(stored.relativePath, new RegExp(`^assets/projects/owner-project/characters/${character.id}/[^/]+\\.png$`));
  assert.equal(path.isAbsolute(stored.relativePath), false);
  assert.equal(stored.contentBase64, undefined);
  assert.equal(stored.buffer, undefined);
  assert.ok(fs.existsSync(path.join(root, path.basename(stored.relativePath))));
});

test("rejects invalid MIME-extension pairs, traversal names, malformed base64, and configured size limits", () => {
  const db = database();
  const character = create(db);
  const run = (input) => saveCharacterReference(db, context(character), input, owner);

  withReferenceLimits({
    characterReferenceImageMaxBytes: 10,
    characterReferenceVideoMaxBytes: 20
  }, () => {
    assert.throws(() => run(payload("portrait.jpg", "image/png")), /extension/i);
    assert.throws(() => run(payload("..\\\\portrait.png", "image/png")), /filename/i);
    assert.throws(() => run(payload("../portrait.png", "image/png")), /filename/i);
    assert.throws(() => run({ ...payload("portrait.png", "image/png"), contentBase64: "not-base64!" }), /base64/i);
    assert.throws(() => run(payload("portrait.png", "image/png", Buffer.alloc(11))), /size/i);
    assert.throws(() => run(payload("clip.mp4", "video/mp4", Buffer.alloc(21))), /size/i);
  });
  assert.equal(db.characterReferences.length, 0);
});

test("accepts exact 10 MB image and real configured-video byte boundaries without oversized video fixtures", () => {
  const imageDb = database();
  const imageCharacter = create(imageDb);
  const exactImage = Buffer.alloc(10 * 1024 * 1024, 1);
  const image = saveCharacterReference(
    imageDb,
    context(imageCharacter),
    payload("boundary.png", "image/png", exactImage),
    owner
  );
  assert.equal(image.sizeBytes, exactImage.length);

  withReferenceLimits({ characterReferenceVideoMaxBytes: 1 }, () => {
    const videoDb = database();
    const videoCharacter = create(videoDb);
    const exactVideo = saveCharacterReference(
      videoDb,
      context(videoCharacter),
      payload("boundary.mp4", "video/mp4", Buffer.from([1])),
      owner
    );
    assert.equal(exactVideo.sizeBytes, 1);
    assert.throws(
      () => saveCharacterReference(
        videoDb,
        context(videoCharacter),
        payload("over.mp4", "video/mp4", Buffer.from([1, 2])),
        owner
      ),
      /size/i
    );
  });
  assert.equal(config.characterReferenceVideoMaxBytes, 100 * 1024 * 1024);
});

test("accepts the supported image and video MIME types with their validated extensions", () => {
  const db = database();
  const character = create(db);
  const supported = [
    ["photo.png", "image/png", "png"],
    ["photo.jpeg", "image/jpeg", "jpg"],
    ["photo.webp", "image/webp", "webp"],
    ["clip.mp4", "video/mp4", "mp4"],
    ["clip.webm", "video/webm", "webm"]
  ];

  for (const [filename, mimeType, extension] of supported) {
    const reference = saveCharacterReference(db, context(character), payload(filename, mimeType, Buffer.from(mimeType)), owner);
    assert.equal(reference.mimeType, mimeType);
    assert.match(db.characterReferences.at(-1).relativePath, new RegExp(`\\.${extension}$`));
  }
});

test("reuses same-character content safely, limits active references, and keeps deactivation non-destructive", () => {
  const db = database();
  const character = create(db);
  const first = saveCharacterReference(db, context(character), payload("first.png", "image/png", Buffer.from("first")), owner);
  const duplicate = saveCharacterReference(db, context(character), payload("again.png", "image/png", Buffer.from("first")), owner);

  assert.equal(duplicate.id, first.id);
  assert.equal(db.characterReferences.length, 1);
  assert.equal(fs.readdirSync(characterReferenceRoot("owner-project", character.id)).length, 1);

  for (let index = 1; index < 20; index += 1) {
    saveCharacterReference(db, context(character), payload(`asset-${index}.png`, "image/png", Buffer.from(String(index))), owner);
  }
  assert.equal(db.characterReferences.filter((reference) => reference.status === "active").length, 20);
  assert.throws(() => saveCharacterReference(db, context(character), payload("too-many.png", "image/png", Buffer.from("too-many")), owner), /maximum/i);

  const deactivated = deactivateCharacterReference(db, context(character), first.id, owner);
  assert.equal(deactivated.status, "inactive");
  assert.equal(db.characterReferences.length, 20);
  assert.ok(fs.existsSync(path.join(characterReferenceRoot("owner-project", character.id), `${first.id}.png`)));
});

test("allows granted consumers to list and read active references but not mutate them", () => {
  const db = database();
  const character = create(db);
  const first = saveCharacterReference(db, context(character), payload("portrait.png", "image/png", Buffer.from("portrait")), owner);
  createCharacterGrant(db, "owner-project", character.id, { targetProjectId: "consumer-project" }, owner);

  const listed = listCharacterReferences(db, consumerContext(character));
  assert.deepEqual(listed.map((reference) => reference.id), [first.id]);
  assert.equal(listed[0].relativePath, undefined);
  const read = readCharacterReference(db, consumerContext(character), first.id);
  assert.deepEqual(read.buffer, Buffer.from("portrait"));
  assert.equal(read.reference.relativePath, undefined);
  assert.equal(read.reference.contentBase64, undefined);

  assert.throws(() => saveCharacterReference(db, consumerContext(character), payload("denied.png", "image/png"), consumer), (error) => error.statusCode === 403);
  assert.throws(() => deactivateCharacterReference(db, consumerContext(character), first.id, consumer), (error) => error.statusCode === 403);

  deactivateCharacterReference(db, context(character), first.id, owner);
  assert.deepEqual(listCharacterReferences(db, consumerContext(character)), []);
  assert.throws(() => readCharacterReference(db, consumerContext(character), first.id), (error) => error.statusCode === 404);
  assert.deepEqual(listCharacterReferences(db, context(character)).map((reference) => reference.id), [first.id]);
});

test("rejects a persisted relative path that resolves outside the exact character root", () => {
  const db = database();
  const character = create(db);
  const reference = saveCharacterReference(db, context(character), payload("portrait.png", "image/png"), owner);
  db.characterReferences[0].relativePath = "assets/projects/owner-project/characters/../outside.png";

  assert.throws(() => readCharacterReference(db, context(character), reference.id), (error) => error.statusCode === 400 && /path/i.test(error.message));
});

test("rejects a persisted relative path with a single Windows backslash", () => {
  const db = database();
  const character = create(db);
  const reference = saveCharacterReference(db, context(character), payload("portrait.png", "image/png"), owner);
  db.characterReferences[0].relativePath = "assets\\projects\\owner-project\\characters\\" + character.id + "\\" + reference.id + ".png";

  assert.throws(() => readCharacterReference(db, context(character), reference.id), (error) => error.statusCode === 400 && /path/i.test(error.message));
});

test("failed metadata persistence compensates staged and promoted bytes without a cache-visible row", () => {
  const db = database();
  const character = create(db);
  const root = characterReferenceRoot("owner-project", character.id);
  const transact = (mutator) => {
    const draft = structuredClone(db);
    mutator(draft);
    throw new Error("injected database persistence failure");
  };

  assert.throws(() => persistCharacterReference(
    context(character),
    payload("atomic.png", "image/png", Buffer.from("atomic")),
    owner,
    { read: () => db, transact }
  ), /injected database persistence failure/);
  assert.deepEqual(db.characterReferences, []);
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
});

test("failed duplicate persistence never deletes a pre-existing deduplicated asset", () => {
  const db = database();
  const character = create(db);
  const input = payload("first.png", "image/png", Buffer.from("deduplicated"));
  const existing = saveCharacterReference(db, context(character), input, owner);
  const existingPath = path.join(characterReferenceRoot("owner-project", character.id), `${existing.id}.png`);

  assert.throws(() => persistCharacterReference(
    context(character),
    { ...input, filename: "duplicate.png" },
    owner,
    { read: () => db, transact: () => { throw new Error("injected duplicate failure"); } }
  ), /injected duplicate failure/);
  assert.equal(fs.existsSync(existingPath), true);
  assert.equal(db.characterReferences.length, 1);
});

test("failed reference compensation persists a bounded safe retry record", () => {
  const db = database();
  const character = create(db);
  let retryRecord;
  const transact = (mutator) => {
    const draft = structuredClone(db);
    mutator(draft);
    throw new Error("metadata persistence failed");
  };

  assert.throws(() => persistCharacterReference(
    context(character),
    payload("orphan.png", "image/png", Buffer.from("uploaded-secret-bytes")),
    owner,
    {
      read: () => db,
      transact,
      removeFile: () => { throw new Error("C:\\private\\orphan.png sk-live-do-not-store"); },
      persistCleanupRetry: (record) => { retryRecord = record; }
    }
  ), /metadata persistence failed/);

  assert.equal(retryRecord.projectId, "owner-project");
  assert.equal(retryRecord.characterId, character.id);
  assert.equal(retryRecord.attempts, 0);
  assert.equal(retryRecord.maxAttempts, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
  assert.equal(path.isAbsolute(retryRecord.targetName), false);
  assert.equal(JSON.stringify(retryRecord).includes(dataDir), false);
  assert.equal(JSON.stringify(retryRecord).includes("uploaded-secret-bytes"), false);
  assert.equal(JSON.stringify(retryRecord).includes("sk-live"), false);
  assert.equal(JSON.stringify(retryRecord).includes("private"), false);
});

function cleanupTask(character, filename, overrides = {}) {
  return {
    id: `cleanup-${filename}`,
    projectId: "owner-project",
    characterId: character.id,
    targetName: filename,
    status: "pending",
    attempts: 0,
    maxAttempts: MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
    error: "character reference cleanup failed",
    ...overrides
  };
}

test("pending reference cleanup rebuilds a controlled path and removes successful tasks", () => {
  const db = database();
  const character = create(db);
  const root = characterReferenceRoot("owner-project", character.id);
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, "orphan-safe.tmp");
  const outside = path.join(dataDir, "outside-reference.tmp");
  fs.writeFileSync(target, "orphan");
  fs.writeFileSync(outside, "outside");
  db.characterReferenceCleanupTasks = [
    cleanupTask(character, "orphan-safe.tmp"),
    cleanupTask(character, "../outside-reference.tmp", { id: "cleanup-invalid" })
  ];

  const results = resumePendingCharacterReferenceCleanups({
    readDatabase: () => db,
    transaction: (mutator) => mutator(db)
  });

  assert.deepEqual(results.map((result) => [result.id, result.ok]), [
    ["cleanup-orphan-safe.tmp", true],
    ["cleanup-invalid", false]
  ]);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(outside), true);
  assert.equal(db.characterReferenceCleanupTasks.length, 1);
  assert.equal(db.characterReferenceCleanupTasks[0].id, "cleanup-invalid");
  assert.equal(db.characterReferenceCleanupTasks[0].attempts, 1);
});

test("reference cleanup persists each failure, stops after five attempts, and never performs a sixth removal", () => {
  const db = database();
  const character = create(db);
  db.characterReferenceCleanupTasks = [cleanupTask(character, "orphan-retry.tmp")];
  let removals = 0;
  const dependencies = {
    readDatabase: () => db,
    transaction: (mutator) => mutator(db),
    removeFile: () => {
      removals += 1;
      throw new Error("C:\\private\\orphan-retry.tmp sk-live-do-not-persist");
    }
  };

  for (let attempt = 1; attempt <= MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS; attempt += 1) {
    resumePendingCharacterReferenceCleanups(dependencies);
    assert.equal(db.characterReferenceCleanupTasks[0].attempts, attempt);
    assert.equal(
      db.characterReferenceCleanupTasks[0].status,
      attempt === MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS ? "failed" : "pending"
    );
    assert.equal(JSON.stringify(db.characterReferenceCleanupTasks[0]).includes("private"), false);
    assert.equal(JSON.stringify(db.characterReferenceCleanupTasks[0]).includes("sk-live"), false);
  }

  resumePendingCharacterReferenceCleanups(dependencies);
  assert.equal(removals, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
  assert.equal(db.characterReferenceCleanupTasks[0].attempts, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
});

test("legacy malformed reference cleanup counters are bounded to five removals", () => {
  for (const [label, malformedAttempts] of [
    ["string", "not-a-number"],
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["negative", -4],
    ["fraction", 1.5]
  ]) {
    const db = database();
    const character = create(db);
    db.characterReferenceCleanupTasks = [cleanupTask(character, `orphan-${label}.tmp`, {
      attempts: malformedAttempts,
      maxAttempts: "not-a-number"
    })];
    let removals = 0;
    const dependencies = {
      readDatabase: () => db,
      transaction: (mutator) => mutator(db),
      removeFile: () => {
        removals += 1;
        throw new Error("cleanup failed");
      }
    };

    for (let attempt = 1; attempt <= MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS; attempt += 1) {
      resumePendingCharacterReferenceCleanups(dependencies);
      const stored = db.characterReferenceCleanupTasks[0];
      assert.equal(stored.attempts, attempt, `${label} attempt ${attempt}`);
      assert.equal(Number.isSafeInteger(stored.attempts), true, `${label} stores a safe integer`);
      assert.equal(stored.maxAttempts, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
    }

    resumePendingCharacterReferenceCleanups(dependencies);
    assert.equal(removals, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS, `${label} has no sixth removal`);
    assert.equal(db.characterReferenceCleanupTasks[0].status, "failed");
  }

  for (const malformedAttempts of [
    MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
    MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS + 1,
    Number.MAX_SAFE_INTEGER
  ]) {
    const db = database();
    const character = create(db);
    db.characterReferenceCleanupTasks = [cleanupTask(character, "orphan-exhausted.tmp", {
      attempts: malformedAttempts,
      maxAttempts: -1
    })];
    let removals = 0;

    resumePendingCharacterReferenceCleanups({
      readDatabase: () => db,
      transaction: (mutator) => mutator(db),
      removeFile: () => { removals += 1; }
    });

    assert.equal(removals, 0);
    assert.equal(db.characterReferenceCleanupTasks[0].attempts, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
    assert.equal(db.characterReferenceCleanupTasks[0].maxAttempts, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
    assert.equal(db.characterReferenceCleanupTasks[0].status, "failed");
  }
});

test("reference cleanup status persistence failure is explicit and path-free", () => {
  const db = database();
  const character = create(db);
  db.characterReferenceCleanupTasks = [cleanupTask(character, "orphan-persist.tmp")];

  assert.throws(() => resumePendingCharacterReferenceCleanups({
    readDatabase: () => db,
    removeFile: () => { throw new Error("C:\\private\\remove.txt"); },
    transaction: (mutator) => {
      mutator(structuredClone(db));
      throw new Error("C:\\private\\database.json sk-live-database-secret");
    }
  }), (error) => error.message === "Character reference cleanup status could not be persisted"
    && !error.message.includes("private") && !error.message.includes("sk-live"));
  assert.equal(db.characterReferenceCleanupTasks[0].attempts, 0);
  assert.equal(db.characterReferenceCleanupTasks[0].status, "pending");
});
