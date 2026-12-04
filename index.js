
const http = require("http");
const https = require("https");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENAI_API_KEY;
const MODEL = "gpt-6.2-sol";

// Максимальный размер долговременной памяти — 800 байт.
const MAX_MEMORY_BYTES = 800;

function getCommand(data) {
  if (!data) return "";

  if (data.request) {
    return (
      data.request.command ||
      data.request.original_utterance ||
      ""
    ).trim();
  }

  return (
    data.command ||
    data.original_utterance ||
    ""
  ).trim();
}

function limitMemory(value) {
  if (typeof value !== "string") return "";

  let result = value.trim();

  while (
    Buffer.byteLength(result, "utf8") >
    MAX_MEMORY_BYTES
  ) {
    result = result.slice(0, -1);
  }

  return result;
}

function getOutputText(json) {
  return (json.output || [])
    .filter(item => item.type === "message")
    .flatMap(item => item.content || [])
    .filter(item => item.type === "output_text")
    .map(item => item.text)
    .join("\n");
}

function askOpenAI(messages, memory) {
  return new Promise((resolve, reject) => {
    const instructions = `
Тебя зовут Арчи. Ты дружелюбный, умный и внимательный
голосовой помощник.

Общайся на русском языке естественно, тепло и кратко.
Пользователя зовут Саша. Не выдумывай факты.

Если пользователь задаёт математический вопрос,
внимательно учитывай указанную операцию и проверяй результат.

ДОЛГОВРЕМЕННАЯ ПАМЯТЬ О САШЕ:
${memory || "Пока нет сохранённых фактов."}

Используй эту память, чтобы учитывать сведения,
которые Саша сообщал в предыдущих сессиях.

ОБНОВЛЕНИЕ ПАМЯТИ:
- Сохраняй только важные факты, которые пользователь
  явно сообщил о себе или попросил запомнить.
- Не записывай догадки и предположения.
- Сохраняй полезные предпочтения и устойчивые сведения.
- Если пользователь исправляет ранее сохранённый факт,
  замени старый факт новым.
- Если пользователь просит забыть конкретный факт,
  удали его из памяти.
- Если пользователь просит забыть всё,
  верни пустую строку в поле memory.
- Не сохраняй пароли, ключи API и другие секреты.
- Делай память краткой, не более 800 байт в UTF-8.

ФОРМАТ ОТВЕТА:
Верни только корректный JSON-объект с двумя строковыми полями:
{
  "reply": "Текст ответа пользователю",
  "memory": "Обновлённая долговременная память"
}

В поле reply помести обычный ответ Саше.
В поле memory помести обновлённые факты.
Если новых фактов нет, сохрани прежнюю память.
Не добавляй текст за пределами JSON.
`;

    const body = JSON.stringify({
      model: MODEL,
      instructions: instructions,

      // Важно: слово JSON присутствует в input.
      // Это необходимо для режима json_object.
      input: [
        {
          role: "developer",
          content: "Верни ответ строго в формате JSON."
        },
        ...messages
      ],

      text: {
        format: {
          type: "json_object"
        }
      },

      max_output_tokens: 450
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

          if (
            res.statusCode < 200 ||
            res.statusCode >= 300
          ) {
            reject(new Error(
              json.error?.message ||
              "Ошибка OpenAI API"
            ));
            return;
          }

          const outputText = getOutputText(json);

          let parsed;

          try {
            parsed = JSON.parse(outputText);
          } catch (error) {
            reject(new Error(
              "Не удалось прочитать JSON-ответ Арчи"
            ));
            return;
          }

          const reply =
            typeof parsed.reply === "string"
              ? parsed.reply
              : "Саша, не получилось сформировать ответ.";

          const updatedMemory =
            typeof parsed.memory === "string"
              ? limitMemory(parsed.memory)
              : memory;

          resolve({
            reply: reply,
            memory: updatedMemory
          });

        } catch (error) {
          reject(error);
        }
      });
    });

    req.on("error", reject);

    req.setTimeout(25000, () => {
      req.destroy(
        new Error("Превышено время ожидания OpenAI")
      );
    });

    req.write(body);
    req.end();
  });
}

function sendYandex(
  res,
  text,
  version,
  history,
  memory,
  userAuthorized
) {
  if (res.writableEnded) return;

  const response = {
    response: {
      text: text,
      end_session: false
    },

    session_state: {
      history: history
    },

    version: version || "1.0"
  };

  // Сохраняем память для авторизованного пользователя.
  if (userAuthorized) {
    response.user_state_update = {
      memory: limitMemory(memory)
    };
  }

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8"
  });

  res.end(JSON.stringify(response));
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

    if (body.length > 100000) {
      req.destroy();
    }
  });

  req.on("end", async () => {
    let data;

    try {
      data = JSON.parse(body);
    } catch (error) {
      sendYandex(
        res,
        "Не удалось прочитать запрос.",
        "1.0",
        [],
        "",
        false
      );
      return;
    }

    const version = data.version || "1.0";
    const command = getCommand(data);

    // Проверяем наличие авторизованного пользователя.
    const userAuthorized = Boolean(
      data.session?.user?.user_id
    );

    // Загружаем долговременную память.
    const savedMemory = data.state?.user?.memory;
    let memory = limitMemory(savedMemory || "");

    if (!API_KEY) {
      sendYandex(
        res,
        "Арчи пока не подключён к API.",
        version,
        [],
        memory,
        userAuthorized
      );
      return;
    }

    if (!command) {
      sendYandex(
        res,
        "Привет, Саша! Я Арчи. Чем могу помочь?",
        version,
        [],
        memory,
        userAuthorized
      );
      return;
    }

    // Загружаем историю текущей сессии.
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

    try {
      const result = await askOpenAI(history, memory);

      const answer = result.reply;
      memory = result.memory;

      history.push({
        role: "assistant",
        content: answer
      });

      history = history.slice(-10);

      sendYandex(
        res,
        answer,
        version,
        history,
        memory,
        userAuthorized
      );

    } catch (error) {
      console.error(
        "OpenAI error:",
        error.message
      );

      sendYandex(
        res,
        "Саша, сейчас у меня не получается связаться с мозгом. Попробуй немного позже.",
        version,
        history,
        memory,
        userAuthorized
      );
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Арчи запущен на порту ${PORT}`
  );
});
