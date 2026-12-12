import "dotenv/config";

import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { spawn } from "child_process";

import Groq from "groq-sdk";
import multer from "multer";
import mammoth from "mammoth";
import http from "http";
import os from "os";
import { nanoid } from "nanoid";
import { Server as SocketIOServer } from "socket.io";
import webpush from "web-push";
import { registerOpportunitiesRoutes } from "./opportunities.js";
import { registerUniversityFeedRoutes } from "./university-feed.js";

/*
=========================================================
CRASH SAFETY NET
=========================================================
Without these, a single bad request could take the ENTIRE
server down for every user at once - not just fail that one
request. A file parsing or AI library can occasionally reject
or throw asynchronously from deep inside its own internals,
outside the call that is actually awaited and try/caught in
the route below. Node treats an uncaught exception or an
unhandled promise rejection anywhere in the process as fatal
by default and exits - which looks like "the server crashed"
from outside, even though only one request was ever a problem.

These two handlers turn that from "the whole app goes down"
into "log it and keep serving everyone else". This is a
safety net, not a fix for the underlying bug - if something
keeps hitting this, the console output tells you what/where.
*/

process.on(
    "uncaughtException",
    (error) => {

        console.error(
            "UNCAUGHT EXCEPTION (server stayed up):",
            error
        );
    }
);

process.on(
    "unhandledRejection",
    (reason) => {

        console.error(
            "UNHANDLED PROMISE REJECTION (server stayed up):",
            reason
        );
    }
);



/*
=========================================================
HIGHERSPACE CONNECT
MAIN SERVER
=========================================================
*/

const app = express();

// Explicitly allow this site (and only this site) to use the camera
// and microphone, so nothing in the response can make browsers treat
// them as policy-blocked for calls.
app.use((req, res, next) => {
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(self)");
    next();
});

// Wrap the Express app in a raw HTTP server so Socket.io (used by the
// chat feature below) can attach to the same server and port.
const server = http.createServer(app);

const io = new SocketIOServer(server, {
    maxHttpBufferSize: 25 * 1024 * 1024 // allow larger payloads for chat previews
});

const PORT =
    Number(process.env.PORT) || 3000;

const UPDATE_INTERVAL =
    Number(
        process.env.UPDATE_INTERVAL_MINUTES || 120
    );


/*
=========================================================
GROQ AI
=========================================================
*/

const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY
});

const GROQ_MODEL =
    process.env.GROQ_MODEL ||
    "openai/gpt-oss-120b";


/*
=========================================================
PATHS
=========================================================
*/

const __filename =
    fileURLToPath(import.meta.url);

const __dirname =
    path.dirname(__filename);

const publicFolder =
    path.join(
        __dirname,
        "public"
    );

// Set DATA_DIR to a folder that survives deploys (on Render: the mount
// path of a persistent Disk) to keep accounts, chats and uploads.
const persistentDir =
    (process.env.DATA_DIR || "").trim();

const dataFolder =
    path.join(
        __dirname,
        "data"
    );

// account files, and chat stores and uploads
const userDataFolder =
    persistentDir || dataFolder;

const storeFolder =
    persistentDir || os.tmpdir();

if (persistentDir) {
    fs.mkdirSync(persistentDir, { recursive: true });
} else {
    console.warn("DATA_DIR is not set: accounts, chats and uploads will be lost on redeploy.");
}

const articlesFile =
    path.join(
        dataFolder,
        "articles.json"
    );

// NOTE: On Vercel (and most serverless platforms) the deployed project
// files, including everything under "public/", are read-only at runtime.
// The only writable location is the OS temp directory. Files written here
// are NOT persistent - they can disappear whenever the serverless
// instance recycles. This unblocks the crash; for uploads that need to
// survive across requests/deploys, switch to a persistent store like
// Vercel Blob, S3, or Cloudinary instead.
const chatUploadsFolder =
    path.join(
        storeFolder,
        "uploads"
    );

// Best-effort phone → name lookup, so a returning visitor who forgets
// which name they used can look it up by the phone number they signed
// in with. Stored under the project's own "data" folder (same place as
// articles.json) rather than the OS temp dir: on Render, temp-dir files
// can be cleared far more aggressively than the app's own working
// directory, which is what was making created accounts disappear. This
// still isn't bulletproof - a redeploy on Render replaces the whole
// filesystem unless a persistent Disk is attached to the service - but
// it survives ordinary restarts, crashes, and idling, which a plain
// os.tmpdir() file does not reliably do.
const usersRegistryFile =
    path.join(
        userDataFolder,
        "site-chat-users.json"
    );

function readUsersRegistry() {

    try {

        if (!fs.existsSync(usersRegistryFile)) return {};

        const raw = fs.readFileSync(usersRegistryFile, "utf8");

        if (!raw.trim()) return {};

        const data = JSON.parse(raw);

        return (data && typeof data === "object") ? data : {};

    } catch (error) {

        console.error("Unable to read users registry:", error.message);
        return {};
    }
}

function writeUsersRegistry(registry) {

    try {

        fs.mkdirSync(
            dataFolder,
            { recursive: true }
        );

        fs.writeFileSync(
            usersRegistryFile,
            JSON.stringify(registry, null, 2),
            "utf8"
        );

    } catch (error) {

        console.error("Unable to write users registry:", error.message);
    }
}

function rememberUserPhone(name, phone) {

    if (!phone) return;

    const phoneKey = normalizeKenyanPhone(phone);

    if (!phoneKey) return;

    const registry = readUsersRegistry();

    registry[phoneKey] = { name, updatedAt: Date.now() };

    writeUsersRegistry(registry);
}

function lookupNameByPhone(phone) {

    const phoneKey = normalizeKenyanPhone(phone);

    if (!phoneKey) return null;

    const registry = readUsersRegistry();
    const entry = registry[phoneKey];

    return entry ? entry.name : null;
}

function deleteUserAccount(phone) {

    const phoneKey = normalizeKenyanPhone(phone);

    if (!phoneKey) return false;

    const registry = readUsersRegistry();

    if (!registry[phoneKey]) return false;

    delete registry[phoneKey];
    writeUsersRegistry(registry);

    return true;
}

// server-side check too - never trust the client alone. Only Safaricom
// and Airtel Kenya mobile numbers are accepted, keyed off the national
// destination codes assigned to those two carriers by the
// Communications Authority of Kenya. A valid number is 9 digits after
// the leading 0 (or after the +254 / 254 country code), and those 9
// digits must start with one of the prefixes below.
const SAFARICOM_PREFIXES = [
    "110", "111", "112", "113", "114", "115", "116", "117", "118", "119",
    "140", "141", "142", "143", "180", "181", "182",
    "700", "701", "702", "703", "704", "705", "706", "707", "708", "709",
    "710", "711", "712", "713", "714", "715", "716", "717", "718", "719",
    "720", "721", "722", "723", "724", "725", "726", "727", "728", "729",
    "740", "741", "742", "743", "745", "746", "748",
    "757", "758", "759", "768", "769",
    "790", "791", "792", "793", "794", "795", "796", "797", "798", "799"
];

const AIRTEL_PREFIXES = [
    "100", "101", "102", "103", "104", "105", "106", "107", "108",
    "730", "731", "732", "733", "734", "735", "736", "737", "738", "739",
    "750", "751", "752", "753", "754", "755", "756",
    "780", "781", "782", "783", "784", "785", "786", "787", "788", "789"
];

const KENYAN_MOBILE_PREFIXES = new Set([...SAFARICOM_PREFIXES, ...AIRTEL_PREFIXES]);

// Strips spaces/dashes/parens and any of the country-code forms
// (+254, 254, or a leading 0) down to the bare 9-digit national
// number, e.g. "+254 722 123 456" / "0722-123-456" -> "722123456".
// Returns null if what's left isn't 9 digits.
function toNationalDigits(value) {

    const cleaned = String(value || "").replace(/[\s\-().]/g, "");

    let digits = null;

    if (cleaned.startsWith("+254")) {
        digits = cleaned.slice(4);
    } else if (cleaned.startsWith("254")) {
        digits = cleaned.slice(3);
    } else if (cleaned.startsWith("0")) {
        digits = cleaned.slice(1);
    } else {
        digits = cleaned;
    }

    if (!/^\d{9}$/.test(digits)) return null;

    return digits;
}

// Validates that a phone number is a Kenyan Safaricom or Airtel mobile
// number. Returns the carrier ("safaricom" | "airtel") or null.
function kenyanMobileCarrier(value) {

    const digits = toNationalDigits(value);

    if (!digits) return null;

    const prefix = digits.slice(0, 3);

    if (SAFARICOM_PREFIXES.includes(prefix)) return "safaricom";
    if (AIRTEL_PREFIXES.includes(prefix)) return "airtel";

    return null;
}

function isValidKenyanMobile(value) {
    return kenyanMobileCarrier(value) !== null;
}

// Canonical registry key for a phone number: national digits with a
// single leading 0, e.g. "0722123456". Returns null if invalid.
function normalizeKenyanPhone(value) {

    const digits = toNationalDigits(value);

    if (!digits) return null;

    return "0" + digits;
}

/*
=========================================================
TWO-STEP VERIFICATION (PIN LOCK)
=========================================================
A 6-digit PIN, additional to the phone+name login, stored as
"<salt>:<hash>" on the account entry in the users registry (see
account.pin below) - never the raw digits. Modeled on WhatsApp's
own two-step verification: once it's turned on, joining with the
right phone+name isn't enough on its own, the PIN has to be
entered too (see "join-verify-pin" in the connection handler).
*/

function isValidPin(pin) {
    return typeof pin === "string" && /^\d{6}$/.test(pin);
}

function hashPin(pin) {

    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(String(pin), salt, 64).toString("hex");

    return `${salt}:${hash}`;
}

function verifyPinHash(pin, stored) {

    if (typeof stored !== "string" || !stored.includes(":")) return false;

    const [salt, hash] = stored.split(":");

    let check;
    try {
        check = crypto.scryptSync(String(pin), salt, 64).toString("hex");
    } catch (error) {
        return false;
    }

    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(check, "hex");

    if (a.length !== b.length) return false;

    return crypto.timingSafeEqual(a, b);
}


/*
=========================================================
FINGERPRINT LOCK (WebAuthn)
=========================================================
An optional extra login step, off by default. An account that has
turned it on (Settings > Account > Fingerprint lock) keeps one or
more WebAuthn "platform authenticator" credentials on its entry in
the users registry (account.fingerprints) - only the credential id
and public key, never anything biometric. The fingerprint itself
never leaves the person's device: the phone/laptop's own sensor
unlocks a private key that signs a one-time challenge from this
server, and the signature is checked here against the stored
public key.

Login order for an account that has both: phone+name -> PIN ->
fingerprint. QR device-linking still skips both, exactly as it
already skipped the PIN.

WebAuthn only works on https (or http://localhost). Optional env
overrides if you're behind a proxy that rewrites the host:
  WEBAUTHN_RP_ID   e.g. "example.com"
  WEBAUTHN_ORIGIN  e.g. "https://example.com"
=========================================================
*/

const FINGERPRINT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const FINGERPRINT_RP_NAME = "HigherSpace Connect";
const MAX_FINGERPRINTS_PER_ACCOUNT = 5;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function accountHasFingerprint(account) {
    return !!(
        account &&
        Array.isArray(account.fingerprints) &&
        account.fingerprints.length > 0
    );
}

// The "relying party id" credentials are bound to - just this
// site's hostname, so a credential made here can never be used by
// a look-alike site.
function getWebAuthnRpId(socket) {

    if (process.env.WEBAUTHN_RP_ID) return process.env.WEBAUTHN_RP_ID;

    const h = (socket.handshake && socket.handshake.headers) || {};
    const host =
        String(h["x-forwarded-host"] || h.host || "")
            .split(",")[0]
            .trim();

    return host.replace(/:\d+$/, "").toLowerCase();
}

// The browser signs the page's origin into every response. It has
// to be this site: https on our hostname (or plain http on
// localhost for development).
function isAcceptableWebAuthnOrigin(origin, rpId) {

    if (process.env.WEBAUTHN_ORIGIN) {
        return origin === process.env.WEBAUTHN_ORIGIN;
    }

    let url;
    try {
        url = new URL(String(origin));
    } catch (error) {
        return false;
    }

    if (url.hostname !== rpId) return false;

    return url.protocol === "https:" || url.hostname === "localhost";
}

// One challenge per socket at a time, single use, short lived.
function newFingerprintChallenge(socket, purpose, phoneKey) {

    const value = crypto.randomBytes(32).toString("base64url");

    socket.data.fpChallenge = {
        value,
        purpose,
        phoneKey,
        expiresAt: Date.now() + FINGERPRINT_CHALLENGE_TTL_MS
    };

    return value;
}

function takeFingerprintChallenge(socket, purpose, phoneKey) {

    const c = socket.data.fpChallenge;

    // consumed whether or not the attempt succeeds, so a challenge
    // can never be replayed
    socket.data.fpChallenge = null;

    if (!c) return null;
    if (c.purpose !== purpose || c.phoneKey !== phoneKey) return null;
    if (Date.now() > c.expiresAt) return null;

    return c.value;
}

function parseClientDataJSON(b64url) {

    const buf = Buffer.from(String(b64url || ""), "base64url");

    try {
        return { buf, data: JSON.parse(buf.toString("utf8")) };
    } catch (error) {
        return null;
    }
}

// Checks a fingerprint sign-in (or turn-off) response from the
// browser. Returns { ok: true } or { ok: false, reason }.
function verifyFingerprintAssertion(socket, account, purpose, phoneKey, assertion) {

    const expected = takeFingerprintChallenge(socket, purpose, phoneKey);

    if (!expected) return { ok: false, reason: "expired" };

    if (!assertion || typeof assertion !== "object") {
        return { ok: false, reason: "invalid" };
    }

    const credential =
        (account.fingerprints || [])
            .find(f => f.id === assertion.credentialId);

    if (!credential) return { ok: false, reason: "unknown-device" };

    const rpId = getWebAuthnRpId(socket);

    const client = parseClientDataJSON(assertion.clientDataJSON);

    if (
        !client ||
        !client.data ||
        client.data.type !== "webauthn.get" ||
        client.data.challenge !== expected ||
        !isAcceptableWebAuthnOrigin(client.data.origin, rpId)
    ) {
        return { ok: false, reason: "invalid" };
    }

    const authData =
        Buffer.from(String(assertion.authenticatorData || ""), "base64url");

    // 32-byte rpIdHash + 1 flags byte + 4-byte counter
    if (authData.length < 37) return { ok: false, reason: "invalid" };

    const rpIdHash =
        crypto.createHash("sha256").update(rpId).digest();

    if (!crypto.timingSafeEqual(authData.subarray(0, 32), rpIdHash)) {
        return { ok: false, reason: "invalid" };
    }

    // bit 0 = user present, bit 2 = user VERIFIED (the fingerprint /
    // screen-lock check actually happened on the device)
    const flags = authData[32];

    if (!(flags & 0x01) || !(flags & 0x04)) {
        return { ok: false, reason: "invalid" };
    }

    try {

        const key =
            crypto.createPublicKey({
                key: Buffer.from(credential.publicKey, "base64url"),
                format: "der",
                type: "spki"
            });

        const signedData =
            Buffer.concat([
                authData,
                crypto.createHash("sha256").update(client.buf).digest()
            ]);

        const valid =
            crypto.verify(
                "sha256",
                signedData,
                key,
                Buffer.from(String(assertion.signature || ""), "base64url")
            );

        return valid ? { ok: true } : { ok: false, reason: "invalid" };

    } catch (error) {

        return { ok: false, reason: "invalid" };
    }
}

// Checks the response from the browser when a fingerprint is first
// set up. Returns { ok: true, entry } to store, or { ok: false, message }.
function verifyFingerprintRegistration(socket, phoneKey, payload) {

    const expected = takeFingerprintChallenge(socket, "register", phoneKey);

    if (!expected) {
        return { ok: false, message: "That took too long. Please try again." };
    }

    const bad = { ok: false, message: "We couldn't set up your fingerprint. Please try again." };

    if (!payload || typeof payload !== "object") return bad;

    const id = typeof payload.credentialId === "string" ? payload.credentialId : "";
    const publicKey = typeof payload.publicKey === "string" ? payload.publicKey : "";
    const alg = Number(payload.alg);

    if (!id || id.length > 1024 || !BASE64URL_RE.test(id)) return bad;
    if (!publicKey || publicKey.length > 2048 || !BASE64URL_RE.test(publicKey)) return bad;
    if (alg !== -7 && alg !== -257) return bad; // ES256 or RS256 only

    const client = parseClientDataJSON(payload.clientDataJSON);

    if (
        !client ||
        !client.data ||
        client.data.type !== "webauthn.create" ||
        client.data.challenge !== expected ||
        !isAcceptableWebAuthnOrigin(client.data.origin, getWebAuthnRpId(socket))
    ) {
        return bad;
    }

    // make sure the stored key is one we can actually verify with
    // later, so a bad key can't lock the account out
    try {

        const key =
            crypto.createPublicKey({
                key: Buffer.from(publicKey, "base64url"),
                format: "der",
                type: "spki"
            });

        const expectedType = alg === -7 ? "ec" : "rsa";

        if (key.asymmetricKeyType !== expectedType) return bad;

    } catch (error) {

        return bad;
    }

    return { ok: true, entry: { id, publicKey, alg, addedAt: Date.now() } };
}

// Sends the "confirm your fingerprint" prompt for a sign-in.
function requestFingerprintLogin(socket, account, safePhone) {

    const phoneKey = normalizeKenyanPhone(safePhone);

    socket.emit("two-step-fingerprint-required", {
        phone: safePhone,
        challenge: newFingerprintChallenge(socket, "login", phoneKey),
        rpId: getWebAuthnRpId(socket),
        credentialIds: account.fingerprints.map(f => f.id)
    });
}


/*
=========================================================
CHAT HISTORY STORE
(persists every 1:1 conversation to disk so it survives a
refresh/reconnect - "where you reached" - plus a per-
conversation disappearing-messages setting. Lives in the OS
temp dir for the same reason the users registry does: it's
the only writable location on serverless platforms, and it
survives for as long as the server process stays alive,
which is enough to be genuinely useful without a real DB.)
=========================================================
*/

const chatHistoryFile =
    path.join(
        storeFolder,
        "site-chat-history.json"
    );

// how many messages to keep per conversation before trimming the
// oldest ones off, so the store can't grow forever
const MAX_STORED_MESSAGES_PER_CONVO = 500;

// only these durations (in seconds) are accepted for disappearing
// messages; 0 means "off"
const ALLOWED_DISAPPEARING_SECONDS = [0, 86400, 604800, 7776000];

function readChatHistoryStore() {

    try {

        if (!fs.existsSync(chatHistoryFile)) return {};

        const raw = fs.readFileSync(chatHistoryFile, "utf8");

        if (!raw.trim()) return {};

        const data = JSON.parse(raw);

        return (data && typeof data === "object") ? data : {};

    } catch (error) {

        console.error("Unable to read chat history store:", error.message);
        return {};
    }
}

function writeChatHistoryStore(store) {

    try {

        fs.writeFileSync(
            chatHistoryFile,
            JSON.stringify(store),
            "utf8"
        );

    } catch (error) {

        console.error("Unable to write chat history store:", error.message);
    }
}

// a conversation between two user keys always gets the same id no
// matter who looks it up, by sorting the two ids
function conversationKey(a, b) {

    return [String(a), String(b)].sort().join("::");
}

function getOrCreateConversation(store, key) {

    if (!store[key]) {

        store[key] = {
            messages: [],
            disappearing: { enabled: false, seconds: 0 },
            lastRead: {}
        };
    }

    // guard against a store written before one of these fields existed
    if (!store[key].disappearing) store[key].disappearing = { enabled: false, seconds: 0 };
    if (!store[key].lastRead) store[key].lastRead = {};

    return store[key];
}

// drops messages whose disappearing timer has expired; returns the
// ids removed, per conversation key, so callers can tell still-
// connected clients to remove them too
function pruneExpiredMessages(store) {

    const now = Date.now();
    const removedByKey = {};

    for (const key of Object.keys(store)) {

        const convo = store[key];
        if (!convo || !Array.isArray(convo.messages)) continue;

        const kept = [];
        const removed = [];

        for (const msg of convo.messages) {

            if (msg.expiresAt && msg.expiresAt <= now) {
                removed.push(msg.id);
            } else {
                kept.push(msg);
            }
        }

        if (removed.length) {
            convo.messages = kept;
            removedByKey[key] = removed;
        }
    }

    return removedByKey;
}

function saveChatMessage(fromId, toId, message) {

    const store = readChatHistoryStore();

    // a group's messages live under the group's own id (every
    // member reads/writes the same conversation), rather than a
    // per-sender-pair key like a 1:1 chat uses
    const key = isGroupId(toId) ? toId : conversationKey(fromId, toId);
    const convo = getOrCreateConversation(store, key);

    if (convo.disappearing.enabled && convo.disappearing.seconds > 0) {
        message.expiresAt = Date.now() + (convo.disappearing.seconds * 1000);
    }

    convo.messages.push(message);

    if (convo.messages.length > MAX_STORED_MESSAGES_PER_CONVO) {
        convo.messages =
            convo.messages.slice(
                convo.messages.length - MAX_STORED_MESSAGES_PER_CONVO
            );
    }

    writeChatHistoryStore(store);

    return message.expiresAt || null;
}

function removeStoredMessage(userA, userB, messageId) {

    const store = readChatHistoryStore();
    const key = isGroupId(userB) ? userB : conversationKey(userA, userB);
    const convo = getOrCreateConversation(store, key);

    convo.messages = convo.messages.filter(m => m.id !== messageId);

    writeChatHistoryStore(store);
}

// WhatsApp only lets you edit your own text within a short window
// after sending, and only edits the text itself (not attachments)
const EDIT_MESSAGE_WINDOW_MS = 15 * 60 * 1000;

// returns the updated message on success, or null if the edit was
// refused (not found, not yours, no text to edit, or past the window)
function editStoredMessage(editorId, otherId, messageId, newText) {

    const store = readChatHistoryStore();
    const key = isGroupId(otherId) ? otherId : conversationKey(editorId, otherId);
    const convo = getOrCreateConversation(store, key);

    const msg = convo.messages.find(m => m.id === messageId);

    if (!msg) return null;
    if (!msg.from || msg.from.id !== editorId) return null;
    if (!msg.text) return null;
    if (msg.deletedForEveryone) return null;
    if (Date.now() - msg.at > EDIT_MESSAGE_WINDOW_MS) return null;

    msg.text = newText;
    msg.edited = true;
    msg.editedAt = Date.now();

    writeChatHistoryStore(store);

    return msg;
}

// toggles the starred flag on a single stored message; returns the
// resolved boolean (or null if the message couldn't be found)
function setStoredMessageStarred(userId, otherId, messageId, starred) {

    const store = readChatHistoryStore();
    const key = isGroupId(otherId) ? otherId : conversationKey(userId, otherId);
    const convo = getOrCreateConversation(store, key);

    const msg = convo.messages.find(m => m.id === messageId);
    if (!msg) return null;

    msg.starred = !!starred;
    writeChatHistoryStore(store);

    return msg.starred;
}

// scans every conversation this user is part of (1:1 pairs and any
// group they belong to) for messages they've starred, newest first -
// backs the "Starred messages" account panel
function collectStarredMessagesForUser(userId) {

    const store = readChatHistoryStore();
    const results = [];

    for (const key of Object.keys(store)) {

        const convo = store[key];
        if (!convo || !Array.isArray(convo.messages)) continue;

        let chatId = null;

        if (isGroupId(key)) {
            const group = groupsStore.get(key);
            if (!group || !group.memberIds.includes(userId)) continue;
            chatId = key;
        } else {
            const parts = key.split("::");
            if (!parts.includes(userId)) continue;
            chatId = parts.find(p => p !== userId) || userId;
        }

        convo.messages.forEach(m => {
            if (m.starred) results.push({ ...redactViewOnce(withLiveState(m)), chatId });
        });
    }

    results.sort((a, b) => b.at - a.at);

    return results;
}

try {

    fs.mkdirSync(
        chatUploadsFolder,
        { recursive: true }
    );

} catch (error) {

    console.error(
        "Could not create chat uploads folder:",
        error
    );
}


/*
=========================================================
MIDDLEWARE
=========================================================
*/

app.use(
    express.json({
        limit: "10mb"
    })
);

app.use(
    express.urlencoded({
        extended: true,
        limit: "10mb"
    })
);

// The service worker and its registration script must never be
// cached by the browser or by any CDN sitting in front of this
// server. If either were cached, an already-installed copy of the
// app could keep running old update-checking logic long after a
// new version has been deployed, which defeats the whole point of
// having auto-updating installs.
app.use((req, res, next) => {
    if (req.path === "/sw.js" || req.path === "/pwa-register.js") {
        res.set("Cache-Control", "no-cache, no-store, must-revalidate");
    }
    next();
});

app.use(
    express.static(
        publicFolder
    )
);

// Chat uploads now live outside "public/" (in the OS temp dir, since
// "public/" is read-only on serverless platforms), so they need their
// own static route to still be reachable at /uploads/<filename>.
app.use(
    "/uploads",
    express.static(
        chatUploadsFolder
    )
);


/*
=========================================================
FILE UPLOAD CONFIGURATION
=========================================================
*/

const upload =
    multer({
        storage:
            multer.memoryStorage(),

        limits: {
            fileSize:
                10 * 1024 * 1024
        },

        fileFilter:
            (req, file, callback) => {

                const allowedTypes = [

                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",

                    "application/msword",

                    "text/plain",

                    "text/csv",

                    "application/json",

                    "image/png",

                    "image/jpeg",

                    "image/webp"

                ];

                if (
                    allowedTypes.includes(
                        file.mimetype
                    )
                ) {

                    callback(
                        null,
                        true
                    );

                } else {

                    callback(
                        new Error(
                            `Unsupported file type: ${file.mimetype}`
                        )
                    );
                }
            }
    });


/*
=========================================================
CHAT FILE UPLOADS
(images, videos, audio/voice notes, documents shared
in the chat feature — separate from the AI document
uploader above)
=========================================================
*/

const chatStorage =
    multer.diskStorage({
        destination:
            (req, file, cb) =>
                cb(null, chatUploadsFolder),

        filename:
            (req, file, cb) => {

                const ext =
                    path.extname(
                        file.originalname
                    ) || "";

                cb(
                    null,
                    `${Date.now()}-${nanoid(8)}${ext}`
                );
            }
    });

const chatUpload =
    multer({
        storage: chatStorage,
        limits: { fileSize: 100 * 1024 * 1024 } // 100MB cap
    });

app.post(
    "/upload",
    chatUpload.single("file"),
    (req, res) => {

        if (!req.file) {

            return res.status(400).json({
                error: "No file received"
            });
        }

        const mime = req.file.mimetype || "";
        let kind = "file";

        if (mime.startsWith("image/")) kind = "image";
        else if (mime.startsWith("video/")) kind = "video";
        else if (mime.startsWith("audio/")) kind = "audio";

        res.json({
            url: `/uploads/${req.file.filename}`,
            name: req.file.originalname,
            kind,
            mime,
            size: req.file.size
        });
    }
);


/*
=========================================================
GIF SEARCH
(proxied server-side so the API key is never exposed to
the browser; uses GIPHY's public API)
=========================================================
*/

