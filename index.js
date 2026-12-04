
const http = require("http");
const https = require("https");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENAI_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
const MODEL = "gpt-6.2-sol";
const MAX_MEMORY_BYTES = 800;

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  connectionTimeoutMillis: 2500
});

function limitMemory(value) {
  if (typeof value !== "string") return "";

  let chars = Array.from(value.trim());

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
      text,
      end_session: false
    },
    session_state: {
      history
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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS archi_tasks (
      user_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      reply TEXT NOT NULL DEFAULT '',
      history JSONB NOT NULL DEFAULT '[]'::jsonb,
      memory TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  console.log("PostgreSQL connected. Tables ready.");
}

async function loadMemory(userId, fallback) {
  const result = await pool.query(
    "SELECT memory FROM archi_memory WHERE user_id = $1",
    [userId]
  );

  if (result.rows.length) {
    return result.rows[0].memory;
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

function askOpenAI(history, memory) {
  return new Promise((resolve, reject) => {
    const instructions = `
Ты — Арчи, дружелюбный голосовой помощник Саши.
Общайся естественно, тепло и кратко на русском языке.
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

Верни только JSON с двумя строковыми полями:
{
  "reply": "Ответ Саше",
  "memory": "Обновлённая память"
}

Если новых фактов нет, сохрани прежнюю память.
`;

    const body = JSON.stringify({
      model: MODEL,
      instructions,
      input: [
        {
          role: "developer",
          content: "Верни ответ строго в формате JSON."
        },
        ...history
      ],
      text: {
        format: {
          type: "json_object"
        }
      },
      max_output_tokens: 300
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
    }, (res) => {
      let result = "";

      res.on("data", chunk => {
        result += chunk;
      });

      res.on("end", () => {
        try {
          const json = JSON.parse(result);

          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(
              json.error?.message || "Ошибка OpenAI API"
            ));
            return;
          }

          const output = getOutputText(json);
          const parsed = JSON.parse(output);

          resolve({
            reply: typeof parsed.reply === "string"
              ? parsed.reply
              : "Саша, не удалось сформировать ответ.",
            memory: typeof parsed.memory === "string"
              ? limitMemory(parsed.memory)
              : memory
          });
        } catch (error) {
          reject(error);
        }
      });
    });

    req.on("error", reject);

    req.setTimeout(20000, () => {
      req.destroy(new Error("Тайм-аут OpenAI"));
    });

    req.write(body);
    req.end();
  });
}

async function processTask(userId, history, memory) {
  try {
    console.log("Processing task for user:", userId);

    const result = await askOpenAI(history, memory);

    const updatedHistory = [
      ...history,
      {
        role: "assistant",
        content: result.reply
      }
    ].slice(-10);

    await pool.query(
      `INSERT INTO archi_memory (user_id, memory, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id)
       DO UPDATE SET memory = $2, updated_at = NOW()`,
      [userId, result.memory]
    );

    await pool.query(
      `UPDATE archi_tasks
       SET status = 'completed',
           reply = $2,
           history = $3::jsonb,
           memory = $4,
           updated_at = NOW()
       WHERE user_id = $1`,
      [
        userId,
        result.reply,
        JSON.stringify(updatedHistory),
        result.memory
      ]
    );

    console.log("Task completed for user:", userId);

  } catch (error) {
    console.error("Task error:", error.message);

    await pool.query(
      `UPDATE archi_tasks
       SET status = 'completed',
           reply = $2,
           updated_at = NOW()
       WHERE user_id = $1`,
      [
        userId,
        "Саша, произошла ошибка при обработке. Попробуй задать вопрос ещё раз."
      ]
    ).catch(err => {
      console.error("Database update error:", err.message);
    });
  }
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

  req.on("data", chunk => {
    body += chunk;

    if (Buffer.byteLength(body) > 100000) {
      req.destroy();
    }
  });

  req.on("end", async () => {
    let data;

    try {
      data = JSON.parse(body);
    } catch {
      sendYandex(res, "Не удалось прочитать запрос.", "1.0");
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

    try {
      const memory = await loadMemory(
        userId,
        data.state?.user?.memory || ""
      );

      const pending = await pool.query(
        "SELECT * FROM archi_tasks WHERE user_id = $1",
        [userId]
      );

      if (pending.rows.length) {
        const task = pending.rows[0];

        if (task.status === "completed") {
          await pool.query(
            "DELETE FROM archi_tasks WHERE user_id = $1",
            [userId]
          );

          sendYandex(
            res,
            task.reply,
            version,
            task.history || [],
            task.memory || memory
          );
          return;
        }

        const age = Date.now() - new Date(task.updated_at).getTime();

        if (age > 90000) {
          await pool.query(
            "DELETE FROM archi_tasks WHERE user_id = $1",
            [userId]
          );
        } else {
          sendYandex(
            res,
            "Саша, я ещё обрабатываю предыдущий вопрос. Обратись ко мне чуть позже.",
            version,
            data.state?.session?.history || [],
            memory
          );
          return;
        }
      }

      if (!command) {
        sendYandex(
          res,
          "Привет, Саша! Я Арчи. Чем могу помочь?",
          version,
          [],
          memory
        );
        return;
      }

      let history = [];

      if (!data.session?.new) {
        const saved = data.state?.session?.history;

        if (Array.isArray(saved)) {
          history = saved;
        }
      }

      history.push({
        role: "user",
        content: command
      });

      history = history.slice(-10);

      await pool.query(
        `INSERT INTO archi_tasks
         (user_id, status, history, memory, updated_at)
         VALUES ($1, 'running', $2::jsonb, $3, NOW())`,
        [userId, JSON.stringify(history), memory]
      );

      sendYandex(
        res,
        "Саша, я принял вопрос и думаю над ответом. Обратись ко мне ещё раз через несколько секунд.",
        version,
        history,
        memory
      );

      setImmediate(() => {
        processTask(userId, history, memory);
      });

    } catch (error) {
      console.error("Request error:", error.message);

      sendYandex(
        res,
        "Саша, сейчас возникла техническая проблема. Попробуй немного позже.",
        version
      );
    }
  });
});

initDatabase()
  .catch(error => {
    console.error("Database initialization error:", error.message);
  })
  .finally(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log("Арчи запущен на порту", PORT);
    });
  });
