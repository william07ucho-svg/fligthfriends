const CONFIG = window.FLIGHT_CONFIG;
const $ = id => document.getElementById(id);

// =====================================================
// ESTADO GERAL
// =====================================================

let peer = null;
let peerReady = false;
let peerInitialized = false;

let roomSocket = null;
let roomConnecting = false;
let roomConnectionAttempt = null;

let localStream = null;
let voiceStream = null;
let displayStream = null;
let micStream = null;
let voiceStartPromise = null;
let voiceStartToken = 0;

let audioContext = null;
let audioDestination = null;

let micEnabled = true;
let micVolume = 1.5;
let systemAudioVolume = 1.0;

let micGain = null;
let systemAudioGain = null;
let systemAudioNode = null;

let joined = false;
let joining = false;
let manualLeave = false;
let roomReconnectBlocked = false;

let myPeerId = null;
let activeRoomName = "";
let sessionId = 0;

let roomReconnectTimer = null;
let peerReconnectTimer = null;
let peerFallbackTimer = null;

let roomReconnectAttempts = 0;
let peerReconnectAttempts = 0;

let micVolumeSlider = null;
let micVolumeValue = null;
let systemVolumeSlider = null;
let systemVolumeValue = null;

const members = new Set();
const calls = new Map();
const callRetryTimers = new Map();
const callRetryAttempts = new Map();
const outgoingCalls = new WeakSet();
const callsWithScreenStream = new WeakSet();
const remoteStreams = new Map();
const cards = new Map();

// =====================================================
// FUNÇÕES AUXILIARES
// =====================================================

function isCurrentSession(id) {
  return id === sessionId;
}

function clearReconnectTimers() {
  clearTimeout(roomReconnectTimer);
  clearTimeout(peerReconnectTimer);
  clearTimeout(peerFallbackTimer);

  roomReconnectTimer = null;
  peerReconnectTimer = null;
  peerFallbackTimer = null;
}

function clearCallRetry(id, resetAttempts = true) {
  const timer = callRetryTimers.get(id);

  if (timer) {
    clearTimeout(timer);
    callRetryTimers.delete(id);
  }

  if (resetAttempts) {
    callRetryAttempts.delete(id);
  }
}

function clearAllCallRetries() {
  for (const timer of callRetryTimers.values()) {
    clearTimeout(timer);
  }

  callRetryTimers.clear();
  callRetryAttempts.clear();
}

function scheduleCallRetry(id, currentSession = sessionId) {
  if (
    !id ||
    !isCurrentSession(currentSession) ||
    manualLeave ||
    !joined ||
    !members.has(id) ||
    callRetryTimers.has(id)
  ) {
    return;
  }

  const attempts = callRetryAttempts.get(id) || 0;
  const delay = Math.min(2000 * Math.pow(2, attempts), 15000);

  callRetryAttempts.set(id, attempts + 1);

  console.warn(
    `Nova tentativa de áudio com ${id} em ${Math.round(delay / 1000)} segundos.`
  );

  const timer = setTimeout(() => {
    callRetryTimers.delete(id);

    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !joined ||
      !peerReady ||
      !members.has(id) ||
      calls.has(id)
    ) {
      return;
    }

    connectTo(id);
  }, delay);

  callRetryTimers.set(id, timer);
}

function closeAllCalls() {
  clearAllCallRetries();

  for (const [id, call] of calls) {
    calls.delete(id);
    remoteStreams.delete(id);
    removeCard(id);

    try {
      call.close();
    } catch (error) {
      console.warn("Erro ao fechar chamada:", error);
    }
  }
}

function closeRoomSocket(reason = "Conexão encerrada.") {
  const attempt = roomConnectionAttempt;

  roomConnectionAttempt = null;
  roomConnecting = false;

  if (attempt && !attempt.settled) {
    attempt.settled = true;
    clearTimeout(attempt.timeout);
    attempt.reject(new Error(reason));
  }

  const socket = roomSocket;
  roomSocket = null;

  if (socket) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;

    try {
      socket.close();
    } catch (error) {
      console.warn("Erro ao fechar sala:", error);
    }
  }
}

function setConnection(online, message) {
  $("connectionDot").classList.toggle("online", online);
  $("connectionText").textContent = message;
}

function updateCount() {
  $("playerCount").textContent =
    `${members.size + (joined ? 1 : 0)} / ${CONFIG.MAX_PLAYERS} pilotos`;
}

function updateAudioButtons() {
  const micBtn = $("micBtn");

  if (micBtn) {
    micBtn.textContent = micEnabled
      ? "🎙 Microfone ligado"
      : "🔇 Microfone mutado";
  }
}

// =====================================================
// CONTROLES DE VOLUME
// =====================================================

function createVolumeContainer(id) {
  const container = document.createElement("div");

  container.id = id;
  container.style.cssText = `
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 8px 0;
    padding: 8px 10px;
    max-width: 260px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.12);
  `;

  return container;
}

