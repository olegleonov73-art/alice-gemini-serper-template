// ==========================================
// ALICE AI ULTIMATE 11.0
// GROQ + GEMINI + SERPER
// ==========================================

const CONFIG = {
  primary: "groq",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
  geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",

  totalTimeout: 4200,
  groqTimeout: 2600,
  geminiTimeout: 1700,
  searchTimeout: 650,

  maxHistory: 10,
  maxHistoryChars: 1200,
  maxResponseChars: 1024
};

const SYSTEM_PROMPT = `
Ты — Alice AI, интеллектуальный голосовой помощник.

Твоя задача:
- Общаться на русском языке.
- Отвечать естественно и дружелюбно.
- Быть умным, внимательным и полезным.
- Помнить контекст предыдущих сообщений.
- Давать точные и понятные ответы.
- Не выдумывать факты.
- При наличии результатов интернет-поиска использовать их.
- Не упоминать технические подробности без необходимости.
- Не использовать Markdown, таблицы и сложное форматирование.
- Для голосового общения предпочитать короткие ответы.
- Если пользователь просит подробное объяснение, отвечать подробно.
`;

const startedAt = () => Date.now();

function remaining(start) {
  return Math.max(0, CONFIG.totalTimeout - (Date.now() - start));
}

// ==========================================
// TEXT
// ==========================================

function cleanText(text) {
  return String(text || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function fitText(text) {
  let result = cleanText(text);

  if (!result) {
    return "Не удалось подготовить ответ.";
  }

  if (result.length <= CONFIG.maxResponseChars) {
    return result;
  }

  const part = result.slice(0, CONFIG.maxResponseChars - 1);

  const end = Math.max(
    part.lastIndexOf(". "),
    part.lastIndexOf("! "),
    part.lastIndexOf("? ")
  );

  if (end > 250) {
    return part.slice(0, end + 1);
  }

  return part.trim() + "…";
}

// ==========================================
// HISTORY
// ==========================================

function getHistory(body) {
  const history = body?.state?.session?.history;

  if (!Array.isArray(history)) {
    return [];
  }

  return history
    .filter(item =>
      item &&
      ["user", "model"].includes(item.role) &&
      typeof item.text === "string"
    )
    .slice(-CONFIG.maxHistory)
    .map(item => ({
      role: item.role,
      text: item.text.slice(0, CONFIG.maxHistoryChars)
    }));
}

// ==========================================
// ALICE RESPONSE
// ==========================================

function makeResponse(
  text,
  history = [],
  provider = "groq",
  endSession = false
) {
  return {
    version: "1.0",

    response: {
      text: fitText(text),
      end_session: endSession
    },

    session_state: {
      history,
      provider
    }
  };
}

// ==========================================
// HTTP WITH TIMEOUT
// ==========================================

async function requestJson(url, options, timeout) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const data = await response.json().catch(() => ({}));

    return {
      response,
      data
    };

  } finally {
    clearTimeout(timer);
  }
}

// ==========================================
// SEARCH INTENT
// ==========================================

function needsSearch(text) {
  return /найди|поищи|найти|новости|сегодня|сейчас|последние|актуальн|погода|курс валют|сколько стоит|цена|свежая информация|что происходит/i.test(text);
}

// ==========================================
// SERPER SEARCH
// ==========================================

async function searchInternet(query, timeout) {
  const key = process.env.SERPER_API_KEY;

  if (!key || timeout < 150) {
    return "";
  }

  try {
    const { response, data } = await requestJson(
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
          hl: "ru",
          num: 3
        })
      },
      timeout
    );

    if (!response.ok) {
      return "";
    }

    const results = Array.isArray(data.organic)
      ? data.organic.slice(0, 3)
      : [];

    return results.map(item =>
      `${item.title || ""}. ${item.snippet || ""}`
    ).join("\n");

  } catch (error) {
    console.error("SERPER ERROR:", error.message);
    return "";
  }
}

// ==========================================
// GROQ PRIMARY AI
// ==========================================

