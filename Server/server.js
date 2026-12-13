
const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const { ExpressPeerServer } = require("peer");

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;

const app = express();
const server = http.createServer(app);
const rooms = new Map();

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

// =====================================================
// ROTAS HTTP
// =====================================================

app.get("/", (req, res) => {
  res.json({
    name: "Flight Friends Server",
    status: "online",
    version: "1.1.0"
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    rooms: rooms.size
  });
});

// =====================================================
// WEBSOCKET DO PEERJS
// =====================================================

let peerWss = null;
let peerWebSocketPath = null;

const peerServer = ExpressPeerServer(server, {
  path: "/",
  proxied: true,
  debug: false,

  createWebSocketServer: options => {
    peerWebSocketPath = options.path;

    peerWss = new WebSocket.Server({
      noServer: true,
      maxPayload: 65536
    });

    // Registra conexões recebidas pelo PeerJS.
    peerWss.on("connection", (socket, request) => {
      const remoteAddress = request.socket.remoteAddress || "desconhecido";

      log(
        `PEERJS CONEXÃO: endereço ${remoteAddress}; ` +
        `caminho ${request.url || "não informado"}.`
      );

      socket.on("message", message => {
        try {
          const data = JSON.parse(message.toString());

          log(
            `PEERJS MENSAGEM: tipo ${data.type || "desconhecido"}; ` +
            `origem ${data.src || "não informada"}; ` +
            `destino ${data.dst || "não informado"}.`
          );
        } catch {
          log("PEERJS MENSAGEM: mensagem recebida não reconhecida.");
        }
      });

      socket.on("close", (code, reason) => {
        log(
          `PEERJS WEBSOCKET FECHADO: endereço ${remoteAddress}; ` +
          `código ${code}; motivo ${reason.toString() || "não informado"}.`
        );
      });

      socket.on("error", error => {
        log(
          `PEERJS ERRO WEBSOCKET: endereço ${remoteAddress}; ` +
          `erro ${error.message}.`
        );
      });
    });

    peerWss.on("error", error => {
      log(`PEERJS ERRO NO SERVIDOR WEBSOCKET: ${error.message}`);
    });

    return peerWss;
  }
});

app.use("/peerjs", peerServer);

// =====================================================
// WEBSOCKET DAS SALAS
// =====================================================

const wss = new WebSocket.Server({
  noServer: true,
  maxPayload: 65536
});

// =====================================================
// ENCAMINHAMENTO DAS CONEXÕES
// =====================================================

server.on("upgrade", (request, socket, head) => {
  let pathname;

  try {
    pathname = new URL(
      request.url,
      `http://${request.headers.host || "localhost"}`
    ).pathname;
  } catch {
    socket.destroy();
    return;
  }

  if (pathname === "/rooms") {
    wss.handleUpgrade(request, socket, head, ws => {
      wss.emit("connection", ws, request);
    });
    return;
  }

  if (peerWss && pathname === peerWebSocketPath) {
    log(`PEERJS UPGRADE: conexão recebida em ${pathname}.`);

    peerWss.handleUpgrade(request, socket, head, ws => {
      peerWss.emit("connection", ws, request);
    });
    return;
  }

  log(`WEBSOCKET NÃO RECONHECIDO: ${pathname}`);
  socket.destroy();
});

// =====================================================
// FUNÇÕES DAS SALAS
// =====================================================

function send(socket, data) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(data));
  }
}

function broadcast(room, data, excludedSocket = null) {
  const clients = rooms.get(room);
  if (!clients) return;

  clients.forEach(client => {
    if (client.socket !== excludedSocket) {
      send(client.socket, data);
    }
  });
}

function leaveRoom(socket, reason = "desconexão") {
  if (!socket.room || !socket.peerId) {
    return;
  }

  const room = socket.room;
  const peerId = socket.peerId;
  const clients = rooms.get(room);

  if (clients) {
    const member = clients.get(peerId);

    if (member && member.socket === socket) {
      clients.delete(peerId);

      log(
        `SAÍDA: piloto ${peerId} saiu da sala ${room}. ` +
        `Motivo: ${reason}. Restantes: ${clients.size}`
      );

      broadcast(room, {
        type: "peer-left",
        peerId,
        count: clients.size
      });

      if (clients.size === 0) {
        rooms.delete(room);
        log(`Sala ${room} removida: nenhum piloto restante.`);
      }
    } else {
      log(
        `ATENÇÃO: registro de ${peerId} não corresponde ` +
        `ao WebSocket que tentou sair da sala ${room}.`
      );
    }
  }

  socket.room = null;
  socket.peerId = null;
}

