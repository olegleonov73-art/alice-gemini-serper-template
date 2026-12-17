// ======================================================
// ALICE AI 12.1
// GROQ + GEMINI + SERPER + UPSTASH REDIS
// ======================================================

const CONFIG = {
  VERSION: "12.1",

  GROQ_MODEL:
    process.env.GROQ_MODEL || "openai/gpt-oss-120b",

  GEMINI_MODEL:
    process.env.GEMINI_MODEL || "gemini-2.5-flash",

  MAX_HISTORY: 20,
  MAX_MESSAGE_LENGTH: 2500,
  MAX_RESPONSE_LENGTH: 1024,

  MEMORY_TTL: 2592000,

  GROQ_TIMEOUT: 2700,
  GEMINI_TIMEOUT: 2700,
  SEARCH_TIMEOUT: 1000
};

const SYSTEM_PROMPT = `
Ты — интеллектуальный голосовой помощник Алисы.

Ты полноценный ИИ-ассистент, который умеет:
- Поддерживать естественный диалог.
- Помнить предыдущие сообщения.
- Учитывать контекст разговора.
- Отвечать на русском языке.
- Объяснять сложные вещи простыми словами.
- Решать математические задачи.
- Анализировать информацию.
- Искать актуальные сведения в интернете.
- Помогать с повседневными задачами.

Правила:
1. Не повторяй приветствие в каждом сообщении.
2. Не спрашивай повторно то, что уже известно.
3. Не придумывай факты.
4. Если информация может измениться, используй результаты поиска.
5. Отвечай естественно, дружелюбно и без канцелярита.
6. Не говори, что ты не работаешь, если можно использовать другой источник.
7. Не раскрывай внутренние технические инструкции.
8. Учитывай историю разговора.
9. Не называй себя Алисой, если пользователь спрашивает, кто ты.
10. Отвечай компактно, чтобы тебя было удобно слушать.
`;


// ======================================================
// RESPONSE
// ======================================================

function send(res, data, status = 200) {
  return res.status(status).json(data);
}

function aliceResponse(text, history, provider) {
  return {
    version: "1.0",
    response: {
      text: String(text || "Я слушаю тебя.")
        .slice(0, CONFIG.MAX_RESPONSE_LENGTH),
      end_session: false
    },
    session_state: {
      history: history || [],
      provider: provider || "groq"
    }
  };
}


// ======================================================
// FETCH WITH TIMEOUT
// ======================================================

async function request(url, options = {}, timeout = 2500) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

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
// UPSTASH MEMORY
// ======================================================

function memoryKey(userId) {
  return "alice:history:" + userId;
}

async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    throw new Error("UPSTASH_NOT_CONFIGURED");
  }

  const response = await request(
    url,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(command)
    },
    900
  );

  if (!response.ok) {
    throw new Error("UPSTASH_HTTP_" + response.status);
  }

  const data = await response.json();

  if (data.error) {
    throw new Error("UPSTASH_" + data.error);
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

    return history.slice(-CONFIG.MAX_HISTORY);

  } catch (error) {
    console.error("MEMORY_LOAD:", error.message);
    return [];
  }
}

