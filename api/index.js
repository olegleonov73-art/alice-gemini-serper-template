const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile";

const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;

const TOTAL_RESPONSE_BUDGET_MS = 3600;
const SERPER_TIMEOUT_MS = 600;
const GEMINI_TIMEOUT_MS = 2500;
const GROQ_TIMEOUT_MS = 2500;

const SYSTEM_PROMPT = [
  "Ты — интеллектуальный голосовой помощник Яндекс Алисы.",
  "Общайся на русском языке.",
  "Отвечай естественно, дружелюбно и понятно.",
  "Обычно используй 1-3 коротких предложения.",
  "Не используй Markdown и сложное форматирование.",
  "Учитывай историю предыдущих сообщений.",
  "Если переданы результаты поиска, используй их.",
  "Не выдумывай факты.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function aliceResponse(text, endSession = false, history = [], provider = "gemini") {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: {
      history,
      provider
    }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) {
    return text || "Не удалось подготовить ответ.";
  }

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);

  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );

  if (sentenceEnd >= 300) {
    return candidate.slice(0, sentenceEnd + 1).trim();
  }

  const lastSpace = candidate.lastIndexOf(" ");

  return (
    (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…"
  );
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];

  return history
    .filter(item =>
      item &&
      (item.role === "user" || item.role === "model") &&
      typeof item.text === "string"
    )
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({
      role: item.role,
      text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
    }));
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function getProviderCommand(text) {
  const value = String(text || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .trim();

  const action = /включи|переключись|перейди|используй|выбери|работай|режим/;

  if (
    /автоматический режим|авто режим|включи авто|переключись на авто/.test(value)
  ) {
    return "auto";
  }

  if (
    (action.test(value) && /(groq|грок)/.test(value)) ||
    /^(groq|грок)$/.test(value)
  ) {
    return "groq";
  }

  if (
    (action.test(value) && /(gemini|джемини|гемини)/.test(value)) ||
    /^(gemini|джемини|гемини)$/.test(value)
  ) {
    return "gemini";
  }

  return null;
}

function validProvider(value) {
  return ["gemini", "groq", "auto"].includes(value)
    ? value
    : "gemini";
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    Math.max(100, timeoutMs)
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const data = await response.json().catch(() => ({}));

    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

// ==============================
// INTERNET SEARCH - SERPER
// ==============================

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;

  if (!key || timeoutMs < 150) return "";

  try {
    const { response, data } = await fetchJson(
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
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) return "";

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, index) => {
        return `${index + 1}. ${String(item.title || "").slice(0, 180)}: ${String(item.snippet || "").slice(0, 350)}`;
      });

    const answerBox =
      data.answerBox?.answer ||
      data.answerBox?.snippet;

    if (answerBox) {
      items.unshift(String(answerBox).slice(0, 350));
    }

    return items.join("\n");

  } catch (error) {
    console.warn("Serper search failed");
    return "";
  }
}

// ==============================
// GEMINI
// ==============================

async function askGemini(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) throw new Error("MISSING_GEMINI_KEY");

  if (timeoutMs < 250) {
    throw new Error("TIME_BUDGET_EXHAUSTED");
  }

  const model = String(
    process.env.GEMINI_MODEL || DEFAULT_MODEL
  ).trim();

  if (!/^[A-Za-z0-9._-]+$/.test(model)) {
    throw new Error("INVALID_MODEL_NAME");
  }

  const contents = safeHistory(history).map(item => ({
    role: item.role === "model" ? "model" : "user",
    parts: [{ text: item.text }]
  }));

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска:\n${searchContext}\nИспользуй их для ответа.`
    : text;

  contents.push({
    role: "user",
    parts: [{ text: prompt }]
  });

  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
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
        contents,
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 240
        }
      })
    },
    Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("GEMINI_KEY_REJECTED");
    }

    if (response.status === 429) {
      throw new Error("GEMINI_QUOTA");
    }

    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];

  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }

  return answer;
}

// ==============================
// GROQ
// ==============================

async function askGroq(text, history, searchContext, timeoutMs) {
  const key = process.env.GROQ_API_KEY;

  if (!key) {
    throw new Error("MISSING_GROQ_KEY");
  }

  if (timeoutMs < 250) {
    throw new Error("TIME_BUDGET_EXHAUSTED");
  }

  const model = String(
    process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL
  ).trim();

  const messages = [
    {
      role: "system",
      content: SYSTEM_PROMPT
    }
  ];

  for (const item of safeHistory(history)) {
    messages.push({
      role: item.role === "model" ? "assistant" : "user",
      content: item.text
    });
  }

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их при ответе.`
    : text;

  messages.push({
    role: "user",
    content: prompt
  });

  const { response, data } = await fetchJson(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.5,
        max_completion_tokens: 240
      })
    },
    Math.min(GROQ_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    console.error("Groq HTTP error:", response.status);

    if (response.status === 401 || response.status === 403) {
      throw new Error("GROQ_KEY_REJECTED");
    }

    if (response.status === 429) {
      throw new Error("GROQ_QUOTA");
    }

    throw new Error("GROQ_REQUEST_FAILED");
  }

  const answer = data?.choices?.[0]?.message?.content;

  if (typeof answer !== "string" || !answer.trim()) {
    throw new Error("GROQ_EMPTY_RESPONSE");
  }

  return answer.trim();
}

