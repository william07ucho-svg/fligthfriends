
const express = require("express");
const http = require("http");
const { ExpressPeerServer } = require("peer");

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.json({
    name: "Flight Friends PeerJS Server",
    status: "online",
    version: "1.1.0"
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok"
  });
});

const peerServer = ExpressPeerServer(server, {
  proxied: true,
  debug: false
});

app.use("/peerjs", peerServer);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Servidor PeerJS online na porta ${PORT}`);
  console.log("Endpoint PeerJS disponível em /peerjs.");
});
