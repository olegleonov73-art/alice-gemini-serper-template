// ======================================================
// ALICE AI ULTIMATE 12.2
// GROQ + GEMINI + SERPER + UPSTASH MEMORY
// ES MODULE VERSION FOR VERCEL
// ======================================================

const CONFIG = {
  VERSION: "12.2",

  GROQ_MODEL: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
  GEMINI_MODEL: process.env.GEMINI_MODEL || "gemini-2.5-flash",

  MAX_HISTORY: 20,
  MAX_TEXT: 2500,
  MAX_RESPONSE: 1024,

  MEMORY_TTL: 2592000,

  GROQ_TIMEOUT: 1900,
  GEMINI_TIMEOUT: 1700,
  REDIS_TIMEOUT: 700,
  SEARCH_TIMEOUT: 500
};

const SYSTEM_PROMPT = `
Ты — современный интеллектуальный ИИ-помощник.

Общайся естественно, дружелюбно и на русском языке.
Помни предыдущие сообщения и учитывай контекст.
Не повторяй приветствие в каждом ответе.
Не спрашивай повторно уже известную информацию.
Решай задачи, объясняй сложные вопросы простыми словами.
Не выдумывай факты.
Для актуальной информации используй результаты интернет-поиска.
Отвечай компактно, чтобы ответ было удобно слушать.
`;

// ======================================================
// HTTP
// ======================================================

function send(res, status, data) {
  return res.status(status).json(data);
}

function alice(text, history = [], provider = "groq") {
  return {
    version: "1.0",
    response: {
      text: String(text || "Я слушаю.")
        .slice(0, CONFIG.MAX_RESPONSE),
      end_session: false
    },
    session_state: {
      history,
      provider
    }
  };
}

async function fetchTimeout(url, options = {}, timeout = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

// ======================================================
// REDIS MEMORY
// ======================================================

function memoryKey(userId) {
  return `alice:history:${userId}`;
}

async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    throw new Error("UPSTASH_NOT_CONFIGURED");
  }

  const response = await fetchTimeout(
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(command)
    },
    CONFIG.REDIS_TIMEOUT
  );

  if (!response.ok) {
    throw new Error(`REDIS_HTTP_${response.status}`);
  }

  const data = await response.json();

  if (data.error) {
    throw new Error(data.error);
  }

  return data.result;
}

async function loadMemory(userId) {
  try {
    const value = await redis([
      "GET",
      memoryKey(userId)
    ]);

    if (!value) return [];

    const history = JSON.parse(value);

    if (!Array.isArray(history)) return [];

    return normalizeHistory(history);

  } catch (error) {
    console.error("MEMORY_LOAD_ERROR:", error.message);
    return [];
  }
}

async function saveMemory(userId, history) {
  try {
    await redis([
      "SET",
      memoryKey(userId),
      JSON.stringify(normalizeHistory(history)),
      "EX",
      String(CONFIG.MEMORY_TTL)
    ]);

    return true;

  } catch (error) {
    console.error("MEMORY_SAVE_ERROR:", error.message);
    return false;
  }
}

// ======================================================
// HISTORY
// ======================================================

function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];

  return history
    .filter(item =>
      item &&
      ["user", "assistant"].includes(item.role) &&
      typeof item.content === "string"
    )
    .map(item => ({
      role: item.role,
      content: item.content.slice(0, CONFIG.MAX_TEXT)
    }))
    .slice(-CONFIG.MAX_HISTORY);
}

function mergeHistory(memory, sessionHistory) {
  const a = normalizeHistory(memory);
  const b = normalizeHistory(sessionHistory);

  if (!a.length) return b;
  if (!b.length) return a;

  // If session history contains the stored history,
  // use the longer version instead of duplicating it.
  const signature = item =>
    `${item.role}:${item.content}`;

  const aText = a.map(signature).join("|");
  const bText = b.map(signature).join("|");

  if (bText.includes(aText)) return b;
  if (aText.includes(bText)) return a;

  // Find the longest matching overlap.
  let overlap = 0;

  for (let i = 1; i <= Math.min(a.length, b.length); i++) {
    const left = a.slice(-i).map(signature).join("|");
    const right = b.slice(0, i).map(signature).join("|");

    if (left === right) overlap = i;
  }

  return [...a, ...b.slice(overlap)]
    .slice(-CONFIG.MAX_HISTORY);
}

