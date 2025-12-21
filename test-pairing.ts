import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import P from "pino";

async function testPairing() {
  const { state, saveCreds } = await useMultiFileAuthState("./test-session");

  let version: [number, number, number];
  try {
    const { version: v } = await fetchLatestBaileysVersion();
    version = v;
  } catch {
    version = [2, 3000, 1015901307];
  }

  const logger = P({ level: "info" });
  const phoneNumber = "6282279161729";

  console.log("Creating socket with browser config...");
  const socket = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: state.keys,
    },
    logger,
    printQRInTerminal: false,
    browser: ["Windows", "Chrome", "Chrome 114.0.5735.198"],
    connectTimeoutMs: 120_000,
    keepAliveIntervalMs: 30_000,
    markOnlineOnConnect: false,
  });

  let connectionCount = 0;

  socket.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;
    console.log("Connection update:", { connection, connectionCount });

    if (qr) {
      console.log("QR Code received (should not happen in pairing mode)");
    }

    if (connection === "close") {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      console.log("Connection closed:", { statusCode, connectionCount });

      if (statusCode !== DisconnectReason.loggedOut && connectionCount < 5) {
        connectionCount++;
        console.log("Reconnecting...");
        setTimeout(() => testPairing(), 3000);
      } else {
        console.log("Giving up on reconnection");
        process.exit(1);
      }
    }

    if (connection === "open") {
      console.log("Connection opened!");
      if (!state.creds.registered) {
        console.log("Requesting pairing code...");
        socket
          .requestPairingCode(phoneNumber.replace(/\D/g, ""))
          .then((code) => {
            console.log("PAIRING CODE:", code);
          })
          .catch((e) => {
            console.error("Failed to get pairing code:", e);
          });
      }
    }
  });

  socket.ev.on("creds.update", saveCreds);

  // Wait a bit before requesting pairing code
  if (!state.creds.registered) {
    setTimeout(async () => {
      try {
        console.log("Attempting to request pairing code...");
        const code = await socket.requestPairingCode(
          phoneNumber.replace(/\D/g, ""),
        );
        console.log("PAIRING CODE:", code);
      } catch (e: any) {
        console.error("Failed to get pairing code:", e.message);
      }
    }, 5000);
  }
}

testPairing().catch(console.error);