function createMicVolumeControl() {
  if ($("micVolumeContainer")) return;

  const micBtn = $("micBtn");
  if (!micBtn) return;

  const container = createVolumeContainer("micVolumeContainer");

  const label = document.createElement("label");
  label.htmlFor = "micVolumeSlider";
  label.textContent = "🎙 Volume do microfone: ";

  micVolumeValue = document.createElement("strong");
  micVolumeValue.textContent = "150%";

  label.appendChild(micVolumeValue);

  micVolumeSlider = document.createElement("input");
  micVolumeSlider.id = "micVolumeSlider";
  micVolumeSlider.type = "range";
  micVolumeSlider.min = "100";
  micVolumeSlider.max = "300";
  micVolumeSlider.step = "10";
  micVolumeSlider.value = "150";
  micVolumeSlider.style.cssText = "width:100%;cursor:pointer;";

  micVolumeSlider.addEventListener("input", () => {
    micVolume = Number(micVolumeSlider.value) / 100;
    micVolumeValue.textContent = micVolumeSlider.value + "%";

    if (micGain && audioContext) {
      micGain.gain.setTargetAtTime(
        micEnabled ? micVolume : 0,
        audioContext.currentTime,
        0.03
      );
    }
  });

  container.append(label, micVolumeSlider);
  micBtn.insertAdjacentElement("afterend", container);
}

function createSystemAudioVolumeControl() {
  if ($("systemVolumeContainer")) return;

  const anchor = $("micVolumeContainer") || $("micBtn");
  if (!anchor) return;

  const container = createVolumeContainer("systemVolumeContainer");

  const label = document.createElement("label");
  label.htmlFor = "systemVolumeSlider";
  label.textContent = "🔊 Volume do áudio da tela: ";

  systemVolumeValue = document.createElement("strong");
  systemVolumeValue.textContent = "100%";

  label.appendChild(systemVolumeValue);

  systemVolumeSlider = document.createElement("input");
  systemVolumeSlider.id = "systemVolumeSlider";
  systemVolumeSlider.type = "range";
  systemVolumeSlider.min = "0";
  systemVolumeSlider.max = "100";
  systemVolumeSlider.step = "5";
  systemVolumeSlider.value = "100";
  systemVolumeSlider.disabled = true;
  systemVolumeSlider.title =
    "Volume do áudio enviado aos outros pilotos";
  systemVolumeSlider.style.cssText = "width:100%;cursor:pointer;";

  systemVolumeSlider.addEventListener("input", () => {
    systemAudioVolume =
      Number(systemVolumeSlider.value) / 100;

    systemVolumeValue.textContent =
      systemVolumeSlider.value + "%";

    if (systemAudioGain && audioContext) {
      systemAudioGain.gain.setTargetAtTime(
        systemAudioVolume,
        audioContext.currentTime,
        0.03
      );
    }
  });

  container.append(label, systemVolumeSlider);
  anchor.insertAdjacentElement("afterend", container);
}

// =====================================================
// DISPOSITIVOS
// =====================================================

async function loadSources() {
  const sources = await window.flightAPI.getSources();
  const select = $("sourceSelect");

  select.innerHTML = "";

  sources.forEach(source => {
    const option = document.createElement("option");
    option.value = source.id;
    option.textContent = source.name;
    select.appendChild(option);
  });
}

async function loadMicrophones() {
  try {
    const permissionStream =
      await navigator.mediaDevices.getUserMedia({ audio: true });

    permissionStream.getTracks().forEach(track => track.stop());

    const devices =
      await navigator.mediaDevices.enumerateDevices();

    $("micSelect").innerHTML = "";

    devices
      .filter(device => device.kind === "audioinput")
      .forEach(device => {
        const option = document.createElement("option");

        option.value = device.deviceId;
        option.textContent =
          device.label ||
          "Microfone " + ($("micSelect").length + 1);

        $("micSelect").appendChild(option);
      });

    if ($("micSelect").options.length === 0) {
      $("micSelect").add(
        new Option("Microfone padrão", "")
      );
    }
  } catch (error) {
    console.warn(
      "Não foi possível listar microfones:",
      error
    );
  }
}

// =====================================================
// ÁUDIO DE VOZ
// =====================================================