function addMessage(history, role, content) {
  return normalizeHistory([
    ...history,
    {
      role,
      content: String(content).slice(0, CONFIG.MAX_TEXT)
    }
  ]);
}

// ======================================================
// SERPER SEARCH
// ======================================================

function needsSearch(query) {
  return /(сегодня|завтра|сейчас|новости|последние|актуальн|погода|курс|цена|расписание|показывают|по телевизору|по тв|найди|поищи|в интернете)/i
    .test(query);
}

async function searchInternet(query) {
  const key = process.env.SERPER_API_KEY;

  if (!key || !needsSearch(query)) return "";

  try {
    const response = await fetchTimeout(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          q: query,
          gl: "ru",
          hl: "ru"
        })
      },
      CONFIG.SEARCH_TIMEOUT
    );

    if (!response.ok) {
      throw new Error(`SERPER_HTTP_${response.status}`);
    }

    const data = await response.json();

    return (data.organic || [])
      .slice(0, 5)
      .map(item =>
        `${item.title}: ${item.snippet || ""}`
      )
      .join("\n");

  } catch (error) {
    console.error("SEARCH_ERROR:", error.message);
    return "";
  }
}

// ======================================================
// GROQ
// ======================================================

async function askGroq(messages) {
  const key = process.env.GROQ_API_KEY;

  if (!key) throw new Error("GROQ_API_KEY_MISSING");

  const response = await fetchTimeout(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: CONFIG.GROQ_MODEL,
        messages,
        temperature: 0.6,
        max_completion_tokens: 450
      })
    },
    CONFIG.GROQ_TIMEOUT
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("GROQ_ERROR:", response.status, data);
    throw new Error(`GROQ_HTTP_${response.status}`);
  }

  const answer = data.choices?.[0]?.message?.content;

  if (!answer || typeof answer !== "string") {
    throw new Error("GROQ_EMPTY_RESPONSE");
  }

  return answer.trim();
}

// ======================================================
// GEMINI
// ======================================================

async function askGemini(messages) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) throw new Error("GEMINI_API_KEY_MISSING");

  const conversation = messages
    .filter(item => item.role !== "system")
    .map(item => ({
      role: item.role === "assistant" ? "model" : "user",
      parts: [{ text: item.content }]
    }));

  // Gemini expects the conversation to start with a user turn.
  while (conversation.length && conversation[0].role !== "user") {
    conversation.shift();
  }

  if (!conversation.length) {
    throw new Error("GEMINI_EMPTY_HISTORY");
  }

  const response = await fetchTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: SYSTEM_PROMPT }]
        },
        contents: conversation,
        generationConfig: {
          temperature: 0.6,
          maxOutputTokens: 450
        }
      })
    },
    CONFIG.GEMINI_TIMEOUT
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("GEMINI_ERROR:", response.status, data);
    throw new Error(`GEMINI_HTTP_${response.status}`);
  }

  const answer = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("");

  if (!answer) {
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }

  return answer.trim();
}

// ======================================================
// AI ENGINE
// ======================================================

async function askAI(messages, provider) {
  const engines = provider === "gemini"
    ? ["gemini", "groq"]
    : ["groq", "gemini"];

  let lastError;

  for (const engine of engines) {
    try {
      console.log("AI_PROVIDER:", engine);

      const answer = engine === "groq"
        ? await askGroq(messages)
        : await askGemini(messages);

      return {
        answer,
        provider: engine
      };

    } catch (error) {
      lastError = error;
      console.error("AI_FAILED:", engine, error.message);
    }
  }

  throw lastError || new Error("ALL_AI_FAILED");
}

// ======================================================
// VOICE COMMANDS
// ======================================================