// =====================================================
// CONEXÕES DAS SALAS
// =====================================================

wss.on("connection", socket => {
  socket.room = null;
  socket.peerId = null;
  socket.isAlive = true;

  log("Nova conexão WebSocket de salas recebida.");

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  socket.on("message", message => {
    let data;

    try {
      data = JSON.parse(message.toString());
    } catch {
      send(socket, {
        type: "error",
        message: "Mensagem inválida."
      });
      return;
    }

    if (data.type !== "join") return;

    if (socket.room) {
      send(socket, {
        type: "error",
        message: "Você já está em uma sala."
      });
      return;
    }

    const room = String(data.room || "").trim().toLowerCase();
    const peerId = String(data.peerId || "");

    if (!/^[a-z0-9_-]{3,32}$/.test(room)) {
      send(socket, {
        type: "error",
        message: "Nome de sala inválido."
      });
      return;
    }

    if (!peerId || peerId.length > 128) {
      send(socket, {
        type: "error",
        message: "ID de participante inválido."
      });
      return;
    }

    if (!rooms.has(room)) {
      rooms.set(room, new Map());
    }

    const clients = rooms.get(room);

    if (clients.size >= MAX_PLAYERS) {
      send(socket, {
        type: "error",
        message: "Esta sala já possui quatro pilotos."
      });
      return;
    }

    if (clients.has(peerId)) {
      send(socket, {
        type: "error",
        message: "Este participante já está na sala."
      });
      return;
    }

    const existingMembers = [...clients.keys()];

    socket.room = room;
    socket.peerId = peerId;

    clients.set(peerId, {
      socket,
      peerId
    });

    send(socket, {
      type: "joined",
      room,
      members: existingMembers,
      count: clients.size
    });

    broadcast(room, {
      type: "peer-joined",
      peerId,
      count: clients.size
    }, socket);

    log(
      `ENTRADA: piloto ${peerId} entrou na sala ${room}. ` +
      `Total: ${clients.size}.`
    );
  });

  socket.on("close", (code, reason) => {
    log(
      `WEBSOCKET FECHADO: ID ${socket.peerId || "não registrado"}; ` +
      `sala ${socket.room || "nenhuma"}; código ${code}; ` +
      `motivo: ${reason.toString() || "não informado"}.`
    );

    leaveRoom(socket, `close ${code}`);
  });

  socket.on("error", error => {
    log(
      `ERRO WEBSOCKET: ID ${socket.peerId || "não registrado"}; ` +
      `sala ${socket.room || "nenhuma"}; erro: ${error.message}`
    );

    leaveRoom(socket, "erro WebSocket");
  });
});

// =====================================================
// MANUTENÇÃO DAS CONEXÕES
// =====================================================

const heartbeat = setInterval(() => {
  wss.clients.forEach(socket => {
    if (socket.isAlive === false) {
      log(
        `HEARTBEAT: conexão sem resposta. ` +
        `ID ${socket.peerId || "não registrado"}; ` +
        `sala ${socket.room || "nenhuma"}. Encerrando conexão.`
      );

      leaveRoom(socket, "heartbeat sem resposta");
      socket.terminate();
      return;
    }

    socket.isAlive = false;
    socket.ping();
  });
}, 30000);

server.on("close", () => {
  clearInterval(heartbeat);
});

// =====================================================
// INICIALIZAÇÃO
// =====================================================

server.listen(PORT, "0.0.0.0", () => {
  log(`Flight Friends online na porta ${PORT}`);
  log("PeerJS e salas WebSocket ativos na mesma porta.");
  log("WebSocket das salas: /rooms");
  log(`WebSocket do PeerJS: ${peerWebSocketPath}`);
});