async function startVoiceAudio() {
  if (voiceStream && micStream) return;

  if (voiceStartPromise) {
    return voiceStartPromise;
  }

  const token = voiceStartToken;
  const currentSession = sessionId;

  const operation = (async () => {
    let newMicStream = null;
    let newAudioContext = null;

    try {
      const micId = $("micSelect").value;

      newMicStream =
        await navigator.mediaDevices.getUserMedia({
          audio: micId
            ? {
                deviceId: { exact: micId },
                echoCancellation: true,
                noiseSuppression: true
              }
            : {
                echoCancellation: true,
                noiseSuppression: true
              },
          video: false
        });

      if (
        token !== voiceStartToken ||
        !isCurrentSession(currentSession) ||
        manualLeave
      ) {
        newMicStream.getTracks().forEach(track => track.stop());
        return;
      }

      newAudioContext = new AudioContext();

      if (newAudioContext.state === "suspended") {
        await newAudioContext.resume();
      }

      if (
        token !== voiceStartToken ||
        !isCurrentSession(currentSession) ||
        manualLeave
      ) {
        newMicStream.getTracks().forEach(track => track.stop());

        await newAudioContext.close().catch(console.error);
        return;
      }

      const newDestination =
        newAudioContext.createMediaStreamDestination();

      const micNode =
        newAudioContext.createMediaStreamSource(newMicStream);

      const newMicGain = newAudioContext.createGain();

      newMicGain.gain.value =
        micEnabled ? micVolume : 0;

      micNode.connect(newMicGain);
      newMicGain.connect(newDestination);

      micStream = newMicStream;
      audioContext = newAudioContext;
      audioDestination = newDestination;
      micGain = newMicGain;

      voiceStream = newDestination.stream;

      updateAudioButtons();

      console.log("Áudio de voz ativado.");

    } catch (error) {
      if (newMicStream) {
        newMicStream.getTracks().forEach(track => track.stop());
      }

      if (newAudioContext) {
        await newAudioContext.close().catch(console.error);
      }

      throw error;
    }
  })();

  voiceStartPromise = operation;

  try {
    await operation;
  } finally {
    if (voiceStartPromise === operation) {
      voiceStartPromise = null;
    }
  }
}

function stopVoiceAudio() {
  voiceStartToken++;
  voiceStartPromise = null;

  if (micStream) {
    micStream.getTracks().forEach(track => track.stop());
    micStream = null;
  }

  if (audioContext) {
    audioContext.close().catch(console.error);
    audioContext = null;
  }

  voiceStream = null;
  audioDestination = null;

  micGain = null;
  systemAudioGain = null;
  systemAudioNode = null;
}

// =====================================================
// CARTÕES DE VÍDEO E ÁUDIO
// =====================================================

function createCard(id, name, stream, local = false) {
  removeCard(id);

  const card = document.createElement("div");
  card.className = "video-card";
  card.dataset.peer = id;

  const hasVideo = stream.getVideoTracks().length > 0;

  const media = document.createElement(
    hasVideo ? "video" : "audio"
  );

  media.autoplay = true;
  media.srcObject = stream;
  media.muted = local;

  if (hasVideo) {
    media.playsInline = true;
  } else {
    media.controls = false;
    media.style.display = "none";
  }

  media.play().catch(error => {
    if (
      error.name !== "AbortError" &&
      media.isConnected
    ) {
      console.warn(
        "Não foi possível reproduzir a mídia:",
        error
      );
    }
  });

  const info = document.createElement("div");
  info.className = "video-info";

  const title = document.createElement("strong");
  title.textContent = local
    ? name + " (Você)"
    : name;

  const volume = document.createElement("input");

  volume.type = "range";
  volume.min = "0";
  volume.max = "1";
  volume.step = "0.05";
  volume.value = "0.8";
  volume.title = "Volume individual";

  volume.addEventListener("input", () => {
    media.volume = Number(volume.value);
  });

  if (local) {
    volume.disabled = true;
  }

  info.append(title, volume);
  card.append(media, info);

  if (hasVideo) {
    card.addEventListener("dblclick", () => {
      card.classList.toggle("expanded");
    });
  }

  $("videoGrid").appendChild(card);

  cards.set(id, card);

  return card;
}

function removeCard(id) {
  if (!id) return;

  const card = cards.get(id);

  if (card) {
    const media = card.querySelector("video, audio");

    if (media) {
      media.pause();
      media.srcObject = null;
    }

    card.remove();
    cards.delete(id);
  }
}

function displayRemote(id, stream) {
  remoteStreams.set(id, stream);

  createCard(
    id,
    "Piloto " + id.slice(0, 7),
    stream
  );
}

function removeRemote(id) {
  clearCallRetry(id);
  remoteStreams.delete(id);
  removeCard(id);

  const call = calls.get(id);

  if (call) {
    calls.delete(id);

    try {
      call.close();
    } catch (error) {
      console.warn(
        "Erro ao encerrar chamada antiga:",
        error
      );
    }
  }
}

// =====================================================
// CHAMADAS PEERJS
// =====================================================