async function askGroq(text, history, search, timeout) {
  const key = process.env.GROQ_API_KEY;

  if (!key) {
    throw new Error("GROQ_KEY_MISSING");
  }

  const messages = [
    {
      role: "system",
      content: SYSTEM_PROMPT
    }
  ];

  for (const item of history) {
    messages.push({
      role: item.role === "model"
        ? "assistant"
        : "user",

      content: item.text
    });
  }

  let prompt = text;

  if (search) {
    prompt +=
      "\n\nИнформация из интернета:\n" +
      search +
      "\nИспользуй эту информацию при ответе.";
  }

  messages.push({
    role: "user",
    content: prompt
  });

  const { response, data } = await requestJson(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",

      headers: {
        "Authorization": `Bearer ${key}`,
        "Content-Type": "application/json"
      },

      body: JSON.stringify({
        model: CONFIG.groqModel,
        messages,
        temperature: 0.5,
        max_completion_tokens: 300
      })
    },
    timeout
  );

  if (!response.ok) {
    console.error("GROQ STATUS:", response.status);

    if (response.status === 429) {
      throw new Error("GROQ_LIMIT");
    }

    if (response.status === 401) {
      throw new Error("GROQ_AUTH");
    }

    throw new Error("GROQ_ERROR");
  }

  const answer = data?.choices?.[0]?.message?.content;

  if (typeof answer !== "string" || !answer.trim()) {
    throw new Error("GROQ_EMPTY");
  }

  return answer.trim();
}

// ==========================================
// GEMINI BACKUP AI
// ==========================================

