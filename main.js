
const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  session,
  dialog
} = require("electron");

const path = require("path");
const fs = require("fs");
const { autoUpdater } = require("electron-updater");

app.commandLine.appendSwitch(
  "autoplay-policy",
  "no-user-gesture-required"
);

let mainWindow;
let selectedSourceId = null;
let downloadingUpdate = false;

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function getLogPath() {
  return path.join(app.getPath("userData"), "updater-debug.log");
}

function writeLog(message, error = null) {
  let content = `[${new Date().toISOString()}] ${message}\n`;

  if (error) {
    content += `Mensagem: ${error.message || String(error)}\n`;
    content += `Código: ${error.code || "não informado"}\n`;
    content += `Detalhes: ${error.stack || JSON.stringify(error)}\n`;
  }

  try {
    fs.appendFileSync(getLogPath(), content + "\n", "utf8");
  } catch (logError) {
    console.error("Não foi possível gravar o log:", logError);
  }

  console.log(content);
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1450,
    height: 900,
    minWidth: 900,
    minHeight: 650,
    backgroundColor: "#17191f",
    title: "Flight Friends",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  await mainWindow.loadFile("src/index.html");
}

function showUpdaterError(error) {
  downloadingUpdate = false;

  writeLog("ERRO NO ATUALIZADOR", error);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setProgressBar(-1);

    dialog.showMessageBox(mainWindow, {
      type: "error",
      title: "Erro na atualização",
      message: "Não foi possível atualizar o Flight Friends.",
      detail:
        `${error.message || String(error)}\n\n` +
        `O registro completo foi salvo em:\n${getLogPath()}`,
      buttons: ["OK"]
    });
  }
}

function configureAutoUpdater() {
  if (!app.isPackaged) {
    console.log("Atualizações desativadas no modo de desenvolvimento.");
    return;
  }

  writeLog(`Aplicativo iniciado. Versão instalada: ${app.getVersion()}`);
  writeLog("Iniciando verificação de atualizações.");

  autoUpdater.on("checking-for-update", () => {
    writeLog("Verificando atualizações no GitHub.");
  });

  autoUpdater.on("update-available", async (info) => {
    writeLog(`Atualização encontrada: ${info.version}`);

    const result = await dialog.showMessageBox(mainWindow, {
      type: "info",
      title: "Atualização disponível",
      message: `Flight Friends ${info.version} disponível!`,
      detail: "Deseja baixar e instalar esta atualização?",
      buttons: ["Atualizar agora", "Mais tarde"],
      defaultId: 0,
      cancelId: 1
    });

    if (result.response === 0 && !downloadingUpdate) {
      downloadingUpdate = true;
      writeLog(`Usuário iniciou o download da versão ${info.version}.`);

      try {
        await autoUpdater.downloadUpdate();
      } catch (error) {
        writeLog("Falha ao iniciar ou concluir o download.", error);
      }
    }
  });

  autoUpdater.on("update-not-available", (info) => {
    writeLog(`Nenhuma atualização disponível. Versão atual: ${info.version}`);
  });

  autoUpdater.on("download-progress", (progress) => {
    writeLog(`Download em andamento: ${Math.round(progress.percent)}%`);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(progress.percent / 100);
    }
  });

  autoUpdater.on("update-downloaded", async (info) => {
    downloadingUpdate = false;
    writeLog(`Atualização ${info.version} baixada com sucesso.`);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1);
    }

    const result = await dialog.showMessageBox(mainWindow, {
      type: "info",
      title: "Atualização pronta",
      message: `Flight Friends ${info.version} foi baixado com sucesso!`,
      detail: "Deseja reiniciar o programa para instalar a atualização?",
      buttons: ["Reiniciar agora", "Depois"],
      defaultId: 0,
      cancelId: 1
    });

    if (result.response === 0) {
      autoUpdater.quitAndInstall();
    }
  });

  autoUpdater.on("error", (error) => {
    showUpdaterError(error);
  });

  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((error) => {
      writeLog("Falha ao verificar atualizações.", error);
    });
  }, 3000);
}

app.whenReady().then(async () => {
  session.defaultSession.setDisplayMediaRequestHandler(
    async (request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ["window", "screen"],
          thumbnailSize: { width: 320, height: 180 }
        });

        const source =
          sources.find(s => s.id === selectedSourceId) ||
          sources.find(s =>
            s.name.toLowerCase().includes("flight simulator")
          ) ||
          sources.find(s =>
            s.name.toLowerCase().includes("microsoft flight")
          ) ||
          sources.find(s => s.id.startsWith("screen:")) ||
          sources[0];

        if (!source) {
          callback({});
          return;
        }

        callback({
          video: source,
          audio: "loopback"
        });
      } catch (error) {
        console.error("Erro na captura:", error);
        callback({});
      }
    },
    { useSystemPicker: false }
  );

  ipcMain.handle("get-sources", async () => {
    const sources = await desktopCapturer.getSources({
      types: ["window", "screen"],
      thumbnailSize: { width: 320, height: 180 }
    });

    return sources.map(source => ({
      id: source.id,
      name: source.name,
      thumbnail: source.thumbnail.toDataURL()
    }));
  });

  ipcMain.handle("select-source", async (event, id) => {
    selectedSourceId = id;
    return true;
  });

  await createWindow();

  configureAutoUpdater();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
