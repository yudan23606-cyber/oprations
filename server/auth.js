const crypto = require("node:crypto");
const { hashPassword, id, isLegacyHash, readDatabase, transaction, verifyPassword } = require("./db");

function createToken(user) {
  const token = `tok_${crypto.randomBytes(24).toString("hex")}`;
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  transaction((db) => {
    db.sessions.push({ id: id("session"), token, userId: user.id, expiresAt, createdAt: new Date().toISOString() });
  });
  return { token, expiresAt };
}

function login(phone, password) {
  const db = readDatabase();
  const user = db.users.find((item) => item.phone === phone && item.status === "启用");
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return null;
  }
  if (isLegacyHash(user.passwordHash)) {
    transaction((nextDb) => {
      const target = nextDb.users.find((item) => item.id === user.id);
      if (target) target.passwordHash = hashPassword(password);
    });
  }
  const session = createToken(user);
  return { user: publicUser(user), ...session };
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    role: user.role,
    status: user.status
  };
}

function authenticate(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;
  const db = readDatabase();
  const session = db.sessions.find((item) => item.token === token && new Date(item.expiresAt) > new Date());
  if (!session) return null;
  const user = db.users.find((item) => item.id === session.userId && item.status === "启用");
  return user ? publicUser(user) : null;
}

function tokenFromRequest(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

function requireAuth(req, res, sendJson) {
  const user = authenticate(req);
  if (!user) {
    sendJson(res, 401, { error: "Unauthorized" });
    return null;
  }
  return user;
}

function logout(token) {
  if (!token) return false;
  return transaction((db) => {
    const before = db.sessions.length;
    db.sessions = db.sessions.filter((item) => item.token !== token);
    return db.sessions.length < before;
  });
}

function createUser({ name, phone, password, role = "运营人员", status = "启用" }) {
  return transaction((db) => {
    if (db.users.some((item) => item.phone === phone)) {
      throw new Error("手机号/账号已存在");
    }
    const user = {
      id: id("user"),
      name,
      phone,
      passwordHash: hashPassword(password),
      role,
      status,
      createdAt: new Date().toISOString()
    };
    db.users.unshift(user);
    return publicUser(user);
  });
}

function updateUser(userId, patch) {
  return transaction((db) => {
    const user = db.users.find((item) => item.id === userId);
    if (!user) return null;
    if (patch.name !== undefined) user.name = String(patch.name).trim();
    if (patch.role !== undefined) user.role = String(patch.role).trim();
    if (patch.status !== undefined) user.status = String(patch.status).trim();
    if (patch.password) user.passwordHash = hashPassword(patch.password);
    return publicUser(user);
  });
}

module.exports = { authenticate, createToken, createUser, login, logout, publicUser, requireAuth, tokenFromRequest, updateUser };