function configureCall(id, call, currentSession) {
  call.on("stream", stream => {
    if (
      !isCurrentSession(currentSession) ||
      calls.get(id) !== call
    ) {
      return;
    }

    clearCallRetry(id);
    displayRemote(id, stream);
  });

  call.on("close", () => {
    if (
      !isCurrentSession(currentSession) ||
      calls.get(id) !== call
    ) {
      return;
    }

    calls.delete(id);
    remoteStreams.delete(id);
    removeCard(id);
    scheduleCallRetry(id, currentSession);
  });

  call.on("error", error => {
    console.error("Erro na chamada com", id, error);

    if (
      !isCurrentSession(currentSession) ||
      calls.get(id) !== call
    ) {
      return;
    }

    calls.delete(id);
    remoteStreams.delete(id);
    removeCard(id);
    scheduleCallRetry(id, currentSession);
  });
}

function connectTo(id) {
  if (
    !peer ||
    !peerReady ||
    !peer.open ||
    !joined ||
    id === myPeerId ||
    !members.has(id)
  ) {
    return;
  }

  clearCallRetry(id, false);

  const existingCall = calls.get(id);

  if (existingCall) {
    if (
      !localStream ||
      callsWithScreenStream.has(existingCall)
    ) {
      return;
    }

    calls.delete(id);
    remoteStreams.delete(id);
    removeCard(id);

    try {
      existingCall.close();
    } catch (error) {
      console.warn(error);
    }
  }

  const streamToSend = localStream || voiceStream;

  if (!streamToSend) {
    console.warn(
      "Fluxo de áudio ainda não está disponível."
    );
    return;
  }

  try {
    const call = peer.call(id, streamToSend);

    if (!call) {
      scheduleCallRetry(id, sessionId);
      return;
    }

    const currentSession = sessionId;

    calls.set(id, call);
    outgoingCalls.add(call);

    if (localStream) {
      callsWithScreenStream.add(call);
    }

    configureCall(id, call, currentSession);

  } catch (error) {
    console.error(
      "Não foi possível iniciar chamada com",
      id,
      error
    );

    scheduleCallRetry(id, sessionId);
  }
}

function handleIncomingCalls(currentPeer) {
  currentPeer.on("call", call => {
    const currentSession = sessionId;

    if (
      currentPeer !== peer ||
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !joined ||
      !members.has(call.peer)
    ) {
      call.close();
      return;
    }

    const remoteId = call.peer;
    const existingCall = calls.get(remoteId);

    if (existingCall) {
      if (outgoingCalls.has(existingCall)) {
        if (
          String(myPeerId).localeCompare(String(remoteId)) < 0
        ) {
          console.warn(
            "Chamada duplicada rejeitada:",
            remoteId
          );

          call.close();
          return;
        }

        calls.delete(remoteId);
        remoteStreams.delete(remoteId);
        removeCard(remoteId);

        try {
          existingCall.close();
        } catch (error) {
          console.warn(error);
        }

      } else {
        console.warn(
          "Chamada recebida duplicada rejeitada:",
          remoteId
        );

        call.close();
        return;
      }
    }

    calls.set(remoteId, call);

    configureCall(remoteId, call, currentSession);

    try {
      const streamToSend = localStream || voiceStream;

      if (streamToSend) {
        clearCallRetry(remoteId, false);

        if (localStream) {
          callsWithScreenStream.add(call);
        }

        call.answer(streamToSend);

      } else {
        console.warn(
          "Sem áudio local disponível para responder."
        );

        call.close();
      }

    } catch (error) {
      console.error(
        "Não foi possível atender a chamada:",
        error
      );

      if (calls.get(remoteId) === call) {
        calls.delete(remoteId);
      }

      call.close();
      scheduleCallRetry(remoteId, currentSession);
    }
  });
}

// =====================================================
// SERVIDOR PEERJS
// =====================================================

function createPeerOptions() {
  const serverUrl = new URL(CONFIG.PEER_SERVER_URL);

  return {
    host: serverUrl.hostname,

    port: serverUrl.port
      ? Number(serverUrl.port)
      : serverUrl.protocol === "https:"
        ? 443
        : 80,

    path: "/peerjs",

    secure: serverUrl.protocol === "https:",

    config: {
      iceServers: CONFIG.ICE_SERVERS
    }
  };
}

function schedulePeerReconnect(currentSession) {
  if (
    !isCurrentSession(currentSession) ||
    manualLeave ||
    peerReconnectTimer
  ) {
    return;
  }

  const delay = Math.min(
    2000 * Math.pow(2, peerReconnectAttempts),
    20000
  );

  peerReconnectAttempts++;

  console.warn(
    `Tentando recuperar PeerJS em ${delay / 1000} segundos.`
  );

  setConnection(
    false,
    "Recuperando conexão de áudio..."
  );

  peerReconnectTimer = setTimeout(() => {
    peerReconnectTimer = null;

    if (
      !isCurrentSession(currentSession) ||
      manualLeave
    ) {
      return;
    }

    if (!peer) {
      createPeer(currentSession);
      return;
    }

    if (peer.disconnected) {
      try {
        peer.reconnect();
      } catch (error) {
        console.error(
          "Falha ao reconectar PeerJS:",
          error
        );
      }
    } else if (!peerReady) {
      restartPeer(currentSession);
      return;
    }

    clearTimeout(peerFallbackTimer);

    peerFallbackTimer = setTimeout(() => {
      peerFallbackTimer = null;

      if (
        isCurrentSession(currentSession) &&
        !manualLeave &&
        peer &&
        !peerReady
      ) {
        console.warn(
          "PeerJS não recuperou. Reiniciando conexão."
        );

        restartPeer(currentSession);
      }
    }, 10000);

  }, delay);
}

