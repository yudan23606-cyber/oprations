function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers
  });
  res.end(JSON.stringify(payload, null, 2));
}

function sendNoContent(res, headers = {}) {
  res.writeHead(204, headers);
  res.end();
}

function notFound(res, headers = {}) {
  sendJson(res, 404, { error: "Not Found" }, headers);
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

function parseBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES, options = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        chunks.length = 0;
        const error = new Error("请求体过大");
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      if (!chunks.length) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        const rawContext = typeof options.captureRawContext === "function"
          ? options.captureRawContext(raw)
          : undefined;
        const parsed = JSON.parse(raw);
        if (typeof options.applyRawContext === "function") {
          options.applyRawContext(parsed, rawContext);
        }
        resolve(parsed);
      } catch (error) {
        reject(error?.statusCode ? error : new Error("Invalid JSON body"));
      }
    });
    req.on("error", (error) => {
      if (!rejected) reject(error);
    });
  });
}

function createCorsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization"
  };
}

module.exports = { createCorsHeaders, notFound, parseBody, sendJson, sendNoContent };