// ==============================
// AI ROUTER
// ==============================

async function askAI(
  provider,
  text,
  history,
  searchContext,
  remainingMs
) {
  const providers = provider === "auto"
    ? ["gemini", "groq"]
    : [
        provider,
        provider === "gemini" ? "groq" : "gemini"
      ];

  let lastError;

  for (const current of providers) {
    const available = remainingMs();

    if (available < 300) {
      lastError = new Error("TIME_BUDGET_EXHAUSTED");
      break;
    }

    try {
      console.log("Using AI provider:", current);

      const answer = current === "groq"
        ? await askGroq(
            text,
            history,
            searchContext,
            Math.min(GROQ_TIMEOUT_MS, available - 100)
          )
        : await askGemini(
            text,
            history,
            searchContext,
            Math.min(GEMINI_TIMEOUT_MS, available - 100)
          );

      return {
        answer,
        usedProvider: current
      };

    } catch (error) {
      console.warn(
        current + " failed:",
        error?.message || "unknown error"
      );

      lastError = error;
    }
  }

  throw lastError || new Error("AI_REQUEST_FAILED");
}

// ==============================
// ERROR MESSAGES
// ==============================

function errorForUser(error) {
  switch (error?.message) {

    case "MISSING_GEMINI_KEY":
      return "Не настроен ключ Gemini. Проверим настройки сервера.";

    case "MISSING_GROQ_KEY":
      return "Не настроен ключ Groq. Проверим настройки сервера.";

    case "GEMINI_KEY_REJECTED":
      return "Не удалось авторизоваться в Gemini.";

    case "GROQ_KEY_REJECTED":
      return "Не удалось авторизоваться в Groq. Проверьте API-ключ.";

    case "GEMINI_QUOTA":
      return "Превышен лимит запросов Gemini.";

    case "GROQ_QUOTA":
      return "Превышен лимит запросов Groq.";

    case "GEMINI_EMPTY_RESPONSE":
    case "GROQ_EMPTY_RESPONSE":
      return "Нейросеть вернула пустой ответ. Попробуйте ещё раз.";

    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить ответ. Попробуйте ещё раз.";

    default:
      return "Возникла ошибка подключения к нейросети. Попробуйте немного позже.";
  }
}

// ==============================
// MAIN YANDEX ALICE WEBHOOK
// ==============================

export default async function handler(req, res) {

  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-groq-serper",
      message: "Alice AI server is ready"
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");

    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const startedAt = Date.now();

  const remainingMs = () =>
    TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);

  const body = req.body && typeof req.body === "object"
    ? req.body
    : {};

  const text = String(
    body?.request?.command ||
    body?.request?.original_utterance ||
    ""
  ).trim();

  const oldHistory = safeHistory(
    body?.state?.session?.history
  );

  let provider = validProvider(
    body?.state?.session?.provider
  );

  if (!text) {
    return res.status(200).json(
      aliceResponse(
        "Привет! Я твой интеллектуальный помощник. Могу работать через Gemini или Groq. Что хочешь узнать?",
        false,
        oldHistory,
        provider
      )
    );
  }

  // VOICE MODEL SWITCHING

  const newProvider = getProviderCommand(text);

  if (newProvider) {
    provider = newProvider;

    const messages = {
      gemini: "Переключилась на Gemini. Готова отвечать!",
      groq: "Переключилась на Groq. Готова отвечать!",
      auto: "Включила автоматический режим. Буду выбирать доступную нейросеть."
    };

    return res.status(200).json(
      aliceResponse(
        messages[newProvider],
        false,
        oldHistory,
        provider
      )
    );
  }

  try {

    // INTERNET SEARCH

    let searchContext = "";

    if (
      isSearchIntent(text) &&
      process.env.SERPER_API_KEY
    ) {
      searchContext = await searchWeb(
        text,
        Math.min(
          SERPER_TIMEOUT_MS,
          Math.max(0, remainingMs() - 2600)
        )
      );
    }

    // AI REQUEST

    const result = await askAI(
      provider,
      text,
      oldHistory,
      searchContext,
      remainingMs
    );

    const answer = result.answer;

    // SAVE CONTEXT

    const history = [
      ...oldHistory,
      {
        role: "user",
        text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
      },
      {
        role: "model",
        text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS)
      }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(
      aliceResponse(
        answer,
        false,
        history,
        provider
      )
    );

  } catch (error) {

    const safeError = error?.message === "AbortError"
      ? new Error("TIME_BUDGET_EXHAUSTED")
      : error;

    console.warn(
      "Alice AI error:",
      safeError?.message || "unknown error"
    );

    return res.status(200).json(
      aliceResponse(
        errorForUser(safeError),
        false,
        oldHistory,
        provider
      )
    );
  }
}

export {
  aliceResponse,
  fitAliceText,
  safeHistory,
  isSearchIntent,
  getProviderCommand,
  askGemini,
  askGroq,
  askAI
};