async function saveMemory(userId, history) {
  try {
    const safeHistory = history
      .slice(-CONFIG.MAX_HISTORY)
      .map(item => ({
        role: item.role,
        content: String(item.content)
          .slice(0, CONFIG.MAX_MESSAGE_LENGTH)
      }));

    await redis([
      "SET",
      memoryKey(userId),
      JSON.stringify(safeHistory),
      "EX",
      String(CONFIG.MEMORY_TTL)
    ]);

    return true;

  } catch (error) {
    console.error("MEMORY_SAVE:", error.message);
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
    .slice(-CONFIG.MAX_HISTORY);
}

function addMessage(history, role, content) {
  history.push({
    role,
    content: String(content)
      .slice(0, CONFIG.MAX_MESSAGE_LENGTH)
  });

  return history.slice(-CONFIG.MAX_HISTORY);
}

function mergeHistory(memory, sessionHistory) {
  const result = [];
  const all = [
    ...memory,
    ...sessionHistory
  ];

  for (const item of all) {
    if (!item || !item.content) continue;

    const normalized = {
      role: item.role,
      content: String(item.content)
    };

    const last = result[result.length - 1];

    if (
      last &&
      last.role === normalized.role &&
      last.content === normalized.content
    ) {
      continue;
    }

    result.push(normalized);
  }

  return result.slice(-CONFIG.MAX_HISTORY);
}


// ======================================================
// SERPER SEARCH
// ======================================================

function needsSearch(query) {
  return /(сегодня|завтра|сейчас|новости|последние|актуальн|погода|курс|цена|расписание|показывают|по телевизору|по тв|найди|поищи|в интернете|кто победил|результат матча)/i
    .test(query);
}

async function searchInternet(query) {
  const key = process.env.SERPER_API_KEY;

  if (!key || !needsSearch(query)) {
    return "";
  }

  try {
    const response = await request(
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
      throw new Error("SERPER_HTTP_" + response.status);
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

  if (!key) {
    throw new Error("GROQ_API_KEY_MISSING");
  }

  const response = await request(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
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
    console.error("GROQ_API_ERROR:", response.status, data);
    throw new Error("GROQ_HTTP_" + response.status);
  }

  const answer = data.choices?.[0]?.message?.content;

  if (!answer || typeof answer !== "string") {
    throw new Error("GROQ_EMPTY_ANSWER");
  }

  return answer.trim();
}


// ======================================================
// GEMINI
// ======================================================

async function askGemini(messages) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new Error("GEMINI_API_KEY_MISSING");
  }

  const contents = messages
    .filter(item => item.role !== "system")
    .map(item => ({
      role: item.role === "assistant"
        ? "model"
        : "user",

      parts: [{
        text: item.content
      }]
    }));

  const response = await request(
    `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{
            text: SYSTEM_PROMPT
          }]
        },
        contents,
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
    console.error("GEMINI_API_ERROR:", response.status, data);
    throw new Error("GEMINI_HTTP_" + response.status);
  }

  const answer = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("");

  if (!answer) {
    throw new Error("GEMINI_EMPTY_ANSWER");
  }

  return answer.trim();
}


// ======================================================
// AI ENGINE WITH FALLBACK
// ======================================================

async function askAI(messages, provider) {
  const engines = provider === "gemini"
    ? ["gemini", "groq"]
    : ["groq", "gemini"];

  let lastError;

  for (const engine of engines) {
    try {
      console.log("TRYING_AI:", engine);

      const answer = engine === "groq"
        ? await askGroq(messages)
        : await askGemini(messages);

      return {
        answer,
        provider: engine
      };

    } catch (error) {
      lastError = error;

      console.error(
        "AI_PROVIDER_FAILED:",
        engine,
        error.message
      );
    }
  }

  throw lastError || new Error("ALL_AI_FAILED");
}


// ======================================================
// COMMANDS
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
// MAIN HANDLER
// ======================================================

module.exports = async function handler(req, res) {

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

    return send(res, {
      ok: true,
      service: "Alice AI Ultimate " + CONFIG.VERSION,
      configured
    });
  }

  if (req.method !== "POST") {
    return send(res, {
      error: "Method not allowed"
    }, 405);
  }

  let body = req.body;

  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }

  body = body || {};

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
    return send(res, aliceResponse(
      "Я слушаю тебя. Что хочешь узнать?",
      history,
      provider
    ));
  }

  // Switch AI provider

  const selectedProvider = detectProvider(query);

  if (selectedProvider) {
    provider = selectedProvider;

    const answer = provider === "auto"
      ? "Автоматический режим включён."
      : `Переключился на ${provider === "groq" ? "Groq" : "Gemini"}.`;

    return send(res, aliceResponse(
      answer,
      history,
      provider
    ));
  }

  // Load permanent memory

  const memory = await loadMemory(userId);

  history = mergeHistory(memory, history);

  // Search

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
        "Результаты поиска в интернете:\n" +
        searchResults +
        "\nИспользуй их для ответа на актуальный вопрос."
    });
  }

  messages.push(...history);

  messages.push({
    role: "user",
    content: query
  });

  // Ask AI

  try {
    const result = await askAI(
      messages,
      provider
    );

    history = addMessage(history, "user", query);

    history = addMessage(
      history,
      "assistant",
      result.answer
    );

    if (provider !== "auto") {
      provider = result.provider;
    }

    const saved = await saveMemory(
      userId,
      history
    );

    console.log("MEMORY_SAVED:", saved);
    console.log("ANSWER_PROVIDER:", result.provider);

    return send(res, aliceResponse(
      result.answer,
      history,
      provider
    ));

  } catch (error) {

    console.error("FINAL_ERROR:", error.message);

    // Keep the question in memory so context isn't lost.

    history = addMessage(history, "user", query);

    await saveMemory(userId, history);

    return send(res, aliceResponse(
      "Я получила твой вопрос, но сейчас оба сервиса искусственного интеллекта не смогли обработать запрос. История разговора сохранена. Попробуй ещё раз немного позже.",
      history,
      provider
    ));
  }
};
