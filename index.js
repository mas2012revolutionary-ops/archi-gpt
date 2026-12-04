
const http = require("http");
const https = require("https");
const { Pool } = require("pg");

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.OPENAI_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
const MODEL = process.env.OPENAI_MODEL || "gpt-6.2-sol";

const OPENAI_TIMEOUT_MS = 3500;
const MAX_MEMORY_BYTES = 800;
const MAX_HISTORY_MESSAGES = 10;

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL ? { rejectUnauthorized: false } : undefined,
  max: 3,
  connectionTimeoutMillis: 1500
});

function limitMemory(value) {
  if (typeof value !== "string") return "";
  const chars = Array.from(value.trim());

  while (
    Buffer.byteLength(chars.join(""), "utf8") >
    MAX_MEMORY_BYTES
  ) {
    chars.pop();
  }

  return chars.join("");
}

function getCommand(data) {
  return (
    data.request?.command ||
    data.request?.original_utterance ||
    data.command ||
    data.original_utterance ||
    ""
  ).trim();
}

function cleanHistory(value) {
  if (!Array.isArray(value)) return [];

  return value
    .filter(item =>
      item &&
      (item.role === "user" || item.role === "assistant") &&
      typeof item.content === "string"
    )
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({
      role: item.role,
      content: item.content.slice(0, 4000)
    }));
}

function getOutputText(json) {
  return (json.output || [])
    .filter(item => item.type === "message")
    .flatMap(item => item.content || [])
    .filter(item => item.type === "output_text")
    .map(item => item.text)
    .join("\n");
}

function sendYandex(
  res,
  text,
  version,
  history = [],
  memory = ""
) {
  if (res.writableEnded) return;

  const response = {
    response: {
      text: String(text || "Саша, не удалось подготовить ответ."),
      end_session: false
    },
    session_state: {
      history: cleanHistory(history)
    },
    version: version || "1.0",
    user_state_update: {
      memory: limitMemory(memory)
    }
  };

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8"
  });

  res.end(JSON.stringify(response));
}

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS archi_memory (
      user_id TEXT PRIMARY KEY,
      memory TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  console.log("PostgreSQL connected. Memory table ready.");
}

