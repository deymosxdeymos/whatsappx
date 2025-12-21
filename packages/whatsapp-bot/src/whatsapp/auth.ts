/**
 * WhatsApp authentication handler
 */

import {
  makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  WASocket,
  ConnectionState,
  Browsers,
  WAMessageContent,
  WAMessageKey,
  makeCacheableSignalKeyStore,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import P from "pino";

export interface AuthCallbacks {
  onConnected: (botJid: string) => void;
  onDisconnected: (reason: string, shouldReconnect: boolean) => void;
  onQRCode: (qr: string) => void;
}

export interface AuthOptions {
  getMessage?: (key: WAMessageKey) => Promise<WAMessageContent | undefined>;
  syncFullHistory?: boolean;
  phoneNumber?: string;
}

export async function createAuthenticatedSocket(
  sessionPath: string,
  callbacks: AuthCallbacks,
  options: AuthOptions = {},
): Promise<WASocket> {
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

  let version: [number, number, number];
  try {
    const { version: v } = await fetchLatestBaileysVersion();
    version = v;
  } catch {
    version = [2, 3000, 1015901307];
  }

  const logLevel = process.env.WHATSAPP_LOG_LEVEL ?? "silent";
  const logger = P({ level: logLevel });
  const normalizedPhoneNumber = options.phoneNumber?.replace(/\D/g, "");
  const usePairingCode = !!normalizedPhoneNumber && !state.creds.registered;
  let pairingCodeRequested = false;

  const socket = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    browser: ["Windows", "Chrome", "Chrome 114.0.5735.198"],
    syncFullHistory: options.syncFullHistory ?? true,
    getMessage: options.getMessage,
    connectTimeoutMs: 120_000,
    keepAliveIntervalMs: 30_000,
    markOnlineOnConnect: false,
  });

  if (options.phoneNumber && !normalizedPhoneNumber) {
    console.warn(
      "WHATSAPP_PHONE_NUMBER has no digits; falling back to QR pairing.",
    );
  }

  const requestPairingCode = async () => {
    if (!normalizedPhoneNumber || pairingCodeRequested) return;
    pairingCodeRequested = true;

    try {
      const code = await socket.requestPairingCode(normalizedPhoneNumber);
      console.log("\n========================================");
      console.log("PAIRING CODE:", code);
      console.log("========================================");
      console.log(
        "Enter this code in WhatsApp > Linked Devices > Link with phone number",
      );
      console.log("");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to get pairing code:", message);
      pairingCodeRequested = false;
    }
  };

  socket.ev.on("connection.update", (update: Partial<ConnectionState>) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (usePairingCode) {
        requestPairingCode();
      } else {
        callbacks.onQRCode(qr);
      }
    }

    if (connection === "close") {
      if (logLevel !== "silent" && lastDisconnect?.error) {
        console.error("Disconnect error details:", lastDisconnect.error);
      }
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const statusLabel =
        statusCode !== undefined
          ? DisconnectReason[statusCode] ?? String(statusCode)
          : "unknown";

      if (usePairingCode) {
        pairingCodeRequested = false;
      }

      if (statusCode === DisconnectReason.badSession) {
        callbacks.onDisconnected(
          `Bad session (${statusLabel}). Delete session folder and restart.`,
          false,
        );
        return;
      }

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (statusCode === DisconnectReason.loggedOut) {
        callbacks.onDisconnected(
          "Logged out. Delete session folder and restart.",
          false,
        );
      } else {
        const errorMessage = (lastDisconnect?.error as Error)?.message;
        callbacks.onDisconnected(
          `Connection closed (${statusLabel}): ${errorMessage ?? "Unknown error"}`,
          shouldReconnect,
        );
      }
    }

    if (connection === "open") {
      const rawId = socket.user?.id || "unknown@s.whatsapp.net";
      let botJid = rawId;
      if (rawId.includes(":")) {
        botJid = `${rawId.split(":")[0]}@s.whatsapp.net`;
      }
      callbacks.onConnected(botJid);
    }
  });

  socket.ev.on("creds.update", saveCreds);

  return socket;
}