function restartPeer(currentSession) {
  if (
    !isCurrentSession(currentSession) ||
    manualLeave
  ) {
    return;
  }

  clearTimeout(peerFallbackTimer);
  peerFallbackTimer = null;

  const oldPeer = peer;

  peer = null;
  peerReady = false;

  closeAllCalls();

  closeRoomSocket(
    "Conexão PeerJS sendo reiniciada."
  );

  joined = false;
  members.clear();

  updateCount();

  if (oldPeer) {
    try {
      oldPeer.destroy();
    } catch (error) {
      console.warn(error);
    }
  }

  createPeer(currentSession);
}

function createPeer(currentSession) {
  if (
    !isCurrentSession(currentSession) ||
    manualLeave
  ) {
    return;
  }

  if (peer) {
    console.warn(
      "Já existe uma instância PeerJS. Reinício ignorado."
    );
    return;
  }

  let newPeer;

  try {
    newPeer = new Peer(
      undefined,
      createPeerOptions()
    );

  } catch (error) {
    console.error(
      "Não foi possível criar PeerJS:",
      error
    );

    schedulePeerReconnect(currentSession);
    return;
  }

  peer = newPeer;
  peerReady = false;

  handleIncomingCalls(newPeer);

  newPeer.on("open", async id => {
    if (
      newPeer !== peer ||
      !isCurrentSession(currentSession) ||
      manualLeave
    ) {
      return;
    }

    const wasInitialized = peerInitialized;
    const previousPeerId = myPeerId;

    const peerIdChanged =
      !!previousPeerId && previousPeerId !== id;

    myPeerId = id;

    peerReady = true;
    peerInitialized = true;

    peerReconnectAttempts = 0;

    clearTimeout(peerReconnectTimer);
    clearTimeout(peerFallbackTimer);

    peerReconnectTimer = null;
    peerFallbackTimer = null;

    console.log("PeerJS conectado:", id);

    if (peerIdChanged) {
      console.warn(
        "ID PeerJS alterado. Atualizando registro na sala."
      );

      closeRoomSocket("ID PeerJS alterado.");

      joined = false;

      closeAllCalls();
      members.clear();

      updateCount();
    }

    try {
      if (!voiceStream || !micStream) {
        await startVoiceAudio();
      }

      if (
        !isCurrentSession(currentSession) ||
        newPeer !== peer ||
        manualLeave
      ) {
        return;
      }

      if (
        !wasInitialized ||
        !roomSocket ||
        peerIdChanged ||
        !joined
      ) {
        await connectRoomSocket(
          activeRoomName,
          currentSession
        );

      } else {
        members.forEach(memberId => {
          connectTo(memberId);
        });

        setConnection(true, "Conectado à sala");
      }

      if (!isCurrentSession(currentSession)) return;

      joining = false;

      $("joinBtn").disabled = true;
      $("leaveBtn").disabled = false;

    } catch (error) {
      console.error(
        "Erro ao preparar conexão:",
        error
      );

      if (
        !isCurrentSession(currentSession) ||
        manualLeave
      ) {
        return;
      }

      if (!wasInitialized) {
        alert(
          "Não foi possível conectar com o áudio de voz.\n\n" +
          error.message
        );

        leaveRoom();

      } else {
        scheduleRoomReconnect(currentSession);
      }
    }
  });

  newPeer.on("disconnected", () => {
    if (
      newPeer !== peer ||
      !isCurrentSession(currentSession) ||
      manualLeave
    ) {
      return;
    }

    peerReady = false;

    console.warn("PeerJS desconectado.");

    closeAllCalls();

    schedulePeerReconnect(currentSession);
  });

  newPeer.on("error", error => {
    if (
      newPeer !== peer ||
      !isCurrentSession(currentSession) ||
      manualLeave
    ) {
      return;
    }

    console.error("Erro PeerJS:", error);

    if (
      error.type === "network" ||
      error.type === "server-error" ||
      error.type === "socket-error" ||
      error.type === "socket-closed"
    ) {
      peerReady = false;

      closeAllCalls();

      schedulePeerReconnect(currentSession);

    } else if (error.type === "peer-unavailable") {
      console.warn(
        "O outro piloto não está disponível."
      );

      const unavailablePeerId = [...members].find(id =>
        error.message && error.message.includes(id)
      );

      if (unavailablePeerId) {
        scheduleCallRetry(unavailablePeerId, currentSession);
      }

    } else {
      setConnection(false, "Erro PeerJS");
    }
  });

  newPeer.on("close", () => {
    if (
      newPeer !== peer ||
      !isCurrentSession(currentSession) ||
      manualLeave
    ) {
      return;
    }

    peerReady = false;

    schedulePeerReconnect(currentSession);
  });
}