async function loadMemory(userId, fallback) {
  const result = await pool.query(
    "SELECT memory FROM archi_memory WHERE user_id = $1",
    [userId]
  );

  if (result.rows.length) {
    return limitMemory(result.rows[0].memory);
  }

  const memory = limitMemory(fallback);

  await pool.query(
    `INSERT INTO archi_memory (user_id, memory)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, memory]
  );

  return memory;
}

async function saveMemory(userId, memory) {
  await pool.query(
    `INSERT INTO archi_memory (user_id, memory, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET memory = $2, updated_at = NOW()`,
    [userId, limitMemory(memory)]
  );
}

function askOpenAI(history, memory) {
  return new Promise((resolve, reject) => {
    const instructions = `
Ты — Арчи, дружелюбный голосовой помощник Саши.
Общайся естественно, тепло и кратко на русском языке.
Отвечай на текущий вопрос сразу.
Не проси Сашу повторять вопрос.
Если вопрос сложный, дай полезный краткий ответ,
а не обещание подумать позже.
Не выдумывай факты.

ДОЛГОВРЕМЕННАЯ ПАМЯТЬ:
${memory || "Пока нет сохранённых фактов."}

Используй память в ответах.

ОБНОВЛЕНИЕ ПАМЯТИ:
- Сохраняй важные факты, явно сообщённые Сашей.
- Не записывай догадки.
- Исправляй старые факты, если Саша их уточняет.
- Удаляй конкретный факт по просьбе забыть его.
- При просьбе забыть всё верни пустую строку memory.
- Не сохраняй пароли, API-ключи и секреты.
- Максимум 800 байт UTF-8.

Верни только (JSON) с двумя строковыми полями:
{
  "reply": "Краткий ответ Саше",
  "memory": "Обновлённая память"
}

Если новых фактов нет, сохрани прежнюю память.
`;

    const body = JSON.stringify({
      model: MODEL,
      instructions,
      input: history,
      text: {
        format: {
          type: "json_object"
        }
      },
      max_output_tokens: 220
    });

    const req = https.request({
      hostname: "api.openai.com",
      path: "/v1/responses",
      method: "POST",
      headers: {
        "Authorization": `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    }, apiRes => {
      let result = "";

      apiRes.on("data", chunk => {
        result += chunk;
      });

      apiRes.on("end", () => {
        try {
          const json = JSON.parse(result);

          if (
            apiRes.statusCode < 200 ||
            apiRes.statusCode >= 300
          ) {
            reject(new Error(
              json.error?.message ||
              `OpenAI API вернул HTTP ${apiRes.statusCode}`
            ));
            return;
          }

          const output = getOutputText(json);

          if (!output) {
            reject(new Error("OpenAI вернул пустой ответ"));
            return;
          }

          const parsed = JSON.parse(output);

          resolve({
            reply:
              typeof parsed.reply === "string" &&
              parsed.reply.trim()
                ? parsed.reply.trim()
                : "Саша, не удалось сформировать ответ.",

            memory:
              typeof parsed.memory === "string"
                ? limitMemory(parsed.memory)
                : memory
          });

        } catch (error) {
          reject(error);
        }
      });
    });

    req.on("error", reject);

    req.setTimeout(OPENAI_TIMEOUT_MS, () => {
      req.destroy(
        new Error("Тайм-аут OpenAI: не успел ответить вовремя")
      );
    });

    req.write(body);
    req.end();
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8"
    });

    res.end("Арчи работает");
    return;
  }

  let body = "";
  let tooLarge = false;

  req.on("data", chunk => {
    body += chunk;

    if (Buffer.byteLength(body) > 100000) {
      tooLarge = true;
      req.destroy();
    }
  });

  req.on("end", async () => {
    if (tooLarge) return;

    let data;

    try {
      data = JSON.parse(body);
    } catch {
      sendYandex(
        res,
        "Не удалось прочитать запрос.",
        "1.0"
      );
      return;
    }

    const version = data.version || "1.0";
    const command = getCommand(data);
    const userId = data.session?.user?.user_id;

    if (!API_KEY || !DATABASE_URL) {
      sendYandex(
        res,
        "Арчи пока не настроен. Проверь переменные окружения.",
        version
      );
      return;
    }

    if (!userId) {
      sendYandex(
        res,
        "Не удалось определить пользователя. Попробуй ещё раз.",
        version
      );
      return;
    }

    if (!command) {
      sendYandex(
        res,
        "Привет, Саша! Я Арчи. Чем могу помочь?",
        version,
        [],
        data.state?.user?.memory || ""
      );
      return;
    }

    let memory = "";
    let history = [];

    try {
      memory = await loadMemory(
        userId,
        data.state?.user?.memory || ""
      );

      if (!data.session?.new) {
        history = cleanHistory(
          data.state?.session?.history
        );
      }

      history.push({
        role: "user",
        content: command
      });

      history = history.slice(-MAX_HISTORY_MESSAGES);

      console.log("Processing request for user:", userId);

      // Получаем настоящий ответ в рамках этого же запроса Яндекса.
      const result = await askOpenAI(history, memory);

      const updatedHistory = [
        ...history,
        {
          role: "assistant",
          content: result.reply
        }
      ].slice(-MAX_HISTORY_MESSAGES);

      sendYandex(
        res,
        result.reply,
        version,
        updatedHistory,
        result.memory
      );

      // Сохраняем память после отправки ответа.
      saveMemory(userId, result.memory).catch(error => {
        console.error("Memory save error:", error.message);
      });

      console.log("Response sent for user:", userId);

    } catch (error) {
      console.error("Request error:", error.message);

      const message = error.message.includes("Тайм-аут")
        ? "Саша, ответ не успел подготовиться. Попробуй задать вопрос ещё раз."
        : "Саша, возникла техническая проблема. Попробуй ещё раз чуть позже.";

      sendYandex(
        res,
        message,
        version,
        [
          ...history,
          {
            role: "assistant",
            content: message
          }
        ].slice(-MAX_HISTORY_MESSAGES),
        memory
      );
    }
  });
});

initDatabase()
  .catch(error => {
    console.error(
      "Database initialization error:",
      error.message
    );
  })
  .finally(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log("Арчи запущен на порту", PORT);
    });
  });