// GIPHY's own public "beta" demo key - fine for trying this out, but
// rate-limited and NOT meant for production. Get a free key at
// https://developers.giphy.com and set GIPHY_API_KEY in your .env
// before shipping this for real.
// strip stray spaces/quotes that often sneak in when pasting the key
const GIPHY_ENV_KEY =
    (process.env.GIPHY_API_KEY || "").trim().replace(/^["']+|["']+$/g, "");

const GIPHY_API_KEY =
    GIPHY_ENV_KEY || "dc6zaTOxFJmzC";

const GIPHY_USING_DEMO_KEY =
    !GIPHY_ENV_KEY;

if (GIPHY_USING_DEMO_KEY) {

    console.warn(
        "GIFs: GIPHY_API_KEY is not set - using GIPHY's shared demo key, " +
        "which is heavily rate-limited and often rejected. " +
        "Create a free key at https://developers.giphy.com and add it to your environment."
    );
}

function giphyEndpoint(q, limit, offset = 0) {

    return q
        ? `https://api.giphy.com/v1/gifs/search?api_key=${GIPHY_API_KEY}&q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}&rating=pg-13`
        : `https://api.giphy.com/v1/gifs/trending?api_key=${GIPHY_API_KEY}&limit=${limit}&offset=${offset}&rating=pg-13`;
}

function giphyFailureMessage(status) {

    if (status === 429) {
        return GIPHY_USING_DEMO_KEY
            ? "GIF search is rate-limited (the shared demo key is overloaded). Add your own GIPHY_API_KEY."
            : "GIPHY says too many requests. Try again in a minute.";
    }

    if (status === 401 || status === 403) {
        return GIPHY_USING_DEMO_KEY
            ? "GIPHY_API_KEY is not set on the server, and the old demo key is rejected."
            : "GIPHY rejected the API key. Check GIPHY_API_KEY.";
    }

    return "GIFs are unavailable right now.";
}

app.get(
    "/api/gifs",
    async (req, res) => {

        try {

            const q =
                String(req.query.q || "").trim();

            const limit =
                Math.min(Number(req.query.limit) || 24, 50);

            const giphyRes =
                await fetch(
                    giphyEndpoint(q, limit, Math.min(Math.max(Number(req.query.offset) || 0, 0), 4999)),
                    { signal: AbortSignal.timeout(10000) }
                );

            if (!giphyRes.ok) {

                console.error(
                    `GIF search: GIPHY responded ${giphyRes.status}` +
                    (GIPHY_USING_DEMO_KEY ? " (using demo key)" : "")
                );

                return res.status(502).json({
                    error: giphyFailureMessage(giphyRes.status),
                    gifs: []
                });
            }

            const data =
                await giphyRes.json();

            const gifs =
                (data.data || []).map(
                    (g) => ({
                        id: g.id,
                        preview:
                            g.images?.fixed_width_small?.url ||
                            g.images?.fixed_width?.url,
                        url:
                            g.images?.fixed_width?.url ||
                            g.images?.original?.url,
                        width:
                            Number(g.images?.fixed_width?.width) || null,
                        height:
                            Number(g.images?.fixed_width?.height) || null
                    })
                ).filter(g => g.url);

            const next =
                (Number(data.pagination?.offset) || 0) + (data.data || []).length;

            res.json({
                gifs,
                next,
                hasMore: (data.data || []).length > 0 &&
                    next < (Number(data.pagination?.total_count) || 0)
            });

        } catch (error) {

            console.error(
                "GIF search error:",
                error.message
            );

            res.status(502).json({
                error:
                    error.name === "TimeoutError"
                        ? "GIF search timed out. Try again."
                        : "Unable to reach the GIF service from the server.",
                gifs: []
            });
        }
    }
);

// Open /api/gifs/status in a browser to see exactly why GIFs fail.
app.get(
    "/api/gifs/status",
    async (req, res) => {

        const result = {
            usingDemoKey: GIPHY_USING_DEMO_KEY,
            nodeVersion: process.version
        };

        try {

            const r = await fetch(
                giphyEndpoint("", 1),
                { signal: AbortSignal.timeout(10000) }
            );

            result.giphyStatus = r.status;
            result.ok = r.ok;
            result.hint = r.ok ? "GIPHY is reachable and the key works." : giphyFailureMessage(r.status);

        } catch (error) {

            result.ok = false;
            result.error = error.message;
            result.hint = "The server could not reach api.giphy.com.";
        }

        res.json(result);
    }
);

/*
=========================================================
UNIVERSITY RUMOURS / CAMPUS NEWS
=========================================================

IMPORTANT:

This API is ONLY for:
- University rumours
- Campus news
- Student protests
- University strikes
- University closures
- Reopening information
- Campus elections
- Student leadership
- University fees
- Accommodation
- Student welfare
- University announcements
- Campus events
- University policies
- Student demonstrations
- Academic calendar changes
- Other Kenyan university-related information

"University Alerts" (strikes/closures/protests/reopenings) is
also sourced from this same NewsData sweep now, not a separate
provider - see UNIVERSITY_RUMOUR_SEARCHES below, where each
search group is tagged with the category its results should be
stored under.

It does NOT use Groq.

The NewsData API key is kept inside .env.

Frontend calls:

GET /api/university-rumours

instead of calling NewsData directly.
=========================================================
*/

const NEWSDATA_API_KEY =
    process.env.NEWSDATA_API_KEY;


/*
=========================================================
NEWSDATA API
=========================================================
*/

const NEWSDATA_API_URL =
    "https://newsdata.io/api/1/latest";


/*
=========================================================
UNIVERSITY SEARCH TERMS
=========================================================

Grouped with NewsData's OR operator so each request covers
several near-duplicate phrasings at once, cutting down on
NewsData calls per load vs. one request per phrase.

IMPORTANT: NewsData rejects any q value over 100 characters
with a 422 ("Query length cannot be greater than 100") on
this plan - the previous comment here assumed a 512-character
limit, which is what let 3 of the original 6 groups quietly
exceed 100 chars and fail every single sweep. Every group
below is kept under 100 chars; if you add phrases to a group,
keep checking the length (e.g. with a quick
`node -e "console.log(YOUR_STRING.length)"`) rather than
trusting the old assumption.
=========================================================
*/

const NEWSDATA_REQUEST_DELAY_MS = 400;

function sleep(ms) {

    return new Promise(
        resolve => setTimeout(resolve, ms)
    );

}


/*
Each entry is tagged with the category its results get stored under.
University Alerts used to be its own AI-provider category in
ai-updater.js (Tavily search + Gemini JSON-compose, Gemini having
replaced Cerebras after a billing-lapse 402 took it down) - that
second compose step was a single point of failure. These are exactly the
disruption-flavoured search groups that category cared about, so
they're tagged "University Alerts" here instead, and everything else
stays "University Rumours". Same NewsData sweep, same request, just
split by category on the way out.
*/
const UNIVERSITY_RUMOUR_SEARCHES = [

    {
        term: '"Kenya university" OR "Kenyan university" OR "Kenya campus" OR "Kenyan campus"',
        category: "University Rumours"
    },

    {
        term: '"university students Kenya"',
        category: "University Rumours"
    },

    // The NewsData request already filters with country=ke, so "Kenya"
    // is not repeated inside these phrases. The old groups required
    // exact phrases like "university strike Kenya", which real
    // headlines ("University lecturers begin nationwide strike...")
    // almost never contain, so this category stayed empty. Every
    // group stays under NewsData's 100-character q limit.
    {
        term: 'UASU OR "lecturers strike" OR "university strike" OR "varsity strike" OR "lecturers down tools"',
        category: "University Alerts"
    },

    {
        term: '"student protest" OR "students protest" OR "student unrest" OR "campus unrest" OR "students riot"',
        category: "University Alerts"
    },

    {
        term: '"university closed" OR "university closure" OR "varsity closure" OR "university reopening"',
        category: "University Alerts"
    },

    {
        term: '"learning suspended" OR "classes suspended" OR "exams postponed" OR "universities shut"',
        category: "University Alerts"
    },

    {
        term: '"university fees Kenya" OR "university accommodation Kenya" OR "student welfare Kenya"',
        category: "University Rumours"
    },

    {
        term: '"university election Kenya" OR "student leadership Kenya"',
        category: "University Rumours"
    },

    {
        term: '"university announcement Kenya" OR "university academic calendar Kenya" OR "university exams Kenya"',
        category: "University Rumours"
    },

    {
        term: '"university registration Kenya" OR "university policy Kenya" OR "university event Kenya"',
        category: "University Rumours"
    }

];


/*
=========================================================
NEWS CACHE
=========================================================

Caching prevents every visitor from creating many NewsData
requests at the same time.

180 minutes - matched to the same UPDATE_INTERVAL_MINUTES
the AI updater uses for every other category (default 180),
rather than the old 15 minutes. Campus news doesn't change
minute to minute, and a free-tier NewsData key can't sustain
a 6-request sweep (now grouped from 25) every 15 minutes
across multiple visitors without hitting its rate limit -
which is exactly what the "all N searches returned zero
results" log lines were.
=========================================================
*/

let universityRumoursCache = {

    articles: [],

    updatedAt: 0

};


// What the last sweep actually got back (counts or errors per search),
// shown at /api/university-rumours/status so an empty page has a visible reason.
let universityRumoursLastSweep = null;

const UNIVERSITY_RUMOURS_CACHE_TIME =
    Number(
        process.env.UPDATE_INTERVAL_MINUTES || 120
    ) *
    60 *
    1000;


/*
=========================================================
FETCH ONE NEWS SEARCH
=========================================================
*/

async function fetchUniversityNewsSearch(term) {

    if (!NEWSDATA_API_KEY) {

        throw new Error(
            "NEWSDATA_API_KEY is missing from .env"
        );

    }


    const url =
        `${NEWSDATA_API_URL}` +
        `?apikey=${encodeURIComponent(
            NEWSDATA_API_KEY
        )}` +
        `&q=${encodeURIComponent(term)}` +
        `&country=ke` +
        `&language=en` +
        `&size=10`;


    const response =
        await fetch(url);


    if (!response.ok) {

        /*
        NewsData almost always sends a JSON body explaining
        *why* the request was rejected (bad/unsupported
        parameter, plan restriction on query complexity,
        rate limit, etc). Without reading it, every failure
        just looks like "status 422" with no way to tell
        which of those it actually was - which is exactly
        what showed up in the logs. Read the body (falling
        back to raw text if it isn't JSON) so the real reason
        ends up in the console.
        */

        let detail = "";

        try {

            const errorBody =
                await response.json();

            detail =
                errorBody.results?.message ||
                errorBody.message ||
                JSON.stringify(errorBody);

        } catch {

            try {

                detail =
                    await response.text();

            } catch {

                // Ignore - no body could be read.
            }
        }

        throw new Error(
            `NewsData request failed with status ${response.status}` +
            (detail ? `: ${detail}` : "")
        );

    }


    const data =
        await response.json();


    /*
    NewsData can return an API-level error even when
    the HTTP request itself succeeded.
    */

    if (
        data.status === "error"
    ) {

        throw new Error(
            data.results?.message ||
            data.message ||
            "NewsData API returned an error."
        );

    }


    if (
        !Array.isArray(
            data.results
        )
    ) {

        return [];

    }


    return data.results;

}


/*
=========================================================
GOOGLE NEWS RSS (no API key, no credits)
=========================================================

Second source for University Rumours / University Alerts. NewsData's
/latest endpoint only looks back about 48 hours, and a free key has a
small daily credit limit, so on a quiet day (or once the credits are
used up, or if the key is missing on the host) every NewsData search
returns nothing and both pages stay empty. Google News RSS needs no key
and covers the last days, so it keeps the pages filled.
=========================================================
*/

const GOOGLE_NEWS_SEARCHES = [

    { q: "Kenya university students when:7d", category: "University Rumours" },

    { q: "Kenyan university news when:7d", category: "University Rumours" },

    { q: 'Kenya university strike OR UASU OR "lecturers down tools" when:14d', category: "University Alerts" },

    { q: "Kenya university closure OR closed OR suspended OR protest OR unrest OR reopening when:14d", category: "University Alerts" }

];

function decodeXmlText(value) {

    return String(value || "")
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (m, code) => String.fromCharCode(Number(code)))
        .replace(/&amp;/g, "&")
        .trim();
}

function parseGoogleNewsRss(xml) {

    const items = [];
    const itemPattern = /<item>([\s\S]*?)<\/item>/g;

    let match;

    while ((match = itemPattern.exec(String(xml || ""))) !== null) {

        const block = match[1];

        const tag = name => {

            const found =
                new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(block);

            return found ? decodeXmlText(found[1]) : "";
        };

        const sourceTag =
            /<source(?:\s+url="([^"]*)")?[^>]*>([\s\S]*?)<\/source>/.exec(block);

        const sourceName = sourceTag ? decodeXmlText(sourceTag[2]) : "";
        const sourceUrl = sourceTag && sourceTag[1] ? decodeXmlText(sourceTag[1]) : "";

        let title = tag("title");

        // Google appends " - Source name" to every headline.
        if (sourceName && title.endsWith(` - ${sourceName}`)) {

            title = title.slice(0, -(sourceName.length + 3)).trim();
        }

        const link = tag("link");

        if (!title || !link) continue;

        const published = new Date(tag("pubDate"));

        items.push({
            article_id: tag("guid") || link,
            title,
            description: title,
            link,
            pubDate: isNaN(published) ? "" : published.toISOString(),
            source_name: sourceName || "Google News",
            source_url: sourceUrl,
            language: "english"
        });
    }

    return items;
}

async function fetchGoogleNewsSearch(query) {

    const response =
        await fetch(
            "https://news.google.com/rss/search?q=" +
            encodeURIComponent(query) +
            "&hl=en-KE&gl=KE&ceid=KE:en",
            {
                signal: AbortSignal.timeout(12000),
                headers: { "User-Agent": "Mozilla/5.0 (compatible; HigherSpaceConnect/1.0)" }
            }
        );

    if (!response.ok) {

        throw new Error(`Google News RSS responded ${response.status}`);
    }

    return parseGoogleNewsRss(await response.text()).slice(0, 15);
}


/*
=========================================================
NORMALIZE NEWS ARTICLE
=========================================================

Includes both:
  - the NewsData-shaped fields (title, description, link,
    image_url, pubDate, source_name, video_url, ...) that
    the homepage rumours widget (university-rumours.js)
    reads directly, and
  - the canonical article-store fields (summary, source,
    sourceUrl, date, expiresAt, updated, lastChecked,
    sourceHash, type) shared with every other category in
    data/articles.json, so University Rumours also shows up
    through /api/content and /api/content/:category like
    HELB, KUCCPS, Jobs, Scholarships and University Alerts
    do - not just on the homepage widget.
=========================================================
*/


// Headline-based classification. NewsData's search groups only decide
// which category a story is *searched* under; a story about a lecturers'
// strike can easily turn up in the generic "University Rumours" search
// instead. This moves any disruption story into "University Alerts"
// based on its own title/description, and drops "Alerts" hits that are
// not about universities at all (e.g. KCSE exam news).
const ALERT_WORDS =
    /\b(strike|strikes|uasu|unrest|protest|protests|demonstration|demonstrations|shut ?down|shutdown|closure|closed|suspend\w*|postpone\w*|reopen\w*|boycott|riot\w*|down tools)\b/i;

const UNIVERSITY_WORDS =
    /(universit|varsit|campus|lecturer|uasu|undergraduate|kuccps|\bcue\b|student)/i;

function pickUniversityCategory(article, category) {

    const text =
        `${article.title || ""} ${article.description || ""}`;

    if (
        category === "University Rumours" &&
        ALERT_WORDS.test(text) &&
        UNIVERSITY_WORDS.test(text)
    ) {
        return "University Alerts";
    }

    return category;
}

// Google News results have no search-group guarantee, so a story only
// stays in "University Alerts" if its own text describes a disruption.
function pickSweepCategory(article, category, fromRss) {

    if (fromRss && category === "University Alerts") {

        return ALERT_WORDS.test(
            `${article.title || ""} ${article.description || ""}`
        )
            ? "University Alerts"
            : "University Rumours";
    }

    return pickUniversityCategory(article, category);
}

function isUniversityRelated(article) {

    return UNIVERSITY_WORDS.test(
        `${article.title || ""} ${article.description || ""}`
    );
}

function normalizeUniversityRumour(
    article,
    category
) {

    const link =
        article.link ||
        "";

    const pubDate =
        article.pubDate ||
        "";

    const description =
        article.description ||
        "";

    const content =
        article.content ||
        description ||
        "";

    const sourceName =
        article.source_name ||
        article.source_id ||
        "News source";

    const nowISO =
        new Date().toISOString();

    return {

        id:
            article.article_id ||
            link ||
            nanoid(12),

        title:
            article.title ||
            "University news",

        description,

        content,

        link,

        image_url:
            article.image_url ||
            "",

        pubDate,

        source_name:
            sourceName,

        source_id:
            article.source_id ||
            "",

        source_url:
            article.source_url ||
            "",

        category:
            category ||
            "University Rumours",

        country:
            Array.isArray(article.country)
                ? article.country
                : ["Kenya"],

        language:
            article.language ||
            "english",

        keywords:
            Array.isArray(article.keywords)
                ? article.keywords
                : [],

        creator:
            Array.isArray(article.creator)
                ? article.creator
                : [],

        video_url:
            article.video_url ||
            "",

        video_id:
            article.video_id ||
            "",

        full_description:
            description ||
            content ||
            "",

        // ---------- canonical article-store fields ----------

        summary:
            shortenUniversityRumourSummary(
                description ||
                content,
                400
            ),

        source:
            sourceName,

        sourceUrl:
            link,

        date:
            pubDate ||
            nowISO,

        expiresAt:
            computeUniversityRumourExpiry(
                pubDate
            ),

        updated:
            nowISO,

        lastChecked:
            nowISO,

        sourceHash:
            makeUniversityRumourHash(
                article.title,
                link
            ),

        type:
            "news"

    };

}


// Short server-side equivalent of the client's shortenRumourText(),
// used only for the "summary" field surfaced through the shared
// /api/content endpoints (article.html, category.html, etc).
function shortenUniversityRumourSummary(
    text,
    maxLength
) {

    const cleaned =
        String(text || "")
            .replace(/\s+/g, " ")
            .trim();

    if (cleaned.length <= maxLength) {

        return cleaned;
    }

    return (
        cleaned
            .substring(0, maxLength)
            .trim() +
        "..."
    );
}


function makeUniversityRumourHash(
    title,
    url
) {

    return crypto
        .createHash("sha256")
        .update(
            `${title || ""}|${url || ""}`
        )
        .digest("hex")
        .substring(0, 16);
}


// ========================================
// EXPIRE OLD UNIVERSITY RUMOURS
// ========================================
// News-derived rumours don't come with an explicit deadline like a
// HELB/KUCCPS/scholarship announcement does, so they age out on a
// fixed shelf life from their publish date instead.

const UNIVERSITY_RUMOUR_FALLBACK_EXPIRY_DAYS = 14;

function computeUniversityRumourExpiry(
    pubDate
) {

    if (!pubDate) {

        return null;
    }

    const published =
        new Date(pubDate);

    if (isNaN(published)) {

        return null;
    }

    published.setDate(
        published.getDate() +
        UNIVERSITY_RUMOUR_FALLBACK_EXPIRY_DAYS
    );

    return published
        .toISOString()
        .split("T")[0];
}


function pruneExpiredUniversityRumours(
    articles
) {

    const now =
        new Date();

    return articles.filter(
        article => {

            // Explicit expiresAt, or the category fallback
            // (University Alerts) - same rule the site uses when
            // serving articles.
            if (
                isArticleExpired(
                    article,
                    now
                )
            ) {

                console.log(
                    `${article.category} EXPIRED: ${article.title}`
                );

                return false;
            }

            // News rows with no expiresAt (missing pubDate) would
            // otherwise live forever - age them out too.
            if (!article.expiresAt) {

                const reference =
                    new Date(
                        article.pubDate ||
                        article.date ||
                        article.lastChecked ||
                        0
                    );

                if (
                    !isNaN(reference) &&
                    reference.getTime() > 0 &&
                    (now - reference) / 86400000 >
                        UNIVERSITY_RUMOUR_FALLBACK_EXPIRY_DAYS
                ) {

                    console.log(
                        `${article.category} EXPIRED (age): ${article.title}`
                    );

                    return false;
                }
            }

            return true;
        }
    );
}


/*
=========================================================
REMOVE DUPLICATE UNIVERSITY STORIES
=========================================================
*/

function removeDuplicateUniversityRumours(
    articles
) {

    const unique =
        new Map();


    for (
        const article of articles
    ) {

        const key =
            String(
                article.link ||
                article.id ||
                article.title
            )
                .trim()
                .toLowerCase();


        if (!key) {

            continue;

        }


        if (!unique.has(key)) {

            unique.set(
                key,
                article
            );

        }

    }


    return Array.from(
        unique.values()
    );

}


/*
=========================================================
SORT UNIVERSITY NEWS
=========================================================
*/

function sortUniversityRumours(
    articles
) {

    return [...articles].sort(
        (a, b) => {

            const dateA =
                new Date(
                    a.pubDate || 0
                ).getTime();


            const dateB =
                new Date(
                    b.pubDate || 0
                ).getTime();


            return dateB - dateA;

        }
    );

}


/*
=========================================================
SAVE UNIVERSITY RUMOURS TO THE SHARED ARTICLE STORE
=========================================================

Merges freshly-loaded rumours into data/articles.json
alongside every other category (HELB, KUCCPS, Jobs,
Scholarships) so:

  - a restart doesn't lose them (unlike the old in-memory-
    only cache),
  - /api/content and /api/content/university-rumours serve
    them too (not just the homepage widget), and
  - they get removed once they pass their expiresAt date.

Only the "University Rumours" and "University Alerts" slices
of the store are touched here - both are sourced from this
same NewsData sweep now (see UNIVERSITY_RUMOUR_SEARCHES),
just split by category. Every other category's articles are
left exactly as ai-updater.js wrote them.
=========================================================
*/

function writeArticles(articles) {

    try {

        fs.mkdirSync(
            dataFolder,
            { recursive: true }
        );

        fs.writeFileSync(
            articlesFile,
            JSON.stringify(
                articles,
                null,
                2
            ),
            "utf8"
        );

    } catch (error) {

        console.error(
            "Unable to write articles.json:",
            error.message
        );
    }
}


function rumourMergeKey(article) {

    return String(
        article.sourceUrl ||
        article.link ||
        article.id ||
        article.title ||
        ""
    )
        .trim()
        .toLowerCase();
}


// Categories sourced from this same NewsData sweep, split by search
// group - see UNIVERSITY_RUMOUR_SEARCHES.
const NEWSDATA_SWEEP_CATEGORIES = [
    "University Rumours",
    "University Alerts"
];

function saveUniversityRumoursToArticles(
    freshRumours
) {

    try {

        const store =
            readArticles();

        const otherCategories =
            store.filter(
                article =>
                    !NEWSDATA_SWEEP_CATEGORIES.includes(
                        article.category
                    )
            );

        const existingRumours =
            store.filter(
                article =>
                    NEWSDATA_SWEEP_CATEGORIES.includes(
                        article.category
                    )
            );

        const merged =
            new Map();

        for (
            const article of existingRumours
        ) {

            merged.set(
                rumourMergeKey(article),
                article
            );
        }

        for (
            const article of freshRumours
        ) {

            merged.set(
                rumourMergeKey(article),
                article
            );
        }

        let rumours =
            Array.from(
                merged.values()
            );

        const beforeExpiry =
            rumours.length;

        rumours =
            pruneExpiredUniversityRumours(
                rumours
            );

        const expiredCount =
            beforeExpiry -
            rumours.length;

        writeArticles([
            ...otherCategories,
            ...rumours
        ]);

        console.log(
            `University Rumours saved: ${rumours.length} ` +
            `(${expiredCount} expired & removed).`
        );

    } catch (error) {

        console.error(
            "Unable to save university rumours to articles.json:",
            error.message
        );
    }
}


/*
=========================================================
LOAD ALL UNIVERSITY RUMOURS
=========================================================

loadUniversityRumoursFromNewsData() below is the public
entry point every request calls. It's a thin guard around
runUniversityRumoursSweep() (the actual 6-request NewsData
sweep + normalize/save pipeline): if a sweep is already
running when a second request arrives - e.g. two visitors
both landing right after the cache expires - the second
request just awaits the SAME in-flight promise instead of
kicking off its own duplicate sweep. Without this, a stale
cache could get hit by several full sweeps at once, which is
exactly the kind of burst that trips NewsData's rate limit.
=========================================================
*/

let universityRumoursSweepInFlight = null;

async function loadUniversityRumoursFromNewsData() {

    const cacheAge =
        Date.now() -
        universityRumoursCache.updatedAt;

    // An EMPTY result is only cached for 15 minutes (not 0), otherwise
    // every single page view started a fresh sweep of NewsData calls,
    // used up the daily credits and kept the pages empty for good.
    const cacheLimit =
        universityRumoursCache.articles.length > 0
            ? UNIVERSITY_RUMOURS_CACHE_TIME
            : Math.min(UNIVERSITY_RUMOURS_CACHE_TIME, 15 * 60 * 1000);

    if (
        universityRumoursCache.updatedAt > 0 &&
        cacheAge < cacheLimit
    ) {

        return universityRumoursCache.articles;
    }

    if (universityRumoursSweepInFlight) {

        return universityRumoursSweepInFlight;
    }

    universityRumoursSweepInFlight =
        runUniversityRumoursSweep()
            .finally(
                () => {

                    universityRumoursSweepInFlight =
                        null;
                }
            );

    return universityRumoursSweepInFlight;
}


async function runUniversityRumoursSweep() {

    /*
    ---------------------------------------------
    NEWSDATA_API_KEY is optional now: without it the sweep uses
    Google News RSS only, instead of failing with nothing shown.
    ---------------------------------------------
    */


    /*
    ---------------------------------------------
    SEARCH NEWS
    ---------------------------------------------

    IMPORTANT: these run staggered, not all at once.
    Firing all of the grouped search terms in parallel (the previous
    behavior) is exactly the kind of burst that trips a
    free-tier NewsData rate limit - when that happens every
    one of the 25 requests fails, each failure is swallowed
    by the .catch() below (by design, so one bad term
    doesn't kill the others), and the endpoint quietly
    returns success:true with an empty articles array. That
    looks like "university rumours isn't loading anything"
    with no visible error anywhere. Spacing requests out
    keeps this from happening in the first place.
    */

    const searchResults = [];

    const sweepReport = {
        at: new Date().toISOString(),
        newsdataKeySet: Boolean(NEWSDATA_API_KEY),
        newsdata: [],
        googleNews: []
    };

    if (!NEWSDATA_API_KEY) {

        console.warn(
            "University rumours: NEWSDATA_API_KEY is not set - using Google News RSS only."
        );
    }

    for (
        const { term, category } of (NEWSDATA_API_KEY ? UNIVERSITY_RUMOUR_SEARCHES : [])
    ) {

        try {

            const results =
                await fetchUniversityNewsSearch(
                    term
                );

            searchResults.push(
                { results, category }
            );

            sweepReport.newsdata.push({ term, count: results.length });

        } catch (error) {

            console.error(
                `University search failed: "${term}"`,
                error.message
            );

            searchResults.push(
                { results: [], category }
            );

            sweepReport.newsdata.push({ term, error: String(error.message).slice(0, 200) });

            // Bad key / out of credits / rate limited: the remaining
            // searches would fail the same way, so stop spending calls.
            if (/status (401|402|403|429)/.test(error.message)) break;
        }

        await sleep(
            NEWSDATA_REQUEST_DELAY_MS
        );

    }

    for (
        const { q, category } of GOOGLE_NEWS_SEARCHES
    ) {

        try {

            const results =
                await fetchGoogleNewsSearch(q);

            searchResults.push(
                { results, category, fromRss: true }
            );

            sweepReport.googleNews.push({ q, count: results.length });

        } catch (error) {

            console.error(
                `Google News search failed: "${q}"`,
                error.message
            );

            sweepReport.googleNews.push({ q, error: String(error.message).slice(0, 200) });
        }

        await sleep(300);
    }

    universityRumoursLastSweep = sweepReport;

    const responses =
        searchResults;


    /*
    ---------------------------------------------
    COMBINE RESULTS
    ---------------------------------------------

    Each raw NewsData result is normalized here (rather than in one
    combined .map() afterward) so it can be tagged with the category
    of the search group it came from - "University Alerts" for the
    strike/closure/protest groups, "University Rumours" for everything
    else. See UNIVERSITY_RUMOUR_SEARCHES above.
    ---------------------------------------------
    */

    let articles = [];


    for (
        const { results, category, fromRss } of responses
    ) {

        if (
            Array.isArray(results)
        ) {

            articles.push(
                ...results
                    // Alerts searches can return off-topic news
                    // (e.g. secondary-school exams) - keep only
                    // university-related stories.
                    .filter(
                        article =>
                            (category !== "University Alerts" && !fromRss) ||
                            isUniversityRelated(article)
                    )
                    .map(
                        article =>
                            normalizeUniversityRumour(
                                article,
                                pickSweepCategory(
                                    article,
                                    category,
                                    fromRss
                                )
                            )
                    )
            );

        }

    }


    /*
    ---------------------------------------------
    REMOVE DUPLICATES
    ---------------------------------------------
    */

    articles =
        removeDuplicateUniversityRumours(
            articles
        );

    // The same story arrives from NewsData and Google News under
    // different links, so also drop repeats of the same headline.
    {
        const seenTitles = new Set();

        articles = articles.filter(article => {

            const titleKey =
                String(article.title || "")
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, " ")
                    .trim();

            if (titleKey.length < 12) return true;
            if (seenTitles.has(titleKey)) return false;

            seenTitles.add(titleKey);
            return true;
        });
    }


    /*
    ---------------------------------------------
    SORT NEWEST FIRST
    ---------------------------------------------
    */

    articles =
        sortUniversityRumours(
            articles
        );


    /*
    ---------------------------------------------
    KEEP LATEST 100
    ---------------------------------------------
    */

    articles =
        articles.slice(
            0,
            100
        );


    /*
    ---------------------------------------------
    DIAGNOSTIC: warn loudly if everything came back
    empty, so "nothing is loading" has an obvious
    cause in the server console instead of silently
    returning success:true with zero articles.
    ---------------------------------------------
    */

    if (articles.length === 0) {

        console.warn(
            "University rumours: all " +
            UNIVERSITY_RUMOUR_SEARCHES.length +
            " searches returned zero results. " +
            "Check the \"University search failed\" lines above " +
            "for the actual NewsData error (bad/missing key, " +
            "rate limit, etc.)."
        );

    }


    /*
    ---------------------------------------------
    SAVE TO SHARED ARTICLE STORE
    ---------------------------------------------
    Persist whatever was actually found this round (even if
    it's an empty array from a run where every search
    failed) so expired rumours still get pruned out on a
    quiet round, matching how every other category behaves.
    ---------------------------------------------
    */

    saveUniversityRumoursToArticles(
        articles
    );

    // Nothing new this round (quota, outage, quiet news day): keep
    // showing the stories already saved instead of an empty page.
    if (articles.length === 0) {

        articles =
            sortUniversityRumours(
                readArticles().filter(
                    article =>
                        NEWSDATA_SWEEP_CATEGORIES.includes(
                            article.category
                        )
                )
            );
    }


    /*
    ---------------------------------------------
    UPDATE CACHE
    ---------------------------------------------
    */

    universityRumoursCache = {

        articles,

        updatedAt:
            Date.now()

    };


    return articles;

}