// =====================================================
// SERVIDOR DE SALAS
// =====================================================

function scheduleRoomReconnect(currentSession) {
  if (
    !isCurrentSession(currentSession) ||
    manualLeave ||
    roomReconnectBlocked ||
    !peerReady ||
    roomReconnectTimer ||
    joined ||
    roomConnecting
  ) {
    return;
  }

  const delay = Math.min(
    1500 * Math.pow(2, roomReconnectAttempts),
    20000
  );

  roomReconnectAttempts++;

  console.warn(
    `Tentando recuperar sala em ${delay / 1000} segundos.`
  );

  setConnection(
    false,
    "Reconectando à sala..."
  );

  roomReconnectTimer = setTimeout(async () => {
    roomReconnectTimer = null;

    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      roomReconnectBlocked ||
      !peerReady ||
      joined ||
      roomConnecting
    ) {
      return;
    }

    try {
      await connectRoomSocket(
        activeRoomName,
        currentSession
      );

    } catch (error) {
      console.warn(
        "Reconexão da sala falhou:",
        error
      );

      scheduleRoomReconnect(currentSession);
    }

  }, delay);
}

function connectRoomSocket(roomName, currentSession) {
  return new Promise((resolve, reject) => {
    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !peerReady
    ) {
      reject(new Error("Sessão não está pronta."));
      return;
    }

    if (roomConnecting) {
      reject(
        new Error(
          "Já existe uma conexão com a sala em andamento."
        )
      );
      return;
    }

    closeRoomSocket();

    roomConnecting = true;

    let socket;

    try {
      socket = new WebSocket(CONFIG.ROOMS_SERVER_URL);

    } catch (error) {
      roomConnecting = false;
      reject(error);
      return;
    }

    roomSocket = socket;

    const attempt = {
      socket,
      settled: false,
      timeout: null,
      reject
    };

    roomConnectionAttempt = attempt;

    function finishSuccess() {
      if (attempt.settled) return;

      attempt.settled = true;

      clearTimeout(attempt.timeout);

      roomConnecting = false;

      if (roomConnectionAttempt === attempt) {
        roomConnectionAttempt = null;
      }

      resolve();
    }

    function finishError(error) {
      if (attempt.settled) return;

      attempt.settled = true;

      clearTimeout(attempt.timeout);

      roomConnecting = false;

      if (roomConnectionAttempt === attempt) {
        roomConnectionAttempt = null;
      }

      reject(error);
    }

    attempt.timeout = setTimeout(() => {
      if (attempt.settled) return;

      finishError(
        new Error(
          "Tempo esgotado ao conectar à sala."
        )
      );

      try {
        socket.close();
      } catch (error) {
        console.warn(error);
      }

    }, 15000);

    socket.onopen = () => {
      if (
        socket !== roomSocket ||
        !isCurrentSession(currentSession) ||
        manualLeave
      ) {
        socket.close();
        return;
      }

      try {
        socket.send(JSON.stringify({
          type: "join",
          room: roomName,
          peerId: myPeerId
        }));

      } catch (error) {
        finishError(error);
        socket.close();
      }
    };

    socket.onmessage = event => {
      if (
        socket !== roomSocket ||
        !isCurrentSession(currentSession)
      ) {
        return;
      }

      let data;

      try {
        data = JSON.parse(event.data);

      } catch (error) {
        console.error(
          "Mensagem inválida do servidor:",
          error
        );
        return;
      }

      if (data.type === "joined") {
        joined = true;
        roomConnecting = false;
        roomReconnectBlocked = false;

        roomReconnectAttempts = 0;

        members.clear();

        (data.members || []).forEach(id => {
          if (id !== myPeerId) {
            members.add(id);
          }
        });

        updateCount();

        setConnection(true, "Conectado à sala");

        members.forEach(id => {
          connectTo(id);
        });

        finishSuccess();

        joining = false;

        $("joinBtn").disabled = true;
        $("leaveBtn").disabled = false;

        console.log("Conectado à sala:", roomName);
      }

      if (data.type === "peer-joined") {
        if (
          data.peerId &&
          data.peerId !== myPeerId
        ) {
          members.add(data.peerId);

          updateCount();

          connectTo(data.peerId);
        }
      }

      if (data.type === "peer-left") {
        members.delete(data.peerId);
        clearCallRetry(data.peerId);

        removeRemote(data.peerId);

        updateCount();
      }

      if (data.type === "error") {
        console.error(
          "Erro informado pelo servidor:",
          data.message
        );

        roomReconnectBlocked = true;

        setConnection(false, data.message);

        finishError(new Error(data.message));

        socket.close();
      }
    };

    socket.onerror = () => {
      if (socket !== roomSocket) return;

      finishError(
        new Error(
          "Falha na conexão com o servidor de salas."
        )
      );
    };

    socket.onclose = () => {
      if (socket !== roomSocket) return;

      roomSocket = null;

      const wasJoined = joined;

      joined = false;

      if (!attempt.settled) {
        finishError(
          new Error(
            "A conexão com o servidor de salas foi encerrada."
          )
        );
      }

      roomConnecting = false;

      closeAllCalls();

      members.clear();

      updateCount();

      if (
        isCurrentSession(currentSession) &&
        !manualLeave
      ) {
        setConnection(
          false,
          "Conexão com a sala perdida"
        );

        if (
          peerReady &&
          !roomReconnectBlocked
        ) {
          scheduleRoomReconnect(currentSession);
        }
      }

      if (wasJoined) {
        console.warn(
          "Conexão com a sala encerrada."
        );
      }
    };
  });
}

