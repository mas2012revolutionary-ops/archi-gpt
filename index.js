const http = require("http");

const PORT = process.env.PORT || 3000;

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

function makeAnswer(command) {
  const text = command.toLowerCase();

  if (!text) {
    return "Привет! Я Арчи. Чем могу помочь?";
  }

  if (
    text.includes("привет") ||
    text.includes("здравствуй") ||
    text.includes("добрый день")
  ) {
    return "Привет! Я Арчи. Рад тебя слышать.";
  }

  if (
    text.includes("как дела") ||
    text.includes("как ты")
  ) {
    return "У меня всё хорошо. Я работаю и готов помочь.";
  }

  if (
    text.includes("кто ты") ||
    text.includes("как тебя зовут")
  ) {
    return "Я Арчи, голосовой помощник.";
  }

  if (
    text.includes("спасибо") ||
    text.includes("благодарю")
  ) {
    return "Пожалуйста!";
  }

  if (
    text.includes("пока") ||
    text.includes("до свидания")
  ) {
    return "До свидания! Буду ждать тебя снова.";
  }

  return "Я услышал: " + command;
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
  });

  req.on("end", () => {
    try {
      const data = JSON.parse(body);
      const command = getCommand(data);
      const answer = makeAnswer(command);

      const response = {
        response: {
          text: answer,
          end_session: false
        },
        version: data.version || "1.0"
      };

      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8"
      });

      res.end(JSON.stringify(response));
    } catch (error) {
      res.writeHead(400, {
        "Content-Type": "application/json; charset=utf-8"
      });

      res.end(
        JSON.stringify({
          response: {
            text: "Арчи получил некорректный запрос.",
            end_session: false
          },
          version: "1.0"
        })
      );
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Арчи запущен на порту ${PORT}`);
});
