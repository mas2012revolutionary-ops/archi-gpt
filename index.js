
const http = require("http");
const https = require("https");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENAI_API_KEY;
const MODEL = "gpt-6.2-sol";

function getCommand(data) {
  if (!data) return "";
  if (data.request) {
    return (
      data.request.command ||
      data.request.original_utterance ||
      ""
    ).trim();
  }
  return (data.command || data.original_utterance || "").trim();
}

function askOpenAI(messages) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: MODEL,
      instructions:
        "Тебя зовут Арчи. Ты дружелюбный, умный и внимательный голосовой помощник. Общайся на русском языке естественно, тепло и кратко. Пользователя зовут Саша. Не выдумывай факты. Если пользователь задаёт математический вопрос, внимательно учитывай указанную операцию, выполняй именно её и проверяй результат перед ответом.",
      input: messages,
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
      res.on("data", chunk => result += chunk);
      res.on("end", () => {
        try {
          const json = JSON.parse(result);

          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(
              json.error?.message || "Ошибка OpenAI API"
            ));
            return;
          }

          const answer = (json.output || [])
            .filter(item => item.type === "message")
            .flatMap(item => item.content || [])
            .filter(item => item.type === "output_text")
            .map(item => item.text)
            .join("\n");

          resolve(answer || "Не получилось сформировать ответ.");
        } catch (error) {
          reject(error);
        }
      });
    });

    req.on("error", reject);
    req.setTimeout(25000, () => {
      req.destroy(new Error("Превышено время ожидания OpenAI"));
    });
    req.write(body);
    req.end();
  });
}

function sendYandex(res, text, version, history) {
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8"
  });

  res.end(JSON.stringify({
    response: {
      text: text,
      end_session: false
    },
    session_state: {
      history: history
    },
    version: version || "1.0"
  }));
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
      sendYandex(res, "Не удалось прочитать запрос.", "1.0", []);
      return;
    }

    const version = data.version || "1.0";
    const command = getCommand(data);

    if (!API_KEY) {
      sendYandex(res, "Арчи пока не подключён к API.", version, []);
      return;
    }

    if (!command) {
      sendYandex(res, "Привет, Саша! Я Арчи. Чем могу помочь?", version, []);
      return;
    }

    let history = [];

    if (!data.session?.new) {
      const saved = data.state?.session?.history;
      if (Array.isArray(saved)) history = saved;
    }

    history.push({ role: "user", content: command });
    history = history.slice(-10);

    try {
      const answer = await askOpenAI(history);

      history.push({ role: "assistant", content: answer });
      history = history.slice(-10);

      sendYandex(res, answer, version, history);
    } catch (error) {
      console.error("OpenAI error:", error.message);
      sendYandex(
        res,
        "Саша, сейчас у меня не получается связаться с мозгом. Попробуй немного позже.",
        version,
        history
      );
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Арчи запущен на порту ${PORT}`);
});