// =====================================================
// ENTRAR NA SALA
// =====================================================

async function joinRoom() {
  if (joining || joined) {
    console.warn(
      "Já existe uma tentativa ou conexão ativa."
    );
    return;
  }

  const roomName = $("roomName")
    .value
    .trim()
    .toLowerCase();

  if (!roomName) {
    alert("Digite o nome da sala.");
    return;
  }

  if (!/^[a-z0-9_-]{3,32}$/.test(roomName)) {
    alert(
      "O nome da sala deve ter de 3 a 32 caracteres, " +
      "usando apenas letras, números, hífen ou sublinhado."
    );
    return;
  }

  sessionId++;

  const currentSession = sessionId;

  clearReconnectTimers();
  clearAllCallRetries();

  closeRoomSocket(
    "Nova tentativa de entrada na sala."
  );

  joining = true;
  joined = false;
  manualLeave = false;
  roomReconnectBlocked = false;

  peerInitialized = false;
  peerReady = false;

  activeRoomName = roomName;

  roomReconnectAttempts = 0;
  peerReconnectAttempts = 0;

  $("joinBtn").disabled = true;
  $("leaveBtn").disabled = false;

  setConnection(false, "Conectando...");

  try {
    if (peer) {
      const oldPeer = peer;
      peer = null;

      try {
        oldPeer.destroy();
      } catch (error) {
        console.warn(error);
      }
    }

    createPeer(currentSession);

  } catch (error) {
    console.error(
      "Erro ao iniciar conexão:",
      error
    );

    alert(error.message);

    leaveRoom();
  }
}

// =====================================================
// COMPARTILHAMENTO DE TELA
// =====================================================

async function startSharing() {
  if (!joined || !peer || !peerReady) {
    alert("Entre em uma sala antes de transmitir.");
    return;
  }

  if (localStream) {
    alert("Você já está compartilhando sua tela.");
    return;
  }

  const currentSession = sessionId;

  try {
    if (
      !audioContext ||
      !audioDestination ||
      !voiceStream
    ) {
      await startVoiceAudio();
    }

    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !joined
    ) {
      return;
    }

    if (!audioContext || !audioDestination) {
      throw new Error(
        "O sistema de áudio ainda não está disponível."
      );
    }

    const sourceId = $("sourceSelect").value;

    if (!sourceId) {
      alert("Selecione uma janela ou tela.");
      return;
    }

    await window.flightAPI.selectSource(sourceId);

    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !joined
    ) {
      return;
    }

    const fps = Number($("fpsSelect").value);

    const newDisplayStream =
      await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: {
            ideal: CONFIG.WIDTH,
            max: CONFIG.WIDTH
          },
          height: {
            ideal: CONFIG.HEIGHT,
            max: CONFIG.HEIGHT
          },
          frameRate: {
            ideal: fps,
            max: fps
          }
        },
        audio: true
      });

    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !joined
    ) {
      newDisplayStream.getTracks().forEach(track => track.stop());
      return;
    }

    displayStream = newDisplayStream;

    const videoTrack =
      displayStream.getVideoTracks()[0];

    if (!videoTrack) {
      throw new Error(
        "Não foi possível capturar o vídeo da tela."
      );
    }

    await videoTrack.applyConstraints({
      width: {
        ideal: CONFIG.WIDTH,
        max: CONFIG.WIDTH
      },
      height: {
        ideal: CONFIG.HEIGHT,
        max: CONFIG.HEIGHT
      },
      frameRate: {
        ideal: fps,
        max: fps
      }
    }).catch(console.warn);

    if (
      !isCurrentSession(currentSession) ||
      manualLeave ||
      !joined
    ) {
      stopSharing(false);
      return;
    }

    videoTrack.onended = () => {
      stopSharing();
    };

    const systemTracks =
      displayStream.getAudioTracks();

    systemAudioGain = null;
    systemAudioNode = null;

    if (systemTracks.length > 0) {
      const systemAudio =
        new MediaStream(systemTracks);

      systemAudioNode =
        audioContext.createMediaStreamSource(systemAudio);

      systemAudioGain =
        audioContext.createGain();

      systemAudioGain.gain.value =
        systemAudioVolume;

      systemAudioNode.connect(systemAudioGain);
      systemAudioGain.connect(audioDestination);
    }

    localStream = new MediaStream([
      ...displayStream.getVideoTracks(),
      ...audioDestination.stream.getAudioTracks()
    ]);

    createCard(
      myPeerId,
      "Você",
      localStream,
      true
    );

    members.forEach(id => {
      connectTo(id);
    });

    $("shareBtn").disabled = true;
    $("stopBtn").disabled = false;

    if (systemVolumeSlider) {
      systemVolumeSlider.disabled =
        systemTracks.length === 0;
    }

    if (systemTracks.length === 0) {
      console.warn(
        "A tela compartilhada não forneceu áudio."
      );
    }

    updateAudioButtons();

  } catch (error) {
    console.error(error);

    if (isCurrentSession(currentSession)) {
      alert(
        "Não foi possível iniciar a transmissão: " +
        error.message
      );
    }

    stopSharing(true);
  }
}

