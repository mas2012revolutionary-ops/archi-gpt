const http = require("http");

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  // Разрешаем только POST-запросы
  if (req.method !== "POST") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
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

      const command =
        data?.request?.command ||
        data?.request?.original_utterance ||
        "";

      let answer = "Привет! Я Арчи. Я пока учусь, но скоро смогу с тобой нормально разговаривать.";

      if (command.toLowerCase().includes("анекдот")) {
        answer =
          "Конечно. Почему программист не ходит в лес? Потому что там слишком много багов.";
      } else if (command.toLowerCase().includes("поговори")) {
        answer =
          "С удовольствием. Я Арчи, и теперь мы начинаем знакомиться.";
      } else if (command.toLowerCase().includes("помоги")) {
        answer =
          "Конечно. Рассказывай, что нужно сделать, и попробуем разобраться вместе.";
      }

      const response = {
        response: {
          text: answer,
          end_session: false
        },
        version: data?.version || "1.0"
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
            text: "Арчи получил непонятный запрос. Попробуй сказать ещё раз.",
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