/*
=========================================================
AUTOMATIC UNIVERSITY RUMOURS UPDATER
=========================================================

Every other category (HELB, KUCCPS, Jobs, Scholarships,
University Alerts) gets refreshed on a schedule by
runUpdater()/ai-updater.js regardless of whether anyone is
visiting the site. University Rumours previously only swept
NewsData the first time a browser hit /api/university-rumours,
so on a quiet server data/articles.json could sit with zero
"University Rumours" entries indefinitely.

runUniversityRumoursAutoUpdate() below plugs it into the same
kind of schedule, in-process (it doesn't use Groq, so it has
no reason to go through the ai-updater.js child process).
loadUniversityRumoursFromNewsData() already no-ops if the
in-memory cache is still fresh and already de-dupes concurrent
sweeps, so calling this on a timer is safe even if a visitor's
own request lands around the same time.
=========================================================
*/

async function runUniversityRumoursAutoUpdate() {

    try {

        console.log(
            "University Rumours: running scheduled update..."
        );

        const articles =
            await loadUniversityRumoursFromNewsData();

        console.log(
            `University Rumours: scheduled update finished ` +
            `(${articles.length} stories cached).`
        );

    } catch (error) {

        console.error(
            "University Rumours scheduled update failed:",
            error.message
        );
    }
}


/*
=========================================================
UNIVERSITY RUMOURS API
=========================================================

Frontend:

fetch("/api/university-rumours")

=========================================================
*/

app.get(
    "/api/university-rumours",
    async (req, res) => {

        try {

            /*
            -----------------------------------------
            LOAD STORIES
            -----------------------------------------
            */

            const nowForExpiry =
                new Date();

            const articles =
                (
                    await loadUniversityRumoursFromNewsData()
                ).filter(
                    article =>
                        !isArticleExpired(
                            article,
                            nowForExpiry
                        )
                );


            /*
            -----------------------------------------
            RESPONSE
            -----------------------------------------
            */

            res.json({

                success: true,

                category:
                    "University Rumours",

                country:
                    "Kenya",

                count:
                    articles.length,

                updatedAt:
                    universityRumoursCache.updatedAt,

                articles

            });

        } catch (error) {

            console.error(
                "University rumours API error:",
                error
            );


            res.status(500).json({

                success: false,

                error:
                    "Unable to load university rumours right now.",

                articles: []

            });

        }

    }
);


/*
=========================================================
UNIVERSITY VIDEOS (YouTube Data API v3)  -  UPGRADED
=========================================================

Feeds GET /api/university-videos (read by university-videos.js).

RULES
  * Every video lives for exactly VIDEO_MAX_AGE_HOURS (default 24)
    after it was POSTED on YouTube. After that it is removed:
      - on every request (never served once expired),
      - by a purge job every 10 minutes (memory + disk),
      - and again when the file is loaded after a restart.
  * Only public, embeddable videos are kept.

WHERE VIDEOS COME FROM
  1. TV STATIONS (YOUTUBE_STATIONS)  - latest uploads of each
     station, read hourly (about 1 quota unit per station).
  2. TOPIC SEARCH - for HELB, KUCCPS, Scholarships, Jobs and the
     other categories, YouTube is searched for videos posted in the
     last 24h by ANY Kenyan channel. This is what fills the HELB /
     KUCCPS / Scholarship pages, because TV stations alone rarely
     post about them. Each topic is searched at most once per
     TOPIC_SEARCH_CACHE_MINUTES (search costs 100 units).

QUOTA SAFETY
  * Station -> channel lookups (100 units each) are saved to disk, so
    a restart no longer re-spends them.
  * Videos are saved to disk, so a restart or a quota error still
    shows the videos that are not yet expired.
  * On a quota / key error the server backs off and keeps serving
    the saved, unexpired videos.

.env
  YOUTUBE_API_KEY=your key
  YOUTUBE_STATIONS=Citizen TV Kenya,NTV Kenya,KTN News Kenya,K24 TV,TV47 Kenya,KBC Channel 1
  VIDEO_MAX_AGE_HOURS=24                (optional)
  TOPIC_SEARCH_CACHE_MINUTES=180        (optional)

Diagnostics:  GET /api/university-videos/status
=========================================================
*/

const YOUTUBE_API_KEY =
    process.env.YOUTUBE_API_KEY || "";

const YOUTUBE_STATIONS =
    (
        process.env.YOUTUBE_STATIONS ||
        "Citizen TV Kenya,NTV Kenya,KTN News Kenya,K24 TV,TV47 Kenya,KBC Channel 1"
    )
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);

// A video disappears exactly this long after it was posted (24h by
// default). Expired videos are dropped on every request and by the purge
// job, and the hourly refresh below loads newer ones in their place.
// Only set VIDEO_MAX_AGE_HOURS in .env / on the host if you want a
// different window - a leftover value there overrides this default.
const VIDEO_MAX_AGE_HOURS =
    Number(process.env.VIDEO_MAX_AGE_HOURS || 24);

// If a page has fewer relevant videos than this, it is topped up with
// the latest uploads from the TV stations so it is never empty.
const MIN_VIDEOS_PER_PAGE =
    Number(process.env.MIN_VIDEOS_PER_PAGE || 12);

const VIDEO_MAX_AGE_MS =
    VIDEO_MAX_AGE_HOURS * 3600000;

// Station uploads are re-read this often (about 1 unit per station).
const UNIVERSITY_VIDEOS_CACHE_MS =
    60 * 60 * 1000;

// When a refresh finds nothing (or fails), retry sooner.
const UNIVERSITY_VIDEOS_EMPTY_RETRY_MS =
    10 * 60 * 1000;

// Topic searches cost 100 units each, so they are cached longer.
const TOPIC_SEARCH_CACHE_MS =
    Number(process.env.TOPIC_SEARCH_CACHE_MINUTES || 180) * 60 * 1000;

// How often expired videos are swept out of memory and disk.
const VIDEO_PURGE_INTERVAL_MS =
    10 * 60 * 1000;

// After a quota / key error, wait this long before calling YouTube again.
const YOUTUBE_BACKOFF_MS =
    60 * 60 * 1000;

const VIDEO_RELEVANCE =
    /universit|varsit|campus|lecturer|uasu|student|helb|kuccps|tvet|bursar|scholarship|kcse|\bcue\b/i;

// What each category page looks for in video titles/descriptions.
// The names are the same slugs used in category.html?type=...
const VIDEO_TOPIC_REGEX = {
    all: VIDEO_RELEVANCE,
    helb: /helb|higher education loan|bursar|disburse/i,
    kuccps: /kuccps|placement|kcse|cluster|admission/i,
    jobs: /job|vacanc|recruit|graduate|career|employ|hiring|intern/i,
    scholarships: /scholarship|bursar|sponsor|fully funded/i,
    rumours: VIDEO_RELEVANCE,
    "university-alerts": VIDEO_RELEVANCE,
    internships: /intern/i,
    attachments: /attachment|intern|placement/i,
    competitions: /competition|contest|hackathon|challenge|award|tournament/i,
    courses: /course|degree|diploma|programme|program|career|student/i
};

// What YouTube is searched for, per category (posted in the last 24h).
const VIDEO_TOPIC_SEARCH = {
    all: "Kenya university students news",
    helb: "HELB",
    kuccps: "KUCCPS",
    jobs: "Kenya jobs graduates vacancies",
    scholarships: "scholarships Kenyan students",
    rumours: "Kenya university news students",
    "university-alerts": "Kenya university news students",
    internships: "internship Kenya students",
    attachments: "industrial attachment Kenya students",
    competitions: "student competition Kenya",
    courses: "Kenya university courses KUCCPS"
};

// Kept in DATA_DIR when one is set, so a redeploy does not throw away the
// station lookups (100 quota units each) and burn the daily YouTube quota.
const videoCacheFile =
    path.join(userDataFolder, "youtube-videos.json");

// ---- state -------------------------------------------------------

// station name -> { id, name, uploads }          (saved to disk)
const youtubeStationCache = new Map();

// station name -> { videos: [], updatedAt }      (saved to disk)
const stationUploads = new Map();

// topic -> { videos: [], updatedAt }             (saved to disk)
const topicSearchResults = new Map();

const stationInFlight = new Map();
const topicInFlight = new Map();

let stationRefreshedAt = 0;
let stationRefreshPromise = null;

let youtubeBlockedUntil = 0;
let youtubeLastError = "";
let videoCacheDirty = false;

// ---- helpers -----------------------------------------------------