function detectProvider(query) {
  const q = query.toLowerCase();

  if (/включи gemini|переключись на gemini/.test(q)) {
    return "gemini";
  }

  if (/включи groq|переключись на groq/.test(q)) {
    return "groq";
  }

  if (/автоматический режим|автоматический выбор/.test(q)) {
    return "auto";
  }

  return null;
}

// ======================================================
// MAIN VERCEL HANDLER
// ======================================================

export default async function handler(req, res) {

  // Health check
  if (req.method === "GET") {
    const configured = {
      groq: Boolean(process.env.GROQ_API_KEY),
      gemini: Boolean(process.env.GEMINI_API_KEY),
      serper: Boolean(process.env.SERPER_API_KEY),
      memory: Boolean(
        process.env.UPSTASH_REDIS_REST_URL &&
        process.env.UPSTASH_REDIS_REST_TOKEN
      )
    };

    let redisStatus = "not_configured";

    if (configured.memory) {
      try {
        await redis(["PING"]);
        redisStatus = "connected";
      } catch (error) {
        redisStatus = "error";
        console.error("REDIS_PING_ERROR:", error.message);
      }
    }

    return send(res, 200, {
      ok: true,
      service: `Alice AI Ultimate ${CONFIG.VERSION}`,
      configured,
      redis: redisStatus,
      primary: "Groq",
      backup: "Gemini"
    });
  }

  if (req.method !== "POST") {
    return send(res, 405, {
      error: "Method not allowed"
    });
  }

  let body = req.body || {};

  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }

  const requestData = body.request || {};
  const session = body.session || {};
  const state = body.state?.session || {};

  const query = String(
    requestData.command ||
    requestData.original_utterance ||
    ""
  ).trim();

  const userId =
    session.user?.user_id ||
    session.user_id ||
    session.session_id ||
    "anonymous";

  let provider = state.provider || "groq";
  let history = normalizeHistory(state.history);

  if (!query) {
    return send(res, 200, alice(
      "Я слушаю. Что хочешь узнать?",
      history,
      provider
    ));
  }

  // Change provider
  const newProvider = detectProvider(query);

  if (newProvider) {
    provider = newProvider;

    const answer = provider === "auto"
      ? "Автоматический режим включён."
      : `Переключился на ${provider === "groq" ? "Groq" : "Gemini"}.`;

    return send(res, 200, alice(
      answer,
      history,
      provider
    ));
  }

  // Provider status
  if (/какая нейросеть сейчас работает|какой режим включен/i.test(query)) {
    const answer = provider === "gemini"
      ? "Выбран Gemini. Groq доступен как резервная нейросеть."
      : provider === "auto"
        ? "Включён автоматический режим."
        : "Основная нейросеть Groq. Резервная — Gemini.";

    return send(res, 200, alice(
      answer,
      history,
      provider
    ));
  }

  // Load saved memory
  const memory = await loadMemory(userId);

  history = mergeHistory(memory, history);

  // Search and AI
  try {
    const searchResults = await searchInternet(query);

    const messages = [
      {
        role: "system",
        content: SYSTEM_PROMPT
      }
    ];

    if (searchResults) {
      messages.push({
        role: "system",
        content:
          "Актуальные результаты поиска:\n" +
          searchResults +
          "\nИспользуй их для ответа на вопрос."
      });
    }

    messages.push(...history);

    messages.push({
      role: "user",
      content: query
    });

    const result = await askAI(messages, provider);

    history = addMessage(history, "user", query);
    history = addMessage(history, "assistant", result.answer);

    if (provider !== "auto") {
      provider = result.provider;
    }

    const saved = await saveMemory(userId, history);

    console.log("MEMORY_SAVED:", saved);
    console.log("ANSWERED_BY:", result.provider);

    return send(res, 200, alice(
      result.answer,
      history,
      provider
    ));

  } catch (error) {
    console.error("FINAL_ERROR:", error.message);

    history = addMessage(history, "user", query);

    await saveMemory(userId, history);

    return send(res, 200, alice(
      "Не удалось получить ответ от нейросетей. Я сохранил твой вопрос. Попробуй повторить его немного позже.",
      history,
      provider
    ));
  }
}