// =====================================================
// MICROFONE
// =====================================================

function toggleMic() {
  if (
    !micStream ||
    !micGain ||
    !audioContext
  ) {
    alert(
      "Entre em uma sala para ativar o microfone."
    );
    return;
  }

  micEnabled = !micEnabled;

  micGain.gain.setTargetAtTime(
    micEnabled ? micVolume : 0,
    audioContext.currentTime,
    0.03
  );

  updateAudioButtons();
}

// =====================================================
// PARAR COMPARTILHAMENTO
// =====================================================

function stopSharing(reconnect = true) {
  const wasSharing =
    !!localStream || !!displayStream;

  if (wasSharing) {
    for (const [id, call] of calls) {
      calls.delete(id);

      remoteStreams.delete(id);
      removeCard(id);

      try {
        call.close();
      } catch (error) {
        console.warn(error);
      }
    }
  }

  if (systemAudioNode) {
    try {
      systemAudioNode.disconnect();
    } catch (error) {
      console.warn(error);
    }

    systemAudioNode = null;
  }

  if (systemAudioGain) {
    try {
      systemAudioGain.disconnect();
    } catch (error) {
      console.warn(error);
    }

    systemAudioGain = null;
  }

  if (displayStream) {
    displayStream.getTracks().forEach(track => {
      track.stop();
    });

    displayStream = null;
  }

  localStream = null;

  removeCard(myPeerId);

  $("shareBtn").disabled = false;
  $("stopBtn").disabled = true;

  if (systemVolumeSlider) {
    systemVolumeSlider.disabled = true;
  }

  updateAudioButtons();

  if (
    wasSharing &&
    reconnect &&
    joined &&
    peer &&
    peerReady
  ) {
    members.forEach(id => {
      connectTo(id);
    });
  }
}

// =====================================================
// SAIR DA SALA
// =====================================================

function leaveRoom() {
  sessionId++;

  manualLeave = true;
  joining = false;
  joined = false;

  peerReady = false;
  peerInitialized = false;

  roomReconnectBlocked = true;

  clearReconnectTimers();
  clearAllCallRetries();

  closeRoomSocket("Piloto saiu da sala.");

  stopSharing(false);

  closeAllCalls();

  const oldPeer = peer;
  peer = null;

  if (oldPeer) {
    try {
      oldPeer.destroy();
    } catch (error) {
      console.warn(error);
    }
  }

  stopVoiceAudio();

  members.clear();
  calls.clear();
  remoteStreams.clear();

  [...cards.keys()].forEach(removeCard);

  myPeerId = null;
  activeRoomName = "";

  micEnabled = true;

  $("joinBtn").disabled = false;
  $("leaveBtn").disabled = true;
  $("shareBtn").disabled = false;
  $("stopBtn").disabled = true;

  if (systemVolumeSlider) {
    systemVolumeSlider.disabled = true;
  }

  updateAudioButtons();

  setConnection(false, "Desconectado");

  updateCount();

  console.log("Sessão encerrada.");
}

// =====================================================
// INICIALIZAÇÃO
// =====================================================

createMicVolumeControl();
createSystemAudioVolumeControl();

$("joinBtn").addEventListener("click", joinRoom);
$("leaveBtn").addEventListener("click", leaveRoom);
$("shareBtn").addEventListener("click", startSharing);
$("stopBtn").addEventListener("click", stopSharing);
$("micBtn").addEventListener("click", toggleMic);

window.addEventListener("beforeunload", leaveRoom);

loadSources().catch(console.error);
loadMicrophones();

updateCount();