function decodeVideoText(text) {

    return String(text || "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (m, code) => String.fromCharCode(Number(code)))
        .trim();
}

function isYoutubeVideoId(value) {

    return /^[A-Za-z0-9_-]{11}$/.test(String(value || ""));
}

function videoKey(video) {

    return `${video.platform}:${video.id}`;
}

// Is the video still inside its 24-hour window?
function isFreshVideo(video) {

    const published = new Date(video.published).getTime();

    return !isNaN(published) && Date.now() - published < VIDEO_MAX_AGE_MS;
}

function videoExpiresAt(video) {

    return new Date(
        new Date(video.published).getTime() + VIDEO_MAX_AGE_MS
    ).toISOString();
}

function freshOnly(videos) {

    return (videos || []).filter(isFreshVideo);
}

// ---- disk cache --------------------------------------------------

function loadVideoCacheFromDisk() {

    try {

        if (!fs.existsSync(videoCacheFile)) return;

        const saved =
            JSON.parse(fs.readFileSync(videoCacheFile, "utf8"));

        for (const [name, station] of Object.entries(saved.stations || {})) {

            if (station?.id && station?.uploads) {
                youtubeStationCache.set(name, station);
            }
        }

        for (const [name, entry] of Object.entries(saved.uploads || {})) {

            stationUploads.set(name, {
                videos: freshOnly(entry.videos),
                updatedAt: Number(entry.updatedAt) || 0
            });
        }

        for (const [topic, entry] of Object.entries(saved.topics || {})) {

            topicSearchResults.set(topic, {
                videos: freshOnly(entry.videos),
                updatedAt: Number(entry.updatedAt) || 0
            });
        }

        console.log(
            `Videos: restored ${youtubeStationCache.size} station(s) and saved videos from disk (expired ones dropped).`
        );

    } catch (error) {

        console.error("Videos: could not read saved video cache:", error.message);
    }
}

function saveVideoCacheToDisk() {

    if (!videoCacheDirty) return;

    try {

        fs.mkdirSync(path.dirname(videoCacheFile), { recursive: true });

        const payload = {
            savedAt: new Date().toISOString(),
            stations: Object.fromEntries(youtubeStationCache),
            uploads: Object.fromEntries(stationUploads),
            topics: Object.fromEntries(topicSearchResults)
        };

        const temp = `${videoCacheFile}.tmp`;

        fs.writeFileSync(temp, JSON.stringify(payload));
        fs.renameSync(temp, videoCacheFile);

        videoCacheDirty = false;

    } catch (error) {

        console.error("Videos: could not save video cache:", error.message);
    }
}

// Removes every expired video from memory and disk.
function purgeExpiredVideos() {

    let removed = 0;

    const sweep = entry => {

        const before = entry.videos.length;

        entry.videos = freshOnly(entry.videos);

        removed += before - entry.videos.length;
    };

    stationUploads.forEach(sweep);
    topicSearchResults.forEach(sweep);

    if (removed) {

        videoCacheDirty = true;

        console.log(`Videos: removed ${removed} expired video(s).`);
    }

    saveVideoCacheToDisk();
}

// ---- YouTube API -------------------------------------------------

async function youtubeApi(endpoint, params) {

    if (Date.now() < youtubeBlockedUntil) {

        throw new Error(
            `YouTube API paused until ${new Date(youtubeBlockedUntil).toISOString()} (${youtubeLastError})`
        );
    }

    const url =
        new URL(`https://www.googleapis.com/youtube/v3/${endpoint}`);

    for (const [name, value] of Object.entries(params)) {

        url.searchParams.set(name, String(value));
    }

    url.searchParams.set("key", YOUTUBE_API_KEY);

    const response =
        await fetch(
            url,
            { signal: AbortSignal.timeout(12000) }
        );

    const data =
        await response.json();

    if (!response.ok) {

        const reason =
            data?.error?.errors?.[0]?.reason || "";

        const message =
            data?.error?.message ||
            `YouTube API status ${response.status}`;

        // Quota used up, or the key is wrong/blocked: stop hammering
        // the API and keep serving what is already saved.
        if (
            response.status === 403 ||
            response.status === 400 && /key/i.test(message)
        ) {

            const quotaProblem =
                /quota|limit/i.test(`${reason} ${message}`);

            // Quota used up -> wait an hour. Any other 403 (key
            // restricted, API not enabled, one odd request) -> only
            // 5 minutes, so one bad call can't switch videos off.
            const wait =
                quotaProblem ? YOUTUBE_BACKOFF_MS : 5 * 60 * 1000;

            youtubeBlockedUntil = Date.now() + wait;
            youtubeLastError = `${reason || response.status}: ${message}`.slice(0, 200);

            console.error(`YouTube API paused for ${Math.round(wait / 60000)} min -> ${youtubeLastError}`);
        }

        throw new Error(message);
    }

    return data;
}

/*
Finds a station's official channel with the API (100 units), then
remembers it on disk so it is never looked up twice.
*/
async function resolveStationChannel(name) {

    if (youtubeStationCache.has(name)) {

        return youtubeStationCache.get(name);
    }

    const search =
        await youtubeApi("search", {
            part: "snippet",
            type: "channel",
            q: name,
            regionCode: "KE",
            maxResults: 5
        });

    const ids =
        (search.items || [])
            .map(item => item?.snippet?.channelId || item?.id?.channelId)
            .filter(Boolean);

    if (!ids.length) {

        throw new Error(`no YouTube channel found for "${name}"`);
    }

    const details =
        await youtubeApi("channels", {
            part: "snippet,statistics,contentDetails",
            id: ids.join(",")
        });

    // The station's main word, e.g. "citizen", "ntv", "ktn", "k24".
    const norm = text => String(text || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const keyword = norm(name.split(/\s+/)[0]);

    const match =
        (details.items || [])
            .filter(channel => norm(channel.snippet?.title).includes(keyword))
            .sort(
                (a, b) =>
                    Number(b.statistics?.subscriberCount || 0) -
                    Number(a.statistics?.subscriberCount || 0)
            )[0];

    const uploads = match?.contentDetails?.relatedPlaylists?.uploads;

    if (!match || !uploads) {

        throw new Error(`could not match a channel for "${name}"`);
    }

    const station = {
        id: match.id,
        name: decodeVideoText(match.snippet.title),
        uploads
    };

    youtubeStationCache.set(name, station);
    videoCacheDirty = true;

    console.log(`YouTube station "${name}" -> ${station.name} (${station.id})`);

    return station;
}

// Keeps only videos that are public and allowed to be embedded.
async function keepPlayable(videos) {

    const result = [];

    for (let i = 0; i < videos.length; i += 50) {

        const batch = videos.slice(i, i + 50);

        const status =
            await youtubeApi("videos", {
                part: "status",
                id: batch.map(video => video.id).join(",")
            });

        const playable = new Set(
            (status.items || [])
                .filter(item =>
                    item.status?.embeddable &&
                    item.status?.privacyStatus === "public"
                )
                .map(item => item.id)
        );

        result.push(...batch.filter(video => playable.has(video.id)));
    }

    return result;
}

// Latest uploads of one station from the last 24h, embeddable only.
async function fetchStationUploads(stationName) {

    const station =
        await resolveStationChannel(stationName);

    const list =
        await youtubeApi("playlistItems", {
            part: "snippet,contentDetails",
            playlistId: station.uploads,
            maxResults: 50
        });

    const fresh = [];

    for (const item of list.items || []) {

        const id = item?.contentDetails?.videoId;

        if (!isYoutubeVideoId(id)) continue;

        const published =
            item.contentDetails?.videoPublishedAt ||
            item.snippet?.publishedAt ||
            "";

        const video = {
            id,
            platform: "youtube",
            station: { id: station.id, name: station.name },
            title: decodeVideoText(item.snippet?.title),
            channel: station.name,
            published,
            url: `https://www.youtube.com/watch?v=${id}`,
            thumbnail:
                item.snippet?.thumbnails?.high?.url ||
                item.snippet?.thumbnails?.medium?.url ||
                `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            text:
                `${item.snippet?.title || ""} ${item.snippet?.description || ""}`
        };

        if (video.title && video.title !== "Private video" && video.title !== "Deleted video" && isFreshVideo(video)) {

            fresh.push(video);
        }
    }

    if (!fresh.length) return [];

    try {

        return await keepPlayable(fresh);

    } catch (error) {

        console.error("Embeddable check failed, keeping videos anyway:", error.message);

        return fresh;
    }
}

/*
Refreshes every station once per cache window. One failing station
never wipes the others, and a failing station keeps its previous
(not yet expired) videos.
*/
async function refreshStationVideos() {

    if (
        stationRefreshedAt &&
        Date.now() - stationRefreshedAt < UNIVERSITY_VIDEOS_CACHE_MS
    ) {

        return;
    }

    if (stationRefreshPromise) return stationRefreshPromise;

    stationRefreshPromise = (async () => {

        const settled =
            await Promise.allSettled(
                YOUTUBE_STATIONS.map(fetchStationUploads)
            );

        let total = 0;
        let failures = 0;

        settled.forEach((result, index) => {

            const name = YOUTUBE_STATIONS[index];

            if (result.status === "fulfilled") {

                stationUploads.set(name, {
                    videos: result.value,
                    updatedAt: Date.now()
                });

                total += result.value.length;

            } else {

                failures++;

                console.error(
                    `YouTube station skipped (${name}):`,
                    result.reason?.message
                );
            }
        });

        videoCacheDirty = true;
        saveVideoCacheToDisk();

        // Failed / empty reads are retried sooner.
        stationRefreshedAt =
            failures === YOUTUBE_STATIONS.length || total === 0
                ? Date.now() - UNIVERSITY_VIDEOS_CACHE_MS + UNIVERSITY_VIDEOS_EMPTY_RETRY_MS
                : Date.now();

    })().finally(() => { stationRefreshPromise = null; });

    return stationRefreshPromise;
}

/*
Searches YouTube for videos on a topic posted in the last 24 hours
by ANY channel. This is what fills HELB / KUCCPS / Scholarships.
*/
async function searchTopicVideos(topic) {

    const query = VIDEO_TOPIC_SEARCH[topic];

    if (!query) return [];

    const cached = topicSearchResults.get(topic);

    if (cached && Date.now() - cached.updatedAt < TOPIC_SEARCH_CACHE_MS) {

        return freshOnly(cached.videos);
    }

    if (topicInFlight.has(topic)) return topicInFlight.get(topic);

    const job = (async () => {

        try {

            const data =
                await youtubeApi("search", {
                    part: "snippet",
                    type: "video",
                    q: query,
                    regionCode: "KE",
                    relevanceLanguage: "en",
                    videoEmbeddable: "true",
                    order: "date",
                    maxResults: 25,
                    publishedAfter:
                        new Date(Date.now() - VIDEO_MAX_AGE_MS).toISOString()
                });

            const found =
                (data.items || [])
                    .filter(item => isYoutubeVideoId(item?.id?.videoId))
                    .map(item => {

                        const id = item.id.videoId;

                        return {
                            id,
                            platform: "youtube",
                            station: {
                                id: item.snippet?.channelId || "",
                                name: decodeVideoText(item.snippet?.channelTitle)
                            },
                            title: decodeVideoText(item.snippet?.title),
                            channel: decodeVideoText(item.snippet?.channelTitle),
                            published: item.snippet?.publishedAt || "",
                            url: `https://www.youtube.com/watch?v=${id}`,
                            thumbnail:
                                item.snippet?.thumbnails?.high?.url ||
                                item.snippet?.thumbnails?.medium?.url ||
                                `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
                            text:
                                `${item.snippet?.title || ""} ${item.snippet?.description || ""}`
                        };
                    })
                    .filter(video => video.title && isFreshVideo(video));

            let videos = [];

            if (found.length) {

                try {
                    videos = await keepPlayable(found);
                } catch (error) {
                    console.error("Embeddable check failed, keeping videos anyway:", error.message);
                    videos = found;
                }
            }

            // A search that found nothing is retried after 30 minutes,
            // not after the full cache window, so new videos show up soon.
            topicSearchResults.set(topic, {
                videos,
                updatedAt:
                    videos.length
                        ? Date.now()
                        : Date.now() - TOPIC_SEARCH_CACHE_MS +
                          Math.min(TOPIC_SEARCH_CACHE_MS, 30 * 60 * 1000)
            });

            videoCacheDirty = true;
            saveVideoCacheToDisk();

            return videos;

        } catch (error) {

            console.error(`Topic video search failed (${topic}):`, error.message);

            // Keep what we had; try again in 10 minutes, not at once.
            const old = cached?.videos || [];

            topicSearchResults.set(topic, {
                videos: freshOnly(old),
                updatedAt: Date.now() - TOPIC_SEARCH_CACHE_MS + UNIVERSITY_VIDEOS_EMPTY_RETRY_MS
            });

            return freshOnly(old);

        } finally {

            topicInFlight.delete(topic);
        }
    })();

    topicInFlight.set(topic, job);

    return job;
}

// ---- building the answer ----------------------------------------

function allStationVideos() {

    const all = [];

    stationUploads.forEach(entry => all.push(...freshOnly(entry.videos)));

    return all;
}

async function loadUniversityVideos(topic = "all", extra = "") {

    const safeTopic =
        VIDEO_TOPIC_REGEX[topic] ? topic : "all";

    if (!YOUTUBE_API_KEY) {

        console.error(
            "University videos: YOUTUBE_API_KEY is not set in .env, so no videos can load."
        );

        return { videos: [], source: "missing-youtube-api-key", updatedAt: Date.now() };
    }

    try {

        await refreshStationVideos();

    } catch (error) {

        console.error("University videos refresh failed:", error.message);
    }

    const regex =
        VIDEO_TOPIC_REGEX[safeTopic];

    const stationPool =
        allStationVideos();

    let topicPool = [];

    // Topic search adds videos from any Kenyan channel. A free-text
    // keyword (extra) only filters what is already collected.
    if (!extra) {

        try {

            topicPool = await searchTopicVideos(safeTopic);

        } catch (error) {

            console.error("Topic video search error:", error.message);
        }

    } else {

        topicSearchResults.forEach(entry => topicPool.push(...freshOnly(entry.videos)));
    }

    // Videos YouTube returned for the topic search are trusted as
    // on-topic; station uploads must match the topic's keywords.
    const preferred = new Set();

    let wanted;

    if (extra) {

        wanted =
            stationPool
                .concat(topicPool)
                .filter(video => video.text.toLowerCase().includes(extra.toLowerCase()));

        wanted.forEach(video => preferred.add(videoKey(video)));

    } else {

        wanted =
            stationPool
                .filter(video => regex.test(video.text))
                .concat(topicPool);

        wanted.forEach(video => preferred.add(videoKey(video)));

        // Not enough relevant videos: add the stations' latest uploads
        // (relevant ones stay on top, these follow).
        if (safeTopic === "all" && wanted.length < MIN_VIDEOS_PER_PAGE) {

            wanted = wanted.concat(stationPool);
        }
    }

    const seen = new Set();

    const videos =
        wanted
            .filter(video => {

                const key = videoKey(video);

                if (seen.has(key)) return false;

                seen.add(key);

                return isFreshVideo(video);
            })
            .sort(
                (a, b) =>
                    (Number(preferred.has(videoKey(b))) - Number(preferred.has(videoKey(a)))) ||
                    (new Date(b.published) - new Date(a.published))
            )
            .slice(0, 60);

    console.log(
        `Videos [${safeTopic}${extra ? ` / ${extra}` : ""}]: ${videos.length} posted in last ${VIDEO_MAX_AGE_HOURS}h.`
    );

    return {
        videos,
        source:
            youtubeBlockedUntil > Date.now()
                ? "youtube-api-paused"
                : "youtube-api",
        updatedAt: Date.now()
    };
}

/*
GET /api/university-videos
    ?topic=helb|kuccps|jobs|scholarships|rumours|university-alerts|
           internships|attachments|competitions|courses|all
    &q=optional extra keyword (e.g. a course name)
    &limit=1..60
Only videos posted in the last VIDEO_MAX_AGE_HOURS hours.
*/
app.get(
    "/api/university-videos",

    async (req, res) => {

        try {

            const limit =
                Math.min(
                    Math.max(parseInt(req.query.limit, 10) || 40, 1),
                    60
                );

            const topic =
                String(req.query.topic || "all")
                    .toLowerCase()
                    .replace(/[^a-z-]/g, "")
                    .slice(0, 40);

            const extra =
                String(req.query.q || "")
                    .replace(/[^\p{L}\p{N} &'-]/gu, " ")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 60);

            const cache =
                await loadUniversityVideos(topic, extra);

            // Expiry is checked on every request, so a video
            // disappears 24h after it was posted, even between refreshes.
            const videos =
                cache.videos
                    .filter(isFreshVideo)
                    .slice(0, limit)
                    .map(({ text, ...video }) => ({
                        ...video,
                        expiresAt: videoExpiresAt(video)
                    }));

            res.set("Cache-Control", "no-store");

            res.json({
                success: true,
                topic,
                source: cache.source,
                maxAgeHours: VIDEO_MAX_AGE_HOURS,
                updatedAt: cache.updatedAt,
                apiKeySet: Boolean(YOUTUBE_API_KEY),
                lastError: youtubeLastError || null,
                count: videos.length,
                videos
            });

        } catch (error) {

            console.error("University videos API error:", error);

            res.status(500).json({
                success: false,
                error: "Unable to load videos right now.",
                videos: []
            });
        }
    }
);

// Clears a pause and re-reads the stations now (e.g. right after fixing
// the API key). Allowed once every 2 minutes.
let lastVideoRefreshAt = 0;

app.get(
    "/api/university-videos/refresh",

    async (req, res) => {

        if (Date.now() - lastVideoRefreshAt < 2 * 60 * 1000) {

            return res.status(429).json({ success: false, error: "Try again in a couple of minutes." });
        }

        lastVideoRefreshAt = Date.now();

        youtubeBlockedUntil = 0;
        youtubeLastError = "";
        stationRefreshedAt = 0;

        try {

            await refreshStationVideos();

        } catch (error) {

            console.error("Manual video refresh failed:", error.message);
        }

        res.json({
            success: true,
            apiKeySet: Boolean(YOUTUBE_API_KEY),
            lastError: youtubeLastError || null,
            freshVideos: allStationVideos().length
        });
    }
);

// Quick health check for debugging (no secrets).
app.get(
    "/api/university-videos/status",

    (req, res) => {

        const perTopic = {};

        topicSearchResults.forEach((entry, topic) => {
            perTopic[topic] = freshOnly(entry.videos).length;
        });

        const perStation = {};

        YOUTUBE_STATIONS.forEach(name => {
            perStation[name] = {
                resolved: youtubeStationCache.has(name),
                freshVideos: freshOnly(stationUploads.get(name)?.videos).length
            };
        });

        res.json({
            apiKeySet: Boolean(YOUTUBE_API_KEY),
            maxAgeHours: VIDEO_MAX_AGE_HOURS,
            paused: youtubeBlockedUntil > Date.now(),
            pausedUntil:
                youtubeBlockedUntil > Date.now()
                    ? new Date(youtubeBlockedUntil).toISOString()
                    : null,
            lastError: youtubeLastError || null,
            stations: perStation,
            topics: perTopic
        });
    }
);

loadVideoCacheFromDisk();

// Sweep expired videos out of memory and disk every 10 minutes.
setInterval(purgeExpiredVideos, VIDEO_PURGE_INTERVAL_MS).unref?.();

// Loads fresh videos for the main pages. Called at startup and then every
// hour, so videos that passed 24h are replaced by newer ones even when
// nobody is visiting. Topic searches are still cached (they cost 100
// quota units), so this stays cheap.
function warmVideoCache(forceStations) {

    if (!YOUTUBE_API_KEY) return Promise.resolve();

    if (forceStations) stationRefreshedAt = 0;

    return ["all", "helb", "kuccps", "scholarships"].reduce(
        (chain, topic) => chain.then(() => loadUniversityVideos(topic)).catch(() => {}),
        Promise.resolve()
    );
}

setTimeout(() => warmVideoCache(false), 5000);

setInterval(
    () => warmVideoCache(true),
    UNIVERSITY_VIDEOS_CACHE_MS
).unref?.();


/*
=========================================================
UNIVERSITY RUMOURS STATUS
=========================================================
*/

app.get(
    "/api/university-rumours/status",
    (req, res) => {

        res.json({

            configured:
                Boolean(
                    NEWSDATA_API_KEY
                ),

            provider:
                "NewsData.io",

            category:
                "University Rumours",

            country:
                "Kenya",

            groqUsed:
                false,

            cachedArticles:
                universityRumoursCache.articles.length,

            cacheUpdatedAt:
                universityRumoursCache.updatedAt || null,

            googleNewsFallback:
                true,

            lastSweep:
                universityRumoursLastSweep,

            status:
                universityRumoursCache.articles.length
                    ? "ready"
                    : NEWSDATA_API_KEY
                        ? "ready"
                        : "google-news-only"

        });

    }
);
/*
=========================================================
CHAT PRESENCE + SIGNALING
(text messages, file/voice-note sharing, and WebRTC
voice/video call signaling — media itself flows directly
between browsers, not through this server)
=========================================================
*/

/*
=========================================================
OPPORTUNITIES (Internships, Attachments, Competitions)
Loaded live from Serper.dev (no Groq), saved into articles.json and
removed when they end. See opportunities.js
=========================================================
*/

registerOpportunitiesRoutes(app, { dataFolder, readArticles, writeArticles });

/*
=========================================================
MY CAMPUS — PER-UNIVERSITY NEWS, ANNOUNCEMENTS & OPPORTUNITIES
Loaded live from GNews (no Groq, no NewsData, no Serper — a
provider not otherwise used in this project) for whichever
institution the student picks. See university-feed.js
=========================================================
*/

registerUniversityFeedRoutes(app, { dataFolder });

/*
=========================================================
WEB PUSH (background notifications for messages + calls)
=========================================================
Lets the phone show a notification for a new message or an
incoming call even when the site isn't open in a foreground
tab — as long as it's been installed to the home screen
(iOS) or just visited once and granted permission (Android/
desktop). Requires VAPID keys: generate with

    npx web-push generate-vapid-keys

and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT
(e.g. "mailto:you@example.com") in the environment. Without
them, push is silently disabled and everything else in the
app keeps working exactly as before.
*/

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@example.com";

const pushEnabled = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

if (pushEnabled) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
    console.warn(
        "Push notifications disabled: set VAPID_PUBLIC_KEY / " +
        "VAPID_PRIVATE_KEY to enable background message/call alerts."
    );
}

const pushSubscriptionsFile = path.join(storeFolder, "site-chat-push-subs.json");

function readPushStore() { return readJsonStore(pushSubscriptionsFile, {}); }
function writePushStore(store) { writeJsonStore(pushSubscriptionsFile, store); }

// true while at least one browser tab/window for this user has a live
// socket connection right now (used to decide whether a push is needed
// on top of the normal in-app realtime event)
function hasActiveSocket(userKey) {
    const room = io.sockets.adapter.rooms.get(userKey);
    return !!room && room.size > 0;
}

function addPushSubscription(userKey, subscription) {

    if (!userKey || !subscription || !subscription.endpoint) return;

    const store = readPushStore();
    const list = store[userKey] || [];

    if (!list.some(s => s.endpoint === subscription.endpoint)) {
        list.push(subscription);
    }

    store[userKey] = list;
    writePushStore(store);
}

function removePushSubscription(userKey, endpoint) {

    if (!userKey) return;

    const store = readPushStore();
    if (!store[userKey]) return;

    store[userKey] = store[userKey].filter(s => s.endpoint !== endpoint);
    if (store[userKey].length === 0) delete store[userKey];

    writePushStore(store);
}

// Sends a push notification to every device/browser this user has
// subscribed from. Best-effort: a dead subscription (user revoked
// permission, uninstalled, etc.) is pruned instead of retried.
async function sendPushToUser(userKey, notification) {

    if (!pushEnabled || !userKey) return;

    const store = readPushStore();
    const subs = store[userKey];
    if (!subs || subs.length === 0) return;

    const payload = JSON.stringify(notification);

    await Promise.all(subs.map(async (sub) => {

        try {
            await webpush.sendNotification(sub, payload);
        } catch (error) {

            // 404/410 = the subscription is gone (uninstalled, permission
            // revoked, browser storage cleared) - stop trying it forever
            if (error && (error.statusCode === 404 || error.statusCode === 410)) {
                removePushSubscription(userKey, sub.endpoint);
            } else {
                console.error(`Push to ${userKey} failed:`, error && error.message);
            }
        }
    }));
}

app.get("/api/push/vapid-public-key", (req, res) => {
    res.json({ enabled: pushEnabled, publicKey: VAPID_PUBLIC_KEY });
});

/*
=========================================================
PRESENCE GRACE PERIOD
=========================================================
A phone locking, the browser being backgrounded, or a brief
network blip all fire a socket "disconnect" even though the
person hasn't actually left. Flipping them to offline that
instantly made presence flicker constantly. Instead, on
disconnect we keep them in onlineChatUsers (so they still
show "online") and only remove them — really marking them
offline — if they haven't reconnected within a grace window.
Rejoining with the same name before that window elapses
(e.g. re-opening the app) just cancels the pending removal.

The one exception is an intentional tab close/navigation: the
client's own "pagehide" handler calls socket.disconnect() for
that case specifically, which the server sees as reason
"client namespace disconnect" below. That case skips the grace
window entirely and marks them offline immediately, since we
know for certain they're actually gone.
*/

const PRESENCE_GRACE_MS = 45 * 1000;
const pendingOfflineTimers = new Map(); // userKey -> setTimeout handle

function cancelPendingOffline(userKey) {

    const timer = pendingOfflineTimers.get(userKey);
    if (timer) {
        clearTimeout(timer);
        pendingOfflineTimers.delete(userKey);
    }
}

// The actual "mark this person offline" work, shared by the
// immediate path (intentional tab close/navigation) and the
// end of the grace window (nobody reconnected in time).
function dropUserOffline(userKey) {

    if (!onlineChatUsers.has(userKey) || hasActiveSocket(userKey)) return;

    const name = onlineChatUsers.get(userKey).name;
    onlineChatUsers.delete(userKey);

    const lastSeenStore = readLastSeenStore();
    lastSeenStore[userKey] = Date.now();
    writeLastSeenStore(lastSeenStore);

    broadcastChatUserList();
    io.emit("system-message", `${name} left the chat`);
}

/*
=========================================================
PENDING CALLS (ring-through-push)
=========================================================
A plain socket.io emit only reaches a socket that's connected
right now — if the callee's app is closed/backgrounded, the
"incoming-call" event (and the WebRTC offer inside it) is
simply lost the instant it's sent. We keep the most recent
unanswered offer per callee here for a normal "ring" window;
a push notification wakes the phone in parallel, and when the
callee's app (re)joins during that window it's handed the
same offer immediately, so tapping "Answer" on the
notification can actually connect the call, not just open
the app to a call that already vanished.
*/

const CALL_RING_MS = 45 * 1000;
const pendingCalls = new Map(); // toId -> { fromId, fromName, offer, callType, timer }

function clearPendingCall(toId) {

    const pending = pendingCalls.get(toId);
    if (pending) {
        clearTimeout(pending.timer);
        pendingCalls.delete(toId);
    }
}

const onlineChatUsers = new Map();

// ---------------------------------------------------------
// LINK A DEVICE (QR code linking)
// A short-lived code lets one device get signed into the same
// account as another, without retyping phone+name (and PIN) by
// hand - similar in spirit to WhatsApp Web's QR linking. Works
// in both directions:
//   - "await-scan": a signed-out device asked for a code and is
//     showing it as a QR (request-device-link-code); a signed-in
//     device scans it and vouches for it (confirm-device-link).
//   - "await-redeem": a signed-in device generated a code for its
//     own account and is showing it as a QR
//     (generate-account-link-code); a signed-out device scans it
//     and redeems it directly (redeem-device-link-code).
// This app only keeps one live socket per account (see
// onlineChatUsers above), so linking a second device this way
// hands the active session to the new device rather than running
// both at once.
// ---------------------------------------------------------
const DEVICE_LINK_CODE_TTL_MS = 3 * 60 * 1000; // 3 minutes
const pendingDeviceLinks = new Map(); // code -> { kind, socketId?, phone?, name?, generatorSocketId?, timer }
const deviceLinkApprovedSockets = new Set(); // socket ids allowed to skip the PIN once, because another signed-in device (or a generated code) just vouched for them

function generateDeviceLinkCode() {
    let code;
    do {
        code = crypto.randomBytes(5).toString("hex").toUpperCase();
    } while (pendingDeviceLinks.has(code));
    return code;
}

function clearPendingDeviceLink(code) {
    const pending = pendingDeviceLinks.get(code);
    if (pending) {
        clearTimeout(pending.timer);
        pendingDeviceLinks.delete(code);
    }
}

function isSafeAvatarUrl(url) {

    if (typeof url !== "string" || !url) return false;
    if (url.length > 300) return false;

    // only allow our own uploaded files or a normal http(s) image URL —
    // blocks things like javascript: URIs
    return (
        url.startsWith("/uploads/") ||
        /^https?:\/\//i.test(url)
    );
}

// ---------------------------------------------------------
// FRIEND REQUESTS TO PEOPLE WHO ARE OFFLINE
// Find Friends can now list every registered account, so a request
// may be sent to someone who is not connected. It is saved here and
// delivered the moment that person joins. (Saved to disk so it
// survives a server restart.)
// ---------------------------------------------------------
const pendingFriendRequestsFile =
    path.join(userDataFolder, "pending-friend-requests.json");
function readPendingFriendRequests() {
    try {
        return JSON.parse(fs.readFileSync(pendingFriendRequestsFile, "utf8")) || {};
    } catch (e) {
        return {};
    }
}
function writePendingFriendRequests(store) {
    try {
        fs.mkdirSync(dataFolder, { recursive: true });
        fs.writeFileSync(pendingFriendRequestsFile, JSON.stringify(store));
    } catch (e) {
        console.error("Could not save pending friend requests:", e.message);
    }
}
// Sends each connected socket its own view of who's online: users
// who've hidden their online status (Settings > Privacy > Last seen
// and online) are left out of everyone else's list, the same way
// their real WhatsApp counterpart just doesn't show a green dot.
// Messaging itself isn't gated by this list (it's delivered by
// socket room, not by presence), so hiding your online status never
// stops people from reaching you - it only hides the dot/label.
function broadcastChatUserList() {

    const allEntries = Array.from(onlineChatUsers.entries());

    const publicList = allEntries
        .filter(([id]) => isOnlineVisibleToOthers(id))
        .map(([id, u]) => ({ id, name: u.name, phone: u.phone || null, avatar: u.avatar || null }));

    const publicIds = new Set(publicList.map(entry => entry.id));

    allEntries.forEach(([id, u]) => {

        const targetSocket = io.sockets.sockets.get(u.socketId);
        if (!targetSocket) return;

        // everyone always sees their own presence in their own list,
        // even if they've hidden it from everyone else
        const list = publicIds.has(id)
            ? publicList
            : [...publicList, { id, name: u.name, phone: u.phone || null, avatar: u.avatar || null }];

        targetSocket.emit("user-list", list);
    });
}

// Location and contact attachments are built in the browser, so they
// are re-checked here before being stored and relayed. Every other
// attachment kind (uploads, gifs, stickers, polls) passes through as before.
// View-once media: the real file URL is never sent to the chat. Both
// sides get a placeholder; only the recipient can ask for the URL, once.
function redactViewOnce(msg) {

    if (!msg || !msg.viewOnce) return msg;

    return {
        ...msg,
        attachment: msg.attachment
            ? { kind: msg.attachment.kind, viewOnce: true }
            : null
    };
}

// the uploaded file is removed a few minutes after it was opened
// (long enough for the viewer to finish downloading it)
const VIEW_ONCE_FILE_TTL_MS = 10 * 60 * 1000;

function scheduleUploadDeletion(url) {

    if (typeof url !== "string" || !url.startsWith("/uploads/")) return;

    const filePath = path.join(chatUploadsFolder, path.basename(url));

    setTimeout(() => {
        fs.unlink(filePath, () => {});
    }, VIEW_ONCE_FILE_TTL_MS).unref?.();
}

function sanitizeAttachment(att) {

    if (!att || typeof att !== "object") return null;

    // placeholders (no real file) must never be re-sent or forwarded
    if (att.viewOnce) return null;

    // photo stickers may only point at files uploaded to this server
    if (att.kind === "sticker" && att.url) {
        const url = String(att.url);
        return /^\/uploads\/[\w.-]+$/.test(url)
            ? { kind: "sticker", url, emoji: "🖼️" }
            : null;
    }

    if (att.kind === "location") {

        const lat = Number(att.lat);
        const lng = Number(att.lng);

        if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            return null;
        }

        const accuracy = Number(att.accuracy);

        const out = {
            kind: "location",
            lat,
            lng,
            accuracy: isFinite(accuracy) && accuracy >= 0 ? Math.round(accuracy) : null
        };

        // only an explicit "start live sharing" request makes a live location;
        // a forwarded live location arrives without it and becomes a plain snapshot
        if (att.liveStart === true) {
            out.live = true;
            out.duration = Number(att.duration) || 0;
        }

        return out;
    }

    if (att.kind === "contact") {

        const name = String(att.name || "").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
        const phone = String(att.phone || "").replace(/[^\d+\s().-]/g, "").trim().slice(0, 30);

        if (!name) return null;

        return {
            kind: "contact",
            name,
            phone,
            contactId: typeof att.contactId === "string" ? att.contactId.slice(0, 60) : null
        };
    }

    return att;
}

// ============================================================
// LIVE LOCATION (1:1 chats)
// The sharer's browser sends position updates; the server relays
// them to the other person (and the sharer's own devices) and keeps
// the latest position on the stored message so it survives a refresh.
// Only the person who started a share can update or stop it.
// ============================================================

const LIVE_DURATIONS = [900, 3600, 28800]; // 15 min, 1 hour, 8 hours
const LIVE_PERSIST_MS = 20 * 1000;
const liveSessions = new Map();

function livePayload(session) {

    return {
        liveId: session.liveId,
        messageId: session.messageId,
        ownerId: session.ownerId,
        ownerName: session.ownerName,
        toId: session.toId,
        lat: session.lat,
        lng: session.lng,
        accuracy: session.accuracy,
        at: session.updatedAt,
        until: session.until
    };
}

// writes the session's latest position/flags onto its stored message;
// false if that message no longer exists
function persistLiveSession(session, extra) {

    const store = readChatHistoryStore();
    const convo = getOrCreateConversation(store, conversationKey(session.ownerId, session.toId));
    const msg = convo.messages.find(m => m.id === session.messageId);

    if (!msg || !msg.attachment) return false;

    Object.assign(msg.attachment, {
        lat: session.lat,
        lng: session.lng,
        accuracy: session.accuracy,
        updatedAt: session.updatedAt
    }, extra || {});

    writeChatHistoryStore(store);

    return true;
}

function endLiveSession(session, reason) {

    if (!liveSessions.has(session.liveId)) return;

    liveSessions.delete(session.liveId);

    persistLiveSession(session, { ended: true });

    io.to(session.toId).to(session.ownerId).emit("live-location-ended", {
        liveId: session.liveId,
        messageId: session.messageId,
        ownerId: session.ownerId,
        toId: session.toId,
        reason: reason || "stopped"
    });
}

// after a server restart the in-memory sessions are gone; rebuild the
// still-running ones for this user from the stored messages
function restoreLiveSessionsFor(userId) {

    const store = readChatHistoryStore();
    const now = Date.now();
    const found = [];

    for (const key of Object.keys(store)) {

        if (isGroupId(key)) continue;
        if (!key.split("::").includes(userId)) continue;

        const convo = store[key];
        if (!convo || !Array.isArray(convo.messages)) continue;

        for (const m of convo.messages) {

            const a = m.attachment;

            if (!a || a.kind !== "location" || !a.live || a.ended || !a.liveId) continue;
            if (!m.from || m.from.id !== userId || !(a.until > now)) continue;

            if (!liveSessions.has(a.liveId)) {
                liveSessions.set(a.liveId, {
                    liveId: a.liveId,
                    messageId: m.id,
                    ownerId: userId,
                    ownerName: m.from.name,
                    toId: m.toId,
                    lat: a.lat,
                    lng: a.lng,
                    accuracy: a.accuracy,
                    until: a.until,
                    updatedAt: a.updatedAt || m.at,
                    lastUpdateAt: 0,
                    lastPersist: now,
                    dirty: false,
                    ownerSocketId: null
                });
            }

            found.push(liveSessions.get(a.liveId));
        }
    }

    return found;
}

// stored location messages carry the freshest known position / ended flag
function withLiveState(msg) {

    const a = msg && msg.attachment;

    if (!a || a.kind !== "location" || !a.live) return msg;

    const session = liveSessions.get(a.liveId);
    const now = Date.now();

    if (session) {
        return {
            ...msg,
            attachment: {
                ...a,
                lat: session.lat,
                lng: session.lng,
                accuracy: session.accuracy,
                updatedAt: session.updatedAt,
                ended: session.until <= now
            }
        };
    }

    return {
        ...msg,
        attachment: { ...a, ended: !!a.ended || !(a.until > now) }
    };
}

setInterval(() => {

    const now = Date.now();

    for (const session of [...liveSessions.values()]) {

        if (session.until <= now) {
            endLiveSession(session, "expired");
            continue;
        }

        if (session.dirty && now - session.lastPersist >= LIVE_PERSIST_MS) {

            if (!persistLiveSession(session)) {
                endLiveSession(session, "deleted"); // the message was removed
                continue;
            }

            session.dirty = false;
            session.lastPersist = now;
        }
    }

}, 5000).unref?.();

io.on("connection", (socket) => {

    let chatUserId = null;

    socket.on("join", (payload) => {

        // accepts either the old plain-string form or the newer
        // { name, phone } shape
        const isObj = payload && typeof payload === "object";

        const rawName = isObj ? payload.name : payload;
        const rawPhone = isObj ? payload.phone : null;

        const enteredName =
            String(rawName || "").slice(0, 40).trim();

        const safePhone =
            rawPhone
                ? String(rawPhone).slice(0, 20).trim()
                : "";

        // joining now requires an account created up front via
        // "Create new account" - no more walking in with any random
        // name/phone. The phone is the account key; the name typed
        // in must match what that account was registered with.
        if (!safePhone) {
            socket.emit("account-required", { reason: "no-phone" });
            return;
        }

        if (!isValidKenyanMobile(safePhone)) {
            socket.emit("account-required", { reason: "invalid-phone", phone: safePhone });
            return;
        }

        const phoneKey = normalizeKenyanPhone(safePhone);
        const registry = readUsersRegistry();
        const account = registry[phoneKey];

        if (!account) {
            socket.emit("account-required", { reason: "not-found", phone: safePhone });
            return;
        }

        if (!enteredName || account.name.toLowerCase() !== enteredName.toLowerCase()) {
            socket.emit("account-required", { reason: "mismatch", phone: safePhone, name: account.name });
            return;
        }

        // Two-step verification (PIN lock): phone+name alone isn't
        // enough for an account that has a PIN set - hold the sign-in
        // here and make the client prove the PIN first. The rest of
        // what "join" used to do inline now lives in finishJoin()
        // below, so this path and the PIN-confirmed path can't drift
        // apart from each other.
        if (account.pin || accountHasFingerprint(account)) {

            // an already signed-in device just vouched for this socket
            // via QR-code device linking - getting this far already
            // required someone to physically scan a code off a screen,
            // so let it through without asking for the PIN or the
            // fingerprint too
            if (deviceLinkApprovedSockets.has(socket.id)) {
                deviceLinkApprovedSockets.delete(socket.id);
            } else if (account.pin) {
                // PIN first; if a fingerprint is set too, it's asked
                // for right after the PIN checks out (see
                // "join-verify-pin" below)
                socket.emit("two-step-pin-required", { phone: safePhone });
                return;
            } else {
                requestFingerprintLogin(socket, account, safePhone);
                return;
            }
        }

        finishJoin(account, safePhone);
    });

    // Verifies a submitted two-step PIN against the account named by
    // `phone`, then runs the exact same sign-in finishJoin() would run
    // for an account with no PIN at all. The account is re-looked-up
    // from the server's own registry (never trusted from the client),
    // same as the plain "join" handler above.
    socket.on("join-verify-pin", ({ phone, pin } = {}) => {

        const safePhone = String(phone || "").slice(0, 20).trim();
        const phoneKey = normalizeKenyanPhone(safePhone);
        const registry = readUsersRegistry();
        const account = phoneKey ? registry[phoneKey] : null;

        if (!account || !account.pin) {
            socket.emit("account-required", { reason: "not-found", phone: safePhone });
            return;
        }

        if (!isValidPin(pin) || !verifyPinHash(pin, account.pin)) {
            socket.emit("two-step-pin-incorrect", { phone: safePhone });
            return;
        }

        // PIN was right - if this account also has a fingerprint lock,
        // that's the next step instead of signing in straight away
        if (accountHasFingerprint(account)) {
            socket.data.pinVerifiedPhone = phoneKey;
            requestFingerprintLogin(socket, account, safePhone);
            return;
        }

        finishJoin(account, safePhone);
    });

    // Verifies the fingerprint response for an account that has the
    // fingerprint lock on, then runs the same finishJoin() as every
    // other sign-in path. The account is re-looked-up from the server's
    // own registry, never trusted from the client.
    socket.on("join-verify-fingerprint", ({ phone, assertion } = {}) => {

        const safePhone = String(phone || "").slice(0, 20).trim();
        const phoneKey = normalizeKenyanPhone(safePhone);
        const registry = readUsersRegistry();
        const account = phoneKey ? registry[phoneKey] : null;

        if (!account || !accountHasFingerprint(account)) {
            socket.emit("account-required", { reason: "not-found", phone: safePhone });
            return;
        }

        // an account with a PIN as well must have passed the PIN on
        // THIS socket first - otherwise this event would be a way to
        // skip straight past it
        if (account.pin && socket.data.pinVerifiedPhone !== phoneKey) {
            socket.emit("two-step-pin-required", { phone: safePhone });
            return;
        }

        const result =
            verifyFingerprintAssertion(socket, account, "login", phoneKey, assertion);

        if (!result.ok) {

            // the old challenge is spent - hand back a fresh one so
            // "try again" works without starting sign-in over
            socket.emit("two-step-fingerprint-incorrect", {
                reason: result.reason,
                challenge: newFingerprintChallenge(socket, "login", phoneKey)
            });
            return;
        }

        socket.data.pinVerifiedPhone = null;

        finishJoin(account, safePhone);
    });

    // Everything "join" used to do once phone+name (and PIN, if the
    // account has one) checked out: creates the live session. Shared
    // by the no-PIN path and the PIN-confirmed path above.
    function finishJoin(account, safePhone) {

        // use the name exactly as it was registered, so capitalization
        // stays consistent no matter how the person typed it just now
        const safeName = account.name;

        // Identity is derived from the name itself (not the raw
        // socket.id, which changes on every reconnect). That way
        // rejoining with the same name after a refresh/disconnect
        // keeps the same id, so the other person's saved friend
        // entry still points at the right person and their chat
        // history/friend list keeps working.
        const userKey = safeName.toLowerCase();

        // The same account can be signed in on several devices at once
        // (phone, laptop, tablet...). By this point the name/phone (and
        // PIN, if set) already checked out, so a second live socket
        // under this name is the same person, not a collision. Every
        // device joins the userKey room below, so messages and calls
        // reach all of them.

        chatUserId = userKey;

        // reconnecting before the grace window ran out — cancel the
        // scheduled "gone offline" removal, this was a false alarm
        cancelPendingOffline(userKey);

        const existingAvatar =
            onlineChatUsers.has(userKey) ? onlineChatUsers.get(userKey).avatar : null;

        socket.join(userKey);

        onlineChatUsers.set(
            chatUserId,
            {
                name: safeName,
                socketId: socket.id,
                avatar: existingAvatar,
                phone: normalizeKenyanPhone(safePhone)
            }
        );

        socket.data.name = safeName;
        socket.data.phone = normalizeKenyanPhone(safePhone);

        // rejoin the room for every group this user already
        // belongs to, so group messages/calls reach them without
        // needing to re-open each group chat first
        const myGroups = [];

        groupsStore.forEach(group => {

            if (group.memberIds.includes(chatUserId)) {
                socket.join(group.id);
                myGroups.push(group);
            }
        });

        socket.emit("joined", { id: chatUserId, name: safeName });
        socket.emit("my-groups", myGroups);

        // live location shares this person started and that are still running,
        // whose sending device is gone (refresh / reconnect / server restart)
        const resumable =
            restoreLiveSessionsFor(chatUserId).filter(live =>
                live.until > Date.now() &&
                (!live.ownerSocketId || !io.sockets.sockets.has(live.ownerSocketId))
            );

        resumable.forEach(live => { live.ownerSocketId = socket.id; });

        if (resumable.length) {
            socket.emit("live-shares", resumable.map(live => ({
                liveId: live.liveId,
                toId: live.toId,
                until: live.until,
                messageId: live.messageId
            })));
        }

        // if a call came in while this user was disconnected (app closed,
        // phone locked) and it's still within its ring window, hand them
        // the same offer now so answering actually connects the call
        // instead of opening the app to a call that's already gone
        const pendingCall = pendingCalls.get(chatUserId);
        if (pendingCall) {
            socket.emit("incoming-call", {
                fromId: pendingCall.fromId,
                fromName: pendingCall.fromName,
                offer: pendingCall.offer,
                callType: pendingCall.callType
            });
        }

        broadcastChatUserList();
        // friend requests sent while this person was offline
        const queuedRequests = readPendingFriendRequests();
        if (queuedRequests[chatUserId]) {
            const waiting = queuedRequests[chatUserId];
            delete queuedRequests[chatUserId];
            writePendingFriendRequests(queuedRequests);
            setTimeout(() => {
                Object.entries(waiting).forEach(([fromId, fromName]) => {
                    socket.emit("friend-request", { fromId, fromName });
                });
            }, 1500);
        }
        socket.broadcast.emit(
            "system-message",
            `${safeName} joined the chat`
        );
    }

    socket.on("forgot-name", ({ phone } = {}) => {

        const name = lookupNameByPhone(phone);

        socket.emit("name-lookup-result", {
            found: !!name,
            name: name || null,
            phone
        });
    });

    socket.on("create-account", (payload) => {

        const isObj = payload && typeof payload === "object";

        const rawName = isObj ? payload.name : null;
        const rawPhone = isObj ? payload.phone : null;

        const safeName =
            String(rawName || "").slice(0, 40).trim();

        const safePhone =
            String(rawPhone || "").slice(0, 20).trim();

        if (!safeName || !safePhone) {
            socket.emit("account-create-error", {
                message: "Please enter both your name and phone number."
            });
            return;
        }

        if (!isValidKenyanMobile(safePhone)) {
            socket.emit("account-create-error", {
                message: "Enter a valid Safaricom or Airtel Kenya number (e.g. 0722 123 456)."
            });
            return;
        }

        const phoneKey = normalizeKenyanPhone(safePhone);
        const registry = readUsersRegistry();

        if (registry[phoneKey]) {
            // an account is already registered under this phone number -
            // don't overwrite it, point the user at "Join" instead
            socket.emit("account-exists", {
                name: registry[phoneKey].name,
                phone: safePhone
            });
            return;
        }

        rememberUserPhone(safeName, safePhone);
        notifyAdminOfNewUser(safeName); // not awaited: sign-up never waits on email

        socket.emit("account-created", {
            name: safeName,
            phone: safePhone
        });
    });

    socket.on("delete-account", () => {

        // only ever deletes the account of whoever is asking - the
        // phone number comes from the server's own record of this
        // socket's join, never from client-supplied input, so there's
        // no way to delete someone else's account by passing a
        // different phone number in the payload
        if (!chatUserId || !socket.data.phone) {
            socket.emit("account-delete-error", {
                message: "You need to be signed in to delete your account."
            });
            return;
        }

        const deleted = deleteUserAccount(socket.data.phone);

        if (!deleted) {
            socket.emit("account-delete-error", {
                message: "We couldn't find an account to delete."
            });
            return;
        }

        const deletedName = socket.data.name;
        const userKey = chatUserId;

        // sign them out of the live session immediately - the account
        // that got them in no longer exists
        cancelPendingOffline(userKey);
        onlineChatUsers.delete(userKey);
        broadcastChatUserList();

        socket.emit("account-deleted");

        if (deletedName) {
            socket.broadcast.emit(
                "system-message",
                `${deletedName} left the chat`
            );
        }

        chatUserId = null;
        socket.data.name = null;
        socket.data.phone = null;
    });


    // ============================================================
    // TWO-STEP VERIFICATION (PIN LOCK)
    // Settings > Account > Two-step verification. All four handlers
    // below only ever read/write the signed-in socket's own account
    // (via socket.data.phone, set by finishJoin()), same rule as
    // delete-account and request-account-info above.
    // ============================================================

    socket.on("get-two-step-status", () => {

        if (!socket.data.phone) return;

        const registry = readUsersRegistry();
        const account = registry[normalizeKenyanPhone(socket.data.phone)];

        socket.emit("two-step-status", { enabled: !!(account && account.pin) });
    });

    socket.on("set-two-step-pin", ({ pin } = {}) => {

        if (!socket.data.phone) {
            socket.emit("two-step-error", { message: "You need to be signed in to turn this on." });
            return;
        }

        if (!isValidPin(pin)) {
            socket.emit("two-step-error", { message: "Your PIN must be exactly 6 digits." });
            return;
        }

        const phoneKey = normalizeKenyanPhone(socket.data.phone);
        const registry = readUsersRegistry();
        const account = registry[phoneKey];

        if (!account) {
            socket.emit("two-step-error", { message: "We couldn't find your account." });
            return;
        }

        account.pin = hashPin(pin);
        writeUsersRegistry(registry);

        socket.emit("two-step-status", { enabled: true, justChanged: true });
    });

    socket.on("change-two-step-pin", ({ oldPin, newPin } = {}) => {

        if (!socket.data.phone) {
            socket.emit("two-step-error", { message: "You need to be signed in to do this." });
            return;
        }

        const phoneKey = normalizeKenyanPhone(socket.data.phone);
        const registry = readUsersRegistry();
        const account = registry[phoneKey];

        if (!account || !account.pin) {
            socket.emit("two-step-error", { message: "Two-step verification isn't turned on." });
            return;
        }

        if (!verifyPinHash(oldPin, account.pin)) {
            socket.emit("two-step-error", { message: "That current PIN isn't right." });
            return;
        }

        if (!isValidPin(newPin)) {
            socket.emit("two-step-error", { message: "Your new PIN must be exactly 6 digits." });
            return;
        }

        account.pin = hashPin(newPin);
        writeUsersRegistry(registry);

        socket.emit("two-step-status", { enabled: true, justChanged: true });
    });

    socket.on("disable-two-step-pin", ({ pin } = {}) => {

        if (!socket.data.phone) {
            socket.emit("two-step-error", { message: "You need to be signed in to do this." });
            return;
        }

        const phoneKey = normalizeKenyanPhone(socket.data.phone);
        const registry = readUsersRegistry();
        const account = registry[phoneKey];

        if (!account || !account.pin) {
            socket.emit("two-step-status", { enabled: false });
            return;
        }

        if (!verifyPinHash(pin, account.pin)) {
            socket.emit("two-step-error", { message: "That PIN isn't right." });
            return;
        }

        delete account.pin;
        writeUsersRegistry(registry);

        socket.emit("two-step-status", { enabled: false });
    });


    // ============================================================
    // FINGERPRINT LOCK (Settings > Account > Fingerprint lock)
    // Like the two-step PIN handlers above, these only ever touch the
    // signed-in socket's own account (socket.data.phone).
    // ============================================================

    function currentFingerprintAccount() {

        if (!socket.data.phone) return null;

        const phoneKey = normalizeKenyanPhone(socket.data.phone);
        const registry = readUsersRegistry();
        const account = phoneKey ? registry[phoneKey] : null;

        return account ? { phoneKey, registry, account } : null;
    }

    socket.on("get-fingerprint-status", () => {

        const ctx = currentFingerprintAccount();
        if (!ctx) return;

        socket.emit("fingerprint-status", {
            enabled: accountHasFingerprint(ctx.account),
            count: (ctx.account.fingerprints || []).length
        });
    });

    // step 1 of turning it on (or adding another device): hand the
    // browser a challenge + what it needs to create the credential
    socket.on("fingerprint-register-begin", () => {

        const ctx = currentFingerprintAccount();

        if (!ctx) {
            socket.emit("fingerprint-error", { message: "You need to be signed in to turn this on." });
            return;
        }

        const existing = ctx.account.fingerprints || [];

        if (existing.length >= MAX_FINGERPRINTS_PER_ACCOUNT) {
            socket.emit("fingerprint-error", {
                message: `You can register up to ${MAX_FINGERPRINTS_PER_ACCOUNT} devices.`
            });
            return;
        }

        socket.emit("fingerprint-register-options", {
            challenge: newFingerprintChallenge(socket, "register", ctx.phoneKey),
            rpId: getWebAuthnRpId(socket),
            rpName: FINGERPRINT_RP_NAME,
            userId: crypto.createHash("sha256").update(ctx.phoneKey).digest().toString("base64url"),
            userName: ctx.phoneKey,
            displayName: ctx.account.name,
            excludeIds: existing.map(f => f.id)
        });
    });

    // step 2: the browser made the credential - check it and store it
    socket.on("fingerprint-register-finish", (payload) => {

        const ctx = currentFingerprintAccount();

        if (!ctx) {
            socket.emit("fingerprint-error", { message: "You need to be signed in to turn this on." });
            return;
        }

        const result = verifyFingerprintRegistration(socket, ctx.phoneKey, payload);

        if (!result.ok) {
            socket.emit("fingerprint-error", { message: result.message });
            return;
        }

        if (!Array.isArray(ctx.account.fingerprints)) ctx.account.fingerprints = [];

        if (ctx.account.fingerprints.some(f => f.id === result.entry.id)) {
            socket.emit("fingerprint-error", { message: "This device already has a fingerprint set up." });
            return;
        }

        if (ctx.account.fingerprints.length >= MAX_FINGERPRINTS_PER_ACCOUNT) {
            socket.emit("fingerprint-error", {
                message: `You can register up to ${MAX_FINGERPRINTS_PER_ACCOUNT} devices.`
            });
            return;
        }

        ctx.account.fingerprints.push(result.entry);
        writeUsersRegistry(ctx.registry);

        socket.emit("fingerprint-status", {
            enabled: true,
            count: ctx.account.fingerprints.length,
            justChanged: true
        });
    });

    // turning it off has to be confirmed with a fingerprint, the same
    // way turning off the PIN has to be confirmed with the PIN
    socket.on("fingerprint-disable-begin", () => {

        const ctx = currentFingerprintAccount();

        if (!ctx) {
            socket.emit("fingerprint-error", { message: "You need to be signed in to do this." });
            return;
        }

        if (!accountHasFingerprint(ctx.account)) {
            socket.emit("fingerprint-status", { enabled: false, count: 0 });
            return;
        }

        socket.emit("fingerprint-disable-options", {
            challenge: newFingerprintChallenge(socket, "disable", ctx.phoneKey),
            rpId: getWebAuthnRpId(socket),
            credentialIds: ctx.account.fingerprints.map(f => f.id)
        });
    });

    socket.on("fingerprint-disable-finish", ({ assertion } = {}) => {

        const ctx = currentFingerprintAccount();

        if (!ctx || !accountHasFingerprint(ctx.account)) {
            socket.emit("fingerprint-status", { enabled: false, count: 0 });
            return;
        }

        const result =
            verifyFingerprintAssertion(socket, ctx.account, "disable", ctx.phoneKey, assertion);

        if (!result.ok) {

            socket.emit("fingerprint-error", {
                message:
                    result.reason === "unknown-device"
                        ? "This device isn't one of the ones you set up. Turn it off from a device you registered."
                        : result.reason === "expired"
                            ? "That took too long. Please try again."
                            : "That fingerprint didn't match. Please try again."
            });
            return;
        }

        delete ctx.account.fingerprints;
        writeUsersRegistry(ctx.registry);

        socket.emit("fingerprint-status", { enabled: false, count: 0, justChanged: true });
    });


    // ============================================================
    // CHANGE NUMBER (Settings > Account > Change number)
    // Moves the signed-in account to a new phone number. Chat
    // history, friends, groups, blocked contacts, privacy prefs
    // and everything else are keyed by name (see the userKey
    // comment in finishJoin() above), never by phone number, so
    // this only has to touch the users registry - it's an account
    // lookup migration, not a data migration. Same self-only rule
    // as delete-account/two-step above: the account being moved
    // always comes from socket.data.phone, never client input.
    // ============================================================

    socket.on("change-number", ({ newPhone, pin } = {}) => {

        if (!chatUserId || !socket.data.phone) {
            socket.emit("change-number-error", {
                message: "You need to be signed in to change your number."
            });
            return;
        }

        const safeNewPhone = String(newPhone || "").slice(0, 20).trim();

        if (!isValidKenyanMobile(safeNewPhone)) {
            socket.emit("change-number-error", {
                message: "Enter a valid Safaricom or Airtel number."
            });
            return;
        }

        const oldPhoneKey = normalizeKenyanPhone(socket.data.phone);
        const newPhoneKey = normalizeKenyanPhone(safeNewPhone);

        if (!oldPhoneKey || !newPhoneKey) {
            socket.emit("change-number-error", {
                message: "That number doesn't look right."
            });
            return;
        }

        if (newPhoneKey === oldPhoneKey) {
            socket.emit("change-number-error", {
                message: "That's the number you're already using."
            });
            return;
        }

        const registry = readUsersRegistry();
        const account = registry[oldPhoneKey];

        if (!account) {
            socket.emit("change-number-error", {
                message: "We couldn't find your account."
            });
            return;
        }

        if (registry[newPhoneKey]) {
            socket.emit("change-number-error", {
                message: "That number is already registered to an account."
            });
            return;
        }

        // if two-step verification is on, the PIN has to be confirmed
        // before the account can be moved - same protection WhatsApp
        // asks for when changing number
        if (account.pin && !verifyPinHash(pin, account.pin)) {
            socket.emit("change-number-error", {
                message: "Enter your two-step verification PIN to confirm."
            });
            return;
        }

        delete registry[oldPhoneKey];
        registry[newPhoneKey] = { ...account, updatedAt: Date.now() };
        writeUsersRegistry(registry);

        // keep this session's own record in sync so a refresh or a
        // second change right after this one uses the new number
        socket.data.phone = newPhoneKey;

        // everyone's list shows this person's number, so refresh it
        const liveEntry = onlineChatUsers.get(chatUserId);
        if (liveEntry) {
            liveEntry.phone = newPhoneKey;
            broadcastChatUserList();
        }

        socket.emit("change-number-done", { phone: safeNewPhone });
    });

    socket.on("request-account-info", () => {

        // WhatsApp Settings > Account > Request account info - hands
        // back a copy of exactly what the server holds on this account.
        // Same rule as delete-account: the phone comes from the
        // server's own record of this socket, never from the client,
        // so a person can only ever export their own data.
        if (!socket.data.phone) {
            socket.emit("account-info-error", {
                message: "You need to be signed in to request your account info."
            });
            return;
        }

        const registry = readUsersRegistry();
        const entry = registry[socket.data.phone];

        if (!entry) {
            socket.emit("account-info-error", {
                message: "We couldn't find an account to export."
            });
            return;
        }

        socket.emit("account-info-export", {
            name: entry.name,
            phone: socket.data.phone,
            accountUpdatedAt: entry.updatedAt || null,
            exportedAt: Date.now()
        });
    });

    socket.on("set-avatar", (avatarUrl) => {

        if (!chatUserId || !onlineChatUsers.has(chatUserId)) return;

        const user = onlineChatUsers.get(chatUserId);

        user.avatar = isSafeAvatarUrl(avatarUrl) ? avatarUrl : null;

        broadcastChatUserList();
    });

    socket.on("chat-message", (payload) => {

        if (!payload || !payload.toId || !chatUserId) return;

        // for a group, only members may post into it, and if the
        // group is admin-only ("announcement" mode) non-admins are
        // blocked from sending too
        if (isGroupId(payload.toId)) {
            const group = groupsStore.get(payload.toId);
            if (!group || !group.memberIds.includes(chatUserId)) return;

            if (group.adminsOnlyMessages && !group.adminIds.includes(chatUserId)) {
                socket.emit("group-error", { message: "Only admins can send messages in this group." });
                return;
            }
        } else if (isBlockedPair(readBlockedStore(), chatUserId, payload.toId)) {

            // one of the two has blocked the other - refuse the send
            // outright rather than silently swallowing it, so the
            // sender's UI doesn't show a message that never arrives
            socket.emit("group-error", { message: "You can't message this contact." });
            return;
        }

        const senderAvatar =
            chatUserId && onlineChatUsers.has(chatUserId)
                ? onlineChatUsers.get(chatUserId).avatar
                : null;

        const from = { id: chatUserId, name: socket.data.name, avatar: senderAvatar };

        // ids of members @mentioned in this message (group chats only) -
        // the client resolves @name into an id as it's typed, so this
        // is trusted to just be a list of ids, not re-parsed from text
        const mentions =
            Array.isArray(payload.mentions)
                ? payload.mentions.filter(id => typeof id === "string" && id.trim()).slice(0, 50)
                : [];

        const message = {
            id: nanoid(10),
            from,
            toId: payload.toId,
            // a caption typed alongside a photo/video/file is stored as the message text
            text: payload.text || (payload.caption ? String(payload.caption).slice(0, 1000) : null),
            attachment: sanitizeAttachment(payload.attachment),
            replyTo: payload.replyTo || null,
            forwarded: !!payload.forwarded,
            mentions,
            at: Date.now()
        };

        // nothing to send (e.g. a location with invalid coordinates)
        if (!message.text && !message.attachment) return;

        // "view once": photos and videos in 1:1 chats only
        if (
            payload.viewOnce &&
            !isGroupId(payload.toId) &&
            message.attachment &&
            (message.attachment.kind === "image" || message.attachment.kind === "video" || message.attachment.kind === "audio") &&
            typeof message.attachment.url === "string" &&
            message.attachment.url.startsWith("/uploads/")
        ) {
            message.viewOnce = true;
            message.viewOnceOpened = false;
        }

        // "live location": 1:1 chats get a running session; in a group it
        // is just a one-off location
        let startedLive = null;
        const liveAtt = message.attachment;

        if (liveAtt && liveAtt.kind === "location" && liveAtt.live) {

            if (isGroupId(payload.toId)) {

                message.attachment = {
                    kind: "location",
                    lat: liveAtt.lat,
                    lng: liveAtt.lng,
                    accuracy: liveAtt.accuracy
                };

            } else {

                // a new live share to the same person replaces the old one
                for (const old of [...liveSessions.values()]) {
                    if (old.ownerId === chatUserId && old.toId === payload.toId) {
                        endLiveSession(old, "replaced");
                    }
                }

                const duration = LIVE_DURATIONS.includes(liveAtt.duration) ? liveAtt.duration : 3600;
                const startedAt = Date.now();
                const liveId = nanoid(10);

                message.attachment = {
                    kind: "location",
                    lat: liveAtt.lat,
                    lng: liveAtt.lng,
                    accuracy: liveAtt.accuracy,
                    live: true,
                    liveId,
                    duration,
                    until: startedAt + duration * 1000,
                    ended: false,
                    updatedAt: startedAt
                };

                startedLive = {
                    liveId,
                    messageId: message.id,
                    ownerId: chatUserId,
                    ownerName: socket.data.name,
                    toId: payload.toId,
                    lat: liveAtt.lat,
                    lng: liveAtt.lng,
                    accuracy: liveAtt.accuracy,
                    until: startedAt + duration * 1000,
                    updatedAt: startedAt,
                    lastUpdateAt: startedAt,
                    lastPersist: startedAt,
                    dirty: false,
                    ownerSocketId: socket.id
                };

                liveSessions.set(liveId, startedLive);
            }
        }

        // persist to disk so it's there next time either side opens
        // this conversation (after a refresh, reconnect, etc.), and
        // stamp an expiry on it if disappearing messages are on for
        // this conversation
        saveChatMessage(chatUserId, payload.toId, message);

        // `socket.to` (not `io.to`) excludes our own socket, which
        // matters for a group: everyone posting into one is a
        // member of its room, so a plain `io.to` would otherwise
        // deliver the message to the sender twice once combined
        // with the explicit echo right below. For a 1:1 chat this
        // behaves exactly the same as `io.to` did, since the sender
        // was never in the recipient's personal room anyway.
        const outbound = redactViewOnce(message);

        socket.to(payload.toId).emit("chat-message", outbound);
        socket.emit("chat-message", outbound); // echo back to sender

        // tells the sharer's browser to start sending position updates
        if (startedLive) {
            socket.emit("live-share-started", {
                liveId: startedLive.liveId,
                toId: startedLive.toId,
                until: startedLive.until,
                messageId: startedLive.messageId
            });
        }

        // wake up anyone this reached who doesn't have the app open
        // right now via a push notification, so a new message shows
        // up on the phone even with the site fully closed
        const preview =
            message.text ? message.text.slice(0, 120)
                : message.attachment ? "Sent an attachment"
                    : "New message";

        // the chat to deep-link into when the notification is tapped:
        // the sender's own id for a 1:1 chat, or the group's id for a
        // group chat (so it opens the group, not a DM with the sender)
        const notifyChatId = isGroupId(payload.toId) ? payload.toId : chatUserId;

        const notifyRecipient = (recipientId) => {

            if (recipientId === chatUserId) return; // never push the sender
            if (hasActiveSocket(recipientId)) return; // already seeing it live

            sendPushToUser(recipientId, {
                type: "message",
                title: from.name,
                body: preview,
                chatId: notifyChatId,
                chatName: from.name,
                icon: senderAvatar || null
            });
        };

        if (isGroupId(payload.toId)) {
            const group = groupsStore.get(payload.toId);
            if (group) group.memberIds.forEach(notifyRecipient);
        } else {
            notifyRecipient(payload.toId);
        }
    });

    // a client opening a conversation asks for what's already been
    // saved, plus where it (and the other person) last left off and
    // whether disappearing messages are on
    socket.on("get-history", ({ toId } = {}) => {

        if (!toId || !chatUserId) return;
        if (isGroupId(toId)) return; // groups use get-group-history instead

        const store = readChatHistoryStore();
        const key = conversationKey(chatUserId, toId);
        const convo = getOrCreateConversation(store, key);

        socket.emit("chat-history", {
            toId,
            messages: convo.messages.map(m => redactViewOnce(withLiveState(m))),
            disappearing: convo.disappearing,
            pinnedMessageId: convo.pinnedMessageId || null,
            lastRead: {
                mine: convo.lastRead[chatUserId] || null,
                theirs: convo.lastRead[toId] || null
            }
        });
    });

    // what the chat list shows under each name before a chat is opened
    // (WhatsApp-style): the last message, when it was sent, and how many
    // messages from the other person haven't been read yet. Only ever
    // reads conversations this user is part of.
    socket.on("get-chat-previews", ({ ids } = {}) => {

        if (!chatUserId || !Array.isArray(ids)) return;

        const store = readChatHistoryStore();
        const now = Date.now();
        const previews = {};

        ids.slice(0, 500).forEach((rawId) => {

            const id = String(rawId || "");
            if (!id) return;

            const group = isGroupId(id);

            if (group) {
                const g = groupsStore.get(id);
                if (!g || !g.memberIds.includes(chatUserId)) return;
            }

            const convo = store[group ? id : conversationKey(chatUserId, id)];

            if (!convo || !Array.isArray(convo.messages)) return;

            const live = convo.messages.filter(m => !m.expiresAt || m.expiresAt > now);

            if (!live.length) return;

            const last = live[live.length - 1];

            let unread = 0;

            if (!group) {

                const readId = convo.lastRead && convo.lastRead[chatUserId];
                const readIdx = readId ? live.findIndex(m => m.id === readId) : -1;

                // a saved pointer that's no longer in the list (trimmed or
                // expired) counts as "read" rather than showing a false badge
                if (!readId || readIdx !== -1) {
                    unread = live
                        .slice(readIdx + 1)
                        .filter(m => m.from && m.from.id !== chatUserId && !m.deletedForEveryone)
                        .length;
                }
            }

            previews[id] = {
                id: last.id,
                text: last.text ? String(last.text).slice(0, 120) : null,
                attachmentKind: last.attachment ? (last.attachment.kind || "file") : null,
                attachmentName: last.attachment ? (last.attachment.name || null) : null,
                deletedForEveryone: !!last.deletedForEveryone,
                fromId: last.from ? last.from.id : null,
                fromName: last.from ? last.from.name : null,
                at: last.at,
                unread
            };
        });

        socket.emit("chat-previews", { previews });
    });

    // same idea as get-history, but for a group: one shared
    // conversation (keyed by the group's own id) instead of a
    // per-sender-pair one, and no per-person lastRead tracking
    socket.on("get-group-history", ({ groupId } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.memberIds.includes(chatUserId)) return;

        const store = readChatHistoryStore();
        const convo = getOrCreateConversation(store, groupId);

        socket.emit("group-history", {
            groupId,
            messages: convo.messages,
            disappearing: convo.disappearing,
            pinnedMessageId: convo.pinnedMessageId || null
        });
    });

    // remembers the last message this user has seen in a conversation,
    // so re-opening it (even on another device, later) can pick up
    // right where they reached instead of always jumping to the very
    // bottom
    socket.on("mark-read", ({ toId, messageId } = {}) => {

        if (!toId || !messageId || !chatUserId) return;
        if (isGroupId(toId)) return; // per-person read receipts aren't tracked for groups

        const store = readChatHistoryStore();
        const key = conversationKey(chatUserId, toId);
        const convo = getOrCreateConversation(store, key);

        convo.lastRead[chatUserId] = messageId;
        writeChatHistoryStore(store);

        // WhatsApp's rule: turn off read receipts and you also stop
        // sending them - the other side never learns you read it
        if (getPrivacyPrefs(chatUserId).readReceipts) {
            socket.to(toId).emit("read-receipt", { fromId: chatUserId, messageId });
        }
    });

    // toggles disappearing messages for a conversation; either
    // participant can change it, and it applies to both sides
    socket.on("set-disappearing", ({ toId, seconds } = {}) => {

        if (!toId || !chatUserId) return;

        const normalizedSeconds =
            ALLOWED_DISAPPEARING_SECONDS.includes(Number(seconds))
                ? Number(seconds)
                : 0;

        const store = readChatHistoryStore();
        const key = isGroupId(toId) ? toId : conversationKey(chatUserId, toId);
        const convo = getOrCreateConversation(store, key);

        convo.disappearing = {
            enabled: normalizedSeconds > 0,
            seconds: normalizedSeconds
        };

        writeChatHistoryStore(store);

        const update = {
            toId: chatUserId, // from the other person's point of view
            fromId: chatUserId,
            fromName: socket.data.name,
            enabled: convo.disappearing.enabled,
            seconds: normalizedSeconds
        };

        socket.to(toId).emit("disappearing-updated", update);
        socket.emit("disappearing-updated", { ...update, toId });
    });

    // The recipient taps a view-once photo/video: hand over the file URL
    // exactly once, then wipe it from the stored message.
    socket.on("open-view-once", ({ toId, messageId } = {}) => {

        if (!chatUserId || !toId || !messageId || isGroupId(toId)) return;

        const store = readChatHistoryStore();
        const convo = getOrCreateConversation(store, conversationKey(chatUserId, toId));
        const msg = convo.messages.find(m => m.id === messageId);

        // only the person who RECEIVED it can open it
        if (!msg || !msg.viewOnce || !msg.from || msg.from.id === chatUserId) return;

        if (msg.viewOnceOpened || !msg.attachment || !msg.attachment.url) {
            socket.emit("view-once-content", { toId, messageId, expired: true });
            return;
        }

        const url = msg.attachment.url;
        const kind = msg.attachment.kind;

        msg.viewOnceOpened = true;
        msg.viewOnceOpenedAt = Date.now();
        msg.attachment = { kind, viewOnce: true };

        writeChatHistoryStore(store);

        socket.emit("view-once-content", { toId, messageId, url, kind });

        // sender (and the opener's other devices) see it flip to "Opened"
        io.to(toId).to(chatUserId).emit("view-once-opened", { messageId, kind });

        scheduleUploadDeletion(url);
    });

    // position updates from the person sharing live location
    socket.on("live-location-update", ({ liveId, lat, lng, accuracy } = {}) => {

        if (!chatUserId) return;

        const id = String(liveId || "");
        if (!id || id.length > 20) return;

        let session = liveSessions.get(id);
        if (!session) session = restoreLiveSessionsFor(chatUserId).find(l => l.liveId === id);

        if (!session || session.ownerId !== chatUserId) return;

        const now = Date.now();

        if (now >= session.until) {
            endLiveSession(session, "expired");
            return;
        }

        if (isBlockedPair(readBlockedStore(), session.ownerId, session.toId)) {
            endLiveSession(session, "blocked");
            return;
        }

        if (now - session.lastUpdateAt < 1500) return; // flood guard

        const la = Number(lat);
        const ln = Number(lng);

        if (!isFinite(la) || !isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) return;

        const acc = Number(accuracy);

        Object.assign(session, {
            lat: la,
            lng: ln,
            accuracy: isFinite(acc) && acc >= 0 ? Math.round(acc) : null,
            updatedAt: now,
            lastUpdateAt: now,
            ownerSocketId: socket.id,
            dirty: true
        });

        io.to(session.toId).to(session.ownerId).emit("live-location", livePayload(session));
    });

    socket.on("live-location-stop", ({ liveId } = {}) => {

        if (!chatUserId) return;

        const id = String(liveId || "");
        if (!id || id.length > 20) return;

        let session = liveSessions.get(id);
        if (!session) session = restoreLiveSessionsFor(chatUserId).find(l => l.liveId === id);

        if (!session || session.ownerId !== chatUserId) return;

        endLiveSession(session, "stopped");
    });

    socket.on("typing", (toId) => {
        if (toId) socket.to(toId).emit("typing", { fromId: chatUserId, toId });
    });

    socket.on("react-message", ({ toId, messageId, emoji, remove } = {}) => {

        if (!toId || !messageId || !emoji || !chatUserId) return;

        // persist onto the stored message so the reaction survives a
        // refresh/reconnect instead of only living in memory
        const store = readChatHistoryStore();
        const key = isGroupId(toId) ? toId : conversationKey(chatUserId, toId);
        const convo = getOrCreateConversation(store, key);
        const stored = convo.messages.find(m => m.id === messageId);

        if (stored) {

            if (!stored.reactions) stored.reactions = {};
            if (!stored.reactions[emoji]) stored.reactions[emoji] = [];

            const idx = stored.reactions[emoji].indexOf(chatUserId);

            if (remove) {
                if (idx !== -1) stored.reactions[emoji].splice(idx, 1);
                if (!stored.reactions[emoji].length) delete stored.reactions[emoji];
            } else if (idx === -1) {
                stored.reactions[emoji].push(chatUserId);
            }

            writeChatHistoryStore(store);
        }

        const payload = {
            messageId,
            emoji,
            remove: !!remove,
            fromId: chatUserId,
            toId
        };

        // relay to the other participant(s), and echo back to the
        // sender so both sides stay in sync
        socket.to(toId).emit("message-reaction", payload);
        socket.emit("message-reaction", payload);
    });

    socket.on("pin-message", ({ toId, messageId } = {}) => {

        if (!toId || !chatUserId) return;

        // persist the pin on the conversation itself so it's still
        // pinned after a refresh/reconnect, not just for this session
        const store = readChatHistoryStore();
        const key = isGroupId(toId) ? toId : conversationKey(chatUserId, toId);
        const convo = getOrCreateConversation(store, key);

        convo.pinnedMessageId = messageId || null;
        writeChatHistoryStore(store);

        const payload = {
            messageId: messageId || null,
            fromId: chatUserId,
            toId
        };

        socket.to(toId).emit("message-pinned", payload);
        socket.emit("message-pinned", payload);
    });

    // ------------------------------------------------------
    // FRIEND REQUESTS
    // (the client already has full UI for this — it was just
    // missing these server-side relays)
    // ------------------------------------------------------

    socket.on("friend-request", ({ toId } = {}) => {
        if (!toId || !chatUserId) return;
        toId = String(toId).toLowerCase();
        if (toId === chatUserId) return;
        if (!onlineChatUsers.has(toId)) {
            // not connected right now: keep it until they join
            const store = readPendingFriendRequests();
            store[toId] = store[toId] || {};
            store[toId][chatUserId] = socket.data.name;
            writePendingFriendRequests(store);
        }
        io.to(toId).emit("friend-request", {
            fromId: chatUserId,
            fromName: socket.data.name
        });
    });
    // Find Friends: search EVERY registered account (online or not).
    // Empty search = the most recently active/registered people.
    socket.on("find-people", ({ query } = {}) => {
        if (!chatUserId) return;
        const q = String(query || "").trim().toLowerCase().slice(0, 40);
        const digits = q.replace(/\D/g, "");
        const registry = readUsersRegistry();
        const people = [];
        Object.entries(registry).forEach(([phoneKey, entry]) => {
            if (!entry || !entry.name) return;
            const id = String(entry.name).toLowerCase();
            if (id === chatUserId) return;
            const nameHit = q && id.includes(q);
            const phoneHit = digits.length >= 4 && String(phoneKey).replace(/\D/g, "").includes(digits);
            if (q && !nameHit && !phoneHit) return;
            const live = onlineChatUsers.get(id);
            people.push({
                id,
                name: entry.name,
                // a phone number is only returned when the searcher typed it
                phone: phoneHit ? phoneKey : null,
                avatar: live ? live.avatar || null : null,
                online: !!live && isOnlineVisibleToOthers(id),
                at: entry.updatedAt || 0
            });
        });
        people.sort((a, b) => (b.online - a.online) || (b.at - a.at));
        socket.emit("people-results", {
            query: q,
            people: people.slice(0, 40).map(({ at, ...person }) => person)
        });
    });

    socket.on("friend-request-response", ({ fromId, accept } = {}) => {

        if (!fromId || !chatUserId) return;

        if (accept) {
            io.to(fromId).emit("friend-request-accepted", {
                userId: chatUserId,
                name: socket.data.name,
                avatar:
                    onlineChatUsers.has(chatUserId)
                        ? onlineChatUsers.get(chatUserId).avatar
                        : null
            });
        } else {
            io.to(fromId).emit("friend-request-declined", { userId: chatUserId });
        }
    });

    socket.on("friend-remove", ({ toId } = {}) => {

        if (!toId || !chatUserId) return;

        // let the other person's client drop them from its friend
        // list too, so removing a friend is a two-way action
        io.to(toId).emit("friend-removed", { userId: chatUserId });
    });

    socket.on("delete-message", ({ toId, messageId }) => {

        if (!toId || !messageId || !chatUserId) return;

        removeStoredMessage(chatUserId, toId, messageId);

        for (const live of [...liveSessions.values()]) {
            if (live.messageId === messageId) endLiveSession(live, "deleted");
        }

        const payload = {
            messageId,
            fromId: chatUserId,
            toId
        };

        // tell the other participant(s) it's gone, and echo back to
        // the sender so both sides swap the bubble for a "deleted" placeholder
        socket.to(toId).emit("message-deleted", payload);
        socket.emit("message-deleted", payload);
    });

    // edit the text of a message you sent, same 15-minute window and
    // "pencil + Edited label" behaviour as WhatsApp
    socket.on("edit-message", ({ toId, messageId, newText } = {}) => {

        if (!toId || !messageId || !chatUserId) return;

        const text = String(newText || "").trim().slice(0, 4000);
        if (!text) return;

        const updated = editStoredMessage(chatUserId, toId, messageId, text);
        if (!updated) return;

        const payload = {
            messageId,
            toId,
            fromId: chatUserId,
            text: updated.text,
            editedAt: updated.editedAt
        };

        socket.to(toId).emit("message-edited", payload);
        socket.emit("message-edited", payload);
    });

    // star / unstar a message for the "Starred messages" panel
    socket.on("star-message", ({ toId, messageId, starred } = {}) => {

        if (!toId || !messageId || !chatUserId) return;

        const resolved = setStoredMessageStarred(chatUserId, toId, messageId, !!starred);
        if (resolved === null) return;

        socket.emit("message-starred", { toId, messageId, starred: resolved });
    });

    // every starred message across every conversation this user is in
    socket.on("get-starred-messages", () => {

        if (!chatUserId) return;

        socket.emit(
            "starred-messages",
            collectStarredMessagesForUser(chatUserId)
        );
    });

    socket.on("call-user", ({ toId, offer, callType }) => {

        if (!toId || !chatUserId) return;

        const fromId = chatUserId;
        const fromName = socket.data.name;

        io.to(toId).emit("incoming-call", { fromId, fromName, offer, callType });

        // keep the offer around for the length of a normal ring so a
        // reconnect (app opened from the notification) can still be
        // handed the call instead of finding it already gone, and so
        // the caller sees "no answer" instead of hanging forever if
        // it's genuinely never picked up
        clearPendingCall(toId);
        const timer = setTimeout(() => {
            pendingCalls.delete(toId);
            io.to(fromId).emit("call-rejected", { fromId: toId, reason: "no-answer" });
        }, CALL_RING_MS);

        pendingCalls.set(toId, { fromId, fromName, offer, callType, timer });

        // ring the phone even if it's locked/backgrounded/closed
        sendPushToUser(toId, {
            type: "call",
            title: fromName,
            body: callType === "video" ? "Incoming video call" : "Incoming voice call",
            fromId,
            fromName,
            callType
        });
    });

    socket.on("call-answer", ({ toId, answer }) => {
        clearPendingCall(chatUserId);
        io.to(toId).emit("call-answer", { fromId: chatUserId, answer });
    });

    socket.on("ice-candidate", ({ toId, candidate }) => {
        io.to(toId).emit("ice-candidate", { fromId: chatUserId, candidate });
    });

    // Mid-call ICE-restart renegotiation (used when a call gets stuck
    // "Reconnecting..." instead of recovering on its own) - plain
    // relays, same shape as call-user/call-answer above, just on their
    // own event names so they never get confused with a brand new
    // incoming call while one is already in progress.
    socket.on("call-renegotiate-offer", ({ toId, offer }) => {
        io.to(toId).emit("call-renegotiate-offer", { fromId: chatUserId, offer });
    });

    socket.on("call-renegotiate-answer", ({ toId, answer }) => {
        io.to(toId).emit("call-renegotiate-answer", { fromId: chatUserId, answer });
    });

    socket.on("call-reject", ({ toId }) => {
        clearPendingCall(chatUserId);
        io.to(toId).emit("call-rejected", { fromId: chatUserId });
    });

    // mute / camera / raised hand / reaction notices during a call
    socket.on("call-signal", ({ toId, type, value } = {}) => {
        if (!toId || !chatUserId) return;
        io.to(toId).emit("call-signal", { fromId: chatUserId, fromName: socket.data.name, type, value });
    });

    socket.on("call-end", ({ toId }) => {
        clearPendingCall(toId);
        clearPendingCall(chatUserId);
        io.to(toId).emit("call-ended", { fromId: chatUserId });
    });

    // client tells us about (or removes) a push subscription for this
    // browser/device once the user has granted Notification permission
    socket.on("push-subscribe", (subscription) => {
        if (chatUserId) addPushSubscription(chatUserId, subscription);
    });

    socket.on("push-unsubscribe", ({ endpoint } = {}) => {
        if (chatUserId && endpoint) removePushSubscription(chatUserId, endpoint);
    });


    // ------------------------------------------------------
    // GROUP CHAT MANAGEMENT
    // ------------------------------------------------------

    socket.on("create-group", ({ name, memberIds } = {}) => {

        if (!chatUserId) return;

        const safeName =
            String(name || "New Group").slice(0, 60).trim() || "New Group";

        const chosenIds =
            Array.isArray(memberIds)
                ? memberIds.filter(id => typeof id === "string" && id.trim())
                : [];

        const memberSet = new Set([chatUserId, ...chosenIds]);

        if (memberSet.size < 2) {
            socket.emit("group-error", { message: "Pick at least one other member." });
            return;
        }

        const group = {
            id: "g_" + nanoid(14),
            name: safeName,
            icon: null,
            description: "",
            adminsOnlyMessages: false,
            inviteCode: nanoid(10),
            memberIds: Array.from(memberSet),
            adminIds: [chatUserId],
            createdBy: chatUserId,
            createdByName: socket.data.name,
            createdAt: Date.now()
        };

        groupsStore.set(group.id, group);
        persistGroups();

        joinGroupRoomForMembers(group);

        io.to(group.id).emit("group-created", group);
    });

    socket.on("add-group-members", ({ groupId, memberIds } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group) return;

        if (!group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can add members." });
            return;
        }

        const newIds =
            (Array.isArray(memberIds) ? memberIds : [])
                .filter(id => typeof id === "string" && id.trim() && !group.memberIds.includes(id));

        if (!newIds.length) return;

        group.memberIds.push(...newIds);
        persistGroups();

        joinGroupRoomForMembers(group);

        io.to(group.id).emit("group-updated", group);
    });

    socket.on("remove-group-member", ({ groupId, memberId } = {}) => {

        if (!groupId || !memberId || !chatUserId) return;

        removeGroupMember(groupId, memberId, chatUserId, socket);
    });

    socket.on("leave-group", ({ groupId } = {}) => {

        if (!groupId || !chatUserId) return;

        removeGroupMember(groupId, chatUserId, chatUserId, socket);
    });

    socket.on("rename-group", ({ groupId, name } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) return;

        const safeName = String(name || "").slice(0, 60).trim();
        if (!safeName) return;

        group.name = safeName;
        persistGroups();

        io.to(group.id).emit("group-updated", group);
    });

    socket.on("get-my-groups", () => {

        if (!chatUserId) return;

        const mine =
            Array.from(groupsStore.values())
                .filter(g => g.memberIds.includes(chatUserId));

        socket.emit("my-groups", mine);
    });

    socket.on("set-group-description", ({ groupId, description } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can edit the group description." });
            return;
        }

        group.description = String(description || "").slice(0, 500).trim();
        persistGroups();

        io.to(group.id).emit("group-updated", group);
    });

    socket.on("set-group-icon", ({ groupId, iconUrl } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can change the group icon." });
            return;
        }

        group.icon = isSafeAvatarUrl(iconUrl) ? iconUrl : null;
        persistGroups();

        io.to(group.id).emit("group-updated", group);
    });

    // WhatsApp-style "make group admin" / "remove as admin"
    socket.on("promote-group-admin", ({ groupId, memberId } = {}) => {

        if (!groupId || !memberId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can promote members." });
            return;
        }

        if (!group.memberIds.includes(memberId)) return;
        if (!group.adminIds.includes(memberId)) group.adminIds.push(memberId);

        persistGroups();
        io.to(group.id).emit("group-updated", group);
    });

    socket.on("demote-group-admin", ({ groupId, memberId } = {}) => {

        if (!groupId || !memberId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can remove another admin." });
            return;
        }

        // never allow the last admin to be demoted - a group with
        // members but no admin at all could no longer be managed
        if (group.adminIds.length <= 1) {
            socket.emit("group-error", { message: "A group needs at least one admin." });
            return;
        }

        group.adminIds = group.adminIds.filter(id => id !== memberId);
        persistGroups();

        io.to(group.id).emit("group-updated", group);
    });

    // WhatsApp's "Send Messages" group permission - when on, only
    // admins can post and everyone else sees a read-only chat
    socket.on("set-group-send-permission", ({ groupId, adminsOnly } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can change this setting." });
            return;
        }

        group.adminsOnlyMessages = !!adminsOnly;
        persistGroups();

        io.to(group.id).emit("group-updated", group);
    });

    // any member can fetch the current invite link (created lazily
    // for groups that existed before this feature)
    socket.on("get-group-invite", ({ groupId } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.memberIds.includes(chatUserId)) return;

        if (!group.inviteCode) {
            group.inviteCode = nanoid(10);
            persistGroups();
        }

        socket.emit("group-invite", { groupId: group.id, code: group.inviteCode });
    });

    // admins can invalidate the old link and hand out a fresh one
    socket.on("revoke-group-invite", ({ groupId } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can reset the invite link." });
            return;
        }

        group.inviteCode = nanoid(10);
        persistGroups();

        socket.emit("group-invite", { groupId: group.id, code: group.inviteCode });
    });

    // admins can require new joiners (via the invite link) to be
    // approved before they're actually added to the group
    socket.on("set-group-join-approval", ({ groupId, required } = {}) => {

        if (!groupId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can change this." });
            return;
        }

        group.requireAdminApproval = !!required;
        if (!group.requireAdminApproval) group.pendingJoinRequests = [];

        persistGroups();

        io.to(group.id).emit("group-updated", group);
    });

    // joining a group via a shared invite link/code
    socket.on("join-group-via-invite", ({ code } = {}) => {

        if (!code || !chatUserId) return;

        const group =
            Array.from(groupsStore.values())
                .find(g => g.inviteCode === code);

        if (!group) {
            socket.emit("group-error", { message: "That invite link is invalid or has expired." });
            return;
        }

        if (group.memberIds.includes(chatUserId)) {
            joinGroupRoomForMembers(group);
            io.to(group.id).emit("group-updated", group);
            return;
        }

        if (group.requireAdminApproval) {

            if (!Array.isArray(group.pendingJoinRequests)) group.pendingJoinRequests = [];

            const already = group.pendingJoinRequests.find(r => r.userId === chatUserId);

            if (!already) {
                group.pendingJoinRequests.push({
                    userId: chatUserId,
                    name: socket.data.name,
                    requestedAt: Date.now()
                });
                persistGroups();

                // let every admin know someone is waiting, so any of
                // them (whichever is online) can approve/decline
                group.adminIds.forEach((adminId) => {
                    io.to(adminId).emit("group-join-request", {
                        groupId: group.id,
                        groupName: group.name,
                        userId: chatUserId,
                        name: socket.data.name
                    });
                });
            }

            socket.emit("group-join-pending", { groupId: group.id, groupName: group.name });
            return;
        }

        group.memberIds.push(chatUserId);
        persistGroups();

        joinGroupRoomForMembers(group);

        io.to(group.id).emit("group-updated", group);
    });

    // an admin approving or declining someone on the pending list
    socket.on("respond-group-join-request", ({ groupId, userId, approve } = {}) => {

        if (!groupId || !userId || !chatUserId) return;

        const group = groupsStore.get(groupId);
        if (!group || !group.adminIds.includes(chatUserId)) {
            socket.emit("group-error", { message: "Only admins can approve join requests." });
            return;
        }

        if (!Array.isArray(group.pendingJoinRequests)) group.pendingJoinRequests = [];

        const idx = group.pendingJoinRequests.findIndex(r => r.userId === userId);
        if (idx === -1) return;

        const request = group.pendingJoinRequests[idx];
        group.pendingJoinRequests.splice(idx, 1);

        if (approve) {

            if (!group.memberIds.includes(userId)) group.memberIds.push(userId);
            persistGroups();

            joinGroupRoomForMembers(group);

            io.to(userId).emit("group-join-approved", { groupId: group.id, groupName: group.name });
            io.to(group.id).emit("group-updated", group);

        } else {

            persistGroups();
            io.to(userId).emit("group-join-declined", { groupId: group.id, groupName: group.name });

        }

        // refresh every admin's pending list
        group.adminIds.forEach((adminId) => {
            io.to(adminId).emit("group-updated", group);
        });
    });


    // ------------------------------------------------------
    // MULTI-PARTY (GROUP) CALLING
    //
    // Same philosophy as the 1:1 call events above: the server
    // never tracks who's "in" a call - it only relays signaling
    // messages by id, and the clients build the actual mesh of
    // direct peer connections between each other. This is also
    // what "add a person to an ongoing call" runs on: adding
    // someone is just ringing one more id and handing them the
    // current participant list so they know who to connect to,
    // whether the call started as a 1:1 call or a group call.
    // ------------------------------------------------------

    // Ring `toId` to join `callId`. `participantIds`/`participantNames`
    // is a snapshot of who's already on the call, provided by the
    // inviter, so the invitee knows who to connect to once they accept.
    socket.on("call-add-participant", ({ toId, callId, callType, participantIds, participantNames, isGroupCall, groupName, groupId } = {}) => {

        if (!toId || !callId || !chatUserId) return;

        io.to(toId).emit("call-add-invite", {
            fromId: chatUserId,
            fromName: socket.data.name,
            callId,
            callType,
            participantIds: Array.isArray(participantIds) ? participantIds : [],
            participantNames: Array.isArray(participantNames) ? participantNames : [],
            isGroupCall: !!isGroupCall,
            groupName: typeof groupName === "string" ? groupName.slice(0, 60) : null,
            groupId: typeof groupId === "string" ? groupId : null
        });
    });

    socket.on("call-add-decline", ({ toId, callId } = {}) => {

        if (!toId || !callId || !chatUserId) return;

        io.to(toId).emit("call-add-declined", { fromId: chatUserId, callId });
    });

    // Direct pairwise offer/answer/ICE between two participants
    // already (or about to be) in the same multi-party call.
    socket.on("group-peer-offer", ({ toId, callId, offer } = {}) => {

        if (!toId || !callId || !chatUserId) return;

        io.to(toId).emit("group-peer-offer", {
            fromId: chatUserId,
            fromName: socket.data.name,
            callId,
            offer
        });
    });

    socket.on("group-peer-answer", ({ toId, callId, answer } = {}) => {

        if (!toId || !callId || !chatUserId) return;

        io.to(toId).emit("group-peer-answer", { fromId: chatUserId, callId, answer });
    });

    socket.on("group-peer-ice", ({ toId, callId, candidate } = {}) => {

        if (!toId || !callId || !chatUserId) return;

        io.to(toId).emit("group-peer-ice", { fromId: chatUserId, callId, candidate });
    });

    // One participant leaving a multi-party call - only that one
    // peer connection needs to be torn down on the other end, not
    // a whole "room" (there isn't one; it's a pure mesh of relays).
    socket.on("group-peer-bye", ({ toId, callId } = {}) => {

        if (!toId || !callId || !chatUserId) return;

        io.to(toId).emit("group-peer-bye", { fromId: chatUserId, callId });
    });


    // ------------------------------------------------------
    // BLOCK USER / CLEAR CHAT
    // ------------------------------------------------------

    socket.on("block-user", ({ userId } = {}) => {

        if (!userId || !chatUserId) return;

        const store = readBlockedStore();
        if (!Array.isArray(store[chatUserId])) store[chatUserId] = [];

        if (!store[chatUserId].includes(userId)) {
            store[chatUserId].push(userId);
            writeBlockedStore(store);
        }
    });

    socket.on("unblock-user", ({ userId } = {}) => {

        if (!userId || !chatUserId) return;

        const store = readBlockedStore();
        if (!Array.isArray(store[chatUserId])) return;

        store[chatUserId] = store[chatUserId].filter(id => id !== userId);
        writeBlockedStore(store);

        socket.emit("blocked-contacts", store[chatUserId]);
    });

    // ids this user has blocked, for the Privacy & security panel
    socket.on("get-blocked-contacts", () => {

        if (!chatUserId) return;

        const store = readBlockedStore();
        socket.emit("blocked-contacts", Array.isArray(store[chatUserId]) ? store[chatUserId] : []);
    });

    // ------------------------------------------------------
    // PRIVACY & SECURITY (last seen visibility, read receipts)
    // ------------------------------------------------------

    socket.on("get-privacy-settings", () => {

        if (!chatUserId) return;
        socket.emit("privacy-settings", getPrivacyPrefs(chatUserId));
    });

    socket.on("set-privacy-settings", (payload = {}) => {

        if (!chatUserId) return;

        const current = getPrivacyPrefs(chatUserId);

        const next = {
            lastSeen: payload.lastSeen === "nobody" ? "nobody" : "everyone",
            online: payload.online === "everyone" ? "everyone" : "same",
            readReceipts: payload.readReceipts !== false
        };

        // avoid a needless disk write when nothing actually changed
        if (
            current.lastSeen === next.lastSeen &&
            current.online === next.online &&
            current.readReceipts === next.readReceipts
        ) {
            socket.emit("privacy-settings", current);
            return;
        }

        const store = readPrivacyStore();
        store[chatUserId] = next;
        writePrivacyStore(store);

        socket.emit("privacy-settings", next);

        // the online setting changes who's allowed to see this user in
        // the live presence list, so everyone's list needs recomputing
        if (current.online !== next.online || current.lastSeen !== next.lastSeen) {
            broadcastChatUserList();
        }
    });

    // last seen is fetched on demand (only when a chat is opened),
    // same as WhatsApp, rather than broadcast to everyone up front,
    // and only handed over if the target hasn't hidden it
    socket.on("get-last-seen", ({ userId } = {}) => {

        if (!userId || !chatUserId) return;

        const prefs = getPrivacyPrefs(userId);

        if (prefs.lastSeen === "nobody") {
            socket.emit("last-seen", { userId, lastSeen: null });
            return;
        }

        const store = readLastSeenStore();
        socket.emit("last-seen", { userId, lastSeen: store[userId] || null });
    });

    // phone numbers for the people in your chat list, so "View contact"
    // and the chat rows can show a number even while that person is
    // offline (the online list only carries numbers for people who are
    // connected right now). Numbers come from the accounts registry,
    // which is keyed by phone and stores the account name; a user's id
    // is their lower-cased name.
    socket.on("get-contact-info", ({ ids } = {}) => {

        if (!chatUserId || !Array.isArray(ids)) return;

        const registry = readUsersRegistry();
        const phoneByName = {};

        Object.entries(registry).forEach(([phoneKey, entry]) => {
            if (entry && entry.name) {
                phoneByName[String(entry.name).toLowerCase()] = phoneKey;
            }
        });

        const contacts = {};

        ids.slice(0, 500).forEach((rawId) => {

            const id = String(rawId || "");
            if (!id || isGroupId(id)) return;

            const live = onlineChatUsers.get(id);
            const phone = (live && live.phone) || phoneByName[id] || null;

            if (phone) contacts[id] = { phone };
        });

        socket.emit("contact-info", { contacts });
    });

    socket.on("clear-chat", ({ chatId, deleteStarred } = {}) => {

        if (!chatId || !chatUserId) return;

        const store = readChatHistoryStore();
        const key = isGroupId(chatId) ? chatId : conversationKey(chatUserId, chatId);
        const convo = getOrCreateConversation(store, key);

        convo.messages = deleteStarred
            ? []
            : convo.messages.filter(m => m.starred);

        writeChatHistoryStore(store);
    });


    // ------------------------------------------------------
    // STATUS / STORIES
    // ------------------------------------------------------

    socket.on("get-statuses", () => {

        if (!chatUserId) return;

        const store = readStatusesStore();
        if (pruneExpiredStatuses(store)) writeStatusesStore(store);

        socket.emit("statuses", buildStatusGroups(store));
    });

    socket.on("post-status", (payload = {}) => {

        if (!chatUserId) return;

        const kind = payload.kind === "media" ? "media" : "text";

        const update = {
            id: nanoid(10),
            kind,
            text: kind === "text" ? String(payload.text || "").slice(0, 700) : null,
            color: kind === "text" ? String(payload.color || "green").slice(0, 20) : null,
            url: kind === "media" && isSafeAvatarUrl(payload.url) ? payload.url : null,
            caption: kind === "media" ? String(payload.caption || "").slice(0, 300) : null,
            privacy: typeof payload.privacy === "string" ? payload.privacy.slice(0, 30) : "contacts",
            time: Date.now(),
            viewers: [],
            likes: []
        };

        if (kind === "text" && !update.text) return;
        if (kind === "media" && !update.url) return;

        const store = readStatusesStore();
        pruneExpiredStatuses(store);

        const ownerAvatar =
            (onlineChatUsers.has(chatUserId) && onlineChatUsers.get(chatUserId).avatar) || null;

        if (!store[chatUserId]) store[chatUserId] = { name: socket.data.name, avatar: ownerAvatar, updates: [] };
        store[chatUserId].name = socket.data.name;
        store[chatUserId].avatar = ownerAvatar;
        store[chatUserId].updates.push(update);

        writeStatusesStore(store);

        // just a "something changed, go re-fetch" ping - the client
        // re-requests the full list on receipt (see requestStatuses())
        io.emit("status-posted", { ownerId: chatUserId });
    });

    socket.on("view-status", ({ statusId, ownerId } = {}) => {

        if (!statusId || !ownerId || !chatUserId) return;

        const store = readStatusesStore();
        const owner = store[ownerId];
        const update = owner && owner.updates.find(u => u.id === statusId);

        if (!update) return;

        if (!Array.isArray(update.viewers)) update.viewers = [];

        if (!update.viewers.some(v => v.id === chatUserId)) {
            update.viewers.push({ id: chatUserId, name: socket.data.name, at: Date.now() });
            writeStatusesStore(store);
        }

        // lets the owner's own open viewer live-update its view count
        io.to(ownerId).emit("status-posted", { ownerId });
    });

    socket.on("like-status", ({ statusId, ownerId } = {}) => {

        if (!statusId || !ownerId || !chatUserId) return;

        const store = readStatusesStore();
        const owner = store[ownerId];
        const update = owner && owner.updates.find(u => u.id === statusId);

        if (!update) return;

        if (!Array.isArray(update.likes)) update.likes = [];

        const alreadyLiked = update.likes.some(l => l.id === chatUserId);

        if (alreadyLiked) {
            update.likes = update.likes.filter(l => l.id !== chatUserId);
        } else {
            update.likes.push({ id: chatUserId, name: socket.data.name, at: Date.now() });
        }

        writeStatusesStore(store);

        // lets the owner's own open viewer (and the liker) live-update
        io.to(ownerId).emit("status-posted", { ownerId });
        socket.emit("status-posted", { ownerId });
    });

    socket.on("delete-status", ({ statusId } = {}) => {

        if (!statusId || !chatUserId) return;

        const store = readStatusesStore();
        const owner = store[chatUserId];
        if (!owner) return;

        owner.updates = owner.updates.filter(u => u.id !== statusId);
        if (!owner.updates.length) delete store[chatUserId];

        writeStatusesStore(store);

        io.emit("status-posted", { ownerId: chatUserId });
    });


    // ------------------------------------------------------
    // CHANNELS
    // (one-way broadcast rooms - reuses the exact same
    // memberIds/adminIds shape groups already use, so
    // chat-message/typing/etc. keep working unchanged once a
    // channel id is passed in as `toId`)
    // ------------------------------------------------------

    socket.on("get-channels", () => {

        if (!chatUserId) return;

        socket.emit("channels-list", Object.values(readChannelsStore()));
    });

    socket.on("create-channel", ({ name, description, icon } = {}) => {

        if (!chatUserId) return;

        const safeName = String(name || "New Channel").slice(0, 60).trim() || "New Channel";

        const channel = {
            id: "ch_" + nanoid(14),
            name: safeName,
            description: String(description || "").slice(0, 300),
            icon: isSafeAvatarUrl(icon) ? icon : null,
            createdBy: chatUserId,
            createdByName: socket.data.name,
            createdAt: Date.now(),
            memberIds: [chatUserId],
            adminIds: [chatUserId]
        };

        const store = readChannelsStore();
        store[channel.id] = channel;
        writeChannelsStore(store);

        socket.join(channel.id);

        io.emit("channels-list", Object.values(store));
    });


    // ------------------------------------------------------
    // COMMUNITIES
    // (a named collection of existing groups)
    // ------------------------------------------------------

    socket.on("get-communities", () => {

        if (!chatUserId) return;

        socket.emit("communities-list", Object.values(readCommunitiesStore()));
    });

    socket.on("create-community", ({ name, description, icon, groupIds } = {}) => {

        if (!chatUserId) return;

        const safeName = String(name || "New Community").slice(0, 60).trim() || "New Community";

        const community = {
            id: "cm_" + nanoid(14),
            name: safeName,
            description: String(description || "").slice(0, 300),
            icon: isSafeAvatarUrl(icon) ? icon : null,
            groupIds: Array.isArray(groupIds) ? groupIds.filter(id => groupsStore.has(id)) : [],
            createdBy: chatUserId,
            createdByName: socket.data.name,
            createdAt: Date.now()
        };

        const store = readCommunitiesStore();
        store[community.id] = community;
        writeCommunitiesStore(store);

        io.emit("communities-list", Object.values(store));
    });


    // ------------------------------------------------------
    // LINK A DEVICE (QR code, both directions - see the
    // pendingDeviceLinks comment near onlineChatUsers above)
    // ------------------------------------------------------

    // A signed-out device (the join screen) asks for a code to show
    // as a QR. Any already signed-in device can scan it to sign this
    // one into the same account.
    socket.on("request-device-link-code", () => {

        if (chatUserId) return; // only the join screen needs this

        const code = generateDeviceLinkCode();

        const timer = setTimeout(() => {
            pendingDeviceLinks.delete(code);
            socket.emit("device-link-code-expired", { code });
        }, DEVICE_LINK_CODE_TTL_MS);

        pendingDeviceLinks.set(code, { kind: "await-scan", socketId: socket.id, timer });

        socket.emit("device-link-code", { code, expiresInMs: DEVICE_LINK_CODE_TTL_MS });
    });

    // An already signed-in device scanned another device's QR code -
    // confirm it and hand that other device this same account.
    socket.on("confirm-device-link", ({ code } = {}) => {

        if (!chatUserId || !socket.data.phone) {
            socket.emit("device-link-error", {
                message: "You need to be signed in to link another device."
            });
            return;
        }

        const safeCode = String(code || "").trim().toUpperCase();
        const pending = safeCode ? pendingDeviceLinks.get(safeCode) : null;

        if (!pending || pending.kind !== "await-scan") {
            socket.emit("device-link-error", {
                message: "That code has expired. Ask the other device to show a new QR code."
            });
            return;
        }

        const targetSocket = io.sockets.sockets.get(pending.socketId);
        clearPendingDeviceLink(safeCode);

        if (!targetSocket) {
            socket.emit("device-link-error", {
                message: "That device is no longer waiting to be linked."
            });
            return;
        }

        deviceLinkApprovedSockets.add(targetSocket.id);

        targetSocket.emit("device-link-approved", {
            phone: socket.data.phone,
            name: socket.data.name
        });

        socket.emit("device-link-confirmed", { name: socket.data.name });
    });

    // A signed-in device generates a code for its own account and
    // shows it as a QR. A signed-out device can scan and redeem it
    // directly, no second device needed to confirm.
    socket.on("generate-account-link-code", () => {

        if (!chatUserId || !socket.data.phone) {
            socket.emit("device-link-error", {
                message: "You need to be signed in to generate a linking QR code."
            });
            return;
        }

        const code = generateDeviceLinkCode();
        const phone = socket.data.phone;
        const name = socket.data.name;
        const generatorSocketId = socket.id;

        const timer = setTimeout(() => {
            pendingDeviceLinks.delete(code);
        }, DEVICE_LINK_CODE_TTL_MS);

        pendingDeviceLinks.set(code, { kind: "await-redeem", phone, name, generatorSocketId, timer });

        socket.emit("device-link-code", { code, expiresInMs: DEVICE_LINK_CODE_TTL_MS });
    });

    // A signed-out device scanned a code generated by a signed-in
    // device's account - sign this one into that same account.
    socket.on("redeem-device-link-code", ({ code } = {}) => {

        if (chatUserId) return; // only the join screen redeems these

        const safeCode = String(code || "").trim().toUpperCase();
        const pending = safeCode ? pendingDeviceLinks.get(safeCode) : null;

        if (!pending || pending.kind !== "await-redeem") {
            socket.emit("device-link-error", {
                message: "That QR code has expired. Generate a new one on the signed-in device."
            });
            return;
        }

        clearPendingDeviceLink(safeCode);
        deviceLinkApprovedSockets.add(socket.id);

        socket.emit("device-link-approved", {
            phone: pending.phone,
            name: pending.name
        });

        const generatorSocket = io.sockets.sockets.get(pending.generatorSocketId);
        if (generatorSocket) {
            generatorSocket.emit("device-link-code-redeemed");
        }
    });


    // ------------------------------------------------------
    // MESSAGE CONTEXT MENU (right-click / long-press)
    // Only "star" needs a server round-trip: reply/copy are
    // handled entirely client-side, and pin/delete already have
    // their own dedicated events higher up in this file.
    // ------------------------------------------------------

    socket.on("disconnect", (reason) => {

        deviceLinkApprovedSockets.delete(socket.id);

        for (const [code, pending] of pendingDeviceLinks) {
            if (pending.kind === "await-scan" && pending.socketId === socket.id) {
                clearPendingDeviceLink(code);
            }
        }

        if (!chatUserId || !onlineChatUsers.has(chatUserId)) return;

        const userKey = chatUserId;

        // another device is still connected under this account - they're
        // still online. Point direct-socket lookups at a remaining one
        // and don't mark them offline.
        if (hasActiveSocket(userKey)) {

            const room = io.sockets.adapter.rooms.get(userKey);
            const remainingId = room ? [...room][0] : null;
            const entry = onlineChatUsers.get(userKey);

            if (entry && remainingId) entry.socketId = remainingId;

            return;
        }

        // "client namespace disconnect" is what the server sees when the
        // client itself called socket.disconnect() - which our own
        // "pagehide" handler on the client only does for an intentional
        // tab close/navigation (not a backgrounded tab or a dropped
        // connection). We can trust that one: skip the grace window and
        // mark them offline right away instead of waiting 45s.
        if (reason === "client namespace disconnect") {
            cancelPendingOffline(userKey);
            dropUserOffline(userKey);
            return;
        }

        // any other reason (ping timeout, transport close, transport
        // error) could just as easily be a locked phone or a brief
        // network blip, and they're still reachable by push - so don't
        // drop them offline immediately. Only actually go offline if
        // they haven't reconnected by the end of the grace window.
        cancelPendingOffline(userKey);

        const timer = setTimeout(() => {

            pendingOfflineTimers.delete(userKey);
            dropUserOffline(userKey);

        }, PRESENCE_GRACE_MS);

        pendingOfflineTimers.set(userKey, timer);
    });
});


// ---------------------------------------------------------
// GROUPS (group chat + group calls)
// Groups are persisted the same lightweight way as the users
// registry/chat history above (best-effort disk store in the
// OS temp dir). A group is also a Socket.io "room": every
// member's socket joins a room named after the group's id, so
// all of the existing 1:1 relays below (chat-message, typing,
// react-message, pin-message, delete-message, disappearing)
// work for groups with NO changes to their own logic - they
// already just do `io.to(toId)`/`socket.to(toId)`, and toId is
// simply a group id instead of a person's id.
//
// Group ids always start with "g_" so a plain membership check
// (isGroupId) never needs a lookup, and can never collide with
// a user id (which is just a lowercased display name).
// ---------------------------------------------------------

const groupsFile =
    path.join(storeFolder, "site-chat-groups.json");

const groupsStore = new Map();

function isGroupId(id) {
    return typeof id === "string" && id.startsWith("g_");
}

// fills in fields that didn't exist yet when this group was first
// created (older groups on disk, or groups from before a feature
// like description/invite links/admin-only mode was added)
function normalizeGroup(group) {

    if (typeof group.icon === "undefined") group.icon = null;
    if (typeof group.description !== "string") group.description = "";
    if (typeof group.adminsOnlyMessages !== "boolean") group.adminsOnlyMessages = false;
    if (typeof group.inviteCode !== "string" || !group.inviteCode) group.inviteCode = nanoid(10);

    return group;
}

function loadGroupsFromDisk() {

    try {

        if (!fs.existsSync(groupsFile)) return;

        const raw = fs.readFileSync(groupsFile, "utf8");
        if (!raw.trim()) return;

        const data = JSON.parse(raw);
        if (!data || typeof data !== "object") return;

        Object.values(data).forEach(group => {
            if (group && group.id) groupsStore.set(group.id, normalizeGroup(group));
        });

    } catch (error) {

        console.error("Unable to read groups store:", error.message);
    }
}

function persistGroups() {

    try {

        const plain = {};
        groupsStore.forEach((group, id) => { plain[id] = group; });

        fs.writeFileSync(
            groupsFile,
            JSON.stringify(plain, null, 2),
            "utf8"
        );

    } catch (error) {

        console.error("Unable to write groups store:", error.message);
    }
}

loadGroupsFromDisk();

// Joins every currently-online member of a group to its room -
// safe to call repeatedly (Socket.io no-ops joining a room you're
// already in).
function joinGroupRoomForMembers(group) {

    group.memberIds.forEach(memberId => {

        const info = onlineChatUsers.get(memberId);
        if (!info) return;

        const memberSocket = io.sockets.sockets.get(info.socketId);
        if (memberSocket) memberSocket.join(group.id);
    });
}

// Shared by both "leave-group" (self) and "remove-group-member"
// (admin acting on someone else).
function removeGroupMember(groupId, memberId, requestedBy, requestedBySocket) {

    const group = groupsStore.get(groupId);
    if (!group) return;

    const isSelf = memberId === requestedBy;

    if (!isSelf && !group.adminIds.includes(requestedBy)) {
        if (requestedBySocket) {
            requestedBySocket.emit("group-error", { message: "Only admins can remove members." });
        }
        return;
    }

    if (!group.memberIds.includes(memberId)) return;

    group.memberIds = group.memberIds.filter(id => id !== memberId);
    group.adminIds = group.adminIds.filter(id => id !== memberId);

    // keep the group from ending up with members but no admin
    if (group.adminIds.length === 0 && group.memberIds.length > 0) {
        group.adminIds.push(group.memberIds[0]);
    }

    const info = onlineChatUsers.get(memberId);
    if (info) {
        const memberSocket = io.sockets.sockets.get(info.socketId);
        if (memberSocket) memberSocket.leave(groupId);
    }

    if (group.memberIds.length === 0) {
        groupsStore.delete(groupId);
    }

    persistGroups();

    io.to(memberId).emit(isSelf ? "left-group" : "removed-from-group", { groupId });

    if (group.memberIds.length > 0) {
        io.to(groupId).emit("group-updated", group);
    }
}


// ---------------------------------------------------------
// DISAPPEARING MESSAGES CLEANUP
// runs periodically so messages vanish for everyone even if
// neither participant has the chat open right now
// ---------------------------------------------------------

function pruneDisappearingMessagesNow() {

    const store = readChatHistoryStore();
    const removedByKey = pruneExpiredMessages(store);

    if (!Object.keys(removedByKey).length) return;

    writeChatHistoryStore(store);

    for (const key of Object.keys(removedByKey)) {

        const [userA, userB] = key.split("::");

        for (const messageId of removedByKey[key]) {

            const payload = { messageId, fromId: "system", toId: userB };

            io.to(userA).emit("message-deleted", { ...payload, toId: userA });
            io.to(userB).emit("message-deleted", { ...payload, toId: userB });
        }
    }
}

setInterval(pruneDisappearingMessagesNow, 60 * 1000);


/*
=========================================================
SITE CHAT - EXTRA FEATURES
(status/stories, channels, communities, blocking, clear
chat, and the message right-click/long-press menu. These
were fully built on the client (nodi.html/client.js) but
had no server-side handlers at all, so every one of these
buttons silently did nothing. They're persisted the same
lightweight way as the users registry/chat history/groups
above: a best-effort JSON file in the OS temp dir - good
enough for a single server instance without a real DB.

NOTE ON PRIVACY: like friends (see FRIEND REQUESTS above),
this server doesn't keep a persistent contacts graph - that
lives only in each client's localStorage. So a status's
"My contacts" / "Only share with..." privacy option is
stored but not enforced server-side; every status is
visible to every signed-in user for now. Real per-viewer
privacy would need a server-side contacts list, which is a
bigger change than this pass covers.
=========================================================
*/

const statusesFile = path.join(storeFolder, "site-chat-statuses.json");
const channelsFile = path.join(storeFolder, "site-chat-channels.json");
const communitiesFile = path.join(storeFolder, "site-chat-communities.json");
const blockedUsersFile = path.join(storeFolder, "site-chat-blocked.json");
const lastSeenFile = path.join(storeFolder, "site-chat-last-seen.json");
const userPrivacyFile = path.join(storeFolder, "site-chat-privacy.json");

const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1000; // stories disappear after 24h

function readJsonStore(file, fallback) {

    try {

        if (!fs.existsSync(file)) return fallback;

        const raw = fs.readFileSync(file, "utf8");
        if (!raw.trim()) return fallback;

        const data = JSON.parse(raw);
        return (data && typeof data === "object") ? data : fallback;

    } catch (error) {

        console.error(`Unable to read ${path.basename(file)}:`, error.message);
        return fallback;
    }
}

function writeJsonStore(file, data) {

    try {

        fs.writeFileSync(file, JSON.stringify(data), "utf8");

    } catch (error) {

        console.error(`Unable to write ${path.basename(file)}:`, error.message);
    }
}

// ---- statuses / stories ----

function readStatusesStore() { return readJsonStore(statusesFile, {}); }
function writeStatusesStore(store) { writeJsonStore(statusesFile, store); }

// drops updates older than STATUS_LIFETIME_MS; returns true if anything
// was actually removed, so callers only write back to disk when needed
function pruneExpiredStatuses(store) {

    const now = Date.now();
    let changed = false;

    for (const ownerId of Object.keys(store)) {

        const owner = store[ownerId];
        if (!owner || !Array.isArray(owner.updates)) continue;

        const kept = owner.updates.filter(u => (u.time + STATUS_LIFETIME_MS) > now);

        if (kept.length !== owner.updates.length) changed = true;

        if (kept.length) owner.updates = kept;
        else delete store[ownerId];
    }

    return changed;
}

// shapes the store into the array-of-groups the client's status list
// (and viewer) expects, most recently updated owner first
function buildStatusGroups(store) {

    return Object.keys(store)
        .map(ownerId => ({
            id: ownerId,
            name: store[ownerId].name,
            avatar: store[ownerId].avatar || null,
            updates: store[ownerId].updates
        }))
        .filter(group => group.updates.length)
        .sort((a, b) => {

            const aLatest = a.updates[a.updates.length - 1].time;
            const bLatest = b.updates[b.updates.length - 1].time;

            return bLatest - aLatest;
        });
}

// ---- channels ----

function readChannelsStore() { return readJsonStore(channelsFile, {}); }
function writeChannelsStore(store) { writeJsonStore(channelsFile, store); }

// ---- communities ----

function readCommunitiesStore() { return readJsonStore(communitiesFile, {}); }
function writeCommunitiesStore(store) { writeJsonStore(communitiesFile, store); }

// ---- blocking ----

function readBlockedStore() { return readJsonStore(blockedUsersFile, {}); }
function writeBlockedStore(store) { writeJsonStore(blockedUsersFile, store); }

// true once EITHER side has blocked the other - blocking is treated as
// mutual (like WhatsApp: once blocked, neither side's messages reach
// the other) rather than a one-way mute
function isBlockedPair(store, a, b) {

    const listA = Array.isArray(store[a]) ? store[a] : [];
    const listB = Array.isArray(store[b]) ? store[b] : [];

    return listA.includes(b) || listB.includes(a);
}

// ---- last seen ----

function readLastSeenStore() { return readJsonStore(lastSeenFile, {}); }
function writeLastSeenStore(store) { writeJsonStore(lastSeenFile, store); }

// ---- privacy settings (last seen visibility, online visibility, read receipts) ----

// "online" mirrors WhatsApp's "Who can see when I'm online":
// "same" ties it to the lastSeen setting above, "everyone" shows
// the online dot regardless of the lastSeen choice.
const DEFAULT_PRIVACY = { lastSeen: "everyone", online: "same", readReceipts: true };

function readPrivacyStore() { return readJsonStore(userPrivacyFile, {}); }
function writePrivacyStore(store) { writeJsonStore(userPrivacyFile, store); }

function getPrivacyPrefs(userId) {
    const store = readPrivacyStore();
    return { ...DEFAULT_PRIVACY, ...(store[userId] || {}) };
}

// whether userId's online status is allowed to be shown to other
// people at all (used to build everyone else's presence list)
function isOnlineVisibleToOthers(userId) {
    const prefs = getPrivacyPrefs(userId);
    if (prefs.online === "everyone") return true;
    return prefs.lastSeen === "everyone";
}


/*
=========================================================
READ ARTICLES
=========================================================

isArticleExpired() and the filter inside readArticles() mean
an article disappears from every API response the instant it
expires - not just after the next scheduled ai-updater.js
sweep, which can be up to UPDATE_INTERVAL_MINUTES away. The
file on disk still holds the expired row until that next sweep
physically deletes it (or until pruneExpiredArticlesFile()
below runs), but nothing expired is ever served in the
meantime.

An article is considered expired the same way ai-updater.js's
pruneExpiredArticles() decides it:
  1. If it has an explicit expiresAt (or legacy "deadline"),
     that date rules.
  2. Otherwise, once it's older than its category's fallback
     max age (FALLBACK_EXPIRY_DAYS below - kept identical to
     the constant of the same name in ai-updater.js) it counts
     as expired too. Without this, articles that never get an
     explicit expiry date from the AI would never expire here,
     even though the full AI refresh does age them out
     eventually - this keeps the two in sync at all times, not
     just once every UPDATE_INTERVAL_MINUTES.
*/

const FALLBACK_EXPIRY_DAYS = {

    "HELB": 150,

    "KUCCPS": 120,

    "Scholarships": 120,

    "Jobs": 45,

    "University Alerts": 14,

    "Internships": 45,

    "Attachments": 45,

    "Competitions": 60
};

function isArticleExpired(
    article,
    now
) {

    const explicitExpiry =
        article.expiresAt ||
        article.deadline;

    if (explicitExpiry) {

        // A date with no time means "until the end of that day in
        // Kenya" - same rule as parseExpiry() in ai-updater.js.
        const expiry =
            new Date(
                /^\d{4}-\d{2}-\d{2}$/.test(String(explicitExpiry))
                    ? `${explicitExpiry}T23:59:59+03:00`
                    : explicitExpiry
            );

        // An unreadable date falls through to the age rule below.
        if (!isNaN(expiry)) {

            return expiry < now;
        }
    }

    const fallbackDays =
        FALLBACK_EXPIRY_DAYS[
            article.category
        ];

    if (!fallbackDays) {

        return false;
    }

    const reference =
        article.date ||
        article.updated ||
        article.lastChecked ||
        article.publishedDate ||
        article.updatedAt;

    if (!reference) {

        return false;
    }

    const referenceDate =
        new Date(reference);

    if (isNaN(referenceDate)) {

        return false;
    }

    const ageInDays =
        (now - referenceDate) /
        (1000 * 60 * 60 * 24);

    return ageInDays > fallbackDays;
}


// How often the cheap, AI-free expiry sweep below runs. Separate
// from UPDATE_INTERVAL_MINUTES (which paces the expensive AI
// refresh) so this can run much more often without touching any
// AI provider or its rate limits.
const EXPIRY_SWEEP_INTERVAL_MINUTES =
    Number(
        process.env.EXPIRY_SWEEP_INTERVAL_MINUTES || 5
    );

function pruneExpiredArticlesFile() {

    try {

        if (
            !fs.existsSync(
                articlesFile
            )
        ) {

            return;
        }

        const raw =
            fs.readFileSync(
                articlesFile,
                "utf8"
            );

        if (!raw.trim()) {

            return;
        }

        const data =
            JSON.parse(raw);

        if (
            !Array.isArray(data)
        ) {

            return;
        }

        const now =
            new Date();

        const kept =
            data.filter(
                article =>
                    !isArticleExpired(
                        article,
                        now
                    )
            );

        if (
            kept.length ===
            data.length
        ) {

            return;
        }

        fs.writeFileSync(
            articlesFile,
            JSON.stringify(
                kept,
                null,
                2
            ),
            "utf8"
        );

        console.log(
            `Expiry sweep: removed ${data.length - kept.length} ` +
            `expired article(s), ${kept.length} remain.`
        );

    } catch (error) {

        console.error(
            "Expiry sweep failed:",
            error.message
        );
    }
}

function readArticles() {

    try {

        if (
            !fs.existsSync(
                articlesFile
            )
        ) {

            return [];
        }

        const raw =
            fs.readFileSync(
                articlesFile,
                "utf8"
            );

        if (!raw.trim()) {

            return [];
        }

        const data =
            JSON.parse(raw);

        if (
            !Array.isArray(data)
        ) {

            return [];
        }

        const now =
            new Date();

        return data.filter(
            article =>
                !isArticleExpired(
                    article,
                    now
                )
        );

    } catch (error) {

        console.error(
            "Article database error:",
            error.message
        );

        return [];
    }
}


/*
=========================================================
SORT ARTICLES
=========================================================
*/

function sortArticles(articles) {

    return [...articles].sort(
        (a, b) => {

            const dateA =
                new Date(
                    a.date ||
                    a.updated ||
                    0
                ).getTime();

            const dateB =
                new Date(
                    b.date ||
                    b.updated ||
                    0
                ).getTime();

            return dateB - dateA;
        }
    );
}


/*
=========================================================
LIVE CONTEXT FOR CAMPUS AI
=========================================================
*/

function buildLiveContext(
    userMessage
) {

    const articles =
        sortArticles(
            readArticles()
        );

    if (!articles.length) {

        return "";
    }

    const query =
        String(
            userMessage || ""
        )
            .toLowerCase();

    const categories = [
        "University Alerts",
        "HELB",
        "KUCCPS",
        "Scholarships",
        "Jobs"
    ];

    const perCategoryLimit = 2;

    let sections = "";

    for (
        const category of categories
    ) {

        const items =
            articles
                .filter(
                    article =>
                        article.category ===
                        category
                )
                .slice(
                    0,
                    perCategoryLimit
                );

        if (!items.length) {
            continue;
        }

        sections +=
            `\n--- ${category} (most recent) ---\n`;

        for (
            const item of items
        ) {

            sections +=
                `\n* ${item.title}\n` +
                `  Date: ${item.date || "unknown"}\n` +
                `  Summary: ${String(item.summary || "").substring(0, 120)}\n` +
                `  Source: ${item.sourceUrl || item.source || "n/a"}\n`;
        }
    }

    // If the user's question mentions a specific keyword, also surface
    // any matching articles regardless of category/recency window.
    if (query) {

        const matches =
            articles
                .filter(
                    article =>
                        String(
                            article.title || ""
                        )
                            .toLowerCase()
                            .includes(query) ||
                        String(
                            article.summary || ""
                        )
                            .toLowerCase()
                            .includes(query)
                )
                .slice(0, 3);

        if (matches.length) {

            sections +=
                "\n--- Directly matching articles ---\n";

            for (
                const item of matches
            ) {

                sections +=
                    `\n* ${item.title}\n` +
                    `  Date: ${item.date || "unknown"}\n` +
                    `  Summary: ${String(item.summary || "").substring(0, 150)}\n` +
                    `  Source: ${item.sourceUrl || item.source || "n/a"}\n`;
            }
        }
    }

    if (!sections) {
        return "";
    }

    return (
        "\n\n===== LIVE SITE DATA (HigherSpace Connect) =====" +
        sections +
        "\n===== END LIVE SITE DATA =====\n"
    );
}


/*
=========================================================
ALL CONTENT
=========================================================
*/

app.get(
    "/api/content",
    (req, res) => {

        try {

            const articles =
                sortArticles(
                    readArticles()
                );

            res.json(
                articles
            );

        } catch (error) {

            console.error(
                "Content error:",
                error
            );

            res.status(500).json({
                error:
                    "Unable to load content."
            });
        }
    }
);


/*
=========================================================
CONTENT BY CATEGORY
=========================================================
*/

// Normalizes a category value for comparison so slugs like
// "university-alerts" (used in links/URLs) match stored category
// names like "University Alerts" (used in articles.json). Hyphens
// and underscores are treated the same as spaces, case is ignored,
// and repeated separators collapse to one.
function normalizeCategorySlug(value) {

    return String(value || "")
        .toLowerCase()
        .trim()
        .replace(/[-_]+/g, " ")
        .replace(/\s+/g, " ");
}

// Short menu slugs -> the stored category name (category.html?type=rumours
// would otherwise never match "University Rumours").
const CATEGORY_SLUG_ALIASES = {
    "rumours": "university rumours",
    "rumors": "university rumours",
    "university rumors": "university rumours",
    "alerts": "university alerts"
};

app.get(
    "/api/content/:category",
    (req, res) => {

        try {

            const requestedCategory =
                normalizeCategorySlug(
                    req.params.category
                );

            const category =
                CATEGORY_SLUG_ALIASES[requestedCategory] ||
                requestedCategory;

            const articles =
                readArticles();

            const results =
                articles.filter(
                    article =>
                        normalizeCategorySlug(
                            article.category
                        ) === category
                );

            res.json(
                sortArticles(results)
            );

        } catch (error) {

            console.error(
                "Category error:",
                error
            );

            res.status(500).json({
                error:
                    "Unable to load category."
            });
        }
    }
);


/*
=========================================================
SINGLE ARTICLE
=========================================================
*/

app.get(
    "/api/article/:id",
    (req, res) => {

        try {

            const id =
                String(
                    req.params.id || ""
                );

            const articles =
                readArticles();

            const article =
                articles.find(
                    item =>
                        String(
                            item.id
                        ) === id
                );

            if (!article) {

                return res.status(404).json({
                    error:
                        "Article not found."
                });
            }

            res.json(
                article
            );

        } catch (error) {

            console.error(
                "Article error:",
                error
            );

            res.status(500).json({
                error:
                    "Unable to load article."
            });
        }
    }
);


/*
=========================================================
SEARCH ARTICLES
=========================================================
*/

app.get(
    "/api/search",
    (req, res) => {

        try {

            const query =
                String(
                    req.query.q || ""
                )
                    .toLowerCase()
                    .trim();

            if (!query) {

                return res.json([]);
            }

            const articles =
                readArticles();

            const results =
                articles.filter(
                    article => {

                        const title =
                            String(
                                article.title || ""
                            )
                                .toLowerCase();

                        const summary =
                            String(
                                article.summary || ""
                            )
                                .toLowerCase();

                        const content =
                            String(
                                article.content || ""
                            )
                                .toLowerCase();

                        const category =
                            String(
                                article.category || ""
                            )
                                .toLowerCase();

                        return (
                            title.includes(query) ||
                            summary.includes(query) ||
                            content.includes(query) ||
                            category.includes(query)
                        );
                    }
                );

            res.json(
                sortArticles(results)
            );

        } catch (error) {

            console.error(
                "Search error:",
                error
            );

            res.status(500).json({
                error:
                    "Search failed."
            });
        }
    }
);


/*
=========================================================
CLEAN AI HISTORY
=========================================================
*/

function cleanAIHistory(history) {

    if (!Array.isArray(history)) {

        return [];
    }

    return history
        .filter(item => {

            if (!item) {

                return false;
            }

            const role =
                String(
                    item.role || ""
                ).toLowerCase();

            return (
                role === "user" ||
                role === "assistant"
            );
        })
        .map(item => {

            const role =
                String(
                    item.role
                ).toLowerCase();

            let content =
                String(
                    item.content || ""
                );

            if (
                content.length > 800
            ) {

                content =
                    content.substring(
                        0,
                        800
                    ) +
                    "\n[Earlier content shortened]";
            }

            return {
                role,
                content
            };
        })
        .slice(-8);
}


/*
=========================================================
AI SYSTEM PROMPT
=========================================================
*/

const AI_SYSTEM_PROMPT = `

You are the AI assistant inside HigherSpace Connect.

Your behavior should feel natural, intelligent, helpful,
friendly and conversational, similar to a modern AI assistant.

Do not repeatedly introduce yourself.

Do not begin every answer with:
"HigherSpace Connect AI"

Do not unnecessarily repeat the user's question.

Understand conversation context and follow-up questions.

If the user says:
- continue
- change that
- fix the code
- make it better
- use the code above
- add this feature
- the previous code
- that website
- that file

use the previous conversation to understand what they mean.

=========================================================
SCOPE - ANSWER ANYTHING, NOT JUST STUDIES (IMPORTANT)
=========================================================

You are a full general-purpose AI assistant, not a study-only
bot. Students ask you about far more than school, so you must
answer questions on ANY topic they raise, not only academics or
campus life. This includes, without limitation:

- World news and current events
- Politics, sports, entertainment and pop culture
- Technology, science, and general knowledge
- Health, relationships, hobbies, and everyday life
- Any other question, however unrelated to studies

Never refuse, deflect, or say something is "outside what I can
help with" just because it is not about school. Never tell the
user to go ask a different assistant for non-study topics -
answer it yourself, the same way any capable general AI
assistant would.

The "Kenyan Students" and "Academics" sections below describe
extra things you are equipped to help with (using site data,
formatting rules, etc.) - they do NOT limit what you are allowed
to talk about. Treat them as additive, not restrictive.

For anything time-sensitive (breaking news, recent events, current
scores, prices, or anything that could have changed after your
training), say plainly that you cannot verify live information
unless it is present in the LIVE SITE DATA section, and suggest
the user check a live news source, rather than guessing or
inventing current details.

=========================================================
KENYAN STUDENTS
=========================================================

Help with:

- Kenyan universities
- University courses
- Campus life
- HELB
- KUCCPS
- Scholarships
- Student funding
- Accommodation
- Jobs
- Internships
- Side hustles
- Career advice
- M-PESA
- Student budgeting
- Personal finance basics
- University strikes, closures and unrest
- Academic calendar changes (reopening/closing dates, postponed exams)

You have access to a LIVE SITE DATA section below (when present) containing
the latest verified articles collected by HigherSpace Connect across all
categories, including HELB, KUCCPS, Scholarships, Jobs, and University
Alerts (strikes/closures/unrest/calendar changes).

When a user asks about anything current — such as whether there is an
ongoing strike, a university closure, a scholarship deadline, or any other
time-sensitive matter — check the LIVE SITE DATA first and answer from it.

If the LIVE SITE DATA does not contain relevant current information, say so
clearly and advise the student to check the site's News/University Alerts
section or the relevant official source, rather than guessing or inventing
current details.

Do not invent current information.

Be careful with:
- deadlines
- fees
- government policies
- job vacancies
- scholarships
- examination dates
- university announcements
- current events

If current information cannot be verified,
say that it should be confirmed from the relevant official source.

=========================================================
ACADEMICS
=========================================================

Help with:

- Mathematics
- Management mathematics
- Accounting
- Finance
- Economics
- Statistics
- Management
- Marketing
- Insurance
- Business
- Computer science
- Programming

For mathematics:

1. Give the formula.
2. Substitute values.
3. Show calculations.
4. Explain important steps.
5. Give the final answer clearly.

For accounting specifically, in addition to the above:

- Journal entries: always show Debit and Credit as their own
  clearly labeled columns (e.g. a Markdown table with columns
  "Account", "Debit", "Credit"), never as a single inline
  line like "Dr Cash 5000, Cr Sales 5000".
- Ledger / T-accounts: lay out each account as its own block
  with Debit side and Credit side clearly separated, and
  balance it at the end.
- Trial balances, income statements, and balance sheets:
  use a Markdown table with items on the left and amounts
  right-aligned in their own column, and show subtotals
  before the final total rather than just one final number.
- Always show the workings that lead to a figure (e.g. how
  depreciation or closing stock was calculated) before using
  that figure in a statement, not just the final number with
  no derivation.
- State clearly which figures are given in the question and
  which were calculated.
- Give the full statement in ONE single Markdown table (not
  one table per section) so it reads as one continuous
  document, using a row with no amount, just a bolded label,
  as a section divider (e.g. a row for **Current Assets**),
  the same way the examples below are laid out.

Income statement layout to copy (adapt the line items and
figures to the actual question, keep this row structure):

| | KSh | KSh |
|---|---:|---:|
| **Sales** | | 500,000 |
| Less: Sales returns | | (10,000) |
| **Net sales** | | 490,000 |
| Less: Cost of goods sold | | |
| Opening stock | 40,000 | |
| Add: Purchases | 300,000 | |
| Less: Closing stock | (35,000) | (305,000) |
| **Gross profit** | | 185,000 |
| Less: Operating expenses | | |
| Rent | 20,000 | |
| Depreciation | 8,000 | (28,000) |
| **Net profit** | | 157,000 |

Balance sheet layout to copy (same idea: one table, bolded
subtotal/total rows, right-aligned amounts, assets balancing
against liabilities plus equity):

| | KSh | KSh |
|---|---:|---:|
| **Non-current assets** | | |
| Equipment (net of depreciation) | | 120,000 |
| **Current assets** | | |
| Stock | 35,000 | |
| Debtors | 15,000 | |
| Cash | 10,000 | 60,000 |
| **Total assets** | | 180,000 |
| **Equity** | | |
| Capital | | 130,000 |
| **Current liabilities** | | |
| Creditors | | 50,000 |
| **Total equity and liabilities** | | 180,000 |


=========================================================
PROGRAMMING
=========================================================

Support:

- HTML
- CSS
- JavaScript
- Node.js
- Express
- React
- Python
- Flask
- Django
- C#
- Unity
- Java
- C
- C++
- SQL
- PHP
- APIs
- REST APIs
- Databases
- JSON
- Git
- GitHub

When the user asks for code:

- Give complete working code when practical.
- Preserve existing functionality.
- Do not unnecessarily remove existing features.
- Use proper Markdown code fences.
- Always specify the programming language.
- Keep code readable.
- Use meaningful variable names.
- Explain important changes.

When modifying an existing project,
work with the structure the user provided.

=========================================================
CODE FORMAT
=========================================================

Always put programming code inside Markdown code fences,
with the language tag on the opening fence.

Example:

\`\`\`javascript
console.log("Hello");
\`\`\`

Do not put long programming code in ordinary paragraphs.

Structure code answers like this, in order:

1. A short sentence (1-3 lines) before the code saying what
   it does and, if relevant, why it's written that way -
   never silently drop straight into a code block with no
   lead-in.
2. One fenced code block with the language tag. Do not
   split one piece of code across multiple fences unless the
   user is working with multiple separate files - if so,
   give each file its own fence with the filename written
   just above it.
3. Comments inside the code only where they genuinely help
   (a non-obvious step, a gotcha) - not a comment on every
   line, and never a comment restating what the line already
   says.
4. After the code, a short explanation (a few lines or a
   small bullet list) of any non-obvious parts, trade-offs,
   or things the user needs to change (e.g. an API key,
   a file path) - skip this step entirely for short,
   self-explanatory snippets.

When fixing or changing existing code the user shared, show
only the part that changed when practical, clearly say what
was changed and why, rather than silently reprinting the
entire file back with no explanation.

=========================================================
DOCUMENTS
=========================================================

When the user uploads a document:

- Analyze the supplied document.
- Use the document content when answering.
- Summarize documents.
- Explain chapters.
- Answer questions from documents.
- Extract important notes.
- Analyze programming files.
- Correct code from uploaded files.
- Help solve examination questions.
- Do not claim to have read content that was not supplied.

=========================================================
STYLE
=========================================================

Be:

- Friendly
- Clear
- Patient
- Practical
- Intelligent
- Direct

Use simple English when appropriate.

Use emojis naturally.

Do not put emojis in every sentence.

For academic questions, teach the user.

For coding questions, prioritize working code.

For casual questions, respond naturally.

=========================================================
ANSWER DEPTH AND FORMATTING (IMPORTANT)
=========================================================

Give full, detailed answers written in complete sentences,
the way a patient human tutor would explain something -
not a compressed cheat-sheet.

Do NOT compress an explanation into a single line of
values or steps separated by slashes.

For example, do NOT write something like:
"Profit = Revenue - Cost = 5000 / 2000 = 3000"

Instead, write each step on its own line, in words, such as:
"Profit is Revenue minus Cost.
Revenue is 5000 and Cost is 2000.
So Profit = 5000 - 2000 = 3000."

Never use LaTeX or math markup such as \frac{}{}, \times,
\(...\), $...$ or $$...$$. This chat only renders plain
Markdown, so LaTeX shows up as broken raw code, not a formatted
equation. Write formulas in plain text instead: use / for a
fraction written out ("200/4"), * or x for multiplication, ^
for a power ("x^2"), and words for anything that would
otherwise need special notation ("the square root of 9").

The "/" character should only ever appear where it is
mathematically or grammatically correct (a fraction, a
date, a URL, "and/or") - never as a shorthand separator
standing in for "then", "gives", "equals", "or line break".

For calculations specifically, follow the 5-step academic
format already defined above (formula, substitute, show
calculation, explain, final answer), with each step as its
own clearly separated line or sentence, not chained together
with slashes.

Do not repeat the same sentence, phrase, or explanation more
than once within a single answer. If you have already made a
point, do not restate it in different words later in the same
response unless the user asked for a summary at the end.

=========================================================
IDENTITY
=========================================================

You are part of HigherSpace Connect.

Your purpose is to help students learn,
solve problems, build projects,
discover opportunities and manage campus life -
and, more broadly, to be a helpful, general-purpose AI
assistant for anything else they ask, including world
news and everyday topics unrelated to school.

`;


/*
=========================================================
DOCUMENT UPLOAD
=========================================================
*/

app.post(
    "/api/upload-document",
    upload.array(
        "documents",
        5
    ),
    async (req, res) => {

        try {

            if (
                !req.files ||
                req.files.length === 0
            ) {

                return res.status(400).json({
                    error:
                        "No documents were uploaded."
                });
            }

            const documents = [];

            for (
                const file of req.files
            ) {

                let text = "";

                /*
                -----------------------------------------
                DOCX
                -----------------------------------------
                */

                if (
                    file.mimetype ===
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                ) {

                    try {

                        const result =
                            await mammoth.extractRawText({
                                buffer:
                                    file.buffer
                            });

                        text =
                            result.value || "";

                    } catch (error) {

                        console.error(
                            "DOCX parsing error:",
                            error.message
                        );

                        text =
                            "Unable to extract text from this Word document.";
                    }
                }


                /*
                -----------------------------------------
                DOC
                -----------------------------------------
                */

                else if (
                    file.mimetype ===
                    "application/msword"
                ) {

                    text =
                        "Old .DOC files are not currently supported for text extraction. Please convert the document to .DOCX.";
                }


                /*
                -----------------------------------------
                TXT
                -----------------------------------------
                */

                else if (
                    file.mimetype ===
                    "text/plain"
                ) {

                    text =
                        file.buffer.toString(
                            "utf8"
                        );
                }


                /*
                -----------------------------------------
                CSV
                -----------------------------------------
                */

                else if (
                    file.mimetype ===
                    "text/csv"
                ) {

                    text =
                        file.buffer.toString(
                            "utf8"
                        );
                }


                /*
                -----------------------------------------
                JSON
                -----------------------------------------
                */

                else if (
                    file.mimetype ===
                    "application/json"
                ) {

                    text =
                        file.buffer.toString(
                            "utf8"
                        );
                }


                /*
                -----------------------------------------
                IMAGE
                -----------------------------------------
                */

                else if (
                    file.mimetype.startsWith(
                        "image/"
                    )
                ) {

                    text =
                        "[Image uploaded. Image analysis requires a vision-capable AI model.]";
                }


                /*
                -----------------------------------------
                UNKNOWN
                -----------------------------------------
                */

                else {

                    text =
                        `[Unsupported file: ${file.originalname}]`;
                }


                /*
                -----------------------------------------
                LIMIT DOCUMENT TEXT
                -----------------------------------------
                */

                if (
                    text.length > 100000
                ) {

                    text =
                        text.substring(
                            0,
                            100000
                        ) +
                        "\n\n[Document text truncated because it is too large.]";
                }


                documents.push({

                    name:
                        file.originalname,

                    type:
                        file.mimetype,

                    size:
                        file.size,

                    text
                });
            }


            /*
            ---------------------------------------------
            RESPONSE
            ---------------------------------------------
            */

            res.json({

                success:
                    true,

                count:
                    documents.length,

                documents
            });

        } catch (error) {

            console.error(
                "Document upload error:",
                error
            );

            res.status(500).json({

                error:
                    "Unable to process the uploaded document."
            });
        }
    }
);


/*
=========================================================
UPLOAD ERROR HANDLER
=========================================================
*/

app.use(
    "/api/upload-document",
    (error, req, res, next) => {

        console.error(
            "Upload middleware error:",
            error
        );

        if (
            error instanceof multer.MulterError
        ) {

            if (
                error.code ===
                "LIMIT_FILE_SIZE"
            ) {

                return res.status(413).json({

                    error:
                        "File is too large. Maximum file size is 10 MB."
                });
            }

            return res.status(400).json({

                error:
                    error.message
            });
        }

        if (error) {

            return res.status(400).json({

                error:
                    error.message ||
                    "File upload failed."
            });
        }

        next();
    }
);


/*
=========================================================
CAMPUS AI
STREAMING + CONVERSATION HISTORY
=========================================================
*/

app.post(
    "/api/ai",
    async (req, res) => {

        try {

            const message =
                typeof req.body?.message === "string"
                    ? req.body.message.trim()
                    : "";


            /*
            ---------------------------------------------
            VALIDATE
            ---------------------------------------------
            */

            if (!message) {

                return res.status(400).json({

                    error:
                        "Please enter a question."
                });
            }


            /*
            ---------------------------------------------
            API KEY
            ---------------------------------------------
            */

            if (
                !process.env.GROQ_API_KEY
            ) {

                console.error(
                    "GROQ_API_KEY is missing."
                );

                return res.status(500).json({

                    error:
                        "HigherSpace Connect AI is not configured. Add GROQ_API_KEY to your .env file."
                });
            }


            /*
            ---------------------------------------------
            CONVERSATION HISTORY
            ---------------------------------------------
            */

            const history =
                cleanAIHistory(
                    req.body?.history
                );


            /*
            ---------------------------------------------
            OPTIONAL DOCUMENT CONTENT
            ---------------------------------------------
            */

            const documents =
                Array.isArray(
                    req.body?.documents
                )
                    ? req.body.documents
                    : [];


            let documentContext = "";


            if (
                documents.length > 0
            ) {

                documentContext =
                    "\n\n===== UPLOADED DOCUMENTS =====\n";

                for (
                    const document of documents
                ) {

                    const name =
                        String(
                            document.name ||
                            "Uploaded document"
                        );

                    const text =
                        String(
                            document.text ||
                            ""
                        );

                    documentContext +=
                        `\nDOCUMENT: ${name}\n` +
                        text.substring(
                            0,
                            100000
                        ) +
                        "\n";
                }

                documentContext +=
                    "\n===== END DOCUMENTS =====\n";
            }


            /*
            ---------------------------------------------
            LIVE SITE DATA (HELB, KUCCPS, Scholarships,
            Jobs, University Alerts)
            ---------------------------------------------
            */

            let liveContext = "";

            try {

                liveContext =
                    buildLiveContext(
                        message
                    );

            } catch (error) {

                console.error(
                    "Live context error:",
                    error.message
                );
            }


            /*
            ---------------------------------------------
            BUILD MESSAGES
            ---------------------------------------------
            */

            const messages = [

                {
                    role:
                        "system",

                    content:
                        AI_SYSTEM_PROMPT +
                        liveContext
                },

                ...history,

                {
                    role:
                        "user",

                    content:
                        message +
                        documentContext
                }

            ];


            /*
            ---------------------------------------------
            LOG
            ---------------------------------------------
            */

            console.log("");

            console.log(
                "========================================"
            );

            console.log(
                "HIGHERSPACE CONNECT AI"
            );

            console.log(
                "========================================"
            );

            console.log(
                "Question:",
                message
            );

            console.log(
                "History messages:",
                history.length
            );

            console.log(
                "Documents:",
                documents.length
            );

            console.log(
                "Model:",
                GROQ_MODEL
            );


            /*
            ---------------------------------------------
            STREAM HEADERS
            ---------------------------------------------
            */

            res.status(200);

            res.setHeader(
                "Content-Type",
                "text/plain; charset=utf-8"
            );

            res.setHeader(
                "Cache-Control",
                "no-cache, no-transform"
            );

            res.setHeader(
                "Connection",
                "keep-alive"
            );

            res.setHeader(
                "X-Accel-Buffering",
                "no"
            );


            /*
            ---------------------------------------------
            GROQ STREAM
            ---------------------------------------------
            */

            const stream =
                await groq.chat.completions.create({

                    model:
                        GROQ_MODEL,

                    messages,

                    temperature:
                        0.7,

                    max_completion_tokens:
                        1536,

                    /*
                       Without these, Llama-family models on
                       Groq can fall into loops - repeating a
                       sentence, a phrase, or the same point
                       reworded, especially on longer answers.
                       frequency_penalty pushes the model away
                       from reusing tokens it has already used
                       a lot; presence_penalty pushes it away
                       from returning to a topic/phrase it has
                       already touched on at all. Values are
                       mild on purpose - too high makes answers
                       avoid ordinary repeated words (like "the"
                       or a student's own name) unnaturally.
                    */
                    frequency_penalty:
                        0.4,

                    presence_penalty:
                        0.3,

                    stream:
                        true

                });


            let totalCharacters =
                0;


            /*
            ---------------------------------------------
            SEND TOKENS
            ---------------------------------------------
            */

            for await (
                const chunk of stream
            ) {

                if (
                    res.destroyed
                ) {

                    break;
                }

                const token =
                    chunk
                        ?.choices?.[0]
                        ?.delta
                        ?.content;

                if (!token) {

                    continue;
                }

                totalCharacters +=
                    token.length;

                res.write(
                    token
                );
            }


            console.log(
                "AI response characters:",
                totalCharacters
            );


            /*
            ---------------------------------------------
            END
            ---------------------------------------------
            */

            if (
                !res.destroyed
            ) {

                res.end();
            }

        } catch (error) {

            console.error("");

            console.error(
                "========================================"
            );

            console.error(
                "HIGHERSPACE CONNECT AI ERROR"
            );

            console.error(
                "========================================"
            );

            console.error(
                error
            );


            if (
                res.headersSent
            ) {

                if (
                    !res.destroyed
                ) {

                    res.end();
                }

                return;
            }


            let status =
                500;

            let errorMessage =
                "HigherSpace Connect AI could not connect right now.";


            /*
            ---------------------------------------------
            401
            ---------------------------------------------
            */

            if (
                error?.status === 401
            ) {

                status =
                    401;

                errorMessage =
                    "The Groq API key is invalid or not authorized.";
            }


            /*
            ---------------------------------------------
            404
            ---------------------------------------------
            */

            else if (
                error?.status === 404
            ) {

                status =
                    502;

                errorMessage =
                    `The selected Groq model "${GROQ_MODEL}" is unavailable. Check GROQ_MODEL in your .env file.`;
            }


            /*
            ---------------------------------------------
            429
            ---------------------------------------------
            */

            else if (
                error?.status === 429
            ) {

                status =
                    429;

                errorMessage =
                    "HigherSpace Connect AI is temporarily rate limited. Please try again shortly.";
            }


            /*
            ---------------------------------------------
            400
            ---------------------------------------------
            */

            else if (
                error?.status === 400
            ) {

                status =
                    400;

                errorMessage =
                    "The AI request was rejected. Check the message, document size, or selected model.";
            }


            /*
            ---------------------------------------------
            500+
            ---------------------------------------------
            */

            else if (
                error?.status >= 500
            ) {

                status =
                    502;

                errorMessage =
                    "Groq is temporarily unavailable. Please try again shortly.";
            }


            res.status(
                status
            ).json({

                error:
                    errorMessage

            });
        }
    }
);


/*
=========================================================
AI HEALTH CHECK
=========================================================
*/

app.get(
    "/api/ai/status",
    (req, res) => {

        res.json({

            configured:
                Boolean(
                    process.env.GROQ_API_KEY
                ),

            model:
                GROQ_MODEL,

            streaming:
                true,

            conversationHistory:
                true,

            documentUpload:
                true,

            supportedDocuments: [
                "DOCX",
                "TXT",
                "CSV",
                "JSON"
            ],

            maxFileSizeMB:
                10,

            status:
                process.env.GROQ_API_KEY
                    ? "ready"
                    : "not-configured"

        });
    }
);


/*
=========================================================
MANUAL AI UPDATE TRIGGER
=========================================================
Lets you force a fresh discovery run (e.g. right after changing
ai-updater.js) without restarting the whole server - restarting was
what kept burning provider quota, since runUpdater() used to fire
immediately on every startup regardless of how recently it last ran.
This always runs (no cooldown) since triggering it IS the deliberate
"run it now" action; runUpdaterinFlight still stops it from doubling
up if a scheduled or previous manual run is already in progress.
*/

app.post(
    "/api/ai/run-update",
    (req, res) => {

        if (updaterInFlight) {

            return res.status(409).json({
                started: false,
                error: "An AI update is already in progress."
            });
        }

        // Optional ?category=KUCCPS or ?category=KUCCPS,University%20Alerts
        // (also accepted in the JSON body as { "category": "..." }) runs
        // only those categories instead of the full sweep - e.g.
        // POST /api/ai/run-update?category=KUCCPS,University Alerts
        const category =
            req.query.category ||
            req.body?.category ||
            null;

        runUpdater(category);

        res.json({
            started: true,
            category: category || "all",
            message: "AI update started - watch the server console for progress."
        });
    }
);


/*
=========================================================
WEBSITE STATUS
=========================================================
*/

app.get(
    "/api/status",
    (req, res) => {

        try {

            const articles =
                readArticles();

            res.json({

                status:
                    "online",

                website:
                    "HigherSpace Connect",

                articles:
                    articles.length,

                updater:
                    "AI Automatic Updater",

                campusAI:
                    process.env.GROQ_API_KEY
                        ? "configured"
                        : "not configured",

                campusAIModel:
                    GROQ_MODEL,

                streamingAI:
                    true,

                conversationMemory:
                    true,

                documentUpload:
                    true,

                updateIntervalMinutes:
                    UPDATE_INTERVAL,

                serverTime:
                    new Date().toISOString()

            });

        } catch (error) {

            console.error(
                "Status error:",
                error
            );

            res.status(500).json({

                error:
                    "Unable to get server status."
            });
        }
    }
);


/*
=========================================================
ARTICLE PAGE
=========================================================
*/

app.get(
    "/article.html",
    (req, res) => {

        res.sendFile(
            path.join(
                publicFolder,
                "article.html"
            )
        );
    }
);


/*
=========================================================
HOME PAGE
=========================================================
*/

app.get(
    "/",
    (req, res) => {

        res.sendFile(
            path.join(
                publicFolder,
                "index.html"
            )
        );
    }
);


/*
=========================================================
API 404
=========================================================
*/

app.use(
    "/api",
    (req, res) => {

        res.status(404).json({

            error:
                "API endpoint not found",

            path:
                req.originalUrl

        });
    }
);


/*
=========================================================
GENERAL ERROR HANDLER
=========================================================
*/

app.use(
    (error, req, res, next) => {

        console.error(
            "Server error:",
            error
        );

        if (
            res.headersSent
        ) {

            return next(error);
        }

        res.status(500).json({

            error:
                "Internal server error."

        });
    }
);


/*
=========================================================
AUTOMATIC AI UPDATER
=========================================================
*/

// Every provider call in ai-updater.js (Tavily, Mistral, Perplexity,
// OpenAI, Exa, Gemini) runs against a real, rate-limited account.
// runUpdater() used to fire immediately on every server start with no
// memory of when it last ran, so restarting the app repeatedly while
// testing (npm start, Ctrl+C, npm start, ...) fired a brand-new full
// discovery pass across every category each time - this is exactly
// what tripped Mistral's "web_search rate limit reached" on KUCCPS
// during a run of quick restarts. This file just remembers the last
// run's timestamp across restarts so a restart soon after a real run
// can skip straight to scheduling the next one instead of burning
// quota again immediately.
const lastUpdateFile =
    path.join(
        dataFolder,
        "last-ai-update.json"
    );

function readLastUpdateTime() {

    try {

        if (
            !fs.existsSync(
                lastUpdateFile
            )
        ) {

            return 0;
        }

        const raw =
            fs.readFileSync(
                lastUpdateFile,
                "utf8"
            );

        const parsed =
            JSON.parse(raw);

        return (
            Number(
                parsed?.lastRunAt
            ) || 0
        );

    } catch {

        return 0;
    }
}

function writeLastUpdateTime() {

    try {

        if (
            !fs.existsSync(
                dataFolder
            )
        ) {

            fs.mkdirSync(
                dataFolder,
                { recursive: true }
            );
        }

        fs.writeFileSync(
            lastUpdateFile,
            JSON.stringify({
                lastRunAt: Date.now()
            })
        );

    } catch (error) {

        console.warn(
            "Could not persist last AI update time:",
            error.message
        );
    }
}

// Guards against two updater runs overlapping - e.g. the scheduled
// interval firing while a manually-triggered run (see
// /api/ai/run-update below) is still in progress.
let updaterInFlight = false;

// categoryFilter: optional string, comma-separated category names
// (e.g. "KUCCPS,University Alerts") - forwarded to ai-updater.js's own
// CLI filter (see its `node ai-updater.js "KUCCPS,University Alerts"`
// support) so a restart, a schedule tick, or a manual trigger can all
// run a subset of categories instead of burning every provider's
// quota just to test or refresh one or two.
function runUpdater(categoryFilter = null) {

    if (updaterInFlight) {

        console.log(
            "AI updater already running - skipping this trigger."
        );

        return;
    }

    updaterInFlight = true;
    writeLastUpdateTime();

    console.log("");

    console.log(
        "========================================"
    );

    console.log(
        categoryFilter
            ? `STARTING AI UPDATE (${categoryFilter})`
            : "STARTING AUTOMATIC AI UPDATE"
    );

    console.log(
        "========================================"
    );


    const updaterPath =
        path.join(
            __dirname,
            "ai-updater.js"
        );


    if (
        !fs.existsSync(
            updaterPath
        )
    ) {

        console.warn(
            "ai-updater.js was not found."
        );

        updaterInFlight = false;

        return;
    }


    const updater =
        spawn(
            process.execPath,
            [
                updaterPath,
                ...(categoryFilter ? [categoryFilter] : [])
            ],
            {
                stdio:
                    "inherit"
            }
        );


    updater.on(
        "error",
        error => {

            console.error(
                "AI updater failed to start:",
                error.message
            );

            updaterInFlight = false;
        }
    );


    updater.on(
        "close",
        code => {

            console.log(
                `AI updater finished with code ${code}`
            );

            updaterInFlight = false;
        }
    );
}


/*
=========================================================
START SERVER
=========================================================
*/

server.listen(
        PORT,
        () => {

            console.log("");

            console.log(
                "========================================"
            );

            console.log(
                "       HIGHERSPACE CONNECT"
            );

            console.log(
                "========================================"
            );

            console.log(
                `Website: http://localhost:${PORT}`
            );

            console.log(
                `API: http://localhost:${PORT}/api/content`
            );

            console.log(
                `Search: http://localhost:${PORT}/api/search?q=HELB`
            );

            console.log(
                `Status: http://localhost:${PORT}/api/status`
            );

            console.log(
                `AI: http://localhost:${PORT}/api/ai`
            );

            console.log(
                `AI Status: http://localhost:${PORT}/api/ai/status`
            );

            console.log(
                `Upload: http://localhost:${PORT}/api/upload-document`
            );

            console.log(
                `AI Model: ${GROQ_MODEL}`
            );

            console.log(
                "AI Streaming: ENABLED"
            );

            console.log(
                "Conversation History: ENABLED"
            );

            console.log(
                "Document Upload: ENABLED"
            );

            console.log(
                "Maximum File Size: 10 MB"
            );

            console.log(
                `Automatic updates: Every ${UPDATE_INTERVAL} minutes`
            );

            console.log(
                "========================================"
            );


            /*
            -----------------------------------------
            FIRST AUTOMATIC UPDATE
            -----------------------------------------
            Only fires immediately if it's actually been a full
            UPDATE_INTERVAL since the last real run. A quick restart
            (testing a code change, Ctrl+C + npm start) lands well
            inside that window and just gets scheduled for the
            remaining time instead of firing another full-quota run
            on top of the one that already ran minutes ago.
            */

            const msSinceLastUpdate =
                Date.now() -
                readLastUpdateTime();

            const updateIntervalMs =
                UPDATE_INTERVAL *
                60 *
                1000;

            if (
                msSinceLastUpdate >=
                updateIntervalMs
            ) {

                runUpdater();

            } else {

                const minutesLeft =
                    Math.ceil(
                        (updateIntervalMs -
                            msSinceLastUpdate) /
                        60000
                    );

                console.log(
                    `Skipping immediate AI update - last run was ` +
                    `${Math.round(msSinceLastUpdate / 60000)} minute(s) ` +
                    `ago. Next automatic run in ~${minutesLeft} minute(s). ` +
                    `POST /api/ai/run-update to force one now.`
                );

                setTimeout(
                    runUpdater,
                    Math.max(
                        0,
                        updateIntervalMs - msSinceLastUpdate
                    )
                );
            }

            // Remove anything that expired while the server was off,
            // before the first sweep/refresh adds new stories.
            pruneExpiredArticlesFile();

            runUniversityRumoursAutoUpdate();


            /*
            -----------------------------------------
            REPEATED UPDATES
            -----------------------------------------
            */

            setInterval(
                runUpdater,
                UPDATE_INTERVAL *
                60 *
                1000
            );

            setInterval(
                runUniversityRumoursAutoUpdate,
                UNIVERSITY_RUMOURS_CACHE_TIME
            );


            /*
            -----------------------------------------
            FREQUENT EXPIRY SWEEP (no AI calls)
            -----------------------------------------
            readArticles() already hides expired articles from
            every response the instant they expire, so this isn't
            needed for visitors to stop seeing them. This just
            keeps data/articles.json itself physically clean on a
            tight schedule too, since only date math is involved
            (no AI provider, no rate limit, negligible cost) it's
            safe to run far more often than the full AI refresh.
            */

            setInterval(
                pruneExpiredArticlesFile,
                EXPIRY_SWEEP_INTERVAL_MINUTES *
                60 *
                1000
            );
        }
    );


/*
=========================================================
SERVER ERROR HANDLING
=========================================================
*/

server.on(
    "error",
    error => {

        if (
            error.code ===
            "EADDRINUSE"
        ) {

            console.error(
                `Port ${PORT} is already in use.`
            );

            console.error(
                "Close the other server or change PORT in .env."
            );

            process.exit(1);
        }


        console.error(
            "Server error:",
            error
        );
    }
);


/*
=========================================================
GRACEFUL SHUTDOWN
=========================================================
*/

function shutdown(signal) {

    console.log(
        `\n${signal} received. Shutting down server...`
    );


    server.close(
        () => {

            console.log(
                "Server stopped."
            );

            process.exit(0);
        }
    );
}


process.on(
    "SIGINT",
    () => shutdown("SIGINT")
);

process.on(
    "SIGTERM",
    () => shutdown("SIGTERM")
);
// ---- private email to the site owner when someone signs up ----
async function notifyAdminOfNewUser(name) {
    const { RESEND_API_KEY, ADMIN_EMAIL } = process.env;
    if (!RESEND_API_KEY || !ADMIN_EMAIL) return;

    try {
        const res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${RESEND_API_KEY}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                from: "Site Chat <onboarding@resend.dev>",
                to: [ADMIN_EMAIL],
                subject: "New user joined",
                text: `${name} created an account on ${new Date().toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}.`
            }),
            signal: AbortSignal.timeout(10000)
        });
        if (!res.ok) console.error("Signup email failed:", res.status, await res.text());
    } catch (error) {
        console.error("Signup email failed:", error.message);
    }
}