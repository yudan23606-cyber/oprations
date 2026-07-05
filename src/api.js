(function () {
  const API_BASE = "http://127.0.0.1:8787";
  const TOKEN_KEY = "multiProjectAiOpsPlatform:apiToken";

  function token() {
    return localStorage.getItem(TOKEN_KEY) || "";
  }

  function setToken(value) {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  }

  async function request(path, options = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
        ...(options.headers || {})
      }
    });
    const text = await response.text();
    const payload = text ? JSON.parse(text) : {};
    if (!response.ok) {
      throw new Error(payload.error || `${response.status} ${response.statusText}`);
    }
    return payload;
  }

  async function login(phone, password) {
    const payload = await request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ phone, password })
    });
    setToken(payload.token);
    return payload;
  }

  async function logout() {
    try {
      if (token()) await request("/api/auth/logout", { method: "POST" });
    } finally {
      setToken("");
    }
  }

  window.OpsApi = {
    API_BASE,
    TOKEN_KEY,
    token,
    setToken,
    request,
    login,
    logout
  };
})();