async function askGemini(text, history, search, timeout) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new Error("GEMINI_KEY_MISSING");
  }

  const contents = history.map(item => ({
    role: item.role === "model"
      ? "model"
      : "user",

    parts: [{
      text: item.text
    }]
  }));

  let prompt = text;

  if (search) {
    prompt +=
      "\n\nРезультаты поиска:\n" +
      search;
  }

  contents.push({
    role: "user",
    parts: [{
      text: prompt
    }]
  });

  const { response, data } = await requestJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.geminiModel}:generateContent`,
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
          temperature: 0.5,
          maxOutputTokens: 300
        }
      })
    },
    timeout
  );

  if (!response.ok) {
    console.error("GEMINI STATUS:", response.status);

    if (response.status === 429) {
      throw new Error("GEMINI_LIMIT");
    }

    throw new Error("GEMINI_ERROR");
  }

  const answer = data?.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("");

  if (!answer || !answer.trim()) {
    throw new Error("GEMINI_EMPTY");
  }

  return answer.trim();
}

// ==========================================
// AI ROUTER
// ==========================================

async function askAI(text, history, search, mode, start) {
  const first = mode === "gemini"
    ? "gemini"
    : "groq";

  const second = first === "groq"
    ? "gemini"
    : "groq";

  const providers = mode === "auto"
    ? ["groq", "gemini"]
    : [first, second];

  let lastError;

  for (const provider of providers) {
    const available = remaining(start);

    if (available < 350) {
      break;
    }

    try {
      console.log("AI PROVIDER:", provider);

      const timeout = provider === "groq"
        ? Math.min(CONFIG.groqTimeout, available - 200)
        : Math.min(CONFIG.geminiTimeout, available - 200);

      const answer = provider === "groq"
        ? await askGroq(text, history, search, timeout)
        : await askGemini(text, history, search, timeout);

      return {
        answer,
        provider
      };

    } catch (error) {
      lastError = error;

      console.error(
        provider.toUpperCase() + " FAILED:",
        error.message
      );
    }
  }

  throw lastError || new Error("ALL_AI_FAILED");
}

// ==========================================
// VOICE COMMANDS
// ==========================================

function getSwitch(text) {
  const value = cleanText(text)
    .toLowerCase()
    .replace(/ё/g, "е");

  if (/включи.*(авто|автомат)|автоматический режим|режим авто/.test(value)) {
    return "auto";
  }

  if (/включи.*(грок|groq)|переключись.*(грок|groq)|работай через groq/.test(value)) {
    return "groq";
  }

  if (/включи.*(джемини|гемини|gemini)|переключись.*(джемини|гемини|gemini)|работай через gemini/.test(value)) {
    return "gemini";
  }

  return null;
}

function errorMessage(error) {
  const messages = {
    GROQ_KEY_MISSING: "Не найден ключ Groq. Проверь настройки сервера.",
    GEMINI_KEY_MISSING: "Не найден ключ Gemini. Проверь настройки сервера.",
    GROQ_LIMIT: "У Groq временно закончился лимит запросов.",
    GEMINI_LIMIT: "У Gemini временно закончился лимит запросов.",
    GROQ_AUTH: "Ошибка авторизации Groq. Проверь API-ключ.",
    GROQ_EMPTY: "Groq вернул пустой ответ.",
    GEMINI_EMPTY: "Gemini вернула пустой ответ."
  };

  return messages[error?.message] ||
    "Нейросети временно недоступны. Попробуй ещё раз.";
}

// ==========================================
// MAIN HANDLER
// ==========================================

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "Alice AI Ultimate 11.0",
      primary: "Groq",
      backup: "Gemini",
      search: "Serper"
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");

    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const start = startedAt();

  const body = req.body || {};

  const text = cleanText(
    body?.request?.command ||
    body?.request?.original_utterance
  );

  const history = getHistory(body);

  let mode = body?.state?.session?.provider || "groq";

  if (!["groq", "gemini", "auto"].includes(mode)) {
    mode = "groq";
  }

  if (!text) {
    return res.status(200).json(
      makeResponse(
        "Привет! Я Alice AI. Работаю на Groq и Gemini. Чем могу помочь?",
        history,
        mode
      )
    );
  }

  // MODEL SWITCHING

  const newMode = getSwitch(text);

  if (newMode) {
    const answers = {
      groq: "Переключилась на Groq. Теперь отвечаю через основную нейросеть.",
      gemini: "Переключилась на Gemini. Теперь отвечаю через резервную нейросеть.",
      auto: "Включила автоматический режим. Буду выбирать доступную нейросеть."
    };

    return res.status(200).json(
      makeResponse(
        answers[newMode],
        history,
        newMode
      )
    );
  }

  // MODEL STATUS

  if (/какая нейросеть|какая модель|кто сейчас отвечает|какой режим/i.test(text)) {
    const names = {
      groq: "Сейчас выбран Groq. Gemini работает как резервная модель.",
      gemini: "Сейчас выбран Gemini. Groq работает как резервная модель.",
      auto: "Сейчас включён автоматический режим. Основная модель Groq, резервная Gemini."
    };

    return res.status(200).json(
      makeResponse(
        names[mode],
        history,
        mode
      )
    );
  }

  try {
    // INTERNET SEARCH

    let search = "";

    if (
      needsSearch(text) &&
      process.env.SERPER_API_KEY
    ) {
      const searchTime = Math.min(
        CONFIG.searchTimeout,
        Math.max(0, remaining(start) - 3200)
      );

      if (searchTime >= 150) {
        search = await searchInternet(text, searchTime);
      }
    }

    // AI REQUEST

    const result = await askAI(
      text,
      history,
      search,
      mode,
      start
    );

    // SAVE HISTORY

    const updatedHistory = [
      ...history,

      {
        role: "user",
        text: text.slice(0, CONFIG.maxHistoryChars)
      },

      {
        role: "model",
        text: result.answer.slice(0, CONFIG.maxHistoryChars)
      }

    ].slice(-CONFIG.maxHistory);

    console.log("SUCCESS:", result.provider);

    return res.status(200).json(
      makeResponse(
        result.answer,
        updatedHistory,
        mode
      )
    );

  } catch (error) {
    console.error(
      "ALICE AI ERROR:",
      error.message
    );

    return res.status(200).json(
      makeResponse(
        errorMessage(error),
        history,
        mode
      )
    );
  }
}
